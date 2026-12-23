"""
Дуэли «против записи»: двое отвечают на одни и те же вопросы каждый в своё время.

Вызвавший играет первым. Соперник по ссылке играет против его записи: клиент показывает, на какой секунде тот ответил,
и его дразнилку. Верный ответ клиент узнаёт только после своего; время считает сервер.
Очки: 100 за верный ответ и до 10 за скорость — больше верных ответов всегда побеждает, скорость решает только при равенстве.
Дразнилки — только заготовленные «эмоция кота + фраза» (data/duel_taunts.json); получатель может их выключить.
Повторения и готовность к экзамену дуэль не меняет.
"""
import html
import json
import random
import re
import secrets
from datetime import timedelta
from pathlib import Path

from sqlalchemy import or_, select, update
from sqlalchemy.orm import selectinload

from app.core.config import settings
from app.core.timeutil import local_now
from app.database.models import Duel, DuelRun, UserSetting, utc_now
from app.services.blur_markup import strip_blur_markup
from app.services.deck_import import list_decks, load_deck
from app.services.study_groups import display_name_for

QUESTIONS = 7
LIMIT_MS = 20_000
GRACE_MS = 3_000            # дорога до сервера и обратно
POINTS_CORRECT = 100
POINTS_SPEED = 10           # × QUESTIONS < POINTS_CORRECT
FAST_MS = 5_000
MAX_TEXT = 120              # длиннее за 20 секунд с телефона не прочитать
RECENT_DUELS = 10           # вопросы последних дуэлей по возможности не повторяем
NOTICE_DELAY = timedelta(seconds=45)   # успеть выбрать прощальную дразнилку
DUEL_PAYLOAD_PREFIX = "d_"
CODE_RE = re.compile(r"^[A-Za-z0-9_-]{4,16}$")
TAUNTS_FILE = Path(__file__).resolve().parents[2] / "data" / "duel_taunts.json"
# Кот с эмоцией для сообщений в Telegram: уши и мордочка, как первый кадр LESSON_CAT в 09_lesson.js
CAT_FACES = {
    "tongue": (r"  /\_/\  ", " ( ^p^ ) "), "smug": (r"  /\_/\  ", " ( <.< ) "), "cool": (r"  /\_/\  ", " ( #_# ) "),
    "angry": (r"  /\_/\ #", " ( >.< ) "), "king": (r"  /\M/\  ", " ( ^w^ ) "), "wink": (r"  /\_/\  ", " ( ^.~ ) "),
    "happy": (r"  /\_/\  ", " ( ^w^ ) "), "proud": (r"* /\_/\ *", " ( *.* ) "), "cheer": (r"* /\_/\ *", " ( ^o^ ) "),
    "sad": (r"  /\_/\  ", " ( T.T )'"), "sleepy": (r"  /\_/\ z", " ( u.u ) "), "think": (r"  /\_/\ ?", " ( -.- ) "),
    "confused": (r"  /\_/\ ?", " ( o.O ) "), "surprised": (r"  /\_/\ !", " ( O.O ) "),
}
CAT_PAWS = ' (") (") '
MOMENTS = ("call", "right", "wrong", "fast", "ahead", "behind", "win", "lose", "draw")


class DuelError(ValueError):
    """Действие в дуэли невозможно (сообщение показывается человеку)."""


def parse_duel_payload(payload: str | None) -> str | None:
    p = (payload or "").strip()
    code = p[len(DUEL_PAYLOAD_PREFIX):] if p.startswith(DUEL_PAYLOAD_PREFIX) else ""
    return code if CODE_RE.match(code) else None


def invite_link(code: str) -> str:
    bot = (settings.TELEGRAM_BOT_USERNAME or "").lstrip("@")
    return f"https://t.me/{bot}?start={DUEL_PAYLOAD_PREFIX}{code}" if bot else ""


def load_taunts() -> dict[str, list[dict]]:
    try:
        raw = json.loads(TAUNTS_FILE.read_text(encoding="utf-8"))
        return {m: [{"cat": c, "text": t} for c, t in raw.get(m) or []] for m in MOMENTS}
    except (OSError, ValueError, TypeError, AttributeError) as e:
        print(f"[Duels] Не прочитан {TAUNTS_FILE.name}: {e}")     # дуэль без дразнилок лучше, чем никакой
        return {m: [] for m in MOMENTS}


# ---------------------------------------------------------------------------
# Вопросы
# ---------------------------------------------------------------------------

def _clean(text) -> str:
    """Без разметки и точки в конце: в колодах точка стоит обычно только у верного ответа."""
    return strip_blur_markup(str(text or "")).strip().removesuffix(".")


