# app/services/fsrs_benchmark.py
"""
Проверка доработок FSRS на журнале повторений: насколько точно каждая модель предсказывает,
вспомнит ли пользователь карточку.

Журнал (ReviewLog) проигрывается по каждой карточке в порядке времени. Перед каждым повторением, кроме первого,
каждая модель выдаёт прогноз R — вероятность вспомнить, — и он сверяется с фактом (оценка > 1 = вспомнил).
Метрики: log loss, RMSE по корзинам прогноза (как «RMSE (bins)» в FSRS-benchmark), AUC.

Модели:
  app        — ваш алгоритм: состояние карточки пересчитывается настоящими функциями app/services/fsrs_core.py
               ровно как в /api/train/answer (штурм не меняет карточку, санитария времени ответа, адаптивный множитель,
               априорная сложность из нарезки восстанавливается по первой записи журнала);
  app_logged — ваш алгоритм «как было»: стабильность берётся из журнала (то, что приложение реально хранило тогда);
  app_curve4 — разбор доработок: состояния вашего алгоритма, но кривая забывания FSRS-4 вместо 0.9^(t/S);
  fsrs4 / fsrs4.5 / fsrs5 / fsrs6 — ванильные FSRS с параметрами по умолчанию (app/services/fsrs_reference.py);
  fsrs6_fit  — FSRS-6 с параметрами, подобранными по первым 80% времени журнала (оценка только на последних 20%);
  const      — константа: средняя доля вспоминаний (тривиальная база).

Ничего не пишет в базу и не меняет расписание.
"""
from __future__ import annotations

import csv
import io
import math
import random
import heapq
from collections import defaultdict, deque
from dataclasses import dataclass, field, replace
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace
from typing import Iterable, Optional

from app.services import fsrs_core
from app.services.fsrs_reference import FSRS, FSRS6_DEFAULT, FSRS6_LOWER, FSRS6_UPPER

EPS = 1e-4          # прогнозы обрезаются до [EPS, 1-EPS], как в FSRS-benchmark
DAY = 86400.0
RECENT_LOGS = 30    # train.py: адаптивный множитель считается по 30 последним ответам пользователя

LABELS = {
    "oracle": "Истинная модель (оракул синтетики)",
    "app": "Ваш алгоритм (текущий fsrs_core)",
    "app_logged": "Ваш алгоритм (S из журнала)",
    "app_curve4": "Ваш алгоритм + кривая FSRS-4",
    "fsrs4": "FSRS-4 (по умолчанию)",
    "fsrs4.5": "FSRS-4.5 (по умолчанию)",
    "fsrs5": "FSRS-5 (по умолчанию)",
    "fsrs6": "FSRS-6 (по умолчанию)",
    "fsrs6_fit": "FSRS-6 (подобран по журналу)",
    "const": "Константа (средняя доля «вспомнил»)",
}
VANILLA_DEFAULT_KEYS = ("fsrs4", "fsrs4.5", "fsrs5", "fsrs6")


# ---------------------------------------------------------------------------
# Данные
# ---------------------------------------------------------------------------
@dataclass
class Review:
    card_id: str
    time: datetime                 # наивное UTC, как в базе
    rating: int                    # 1 = Again, 2 = Hard, 3 = Good, 4 = Easy (уже «эффективная» оценка из журнала)
    user_id: str = "default_user"
    log_id: Optional[int] = None
    state: Optional[int] = None    # статус карточки ДО ответа
    stability: Optional[float] = None   # S после ответа (как записало приложение)
    difficulty: Optional[float] = None  # D после ответа
    response_time: Optional[int] = None
    is_outlier: bool = False
    is_cram: bool = False
    has_association: bool = False
    answer_format: Optional[str] = None
    auto_score: Optional[float] = None
    true_p: Optional[float] = None      # только синтетика: истинная вероятность вспомнить


@dataclass
class Row:
    """Один прогноз: повторение карточки (не первое) и прогнозы всех моделей перед ним."""
    card_id: str
    user_id: str
    time: datetime
    y: int
    delta_days: float
    same_day: bool
    flagged: bool                  # is_outlier или is_cram
    preds: dict = field(default_factory=dict)
    has_association: bool = False
    answer_format: Optional[str] = None


def _to_naive_utc(dt: datetime) -> datetime:
    if dt.tzinfo is not None:
        dt = dt.astimezone(timezone.utc).replace(tzinfo=None)
    return dt


def _parse_dt(value) -> Optional[datetime]:
    if value is None or value == "":
        return None
    if isinstance(value, datetime):
        return _to_naive_utc(value)
    s = str(value).strip().replace("Z", "+00:00")
    try:
        return _to_naive_utc(datetime.fromisoformat(s))
    except ValueError:
        pass
    for fmt in ("%Y-%m-%d %H:%M:%S.%f", "%Y-%m-%d %H:%M:%S", "%d.%m.%Y %H:%M:%S", "%d.%m.%Y %H:%M"):
        try:
            return datetime.strptime(s, fmt)
        except ValueError:
            continue
    raise ValueError(f"Не удалось разобрать время: {value!r}")


def _parse_bool(value) -> bool:
    if value is None:
        return False
    if isinstance(value, bool):
        return value
    return str(value).strip().lower() in ("1", "true", "t", "yes", "y", "да")


def _parse_float(value) -> Optional[float]:
    if value is None or str(value).strip() == "":
        return None
    try:
        return float(value)
    except ValueError:
        return None


def _parse_int(value) -> Optional[int]:
    f = _parse_float(value)
    return None if f is None else int(round(f))


CSV_FIELDS = ["log_id", "user_id", "card_id", "rating", "review_time", "state", "elapsed_days", "scheduled_days",
              "stability", "difficulty", "response_time", "is_outlier", "is_cram", "has_association",
              "answer_format", "auto_score"]


