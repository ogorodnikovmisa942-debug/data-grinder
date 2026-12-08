"""
Готовые колоды: загрузка написанной вручную колоды (JSON в data/decks/) в курс пользователя БЕЗ обращений к ИИ.

Колода превращается в тот же результат, что выдаёт конвейер нарезки (карта тем, уроки, карточки), и сохраняется
штатным save_learning_path: темы «Пути знаний», уроки (экраны + претест), карточки с дистракторами и тезисами,
вводный урок курса (поэтому платная догенерация вводного урока не запускается). Затем создаётся готовый план
экзамена: билет на каждую тему, тезисы эталона — из колоды. Ни одного платного вызова.

Формат колоды (format = "data-grinder-deck"):
  subject, title, deck_id, version, exam {title, default_days}, intro [экраны], links [{from, to, relation, label}],
  topics [{n, key, title, section, summary, outline [{text, variants}], pretest [{id, q, correct, wrong[3], why, change}],
           cards [{id, text, translation, secondary_text, answer_type, distractors[3], key_points?, example?, fact?, flags, change?}]}]
  fact — та же мысль, что в вопросе и ответе, утверждением (одно-два предложения): текст урока берёт её как есть
"""
import hashlib
import json
import random
import re
from datetime import date, timedelta
from pathlib import Path

from sqlalchemy import select, update

from app.core.timeutil import get_user_timezone, local_now
from app.database.models import Card, KnowledgeNode, NodeProgress, ReviewLog, Source
from app.services import lesson_paragraphs
from app.services.blur_markup import strip_blur_markup
from app.services.exam_prep import create_ready_plan
from app.services.knowledge_path import DECK_SOURCE_KIND, INTRO_KEY, find_duplicate_source, normalize_subject, save_learning_path

DECK_FORMAT = "data-grinder-deck"
DECKS_DIR = Path(__file__).resolve().parents[2] / "data" / "decks"
DECK_ID_RE = re.compile(r"^[a-z0-9_]{1,64}$")
MAX_TICKET_POINTS = 12          # столько тезисов учитывает проверка ответа (open_answer.MAX_POINTS)
MAX_LESSON_SCREENS = 12


class DeckError(ValueError):
    """Колода не найдена или собрана неверно."""


class DeckAlreadyImported(DeckError):
    """Колода уже загружена этому пользователю (повторная загрузка — только по явному запросу)."""

    def __init__(self, source_id: int):
        super().__init__("Эта колода уже загружена. Чтобы загрузить заново (прогресс сохранится), выберите замену.")
        self.source_id = source_id


# ---------------------------------------------------------------------------
# Чтение и проверка
# ---------------------------------------------------------------------------

def deck_path(deck_id: str) -> Path:
    if not DECK_ID_RE.match(deck_id or ""):
        raise DeckError("Недопустимое имя колоды.")
    path = DECKS_DIR / f"{deck_id}.json"
    if not path.is_file():
        raise DeckError("Колода не найдена.")
    return path


def load_deck(source: str | Path) -> dict:
    """Колода по имени (sudoustroystvo_2026) или по пути к файлу."""
    path = Path(source)
    if not (path.suffix == ".json" and path.is_file()):
        path = deck_path(str(source))
    try:
        deck = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as e:
        raise DeckError(f"Не удалось прочитать колоду: {e}") from e
    check_deck(deck)
    return deck


def check_deck(deck: dict) -> None:
    """Минимальная структурная проверка: всё, без чего импорт сломается или создаст мусор."""
    if not isinstance(deck, dict) or deck.get("format") != DECK_FORMAT:
        raise DeckError("Это не файл готовой колоды.")
    if not str(deck.get("subject") or "").strip() or not str(deck.get("deck_id") or "").strip():
        raise DeckError("В колоде нет предмета или идентификатора.")
    topics = deck.get("topics")
    if not isinstance(topics, list) or not topics:
        raise DeckError("В колоде нет тем.")
    keys, titles = set(), set()
    for t in topics:
        key, title = str(t.get("key") or ""), str(t.get("title") or "").strip()
        if not key or key in keys or not title or title in titles:
            raise DeckError(f"Тема без ключа или с повтором: {key or title!r}.")
        keys.add(key)
        titles.add(title)
        for c in t.get("cards") or []:
            if not str(c.get("text") or "").strip() or not str(c.get("translation") or "").strip():
                raise DeckError(f"Пустая карточка в теме {key}.")


