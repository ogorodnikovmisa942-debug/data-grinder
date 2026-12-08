# app/api/endpoints/cards.py
import json
import secrets
from pathlib import Path
from typing import Optional, List
from datetime import datetime

from fastapi import APIRouter, Depends, Query, HTTPException, status, Response
from pydantic import BaseModel, Field
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy import select, func, delete, update

from app.database.session import get_db
from app.database.models import (
    Card, ReviewLog, Phrase, Category, KnowledgeNode, KnowledgeEdge, PracticeItem, PracticeSessionLog, UserSetting, GenerationJob, LearningEvent, utc_now
)
from app.services.ai_gateway import regenerate_card_mnemonic
from app.services.marks import card_marks
from app.services.graph_service import resolve_subject_alias, get_all_subject_aliases
from app.services.card_db_sync import check_experiment_lock
from app.services.knowledge_path import wipe_subject
from app.core.auth import get_current_user_id
from app.core.config import settings
from app.services.blur_markup import strip_blur_markup

router = APIRouter()


class ShareDeckIn(BaseModel):
    subject: str


class ManualCardIn(BaseModel):
    subject: str
    phrase_title: str = "Пользовательские карточки"
    text: str
    secondary_text: str = ""
    translation: str
    example: str = ""
    difficulty: float = 5.0
    mnemonic_keyword: str = ""
    mnemonic_cue: str = ""


class CardUpdateIn(BaseModel):
    text: str
    secondary_text: str = ""
    translation: str
    example: str = ""
    mnemonic_keyword: str = ""
    mnemonic_cue: str = ""


class CardMoveIn(BaseModel):
    target_subject: str


class BulkCardMoveIn(BaseModel):
    card_ids: list[int]
    target_subject: str


class BulkCardDeleteIn(BaseModel):
    card_ids: list[int]


class RegenerateMnemonicIn(BaseModel):
    preference: str = "visual"
    text: str | None = None
    translation: str | None = None
    subject: str | None = None


class SubjectRenameIn(BaseModel):
    old_subject: str
    new_subject: str


# --- 1. ВЫДАЧА АРХИВА КАРТОЧЕК ТЕКУЩЕГО ПОЛЬЗОВАТЕЛЯ ---
@router.get("/data/cards")
async def get_all_cards(
    subject: str = Query("all"), 
    page: int = Query(1, ge=1), 
    limit: int = Query(1000, ge=1, le=10000), 
    current_user: str = Depends(get_current_user_id),
    db: AsyncSession = Depends(get_db)
):
    stmt = select(Card).filter(Card.user_id == current_user)
    if subject != 'all': 
        sub_aliases = get_all_subject_aliases(subject)
        stmt = stmt.filter(Card.subject.in_(sub_aliases))
    
    count_stmt = select(func.count()).select_from(stmt.subquery())
    count_res = await db.execute(count_stmt)
    total = count_res.scalar_one()

    offset = (page - 1) * limit
    stmt = stmt.offset(offset).limit(limit)
    cards_res = await db.execute(stmt)
    cards = cards_res.scalars().all()
    
    return {
        "total": total, 
        "page": page, 
        "limit": limit,
        "cards": [
            {
                "id": c.id, 
                "text": c.text, 
                "secondary_text": c.secondary_text if c.secondary_text else "", 
                "translation": c.translation, 
                "state": c.state, 
                "subject": c.subject, 
                "example": c.example if c.example else "",
                "mnemonic": c.mnemonic,
                "next_review": c.next_review.isoformat() if c.next_review else None,
                "last_review": c.last_review.isoformat() if c.last_review else None,
                "lapses": c.lapses or 0,
                "stability": round(c.stability or 0.0, 1),
                "user_analogy": c.user_analogy,
                "marks": card_marks(c),
            }
            for c in cards
        ]
    }


