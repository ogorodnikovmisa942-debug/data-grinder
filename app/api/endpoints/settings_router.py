# app/api/endpoints/settings_router.py
from typing import Literal, Optional
from fastapi import APIRouter, Depends, HTTPException, Query, Request
from pydantic import BaseModel, Field
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy import select

from app.database.session import get_db
from app.database.models import UserSetting
from app.services.generation_worker import is_deepseek_offpeak
from app.services.notifications import NOTIFY_HOUR_MAX, NOTIFY_HOUR_MIN
from app.services.card_db_sync import check_experiment_lock, get_user_experiment_status
from app.core.auth import get_current_user_id
from app.core.config import settings
from app.core.limiter import limiter

router = APIRouter()


class ConfigUpdate(BaseModel):
    daily_limit: int
    focus_mode_default: bool = False
    target_retention: float | None = 0.9
    assoc_preference: str | None = "acoustic"


class NotifyIn(BaseModel):
    mode: Literal["daily", "rare", "off"]
    hour: Optional[int] = Field(None, ge=NOTIFY_HOUR_MIN, le=NOTIFY_HOUR_MAX)   # пусто — когда человек обычно занимается


class TimezoneIn(BaseModel):
    timezone: str


@router.post("/config/timezone")
async def set_timezone(
    payload: TimezoneIn,
    current_user: str = Depends(get_current_user_id),
    db: AsyncSession = Depends(get_db)
):
    """Клиент сообщает IANA-пояс (Intl): по нему считаются границы суток, лимит новых и уведомления."""
    from app.core.timeutil import is_valid_timezone
    tz = payload.timezone.strip()
    if not is_valid_timezone(tz):
        raise HTTPException(status_code=422, detail="Неизвестный часовой пояс")
    setting = (await db.execute(select(UserSetting).filter(UserSetting.user_id == current_user))).scalar_one_or_none()
    if not setting:
        setting = UserSetting(user_id=current_user, daily_limit=10, subject_limits={"all": 10})
        db.add(setting)
    setting.timezone = tz
    await db.commit()
    return {"status": "success", "timezone": tz}


@router.post("/config/notify")
async def set_notify(
    payload: NotifyIn,
    current_user: str = Depends(get_current_user_id),
    db: AsyncSession = Depends(get_db)
):
    """Напоминания в Telegram: раз в день, реже или никогда, и в какой час."""
    setting = (await db.execute(select(UserSetting).filter(UserSetting.user_id == current_user))).scalar_one_or_none()
    if not setting:
        setting = UserSetting(user_id=current_user, daily_limit=10, subject_limits={"all": 10})
        db.add(setting)
    setting.notify_mode, setting.notify_hour = payload.mode, payload.hour
    await db.commit()
    return {"notify_mode": payload.mode, "notify_hour": payload.hour}


# --- 3. НАСТРОЙКИ ПОЛЬЗОВАТЕЛЯ ИЗ ТАБЛИЦЫ БД ---
@router.get("/config")
async def get_config(
    subject: str = Query("all"),
    current_user: str = Depends(get_current_user_id),
    db: AsyncSession = Depends(get_db)
):
    setting_res = await db.execute(select(UserSetting).filter(UserSetting.user_id == current_user))
    setting = setting_res.scalar_one_or_none()
    
    daily_limit = 10
    subject_limits = {}
    assoc_pref = "acoustic"
    target_retention = 0.9
    
    if setting:
        daily_limit = setting.daily_limit
        subject_limits = setting.subject_limits or {}
        assoc_pref = setting.assoc_preference or "acoustic"
        target_retention = setting.target_retention or 0.9
        
    current_subject_limit = subject_limits.get(subject, daily_limit)

    is_part, phase = await get_user_experiment_status(current_user, db)
    if is_part and phase == 1:
        current_subject_limit = settings.EXPERIMENT_DAILY_LIMIT
        daily_limit = settings.EXPERIMENT_DAILY_LIMIT

    from app.services.user_ai_key import has_user_key
    own_key = await has_user_key(db, current_user)
    return {
        "daily_limit": current_subject_limit, 
        "focus_mode_default": False,
        "assoc_preference": assoc_pref,
        "target_retention": target_retention,
        "is_experiment_participant": is_part,
        "experiment_phase": phase,
        "is_experiment_locked": bool(is_part and phase == 1),
        "has_ai_key": own_key,
        "notify_mode": (setting.notify_mode if setting else None) or "daily",
        "notify_hour": setting.notify_hour if setting else None,
        **_import_schedule(current_user, own_key),
    }


