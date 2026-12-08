# app/api/endpoints/groups.py
"""Учебные группы: создать, вступить по коду, рейтинг, выйти (логика и очки — app/services/study_groups.py)."""
from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import BaseModel, Field
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.auth import get_current_user_id, parse_and_verify_telegram_init_data
from app.core.config import settings
from app.core.limiter import limiter
from app.database.session import get_db
from app.services.graph_service import resolve_subject_alias
from app.services.study_groups import GroupError, create_group, group_brief, join_group, leave_group, standings

router = APIRouter()


class JoinIn(BaseModel):
    code: str = Field(..., min_length=1, max_length=32)


def _first_name(request: Request) -> str | None:
    """Имя из подписанных данных Telegram (имени из тела запроса не верим)."""
    header = request.headers.get("authorization") or ""
    raw = header[4:].strip() if header.lower().startswith("tma ") else (request.headers.get("x-telegram-init-data") or "").strip()
    user = parse_and_verify_telegram_init_data(raw, settings.TELEGRAM_BOT_TOKEN) if raw else None
    return (user or {}).get("first_name")


@router.post("/groups/join")
@limiter.limit("20/hour")
async def join(request: Request, payload: JoinIn, current_user: str = Depends(get_current_user_id),
               db: AsyncSession = Depends(get_db)):
    try:
        res = await join_group(db, current_user, payload.code.strip(), _first_name(request))
    except LookupError as e:
        raise HTTPException(status_code=404, detail=str(e))
    except GroupError as e:
        raise HTTPException(status_code=409, detail=str(e))
    return {**group_brief(res["group"]), "note": res["note"], "imported": res["imported"]}


@router.post("/groups/{subject}")
@limiter.limit("20/hour")
async def create(request: Request, subject: str, current_user: str = Depends(get_current_user_id),
                 db: AsyncSession = Depends(get_db)):
    try:
        group, created = await create_group(db, current_user, resolve_subject_alias(subject), _first_name(request))
    except GroupError as e:
        raise HTTPException(status_code=409, detail=str(e))
    return {**group_brief(group), "created": created}


@router.get("/groups/{subject}")
async def get_group(subject: str, current_user: str = Depends(get_current_user_id), db: AsyncSession = Depends(get_db)):
    data = await standings(db, current_user, resolve_subject_alias(subject))
    if data is None:
        raise HTTPException(status_code=404, detail="Вы не состоите в группе по этому предмету.")
    return data


@router.post("/groups/{subject}/leave")
async def leave(subject: str, current_user: str = Depends(get_current_user_id), db: AsyncSession = Depends(get_db)):
    return {"left": await leave_group(db, current_user, resolve_subject_alias(subject))}