def load_reviews_from_csv(path_or_text, *, is_text: bool = False) -> list[Review]:
    """
    Читает журнал из CSV. Понимает два формата:
      - собственный (CSV_FIELDS, его пишет scripts/fsrs_benchmark.py --export-csv);
      - выгрузку админки /api/admin/export/experiment-dataset (UTF-8 с BOM; строки могут дублироваться из-за
        склейки с daily_sessions — дубли по log_id отбрасываются; колонки state там нет, она и не нужна).
    Обязательные колонки: card_id, rating и review_time (или timestamp).
    """
    if is_text:
        text = path_or_text
    else:
        with open(path_or_text, "r", encoding="utf-8-sig", newline="") as fh:
            text = fh.read()
    text = text.lstrip("﻿")
    reader = csv.DictReader(io.StringIO(text))
    cols = set(reader.fieldnames or [])
    time_col = "review_time" if "review_time" in cols else ("timestamp" if "timestamp" in cols else None)
    missing = [c for c in ("card_id", "rating") if c not in cols]
    if missing or not time_col:
        raise ValueError(f"В CSV нет обязательных колонок: {', '.join(missing + ([] if time_col else ['review_time']))}")
    id_col = "log_id" if "log_id" in cols else ("id" if "id" in cols else None)
    seen_ids = set()
    out = []
    for raw in reader:
        rating = _parse_int(raw.get("rating"))
        t = _parse_dt(raw.get(time_col))
        if rating not in (1, 2, 3, 4) or t is None or not str(raw.get("card_id") or "").strip():
            continue
        log_id = _parse_int(raw.get(id_col)) if id_col else None
        if log_id is not None:
            if log_id in seen_ids:
                continue
            seen_ids.add(log_id)
        out.append(Review(
            card_id=str(raw["card_id"]).strip(),
            time=t,
            rating=rating,
            user_id=str(raw.get("user_id") or "default_user"),
            log_id=log_id,
            state=_parse_int(raw.get("state")),
            stability=_parse_float(raw.get("stability")),
            difficulty=_parse_float(raw.get("difficulty")),
            response_time=_parse_int(raw.get("response_time")),
            is_outlier=_parse_bool(raw.get("is_outlier")),
            is_cram=_parse_bool(raw.get("is_cram")),
            has_association=_parse_bool(raw.get("has_association")),
            answer_format=(raw.get("answer_format") or None),
            auto_score=_parse_float(raw.get("auto_score")),
        ))
    return out


def reviews_to_csv(reviews: Iterable[Review]) -> str:
    buf = io.StringIO()
    w = csv.writer(buf, lineterminator="\n")
    w.writerow(CSV_FIELDS)
    for r in reviews:
        w.writerow([
            "" if r.log_id is None else r.log_id, r.user_id, r.card_id, r.rating, r.time.isoformat(),
            "" if r.state is None else r.state, "", "",
            "" if r.stability is None else repr(r.stability), "" if r.difficulty is None else repr(r.difficulty),
            "" if r.response_time is None else r.response_time, int(r.is_outlier), int(r.is_cram),
            int(r.has_association), r.answer_format or "", "" if r.auto_score is None else r.auto_score,
        ])
    return buf.getvalue()


async def load_reviews_from_db(db, user_id: Optional[str] = None) -> list[Review]:
    """Журнал из базы приложения (AsyncSession). user_id — только один пользователь."""
    from sqlalchemy import select
    from app.database.models import ReviewLog

    stmt = select(
        ReviewLog.id, ReviewLog.user_id, ReviewLog.card_id, ReviewLog.rating, ReviewLog.review_time,
        ReviewLog.timestamp, ReviewLog.state, ReviewLog.stability, ReviewLog.difficulty, ReviewLog.response_time,
        ReviewLog.is_outlier, ReviewLog.is_cram, ReviewLog.has_association, ReviewLog.answer_format,
        ReviewLog.auto_score,
    ).order_by(ReviewLog.review_time.asc(), ReviewLog.id.asc())
    if user_id:
        stmt = stmt.where(ReviewLog.user_id == user_id)
    res = await db.execute(stmt)
    out = []
    for m in res.mappings().all():
        t = m["review_time"] or m["timestamp"]
        if t is None or m["rating"] not in (1, 2, 3, 4):
            continue
        out.append(Review(
            card_id=str(m["card_id"]), time=_to_naive_utc(t), rating=int(m["rating"]),
            user_id=str(m["user_id"] or "default_user"), log_id=m["id"], state=m["state"],
            stability=m["stability"], difficulty=m["difficulty"], response_time=m["response_time"],
            is_outlier=bool(m["is_outlier"]), is_cram=bool(m["is_cram"]), has_association=bool(m["has_association"]),
            answer_format=m["answer_format"], auto_score=m["auto_score"],
        ))
    return out


def sort_reviews(reviews: Iterable[Review]) -> list[Review]:
    """Порядок проигрывания: по времени, при равенстве — по id записи (порядок вставки)."""
    indexed = list(enumerate(reviews))
    indexed.sort(key=lambda p: (p[1].time, p[1].log_id if p[1].log_id is not None else -1, p[0]))
    return [r for _, r in indexed]


# ---------------------------------------------------------------------------
# Модели
# ---------------------------------------------------------------------------
def effective_response_time(response_time: Optional[int]) -> int:
    """Как в /api/train/answer: ответ дольше 30 с считается выбросом и подставляется 15 с."""
    rt = int(response_time or 0)
    return 15000 if rt > 30000 else rt


def infer_prior_difficulty(first: Review) -> float:
    """
    Априорную сложность карточки (уровень из нарезки, результат проверки в уроке) журнал не хранит, но первая запись
    хранит D после ответа: D = W4 − W5·(G−3) + штраф_за_время + 0.5·(prior − 5.5). Обращаем формулу; без данных — 5.5.
    """
    if first.difficulty is None or first.state not in (None, 0):
        return 5.5
    w = fsrs_core.W
    lat = fsrs_core.calculate_latency_penalty(effective_response_time(first.response_time), first.rating)
    base = w[4] - w[5] * (first.rating - 3) + lat
    prior = 5.5 + 2.0 * (float(first.difficulty) - base)
    return round(min(10.0, max(1.0, prior)), 6)