@router.get("/data/cards/export")
async def export_cards_json(
    subject: str = Query("all"),
    current_user: str = Depends(get_current_user_id),
    db: AsyncSession = Depends(get_db)
):
    """
    Экспорт карточек текущего пользователя в эталонном формате пресета .json.
    Идеально подходит для скачивания колоды и последующей раздачи всем участникам.
    """
    sub_aliases = get_all_subject_aliases(subject) if subject != "all" else ["all"]
    stmt = select(Card).filter(Card.user_id == current_user)
    if subject != "all":
        stmt = stmt.filter(Card.subject.in_(sub_aliases))
    stmt = stmt.order_by(Card.topological_rank.asc(), Card.id.asc())

    res = await db.execute(stmt)
    cards = res.scalars().all()

    canonical = resolve_subject_alias(subject)
    phrase_title = f"Курс: {canonical}"
    if cards:
        p_stmt = select(Phrase.text).filter(Phrase.user_id == cards[0].user_id)
        if subject != "all":
            p_stmt = p_stmt.filter(Phrase.subject.in_(sub_aliases))
        found_title = (await db.execute(p_stmt)).scalar()
        if found_title:
            phrase_title = found_title

    payload = {
        "phrase_title": phrase_title,
        "subject_slug": canonical if subject != "all" else (cards[0].subject if cards else canonical),
        "total_cards": len(cards),
        "cards": [
            {
                "text": c.text,
                "secondary_text": c.secondary_text or "",
                "translation": strip_blur_markup(c.translation),
                "example": c.example or "",
                "mnemonic": c.mnemonic,
                "organ_slug": c.organ_slug,
                "layer": c.layer,
                "topological_rank": c.topological_rank
            }
            for c in cards
        ]
    }

    json_bytes = json.dumps(payload, ensure_ascii=False, indent=2).encode("utf-8")
    sub_tag = canonical if subject != "all" else "all_subjects"
    filename = f"grinder_deck_{sub_tag}.json"

    return Response(
        content=json_bytes,
        media_type="application/json; charset=utf-8",
        headers={
            "Content-Disposition": f'attachment; filename="{filename}"',
            "Cache-Control": "no-cache"
        }
    )


@router.post("/data/cards/share")
async def share_cards_deck(
    payload: ShareDeckIn,
    current_user: str = Depends(get_current_user_id),
    db: AsyncSession = Depends(get_db)
):
    """
    Генерирует уникальный ключ/диплинк для вирусного шеринга колоды карточек с друзьями в Telegram.
    """
    sub = payload.subject.strip().lower()
    if not sub or sub == "all":
        raise HTTPException(status_code=400, detail="Укажите конкретный предмет для шеринга.")

    canonical = resolve_subject_alias(sub)
    sub_aliases = get_all_subject_aliases(sub)

    stmt = select(Card).filter(Card.user_id == current_user, Card.subject.in_(sub_aliases)).order_by(Card.id.asc())
    cards = (await db.execute(stmt)).scalars().all()

    if not cards:
        raise HTTPException(status_code=404, detail="В этой колоде пока нет карточек для шеринга.")

    p_stmt = select(Phrase.text).filter(Phrase.user_id == cards[0].user_id, Phrase.subject.in_(sub_aliases))
    found_title = (await db.execute(p_stmt)).scalar() or f"Колода: {canonical}"

    share_key = secrets.token_hex(4)
    deck_data = {
        "phrase_title": found_title,
        "subject_slug": canonical,
        "created_by": current_user,
        "created_at": utc_now().isoformat(),
        "total_cards": len(cards),
        "cards": [
            {
                "text": c.text,
                "secondary_text": c.secondary_text or "",
                "translation": strip_blur_markup(c.translation),
                "example": c.example or "",
                "mnemonic": c.mnemonic,
                "content_type": getattr(c, "content_type", "text")
            }
            for c in cards
        ]
    }

    shares_dir = Path("app/static/presets/shares")
    shares_dir.mkdir(parents=True, exist_ok=True)
    share_file = shares_dir / f"{share_key}.json"
    share_file.write_text(json.dumps(deck_data, ensure_ascii=False, indent=2), encoding="utf-8")

    bot_username = getattr(settings, "TELEGRAM_BOT_USERNAME", "") or "DATAGRINDERbot"
    bot_clean = str(bot_username).lstrip("@")
    tg_link = f"https://t.me/{bot_clean}?start=deck_{share_key}"

    return {
        "status": "success",
        "share_key": share_key,
        "subject": sub,
        "theme": found_title,
        "title": found_title,
        "cards_count": len(cards),
        "total_cards": len(cards),
        "tg_link": tg_link,
        "share_url": tg_link
    }