def question_pool(deck: dict) -> list[dict]:
    raw = []
    for t in deck.get("topics") or []:
        raw += [(p.get("q"), p.get("correct"), p.get("wrong"), p.get("why")) for p in t.get("pretest") or []]
        raw += [(c.get("text"), c.get("translation"), c.get("distractors"), c.get("example")) for c in t.get("cards") or []]
    out = []
    for q, correct, wrong, why in raw:
        q = strip_blur_markup(str(q or "")).strip()
        options = [_clean(correct), *(_clean(w) for w in (wrong or [])[:3])]
        if q and len(options) == 4 and all(options) and len(set(options)) == 4 and max(map(len, [q, *options])) <= MAX_TEXT:
            out.append({"q": q, "options": options, "why": strip_blur_markup(str(why or ""))})
    return out


def pick_questions(deck: dict, used: set[str]) -> list[dict]:
    pool = question_pool(deck)
    if len(pool) < QUESTIONS:
        raise DuelError("В этой колоде мало коротких вопросов для дуэли.")
    random.shuffle(pool)
    pool.sort(key=lambda x: x["q"] in used)      # сортировка устойчивая: новые в случайном порядке, потом виденные
    out = []
    for x in pool[:QUESTIONS]:
        options = random.sample(x["options"], 4)
        out.append({"q": x["q"], "options": options, "answer": options.index(x["options"][0]), "why": x["why"]})
    return out


# ---------------------------------------------------------------------------
# Создание и вход
# ---------------------------------------------------------------------------

def _mine(user_id: str):
    return or_(Duel.creator_id == user_id, Duel.opponent_id == user_id)


async def get_duel(db, user_id: str, duel_id: int) -> Duel:
    duel = (await db.execute(select(Duel).options(selectinload(Duel.runs)).where(Duel.id == duel_id, _mine(user_id))
                             .execution_options(populate_existing=True))).scalar_one_or_none()
    if not duel:
        raise LookupError("Дуэль не найдена.")
    return duel


def _run(duel: Duel, user_id: str | None) -> DuelRun | None:
    return next((r for r in duel.runs if r.user_id == user_id), None)


def _rival_id(duel: Duel, user_id: str) -> str | None:
    return duel.opponent_id if user_id == duel.creator_id else duel.creator_id


async def _used_questions(db, users: list[str]) -> set[str]:
    rows = (await db.execute(select(Duel.questions).where(or_(Duel.creator_id.in_(users), Duel.opponent_id.in_(users)))
                             .order_by(Duel.id.desc()).limit(RECENT_DUELS))).scalars().all()
    return {q["q"] for qs in rows for q in qs}


async def create_duel(db, user_id: str, deck_id: str | None = None, rematch_of: int | None = None,
                      first_name: str | None = None) -> Duel:
    opponent = None
    if rematch_of:
        old = await get_duel(db, user_id, rematch_of)
        if not _finished(old):
            raise DuelError("Эта дуэль ещё не закончена.")
        existing = (await db.execute(select(Duel.id).where(Duel.rematch_of == old.id))).scalar()
        if existing:                              # второе нажатие или соперник уже вызвал первым
            return await get_duel(db, user_id, existing)
        deck_id, opponent = old.deck_id, _rival_id(old, user_id)
    else:
        # Недоигранный собственный вызов продолжаем, а не плодим новые
        for d in (await db.execute(select(Duel).options(selectinload(Duel.runs)).where(
                Duel.creator_id == user_id, Duel.opponent_id.is_(None)).order_by(Duel.id.desc()).limit(5))).scalars():
            if not _run(d, user_id).finished_at and deck_id in (None, d.deck_id):
                return d
    decks = [d["id"] for d in list_decks()]
    if not decks:
        raise DuelError("Готовых колод для дуэли пока нет.")
    deck_id = deck_id or decks[0]
    if deck_id not in decks:
        raise LookupError("Колода не найдена.")
    deck = load_deck(deck_id)
    duel = Duel(code=secrets.token_urlsafe(8), deck_id=deck_id, title=str(deck["subject"]), creator_id=user_id, opponent_id=opponent,
                questions=pick_questions(deck, await _used_questions(db, [user_id, opponent] if opponent else [user_id])),
                rematch_of=rematch_of)
    duel.runs.append(DuelRun(user_id=user_id, display_name=await display_name_for(db, user_id, first_name) or "Соперник",
                             answers=[], taunts={}))
    db.add(duel)
    await db.commit()
    return await get_duel(db, user_id, duel.id)