class AppReplayModel:
    """Ваш алгоритм: настоящие fsrs_core.calculate_intervals / predict_retrievability, логика как в train.py."""

    def __init__(self, key: str = "app", curve: str = "app"):
        self.key = key
        self.curve = curve

    def start(self, rev: Review, ctx) -> SimpleNamespace:
        card = SimpleNamespace(state=0, stability=0.0, difficulty=infer_prior_difficulty(rev), last_review=None)
        return self.update(card, rev, ctx)

    def predict(self, card, rev: Review) -> Optional[float]:
        if card.last_review is None:
            return None
        if self.curve == "fsrs4":
            t = (rev.time - card.last_review).total_seconds() / DAY
            return 1.0 / (1.0 + t / (9.0 * card.stability)) if card.stability and card.stability > 0 else 0.0
        return fsrs_core.card_retrievability(card, rev.time)

    def update(self, card, rev: Review, ctx):
        if rev.is_cram:
            return card  # штурм пишется в журнал, но карточку не меняет
        s, d, state, _next, _el = fsrs_core.calculate_intervals(
            card, rev.rating, rev.time,
            response_time=effective_response_time(rev.response_time),
            target_retention=0.9,               # влияет только на интервал, не на прогноз R
            retention_factor=ctx.factor,
        )
        card.stability, card.difficulty, card.state, card.last_review = s, d, state, rev.time
        return card


class AppLoggedModel:
    """Прогноз приложения «как было»: S из журнала после последнего повторения (без штурма)."""
    key = "app_logged"

    def start(self, rev: Review, ctx):
        st = SimpleNamespace(stability=None, last=None)
        return self.update(st, rev, ctx)

    def predict(self, st, rev: Review) -> Optional[float]:
        if st.last is None or st.stability is None:
            return None
        return fsrs_core.predict_retrievability(st.stability, (rev.time - st.last).total_seconds() / DAY)

    def update(self, st, rev: Review, ctx):
        if not rev.is_cram:
            st.stability, st.last = rev.stability, rev.time
        return st


class VanillaModel:
    """Ванильный FSRS: сутки целые (как в py-fsrs), внутридневной прогноз — по дробному времени."""

    def __init__(self, key: str, fsrs: FSRS):
        self.key = key
        self.fsrs = fsrs
        self.short_term = fsrs.version in ("fsrs5", "fsrs6")

    def start(self, rev: Review, ctx):
        return [self.fsrs.init_state(rev.rating), rev.time]

    def predict(self, st, rev: Review) -> float:
        days = (rev.time - st[1]).total_seconds() / DAY
        whole = math.floor(days)
        return self.fsrs.retrievability(st[0].stability, whole if whole >= 1 else days)

    def update(self, st, rev: Review, ctx):
        whole = math.floor((rev.time - st[1]).total_seconds() / DAY)
        if whole < 1 and not self.short_term:
            return st
        st[0] = self.fsrs.next_state(st[0], whole, rev.rating)
        st[1] = rev.time
        return st


def default_models(include_logged: bool = True) -> list:
    models = [AppReplayModel("app"), AppReplayModel("app_curve4", curve="fsrs4")]
    if include_logged:
        models.append(AppLoggedModel())
    for key in VANILLA_DEFAULT_KEYS:
        models.append(VanillaModel(key, FSRS(key)))
    return models


# ---------------------------------------------------------------------------
# Проигрывание журнала
# ---------------------------------------------------------------------------
def replay(reviews: Iterable[Review], models: list) -> tuple[list[Row], dict]:
    """
    Проигрывает журнал в порядке времени. Для каждой карточки первое повторение только задаёт состояние,
    перед каждым следующим записывается прогноз каждой модели. Адаптивный множитель (по 30 последним ответам
    пользователя, включая штурм) считается так же, как в train.py, — на прогноз R он не влияет, только на интервалы.
    """
    ordered = sort_reviews(reviews)
    states = {m.key: {} for m in models}
    last_any: dict = {}
    count: dict = defaultdict(int)
    recent: dict = defaultdict(lambda: deque(maxlen=RECENT_LOGS))
    prior_history_cards = set()
    rows: list[Row] = []
    ctx = SimpleNamespace(factor=1.0)
    for rev in ordered:
        ctx.factor = fsrs_core.calculate_adaptive_retention_factor([{"rating": r} for r in recent[rev.user_id]])
        cid = rev.card_id
        if cid not in last_any:
            if rev.state not in (None, 0):
                prior_history_cards.add(cid)
            for m in models:
                states[m.key][cid] = m.start(rev, ctx)
        else:
            delta = (rev.time - last_any[cid]).total_seconds() / DAY
            row = Row(card_id=cid, user_id=rev.user_id, time=rev.time, y=1 if rev.rating > 1 else 0,
                      delta_days=delta, same_day=delta < 1.0, flagged=bool(rev.is_outlier or rev.is_cram),
                      has_association=bool(rev.has_association), answer_format=rev.answer_format)
            for m in models:
                row.preds[m.key] = m.predict(states[m.key][cid], rev)
            if rev.true_p is not None:
                row.preds["_true_p"] = rev.true_p
            rows.append(row)
            for m in models:
                states[m.key][cid] = m.update(states[m.key][cid], rev, ctx)
        last_any[cid] = rev.time
        count[cid] += 1
        recent[rev.user_id].appendleft(rev.rating)
    users = {r.user_id for r in ordered}
    stats = {
        "reviews": len(ordered),
        "cards": len(count),
        "users": len(users),
        "cards_single_review": sum(1 for c in count.values() if c == 1),
        "cards_with_history_before_log": len(prior_history_cards),
        "predictions": len(rows),
        "same_day_predictions": sum(1 for r in rows if r.same_day),
        "flagged_reviews": sum(1 for r in ordered if r.is_outlier or r.is_cram),
        "outlier_reviews": sum(1 for r in ordered if r.is_outlier),
        "cram_reviews": sum(1 for r in ordered if r.is_cram),
        "first_review": ordered[0].time.isoformat() if ordered else None,
        "last_review": ordered[-1].time.isoformat() if ordered else None,
    }
    return rows, stats