# --- 5. РУЧНОЕ СОЗДАНИЕ И РЕДАКТИРОВАНИЕ КАРТОЧЕК ---
@router.post("/management/cards")
async def create_manual_card(
    payload: ManualCardIn,
    current_user: str = Depends(get_current_user_id),
    db: AsyncSession = Depends(get_db)
):
    await check_experiment_lock(current_user, db)
    if not payload.text.strip() or not payload.translation.strip():
        raise HTTPException(status_code=400, detail="Лицевая сторона и перевод обязательны.")

    clean_sub = payload.subject.strip().lower() or "generic"
    canonical = resolve_subject_alias(clean_sub)
    clean_title = payload.phrase_title.strip() or "Пользовательские карточки"
    
    phrase_res = await db.execute(
        select(Phrase).filter(Phrase.text == clean_title, Phrase.subject == canonical, Phrase.user_id == current_user)
    )
    phrase = phrase_res.scalar_one_or_none()
    if not phrase:
        phrase = Phrase(text=clean_title, subject=canonical, user_id=current_user)
        db.add(phrase)
        await db.flush()

    mnemonic_json = None
    if payload.mnemonic_keyword or payload.mnemonic_cue:
        mnemonic_json = {
            "keyword": payload.mnemonic_keyword.strip(),
            "verbal_cue": payload.mnemonic_cue.strip()
        }

    card = Card(
        phrase_id=phrase.id,
        user_id=current_user,
        subject=canonical,
        text=payload.text.strip(),
        secondary_text=payload.secondary_text.strip(),
        translation=payload.translation.strip(),
        example=payload.example.strip(),
        difficulty=payload.difficulty,
        stability=1.5 if mnemonic_json else 1.0,
        state=0,
        mnemonic=mnemonic_json,
        next_review=utc_now()
    )
    db.add(card)
    await db.flush()
    saved_id = card.id

    # Синхронизируем граф знаний и практику для предмета (R2.2)

    await db.commit()
    return {"status": "success", "card_id": saved_id}


@router.put("/management/cards/{card_id}")
async def update_single_card(
    card_id: int,
    payload: CardUpdateIn,
    current_user: str = Depends(get_current_user_id),
    db: AsyncSession = Depends(get_db)
):
    await check_experiment_lock(current_user, db)
    card_res = await db.execute(select(Card).filter(Card.id == card_id, Card.user_id == current_user))
    card = card_res.scalar_one_or_none()
    if not card:
        raise HTTPException(status_code=404, detail="Карточка не найдена или нет прав доступа")

    card.text = payload.text.strip()
    card.secondary_text = payload.secondary_text.strip()
    card.translation = payload.translation.strip()
    card.example = payload.example.strip()

    if payload.mnemonic_keyword or payload.mnemonic_cue:
        card.mnemonic = {
            "keyword": payload.mnemonic_keyword.strip(),
            "verbal_cue": payload.mnemonic_cue.strip()
        }

    await db.commit()
    return {"status": "success", "card_id": card.id}


# --- 5.5 УЧАСТИЕ В КАРТОЧКЕ: ПЕРЕПИСАТЬ СВОИМИ СЛОВАМИ ИЛИ ОТКЛОНИТЬ («НЕ НУЖНА») ---
class CardRewriteIn(BaseModel):
    text: str = Field(..., min_length=2, max_length=500)
    translation: str = Field(..., min_length=1, max_length=1000)


async def _own_card(db: AsyncSession, user_id: str, card_id: int) -> Card:
    card = (await db.execute(select(Card).filter(Card.id == card_id, Card.user_id == user_id))).scalar_one_or_none()
    if not card:
        raise HTTPException(status_code=404, detail="Карточка не найдена")
    return card


