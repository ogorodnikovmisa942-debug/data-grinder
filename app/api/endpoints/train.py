# app/api/endpoints/train.py
import asyncio
import random
from typing import Annotated, Optional
from fastapi import APIRouter, Depends, HTTPException, Query
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy import select, func, or_
from pydantic import BaseModel, Field
from collections import defaultdict
from app.database.session import get_db
from app.database.models import Card, ReviewLog, Phrase, UserSetting, UserSession, Category, Source, utc_now
from app.services.fsrs_core import calculate_intervals, calculate_adaptive_retention_factor
from app.services.pretest import adjust_first_review
from app.core.auth import get_current_user_id
from app.core.timeutil import user_day_start
from app.services.open_policy import pick_open_ids, answer_kind
from app.core.config import settings
from app.services.graph_service import resolve_subject_alias, get_all_subject_aliases
from app.services.card_db_sync import get_user_experiment_status, is_admin_or_dev
from app.services.knowledge_path import unlocked_node_ids_subquery
from app.services.exam_prep import ticket_card_filter, exam_session_cards, TICKET_ANSWER_TYPE
from app.services.marks import MARKS, card_marks, card_marks_clause, parse_marks, set_mark
from app.services.client_requests import already_done, commit_once
from datetime import datetime, timedelta, timezone

router = APIRouter()

async def get_subject_display_name(slug: str, user_id: str, db: AsyncSession) -> str:
    if not slug:
        return "Курс"
    # Try resolving from Category or Phrase
    stmt = select(Category.name).where(Category.user_id == user_id, Category.name.ilike(f"%{slug}%")).limit(1)
    cat = (await db.execute(stmt)).scalar()
    if cat:
        return cat
    stmt_p = select(Phrase.text).where(Phrase.user_id == user_id, Phrase.subject == slug).limit(1)
    p_text = (await db.execute(stmt_p)).scalar()
    if p_text:
        return p_text
    return slug.replace('_', ' ').replace('-', ' ').title()

class AnswerIn(BaseModel):
    card_id: int
    rating: int  # 1 = Again, 2 = Hard, 3 = Good, 4 = Easy
    response_time: int = 0
    has_association: bool | None = None
    is_cram: bool = False
    is_introduction: bool = False
    is_fast_track: bool = False
    answer_format: str | None = Field(None, pattern="^(open|flip)$")   # как карточка была предъявлена
    auto_score: float | None = Field(None, ge=0, le=1)                   # оценка локального проверяющего для открытых
    client_id: str | None = Field(None, max_length=64)   # уникален на ответ: повторная отправка не задваивает лог
    answered_at: int | None = None                        # мс от эпохи: реальный момент ответа при отложенной отправке

def apply_interleaving(cards_list: list, max_consecutive: int = 1, key=lambda c: c.subject) -> list:
    """
    Алгоритмический балансировщик (интерливинг).
    Гарантирует, что подряд пойдет не более max_consecutive карт одной группы (по умолчанию — предмета).
    """
    if not cards_list:
        return []
        
    by_subject = defaultdict(list)
    for c in cards_list:
        by_subject[key(c)].append(c)
        
    interleaved_result = []
    last_subject = None
    consecutive_count = 0
    
    while by_subject:
        # Сортируем темы по остаточному количеству карт для исключения когнитивного голодания крупных топиков
        available_subjects = sorted(by_subject.keys(), key=lambda s: len(by_subject[s]), reverse=True)
        chosen_subject = None
        
        for sub in available_subjects:
            if sub == last_subject and consecutive_count >= max_consecutive:
                continue
            chosen_subject = sub
            break
            
        # Защитный фолбэк: если правил не осталось, забираем то, что есть в избытке
        if not chosen_subject:
            chosen_subject = available_subjects[0]
            
        card = by_subject[chosen_subject].pop(0)
        if not by_subject[chosen_subject]:
            del by_subject[chosen_subject]
            
        if chosen_subject == last_subject:
            consecutive_count += 1
        else:
            last_subject = chosen_subject
            consecutive_count = 1
            
        interleaved_result.append(card)
        
    return interleaved_result

CRAM_ROUND_SIZE = 20   # карточек за один раунд штурма