# ---------------------------------------------------------------------------
# Метрики
# ---------------------------------------------------------------------------
def _clip(p: float) -> float:
    return min(1.0 - EPS, max(EPS, p))


def log_loss(y: list, p: list) -> float:
    if not y:
        return float("nan")
    total = 0.0
    for yi, pi in zip(y, p):
        pi = _clip(pi)
        total -= math.log(pi) if yi else math.log(1.0 - pi)
    return total / len(y)


def rmse_bins(y: list, p: list, n_bins: int = 20) -> float:
    """
    RMSE по корзинам прогноза: прогнозы раскладываются в n_bins равных корзин по [0, 1], в каждой сравниваются
    средний прогноз и фактическая доля «вспомнил», квадраты ошибок взвешиваются числом повторений в корзине.
    """
    if not y:
        return float("nan")
    sums = defaultdict(lambda: [0, 0.0, 0.0])
    for yi, pi in zip(y, p):
        b = min(n_bins - 1, max(0, int(pi * n_bins)))
        acc = sums[b]
        acc[0] += 1
        acc[1] += pi
        acc[2] += yi
    total = sum(v[0] for v in sums.values())
    se = sum(v[0] * (v[1] / v[0] - v[2] / v[0]) ** 2 for v in sums.values())
    return math.sqrt(se / total)


def auc(y: list, p: list) -> Optional[float]:
    """AUC (Манна — Уитни) со средними рангами для одинаковых прогнозов; None, если в выборке только один класс."""
    n_pos = sum(1 for v in y if v)
    n_neg = len(y) - n_pos
    if n_pos == 0 or n_neg == 0:
        return None
    order = sorted(range(len(p)), key=lambda i: p[i])
    ranks = [0.0] * len(p)
    i = 0
    while i < len(order):
        j = i
        while j + 1 < len(order) and p[order[j + 1]] == p[order[i]]:
            j += 1
        avg = (i + j) / 2.0 + 1.0
        for k in range(i, j + 1):
            ranks[order[k]] = avg
        i = j + 1
    rank_sum = sum(r for r, v in zip(ranks, y) if v)
    return (rank_sum - n_pos * (n_pos + 1) / 2.0) / (n_pos * n_neg)


def metrics(y: list, p: list, n_bins: int = 20) -> dict:
    a = auc(y, p)
    return {
        "n": len(y),
        "log_loss": round(log_loss(y, p), 5) if y else None,
        "rmse_bins": round(rmse_bins(y, p, n_bins), 5) if y else None,
        "auc": None if a is None else round(a, 5),
        "mean_pred": round(sum(p) / len(p), 5) if p else None,
        "recall_rate": round(sum(y) / len(y), 5) if y else None,
    }


def delta_ci(rows: list[Row], key: str, ref: str) -> Optional[dict]:
    """
    Разница средних log loss (key − ref) и её 95% доверительный интервал. Повторы одной карточки зависимы, поэтому
    ошибка считается по карточкам как по кластерам (линеаризация отношения сумм, кластерно-устойчивая оценка).
    """
    per_card = defaultdict(lambda: [0, 0.0])
    for r in rows:
        pk, pr = r.preds.get(key), r.preds.get(ref)
        if pk is None or pr is None:
            return None
        pk, pr = _clip(pk), _clip(pr)
        lk = -math.log(pk) if r.y else -math.log(1 - pk)
        lr = -math.log(pr) if r.y else -math.log(1 - pr)
        acc = per_card[r.card_id]
        acc[0] += 1
        acc[1] += lk - lr
    n_cards = len(per_card)
    if n_cards == 0:
        return None
    n = sum(c[0] for c in per_card.values())
    delta = sum(c[1] for c in per_card.values()) / n
    if n_cards < 2:
        return {"mean": round(delta, 5), "lo": None, "hi": None}
    ss = sum((c[1] - delta * c[0]) ** 2 for c in per_card.values())
    se = math.sqrt(n_cards / (n_cards - 1) * ss) / n
    return {"mean": round(delta, 5), "lo": round(delta - 1.96 * se, 5), "hi": round(delta + 1.96 * se, 5)}


# ---------------------------------------------------------------------------
# Подбор параметров FSRS-6 (координатный спуск, без numpy/torch)
# ---------------------------------------------------------------------------
def _fsrs6_sequences(reviews: list[Review], target) -> list:
    """По карточке: [(секунды от прошлого повторения, оценка, учитывать ли в целевой функции)], первое — без прогноза."""
    by_card = defaultdict(list)
    for r in sort_reviews(reviews):
        by_card[r.card_id].append(r)
    seqs = []
    for revs in by_card.values():
        if len(revs) < 2:
            continue
        seq = [(0.0, revs[0].rating, False)]
        for prev, cur in zip(revs, revs[1:]):
            seq.append(((cur.time - prev.time).total_seconds(), cur.rating, bool(target(prev, cur))))
        seqs.append(seq)
    return seqs


def _fsrs6_objective(params, seqs) -> tuple[float, int]:
    f = FSRS("fsrs6", params)
    total, n = 0.0, 0
    for seq in seqs:
        st = f.init_state(seq[0][1])
        since = 0.0  # секунды от последнего учтённого повторения (FSRS-6 учитывает все)
        for secs, rating, use in seq[1:]:
            since = secs
            days = since / DAY
            whole = math.floor(days)
            if use:
                p = _clip(f.retrievability(st.stability, whole if whole >= 1 else days))
                total -= math.log(p) if rating > 1 else math.log(1 - p)
                n += 1
            st = f.next_state(st, whole, rating)
    return total, n