async def join_duel(db, user_id: str, code: str, first_name: str | None = None) -> Duel:
    duel_id, creator = (await db.execute(select(Duel.id, Duel.creator_id).where(Duel.code == (code or "")))).first() or (None, None)
    if not duel_id:
        raise LookupError("Дуэль не найдена: проверьте ссылку.")
    if creator != user_id:
        # Место одно: кто первым открыл ссылку, тот и соперник
        await db.execute(update(Duel).where(Duel.id == duel_id, Duel.opponent_id.is_(None)).values(opponent_id=user_id))
        await db.commit()
    try:
        duel = await get_duel(db, user_id, duel_id)
    except LookupError:
        raise DuelError("Этот вызов уже принял кто-то другой. Бросьте свой!")
    if creator != user_id and not _run(duel, creator).finished_at:
        return duel
    return await _ensure_run(db, duel, user_id, first_name)


async def _ensure_run(db, duel: Duel, user_id: str, first_name: str | None = None) -> Duel:
    if _run(duel, user_id):
        return duel
    db.add(DuelRun(duel_id=duel.id, user_id=user_id, answers=[], taunts={},
                   display_name=await display_name_for(db, user_id, first_name) or "Соперник"))
    await db.commit()
    return await get_duel(db, user_id, duel.id)


# ---------------------------------------------------------------------------
# Игра
# ---------------------------------------------------------------------------

def points(correct: bool, ms: int) -> int:
    return POINTS_CORRECT + round(POINTS_SPEED * (1 - min(ms, LIMIT_MS) / LIMIT_MS)) if correct else 0


async def start_question(db, user_id: str, duel_id: int, first_name: str | None = None) -> dict:
    """Текущий вопрос. Повторный вызов (перезагрузка страницы) не обнуляет время."""
    duel = await get_duel(db, user_id, duel_id)
    if user_id != duel.creator_id and not _run(duel, duel.creator_id).finished_at:
        raise DuelError("Соперник ещё не сыграл свою часть.")
    duel = await _ensure_run(db, duel, user_id, first_name)
    run = _run(duel, user_id)
    if run.finished_at:
        raise DuelError("Вы уже сыграли эту дуэль.")
    now = utc_now()
    if run.question_started_at is None:
        run.question_started_at = now
        await db.commit()
    i = len(run.answers)
    q = duel.questions[i]
    rival = _run(duel, _rival_id(duel, user_id))
    rival_answer = rival.answers[i] if rival and len(rival.answers) > i else None
    return {
        "index": i, "question": q["q"], "options": q["options"], "limit_ms": LIMIT_MS,
        "elapsed_ms": int((now - run.question_started_at).total_seconds() * 1000),
        "rival_ms": rival_answer["ms"] if rival_answer else None,     # верно ли — только после своего ответа
    }


async def answer_question(db, user_id: str, duel_id: int, index: int, choice: int | None) -> dict:
    duel = await get_duel(db, user_id, duel_id)
    run = _run(duel, user_id)
    if not run or index > len(run.answers) or index >= len(duel.questions):
        raise DuelError("Этот вопрос ещё не открыт.")
    q = duel.questions[index]
    if index == len(run.answers):                 # иначе повтор запроса: отдаём уже записанное
        if run.question_started_at is None:
            raise DuelError("Этот вопрос ещё не открыт.")
        now = utc_now()
        ms = int((now - run.question_started_at).total_seconds() * 1000)
        if ms > LIMIT_MS + GRACE_MS:
            choice = None
        ms = min(ms, LIMIT_MS)
        correct = choice == q["answer"]
        run.answers = [*run.answers, {"choice": choice, "ms": ms, "correct": correct, "points": points(correct, ms)}]
        run.question_started_at = None
        if len(run.answers) == len(duel.questions):
            run.finished_at = now
        await db.commit()
    mine = run.answers[index]
    rival = _run(duel, _rival_id(duel, user_id))
    rival_answer = rival.answers[index] if rival and len(rival.answers) > index else None
    muted = await taunts_off(db, user_id)
    return {
        "answer": q["answer"], "why": q["why"], "mine": mine, "rival": rival_answer,
        "rival_taunt": None if muted or not rival else (rival.taunts or {}).get(str(index)),
        "moments": _question_moments(run, rival, index), "finished": run.finished_at is not None,
    }


def _score(run: DuelRun | None, upto: int | None = None) -> int:
    return sum(a["points"] for a in (run.answers if run else [])[:upto])


