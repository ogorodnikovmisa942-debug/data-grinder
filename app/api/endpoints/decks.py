# app/api/endpoints/decks.py
"""Готовые колоды (data/decks/): список и загрузка себе в курс — без ИИ и без затрат."""
from datetime import date
from typing import Optional

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.auth import get_current_user_id
from app.database.session import get_db
from app.services.card_db_sync import check_experiment_lock
from app.services.deck_import import DeckAlreadyImported, DeckError, import_deck, list_decks, load_deck

router = APIRouter()


class DeckImportIn(BaseModel):
    exam_date: Optional[date] = None   # пусто — сегодня + срок из колоды
    replace: bool = False              # колода уже загружена: заменить (прогресс по ней обнулится)
    with_exam: bool = True


@router.get("/decks")
async def get_decks(current_user: str = Depends(get_current_user_id)):
    return {"decks": list_decks()}


@router.post("/decks/{deck_id}/import")
async def import_ready_deck(
    deck_id: str,
    payload: DeckImportIn,
    current_user: str = Depends(get_current_user_id),
    db: AsyncSession = Depends(get_db),
):
    await check_experiment_lock(current_user, db)
    try:
        deck = load_deck(deck_id)
    except DeckError as e:
        raise HTTPException(status_code=404, detail=str(e))
    if payload.exam_date and payload.exam_date < date.today():
        raise HTTPException(status_code=422, detail="Дата экзамена уже прошла.")
    try:
        return await import_deck(db, current_user, deck, exam_date=payload.exam_date, replace=payload.replace,
                                 with_exam=payload.with_exam)
    except DeckAlreadyImported as e:
        raise HTTPException(status_code=409, detail=str(e))