def list_decks() -> list[dict]:
    """Готовые колоды из data/decks/ (для выбора в интерфейсе)."""
    out = []
    for path in sorted(DECKS_DIR.glob("*.json")):
        try:
            deck = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            continue
        if not isinstance(deck, dict) or deck.get("format") != DECK_FORMAT:
            continue
        topics = deck.get("topics") or []
        out.append({
            "id": path.stem, "title": deck.get("title"), "subject": deck.get("subject"), "version": deck.get("version"),
            "topics": len(topics), "cards": sum(len(t.get("cards") or []) for t in topics),
            "tickets": len(topics), "exam_days": (deck.get("exam") or {}).get("default_days"),
        })
    return out


_FACTS_CACHE: dict[str, tuple[float, str, dict[str, str]]] = {}      # путь → (mtime, предмет, {вопрос: fact})


def question_key(text: str) -> str:
    """Вопрос карточки для сопоставления с колодой: без разметки размытия, регистра, ё/е, пробелов и знаков по краям."""
    t = re.sub(r"\s+", " ", strip_blur_markup(str(text or ""))).strip().lower().replace("ё", "е")
    return t.strip(" ?!.…")


def ready_deck_facts(subject: str) -> dict[str, str]:
    """{вопрос: fact} по готовым колодам из data/decks с этим предметом (для карточек, импортированных до появления `fact`)."""
    want = normalize_subject(subject)
    out: dict[str, str] = {}
    for path in sorted(DECKS_DIR.glob("*.json")):
        try:
            mtime = path.stat().st_mtime
            cached = _FACTS_CACHE.get(str(path))
            if not cached or cached[0] != mtime:
                deck = json.loads(path.read_text(encoding="utf-8"))
                if not isinstance(deck, dict) or deck.get("format") != DECK_FORMAT:
                    _FACTS_CACHE[str(path)] = (mtime, "", {})
                else:
                    facts = {question_key(c.get("text")): str(c["fact"]).strip()
                             for t in deck.get("topics") or [] for c in t.get("cards") or [] if str(c.get("fact") or "").strip()}
                    _FACTS_CACHE[str(path)] = (mtime, normalize_subject(str(deck.get("subject") or "")), facts)
            _, deck_subject, facts = _FACTS_CACHE[str(path)]
        except (OSError, json.JSONDecodeError):
            continue
        if deck_subject and deck_subject == want:
            out.update(facts)
    return out


async def backfill_card_facts(db, cards: list[dict], subject: str) -> int:
    """Карточкам без `fact` (предмет пришёл из готовой колоды, импорт был раньше) подставляет fact из JSON колоды по тексту
    вопроса и сохраняет в базе. cards — словари {id, text, fact}; обновляются на месте. Возвращает число заполненных."""
    missing = [c for c in cards if not str(c.get("fact") or "").strip()]
    if not missing:
        return 0
    facts = ready_deck_facts(subject)
    if not facts:
        return 0
    done = 0
    for c in missing:
        fact = facts.get(question_key(c.get("text")))
        if fact:
            c["fact"] = fact
            await db.execute(update(Card).where(Card.id == c["id"]).values(fact=fact))
            done += 1
    return done


def deck_fingerprint(deck: dict) -> str:
    """Отпечаток колоды для Source.text_hash: одна колода = один материал, какой бы ни была версия."""
    return hashlib.sha256(f"deck:{deck['deck_id']}".encode("utf-8")).hexdigest()


# ---------------------------------------------------------------------------
# Колода → результат «конвейера» для save_learning_path
# ---------------------------------------------------------------------------

def pretest_check(p: dict) -> dict:
    """Претест колоды → вопрос проверки урока. Порядок вариантов перемешан детерминированно (верный не всегда первый)."""
    options = [p["correct"], *p["wrong"]]
    random.Random(p.get("id") or p["q"]).shuffle(options)
    return {"q": p["q"], "options": options, "answer": options.index(p["correct"]), "why": p.get("why") or ""}


def topic_pretest(t: dict) -> dict | None:
    """Претест колоды в формате нового предтеста (догадка, варианты, уверенность): вопросы проходят ту же проверку
    на очевидность, что и сгенерированные. Не прошедшие остаются только вопросом урока."""
    from app.services.ai_gateway.pretest_builder import normalize_pretest_item
    items = []
    for p in (t.get("pretest") or [])[:2]:
        raw = {"k": "choice", "q": p["q"], "options": [p["correct"], *p["wrong"]], "answer": 0, "why": p.get("why") or ""}
        item, _problems = normalize_pretest_item(raw)
        if item:
            items.append(item)
    return {"items": items, "misconceptions": []} if items else None


