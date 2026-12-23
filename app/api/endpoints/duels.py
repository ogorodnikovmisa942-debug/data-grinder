# app/api/endpoints/duels.py
"""Дуэли: вызвать, принять по ссылке, сыграть, подразнить (логика — app/services/duels.py)."""
from typing import Optional

from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import BaseModel, Field
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.endpoints.groups import _first_name
from app.core.auth import get_current_user_id
from app.core.limiter import limiter
from app.database.session import get_db
from app.services import duels
from app.services.card_db_sync import check_experiment_lock

router = APIRouter()


class CreateIn(BaseModel):
    deck_id: Optional[str] = Field(None, max_length=64)
    rematch_of: Optional[int] = None


class JoinIn(BaseModel):
    code: str = Field(..., min_length=1, max_length=32)


class AnswerIn(BaseModel):
    index: int = Field(..., ge=0, lt=duels.QUESTIONS)
    choice: Optional[int] = Field(None, ge=0, le=3)     # пусто — время вышло


class TauntIn(BaseModel):
    slot: str = Field(..., pattern=r"^([0-9]|final)$")
    moment: str = Field(..., max_length=16)
    number: int = Field(..., ge=0)


class TauntsOffIn(BaseModel):
    off: bool


async def _call(coro):
    try:
        return await coro
    except LookupError as e:
        raise HTTPException(status_code=404, detail=str(e))
    except duels.DuelError as e:
        raise HTTPException(status_code=409, detail=str(e))


@router.get("/duels")
async def list_duels(current_user: str = Depends(get_current_user_id), db: AsyncSession = Depends(get_db)):
    return await duels.duel_list(db, current_user)


@router.post("/duels")
@limiter.limit("60/hour")
async def create(request: Request, payload: CreateIn, current_user: str = Depends(get_current_user_id), db: AsyncSession = Depends(get_db)):
    await check_experiment_lock(current_user, db)       # лишние встречи с вопросами колоды исказили бы данные эксперимента
    duel = await _call(duels.create_duel(db, current_user, payload.deck_id, payload.rematch_of, _first_name(request)))
    return await duels.duel_state(db, current_user, duel)


@router.post("/duels/join")
@limiter.limit("60/hour")
async def join(request: Request, payload: JoinIn, current_user: str = Depends(get_current_user_id), db: AsyncSession = Depends(get_db)):
    await check_experiment_lock(current_user, db)
    duel = await _call(duels.join_duel(db, current_user, payload.code, _first_name(request)))
    return await duels.duel_state(db, current_user, duel)


@router.post("/duels/taunts")
async def taunts(payload: TauntsOffIn, current_user: str = Depends(get_current_user_id), db: AsyncSession = Depends(get_db)):
    await duels.set_taunts_off(db, current_user, payload.off)
    return {"taunts_off": payload.off}


@router.get("/duels/{duel_id}")
async def state(duel_id: int, current_user: str = Depends(get_current_user_id), db: AsyncSession = Depends(get_db)):
    return await duels.duel_state(db, current_user, await _call(duels.get_duel(db, current_user, duel_id)))


@router.post("/duels/{duel_id}/question")
async def question(request: Request, duel_id: int, current_user: str = Depends(get_current_user_id), db: AsyncSession = Depends(get_db)):
    return await _call(duels.start_question(db, current_user, duel_id, _first_name(request)))


@router.post("/duels/{duel_id}/answer")
async def answer(duel_id: int, payload: AnswerIn, current_user: str = Depends(get_current_user_id), db: AsyncSession = Depends(get_db)):
    return await _call(duels.answer_question(db, current_user, duel_id, payload.index, payload.choice))


@router.post("/duels/{duel_id}/taunt")
async def taunt(duel_id: int, payload: TauntIn, current_user: str = Depends(get_current_user_id), db: AsyncSession = Depends(get_db)):
    return await _call(duels.send_taunt(db, current_user, duel_id, payload.slot, payload.moment, payload.number))