def _import_schedule(user_id: str, own_key: bool = False) -> dict:
    """Когда загруженный материал пойдёт в работу: форма загрузки пишет это одной строкой вместо выбора «сейчас / ночью».
    Со своим ключом ИИ материал не ждёт часов скидки."""
    from app.services.card_db_sync import is_admin_or_dev
    from app.services.generation_worker import is_deepseek_offpeak
    from app.services.ai_gateway.client import format_offpeak_start_msk
    return {
        "offpeak_only": bool(settings.OFFPEAK_ONLY and not is_admin_or_dev(user_id) and not own_key),
        "offpeak_now": is_deepseek_offpeak(),
        "offpeak_start": format_offpeak_start_msk(),
    }


@router.post("/config")
async def update_config(
    payload: ConfigUpdate, 
    subject: str = Query("all"),
    current_user: str = Depends(get_current_user_id),
    db: AsyncSession = Depends(get_db)
):
    await check_experiment_lock(current_user, db)
    setting_res = await db.execute(select(UserSetting).filter(UserSetting.user_id == current_user))
    setting = setting_res.scalar_one_or_none()
    
    if not setting:
        setting = UserSetting(
            user_id=current_user,
            daily_limit=payload.daily_limit,
            subject_limits={subject: payload.daily_limit}
        )
        db.add(setting)
    else:
        subject_limits = dict(setting.subject_limits or {})
        subject_limits[subject] = payload.daily_limit
        setting.subject_limits = subject_limits
        if subject == "all":
            setting.daily_limit = payload.daily_limit
        if payload.target_retention is not None:
            setting.target_retention = payload.target_retention
        if payload.assoc_preference is not None:
            setting.assoc_preference = payload.assoc_preference

    await db.commit()
    return {"status": "updated", "config": {"daily_limit": payload.daily_limit}}


@router.get("/usage")
async def get_usage(current_user: str = Depends(get_current_user_id), db: AsyncSession = Depends(get_db)):
    """Тариф, лимиты и расход ИИ за текущий месяц (для экрана «Тариф»)."""
    from app.services.quota import overview
    return await overview(db, current_user)


class AiKeyIn(BaseModel):
    api_key: str
    base_url: str = ""          # пусто — DeepSeek
    model: str = ""             # пусто — deepseek-flash


@router.get("/config/ai-key")
async def get_ai_key(current_user: str = Depends(get_current_user_id), db: AsyncSession = Depends(get_db)):
    """Свой ключ ИИ: есть ли он (только маска), адрес и модель. Сам ключ не отдаётся никогда."""
    from app.services.user_ai_key import key_status
    return {"status": "success", **(await key_status(db, current_user))}


@router.post("/config/ai-key")
@limiter.limit("20/hour")
async def set_ai_key(request: Request, payload: AiKeyIn, current_user: str = Depends(get_current_user_id), db: AsyncSession = Depends(get_db)):
    """Сохраняет свой ключ ИИ после пробного вызова в несколько токенов (за счёт пользователя, доли цента)."""
    from app.services.user_ai_key import UserKeyError, save_user_key
    try:
        status = await save_user_key(db, current_user, payload.api_key, payload.base_url, payload.model)
    except UserKeyError as e:
        raise HTTPException(status_code=400, detail=str(e))
    return {"status": "success", **status}


@router.delete("/config/ai-key")
async def delete_ai_key(current_user: str = Depends(get_current_user_id), db: AsyncSession = Depends(get_db)):
    from app.services.user_ai_key import delete_user_key
    return {"status": "success", **(await delete_user_key(db, current_user))}


@router.get("/config/ai-provider")
async def get_public_ai_provider():
    """Публичный статус активного ИИ-провайдера и модели для отображения в MiniApp."""
    return {
        "status": "success",
        "provider": "deepseek",
        "model": settings.DEEPSEEK_MODEL,
        "is_offpeak": is_deepseek_offpeak()
    }