@router.post("/cards/{card_id}/rewrite")
async def rewrite_card(card_id: int, payload: CardRewriteIn, current_user: str = Depends(get_current_user_id),
                       db: AsyncSession = Depends(get_db)):
    """Переписать карточку своими словами (эффект генерации). Прогресс FSRS сохраняется; прежний текст — в журнале."""
    await check_experiment_lock(current_user, db)
    card = await _own_card(db, current_user, card_id)
    new_text, new_tr = " ".join(payload.text.split()), " ".join(payload.translation.split())
    old = {"text": card.text, "translation": card.translation}
    card.text, card.translation = new_text, new_tr
    # Дистракторы и тезисы проверки писались под старую формулировку ответа: с новой они могут не сойтись
    if _norm_answer(old["translation"]) != _norm_answer(new_tr):
        card.distractors = None
        card.key_points = None
    db.add(LearningEvent(user_id=current_user, subject=card.subject, node_id=card.node_id, card_id=card.id, kind="card_rewrite",
                         payload={"old": old, "new": {"text": new_text, "translation": new_tr}, "state": card.state}))
    await db.commit()
    return {"status": "success", "card_id": card.id, "text": card.text, "translation": card.translation}


def _norm_answer(text: str) -> str:
    return " ".join(str(text or "").lower().replace("ё", "е").split()).strip(" .")


@router.post("/cards/{card_id}/reject")
async def reject_card(card_id: int, current_user: str = Depends(get_current_user_id), db: AsyncSession = Depends(get_db)):
    """«Не нужна»: карточка откладывается (в очереди её больше нет), но не удаляется — её можно вернуть."""
    await check_experiment_lock(current_user, db)
    card = await _own_card(db, current_user, card_id)
    card.is_suspended = True
    db.add(LearningEvent(user_id=current_user, subject=card.subject, node_id=card.node_id, card_id=card.id, kind="card_reject",
                         payload={"state": card.state, "lesson_flag": card.lesson_flag}))
    await db.commit()
    return {"status": "success", "card_id": card.id, "suspended": True}


@router.post("/cards/{card_id}/restore")
async def restore_card(card_id: int, current_user: str = Depends(get_current_user_id), db: AsyncSession = Depends(get_db)):
    """Вернуть отклонённую карточку в учёбу."""
    card = await _own_card(db, current_user, card_id)
    card.is_suspended = False
    db.add(LearningEvent(user_id=current_user, subject=card.subject, node_id=card.node_id, card_id=card.id, kind="card_restore"))
    await db.commit()
    return {"status": "success", "card_id": card.id, "suspended": False}


# --- 5.6 СВОЯ АНАЛОГИЯ: ИЗМЕНИТЬ И УДАЛИТЬ ---
class CardAnalogyIn(BaseModel):
    text: str = Field("", max_length=500)                 # пусто — удалить аналогию
    client_id: str | None = Field(None, max_length=64)    # повтор после обрыва связи не записывается дважды


async def _analogy_cards(db: AsyncSession, user_id: str, card: Card) -> list[Card]:
    """Карточки, несущие ту же аналогию: аналогия записывается на все карточки темы (в том числе отложенные)."""
    if not card.user_analogy:
        return []
    if card.node_id is None:
        return [card]
    text = (card.user_analogy or {}).get("text")
    rows = (await db.execute(select(Card).where(Card.user_id == user_id, Card.node_id == card.node_id,
                                                Card.user_analogy.isnot(None)))).scalars().all()
    same = [c for c in rows if (c.user_analogy or {}).get("text") == text]
    return same if card in same else same + [card]


