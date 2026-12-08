# app/api/endpoints/exam.py
"""Подготовка к экзамену по билетам: план (билеты + дата), его состояние, эталоны для билетов вне курса."""
from datetime import date, timedelta

from fastapi import APIRouter, Depends, File, HTTPException, Request, UploadFile
from pydantic import BaseModel, Field
from sqlalchemy import select, func
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.auth import get_current_user_id
from app.core.limiter import limiter
from app.core.timeutil import get_user_timezone, local_now
from app.database.models import KnowledgeNode, utc_now
from app.database.session import get_db
from app.services.card_db_sync import check_experiment_lock
from app.services.exam_prep import (
    MAX_TICKETS, MIN_TICKETS, apply_emergency, create_plan, deactivate_plan, emergency_overview, exam_overview, exam_priorities,
    add_tickets, change_exam_date, get_active_plan, parse_ticket_list, set_ticket_mark, ticket_detail_marks, set_ticket_answer, simulator_check, simulator_draw, skip_ticket, start_matching, ticket_detail,
    undo_emergency,
)
from app.services.client_requests import already_done, commit_once
from app.services.marks import MARKS, parse_marks
from app.services.text_extract import ExtractError, MAX_EXTRACT_BYTES, extract_text
from app.services.graph_service import resolve_subject_alias
from app.services.knowledge_path import normalize_subject
from app.services.deck_import import DeckAlreadyImported, DeckError, deck_fingerprint, import_deck
from app.services.question_deck import build_question_deck, deck_id_for, is_question_deck
from app.services.quota import allows_rematch, enforce_exam_budget, enforce_exam_plan

router = APIRouter()


QUESTIONS_FORMAT_HINT = (
    "Для экзамена или зачёта нужен материал: загрузите конспект или учебник либо вставьте вопросы вместе с ответами: вопрос, строкой ниже ответ "
    "(пункты «- тезис» или обычный текст), между вопросами пустая строка. Например:\n"
    "Что такое суверенитет?\nВерховенство власти внутри страны и независимость вовне.\n\nФункции государства\n- внутренние\n- внешние"
)


class ExamPlanIn(BaseModel):
    title: str = Field("Билеты", max_length=120)
    exam_date: date
    text: str = Field(..., min_length=3, max_length=100_000)


class TicketsTextIn(BaseModel):
    text: str = Field(..., max_length=100_000)


class TicketAnswerIn(BaseModel):
    answer: str = Field(..., min_length=1, max_length=3000)


def _subject(subject: str) -> str:
    return normalize_subject(resolve_subject_alias(subject.strip().lower()) or subject)


async def _has_graph(db: AsyncSession, user_id: str, subject: str) -> int:
    return (await db.execute(
        select(func.count(KnowledgeNode.id)).where(KnowledgeNode.user_id == user_id, KnowledgeNode.subject == subject)
    )).scalar() or 0


def _questions_fingerprint(subject: str) -> str:
    return deck_fingerprint({"deck_id": deck_id_for(subject)})


async def _only_question_deck(db: AsyncSession, user_id: str, subject: str, subject_deck_fp: str) -> bool:
    """В предмете один материал — прежняя колода вопросов этого плана: её можно собрать заново без книги."""
    from app.database.models import Source
    hashes = (await db.execute(select(Source.text_hash).where(Source.user_id == user_id, Source.subject == subject))).scalars().all()
    return bool(hashes) and all(h == subject_deck_fp for h in hashes)


@router.get("/exams/priorities")
async def get_exam_priorities(current_user: str = Depends(get_current_user_id), db: AsyncSession = Depends(get_db)):
    """Планы по всем предметам, от самого срочного: ближе экзамен и ниже готовность — выше в списке."""
    return {"items": await exam_priorities(db, current_user)}


@router.post("/exam/extract")
@limiter.limit("30/hour")
async def extract_tickets_file(request: Request, file: UploadFile = File(...), current_user: str = Depends(get_current_user_id)):
    """Список билетов из файла (PDF, Word, PowerPoint, текст): возвращает текст, пользователь проверяет его и отправляет как обычно."""
    contents = await file.read(MAX_EXTRACT_BYTES + 1)
    try:
        text = extract_text(file.filename or "", contents)
    except ExtractError as e:
        raise HTTPException(status_code=400, detail=str(e))
    except Exception:  # noqa: BLE001 — битый файл
        raise HTTPException(status_code=400, detail="Не получилось прочитать файл.")
    items = parse_ticket_list(text)
    return {"text": text[:100_000], "count": len(items), "sample": [it["question"] for it in items[:3]]}


