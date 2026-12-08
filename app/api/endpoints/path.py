# app/api/endpoints/path.py
"""API «Пути знаний»: состояние графа предмета, урок узла и отметка о его прохождении."""
from typing import Literal

from fastapi import APIRouter, Depends, HTTPException, Query
from pydantic import BaseModel, Field
from sqlalchemy import select, update
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.auth import get_current_user_id
from app.core.config import settings
from app.database.models import KnowledgeNode, Card, LearningEvent, LearnerContext, utc_now
from app.database.session import get_db
from app.services import lesson_flow, lesson_paragraphs
from app.services.client_requests import already_done, commit_once
from app.services.deck_import import backfill_card_facts
from app.services.knowledge_path import (
    get_path_state, is_node_open, complete_lesson, fact_texts, next_path_step, get_day_plan, get_today_summary,
    normalize_subject, RUN_STEP_LIMITS, INTRO_KEY, list_sources, delete_source, subject_from_deck,
)
from app.services.exam_prep import EXAM_STEP_LIMITS
from app.services.pretest import pretest_payload, find_item, record_attempt

router = APIRouter()


class LessonFlagIn(BaseModel):
    card_id: int
    reason: Literal["erred", "surprised"]


class CompleteLessonIn(BaseModel):
    checkpoint_score: int = Field(0, ge=0, le=10)
    # Карточки экранов урока, где человек ошибся или отметил «удивило»: они идут первыми и помечены
    flags: list[LessonFlagIn] = Field(default_factory=list, max_length=60)
    client_id: str | None = Field(None, max_length=64)   # id запроса с телефона: повтор после обрыва не пишется дважды


class LessonEventIn(BaseModel):
    kind: str = Field(..., max_length=24)
    screen: int | None = Field(None, ge=0, le=200)
    duration_ms: int | None = Field(None, ge=0, le=3_600_000)
    words: int | None = Field(None, ge=0, le=5000)
    payload: dict | None = None


class LessonEventsIn(BaseModel):
    events: list[LessonEventIn] = Field(default_factory=list, max_length=80)
    client_id: str | None = Field(None, max_length=64)


class LearnerContextIn(BaseModel):
    goal: str = Field("", max_length=300)
    known: str = Field("", max_length=300)
    skip: bool = False


class AnalogyIn(BaseModel):
    text: str = Field(..., min_length=3, max_length=500)
    screen: int | None = Field(None, ge=0, le=200)


async def _get_own_node(db: AsyncSession, user_id: str, node_id: int) -> KnowledgeNode:
    node = (await db.execute(
        select(KnowledgeNode).where(KnowledgeNode.id == node_id, KnowledgeNode.user_id == user_id)
    )).scalar_one_or_none()
    if not node:
        raise HTTPException(status_code=404, detail="Узел не найден")
    return node


@router.get("/path/{subject}")
async def get_path(subject: str, current_user: str = Depends(get_current_user_id), db: AsyncSession = Depends(get_db)):
    """Все узлы предмета со статусами locked | open | lesson_done | mastered и связи для графа."""
    return await get_path_state(db, current_user, subject)


@router.get("/path/{subject}/sources")
async def get_sources(subject: str, current_user: str = Depends(get_current_user_id), db: AsyncSession = Depends(get_db)):
    """Материалы курса предмета: что в каждом и сколько ответов по нему уже дано."""
    return {"subject": normalize_subject(subject), "sources": await list_sources(db, current_user, subject)}


@router.delete("/path/{subject}/sources/{source_id}")
async def remove_source(subject: str, source_id: int, current_user: str = Depends(get_current_user_id),
                        db: AsyncSession = Depends(get_db)):
    """Удаляет один материал вместе с его карточками, уроками и ответами по ним. Остальные материалы курса не затрагиваются."""
    removed = await delete_source(db, current_user, subject, source_id)
    if removed is None:
        raise HTTPException(status_code=404, detail="Материал не найден")
    await db.commit()
    return {"status": "deleted", **removed}


@router.get("/path/{subject}/next")
async def get_next_step(
    subject: str,
    done: str = Query("", max_length=200, description="Типы шагов, уже выданных в этом запуске, через запятую"),
    scope: str = Query("day", pattern="^(day|topic|exam)$", description="day — «Продолжить путь», topic — одна новая тема"),
    extra: bool = Query(False, description="Тема сверх дневной нормы по явному выбору"),
    current_user: str = Depends(get_current_user_id),
    db: AsyncSession = Depends(get_db),
):
    """Следующий шаг занятия: review | cards | lesson | practice | done."""
    done_steps = [t for t in done.split(",") if t in RUN_STEP_LIMITS or t in EXAM_STEP_LIMITS]
    return await next_path_step(db, current_user, subject, done_steps, scope=scope, extra=extra)