async def _change_analogy(db: AsyncSession, user_id: str, card_id: int, text: str, client_id: str | None) -> dict:
    from app.services.client_requests import already_done, commit_once
    card = await _own_card(db, user_id, card_id)
    text = " ".join((text or "").split())
    if 0 < len(text) < 3:
        raise HTTPException(status_code=422, detail="Аналогия слишком короткая")
    if await already_done(db, user_id, client_id):
        return {"status": "success", "analogy": card.user_analogy, "cards": 0, "duplicate": True}
    cards = await _analogy_cards(db, user_id, card)
    old = card.user_analogy or {}
    new = None
    if text:
        same = text == old.get("text")
        # Проверка «где ломается» относилась к прежнему тексту: при изменении её нет
        new = {"text": text, "breaks": old.get("breaks") if same else None, "checked": bool(old.get("checked")) if same else False,
               "at": utc_now().isoformat(timespec="seconds")}
    for c in cards:
        c.user_analogy = dict(new) if new else None
    if not await commit_once(db, user_id, client_id, "analogy"):
        return {"status": "success", "analogy": new, "cards": len(cards), "duplicate": True}
    return {"status": "success", "analogy": new, "cards": len(cards), "card_ids": [c.id for c in cards]}


@router.put("/cards/{card_id}/analogy")
async def edit_card_analogy(card_id: int, payload: CardAnalogyIn, current_user: str = Depends(get_current_user_id),
                            db: AsyncSession = Depends(get_db)):
    """Изменить свою аналогию: новый текст ложится на все карточки темы, где стояла эта аналогия."""
    if not " ".join(payload.text.split()):
        raise HTTPException(status_code=422, detail="Введите текст аналогии")
    return await _change_analogy(db, current_user, card_id, payload.text, payload.client_id)


@router.delete("/cards/{card_id}/analogy")
async def delete_card_analogy(card_id: int, current_user: str = Depends(get_current_user_id), db: AsyncSession = Depends(get_db)):
    """Удалить свою аналогию со всех карточек темы, где она стояла."""
    return await _change_analogy(db, current_user, card_id, "", None)


@router.post("/cards/{card_id}/analogy")
async def post_card_analogy(card_id: int, payload: CardAnalogyIn, current_user: str = Depends(get_current_user_id),
                            db: AsyncSession = Depends(get_db)):
    """То же через очередь запросов (она шлёт только POST, с client_id): пустой text — удалить, иначе изменить."""
    return await _change_analogy(db, current_user, card_id, payload.text, payload.client_id)


# --- 6. МИГРАЦИЯ КАРТОЧЕК МЕЖДУ ПРЕДМЕТАМИ ---
@router.post("/management/cards/{card_id}/move")
async def move_card(
    card_id: int, 
    payload: CardMoveIn, 
    current_user: str = Depends(get_current_user_id),
    db: AsyncSession = Depends(get_db)
):
    await check_experiment_lock(current_user, db)
    card_res = await db.execute(select(Card).filter(Card.id == card_id, Card.user_id == current_user))
    card = card_res.scalar_one_or_none()
    if not card:
        raise HTTPException(status_code=404, detail="Карточка не найдена или нет прав доступа")
    
    target_sub = resolve_subject_alias(payload.target_subject.strip().lower())
    target_aliases = get_all_subject_aliases(target_sub)
    
    phrase_res = await db.execute(
        select(Phrase).filter(Phrase.text == "[МИГРИРОВАВШИЕ КАРТОЧКИ]", Phrase.subject.in_(target_aliases), Phrase.user_id == current_user)
    )
    phrase = phrase_res.scalar_one_or_none()
    if not phrase:
        phrase = Phrase(text="[МИГРИРОВАВШИЕ КАРТОЧКИ]", subject=target_sub, user_id=current_user)
        db.add(phrase)
        await db.flush()
        
    card.subject = target_sub
    card.phrase_id = phrase.id
    card.node_id = None  # узел принадлежит пути прежнего предмета
    card.source_id = None  # и материал тоже
    await db.commit()

    return {"status": "success", "card_id": card_id, "target_subject": target_sub}


# --- 7. БЕЗОПАСНОЕ УДАЛЕНИЕ КАРТОЧЕК ---
@router.delete("/management/cards/{card_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_card(
    card_id: int, 
    current_user: str = Depends(get_current_user_id),
    db: AsyncSession = Depends(get_db)
):
    await check_experiment_lock(current_user, db)
    card_res = await db.execute(select(Card).filter(Card.id == card_id, Card.user_id == current_user))
    card = card_res.scalar_one_or_none()
    if not card: 
        raise HTTPException(status_code=404, detail="Карточка не найдена или нет прав доступа")
    sub = card.subject
    await db.execute(delete(ReviewLog).where(ReviewLog.card_id == card_id))
    await db.delete(card)
    await db.commit()
    if sub:
        await db.commit()
    return None


