# app/services/notifications.py
"""
Напоминания в Telegram: не больше одного в день и только если сегодня человек ещё не занимался.

- Час: выбранный в «Настройках» или тот, в который человек обычно занимается.
- Режим: daily (по умолчанию), rare (раз в несколько дней), off.
- Чем дольше человек не заходит, тем реже пишем: с третьего дня — раз в три дня, через две недели молчим,
  пока он сам не вернётся.
- В тексте повод и посильный первый шаг, а не размер долга.
"""
import asyncio
import html
from datetime import datetime, timedelta
from sqlalchemy import select, func, or_, and_, distinct, extract
from app.database.session import AsyncSessionLocal
from app.database.models import UserSession, UserSetting, ReviewLog, Card, utc_now
from app.core.timeutil import local_now, streak_days, to_local_date
from app.core.config import settings
from app.services.duels import send_duel_notices
from app.services.exam_prep import exam_reminders, exam_reminder_text
from app.services.knowledge_path import RUN_REVIEW_BATCH
from aiogram import Bot
from aiogram.types import InlineKeyboardMarkup, InlineKeyboardButton, WebAppInfo
from aiogram.client.session.aiohttp import AiohttpSession

async def send_telegram_alert(chat_id: str, text: str, bot: Bot = None, settings_button: bool = False,
                              open_button: tuple[str, str] = ("[ОТКРЫТЬ КАРТОЧКИ]", "")):
    if not settings.TELEGRAM_BOT_TOKEN or settings.TELEGRAM_BOT_TOKEN == "placeholder_bot_token":
        print(f"[Notifier] Пропуск отправки (токен не настроен): {text}")
        return
    created_locally = False
    try:
        if bot is None:
            # Инициализируем сессию с коротким тайм-аутом 10 секунд
            session = AiohttpSession(timeout=10)
            bot = Bot(token=settings.TELEGRAM_BOT_TOKEN, session=session)
            created_locally = True
        
        # Создаем разметку с кнопкой запуска Mini App
        rows = [[InlineKeyboardButton(text=open_button[0], web_app=WebAppInfo(url=f"{settings.WEBAPP_URL}{open_button[1]}"))]]
        if settings_button:
            rows.append([InlineKeyboardButton(text="Реже или выключить", web_app=WebAppInfo(url=f"{settings.WEBAPP_URL}#notify"))])
        markup = InlineKeyboardMarkup(inline_keyboard=rows)
        
        await bot.send_message(
            chat_id=int(chat_id), 
            text=text, 
            parse_mode="HTML",
            reply_markup=markup
        )
    except Exception as e:
        print(f"[Notifier] Ошибка отправки уведомления в Телеграм: {e}")
    finally:
        if created_locally and bot and bot.session:
            await bot.session.close()

QUIET_START_HOUR = 22   # с 22:00 до 08:00 по местному времени пользователя не пишем
QUIET_END_HOUR = 8
NOTIFY_HOUR_MIN = QUIET_END_HOUR
NOTIFY_HOUR_MAX = QUIET_START_HOUR - 1
DEFAULT_HOUR = 18                 # привычного часа ещё нет
EXAM_DAY_HOUR = 9                 # в день экзамена вечером писать поздно
SEND_WINDOW_HOURS = 2             # сервер мог перезапускаться ровно в нужный час
STALE_LEARNING = timedelta(hours=12)      # шаг заучивания (5-30 мин) не повод для пуша, пока не «забыт» на полдня
RARE_GAP_DAYS = 3                 # режим «реже» и те, кто не заходит несколько дней
AWAY_DAYS = 3
SILENCE_DAYS = 14
HABIT_DAYS = 30
SECONDS_PER_CARD = 15


def is_quiet_hour(hour: int) -> bool:
    return hour >= QUIET_START_HOUR or hour < QUIET_END_HOUR


def reminder_gap_days(mode: str | None, away_days: int) -> int | None:
    """Через сколько дней после прошлого напоминания можно написать снова; None — не писать совсем."""
    if mode == "off" or away_days >= SILENCE_DAYS:
        return None
    return RARE_GAP_DAYS if mode == "rare" or away_days >= AWAY_DAYS else 1


def _plural(n: int, one: str, few: str, many: str) -> str:
    if n % 10 == 1 and n % 100 != 11:
        return one
    return few if 2 <= n % 10 <= 4 and not 12 <= n % 100 <= 14 else many


def reminder_text(due: int, streak: int, away_days: int, exam_lines: list[str]) -> str:
    """Экзамен → серия → посильный первый шаг. Весь долг числом не показываем: он только отпугивает."""
    lines = [html.escape(t) for t in exam_lines]
    if away_days >= AWAY_DAYS:
        lines.append("Давно не виделись. Наверстывать всё сразу не нужно.")
    elif streak >= 2:
        lines.append(f"Ваша серия: {streak} {_plural(streak, 'день', 'дня', 'дней')}. Сегодня ещё можно её продолжить.")
    if due > 0:
        n = min(due, RUN_REVIEW_BATCH)
        minutes = max(1, round(n * SECONDS_PER_CARD / 60))
        what = f"{n} {_plural(n, 'карточка', 'карточки', 'карточек')}, около {minutes} мин."
        lines.append(f"Короткий подход: {what}" if due > n else f"Сегодня к повторению {what}")
    return "\n".join(lines)


