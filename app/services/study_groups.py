"""
Учебные группы с накопительным рейтингом.

Группа — одноклассники, которые готовятся к одному предмету. Очки считаются по уже записанным данным, с момента входа
(без недель и сбросов):
- +1 за своевременное повторение: карточка предмета была к сроку (повторение «раньше срока» и штурм не считаются),
  не больше одного раза на карточку в сутки;
- +10 за пройденный урок темы предмета;
- +5 за билет, отвеченный письменно (проверка в симуляторе), не больше одного раза на билет в сутки.
Готовность к экзамену показывается рядом, но в очки не входит.
"""
import re
import secrets

from sqlalchemy import and_, distinct, func, or_, select

from app.core.config import settings
from app.database.models import (
    Card, KnowledgeNode, LearningEvent, NodeProgress, ReviewLog, StudyGroup, StudyGroupMember, UserSession, utc_now,
)
from app.services.knowledge_path import normalize_subject

POINTS_REVIEW = 1
POINTS_LESSON = 10
POINTS_TICKET = 5
MAX_MEMBERS = 50
READINESS_MAX_MEMBERS = 20       # готовность считается по каждому участнику отдельным запросом: в больших группах — только своя
TICKET_EVENT = "ticket_answer"   # LearningEvent: билет отвечен письменно (пишет симулятор экзамена)
GROUP_PAYLOAD_PREFIX = "g_"
CODE_RE = re.compile(r"^[A-Za-z0-9_-]{4,16}$")


class GroupError(ValueError):
    """Действие с группой невозможно (сообщение показывается человеку)."""


def parse_group_payload(payload: str | None) -> str | None:
    """Код группы из параметра /start или start_param (`g_<код>`); иначе None."""
    p = (payload or "").strip()
    if not p.startswith(GROUP_PAYLOAD_PREFIX):
        return None
    code = p[len(GROUP_PAYLOAD_PREFIX):]
    return code if CODE_RE.match(code) else None


def invite_link(code: str) -> str:
    bot = (settings.TELEGRAM_BOT_USERNAME or "").lstrip("@")
    return f"https://t.me/{bot}?start={GROUP_PAYLOAD_PREFIX}{code}" if bot else ""


def webapp_link(code: str) -> str:
    """Прямая ссылка на мини-приложение (работает, если у бота настроено главное мини-приложение)."""
    bot = (settings.TELEGRAM_BOT_USERNAME or "").lstrip("@")
    return f"https://t.me/{bot}?startapp={GROUP_PAYLOAD_PREFIX}{code}" if bot else ""


def group_brief(group: StudyGroup) -> dict:
    link = invite_link(group.code)
    return {
        "title": group.title, "code": group.code, "subject": group.subject, "invite_link": link,
        "webapp_link": webapp_link(group.code),
        "invite_text": f"Присоединяйтесь к группе «{group.title}»: {link}" if link else f"Код группы «{group.title}»: {group.code}",
    }


# ---------------------------------------------------------------------------
# Членство
# ---------------------------------------------------------------------------

async def active_membership(db, user_id: str, subject: str) -> tuple[StudyGroup, StudyGroupMember] | None:
    row = (await db.execute(
        select(StudyGroup, StudyGroupMember)
        .join(StudyGroupMember, StudyGroupMember.group_id == StudyGroup.id)
        .where(StudyGroupMember.user_id == user_id, StudyGroupMember.left_at.is_(None), StudyGroup.subject == normalize_subject(subject))
        .order_by(StudyGroupMember.joined_at.desc()).limit(1)
    )).first()
    return (row[0], row[1]) if row else None


async def _active_count(db, group_id: int) -> int:
    return (await db.execute(select(func.count(StudyGroupMember.id)).where(
        StudyGroupMember.group_id == group_id, StudyGroupMember.left_at.is_(None)))).scalar() or 0


async def display_name_for(db, user_id: str, first_name: str | None = None) -> str:
    """Имя в рейтинге: имя из Telegram, иначе из записи бота (первое слово), иначе «Участник N»."""
    name = " ".join((first_name or "").split())
    if not name:
        full = (await db.execute(select(UserSession.full_name).where(UserSession.telegram_id == user_id))).scalar()
        name = (full or "").split()[0] if (full or "").strip() else ""
    return name[:40]


async def _unique_code(db) -> str:
    for _ in range(8):
        code = secrets.token_urlsafe(6)          # 6 байт → ровно 8 символов url-safe
        if not (await db.execute(select(StudyGroup.id).where(StudyGroup.code == code))).first():
            return code
    raise GroupError("Не удалось создать код группы. Попробуйте ещё раз.")


async def ready_deck_id(db, user_id: str, subject: str) -> str | None:
    from app.database.models import Source
    from app.services.deck_import import DeckError, deck_fingerprint, list_decks, load_deck
    subject = normalize_subject(subject)
    for d in list_decks():
        if normalize_subject(d.get("subject")) != subject:
            continue
        try:
            fp = deck_fingerprint(load_deck(d["id"]))
        except DeckError:
            continue
        if (await db.execute(select(Source.id).where(
                Source.user_id == user_id, Source.subject == subject, Source.text_hash == fp).limit(1))).first():
            return d["id"]
    return None


