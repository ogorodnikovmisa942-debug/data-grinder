"""Время пользователя: границы суток и «сегодня» считаются по его часовому поясу, а не по UTC.

В БД время хранится как наивный UTC. Пояс пользователя берётся из UserSetting.timezone
(клиент присылает IANA-имя из Intl), по умолчанию — settings.DEFAULT_TIMEZONE.
"""
from datetime import datetime, timedelta, timezone
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from sqlalchemy import select

from app.core.config import settings


def resolve_tz(name: str | None) -> ZoneInfo:
    for candidate in (name, settings.DEFAULT_TIMEZONE, "UTC"):
        if not candidate:
            continue
        try:
            return ZoneInfo(candidate)
        except (ZoneInfoNotFoundError, ValueError, OSError):
            continue
    return ZoneInfo("UTC")


def is_valid_timezone(name: str | None) -> bool:
    if not name or len(name) > 64:
        return False
    try:
        ZoneInfo(name)
        return True
    except (ZoneInfoNotFoundError, ValueError, OSError):
        return False


def _utc_now_aware() -> datetime:
    return datetime.now(timezone.utc)


def local_now(tz_name: str | None, now_utc: datetime | None = None) -> datetime:
    """Текущее локальное время пользователя (aware)."""
    base = now_utc.replace(tzinfo=timezone.utc) if now_utc is not None else _utc_now_aware()
    return base.astimezone(resolve_tz(tz_name))


def local_midnight_utc(tz_name: str | None, now_utc: datetime | None = None, days_back: int = 0) -> datetime:
    """Начало локальных суток пользователя, как наивный UTC (для сравнения с колонками БД)."""
    local = local_now(tz_name, now_utc)
    midnight = (local - timedelta(days=days_back)).replace(hour=0, minute=0, second=0, microsecond=0)
    return midnight.astimezone(timezone.utc).replace(tzinfo=None)


def to_local_date(dt_utc_naive: datetime, tz_name: str | None):
    return dt_utc_naive.replace(tzinfo=timezone.utc).astimezone(resolve_tz(tz_name)).date()


async def get_user_timezone(db, user_id: str) -> str:
    from app.database.models import UserSetting
    tz = (await db.execute(select(UserSetting.timezone).where(UserSetting.user_id == user_id))).scalar_one_or_none()
    return tz or settings.DEFAULT_TIMEZONE


async def user_day_start(db, user_id: str) -> datetime:
    """Начало сегодняшних суток пользователя (наивный UTC)."""
    return local_midnight_utc(await get_user_timezone(db, user_id))


STREAK_SKIP_EVERY = 7   # один пропущенный день в неделю серию не обрывает


def count_streak(dates: set, today) -> int:
    """Дней с занятиями в текущей серии. Сегодня ещё может быть пустым; одиночный пропуск прощается не чаще раза в неделю
    (сам пропущенный день в счёт не идёт)."""
    day = today if today in dates else today - timedelta(days=1)
    streak, skipped = 0, None
    while True:
        if day in dates:
            streak += 1
        elif day - timedelta(days=1) in dates and (skipped is None or (skipped - day).days >= STREAK_SKIP_EVERY):
            skipped = day
        else:
            return streak
        day -= timedelta(days=1)


async def streak_days(db, user_id: str) -> int:
    """Серия: дни с повторениями по часам пользователя (правила — count_streak)."""
    from app.database.models import ReviewLog
    tz_name = await get_user_timezone(db, user_id)
    times = (await db.execute(
        select(ReviewLog.review_time).where(ReviewLog.user_id == user_id,
                                            ReviewLog.review_time >= local_midnight_utc(tz_name, days_back=60))
    )).scalars().all()
    return count_streak({to_local_date(t, tz_name) for t in times if t}, local_now(tz_name).date())