@router.get("/path/{subject}/day")
async def get_day(subject: str, current_user: str = Depends(get_current_user_id), db: AsyncSession = Depends(get_db)):
    """План дня: место под новые карточки, недоученная тема, следующий урок, цель дня и итоги для награды."""
    plan = await get_day_plan(db, current_user, subject)
    return {**plan, "today": await get_today_summary(db, current_user, normalize_subject(subject))}


async def _node_cards(db: AsyncSession, user_id: str, node_id: int) -> list[dict]:
    rows = (await db.execute(
        select(Card.id, Card.text, Card.translation, Card.distractors, Card.fact)
        .where(Card.user_id == user_id, Card.node_id == node_id, Card.is_suspended.isnot(True))
        .order_by(Card.topological_rank, Card.id)
    )).all()
    return [{"id": r[0], "text": r[1], "translation": r[2], "distractors": r[3], "fact": r[4]} for r in rows]


async def get_learner_context(db: AsyncSession, user_id: str, subject: str) -> LearnerContext | None:
    return (await db.execute(
        select(LearnerContext).where(LearnerContext.user_id == user_id, LearnerContext.subject == normalize_subject(subject))
    )).scalar_one_or_none()


def _context_dict(ctx: LearnerContext | None) -> dict:
    return {"asked": ctx is not None, "goal": (ctx.goal or "") if ctx else "", "known": (ctx.known or "") if ctx else "",
            "skipped": bool(ctx.skipped) if ctx else False}


def _analogy_check_on() -> bool:
    from app.services.analogy import check_available
    return check_available()


@router.get("/path/node/{node_id}/lesson")
async def get_lesson(node_id: int, current_user: str = Depends(get_current_user_id), db: AsyncSession = Depends(get_db)):
    node = await _get_own_node(db, current_user, node_id)
    is_intro = node.node_key == INTRO_KEY
    if not is_intro and not await is_node_open(db, current_user, node):
        raise HTTPException(status_code=403, detail="Узел ещё закрыт: сначала освойте предыдущие темы")
    # Урок как серия вопросов: старые уроки получают действия по эвристике, длинные реплики делятся, вариант эксперимента
    # «compressed» сжимается без ИИ. Исходный урок в базе не меняется.
    variant = lesson_flow.assign_variant(current_user, node.id)
    cards = [] if is_intro else await _node_cards(db, current_user, node.id)
    if not is_intro and lesson_paragraphs.needs_rebuild(node.lesson) and await subject_from_deck(db, current_user, node.subject):
        # Колода, загруженная до перехода на абзацы: пересобираем урок из тех же тезисов (прогресс хранится отдельно)
        await backfill_card_facts(db, cards, node.subject)      # карточки, импортированные до поля `fact`: берём из JSON колоды
        node.lesson = lesson_paragraphs.rebuild_lesson(node.lesson, cards)
        await db.commit()
    lesson = lesson_flow.present_lesson(node.lesson, cards, variant, seed=str(node.id), convert=not is_intro)
    learner = _context_dict(await get_learner_context(db, current_user, node.subject))
    from_deck = await subject_from_deck(db, current_user, node.subject)
    if from_deck:
        learner["asked"] = True       # курс из колоды: цель и содержание известны, вопросов перед первым уроком нет
    if lesson:
        db.add(LearningEvent(user_id=current_user, subject=node.subject, node_id=node.id, kind="open", variant=variant,
                             words=lesson_flow.lesson_words(lesson), payload={"intro": is_intro}))
        await db.commit()
    return {
        "node": node.to_dict(), "lesson": lesson, "intro": is_intro, "facts": fact_texts(node.facts), "subject": node.subject,
        "delivery": {"variant": variant, "typing": variant == "typing", "mode": settings.LESSON_TEXT_AB},
        "learner_context": learner, "from_deck": from_deck,
        "analogy_check": _analogy_check_on(),
        "pretest": None if is_intro else await pretest_payload(db, node, current_user),
    }