def topic_lesson(t: dict) -> dict:
    """Урок темы без ИИ: экран «о чём билет» и абзацы из тезисов эталонного ответа; претест — вопросом урока
    (приложение задаёт первый вопрос до урока как «угадай» и повторяет в конце)."""
    if t.get("outline"):
        intro = f"{t.get('label') or 'Билет'} {t['n']}. {t['title']}. {t.get('summary') or ''}"
    else:   # своя колода без тезисов: короткий экран-заглушка вместо урока
        intro = f"Тема «{t['title']}». {t.get('summary') or ''} Карточек в теме: {len(t.get('cards') or [])}."
    screens = [{"say": intro.strip(), "emo": "talk", "focus": []}]
    screens += [{"say": o["text"], "emo": "talk", "focus": []} for o in t.get("outline") or []]
    screens = screens[:MAX_LESSON_SCREENS]
    if len(screens) > 1:
        screens[-1]["emo"] = "happy"
    lesson = {"screens": screens, "check": [pretest_check(p) for p in (t.get("pretest") or [])[:2]]}
    # Связный текст вместо «по тезису на экран»; факты карточек, которых в тезисах нет, вписываются прозой
    cards = [{"id": c.get("id"), "text": c["text"], "translation": c["translation"], "fact": c.get("fact")} for c in t.get("cards") or []]
    return lesson_paragraphs.paragraphize(lesson, cards)


def intro_lesson(deck: dict) -> dict | None:
    screens = [{"say": s, "emo": "talk", "focus": []} for s in deck.get("intro") or [] if str(s).strip()]
    return {"screens": screens, "check": []} if len(screens) >= 3 else None


def ticket_points(t: dict) -> list[dict]:
    return [{"text": o["text"], "variants": list(o.get("variants") or [])[:8], "weight": float(o.get("weight") or 1.0)}
            for o in (t.get("outline") or [])[:MAX_TICKET_POINTS]]


def _card_fields(c: dict) -> dict:
    return {
        "text": c["text"].strip(),
        "translation": c["translation"].strip(),
        "secondary_text": (c.get("secondary_text") or "").strip(),
        "example": (c.get("example") or "").strip(),
        "fact": (str(c.get("fact") or "").strip() or None),
        "answer_type": c.get("answer_type"),
        "distractors": list(c.get("distractors") or []) or None,
        "key_points": c.get("key_points") or None,
        "initial_difficulty_tier": c.get("difficulty") or "medium",
        "layer": int(c.get("layer", 1)),
        "mnemonic": None,
        "change_id": c.get("change") or ("flash" if "⚡" in (c.get("flags") or []) else None),
    }


def deck_to_path_result(deck: dict) -> dict:
    """Карта тем: первый раздел (общие понятия) — ярус 0, остальные — ярус 1. Пререквизитов нет: все темы открыты сразу
    (до экзамена неделя, идти можно по плану дней в любом порядке)."""
    topics = deck["topics"]
    first_section = topics[0].get("section")
    key_by_n = {t["n"]: t["key"] for t in topics if "n" in t}
    nodes = [{
        "key": t["key"], "name": t["title"][:120], "tier": 0 if t.get("section") == first_section else 1,
        "parent": None, "prereqs": [], "order": i, "summary": t.get("summary") or "",
        "src": f"{t.get('label') or 'Билет'} {t['n']}" if "n" in t else "", "kind": "core",
    } for i, t in enumerate(topics, 1)]
    edges = [{"from": key_by_n[e["from"]], "to": key_by_n[e["to"]], "relation": e.get("relation") or "depends_on",
              "label": (e.get("label") or "")[:60]}
             for e in deck.get("links") or [] if e.get("from") in key_by_n and e.get("to") in key_by_n]
    packs = {t["key"]: {"lesson": topic_lesson(t), "cards": [_card_fields(c) for c in t.get("cards") or []],
                        "pretest": topic_pretest(t)} for t in topics}
    return {
        "map": {"title": deck.get("title") or deck["subject"], "domain": "generic", "source_type": "notes",
                "nodes": nodes, "edges": edges},
        "packs": packs, "intro": intro_lesson(deck), "facts": {}, "source_type": "notes",
    }


