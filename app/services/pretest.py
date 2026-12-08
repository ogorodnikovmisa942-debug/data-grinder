"""
Предтест темы в приложении: какой вопрос показать, как проверить ответ, журнал попыток, «слишком очевидные» вопросы
и сигнал гиперкоррекции для FSRS.

Гиперкоррекция (Butterfield & Metcalfe): ошибка, сделанная с высокой уверенностью, после исправления запоминается лучше всего,
но и забывается без поддержки быстро. Поэтому карточки темы, связанные с вопросом, где ученик уверенно ошибся, получают
флаг cards.hypercorrection, и их ПЕРВЫЙ интервал в днях чуть короче (PRETEST_HYPERCORRECTION_FACTOR, по умолчанию 0.85).
Ядро FSRS (fsrs_core.py) не меняется: поправка применяется к готовому next_review в вызывающем коде (train.py).

Настройки (env):
  PRETEST_OBVIOUS_RATE (0.7)            — доля верных первых ответов, выше которой вопрос «слишком очевидный»;
  PRETEST_OBVIOUS_MIN_N (8)             — сколько разных учеников должно ответить, чтобы судить;
  PRETEST_HYPERCORRECTION_FACTOR (0.85) — множитель первого интервала (1.0 выключает поправку).
"""
import hashlib
import os
import re
from datetime import datetime, timedelta

from sqlalchemy import select, update

from app.database.models import Card, KnowledgeNode, PretestAttempt, utc_now
from app.services.ai_gateway.pretest_builder import question_id
from app.services.ai_gateway.pretest_quality import needs_options
from app.services.blur_markup import strip_blur_markup

OBVIOUS_RATE = float(os.getenv("PRETEST_OBVIOUS_RATE", "0.7"))
OBVIOUS_MIN_N = int(os.getenv("PRETEST_OBVIOUS_MIN_N", "8"))
HYPERCORRECTION_FACTOR = max(0.5, min(1.0, float(os.getenv("PRETEST_HYPERCORRECTION_FACTOR", "0.85"))))
HYPERCORRECTION_MIN_INTERVAL = timedelta(hours=12)
LINK_MIN_OVERLAP = 2           # вопрос без явной ссылки на карточки: карточка связана, если у них ≥ 2 общих основы слов
LINK_MAX_CARDS = 2
CONFIDENCE_VALUES = {"sure", "unsure"}
OBVIOUS_LABEL = "слишком очевидный"


# ---------------------------------------------------------------------------
# Вопросы узла
# ---------------------------------------------------------------------------

def pretest_items(node: KnowledgeNode) -> list[dict]:
    """Вопросы предтеста узла. Курс, построенный до появления предтеста, отдаёт первый вопрос проверки урока (legacy):
    его же урок задаёт ещё раз после объяснения, поэтому ответ на него до урока не раскрывается."""
    items = [i for i in ((node.pretest or {}).get("items") or []) if isinstance(i, dict) and i.get("id")]
    if items:
        return items
    checks = (node.lesson or {}).get("check") or []
    if checks and isinstance(checks[0], dict) and checks[0].get("options"):
        c = checks[0]
        return [{"id": question_id("choice", c.get("q", "")), "kind": "choice", "q": c.get("q", ""), "options": c["options"],
                 "answer": c.get("answer", 0), "why": c.get("why", ""), "miss": [], "cards": [], "legacy": True}]
    return []


def client_item(item: dict) -> dict:
    """Вопрос для клиента: без служебных ссылок на карточки. Флаг needs_options (вопрос без вариантов не имеет смысла)
    проставляется и для вопросов, сохранённых до его появления."""
    out = {k: v for k, v in item.items() if k != "cards"}
    if "needs_options" not in out:
        out["needs_options"] = needs_options(out.get("q") or "")
    return out


async def pretest_payload(db, node: KnowledgeNode, user_id: str) -> dict | None:
    """Какой вопрос показать этому ученику: не «слишком очевидный», если есть другой; разные ученики получают разные
    вопросы темы (так статистика копится по обоим)."""
    items = pretest_items(node)
    if not items:
        return None
    flagged = await flagged_question_ids(db, [i["id"] for i in items])
    pool = [i for i in items if i["id"] not in flagged] or items
    pick = int(hashlib.sha1(f"{user_id}|{node.id}".encode("utf-8")).hexdigest(), 16) % len(pool)
    return client_item(pool[pick])


def find_item(node: KnowledgeNode, qid: str) -> dict | None:
    return next((i for i in pretest_items(node) if i["id"] == qid), None)


def check_answer(item: dict, choice) -> bool:
    """Проверка ответа на сервере (клиент показывает итог сразу, но в журнал идёт этот)."""
    kind = item.get("kind")
    try:
        if kind == "choice":
            return not isinstance(choice, bool) and int(choice) == int(item.get("answer"))
        if kind == "number":
            value, answer = float(choice), float(item["answer"])
            tol = float(item.get("tol") or 0.2)
            margin = abs(answer) * tol if answer else tol * (float(item.get("max") or 1) - float(item.get("min") or 0))
            return abs(value - answer) <= margin + 1e-9
        if kind == "order":
            shown = item.get("shown") or item.get("items") or []
            return isinstance(choice, list) and [shown[int(i)] for i in choice] == list(item.get("items") or [])
    except (TypeError, ValueError, KeyError, IndexError):
        return False
    return False