def fit_fsrs6(reviews: list[Review], target, max_evals: int = 400, reg: float = 1.0) -> dict:
    """
    Подбирает 21 параметр FSRS-6 на повторениях, где target(prev, cur) истинно, минимизируя log loss
    + слабый штраф за уход от параметров по умолчанию (reg — «вес» в псевдо-повторениях на параметр).
    """
    seqs = _fsrs6_sequences(reviews, target)
    x = list(FSRS6_DEFAULT)
    scale = [max(abs(d), 0.1) for d in FSRS6_DEFAULT]
    _, n = _fsrs6_objective(x, seqs)
    if n == 0:
        return {"params": x, "n": 0, "evals": 1}

    def loss(v):
        total, _ = _fsrs6_objective(v, seqs)
        penalty = reg * sum(((a - b) / s) ** 2 for a, b, s in zip(v, FSRS6_DEFAULT, scale))
        return (total + penalty) / n

    best = loss(x)
    start = best
    step = [0.3 * s for s in scale]
    evals = 1
    while evals < max_evals:
        improved_any = False
        for i in range(len(x)):
            if evals >= max_evals:
                break
            moved = False
            for direction in (1, -1):
                cand = list(x)
                cand[i] = min(FSRS6_UPPER[i], max(FSRS6_LOWER[i], x[i] + direction * step[i]))
                if cand[i] == x[i]:
                    continue
                val = loss(cand)
                evals += 1
                if val < best - 1e-9:
                    x, best, moved = cand, val, True
                    step[i] *= 1.5
                    break
            if not moved:
                step[i] *= 0.5
            improved_any = improved_any or moved
        if not improved_any and max(st / s for st, s in zip(step, scale)) < 1e-3:
            break
    return {"params": [round(v, 5) for v in x], "n": n, "evals": evals,
            "train_objective_start": round(start, 5), "train_objective_end": round(best, 5)}


# ---------------------------------------------------------------------------
# Сборка отчёта
# ---------------------------------------------------------------------------
def _split_cutoff(reviews: list[Review], test_share: float) -> Optional[datetime]:
    if not reviews:
        return None
    t0 = min(r.time for r in reviews)
    t1 = max(r.time for r in reviews)
    if t1 <= t0:
        return None
    return t0 + (t1 - t0) * (1.0 - test_share)


def _table(rows: list[Row], keys: list, title: str, table_id: str, ref: str, n_bins: int,
           const_p: Optional[float] = None, note: str = "") -> dict:
    """Метрики всех моделей на одной и той же выборке повторений."""
    keys = [k for k in keys if k != "const"]
    empty = {"id": table_id, "title": title, "n": 0, "cards": 0, "note": note, "models": [], "dropped_models": {}}
    if not rows:
        return empty
    # Модель без прогноза на части повторений (например, нет S в журнале) не урезает общую выборку, если покрывает < 95%
    usable, dropped = [], {}
    for k in keys:
        cov = sum(1 for r in rows if r.preds.get(k) is not None)
        if cov / len(rows) >= 0.95:
            usable.append(k)
        else:
            dropped[k] = f"прогноз есть только для {cov} из {len(rows)} повторений"
    sel = [replace(r, preds=dict(r.preds)) for r in rows if all(r.preds.get(k) is not None for k in usable)]
    if not sel:
        return {**empty, "dropped_models": dropped}
    y = [r.y for r in sel]
    if const_p is None:
        const_p = sum(y) / len(y)
    for r in sel:
        r.preds["const"] = const_p
    usable.append("const")
    models = []
    for k in usable:
        p = [r.preds[k] for r in sel]
        m = {"key": k, "label": LABELS.get(k, k), **metrics(y, p, n_bins)}
        if k != ref and ref in usable:
            m["delta_log_loss_vs_app"] = delta_ci(sel, k, ref)
        models.append(m)
    return {"id": table_id, "title": title, "n": len(sel), "cards": len({r.card_id for r in sel}),
            "note": note, "models": models, "dropped_models": dropped}


def segments(rows: list[Row], keys: list) -> list[dict]:
    """
    Срезы главной выборки: с ассоциацией/без, письменный ответ/карточка-перевёртыш. Расписание эти признаки не учитывает
    (has_association и auto_score только пишутся в журнал), поэтому здесь видно, есть ли что учитывать: если по
    карточкам с ассоциацией факт «вспомнил» систематически выше прогноза, бонус за ассоциацию имеет смысл ввести.
    """
    groups = [
        ("С ассоциацией (мнемоникой)", lambda r: r.has_association),
        ("Без ассоциации", lambda r: not r.has_association),
        ("Письменный ответ (open)", lambda r: r.answer_format == "open"),
        ("Перевёртыш (flip)", lambda r: r.answer_format == "flip"),
        ("Формат не записан", lambda r: r.answer_format not in ("open", "flip")),
    ]
    out = []
    for title, pred in groups:
        sel = [r for r in rows if pred(r) and all(r.preds.get(k) is not None for k in keys)]
        if not sel:
            continue
        y = [r.y for r in sel]
        item = {"title": title, "n": len(sel), "recall_rate": round(sum(y) / len(y), 4), "models": {}}
        for k in keys:
            p = [r.preds[k] for r in sel]
            item["models"][k] = {"mean_pred": round(sum(p) / len(p), 4), "log_loss": round(log_loss(y, p), 5)}
        out.append(item)
    return out