@router.get("/exam/{subject}")
async def get_exam(subject: str, current_user: str = Depends(get_current_user_id), db: AsyncSession = Depends(get_db)):
    """Активный план подготовки: билеты, дни до экзамена, норма уроков на сегодня."""
    return await exam_overview(db, current_user, _subject(subject))


@router.post("/exam/{subject}/preview")
async def preview_exam(subject: str, payload: TicketsTextIn, current_user: str = Depends(get_current_user_id),
                       db: AsyncSession = Depends(get_db)):
    """Сколько билетов распознано — до запуска разбора (без ИИ) и нужна ли книга: без неё работают только вопросы с ответами."""
    subject = _subject(subject)
    has_graph = await _has_graph(db, current_user, subject)
    free_text = not has_graph or await _only_question_deck(db, current_user, subject, _questions_fingerprint(subject))
    items = parse_ticket_list(payload.text, allow_free_text=free_text)
    with_answers = sum(1 for it in items if it["answer"])
    return {"count": len(items), "with_answers": with_answers, "sample": [it["question"] for it in items[:3]],
            "has_graph": has_graph, "needs_book": not has_graph and not with_answers,
            "without_book": free_text and with_answers > 0}


@router.post("/exam/{subject}")
@limiter.limit("10/hour")
async def create_exam(
    request: Request,
    subject: str,
    payload: ExamPlanIn,
    current_user: str = Depends(get_current_user_id),
    db: AsyncSession = Depends(get_db),
):
    """Новый план. Есть книга (граф тем): билеты сохраняются сразу, сопоставление с графом идёт в фоне (matching → ready).
    Книги нет, но у вопросов есть ответы: из ответов собирается колода (темы, тезисы, карточки), план готов сразу, без ИИ."""
    await check_experiment_lock(current_user, db)
    subject = _subject(subject)
    has_path = await _has_graph(db, current_user, subject)
    today = local_now(await get_user_timezone(db, current_user)).date()
    if payload.exam_date < today:
        raise HTTPException(status_code=400, detail="Дата экзамена уже прошла.")
    if payload.exam_date > today + timedelta(days=365):
        raise HTTPException(status_code=400, detail="Дата экзамена дальше чем через год.")
    question_only = bool(has_path) and await _only_question_deck(db, current_user, subject, _questions_fingerprint(subject))
    items = parse_ticket_list(payload.text, allow_free_text=not has_path or question_only)
    if len(items) < MIN_TICKETS:
        raise HTTPException(status_code=400, detail="Не нашёл ни одного билета. Пишите по билету на строку.")
    items = items[:MAX_TICKETS]
    title = (payload.title or "").strip() or "Билеты"
    by_answers = any(it["answer"] for it in items) and (not has_path or question_only)
    if by_answers:
        if not (question_only and await _active_question_plan(db, current_user, subject)):   # свой же план вопросов заменяется, а не добавляется
            await enforce_exam_plan(db, current_user, subject)
        deck = build_question_deck(subject, items, title=title)
        try:
            res = await import_deck(db, current_user, deck, exam_date=payload.exam_date, replace=bool(has_path),
                                    with_exam=True)
        except (DeckAlreadyImported, DeckError) as e:
            raise HTTPException(status_code=400, detail=str(e))
        return {"id": res["plan_id"], "status": "ready", "tickets": res["tickets"], "by_questions": True,
                "missing": res.get("missing", 0), "cards": res["cards"]}
    if not has_path:
        raise HTTPException(status_code=400, detail=QUESTIONS_FORMAT_HINT)
    await enforce_exam_plan(db, current_user, subject)
    await enforce_exam_budget(db, current_user)
    plan = await create_plan(db, current_user, subject, title, payload.exam_date, items)
    start_matching(plan.id)
    return {"id": plan.id, "status": plan.status, "tickets": len(items), "by_questions": False}


class ExamDateIn(BaseModel):
    exam_date: date