@router.post("/path/node/{node_id}/lesson-events")
async def post_lesson_events(node_id: int, payload: LessonEventsIn, current_user: str = Depends(get_current_user_id),
                             db: AsyncSession = Depends(get_db)):
    """Чтение урока для эксперимента с подачей текста: время на экране, пропуски, ответы, «удивило», закрытие."""
    node = await _get_own_node(db, current_user, node_id)
    if await already_done(db, current_user, payload.client_id):
        return {"status": "success", "saved": 0, "duplicate": True}
    variant = lesson_flow.assign_variant(current_user, node.id)
    saved = 0
    for e in payload.events:
        if e.kind not in lesson_flow.EVENT_KINDS or e.kind in ("open", "complete", "analogy", "context_saved", "context_skipped"):
            continue          # открытие, завершение, аналогию и анкету пишет сервер сам
        extra = e.payload if isinstance(e.payload, dict) and len(str(e.payload)) <= 2000 else None
        db.add(LearningEvent(user_id=current_user, subject=node.subject, node_id=node.id, kind=e.kind, variant=variant,
                             screen=e.screen, duration_ms=e.duration_ms, words=e.words, payload=extra))
        saved += 1
    if not await commit_once(db, current_user, payload.client_id, "lesson_events"):
        return {"status": "success", "saved": 0, "duplicate": True}
    return {"status": "success", "saved": saved, "variant": variant}


@router.get("/path/{subject}/learner-context")
async def read_learner_context(subject: str, current_user: str = Depends(get_current_user_id), db: AsyncSession = Depends(get_db)):
    return {"subject": normalize_subject(subject), **_context_dict(await get_learner_context(db, current_user, subject))}


@router.put("/path/{subject}/learner-context")
async def save_learner_context(subject: str, payload: LearnerContextIn, current_user: str = Depends(get_current_user_id),
                               db: AsyncSession = Depends(get_db)):
    """Зачем учит и что уже знает: два поля один раз на предмет; можно пропустить (skip). Идёт в примеры уроков новых материалов
    и в проверку своей аналогии."""
    subject = normalize_subject(subject)
    ctx = await get_learner_context(db, current_user, subject)
    if not ctx:
        ctx = LearnerContext(user_id=current_user, subject=subject)
        db.add(ctx)
    goal, known = " ".join(payload.goal.split()), " ".join(payload.known.split())
    ctx.skipped = bool(payload.skip or not (goal or known))
    if not payload.skip:
        ctx.goal, ctx.known = goal or None, known or None
    ctx.updated_at = utc_now()
    db.add(LearningEvent(user_id=current_user, subject=subject, kind="context_skipped" if ctx.skipped else "context_saved"))
    await db.commit()
    return {"status": "success", **_context_dict(ctx)}


@router.post("/path/node/{node_id}/analogy")
async def submit_analogy(node_id: int, payload: AnalogyIn, current_user: str = Depends(get_current_user_id),
                         db: AsyncSession = Depends(get_db)):
    """Своя аналогия к теме урока: сохраняется на карточках темы (видна на обороте), дешёвая проверка называет, где она ломается."""
    from app.services import analogy as analogy_svc
    node = await _get_own_node(db, current_user, node_id)
    text = " ".join(payload.text.split())
    cards = await _node_cards(db, current_user, node.id)
    breaks, checked, note = "", False, None
    if analogy_svc.check_available():
        try:
            await analogy_svc.enforce_analogy_quota(db, current_user)
        except HTTPException as limit:
            note = limit.detail
        else:
            calls: list[dict] = []
            ctx = await get_learner_context(db, current_user, node.subject)
            try:
                breaks = await analogy_svc.check_analogy(
                    text, node.name, node.summary or "", [c["translation"] for c in cards],
                    {"goal": ctx.goal, "known": ctx.known} if ctx else None, calls)
                checked = bool(breaks)
            except Exception as err:  # noqa: BLE001 — сеть, ответ без JSON: аналогия всё равно сохраняется
                print(f"[Analogy] проверка не удалась: {err}", flush=True)
                note = "Проверить аналогию сейчас не получилось. Она сохранена."
            finally:
                if calls:
                    from app.services.generation_worker import _record_path_calls
                    await _record_path_calls(f"{analogy_svc.ANALOGY_PREFIX}{node.id}", current_user, calls)
    stored = {"text": text, "breaks": breaks or None, "checked": checked, "at": utc_now().isoformat(timespec="seconds")}
    ids = [c["id"] for c in cards]
    # Все карточки темы, включая отложенные («не нужна»): иначе на них осталась бы прежняя аналогия и вернулась после «вернуть»
    await db.execute(update(Card).where(Card.user_id == current_user, Card.node_id == node.id).values(user_analogy=stored))
    db.add(LearningEvent(user_id=current_user, subject=node.subject, node_id=node.id, kind="analogy",
                         variant=lesson_flow.assign_variant(current_user, node.id), screen=payload.screen,
                         words=len(text.split()), payload={"checked": checked, "cards": len(ids)}))
    await db.commit()
    return {"status": "success", "analogy": text, "breaks": breaks or None, "checked": checked, "cards": len(ids), "note": note}