def deck_meta(deck: dict, ticket_ns: set[int]) -> dict:
    """Что приложение хранит от колоды в плане экзамена: план по дням (какие билеты когда) и таблица «что изменилось»."""
    days = [{"day": int(d["day"]), "tickets": [n for n in d.get("tickets") or [] if n in ticket_ns],
             "todo": str(d.get("todo") or "")[:400]}
            for d in deck.get("plan") or [] if d.get("day")]
    changes = [{"id": str(c["id"])[:40], "what": str(c.get("what") or "")[:200], "before": str(c.get("before") or "")[:400],
                "now": str(c.get("now") or "")[:600]} for c in deck.get("changes") or [] if c.get("id")]
    return {"deck_id": deck.get("deck_id"), "plan": days, "changes": changes}


# ---------------------------------------------------------------------------
# Перенос прогресса при повторной загрузке
# ---------------------------------------------------------------------------

CARD_PROGRESS_FIELDS = ("difficulty", "stability", "state", "last_review", "next_review", "lapses")
CARD_MARK_FIELDS = ("is_anchored", "mnemonic", "has_seen_intro", "intro_phase", "marks", "lesson_flag", "is_suspended",
                    "user_analogy", "hypercorrection")
_NORM_RE = re.compile(r"[\W_]+", re.UNICODE)


def norm_text(text: str | None) -> str:
    """Вопрос карточки без регистра, пробелов и знаков препинания: по нему находим «ту же» карточку в новой версии колоды."""
    return _NORM_RE.sub(" ", (text or "").lower().replace("ё", "е")).strip()


async def snapshot_progress(db, user_id: str, subject: str, source_id: int) -> dict:
    """Что пользователь успел сделать в прежней загрузке колоды: карточки (по тексту вопроса, с историей повторений),
    пройденные уроки (по названию темы) и вводный урок курса. Снимок берём ДО замены, потому что замена удаляет старые строки."""
    cards: dict[str, list[dict]] = {}
    rows = (await db.execute(select(Card).where(Card.user_id == user_id, Card.source_id == source_id)
                             .order_by(Card.id))).scalars().all()
    log_cols = [c.name for c in ReviewLog.__table__.columns if c.name not in ("id", "card_id")]
    for c in rows:
        logs = (await db.execute(select(ReviewLog).where(ReviewLog.card_id == c.id).order_by(ReviewLog.id))).scalars().all()
        cards.setdefault(norm_text(c.text), []).append({
            **{f: getattr(c, f) for f in CARD_PROGRESS_FIELDS + CARD_MARK_FIELDS},
            "logs": [{f: getattr(lg, f) for f in log_cols} for lg in logs],
        })
    lessons: dict[str, dict] = {}
    node_rows = (await db.execute(
        select(KnowledgeNode.id, KnowledgeNode.name, KnowledgeNode.node_key).where(
            KnowledgeNode.user_id == user_id,
            (KnowledgeNode.source_id == source_id) | (KnowledgeNode.node_key == INTRO_KEY),
            KnowledgeNode.subject == subject)
    )).all()
    for node_id, name, key in node_rows:
        pr = (await db.execute(select(NodeProgress).where(NodeProgress.user_id == user_id, NodeProgress.node_id == node_id)
                               )).scalar_one_or_none()
        if pr:
            lessons["\0intro" if key == INTRO_KEY else name] = {
                "lesson_done": pr.lesson_done, "checkpoint_score": pr.checkpoint_score, "lesson_done_at": pr.lesson_done_at}
    return {"cards": cards, "lessons": lessons}