# --- 1. ВЫДАЧА ОЧЕРЕДИ С ИНТЕРЛИВИНГОМ ТЕМ И ИЗОЛЯЦИЕЙ ПО ПОЛЬЗОВАТЕЛЮ ---
@router.get("/session")
async def get_session_cards(
    subject: Optional[str] = Query("all"), 
    mode: str = Query("mixed"), 
    node_id: Annotated[Optional[int], Query(description="Путь знаний: новые карточки только этого узла")] = None,
    limit_cards: Annotated[Optional[int], Query(ge=1, le=200, description="Обрезать очередь (короткие подходы)")] = None,
    due_only: Annotated[bool, Query(description="Заучивание — только карточки, у которых подошёл срок")] = False,
    exam_plan: Annotated[Optional[int], Query(description="Режим экзамена: карточки билетов этого плана")] = None,
    exam_drill: Annotated[bool, Query(description="Режим экзамена: прогон уже отвеченных билетов")] = False,
    only_changes: Annotated[bool, Query(description="Прежнее имя фильтра marks=flash: только карточки «⚡ изменилось»")] = False,
    marks: Annotated[str, Query(description="Только отмеченные: flash (⚡ изменилось), star (★ важно) или оба через запятую")] = "",
    current_user: str = Depends(get_current_user_id),
    db: AsyncSession = Depends(get_db)
):
    if not subject:
        stmt = select(Card.subject).where(Card.user_id == current_user).order_by(Card.next_review.desc()).limit(1)
        res = await db.execute(stmt)
        active_sub = res.scalar()
        subject = active_sub or "all"

    now = utc_now()
    mark_filter = parse_marks(marks, only_changes)
    
    # Проверяем участие в научном эксперименте
    is_participant, phase = await get_user_experiment_status(current_user, db)

    if is_participant and phase == 1:
        # Фаза 1: лимит карт и target_retention для участников (предмет задается розданной колодой)
        limit = settings.EXPERIMENT_DAILY_LIMIT
        target_retention = 0.9
    else:
        # Получаем персональные настройки пользователя из БД
        setting_res = await db.execute(select(UserSetting).filter(UserSetting.user_id == current_user))
        user_setting = setting_res.scalar_one_or_none()
        user_daily_limit = user_setting.daily_limit if user_setting else 10
        
        # Лимит для конкретного предмета
        subject_limits = user_setting.subject_limits if (user_setting and user_setting.subject_limits) else {}
        limit = subject_limits.get(subject, user_daily_limit)

    sub_aliases = get_all_subject_aliases(subject) if subject != 'all' else ['all']

    # 1. Сбор просроченных повторений (REV) текущего пользователя с упорядочиванием по темам и дидактике
    review_stmt = select(Card).filter(
        Card.user_id == current_user,
        Card.is_suspended.isnot(True),  # «не нужна» — отложена человеком
        Card.state == 2, 
        Card.next_review <= now
    )
    if subject != 'all':
        review_stmt = review_stmt.filter(Card.subject.in_(sub_aliases))
    if mark_filter:
        review_stmt = review_stmt.filter(card_marks_clause(Card, mark_filter))
    # Сначала самые просроченные; внутри предмета темы чередуются ниже (interleaving)
    review_stmt = review_stmt.order_by(Card.next_review.asc(), Card.id.asc())
    review_res = await db.execute(review_stmt)
    due_reviews = review_res.scalars().all()

    # 2. Сбор краткосрочной памяти внутри дня (LRN) текущего пользователя
    intra_stmt = select(Card).filter(
        Card.user_id == current_user,
        Card.is_suspended.isnot(True),
        Card.state.in_([1, 3])
    )
    if subject != 'all':
        intra_stmt = intra_stmt.filter(Card.subject.in_(sub_aliases))
    if mark_filter:
        intra_stmt = intra_stmt.filter(card_marks_clause(Card, mark_filter))
    if due_only:
        intra_stmt = intra_stmt.filter(Card.next_review <= now)
    intra_stmt = intra_stmt.order_by(Card.next_review.asc(), Card.id.asc())
    intra_res = await db.execute(intra_stmt)
    intra_day_cards = intra_res.scalars().all()

    # 3. Расчет квот на новые карты с учетом уже изученных именно этим пользователем за день
    today_start = await user_day_start(db, current_user)
    
    new_today_stmt = select(ReviewLog.card_id).distinct().join(Card, ReviewLog.card_id == Card.id).filter(
        ReviewLog.user_id == current_user,
        ReviewLog.state == 0,
        ReviewLog.review_time >= today_start
    )
    if subject != 'all':
        new_today_stmt = new_today_stmt.filter(Card.subject.in_(sub_aliases))
        
    new_today_res = await db.execute(new_today_stmt)
    already_learned_today = len(new_today_res.scalars().all())
    
    allowed_new_count = max(0, limit - already_learned_today)

    new_cards = []
    if node_id is not None:
        # Путь знаний: урок и его карточки неделимы — после урока выдаём все его новые карточки,
        # даже сверх дневной нормы (решение, начинать ли урок, принимает план дня)
        node_stmt = select(Card).filter(
            Card.user_id == current_user,
            Card.is_suspended.isnot(True),
            Card.state == 0,
            Card.node_id == node_id,
            Card.node_id.in_(unlocked_node_ids_subquery(current_user))
        ).order_by(Card.lesson_flag.is_(None), Card.topological_rank.asc(), Card.id.asc())  # сначала карточки из ошибок и удивлений урока
        new_cards = (await db.execute(node_stmt)).scalars().all()
    elif allowed_new_count > 0:
        new_stmt = select(Card).filter(
            Card.user_id == current_user,
            Card.is_suspended.isnot(True),
            Card.state == 0,
            # Путь знаний: новые карточки узла доступны только после его урока
            or_(Card.node_id.is_(None), Card.node_id.in_(unlocked_node_ids_subquery(current_user))),
            # Билеты к экзамену выдаёт только режим экзамена — после тем, на которые они опираются
            ticket_card_filter(),
        )
        if subject != 'all':
            new_stmt = new_stmt.filter(Card.subject.in_(sub_aliases))
        if mark_filter:
            new_stmt = new_stmt.filter(card_marks_clause(Card, mark_filter))
        new_stmt = new_stmt.order_by(Card.lesson_flag.is_(None), Card.topological_rank.asc(), Card.subject.asc(), Card.id.asc()).limit(allowed_new_count)
        new_res = await db.execute(new_stmt)
        new_cards = new_res.scalars().all()
    elif mode == "new":
        # Если пользователь ЯВНО нажал "Учить новое/еще", но дневная квота исчерпана —
        # не блокируем экран, выдаем дополнительную порцию новых карт (Over-limit study)
        extra_limit = limit or 10
        extra_stmt = select(Card).filter(
            Card.user_id == current_user,
            Card.is_suspended.isnot(True),
            Card.state == 0,
            # Путь знаний: новые карточки узла доступны только после его урока
            or_(Card.node_id.is_(None), Card.node_id.in_(unlocked_node_ids_subquery(current_user))),
            # Билеты к экзамену выдаёт только режим экзамена — после тем, на которые они опираются
            ticket_card_filter(),
        )
        if subject != 'all':
            extra_stmt = extra_stmt.filter(Card.subject.in_(sub_aliases))
        if mark_filter:
            extra_stmt = extra_stmt.filter(card_marks_clause(Card, mark_filter))
        extra_stmt = extra_stmt.order_by(Card.topological_rank.asc(), Card.subject.asc(), Card.id.asc()).limit(extra_limit)
        extra_res = await db.execute(extra_stmt)
        new_cards = extra_res.scalars().all()

    if exam_plan is not None:
        # Режим экзамена: новые готовые билеты или прогон уже отвеченных (сначала самые шаткие)
        full_pool = await exam_session_cards(db, current_user, exam_plan, drill=exam_drill, limit=limit_cards, marks=mark_filter)
    elif mode == "new":
        # Режим "Учить новое": СТРОГО только новые карточки (state == 0), ни одной старой
        full_pool = new_cards
    elif mode == "review":
        # Режим "Повторение": долгосрочные повторения (state == 2) + краткосрочные внутри дня (state in [1, 3]).
        # Внутри предмета темы (узлы пути) чередуются: подряд не идут две карточки одного узла.
        full_pool = due_reviews + intra_day_cards
        if subject != 'all':
            full_pool = apply_interleaving(full_pool, 1, key=lambda c: c.node_id or c.organ_slug or c.id)
    elif mode == "cram":
        # Режим "Штурм": только изученные карточки выбранного предмета (state in [1, 2, 3]); «Все предметы» — вперемешку.
        # Выборка случайная, но трудные карточки (высокая сложность, ошибки) выпадают чаще; то, что уже прошло в штурме
        # сегодня, идёт в конец — пока не пройдёт всё остальное, одни и те же карточки не возвращаются.
        cram_stmt = select(Card).filter(Card.user_id == current_user, Card.state.in_([1, 2, 3]), Card.is_suspended.isnot(True))
        if subject != 'all':
            cram_stmt = cram_stmt.filter(Card.subject.in_(sub_aliases))
        if mark_filter:
            cram_stmt = cram_stmt.filter(card_marks_clause(Card, mark_filter))
        cram_cards = (await db.execute(cram_stmt)).scalars().all()
        cram_done_today = set((await db.execute(
            select(ReviewLog.card_id).where(
                ReviewLog.user_id == current_user, ReviewLog.is_cram == True,  # noqa: E712
                ReviewLog.review_time >= today_start,
            )
        )).scalars().all())

        def cram_order(cards):
            def weight(c):
                return 1.0 + (c.difficulty or 5.5) / 5.0 + min(c.lapses or 0, 4) * 0.25
            return sorted(cards, key=lambda c: random.random() ** (1.0 / weight(c)), reverse=True)

        fresh = [c for c in cram_cards if c.id not in cram_done_today]
        seen = [c for c in cram_cards if c.id in cram_done_today]
        full_pool = (cram_order(fresh) + cram_order(seen))[:(limit_cards or CRAM_ROUND_SIZE)]
    else: # mixed
        full_pool = due_reviews + intra_day_cards + new_cards

    # 4. Sibling Burying для Cloze: откладываем карточку, если ДРУГАЯ карточка той же фразы уже повторялась сегодня.
    # Сама карточка (например, проваленная и ждущая закрепления) откладываться не должна.
    reviewed_today_stmt = select(Card.phrase_id, Card.id).join(ReviewLog, ReviewLog.card_id == Card.id).filter(
        ReviewLog.user_id == current_user,
        ReviewLog.review_time >= today_start,
        Card.content_type == "cloze"
    ).distinct()
    reviewed_today_by_phrase = defaultdict(set)
    for phrase_id, card_id in (await db.execute(reviewed_today_stmt)).all():
        reviewed_today_by_phrase[phrase_id].add(card_id)

    filtered_pool = []
    seen_cloze_phrase_ids = set()

    for c in full_pool:
        if getattr(c, "content_type", "text") == "cloze" and c.phrase_id:
            if reviewed_today_by_phrase.get(c.phrase_id, set()) - {c.id}:
                continue  # сиблинг уже повторялся сегодня — откладываем до следующего дня
            if c.phrase_id in seen_cloze_phrase_ids:
                continue  # два сиблинга в одной очереди — оставляем первого
            seen_cloze_phrase_ids.add(c.phrase_id)
        filtered_pool.append(c)

    full_pool = filtered_pool
    if limit_cards:
        full_pool = full_pool[:limit_cards]
    
    # Интерливинг запускаем ТОЛЬКО при выборе 'all' И если это режим review/mixed,
    # но НИКОГДА не размываем новые карточки (mode == 'new'), чтобы не разрушать связность урока
    if subject == 'all' and mode not in ('new', 'cram'):
        full_pool = await asyncio.to_thread(apply_interleaving, full_pool, 1)
    
    # Оптимизация N+1: собираем все phrase_id для всех карт и загружаем их с фильтром по пользователю
    phrase_ids = {c.phrase_id for c in full_pool if c.phrase_id}
    phrase_map = {}
    if phrase_ids:
        phrases_stmt = select(Phrase).filter(Phrase.id.in_(list(phrase_ids)), Phrase.user_id == current_user)
        phrases_res = await db.execute(phrases_stmt)
        phrase_map = {p.id: p.text for p in phrases_res.scalars().all()}

    distinct_subs = {c.subject for c in full_pool if c.subject}
    display_names_cache = {}
    for s in distinct_subs:
        canon_s = resolve_subject_alias(s)
        name = await get_subject_display_name(canon_s, current_user, db)
        display_names_cache[s] = name
        display_names_cache[canon_s] = name

    # Название материала: показываем «Из: …», только когда в предмете больше одного материала (иначе это шум)
    source_ids = {c.source_id for c in full_pool if getattr(c, "source_id", None)}
    source_names: dict[int, str] = {}
    if source_ids:
        subjects_with_many = {r[0] for r in (await db.execute(
            select(Source.subject).where(Source.user_id == current_user).group_by(Source.subject).having(func.count(Source.id) > 1)
        )).all()}
        if subjects_with_many:
            source_names = {r[0]: r[1] for r in (await db.execute(
                select(Source.id, Source.name).where(Source.id.in_(source_ids), Source.subject.in_(subjects_with_many))
            )).all()}

    # Формат предъявления: часть подходящих зрелых карточек показываем письменно (политика — в open_policy)
    open_ids: set = set()
    if mode in ("mixed", "review") and not (is_participant and phase == 1):
        open_mode = (await db.execute(
            select(UserSetting.open_mode).where(UserSetting.user_id == current_user)
        )).scalar_one_or_none()
        recent = (await db.execute(
            select(ReviewLog.rating).where(
                ReviewLog.user_id == current_user, ReviewLog.answer_format == "open", ReviewLog.is_cram == False  # noqa: E712
            ).order_by(ReviewLog.review_time.desc()).limit(30)
        )).scalars().all()
        accuracy = (sum(1 for r in recent if r >= 3) / len(recent)) if recent else None
        open_ids = pick_open_ids(
            full_pool, open_mode, day_key=today_start.strftime("%Y-%m-%d"),
            recent_accuracy=accuracy, n_recent=len(recent), salt=current_user,
        )

    result = []
    for c in full_pool:
        phrase_text = phrase_map.get(c.phrase_id, "") or ""
        lapses_count = c.lapses or 0

        # Расчет дидактического контекста и причины появления карточки
        interval_days = 0
        if c.state == 2 and c.next_review and c.last_review:
            try:
                interval_days = max(1, round((c.next_review - c.last_review).total_seconds() / 86400))
            except Exception:
                interval_days = max(1, round(c.stability or 1.0))
        elif c.state == 2 and c.stability:
            interval_days = max(1, round(c.stability))

        if c.answer_type == TICKET_ANSWER_TYPE:
            reason_type = "exam"
            reason_icon = "assignment"
            reason_label = "Билет к экзамену"
        elif mode == "cram":
            reason_type = "cram"
            reason_icon = "local_fire_department"
            diff_val = round(c.difficulty or 5.5, 1)
            reason_label = f"Штурм (сложность {diff_val})"
        elif c.state == 0:
            reason_type = "new"
            reason_icon = "school"
            reason_label = "Новое понятие"
        elif c.state == 1:
            reason_type = "learning"
            reason_icon = "bolt"
            reason_label = "Закрепление (шаг 2)"
        elif c.state == 3:
            reason_type = "relearning"
            reason_icon = "warning"
            reason_label = "Закрепление ошибки"
        elif c.state == 2:
            reason_type = "review"
            reason_icon = "history"
            reason_label = f"Повторение ({interval_days} дн.)" if interval_days > 0 else "Повторение FSRS"
        else:
            reason_type = "review"
            reason_icon = "history"
            reason_label = "Повторение FSRS"

        canon_sub = resolve_subject_alias(c.subject or "")
        sub_title = display_names_cache.get(c.subject) or display_names_cache.get(canon_sub) or (c.subject.replace("_", " ").title() if c.subject else "Курс")

        result.append({
            "id": c.id, 
            "text": c.text, 
            "secondary_text": c.secondary_text if c.secondary_text else "",
            "translation": c.translation, 
            "state": c.state, 
            "subject": c.subject,
            "subject_title": sub_title,
            "reason_type": reason_type,
            "reason_label": reason_label,
            "reason_icon": reason_icon,
            "interval_days": interval_days,
            "is_anchored": c.is_anchored, 
            "phrase_text": phrase_text, 
            "chapter": phrase_text,
            "mnemonic": c.mnemonic,
            "has_seen_intro": c.has_seen_intro,
            "intro_phase": c.intro_phase,
            "content_type": c.content_type,
            "example": c.example if c.example else "",
            "topological_rank": c.topological_rank or 0,
            "organ_slug": c.organ_slug or "",
            "node_id": c.node_id,
            "source_name": source_names.get(c.source_id, "") if getattr(c, "source_id", None) else "",
            "presentation": "open" if (c.content_type == "open" or c.id in open_ids) else "flip",
            "answer_kind": answer_kind(c.translation),
            "layer": c.layer if c.layer is not None else 1,
            "lapses": lapses_count,
            "is_leech": lapses_count >= 4,
            "lesson_flag": c.lesson_flag,
            "user_analogy": c.user_analogy,
            "marks": card_marks(c),
        })
    return result