def run_benchmark(reviews: list[Review], *, fit: bool = True, fit_max_evals: int = 400, test_share: float = 0.2,
                  n_bins: int = 20, extra_models: Optional[list] = None,
                  min_fit_reviews: int = 300, source: str = "") -> dict:
    reviews = sort_reviews(reviews)
    has_logged_s = any(r.stability is not None for r in reviews)
    models = default_models(include_logged=has_logged_s) + list(extra_models or [])
    cutoff = _split_cutoff(reviews, test_share)

    fitted = None
    fit_info: dict = {"status": "skipped", "reason": "подбор выключен"}
    if fit and cutoff is not None:
        train = [r for r in reviews if r.time < cutoff]
        target = lambda prev, cur: (cur.time - prev.time).total_seconds() >= DAY and not (cur.is_outlier or cur.is_cram)
        n_train = sum(1 for seq in _fsrs6_sequences(train, target) for s in seq if s[2])
        if n_train < min_fit_reviews:
            fit_info = {"status": "skipped",
                        "reason": f"мало данных для подбора: {n_train} межсуточных повторений в обучающей части (нужно ≥ {min_fit_reviews})"}
        else:
            res = fit_fsrs6(train, target, max_evals=fit_max_evals)
            fitted = res["params"]
            fit_info = {"status": "ok", "train_reviews": res["n"], **res}
            models.append(VanillaModel("fsrs6_fit", FSRS("fsrs6", fitted)))
    elif fit:
        fit_info = {"status": "skipped", "reason": "нет данных для разбиения по времени"}

    rows, stats = replay(reviews, models)
    all_keys = [m.key for m in models]
    default_keys = [k for k in all_keys if k != "fsrs6_fit"]
    ref = "app"
    longterm = [r for r in rows if not r.same_day]
    clean_long = [r for r in longterm if not r.flagged]
    tables = [
        _table(clean_long, default_keys, "Все данные · повторы через ≥ 1 сутки · без выбросов и штурма (ГЛАВНАЯ)",
               "all_long_clean", ref, n_bins,
               note="Константа здесь посчитана на тех же данных (оптимистично для неё)."),
        _table(longterm, default_keys, "Все данные · повторы через ≥ 1 сутки · включая выбросы и штурм",
               "all_long_with_flagged", ref, n_bins),
    ]
    if cutoff is not None:
        train_clean = [r for r in clean_long if r.time < cutoff]
        const_train = (sum(r.y for r in train_clean) / len(train_clean)) if train_clean else None
        test_clean = [r for r in clean_long if r.time >= cutoff]
        tables.append(_table(test_clean, all_keys,
                             "Тест: последние {:.0%} времени · повторы через ≥ 1 сутки · без выбросов и штурма".format(test_share),
                             "test_long_clean", ref, n_bins, const_p=const_train,
                             note="Подобранные параметры и константа взяты только из первых {:.0%} времени.".format(1 - test_share)))
    same_day_clean = [r for r in rows if r.same_day and not r.flagged]
    tables.append(_table(same_day_clean, default_keys,
                         "Внутридневные повторы (< 1 суток) · без выбросов и штурма (справочно)", "same_day_clean",
                         ref, n_bins,
                         note="FSRS-4/4.5 такие повторы не моделируют; главный вывод делается по межсуточным повторам."))
    seg_keys = [k for k in ("app", "fsrs6") if k in all_keys]
    report = {
        "segments": segments(clean_long, seg_keys),
        "generated_at": datetime.now(timezone.utc).replace(tzinfo=None).isoformat(timespec="seconds"),
        "source": source,
        "summary": stats,
        "split": {"cutoff": cutoff.isoformat() if cutoff else None, "test_share": test_share,
                  "train_predictions": sum(1 for r in clean_long if cutoff and r.time < cutoff),
                  "test_predictions": sum(1 for r in clean_long if cutoff and r.time >= cutoff)},
        "fit": fit_info,
        "tables": tables,
    }
    report["verdict"] = verdict(report)
    return report


def verdict(report: dict, min_reviews: int = 1000) -> dict:
    """Правило решения: доработки ценны, только если ваш алгоритм статистически лучше лучшего ванильного FSRS."""
    main = next((t for t in report["tables"] if t["id"] == "all_long_clean"), None)
    if not main or not main["models"]:
        return {"code": "no_data", "text": "Нет повторений для оценки: нужны карточки хотя бы с двумя повторами через ≥ 1 сутки."}
    by_key = {m["key"]: m for m in main["models"]}
    app = by_key.get("app")
    vanilla = [by_key[k] for k in VANILLA_DEFAULT_KEYS if k in by_key]
    if not app or not vanilla:
        return {"code": "no_data", "text": "Недостаточно моделей для сравнения."}
    best = min(vanilla, key=lambda m: m["log_loss"])
    d = best.get("delta_log_loss_vs_app") or {}
    lines = []
    small = main["n"] < min_reviews
    if d and d.get("lo") is not None and d["lo"] > 0:
        code = "app_better"
        lines.append(f"Ваш алгоритм предсказывает точнее лучшего ванильного ({best['label']}): log loss "
                     f"{app['log_loss']:.4f} против {best['log_loss']:.4f}, разница {d['mean']:+.4f} [{d['lo']:+.4f}; {d['hi']:+.4f}] "
                     "в пользу вашего. Доработки дают измеримый выигрыш в прогнозе.")
    elif d and d.get("hi") is not None and d["hi"] < 0:
        code = "app_worse"
        lines.append(f"Ваш алгоритм предсказывает ХУЖЕ ванильного {best['label']}: log loss {app['log_loss']:.4f} против "
                     f"{best['log_loss']:.4f} (разница {d['mean']:+.4f} [{d['lo']:+.4f}; {d['hi']:+.4f}]). "
                     "Доработки выигрыша не дают — ценность продукта не в алгоритме; разумно перейти на ванильный FSRS.")
    else:
        code = "no_proven_gain"
        lines.append(f"Разница между вашим алгоритмом (log loss {app['log_loss']:.4f}) и {best['label']} "
                     f"({best['log_loss']:.4f}) в пределах шума"
                     + (f": {d['mean']:+.4f} [{d['lo']:+.4f}; {d['hi']:+.4f}]" if d and d.get("lo") is not None else "")
                     + ". Выигрыш от доработок не доказан — ценность продукта не в алгоритме.")
    if app.get("rmse_bins") is not None and best.get("rmse_bins") is not None:
        lines.append(f"Калибровка RMSE(bins): ваш {app['rmse_bins']:.4f}, {best['label']} {best['rmse_bins']:.4f}.")
    test = next((t for t in report["tables"] if t["id"] == "test_long_clean"), None)
    fit_m = next((m for m in (test or {}).get("models", []) if m["key"] == "fsrs6_fit"), None)
    app_t = next((m for m in (test or {}).get("models", []) if m["key"] == "app"), None)
    if fit_m and app_t and (fit_m.get("delta_log_loss_vs_app") or {}).get("lo") is not None:
        fd = fit_m["delta_log_loss_vs_app"]
        side = ("точнее вашего" if fd["hi"] < 0 else ("хуже вашего" if fd["lo"] > 0 else "не отличается от вашего в пределах шума"))
        lines.append(f"На тесте (последние {test['n']} повторений) FSRS-6 с подобранными параметрами {side}: "
                     f"log loss {fit_m['log_loss']:.4f} против {app_t['log_loss']:.4f}, "
                     f"разница {fd['mean']:+.4f} [{fd['lo']:+.4f}; {fd['hi']:+.4f}].")
    if small:
        lines.append(f"Внимание: в главной выборке всего {main['n']} повторений (< {min_reviews}) — вывод предварительный.")
    return {"code": code, "best_vanilla": best["key"], "text": " ".join(lines), "small_sample": small}