def _question_moments(run: DuelRun, rival: DuelRun | None, index: int) -> list[str]:
    a = run.answers[index]
    out = ["fast"] if a["correct"] and a["ms"] <= FAST_MS else []
    out.append("right" if a["correct"] else "wrong")
    if rival and len(rival.answers) > index:
        diff = _score(run, index + 1) - _score(rival, index + 1)
        if diff:
            out.append("ahead" if diff > 0 else "behind")
    return out


def _finished(duel: Duel) -> bool:
    return len(duel.runs) == 2 and all(r.finished_at for r in duel.runs)


def outcome(duel: Duel, user_id: str) -> str | None:
    if not _finished(duel):
        return None
    diff = _score(_run(duel, user_id)) - _score(_run(duel, _rival_id(duel, user_id)))
    return "win" if diff > 0 else "lose" if diff < 0 else "draw"


async def send_taunt(db, user_id: str, duel_id: int, slot: str, moment: str, number: int) -> dict:
    """Дразнилка из списка: к своему отвеченному вопросу или прощальная (final). На место — одна, можно заменить."""
    duel = await get_duel(db, user_id, duel_id)
    run = _run(duel, user_id)
    if not run:
        raise DuelError("Сначала сыграйте.")
    if slot == "final":
        allowed = [outcome(duel, user_id) or "call"] if run.finished_at else []
    else:
        allowed = _question_moments(run, _run(duel, _rival_id(duel, user_id)), int(slot)) if int(slot) < len(run.answers) else []
    options = load_taunts().get(moment) or []
    if moment not in allowed or not 0 <= number < len(options):
        raise DuelError("Эта дразнилка сейчас недоступна.")
    run.taunts = {**(run.taunts or {}), slot: options[number]}
    await db.commit()
    return options[number]


# ---------------------------------------------------------------------------
# Показ
# ---------------------------------------------------------------------------

async def taunts_off(db, user_id: str) -> bool:
    return bool((await db.execute(select(UserSetting.duel_taunts_off).where(UserSetting.user_id == user_id))).scalar())


async def set_taunts_off(db, user_id: str, off: bool) -> None:
    await db.execute(update(UserSetting).where(UserSetting.user_id == user_id).values(duel_taunts_off=off))
    await db.commit()


async def head_to_head(db, user_id: str, rival_id: str | None) -> dict:
    out = {"win": 0, "lose": 0, "draw": 0}
    if rival_id:
        for d in (await db.execute(select(Duel).options(selectinload(Duel.runs)).where(or_(
                (Duel.creator_id == user_id) & (Duel.opponent_id == rival_id),
                (Duel.creator_id == rival_id) & (Duel.opponent_id == user_id))))).scalars():
            if (res := outcome(d, user_id)):
                out[res] += 1
    return out


def _status(duel: Duel, user_id: str) -> str:
    """play — мой ход, wait — ждём соперника, open — вызов готов, но ссылку никто не принял, done — итог."""
    if _finished(duel):
        return "done"
    mine = _run(duel, user_id)
    if user_id == duel.creator_id:
        if not mine.finished_at:
            return "play"
        return "wait" if duel.opponent_id else "open"
    return "play" if _run(duel, duel.creator_id).finished_at else "wait"


def brief(duel: Duel, user_id: str) -> dict:
    mine, rival = _run(duel, user_id), _run(duel, _rival_id(duel, user_id))
    return {
        "id": duel.id, "title": duel.title, "status": _status(duel, user_id), "result": outcome(duel, user_id),
        "rival": rival.display_name if rival else None, "started": bool(mine and (mine.answers or mine.question_started_at)),
        "my_correct": sum(a["correct"] for a in mine.answers) if mine else 0,
        "rival_correct": sum(a["correct"] for a in rival.answers) if rival and _finished(duel) else None,
    }


async def duel_state(db, user_id: str, duel: Duel) -> dict:
    mine, rival_id = _run(duel, user_id), _rival_id(duel, user_id)
    rival = _run(duel, rival_id)
    n = len(mine.answers) if mine else 0
    done = bool(mine and mine.finished_at)
    muted = await taunts_off(db, user_id)
    link = invite_link(duel.code)
    seen = rival.answers[:None if done else n] if rival else []      # вперёд своих ответов чужие не показываем
    return {
        **brief(duel, user_id), "deck_id": duel.deck_id, "total": len(duel.questions), "index": n,
        "me": {"name": mine.display_name if mine else "Вы", "answers": mine.answers if mine else [], "score": _score(mine)},
        "opponent": {"name": rival.display_name, "answers": seen, "score": sum(a["points"] for a in seen),
                     "taunts": {} if muted else {k: v for k, v in (rival.taunts or {}).items()
                                                 if (done if k == "final" else int(k) < len(seen))}} if rival else None,
        "head_to_head": await head_to_head(db, user_id, rival_id),
        "taunts": load_taunts(), "taunts_off": muted,
        "invite_link": link if duel.creator_id == user_id and not duel.opponent_id and done else None,
        "review": [{"question": q["q"], "answer": q["options"][q["answer"]], "why": q["why"],
                    "correct": a["correct"]} for q, a in zip(duel.questions, mine.answers)] if done else [],
    }