@router.get("/path/node/{node_id}/facts")
async def get_node_facts(node_id: int, current_user: str = Depends(get_current_user_id), db: AsyncSession = Depends(get_db)):
    """«Конспект темы»: факты книги, которых нет в карточках, в порядке книги. Закрытая тема конспекта не отдаёт."""
    node = await _get_own_node(db, current_user, node_id)
    if not await is_node_open(db, current_user, node):
        raise HTTPException(status_code=403, detail="Узел ещё закрыт: сначала освойте предыдущие темы")
    return {"node": node.to_dict(), "facts": fact_texts(node.facts)}


@router.post("/path/node/{node_id}/complete")
async def complete_node_lesson(
    node_id: int,
    payload: CompleteLessonIn,
    current_user: str = Depends(get_current_user_id),
    db: AsyncSession = Depends(get_db),
):
    """Урок пройден: карточки узла становятся доступны в тренировке."""
    node = await _get_own_node(db, current_user, node_id)
    if node.node_key != INTRO_KEY and not await is_node_open(db, current_user, node):
        raise HTTPException(status_code=403, detail="Узел ещё закрыт")
    if await already_done(db, current_user, payload.client_id):
        return {"status": "success", "node_id": node.id, "flagged": 0, "duplicate": True}
    await complete_lesson(db, current_user, node.id, payload.checkpoint_score)
    flagged = await _apply_lesson_flags(db, current_user, node, payload.flags)
    db.add(LearningEvent(user_id=current_user, subject=node.subject, node_id=node.id, kind="complete",
                         variant=lesson_flow.assign_variant(current_user, node.id),
                         payload={"score": payload.checkpoint_score, "flagged": flagged}))
    if not await commit_once(db, current_user, payload.client_id, "complete"):
        return {"status": "success", "node_id": node.id, "flagged": 0, "duplicate": True}
    return {"status": "success", "node_id": node.id, "flagged": flagged}


# ---------------------------------------------------------------------------
# Предтест темы: ответ до урока (догадка, вариант, уверенность) идёт в журнал
# ---------------------------------------------------------------------------

class PretestAttemptIn(BaseModel):
    question_id: str = Field(..., min_length=3, max_length=40)
    choice: int | float | list[int] | None = None       # индекс варианта | число | порядок (индексы показанных пунктов)
    guess: str | None = Field(None, max_length=300)     # догадка своими словами; пусто — «Не знаю»
    confidence: str | None = Field(None, pattern="^(sure|unsure)$")
    time_ms: int | None = Field(None, ge=0, le=3_600_000)
    client_id: str | None = Field(None, max_length=64)  # id запроса с телефона: повтор после обрыва не пишется дважды


@router.post("/path/node/{node_id}/pretest")
async def log_pretest_attempt(
    node_id: int,
    payload: PretestAttemptIn,
    current_user: str = Depends(get_current_user_id),
    db: AsyncSession = Depends(get_db),
):
    """Записывает ответ на вопрос предтеста. Верность считает сервер по вопросу узла, а не клиент."""
    node = await _get_own_node(db, current_user, node_id)
    if not await is_node_open(db, current_user, node):
        raise HTTPException(status_code=403, detail="Узел ещё закрыт")
    item = find_item(node, payload.question_id)
    if not item:
        raise HTTPException(status_code=404, detail="Вопрос предтеста не найден")
    if await already_done(db, current_user, payload.client_id):
        return {"status": "success", "duplicate": True}
    attempt = await record_attempt(db, current_user, node, item, choice=payload.choice, guess=payload.guess,
                                   confidence=payload.confidence, time_ms=payload.time_ms)
    if not await commit_once(db, current_user, payload.client_id, "pretest"):
        return {"status": "success", "duplicate": True}
    return {"status": "success", "correct": attempt.correct}


async def _apply_lesson_flags(db: AsyncSession, user_id: str, node: KnowledgeNode, flags: list[LessonFlagIn]) -> int:
    """Карточки, рождённые из ошибки или удивления на уроке: помечаются и идут первыми. «Ошибся» сильнее «удивило»."""
    reasons: dict[int, str] = {}
    for f in flags:
        if reasons.get(f.card_id) != "erred":
            reasons[f.card_id] = f.reason
    if not reasons:
        return 0
    own = set((await db.execute(
        select(Card.id).where(Card.user_id == user_id, Card.node_id == node.id, Card.id.in_(list(reasons)))
    )).scalars().all())
    for reason in ("surprised", "erred"):
        ids = [cid for cid, r in reasons.items() if r == reason and cid in own]
        if ids:
            await db.execute(update(Card).where(Card.id.in_(ids)).values(lesson_flag=reason))
    return len(own)