# --- 7.5 ПЕРЕГЕНЕРАЦИЯ АССОЦИАЦИИ ---
@router.post("/management/cards/{card_id}/regenerate_mnemonic")
async def regenerate_mnemonic(
    card_id: int, 
    payload: RegenerateMnemonicIn, 
    current_user: str = Depends(get_current_user_id),
    db: AsyncSession = Depends(get_db)
):
    card = None
    if card_id == 0:
        c_text = (payload.text or "").strip()
        c_trans = (payload.translation or "").strip()
        c_sub = (payload.subject or "general").strip()
        if not c_text or not c_trans:
            raise HTTPException(status_code=400, detail="Для генерации мнемоники укажите термин и значение")
    else:
        card_res = await db.execute(select(Card).filter(Card.id == card_id, Card.user_id == current_user))
        card = card_res.scalar_one_or_none()
        if not card: 
            raise HTTPException(status_code=404, detail="Карточка не найдена или нет прав доступа")
        c_text = card.text
        c_trans = card.translation
        c_sub = card.subject

    # Платный вызов: жёсткий суточный лимит и учёт расхода в телеметрии (по ней лимит и считается)
    from app.services.quota import enforce_mnemonic, MNEMONIC_PREFIX
    await enforce_mnemonic(db, current_user)
    calls: list[dict] = []
    try:
        new_mnemonic = await regenerate_card_mnemonic(
            text=c_text,
            translation=c_trans,
            subject=c_sub,
            preference=payload.preference,
            calls=calls,
        )
    except Exception:  # noqa: BLE001 — сеть, ответ без JSON
        raise HTTPException(status_code=502, detail="Не получилось придумать мнемонику. Попробуйте ещё раз позже.")
    finally:
        if calls:
            from app.services.generation_worker import _record_path_calls
            await _record_path_calls(f"{MNEMONIC_PREFIX}{card_id}", current_user, calls)

    if "error" in new_mnemonic:
        raise HTTPException(status_code=500, detail=new_mnemonic["error"])
        
    if card is not None:
        card.mnemonic = new_mnemonic
        await db.commit()
    return {"status": "success", "mnemonic": new_mnemonic}


# --- 8. МАССОВЫЙ ПЕРЕНОС КАРТОЧЕК ---
@router.post("/data/cards/move")
async def bulk_move_cards(
    payload: BulkCardMoveIn, 
    current_user: str = Depends(get_current_user_id),
    db: AsyncSession = Depends(get_db)
):
    await check_experiment_lock(current_user, db)
    if not payload.card_ids or not payload.target_subject.strip():
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Идентификаторы карточек не могут быть пустыми и целевой предмет должен быть указан"
        )
    
    target_sub = resolve_subject_alias(payload.target_subject.strip().lower())
    target_aliases = get_all_subject_aliases(target_sub)
    
    phrase_res = await db.execute(
        select(Phrase).filter(Phrase.text == "[МИГРИРОВАВШИЕ КАРТОЧКИ]", Phrase.subject.in_(target_aliases), Phrase.user_id == current_user)
    )
    phrase = phrase_res.scalar_one_or_none()
    if not phrase:
        phrase = Phrase(text="[МИГРИРОВАВШИЕ КАРТОЧКИ]", subject=target_sub, user_id=current_user)
        db.add(phrase)
        await db.flush()
    
    stmt = (
        update(Card)
        .where(Card.id.in_(payload.card_ids), Card.user_id == current_user)
        .values(subject=target_sub, phrase_id=phrase.id, node_id=None, source_id=None)  # узлы и материалы принадлежат пути прежнего предмета
    )
    await db.execute(stmt)
    await db.commit()
    
    return {
        "status": "success",
        "moved_count": len(payload.card_ids),
        "target_subject": target_sub
    }