async def get_next_train_session(
    subject: Optional[str] = None,
    mode: str = "mixed",
    current_user: str = "default_user",
    db: AsyncSession = None
):
    if not subject or subject == "all":
        stmt = select(Card.subject).where(Card.user_id == current_user).order_by(Card.next_review.desc()).limit(1)
        res = await db.execute(stmt)
        active_sub = res.scalar()
        subject = active_sub or "all"
    return await get_session_cards(subject=subject, mode=mode, current_user=current_user, db=db)

class CardMarkIn(BaseModel):
    mark: str = Field(..., max_length=16)
    on: bool = True
    client_id: str | None = Field(None, max_length=64)   # повтор после обрыва связи не записывается дважды


@router.post("/card/{card_id}/mark")
async def mark_card(card_id: int, payload: CardMarkIn, current_user: str = Depends(get_current_user_id),
                    db: AsyncSession = Depends(get_db)):
    """Пометка карточки «⚡ изменилось» или «★ важно» (включить или снять). У карточки-билета пометка копируется на билет."""
    if payload.mark not in MARKS:
        raise HTTPException(status_code=400, detail="Неизвестная пометка")
    card = (await db.execute(select(Card).where(Card.id == card_id, Card.user_id == current_user))).scalar_one_or_none()
    if not card:
        raise HTTPException(status_code=404, detail="Карточка не найдена")
    if await already_done(db, current_user, payload.client_id):
        return {"id": card.id, "marks": card_marks(card), "duplicate": True}
    card.marks = set_mark(card.marks, payload.mark, payload.on) or None
    if card.answer_type == TICKET_ANSWER_TYPE:
        from app.database.models import ExamTicket
        for t in (await db.execute(select(ExamTicket).where(ExamTicket.card_id == card.id, ExamTicket.user_id == current_user))).scalars().all():
            t.marks = set_mark(t.marks, payload.mark, payload.on) or None
    if not await commit_once(db, current_user, payload.client_id, "mark"):
        return {"id": card.id, "marks": card_marks(card), "duplicate": True}
    return {"id": card.id, "marks": card_marks(card)}