async def create_group(db, user_id: str, subject: str, first_name: str | None = None) -> tuple[StudyGroup, bool]:
    """Группа по предмету пользователя: если он уже в группе этого предмета — она же. Возвращает (группа, создана_сейчас)."""
    subject = normalize_subject(subject)
    have = await active_membership(db, user_id, subject)
    if have:
        return have[0], False
    deck_id = await ready_deck_id(db, user_id, subject)
    title = subject[:1].upper() + subject[1:]
    if deck_id:
        from app.services.deck_import import load_deck
        title = (load_deck(deck_id).get("title") or title)[:120]
    group = StudyGroup(code=await _unique_code(db), subject=subject, deck_id=deck_id, title=title, owner_user_id=user_id)
    db.add(group)
    await db.flush()
    name = await display_name_for(db, user_id, first_name) or "Участник 1"
    db.add(StudyGroupMember(group_id=group.id, user_id=user_id, display_name=name, joined_at=utc_now()))
    await db.commit()
    return group, True


async def _has_subject(db, user_id: str, subject: str) -> bool:
    has_cards = (await db.execute(select(Card.id).where(Card.user_id == user_id, Card.subject == subject).limit(1))).first()
    has_nodes = (await db.execute(select(KnowledgeNode.id).where(
        KnowledgeNode.user_id == user_id, KnowledgeNode.subject == subject).limit(1))).first()
    return bool(has_cards or has_nodes)


async def join_group(db, user_id: str, code: str, first_name: str | None = None) -> dict:
    """Вступление по коду. Прежняя группа того же предмета покидается сама. Готовую колоду группы грузим, если у человека
    предмета ещё нет; чужой материал не копируется. Возвращает {group, note, imported}."""
    if not CODE_RE.match(code or ""):
        raise LookupError("Группа не найдена.")
    group = (await db.execute(select(StudyGroup).where(StudyGroup.code == code))).scalar_one_or_none()
    if not group:
        raise LookupError("Группа не найдена.")
    row = (await db.execute(select(StudyGroupMember).where(
        StudyGroupMember.group_id == group.id, StudyGroupMember.user_id == user_id))).scalar_one_or_none()
    if row is not None and row.left_at is None:
        return {"group": group, "note": None, "imported": False, "already": True}
    if await _active_count(db, group.id) >= MAX_MEMBERS:
        raise GroupError("В группе уже максимум участников.")

    now = utc_now()
    # Один предмет — одна группа: из прежней выходим
    others = (await db.execute(
        select(StudyGroupMember).join(StudyGroup, StudyGroup.id == StudyGroupMember.group_id)
        .where(StudyGroupMember.user_id == user_id, StudyGroupMember.left_at.is_(None), StudyGroup.subject == group.subject)
    )).scalars().all()
    for m in others:
        m.left_at = now
    name = await display_name_for(db, user_id, first_name)
    if not name:
        name = f"Участник {await _active_count(db, group.id) + 1}"
    if row is None:
        db.add(StudyGroupMember(group_id=group.id, user_id=user_id, display_name=name, joined_at=now))
    else:                                    # вернулся: очки считаются заново с этого момента
        row.display_name, row.joined_at, row.left_at = name, now, None
    await db.commit()

    imported, note = False, None
    if not await _has_subject(db, user_id, group.subject):
        if group.deck_id:
            imported = await _import_group_deck(db, user_id, group.deck_id)
        if not imported:
            note = "Загрузите материал по предмету."
    return {"group": group, "note": note, "imported": imported, "already": False}


async def _import_group_deck(db, user_id: str, deck_id: str) -> bool:
    from fastapi import HTTPException
    from app.services.card_db_sync import check_experiment_lock
    from app.services.deck_import import DeckAlreadyImported, DeckError, import_deck, load_deck
    try:
        await check_experiment_lock(user_id, db)
        await import_deck(db, user_id, load_deck(deck_id))
        return True
    except (HTTPException, DeckError, DeckAlreadyImported):
        await db.rollback()
        return False


async def leave_group(db, user_id: str, subject: str) -> bool:
    have = await active_membership(db, user_id, subject)
    if not have:
        return False
    have[1].left_at = utc_now()
    await db.commit()
    return True


# ---------------------------------------------------------------------------
# Очки
# ---------------------------------------------------------------------------

def _member_join(group_id: int, user_col):
    return and_(StudyGroupMember.group_id == group_id, StudyGroupMember.user_id == user_col, StudyGroupMember.left_at.is_(None))