# --- 8.5 МАССОВОЕ УДАЛЕНИЕ КАРТОЧЕК И ОЧИСТКА ПРЕДМЕТА ---
@router.post("/data/cards/delete")
async def bulk_delete_cards(
    payload: BulkCardDeleteIn, 
    current_user: str = Depends(get_current_user_id),
    db: AsyncSession = Depends(get_db)
):
    await check_experiment_lock(current_user, db)
    if not payload.card_ids:
        raise HTTPException(status_code=400, detail="Список идентификаторов пуст")
    
    await db.execute(delete(ReviewLog).where(ReviewLog.card_id.in_(payload.card_ids)))
    await db.execute(delete(Card).where(Card.id.in_(payload.card_ids), Card.user_id == current_user))
    await db.commit()
    return {"status": "success", "deleted_count": len(payload.card_ids)}


# --- 8.1 УПРАВЛЕНИЕ ПРЕДМЕТАМИ (СПИСОК, ПЕРЕИМЕНОВАНИЕ, УДАЛЕНИЕ) ---
@router.get("/data/subjects/details")
async def get_subjects_details(
    current_user: str = Depends(get_current_user_id),
    db: AsyncSession = Depends(get_db)
):
    stmt = (
        select(Card.subject, func.count(Card.id))
        .filter(Card.user_id == current_user)
        .group_by(Card.subject)
    )
    res = await db.execute(stmt)
    rows = res.all()

    phrase_stmt = select(Phrase.subject).filter(Phrase.user_id == current_user).distinct()
    phrase_res = await db.execute(phrase_stmt)
    phrase_subs = [s[0] for s in phrase_res.all() if s[0]]

    subjects_map: dict[str, int] = {}
    for sub, count in rows:
        if sub:
            subjects_map[sub] = count

    for ps in phrase_subs:
        if ps and ps not in subjects_map:
            subjects_map[ps] = 0

    subjects_list = [
        {"slug": sub, "name": sub.upper(), "cards_count": subjects_map[sub]}
        for sub in sorted(subjects_map.keys())
    ]
    return {"status": "success", "subjects": subjects_list}


@router.post("/data/subjects/rename")
async def rename_subject(
    payload: SubjectRenameIn,
    current_user: str = Depends(get_current_user_id),
    db: AsyncSession = Depends(get_db)
):
    await check_experiment_lock(current_user, db)
    old_sub = payload.old_subject.strip().lower()
    new_sub = payload.new_subject.strip().lower()
    
    if not old_sub or not new_sub:
        raise HTTPException(status_code=400, detail="Название предмета не может быть пустым.")
    if old_sub == "all" or new_sub == "all":
        raise HTTPException(status_code=400, detail="Нельзя использовать зарезервированное имя 'all'.")
    target_subs = get_all_subject_aliases(old_sub)
    if old_sub not in target_subs:
        target_subs.append(old_sub)
    if new_sub not in target_subs:
        target_subs.append(new_sub)

    # 1. Обновляем карточки
    card_res = await db.execute(
        update(Card)
        .where(Card.subject.in_(target_subs), Card.user_id == current_user)
        .values(subject=new_sub)
    )
    cards_updated = card_res.rowcount

    # 2. Обновляем темы (Phrase): subject и text
    phrases_res = await db.execute(
        select(Phrase).where(Phrase.subject.in_(target_subs), Phrase.user_id == current_user)
    )
    phrases = phrases_res.scalars().all()
    for p in phrases:
        p.subject = new_sub
        p_text_lower = (p.text or "").strip().lower()
        if (
            p_text_lower in target_subs
            or p_text_lower in ("новый блок знаний", "пользовательские карточки", "[мигрировавшие карточки]")
            or old_sub == new_sub
        ):
            p.text = new_sub

    # 3. Обновляем категории (Category)
    cats_res = await db.execute(
        select(Category).where(Category.user_id == current_user)
    )
    for cat in cats_res.scalars().all():
        if cat.name.strip().lower() in target_subs:
            cat.name = new_sub

    # 4. Обновляем задачи генерации (GenerationJob)
    await db.execute(
        update(GenerationJob)
        .where(GenerationJob.subject.in_(target_subs), GenerationJob.user_id == current_user)
        .values(subject=new_sub)
    )

    # 4. Обновляем путь знаний (узлы и связи), практические задания и лог сессий
    for model in (KnowledgeNode, KnowledgeEdge):
        await db.execute(
            update(model)
            .where(model.subject.in_(target_subs), model.user_id == current_user)
            .values(subject=new_sub)
        )
    await db.execute(
        update(PracticeItem)
        .where(PracticeItem.subject.in_(target_subs), PracticeItem.user_id == current_user)
        .values(subject=new_sub)
    )
    await db.execute(
        update(PracticeSessionLog)
        .where(PracticeSessionLog.subject.in_(target_subs), PracticeSessionLog.user_id == current_user)
        .values(subject=new_sub)
    )

    # 5. Обновляем лимиты в UserSetting
    setting_res = await db.execute(select(UserSetting).filter(UserSetting.user_id == current_user))
    setting = setting_res.scalar_one_or_none()
    if setting and setting.subject_limits:
        limits = dict(setting.subject_limits)
        limits_changed = False
        for s in target_subs:
            if s in limits:
                limits[new_sub] = limits.pop(s)
                limits_changed = True
        if limits_changed:
            setting.subject_limits = limits

    await db.commit()
    return {
        "status": "success",
        "old_subject": old_sub,
        "new_subject": new_sub,
        "cards_updated": cards_updated
    }