async def duel_list(db, user_id: str) -> dict:
    duels = (await db.execute(select(Duel).options(selectinload(Duel.runs)).where(_mine(user_id))
                              .order_by(Duel.id.desc()).limit(20))).scalars().all()
    items = [brief(d, user_id) for d in duels]
    order = {"play": 0, "open": 1, "wait": 1, "done": 2}
    items.sort(key=lambda x: order[x["status"]])
    return {"duels": items, "my_turn": sum(1 for x in items if x["status"] == "play" and x["rival"]),
            "taunts_off": await taunts_off(db, user_id),
            "decks": [{"id": d["id"], "title": d["subject"]} for d in list_decks()]}


# ---------------------------------------------------------------------------
# Сообщения в Telegram: одно о реванше, одно об итоге. Дразнилка — внутри, отдельно не приходит
# ---------------------------------------------------------------------------

def _taunt_line(run: DuelRun, muted: bool) -> str:
    t = None if muted else (run.taunts or {}).get("final")
    if not t:
        return ""
    cat = "\n".join((*CAT_FACES.get(t.get("cat"), CAT_FACES["happy"]), CAT_PAWS))
    return f"\n\n<pre>{html.escape(cat, quote=False)}</pre>\n«{html.escape(t['text'])}»"


def result_text(duel: Duel, user_id: str, muted: bool) -> str:
    mine, rival = _run(duel, user_id), _run(duel, _rival_id(duel, user_id))
    name = html.escape(rival.display_name)
    a, b = (sum(x["correct"] for x in r.answers) for r in (mine, rival))
    head = {"win": f"Вы победили: {name} проигрывает {b}:{a}.", "lose": f"{name} побеждает вас {b}:{a}.",
            "draw": f"Ничья с {name}, {a}:{b}."}[outcome(duel, user_id)]
    if a == b and outcome(duel, user_id) != "draw":
        head += " Решила скорость."
    return head + _taunt_line(rival, muted)


async def pending_notices(db, now) -> list[tuple[Duel, str, str]]:
    """(дуэль, кому, текст). Ночью не шлём (утром дойдёт), при «Никогда» в напоминаниях — не шлём совсем."""
    from app.services.notifications import is_quiet_hour
    out = []
    duels = (await db.execute(select(Duel).options(selectinload(Duel.runs)).where(
        Duel.opponent_id.is_not(None), Duel.result_notified_at.is_(None)))).scalars().all()
    for d in duels:
        creator = _run(d, d.creator_id)
        rival = _run(d, d.opponent_id)
        if rival is None and d.rematch_of and d.call_notified_at is None and creator.finished_at:
            field, to, since = "call_notified_at", d.opponent_id, creator.finished_at
        elif _finished(d) and d.result_notified_at is None:
            field, to, since = "result_notified_at", d.creator_id, rival.finished_at
        else:
            continue
        if now - since < NOTICE_DELAY:
            continue
        tz, mode, muted = (await db.execute(select(UserSetting.timezone, UserSetting.notify_mode, UserSetting.duel_taunts_off)
                                            .where(UserSetting.user_id == to))).first() or (None, None, None)
        if mode != "off" and is_quiet_hour(local_now(tz, now).hour):
            continue
        setattr(d, field, now)
        if mode == "off":
            continue
        text = result_text(d, to, bool(muted)) if field == "result_notified_at" else (
            f"{html.escape(creator.display_name)} требует реванш." + _taunt_line(creator, bool(muted)))
        out.append((d, to, text))
    await db.commit()                # отметка до отправки: сбой Telegram не превращается в повторы
    return out


async def send_duel_notices(bot=None) -> None:
    from app.database.session import AsyncSessionLocal
    from app.services.notifications import send_telegram_alert
    async with AsyncSessionLocal() as db:
        notices = await pending_notices(db, utc_now())
    for duel, to, text in notices:
        await send_telegram_alert(to, text, bot=bot, open_button=("Открыть дуэль", f"#duel_{duel.code}"))