async def group_scores(db, group: StudyGroup) -> dict[str, dict]:
    """{user_id: {"reviews", "lessons", "tickets", "score"}} для действующих участников; одна пачка агрегатных запросов."""
    subject = group.subject
    out = {m: {"reviews": 0, "lessons": 0, "tickets": 0} for m in (await db.execute(
        select(StudyGroupMember.user_id).where(StudyGroupMember.group_id == group.id, StudyGroupMember.left_at.is_(None)))).scalars().all()}

    # 1. Повторения: карточка предмета, к сроку (новая или прошло не меньше, чем отложено), не штурм и не «мисклик»;
    #    одна карточка в сутки — один раз
    day = func.date(ReviewLog.review_time)
    due = or_(func.coalesce(ReviewLog.state, 0) == 0, func.coalesce(ReviewLog.elapsed_days, 0) >= func.coalesce(ReviewLog.scheduled_days, 0))
    uniq = (
        select(ReviewLog.user_id.label("u"), ReviewLog.card_id.label("c"), day.label("d"))
        .join(Card, and_(Card.id == ReviewLog.card_id, Card.user_id == ReviewLog.user_id))
        .join(StudyGroupMember, _member_join(group.id, ReviewLog.user_id))
        .where(Card.subject == subject, ReviewLog.review_time >= StudyGroupMember.joined_at,
               ReviewLog.is_cram.is_(False), ReviewLog.is_outlier.is_(False), due)
        .group_by(ReviewLog.user_id, ReviewLog.card_id, day).subquery()
    )
    for u, n in (await db.execute(select(uniq.c.u, func.count()).group_by(uniq.c.u))).all():
        out[u]["reviews"] = n

    # 2. Уроки тем предмета
    for u, n in (await db.execute(
        select(NodeProgress.user_id, func.count(distinct(NodeProgress.node_id)))
        .join(KnowledgeNode, and_(KnowledgeNode.id == NodeProgress.node_id, KnowledgeNode.user_id == NodeProgress.user_id))
        .join(StudyGroupMember, _member_join(group.id, NodeProgress.user_id))
        .where(KnowledgeNode.subject == subject, NodeProgress.lesson_done.is_(True), NodeProgress.lesson_done_at.is_not(None),
               NodeProgress.lesson_done_at >= StudyGroupMember.joined_at)
        .group_by(NodeProgress.user_id)
    )).all():
        out[u]["lessons"] = n

    # 3. Билеты, отвеченные письменно: билет в сутки — один раз
    ev_day = func.date(LearningEvent.created_at)
    tk = (
        select(LearningEvent.user_id.label("u"), LearningEvent.card_id.label("c"), ev_day.label("d"))
        .join(StudyGroupMember, _member_join(group.id, LearningEvent.user_id))
        .where(LearningEvent.kind == TICKET_EVENT, LearningEvent.subject == subject, LearningEvent.card_id.is_not(None),
               LearningEvent.created_at >= StudyGroupMember.joined_at)
        .group_by(LearningEvent.user_id, LearningEvent.card_id, ev_day).subquery()
    )
    for u, n in (await db.execute(select(tk.c.u, func.count()).group_by(tk.c.u))).all():
        out[u]["tickets"] = n

    for v in out.values():
        v["score"] = v["reviews"] * POINTS_REVIEW + v["lessons"] * POINTS_LESSON + v["tickets"] * POINTS_TICKET
    return out


async def member_readiness(db, user_id: str, subject: str) -> int | None:
    """Готовность к экзамену по активному плану предмета (None — плана нет или он ещё не готов)."""
    from app.services.exam_prep import _plan_context, get_active_plan, readiness_percent
    try:
        plan = await get_active_plan(db, user_id, subject)
        if not plan or plan.status != "ready":
            return None
        return readiness_percent(await _plan_context(db, user_id, plan))
    except Exception:  # noqa: BLE001  (готовность — приложение к рейтингу, сбой не должен ломать таблицу)
        return None


async def standings(db, user_id: str, subject: str) -> dict | None:
    """Рейтинг группы пользователя по предмету; None — он не в группе."""
    have = await active_membership(db, user_id, subject)
    if not have:
        return None
    group = have[0]
    members = (await db.execute(select(StudyGroupMember).where(
        StudyGroupMember.group_id == group.id, StudyGroupMember.left_at.is_(None)))).scalars().all()
    scores = await group_scores(db, group)
    members.sort(key=lambda m: (-scores[m.user_id]["score"], m.joined_at, m.id))
    with_readiness = len(members) <= READINESS_MAX_MEMBERS
    rows = []
    for i, m in enumerate(members, 1):
        s = scores[m.user_id]
        rows.append({
            "name": m.display_name or f"Участник {i}", "score": s["score"], "is_me": m.user_id == user_id, "rank": i,
            "readiness": await member_readiness(db, m.user_id, group.subject) if (with_readiness or m.user_id == user_id) else None,
            **({"parts": {"reviews": s["reviews"], "lessons": s["lessons"], "tickets": s["tickets"]}} if m.user_id == user_id else {}),
        })
    me = next(r for r in rows if r["is_me"])
    gap = None
    if me["rank"] > 1:
        gap = rows[me["rank"] - 2]["score"] - me["score"] + 1       # очков, чтобы обойти следующее место
    return {
        "group": group_brief(group),
        "me": {"rank": me["rank"], "score": me["score"], "total": len(rows)},
        "gap_to_next": gap,
        "members": rows,
    }