@router.post("/exam/{subject}/date")
async def set_exam_date(subject: str, payload: ExamDateIn, current_user: str = Depends(get_current_user_id),
                        db: AsyncSession = Depends(get_db)):
    """Новая дата экзамена: план по дням пересчитывается."""
    today = local_now(await get_user_timezone(db, current_user)).date()
    if payload.exam_date < today:
        raise HTTPException(status_code=400, detail="Дата экзамена уже прошла.")
    if payload.exam_date > today + timedelta(days=365):
        raise HTTPException(status_code=400, detail="Дата экзамена дальше чем через год.")
    try:
        plan = await change_exam_date(db, current_user, _subject(subject), payload.exam_date)
    except LookupError:
        raise HTTPException(status_code=404, detail="План не найден.")
    return {"id": plan.id, "exam_date": plan.exam_date.isoformat()}


async def _active_question_plan(db: AsyncSession, user_id: str, subject: str):
    """Готовый активный план, собранный из вопросов с ответами (без книги), иначе None."""
    plan = await get_active_plan(db, user_id, subject)
    if plan and plan.status == "ready" and is_question_deck((plan.deck_meta or {}).get("deck_id")):
        return plan
    return None


async def _add_questions(db: AsyncSession, user_id: str, subject: str, plan, text: str) -> dict:
    """Добавить вопросы в колоду вопросов: без ИИ. Прежние вопросы и ответы берутся из плана, новые дописываются в конец,
    колода собирается заново и заменяет прежнюю: прогресс совпадающих карточек и пометки билетов сохраняются."""
    from app.database.models import ExamTicket
    from app.services.deck_import import norm_text
    new_items = parse_ticket_list(text, allow_free_text=True)
    if not new_items:
        raise HTTPException(status_code=400, detail="Не нашёл ни одного вопроса. Пишите по вопросу на строку, под ним ответ.")
    rows = (await db.execute(select(ExamTicket).where(ExamTicket.plan_id == plan.id).order_by(ExamTicket.order_idx))).scalars().all()
    answers = {}
    if any(t.card_id for t in rows):
        from app.database.models import Card
        answers = {c.id: c.translation for c in (await db.execute(
            select(Card).where(Card.user_id == user_id, Card.id.in_([t.card_id for t in rows if t.card_id])))).scalars().all()}
    items, known = [], set()
    for t in rows:
        if t.status == "skipped":
            continue
        answer = (t.user_answer or "").strip() or (answers.get(t.card_id) or "").strip()
        items.append({"question": t.question, "answer": answer})
        known.add(norm_text(t.question))
    added = 0
    for it in new_items:
        key = norm_text(it["question"])
        if key in known or len(items) >= MAX_TICKETS:
            continue
        known.add(key)
        items.append({"question": it["question"], "answer": it.get("answer") or ""})
        added += 1
    if not added:
        return {"id": plan.id, "added": 0}
    deck = build_question_deck(subject, items, title=plan.title)
    try:
        res = await import_deck(db, user_id, deck, exam_date=plan.exam_date, replace=True, with_exam=True)
    except (DeckAlreadyImported, DeckError) as e:
        raise HTTPException(status_code=400, detail=str(e))
    return {"id": res["plan_id"], "added": added, "by_questions": True, "tickets": res["tickets"]}


@router.post("/exam/{subject}/tickets")
@limiter.limit("10/hour")
async def add_exam_tickets(request: Request, subject: str, payload: TicketsTextIn, current_user: str = Depends(get_current_user_id),
                           db: AsyncSession = Depends(get_db)):
    """Добавить билеты в готовый план: ИИ сопоставляет только новые, остальные не трогаются, план по дням пересчитывается."""
    await check_experiment_lock(current_user, db)
    subject = _subject(subject)
    qplan = await _active_question_plan(db, current_user, subject)
    if qplan:
        return await _add_questions(db, current_user, subject, qplan, payload.text)
    items = parse_ticket_list(payload.text)
    if not items:
        raise HTTPException(status_code=400, detail="Не нашёл ни одного билета. Пишите по билету на строку.")
    await enforce_exam_budget(db, current_user)
    try:
        plan, added = await add_tickets(db, current_user, _subject(subject), items)
    except LookupError:
        raise HTTPException(status_code=409, detail="План не готов.")
    if added:
        start_matching(plan.id, keep_ready=True)
    return {"id": plan.id, "added": added}