async def usual_hours(db, tz_by_user: dict[str, str | None], now_utc: datetime) -> dict[str, int]:
    """Час по местному времени, в который человек занимался в наибольшее число дней за последний месяц."""
    if not tz_by_user:
        return {}
    hour = extract("hour", ReviewLog.review_time)
    rows = (await db.execute(
        select(ReviewLog.user_id, hour, func.count(distinct(func.date(ReviewLog.review_time))))
        .where(ReviewLog.user_id.in_(list(tz_by_user)), ReviewLog.review_time >= now_utc - timedelta(days=HABIT_DAYS))
        .group_by(ReviewLog.user_id, hour)
    )).all()
    best: dict[str, tuple[int, int]] = {}
    for user_id, utc_hour, days in rows:
        local = local_now(tz_by_user[user_id], now_utc.replace(hour=int(utc_hour), minute=0)).hour
        best[user_id] = max(best.get(user_id, (0, 0)), (days, local))
    return {u: min(max(h, NOTIFY_HOUR_MIN), NOTIFY_HOUR_MAX) for u, (_, h) in best.items()}


async def check_and_send_alerts():
    now_utc = utc_now()

    bot = None
    session = None
    if settings.TELEGRAM_BOT_TOKEN and settings.TELEGRAM_BOT_TOKEN != "placeholder_bot_token":
        session = AiohttpSession(timeout=10)
        bot = Bot(token=settings.TELEGRAM_BOT_TOKEN, session=session)

    try:
        async with AsyncSessionLocal() as db:
            users = (await db.execute(select(UserSession))).scalars().all()
            if not users:
                return
            prefs = {u: (tz, mode, hour) for u, tz, mode, hour in (await db.execute(
                select(UserSetting.user_id, UserSetting.timezone, UserSetting.notify_mode, UserSetting.notify_hour))).all()}

            # 1. Кому сейчас вообще можно писать: не выключено, не ночь, сегодня ещё не писали
            awake = []
            for user in users:
                tz, mode, hour = prefs.get(user.telegram_id) or prefs.get(user.user_id) or (None, None, None)
                local = local_now(tz, now_utc)
                sent = to_local_date(user.last_due_notified_at, tz) if user.last_due_notified_at else None
                if mode != "off" and not is_quiet_hour(local.hour) and sent != local.date():
                    awake.append((user, tz, mode, hour, local, sent))
            if not awake:
                return
            ids = [a[0].telegram_id for a in awake]

            # 2. Поводы: карточки к сроку (короткие шаги обучения не считаем) и близкий экзамен
            due_map = {u: (n, newest) for u, n, newest in (await db.execute(
                select(Card.user_id, func.count(Card.id), func.max(Card.next_review)).filter(
                    or_(
                        and_(Card.state == 2, Card.next_review <= now_utc),
                        and_(Card.state.in_([1, 3]), Card.next_review <= now_utc - STALE_LEARNING),
                    )
                ).group_by(Card.user_id))).all()}
            last_review_map = dict((await db.execute(
                select(ReviewLog.user_id, func.max(ReviewLog.review_time)).group_by(ReviewLog.user_id)
            )).all())
            exams = await exam_reminders(db, ids)

            ready = []
            for user, tz, mode, hour, local, sent in awake:
                uid, today = user.telegram_id, local.date()
                due, newest_due = due_map.get(uid, (0, None))
                plans = [(i, t) for i in exams.get(uid, []) if (t := exam_reminder_text(i, today))]
                if not due and not plans:
                    continue
                last_review = last_review_map.get(uid)
                if last_review and to_local_date(last_review, tz) == today:
                    continue                                   # сегодня уже занимался
                # Последний признак жизни: занятие или новый план; у загруженных карточек без занятий — когда подошёл срок
                signs = [t for t in (last_review, *(i["created_at"] for i, _ in plans)) if t] or [newest_due or now_utc]
                away = max(0, (today - to_local_date(max(signs), tz)).days)
                gap = reminder_gap_days(mode, away)
                if gap is None or (sent and (today - sent).days < gap):
                    continue
                exam_today = any(i["exam_date"] == today for i, _ in plans)
                ready.append((user, tz, hour, local, due, away, [t for _, t in plans], exam_today))

            # 3. Час: выбранный или привычный
            habits = await usual_hours(db, {r[0].telegram_id: r[1] for r in ready if r[2] is None}, now_utc)
            for user, tz, hour, local, due, away, exam_lines, exam_today in ready:
                target = hour if hour is not None else habits.get(user.telegram_id, DEFAULT_HOUR)
                if exam_today:
                    target = min(target, EXAM_DAY_HOUR)
                if not target <= local.hour < target + SEND_WINDOW_HOURS:
                    continue
                text = reminder_text(due, await streak_days(db, user.telegram_id), away, exam_lines)
                user.last_due_count = due
                user.last_due_notified_at = now_utc
                await db.commit()          # отметка до отправки: сбой Telegram не превращается в повторы каждую минуту
                await send_telegram_alert(user.telegram_id, text, bot=bot, settings_button=True)
    except Exception as e:
        print(f"[Notifier] Ошибка при проверке/отправке уведомлений: {e}")
    finally:
        if session:
            await session.close()


async def notification_scheduler_loop():
    print("[Notifier] Фоновый планировщик уведомлений успешно запущен.")
    while True:
        await check_and_send_alerts()
        try:
            await send_duel_notices()
        except Exception as e:
            print(f"[Notifier] Ошибка сообщений о дуэлях: {e}")
        await asyncio.sleep(60)  # Проверяем раз в минуту