async def restore_progress(db, user_id: str, source_id: int, snap: dict) -> dict:
    """Переносит снимок на заново созданные карточки и темы той же колоды. Новые карточки остаются «чистыми»,
    пропавшие из новой версии — не возвращаются."""
    kept = reset = 0
    new_cards = (await db.execute(select(Card).where(Card.user_id == user_id, Card.source_id == source_id)
                                  .order_by(Card.id))).scalars().all()
    for c in new_cards:
        queue = snap["cards"].get(norm_text(c.text))
        if not queue:
            reset += 1
            continue
        old = queue.pop(0)
        if old["logs"] or old["last_review"] is not None or old["state"]:
            for f in CARD_PROGRESS_FIELDS:
                setattr(c, f, old[f])
        for f in CARD_MARK_FIELDS:
            if old[f] not in (None, False, 0):
                setattr(c, f, old[f])
        for lg in old["logs"]:
            db.add(ReviewLog(card_id=c.id, **lg))
        kept += 1
    lessons = 0
    nodes = (await db.execute(select(KnowledgeNode).where(
        KnowledgeNode.user_id == user_id, (KnowledgeNode.source_id == source_id) | (KnowledgeNode.node_key == INTRO_KEY)))).scalars().all()
    for n in nodes:
        pr = snap["lessons"].get("\0intro" if n.node_key == INTRO_KEY else n.name)
        if not pr:
            continue
        have = (await db.execute(select(NodeProgress).where(NodeProgress.user_id == user_id, NodeProgress.node_id == n.id)
                                 )).scalar_one_or_none()
        if not have:
            db.add(NodeProgress(user_id=user_id, node_id=n.id, **pr))
            lessons += 1
    await db.flush()
    return {"kept": kept, "new": reset, "removed": sum(len(q) for q in snap["cards"].values()), "lessons": lessons}


# ---------------------------------------------------------------------------
# Импорт
# ---------------------------------------------------------------------------

async def import_deck(db, user_id: str, deck: dict, exam_date: date | None = None, replace: bool = False,
                      with_exam: bool = True) -> dict:
    """Загружает колоду пользователю: темы, уроки, карточки и (with_exam) готовый план экзамена. Коммитит сам.
    Повторная загрузка той же колоды — только с replace=True: колода заменяется новой версией, а прогресс сохраняется:
    карточки с тем же вопросом сохраняют память (FSRS), историю повторений и отметки, пройденные уроки тем с тем же
    названием остаются пройденными; новые карточки начинаются с нуля, пропавшие из колоды — удаляются."""
    check_deck(deck)
    subject = normalize_subject(deck["subject"])
    fingerprint = deck_fingerprint(deck)
    existing = await find_duplicate_source(db, user_id, subject, fingerprint)
    if existing and not replace:
        raise DeckAlreadyImported(existing.id)

    snap = await snapshot_progress(db, user_id, subject, existing.id) if existing else None
    info = await save_learning_path(
        db, user_id, subject, deck_to_path_result(deck), source_name=deck.get("title") or deck["subject"],
        text_hash=fingerprint, chars=0, cost_usd=0.0, replace_source_id=existing.id if existing else None,
    )
    (await db.get(Source, info["source_id"])).kind = DECK_SOURCE_KIND      # по этому признаку урок знает, что курс из колоды
    carried = await restore_progress(db, user_id, info["source_id"], snap) if snap else None
    rows = (await db.execute(
        select(KnowledgeNode.id, KnowledgeNode.name).where(KnowledgeNode.source_id == info["source_id"])
    )).all()
    node_by_name = {name: node_id for node_id, name in rows}

    result = {
        "status": "success", "subject": subject, "title": deck.get("title"), "source_id": info["source_id"],
        "nodes": info["nodes"], "cards": info["cards"], "replaced": bool(existing), "carried": carried, "plan_id": None, "tickets": 0,
        "exam_date": None,
    }
    if with_exam:
        if exam_date is None:
            days = int((deck.get("exam") or {}).get("default_days") or 7)
            exam_date = local_now(await get_user_timezone(db, user_id)).date() + timedelta(days=days)
        tickets = [{
            "n": t.get("n", i), "question": t.get("question") or t["title"], "node_ids": [node_by_name[t["title"][:120]]],
            "points": ticket_points(t), "changes": list(t.get("changes") or []),
        } for i, t in enumerate(deck["topics"], 1) if t.get("outline")]
        tickets += [{"n": u["n"], "question": u["question"], "node_ids": [], "points": [], "missing": True}
                    for u in deck.get("unanswered") or []]     # вопросы без ответа: эталон впишет пользователь
        if tickets:     # колода без билетов (своя, из Anki) обходится без плана экзамена
            plan = await create_ready_plan(db, user_id, subject, (deck.get("exam") or {}).get("title") or "Билеты",
                                           exam_date, tickets, deck_meta=deck_meta(deck, {t["n"] for t in tickets}))
            result.update(plan_id=plan.id, tickets=len(tickets), exam_date=exam_date.isoformat(),
                          missing=sum(1 for t in tickets if t.get("missing")))
    await db.commit()
    return result