def format_report(report: dict) -> str:
    out = []
    s = report["summary"]
    out.append("Проверка прогноза FSRS на журнале повторений")
    if report.get("source"):
        out.append(f"Источник: {report['source']}")
    out.append(f"Повторений: {s['reviews']}, карточек: {s['cards']}, пользователей: {s['users']}, "
               f"прогнозов: {s['predictions']} (из них внутридневных {s['same_day_predictions']})")
    out.append(f"Карточек с одним повторением (не участвуют): {s['cards_single_review']}; "
               f"выбросов: {s['outlier_reviews']}, штурм: {s['cram_reviews']}; "
               f"карточек с историей до журнала: {s['cards_with_history_before_log']}")
    if s.get("first_review"):
        out.append(f"Период: {s['first_review'][:10]} — {s['last_review'][:10]}")
    fit = report.get("fit", {})
    if fit.get("status") == "ok":
        out.append(f"FSRS-6 подобран по {fit['train_reviews']} повторениям до {report['split']['cutoff'][:10]} "
                   f"({fit['evals']} вычислений, цель {fit['train_objective_start']} → {fit['train_objective_end']})")
    else:
        out.append(f"Подбор FSRS-6: пропущен — {fit.get('reason', '')}")
    for t in report["tables"]:
        out.append("")
        out.append(f"== {t['title']} ==")
        out.append(f"Повторений: {t['n']}, карточек: {t['cards']}" + (f". {t['note']}" if t.get("note") else ""))
        if not t["models"] or not t["n"]:
            out.append("  (нет данных)")
            continue
        out.append(f"  {'Модель':<40}{'Log loss':>10}{'RMSE(bins)':>12}{'AUC':>8}   Δ log loss к вашему [95% ДИ]")
        for m in sorted(t["models"], key=lambda m: (m["log_loss"] if m["log_loss"] is not None else 9e9)):
            a = "—" if m["auc"] is None else f"{m['auc']:.3f}"
            d = m.get("delta_log_loss_vs_app")
            if m["key"] == "app":
                ds = ""
            elif not d:
                ds = "—"
            elif d.get("lo") is None:
                ds = f"{d['mean']:+.4f}"
            else:
                ds = f"{d['mean']:+.4f} [{d['lo']:+.4f}; {d['hi']:+.4f}]"
            label = m["label"] + (" *" if m["key"] == "app" else "")
            out.append(f"  {label:<40}{m['log_loss']:>10.4f}{m['rmse_bins']:>12.4f}{a:>8}   {ds}")
        for k, why in (t.get("dropped_models") or {}).items():
            out.append(f"  ({LABELS.get(k, k)} не участвует: {why})")
    if report.get("segments"):
        out.append("")
        out.append("== Срезы главной выборки: факт против среднего прогноза (расписание эти признаки не учитывает) ==")
        out.append(f"  {'Срез':<30}{'Повторений':>11}{'Факт':>8}{'Ваш':>8}{'FSRS-6':>8}")
        for g in report["segments"]:
            app_p = g["models"].get("app", {}).get("mean_pred")
            f6_p = g["models"].get("fsrs6", {}).get("mean_pred")
            fmt = lambda v: "—" if v is None else f"{v:.3f}"
            out.append(f"  {g['title']:<30}{g['n']:>11}{g['recall_rate']:>8.3f}{fmt(app_p):>8}{fmt(f6_p):>8}")
    out.append("")
    out.append("Меньше log loss и RMSE(bins) — лучше; больше AUC — лучше. Δ < 0 — модель точнее вашего алгоритма (*).")
    out.append("ВЫВОД: " + report["verdict"]["text"])
    if report.get("synthetic"):
        out.append("(Это синтетика: вывод относится к заданной «истинной» модели памяти, а не к вашим ученикам — "
                   "он проверяет сам стенд. Настоящий ответ даёт только прогон на журнале с сервера.)")
    return "\n".join(out)


# ---------------------------------------------------------------------------
# Синтетика: ученики с известными параметрами памяти
# ---------------------------------------------------------------------------
def perturbed_fsrs6_params(seed: int, sigma: float = 0.3) -> list:
    rng = random.Random(seed * 7919 + 1)
    out = []
    for i, d in enumerate(FSRS6_DEFAULT):
        v = d * math.exp(rng.gauss(0.0, sigma)) if d > 0 else d
        out.append(round(min(FSRS6_UPPER[i], max(FSRS6_LOWER[i], v)), 5))
    return out