@router.delete("/data/subjects/{subject_slug}")
async def delete_subject_all(
    subject_slug: str,
    current_user: str = Depends(get_current_user_id),
    db: AsyncSession = Depends(get_db)
):
    await check_experiment_lock(current_user, db)
    sub = subject_slug.strip().lower()
    if sub == "all":
        raise HTTPException(status_code=400, detail="Нельзя удалить служебный фильтр 'all'.")

    target_subs = get_all_subject_aliases(sub)
    if sub not in target_subs:
        target_subs.append(sub)

    # 1. Удаляем ReviewLog карточек предмета по всем алиасам (по subject и по phrase_id)
    phrase_ids_res = await db.execute(select(Phrase.id).where(Phrase.subject.in_(target_subs), Phrase.user_id == current_user))
    phrase_ids = phrase_ids_res.scalars().all()

    card_stmt = select(Card.id).where(Card.user_id == current_user)
    if phrase_ids:
        card_stmt = card_stmt.where((Card.subject.in_(target_subs)) | (Card.phrase_id.in_(phrase_ids)))
    else:
        card_stmt = card_stmt.where(Card.subject.in_(target_subs))

    card_ids_res = await db.execute(card_stmt)
    card_ids = card_ids_res.scalars().all()
    if card_ids:
        await db.execute(delete(ReviewLog).where(ReviewLog.card_id.in_(card_ids)))
        await db.execute(delete(Card).where(Card.id.in_(card_ids)))

    # 2. Удаляем Phrase и GenerationJob по всем алиасам
    await db.execute(delete(Phrase).where(Phrase.subject.in_(target_subs), Phrase.user_id == current_user))
    await db.execute(delete(GenerationJob).where(GenerationJob.subject.in_(target_subs), GenerationJob.user_id == current_user))

    # 3. Удаляем путь знаний (узлы, связи, прогресс), практические задания и лог сессий предмета
    for alias in target_subs:
        await wipe_subject(db, current_user, alias)
    await db.execute(delete(PracticeSessionLog).where(
        PracticeSessionLog.subject.in_(target_subs),
        PracticeSessionLog.user_id == current_user
    ))

    # 5. Очищаем лимиты из UserSetting по всем алиасам
    setting_res = await db.execute(select(UserSetting).filter(UserSetting.user_id == current_user))
    setting = setting_res.scalar_one_or_none()
    if setting and setting.subject_limits:
        limits = dict(setting.subject_limits)
        limits_changed = False
        for s in target_subs:
            if s in limits:
                del limits[s]
                limits_changed = True
        if limits_changed:
            setting.subject_limits = limits

    await db.commit()
    return {"status": "success", "deleted_subject": sub, "deleted_cards": len(card_ids)}