@router.post("/exam/{subject}/retry")
@limiter.limit("10/hour")
async def retry_exam(request: Request, subject: str, current_user: str = Depends(get_current_user_id),
                     db: AsyncSession = Depends(get_db)):
    plan = await get_active_plan(db, current_user, _subject(subject))
    if plan and plan.status == "ready":
        # Добавленные билеты не разобрались (сбой или лимит): повторяем только их, план остаётся готовым
        from app.database.models import ExamTicket
        pending = (await db.execute(
            select(func.count(ExamTicket.id)).where(ExamTicket.plan_id == plan.id, ExamTicket.status == "pending")
        )).scalar() or 0
        if pending:
            await enforce_exam_budget(db, current_user)
            start_matching(plan.id, keep_ready=True)
            return {"id": plan.id, "status": "ready", "searching": pending}
    if not plan or plan.status != "failed":
        raise HTTPException(status_code=409, detail="Повторять нечего.")
    await enforce_exam_budget(db, current_user)
    plan.status, plan.error = "matching", None
    plan.created_at = utc_now()
    await db.commit()
    start_matching(plan.id)
    return {"id": plan.id, "status": "matching"}


@router.post("/exam/{subject}/rematch")
@limiter.limit("10/hour")
async def rematch_exam(request: Request, subject: str, current_user: str = Depends(get_current_user_id),
                       db: AsyncSession = Depends(get_db)):
    """Найти заново только билеты «нет в книге» (после добавления нового материала в предмет). Остальные билеты не трогаются."""
    from app.database.models import ExamTicket
    plan = await get_active_plan(db, current_user, _subject(subject))
    if not plan or plan.status != "ready":
        raise HTTPException(status_code=409, detail="План не готов.")
    if not await allows_rematch(db, current_user):
        raise HTTPException(status_code=402, detail={"code": "quota", "message": "Повторный поиск билетов после нового материала доступен на платном тарифе."})
    missing = (await db.execute(
        select(func.count(ExamTicket.id)).where(ExamTicket.plan_id == plan.id, ExamTicket.status == "missing")
    )).scalar() or 0
    if not missing:
        raise HTTPException(status_code=409, detail="Все билеты уже найдены или пропущены.")
    await enforce_exam_budget(db, current_user)
    start_matching(plan.id, only_missing=True)
    return {"id": plan.id, "searching": missing}


@router.get("/exam/{subject}/emergency")
async def get_emergency(subject: str, current_user: str = Depends(get_current_user_id), db: AsyncSession = Depends(get_db)):
    """Аварийный режим: если всё не успевается, какие билеты закрываются минимумом тем, а какие разумно отложить."""
    return await emergency_overview(db, current_user, _subject(subject))


@router.post("/exam/{subject}/emergency/apply")
async def apply_exam_emergency(subject: str, current_user: str = Depends(get_current_user_id), db: AsyncSession = Depends(get_db)):
    try:
        return await apply_emergency(db, current_user, _subject(subject))
    except LookupError:
        raise HTTPException(status_code=409, detail="План не готов.")


@router.post("/exam/{subject}/emergency/undo")
async def undo_exam_emergency(subject: str, current_user: str = Depends(get_current_user_id), db: AsyncSession = Depends(get_db)):
    try:
        return await undo_emergency(db, current_user, _subject(subject))
    except LookupError:
        raise HTTPException(status_code=404, detail="План не найден.")


@router.get("/exam/{subject}/simulator/draw")
async def draw_simulator_ticket(subject: str, exclude: str = "", only_changes: bool = False, marks: str = "", current_user: str = Depends(get_current_user_id),
                                db: AsyncSession = Depends(get_db)):
    """Симулятор: случайный билет из тех, чьи темы уже пройдены, и время на ответ."""
    ids = [int(x) for x in exclude.split(",") if x.strip().isdigit()][:200]
    try:
        return await simulator_draw(db, current_user, _subject(subject), ids, marks=parse_marks(marks, only_changes))
    except LookupError as e:
        raise HTTPException(status_code=409, detail=str(e))


@router.get("/exam/ticket/{ticket_id}")
async def get_ticket(ticket_id: int, current_user: str = Depends(get_current_user_id), db: AsyncSession = Depends(get_db)):
    """Билет по пунктам: тезисы эталона, темы, пометки и изменения «⚡» (готовые колоды)."""
    try:
        return await ticket_detail(db, current_user, ticket_id)
    except LookupError as e:
        raise HTTPException(status_code=404, detail=str(e))