async def record_attempt(db, user_id: str, node: KnowledgeNode, item: dict, *, choice, guess: str | None,
                         confidence: str | None, time_ms: int | None) -> PretestAttempt:
    guess = re.sub(r"\s+", " ", str(guess or "")).strip()[:300] or None
    attempt = PretestAttempt(
        user_id=user_id, node_id=node.id, question_id=item["id"], kind=item.get("kind") or "choice", guess=guess,
        choice=choice, correct=check_answer(item, choice), confidence=confidence if confidence in CONFIDENCE_VALUES else None,
        time_ms=max(0, min(int(time_ms or 0), 3_600_000)) or None, created_at=utc_now(),
    )
    db.add(attempt)
    await db.flush()
    return attempt


# ---------------------------------------------------------------------------
# Статистика: доля верных и «слишком очевидные» вопросы
# ---------------------------------------------------------------------------

async def question_stats(db, question_ids: list[str] | None = None, min_n: int | None = None,
                         rate: float | None = None) -> list[dict]:
    """По каждому вопросу: сколько учеников ответили (считается ПЕРВАЯ попытка ученика: повтор после урока ответ знает),
    доля верных, уверенных ошибок и пропущенных догадок; obvious — вопрос на перегенерацию."""
    min_n = OBVIOUS_MIN_N if min_n is None else min_n
    rate = OBVIOUS_RATE if rate is None else rate
    q = select(PretestAttempt).order_by(PretestAttempt.created_at, PretestAttempt.id)
    if question_ids is not None:
        if not question_ids:
            return []
        q = q.where(PretestAttempt.question_id.in_(question_ids))
    first: dict[tuple[str, str], PretestAttempt] = {}
    for a in (await db.execute(q)).scalars().all():
        first.setdefault((a.question_id, a.user_id), a)
    agg: dict[str, dict] = {}
    for (qid, _), a in first.items():
        s = agg.setdefault(qid, {"question_id": qid, "kind": a.kind, "attempts": 0, "correct": 0, "confident_wrong": 0,
                                 "no_guess": 0, "node_id": a.node_id, "time_ms": []})
        s["attempts"] += 1
        s["correct"] += 1 if a.correct else 0
        s["confident_wrong"] += 1 if (not a.correct and a.confidence == "sure") else 0
        s["no_guess"] += 0 if a.guess else 1
        s["node_id"] = s["node_id"] or a.node_id
        if a.time_ms:
            s["time_ms"].append(a.time_ms)
    out = []
    for s in agg.values():
        times = sorted(s.pop("time_ms"))
        s["correct_rate"] = round(s["correct"] / s["attempts"], 3)
        s["median_time_ms"] = times[len(times) // 2] if times else None
        s["obvious"] = s["attempts"] >= min_n and s["correct_rate"] > rate
        s["label"] = OBVIOUS_LABEL if s["obvious"] else None
        out.append(s)
    return sorted(out, key=lambda s: (-s["obvious"], -s["correct_rate"], -s["attempts"]))


async def flagged_question_ids(db, question_ids: list[str]) -> set[str]:
    return {s["question_id"] for s in await question_stats(db, question_ids) if s["obvious"]}


# ---------------------------------------------------------------------------
# Гиперкоррекция: уверенная ошибка до урока → первое повторение связанных карточек чуть раньше
# ---------------------------------------------------------------------------

def _stems(text: str) -> set[str]:
    words = re.findall(r"[^\W\d_]{4,}", str(text or "").lower().replace("ё", "е"))
    return {w[:5] for w in words}


def item_answer_text(item: dict) -> str:
    if item.get("kind") == "choice":
        opts = item.get("options") or []
        a = item.get("answer")
        return opts[a] if isinstance(a, int) and 0 <= a < len(opts) else ""
    if item.get("kind") == "order":
        return " ".join(item.get("items") or [])
    return f"{item.get('answer', '')} {item.get('unit', '')}"


def link_cards(item: dict, cards: list[Card]) -> list[Card]:
    """Карточки, о которых вопрос: явные ссылки из генерации (тексты вопросов карточек), иначе — по общим словам
    вопроса и верного ответа с карточкой (не больше LINK_MAX_CARDS лучших)."""
    norm = lambda t: re.sub(r"\s+", " ", str(t or "").strip().lower())  # noqa: E731
    fronts = {norm(f) for f in item.get("cards") or []}
    if fronts:
        linked = [c for c in cards if norm(c.text) in fronts]
        if linked:
            return linked
    base = _stems(f"{item.get('q', '')} {item_answer_text(item)}")
    scored = sorted(((len(base & _stems(f"{c.text} {c.translation}")), c.id, c) for c in cards), key=lambda x: (-x[0], x[1]))
    return [c for score, _, c in scored if score >= LINK_MIN_OVERLAP][:LINK_MAX_CARDS]


async def apply_hypercorrection_flags(db, user_id: str, node_id: int) -> int:
    """При первом прохождении урока: карточки, связанные с вопросом предтеста, где ученик ошибся С УВЕРЕННОСТЬЮ,
    получают флаг гиперкоррекции. Карточки без такой ошибки не меняются. Возвращает число помеченных карточек."""
    if HYPERCORRECTION_FACTOR >= 1.0:
        return 0
    attempts = (await db.execute(select(PretestAttempt).where(
        PretestAttempt.user_id == user_id, PretestAttempt.node_id == node_id).order_by(PretestAttempt.created_at, PretestAttempt.id))).scalars().all()
    first: dict[str, PretestAttempt] = {}
    for a in attempts:
        first.setdefault(a.question_id, a)
    wrong_sure = [a.question_id for a in first.values() if not a.correct and a.confidence == "sure"]
    if not wrong_sure:
        return 0
    node = (await db.execute(select(KnowledgeNode).where(KnowledgeNode.id == node_id))).scalar_one_or_none()
    if not node:
        return 0
    cards = (await db.execute(select(Card).where(Card.user_id == user_id, Card.node_id == node_id, Card.state == 0))).scalars().all()
    ids: set[int] = set()
    for qid in wrong_sure:
        item = find_item(node, qid)
        if item:
            ids.update(c.id for c in link_cards(item, cards))
    if ids:
        await db.execute(update(Card).where(Card.id.in_(ids)).values(hypercorrection=True))
    return len(ids)


def adjust_first_review(card, old_state: int, new_state: int, now: datetime, next_review: datetime) -> datetime:
    """Первый интервал в днях карточки с флагом гиперкоррекции (переход New/Learning → Review) чуть короче; флаг снимается.
    Карточки без флага и все прочие переходы не меняются."""
    if not getattr(card, "hypercorrection", False) or new_state != 2 or old_state not in (0, 1):
        return next_review
    card.hypercorrection = False
    interval = next_review - now
    if interval <= timedelta(0) or HYPERCORRECTION_FACTOR >= 1.0:
        return next_review
    return now + min(interval, max(HYPERCORRECTION_MIN_INTERVAL, interval * HYPERCORRECTION_FACTOR))


# ---------------------------------------------------------------------------
# Перегенерация «слишком очевидных» вопросов (запускает администратор)
# ---------------------------------------------------------------------------

async def regenerate_obvious(db, limit: int = 10, calls: list | None = None) -> dict:
    """Новые вопросы для тем, где есть «слишком очевидный» вопрос: годные старые остаются, очевидные заменяются.
    Типичные ошибки новичков берутся из кэша узла (повторно не запрашиваются). Возвращает отчёт; БД не коммитит."""
    from app.services.ai_gateway.pretest_builder import build_pretests, ITEMS_PER_NODE
    calls = calls if calls is not None else []
    obvious = {s["question_id"] for s in await question_stats(db) if s["obvious"]}
    if not obvious:
        return {"obvious": 0, "nodes": 0, "replaced": 0}
    node_ids = [r[0] for r in (await db.execute(
        select(PretestAttempt.node_id).where(PretestAttempt.question_id.in_(obvious), PretestAttempt.node_id.isnot(None))
        .distinct())).all()]
    nodes = (await db.execute(select(KnowledgeNode).where(KnowledgeNode.id.in_(node_ids)).order_by(KnowledgeNode.id))).scalars().all()
    report = {"obvious": len(obvious), "nodes": 0, "replaced": 0, "failed": 0}
    for node in nodes[:max(0, limit)]:
        items = pretest_items(node)
        bad = [i for i in items if i["id"] in obvious]
        if not bad:
            continue
        cards = (await db.execute(select(Card).where(Card.node_id == node.id).order_by(Card.topological_rank))).scalars().all()
        if not cards:
            continue
        key = node.node_key
        path_map = {"nodes": [{"key": key, "name": node.name, "summary": node.summary}]}
        cards_by_node = {key: [{"text": c.text, "translation": strip_blur_markup(c.translation)} for c in cards]}
        cached = (node.pretest or {}).get("misconceptions") or []
        built, _ = await build_pretests(path_map, cards_by_node, [key], calls, misconceptions={key: cached} if cached else None,
                                        avoid={key: [i["q"] for i in bad]}, force=True)
        new_items = [i for i in (built.get(key) or {}).get("items", []) if i["id"] not in obvious]
        report["nodes"] += 1
        if not new_items:
            report["failed"] += 1
            continue
        keep = [i for i in items if i["id"] not in obvious and not i.get("legacy")]
        node.pretest = {"items": (keep + new_items)[:ITEMS_PER_NODE],
                        "misconceptions": (built.get(key) or {}).get("misconceptions") or cached,
                        "replaced": sorted({*((node.pretest or {}).get("replaced") or []), *(i["id"] for i in bad)})}
        report["replaced"] += len(bad)
    return report


__all__ = [
    "pretest_items", "pretest_payload", "find_item", "check_answer", "record_attempt", "question_stats",
    "flagged_question_ids", "link_cards", "apply_hypercorrection_flags", "adjust_first_review", "regenerate_obvious", "OBVIOUS_LABEL",
]