# --- 2. СПИСОК ПРЕДМЕТОВ ТЕКУЩЕГО ПОЛЬЗОВАТЕЛЯ ---
@router.get("/subjects")
async def get_available_subjects(
    current_user: str = Depends(get_current_user_id),
    db: AsyncSession = Depends(get_db)
):
    stmt_cards = select(Card.subject).filter(Card.user_id == current_user).distinct()
    stmt_phrases = select(Phrase.subject).filter(Phrase.user_id == current_user).distinct()
    res_cards = await db.execute(stmt_cards)
    res_phrases = await db.execute(stmt_phrases)
    raw_subjects = [s[0] for s in res_cards.all() if s[0]] + [s[0] for s in res_phrases.all() if s[0]]
    unique_subjects = sorted(list(dict.fromkeys(raw_subjects)))
    return unique_subjects

# --- 3. ОБРАБОТКА ОТВЕТОВ И ВАЛИДАЦИЯ FSRS В БД ---
@router.post("/answer")
async def handle_answer(
    payload: AnswerIn, 
    current_user: str = Depends(get_current_user_id),
    db: AsyncSession = Depends(get_db)
):
    if payload.rating not in (1, 2, 3, 4):
        raise HTTPException(status_code=400, detail="Неверный рейтинг. Допустимо от 1 до 4.")

    # Идемпотентность: клиент мог повторить запрос, ответ на который потерялся по дороге
    if payload.client_id:
        dup = (await db.execute(
            select(ReviewLog.id).where(ReviewLog.user_id == current_user, ReviewLog.client_id == payload.client_id).limit(1)
        )).scalar()
        if dup:
            return {"status": "success", "duplicate": True}

    stmt = select(Card).filter(Card.id == payload.card_id, Card.user_id == current_user)
    res = await db.execute(stmt)
    card = res.scalar_one_or_none()
    if not card:
        raise HTTPException(status_code=404, detail="Карточка не найдена или нет прав доступа")

    # Санитария таймингов (защита от мисскликов и когнитивных выбросов)
    is_outlier = False
    effective_rating = payload.rating
    effective_response_time = payload.response_time

    # Порог «мисклика» не применяем к вводным шагам: там ответ — осознанное нажатие кнопки, а не оценка вспоминания
    is_intro_step = payload.is_introduction or payload.is_fast_track
    if payload.response_time < 600 and not is_intro_step:
        is_outlier = True
        if effective_rating == 4:
            effective_rating = 3  # запретить начисление Easy (<600 мс трактуется как миссклик)
    elif payload.response_time > 30000:
        is_outlier = True
        effective_response_time = 15000  # безопасное значение для исключения искусственных штрафов FSRS

    # Получаем target_retention с учетом научного эксперимента
    is_participant, phase = await get_user_experiment_status(current_user, db)

    if is_participant and phase == 1:
        target_retention = 0.9
    else:
        setting_res = await db.execute(select(UserSetting).filter(UserSetting.user_id == current_user))
        user_setting = setting_res.scalar_one_or_none()
        target_retention = user_setting.target_retention if user_setting else 0.9

    now = utc_now()
    if payload.answered_at:
        # Отложенная отправка: берём реальное время ответа, если оно правдоподобно (не из будущего и не старше 3 дней)
        try:
            answered = datetime.fromtimestamp(payload.answered_at / 1000.0, tz=timezone.utc).replace(tzinfo=None)
            if now - timedelta(days=3) <= answered <= now + timedelta(seconds=60):
                now = min(answered, now)
        except (OverflowError, OSError, ValueError):
            pass
    old_state = card.state
    old_next_review = card.next_review
    
    scheduled_days = 0
    if card.last_review and old_next_review:
        scheduled_days = (old_next_review - card.last_review).days

    # Адаптивная калибровка retention на основе последних 30 логов пользователя
    recent_logs_stmt = select(ReviewLog.rating).where(ReviewLog.user_id == current_user).order_by(ReviewLog.review_time.desc()).limit(30)
    recent_logs_res = await db.execute(recent_logs_stmt)
    ratings = [{"rating": r} for r in recent_logs_res.scalars().all()]
    factor = calculate_adaptive_retention_factor(ratings)

    # Расчет интервалов через ядро FSRS с учетом санированного response_time, target_retention и адаптивного retention_factor
    stability, difficulty, state, next_review, elapsed_days = calculate_intervals(
        card=card, 
        rating=effective_rating, 
        now=now,
        response_time=effective_response_time,
        target_retention=target_retention,
        retention_factor=factor
    )

    # Валидация и обновление весов в БД, если не Штурм (cram)
    if not payload.is_cram:
        if effective_rating == 1:
            card.lapses += 1
        card.stability = stability
        card.difficulty = difficulty
        card.state = state
        # Уверенная ошибка в предтесте темы: первый интервал в днях чуть короче (без флага ничего не меняется)
        next_review = adjust_first_review(card, old_state, state, now, next_review)
        card.next_review = next_review
        card.last_review = now
        if payload.is_introduction or payload.is_fast_track:
            card.has_seen_intro = True

    # Определяем наличие ассоциации, если не передано явно
    has_assoc = payload.has_association
    if has_assoc is None:
        has_assoc = card.mnemonic is not None

    # Гарантированное сохранение ReviewLog (включая режим is_cram = True)
    log = ReviewLog(
        card_id=card.id,
        user_id=current_user,
        rating=effective_rating,
        review_time=now,
        state=old_state,
        elapsed_days=int(elapsed_days),
        scheduled_days=scheduled_days,
        has_association=has_assoc,
        response_time=payload.response_time,  # фиксируем реальное время задержки
        stability=stability,
        difficulty=difficulty,
        timestamp=now,
        is_outlier=is_outlier,
        is_cram=payload.is_cram,
        client_id=payload.client_id,
        answer_format=payload.answer_format,
        auto_score=payload.auto_score
    )
    db.add(log)
    await db.commit()
    
    return {"status": "success"}

submit_answer = handle_answer