class TicketMarkIn(BaseModel):
    mark: str = Field(..., max_length=16)
    on: bool = True
    client_id: str | None = Field(None, max_length=64)   # повтор после обрыва связи не записывается дважды


@router.post("/exam/ticket/{ticket_id}/mark")
async def mark_ticket(ticket_id: int, payload: TicketMarkIn, current_user: str = Depends(get_current_user_id),
                      db: AsyncSession = Depends(get_db)):
    """Пометка билета «⚡ изменилось» или «★ важно» (включить или снять)."""
    if payload.mark not in MARKS:
        raise HTTPException(status_code=400, detail="Неизвестная пометка")
    if await already_done(db, current_user, payload.client_id):
        try:
            return {**await ticket_detail_marks(db, current_user, ticket_id), "duplicate": True}
        except LookupError:
            raise HTTPException(status_code=404, detail="Билет не найден")
    try:
        res = await set_ticket_mark(db, current_user, ticket_id, payload.mark, payload.on)
    except LookupError:
        raise HTTPException(status_code=404, detail="Билет не найден")
    if not await commit_once(db, current_user, payload.client_id, "mark"):
        return {**res, "duplicate": True}
    return res


class SimulatorAnswerIn(BaseModel):
    answer: str = Field("", max_length=6000)


@router.post("/exam/ticket/{ticket_id}/simulate")
async def check_simulator_answer(ticket_id: int, payload: SimulatorAnswerIn, current_user: str = Depends(get_current_user_id),
                                 db: AsyncSession = Depends(get_db)):
    """Проверка ответа в симуляторе: что названо, что упущено. В повторения ничего не записывается."""
    try:
        return await simulator_check(db, current_user, ticket_id, payload.answer)
    except LookupError as e:
        raise HTTPException(status_code=404, detail=str(e))


@router.post("/exam/ticket/{ticket_id}/ai-check")
@limiter.limit("30/hour")
async def ai_check_answer(request: Request, ticket_id: int, payload: SimulatorAnswerIn, current_user: str = Depends(get_current_user_id),
                          db: AsyncSession = Depends(get_db)):
    """ИИ-оценка смысла ответа (платная, месячная квота): по смыслу, а не по словам. В повторения ничего не записывается."""
    from app.services.exam_prep import ai_check_ticket
    try:
        return await ai_check_ticket(db, current_user, ticket_id, payload.answer)
    except PermissionError as e:
        raise HTTPException(status_code=403, detail=str(e))
    except LookupError as e:
        raise HTTPException(status_code=404, detail=str(e))
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))
    except HTTPException:
        raise
    except Exception:  # noqa: BLE001
        raise HTTPException(status_code=502, detail="ИИ сейчас не ответил. Попробуйте ещё раз через минуту: проверка не засчитана.")


@router.post("/exam/{subject}/off")
async def turn_off_exam(subject: str, current_user: str = Depends(get_current_user_id), db: AsyncSession = Depends(get_db)):
    """Выключить режим экзамена. Уже отвеченные билеты остаются в повторениях."""
    await deactivate_plan(db, current_user, _subject(subject))
    return {"active": False}


@router.post("/exam/ticket/{ticket_id}/answer")
async def answer_ticket(ticket_id: int, payload: TicketAnswerIn, current_user: str = Depends(get_current_user_id),
                        db: AsyncSession = Depends(get_db)):
    """Эталон для билета, которого нет в курсе: вписан пользователем."""
    try:
        ticket = await set_ticket_answer(db, current_user, ticket_id, payload.answer)
    except LookupError:
        raise HTTPException(status_code=404, detail="Билет не найден")
    return {"id": ticket.id, "status": ticket.status}


@router.post("/exam/ticket/{ticket_id}/skip")
async def skip_exam_ticket(ticket_id: int, current_user: str = Depends(get_current_user_id),
                           db: AsyncSession = Depends(get_db)):
    try:
        ticket = await skip_ticket(db, current_user, ticket_id)
    except LookupError:
        raise HTTPException(status_code=404, detail="Билет не найден")
    return {"id": ticket.id, "status": ticket.status}