def simulate_reviews(n_cards: int, seed: int = 42, truth: str = "fsrs6", true_params: Optional[list] = None,
                     horizon_days: int = 180, n_users: Optional[int] = None) -> tuple[list[Review], dict]:
    """
    Симулирует учеников. Расписание назначает ваш алгоритм (настоящий fsrs_core, как в train.py), а исход каждого
    повторения разыгрывается по «истинной» модели памяти:
      truth="fsrs6" — FSRS-6 с известными (отличными от умолчаний) параметрами;
      truth="app"   — сам ваш алгоритм (тогда он и есть правильно заданная модель).
    Есть опоздания, повторы в тот же день, выбросы по времени ответа и штурм (не меняет карточку в приложении,
    но для памяти это настоящее повторение).
    """
    if truth not in ("fsrs6", "app"):
        raise ValueError("truth: fsrs6 | app")
    rng = random.Random(seed)
    saved_state = random.getstate()
    random.seed(seed)  # fsrs_core.apply_fuzz использует модуль random
    try:
        params = list(true_params) if true_params is not None else perturbed_fsrs6_params(seed)
        truth_model = VanillaModel("oracle", FSRS("fsrs6", params))
        n_users = n_users or max(1, n_cards // 150)
        t0 = datetime(2026, 1, 1, 9, 0, 0)
        heap = []
        cards = []
        for i in range(n_cards):
            prior = rng.choices([5.5, 3.5, 7.5], weights=[0.7, 0.15, 0.15])[0]
            start = t0 + timedelta(days=rng.uniform(0, horizon_days * 0.6), minutes=rng.uniform(0, 600))
            cards.append({"user": f"syn_user{i % n_users}",
                          "app": SimpleNamespace(state=0, stability=0.0, difficulty=prior, last_review=None),
                          "truth": None})
            heapq.heappush(heap, (start, i, False))
        end = t0 + timedelta(days=horizon_days)
        recent = defaultdict(lambda: deque(maxlen=RECENT_LOGS))
        reviews = []
        log_id = 0
        while heap:
            now, idx, is_cram = heapq.heappop(heap)
            if now > end:
                continue
            c = cards[idx]
            card = c["app"]
            if is_cram and card.state == 0:
                continue
            first = c["truth"] is None
            rev_stub = Review(card_id=f"syn{idx}", time=now, rating=3)
            if first:
                p = None
                rating = rng.choices([1, 2, 3, 4], weights=[0.3, 0.15, 0.45, 0.1])[0]
            else:
                if truth == "fsrs6":
                    p = truth_model.predict(c["truth"], rev_stub)
                else:
                    p = fsrs_core.card_retrievability(card, now) if card.last_review else 0.0
                if rng.random() < p:
                    u = rng.random()
                    rating = 2 if u < 0.05 + 0.25 * (1 - p) else (4 if u > 1 - 0.2 * p else 3)
                else:
                    rating = 1
            # время ответа: обычное ~4 с, изредка мисклик (< 600 мс) или отвлёкся (> 30 с)
            u = rng.random()
            if u < 0.03:
                rt = rng.randint(150, 590)
            elif u < 0.06:
                rt = rng.randint(31000, 120000)
            else:
                rt = int(min(29000, max(700, rng.lognormvariate(math.log(4000), 0.5))))
            is_outlier = rt < 600 or rt > 30000
            if rt < 600 and rating == 4:
                rating = 3  # train.py: Easy за < 600 мс не засчитывается
            factor = fsrs_core.calculate_adaptive_retention_factor([{"rating": r} for r in recent[c["user"]]])
            old_state = card.state
            s, d, state, next_review, elapsed = fsrs_core.calculate_intervals(
                card, rating, now, response_time=effective_response_time(rt), target_retention=0.9,
                retention_factor=factor)
            rev = Review(card_id=f"syn{idx}", time=now, rating=rating, user_id=c["user"], log_id=log_id,
                         state=old_state, stability=s, difficulty=d, response_time=rt, is_outlier=is_outlier,
                         is_cram=is_cram, true_p=p)
            log_id += 1
            reviews.append(rev)
            recent[c["user"]].appendleft(rating)
            # истинная память меняется от любого повторения, включая штурм
            if c["truth"] is None:
                c["truth"] = truth_model.start(rev, None)
            else:
                c["truth"] = truth_model.update(c["truth"], rev, None)
            if is_cram:
                continue
            card.stability, card.difficulty, card.state, card.last_review = s, d, state, now
            gap = (next_review - now).total_seconds()
            if gap < DAY:
                delay = rng.uniform(0, 1200) if rng.random() < 0.75 else rng.uniform(6 * 3600, 30 * 3600)
            else:
                delay = min(rng.expovariate(1 / (0.7 * DAY)), 5 * DAY)
                if rng.random() < 0.1:
                    delay += rng.uniform(1, 10) * DAY
            heapq.heappush(heap, (next_review + timedelta(seconds=delay), idx, False))
            if state == 2 and rng.random() < 0.05:
                heapq.heappush(heap, (now + timedelta(days=rng.uniform(0.2, 3.0)), idx, True))
    finally:
        random.setstate(saved_state)
    info = {"truth": truth, "true_params": params if truth == "fsrs6" else None, "n_cards": n_cards,
            "n_users": n_users, "seed": seed, "horizon_days": horizon_days}
    return reviews, info


def oracle_model(info: dict):
    """Правильно заданная модель для синтетики (None, если истина — ваш алгоритм: тогда оракул — сама модель app)."""
    if info.get("truth") == "fsrs6":
        return VanillaModel("oracle", FSRS("fsrs6", info["true_params"]))
    return None
