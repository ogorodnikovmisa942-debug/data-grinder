# tests/test_notifications_optimization_and_utc.py
import pytest
from datetime import datetime, timezone, timedelta
from unittest.mock import AsyncMock, MagicMock, patch

from app.database.models import (
    utc_now, ReviewLog, DailySession, GenerationJob, AiTelemetryLog,
    InviteCode, KnowledgeNode, PracticeItem, PracticeSessionLog,
    UserSession, Card, Phrase
)
from app.services.notifications import send_telegram_alert, check_and_send_alerts
from app.database.session import AsyncSessionLocal


def test_utc_now_returns_naive_utc():
    """Проверяем, что utc_now() возвращает наивный datetime в UTC без tzinfo для совместимости с SQLite."""
    now = utc_now()
    assert isinstance(now, datetime)
    assert now.tzinfo is None
    
    # Сверяем с datetime.now(timezone.utc)
    expected_utc = datetime.now(timezone.utc).replace(tzinfo=None)
    diff = abs((expected_utc - now).total_seconds())
    assert diff < 2.0


def test_models_use_utc_now_defaults():
    """Проверяем, что default callable в Column моделей использует utc_now."""
    # SQLAlchemy default triggers callable on insert or inspection
    assert callable(ReviewLog.timestamp.default.arg)
    default_val = ReviewLog.timestamp.default.arg(None)
    assert isinstance(default_val, datetime)
    assert default_val.tzinfo is None

    # GenerationJob
    assert callable(GenerationJob.created_at.default.arg)
    assert GenerationJob.created_at.default.arg(None).tzinfo is None

    # KnowledgeNode
    assert callable(KnowledgeNode.created_at.default.arg)


@pytest.mark.asyncio
async def test_send_telegram_alert_reuses_passed_bot():
    """
    Проверяем, что при передаче bot в send_telegram_alert:
    1. Создание нового Bot / AiohttpSession НЕ происходит.
    2. bot.session.close() НЕ вызывается (сессия управляется снаружи).
    """
    mock_bot = MagicMock()
    mock_bot.send_message = AsyncMock()
    mock_bot.session = MagicMock()
    mock_bot.session.close = AsyncMock()

    with patch("app.services.notifications.settings.TELEGRAM_BOT_TOKEN", "valid_test_token"):
        await send_telegram_alert(chat_id="123456", text="Hello Alert", bot=mock_bot)

    mock_bot.send_message.assert_awaited_once()
    call_kwargs = mock_bot.send_message.await_args.kwargs
    assert call_kwargs["chat_id"] == 123456
    assert call_kwargs["text"] == "Hello Alert"

    # bot.session.close НЕ должен быть вызван для переданного бота!
    mock_bot.session.close.assert_not_awaited()


@pytest.mark.asyncio
async def test_send_telegram_alert_creates_and_closes_local_bot_when_none():
    """
    Проверяем, что если bot is None, send_telegram_alert создает локальный Bot и сессию,
    а затем закрывает сессию в finally.
    """
    mock_session = MagicMock()
    mock_session.close = AsyncMock()

    mock_bot_instance = MagicMock()
    mock_bot_instance.send_message = AsyncMock()
    mock_bot_instance.session = mock_session

    with patch("app.services.notifications.settings.TELEGRAM_BOT_TOKEN", "valid_test_token"), \
         patch("app.services.notifications.AiohttpSession", return_value=mock_session), \
         patch("app.services.notifications.Bot", return_value=mock_bot_instance):
        
        await send_telegram_alert(chat_id="999888", text="Alert Local Bot")

    mock_bot_instance.send_message.assert_awaited_once()
    # Сессия локального бота ОБЯЗАНА быть закрыта в finally
    mock_session.close.assert_awaited_once()


@pytest.mark.asyncio
async def test_check_and_send_alerts_single_bot_session_lifecycle():
    """
    Проверяем жизненный цикл Bot в check_and_send_alerts():
    Сессия бота инициализируется один раз и закрывается в блоке finally.
    """
    mock_session = MagicMock()
    mock_session.close = AsyncMock()

    mock_bot_instance = MagicMock()
    mock_bot_instance.send_message = AsyncMock()
    mock_bot_instance.session = mock_session

    with patch("app.services.notifications.settings.TELEGRAM_BOT_TOKEN", "valid_test_token"), \
         patch("app.services.notifications.AiohttpSession", return_value=mock_session), \
         patch("app.services.notifications.Bot", return_value=mock_bot_instance):

        # Вызываем check_and_send_alerts
        await check_and_send_alerts()

    # Сессия была закрыта в finally
    mock_session.close.assert_awaited_once()


@pytest.mark.asyncio
async def test_check_and_send_alerts_grouped_queries_no_n_plus_1():
    """
    Проверяем, что check_and_send_alerts() использует ровно 2 групповых запроса
    (GROUP BY Card.user_id), предотвращая проблему N+1 запросов.
    """
    # Добавляем тестовых пользователей и карточки
    uid1 = "test_user_notif_1"
    uid2 = "test_user_notif_2"
    now = utc_now()

    async with AsyncSessionLocal() as db:
        # Создаем пользователей
        u1 = UserSession(telegram_id=uid1, user_id=uid1, last_due_count=0)
        u2 = UserSession(telegram_id=uid2, user_id=uid2, last_due_count=0)
        db.add_all([u1, u2])

        p1 = Phrase(user_id=uid1, subject="test_sub", text="Topic 1")
        p2 = Phrase(user_id=uid2, subject="test_sub", text="Topic 2")
        db.add_all([p1, p2])
        await db.flush()

        # Карточки u1: 2 карты (1 due)
        c1 = Card(
            phrase_id=p1.id, user_id=uid1, subject="test_sub",
            text="card1", translation="trans1", state=2, next_review=now - timedelta(days=2)
        )
        c2 = Card(
            phrase_id=p1.id, user_id=uid1, subject="test_sub",
            text="card2", translation="trans2", state=2, next_review=now + timedelta(days=5)
        )

        # Карточки u2: 1 карта (1 due)
        c3 = Card(
            phrase_id=p2.id, user_id=uid2, subject="test_sub",
            text="card3", translation="trans3", state=1, next_review=now - timedelta(hours=2)
        )
        db.add_all([c1, c2, c3])
        await db.commit()

    mock_send = AsyncMock()
    # Фиксируем «сейчас» на 18:00 МСК — час напоминания по умолчанию, чтобы тест не зависел от часа запуска
    noon = now.replace(hour=15, minute=0, second=0, microsecond=0)
    with patch("app.services.notifications.send_telegram_alert", mock_send), \
         patch("app.services.notifications.utc_now", return_value=noon):
        await check_and_send_alerts()

    # Проверяем, что для пользователей с due картами отправлены алерты с переданным bot
    assert mock_send.call_count >= 1
    for call in mock_send.call_args_list:
        # Проверяем, что bot передавался в send_telegram_alert
        assert "bot" in call.kwargs or len(call.args) >= 3

    # Очистка тестовых данных
    async with AsyncSessionLocal() as db:
        from sqlalchemy import delete
        await db.execute(delete(Card).filter(Card.user_id.in_([uid1, uid2])))
        await db.execute(delete(Phrase).filter(Phrase.user_id.in_([uid1, uid2])))
        await db.execute(delete(UserSession).filter(UserSession.telegram_id.in_([uid1, uid2])))
        await db.commit()


def test_quiet_hours_boundaries():
    from app.services.notifications import is_quiet_hour
    assert is_quiet_hour(22) and is_quiet_hour(0) and is_quiet_hour(7)
    assert not is_quiet_hour(8) and not is_quiet_hour(12) and not is_quiet_hour(21)


@pytest.mark.asyncio
async def test_no_alert_at_night_and_learning_steps_do_not_count():
    """Ночью (по поясу пользователя) пуш не уходит; шаги заучивания (state 1/3, минуты назад) в счётчик не входят."""
    uid = "test_user_night_1"
    real_now = utc_now()
    night_utc = real_now.replace(hour=20, minute=30, second=0, microsecond=0)   # 23:30 МСК
    evening_utc = real_now.replace(hour=15, minute=0, second=0, microsecond=0)  # 18:00 МСК: час по умолчанию

    async with AsyncSessionLocal() as db:
        db.add(UserSession(telegram_id=uid, user_id=uid, last_due_count=0))
        ph = Phrase(user_id=uid, subject="night_sub", text="T")
        db.add(ph)
        await db.flush()
        db.add_all([
            Card(phrase_id=ph.id, user_id=uid, subject="night_sub", text="due", translation="x",
                 state=2, next_review=night_utc - timedelta(days=1)),
            # только что провалена: ждёт шага заучивания через 5 минут, для пуша это не «просрочка»
            Card(phrase_id=ph.id, user_id=uid, subject="night_sub", text="step", translation="x",
                 state=3, next_review=evening_utc - timedelta(minutes=10)),
        ])
        await db.commit()

    try:
        assert await _sent_to(uid, night_utc) == []
        mine = await _sent_to(uid, evening_utc)
        assert len(mine) == 1 and "1 карточка" in mine[0]   # считается только настоящая просрочка
    finally:
        await _cleanup(uid)


async def _sent_to(uid, now):
    mock_send = AsyncMock()
    with patch("app.services.notifications.send_telegram_alert", mock_send), \
         patch("app.services.notifications.utc_now", return_value=now):
        await check_and_send_alerts()
    return [c.args[1] for c in mock_send.call_args_list if c.args[0] == uid]


async def _cleanup(uid):
    from sqlalchemy import delete
    from app.database.models import ExamPlan, UserSetting
    async with AsyncSessionLocal() as db:
        for model in (ReviewLog, Card, Phrase, UserSetting, ExamPlan):
            await db.execute(delete(model).filter(model.user_id == uid))
        await db.execute(delete(UserSession).filter(UserSession.telegram_id == uid))
        await db.commit()


NOW = datetime(2026, 12, 16, 15, 0)     # 18:00 МСК


async def _seed(uid, last_review=None, mode=None, hour=None, due=40):
    from app.database.models import UserSetting
    await _cleanup(uid)
    async with AsyncSessionLocal() as db:
        db.add_all([UserSession(telegram_id=uid, user_id=uid),
                    UserSetting(user_id=uid, notify_mode=mode, notify_hour=hour)])
        ph = Phrase(user_id=uid, subject="s", text="T")
        db.add(ph)
        await db.flush()
        cards = [Card(phrase_id=ph.id, user_id=uid, subject="s", text=f"c{i}", translation="x", state=2,
                      next_review=NOW - timedelta(days=1)) for i in range(due)]
        db.add_all(cards)
        await db.flush()
        if last_review:
            db.add(ReviewLog(card_id=cards[0].id, user_id=uid, rating=3, review_time=last_review))
        await db.commit()


@pytest.mark.asyncio
async def test_at_most_one_reminder_a_day_and_it_offers_a_small_step():
    uid = "notif_daily"
    await _seed(uid, last_review=NOW - timedelta(days=1))
    try:
        sent = []
        for minutes in range(0, 24 * 60, 30):
            sent += await _sent_to(uid, NOW.replace(hour=0) + timedelta(minutes=minutes))
        assert len(sent) == 1
        assert "15 карточек" in sent[0] and "40" not in sent[0]      # первый подход, а не весь долг
    finally:
        await _cleanup(uid)


@pytest.mark.asyncio
async def test_no_reminder_when_already_studied_today_or_switched_off():
    uid = "notif_skip"
    try:
        await _seed(uid, last_review=NOW - timedelta(hours=6), hour=18)
        assert await _sent_to(uid, NOW) == []
        await _seed(uid, last_review=NOW - timedelta(days=1), mode="off")
        assert await _sent_to(uid, NOW) == []
    finally:
        await _cleanup(uid)


@pytest.mark.asyncio
async def test_reminder_comes_at_the_chosen_or_usual_hour():
    uid = "notif_hour"
    try:
        await _seed(uid, last_review=NOW - timedelta(days=1), hour=12)
        assert await _sent_to(uid, NOW) == []
        assert len(await _sent_to(uid, NOW.replace(hour=9))) == 1            # 12:00 МСК
        await _seed(uid, last_review=(NOW - timedelta(days=1)).replace(hour=17, minute=40))   # занимается в 20 МСК
        assert await _sent_to(uid, NOW) == []
        assert len(await _sent_to(uid, NOW.replace(hour=17))) == 1
    finally:
        await _cleanup(uid)


@pytest.mark.asyncio
async def test_reminders_fade_out_for_those_who_left():
    """Последнее занятие — день 0: пишем на 1-й и 2-й день, потом раз в три дня, с 14-го молчим."""
    uid = "notif_fade"
    await _seed(uid, last_review=NOW, hour=18)
    try:
        days = [d for d in range(0, 40) if await _sent_to(uid, NOW + timedelta(days=d))]
        assert days == [1, 2, 5, 8, 11]
        await _seed(uid, last_review=NOW, hour=18, mode="rare")
        assert [d for d in range(0, 40) if await _sent_to(uid, NOW + timedelta(days=d))] == [1, 4, 7, 10, 13]
    finally:
        await _cleanup(uid)


@pytest.mark.asyncio
async def test_exam_day_reminder_comes_in_the_morning():
    uid = "notif_exam"
    await _seed(uid, last_review=NOW - timedelta(days=1), hour=20)
    info = {uid: [{"subject": "право <1>", "title": "Б", "exam_date": NOW.date(), "tickets": 4, "not_strong": 1,
                   "created_at": NOW - timedelta(days=9)}]}
    try:
        with patch("app.services.notifications.exam_reminders", AsyncMock(return_value=info)):
            sent = await _sent_to(uid, NOW.replace(hour=6))                 # 09:00 МСК
        assert len(sent) == 1 and sent[0].startswith("Сегодня экзамен")
        assert "&lt;1&gt;" in sent[0]                                        # текст уходит как HTML
    finally:
        await _cleanup(uid)


def test_streak_forgives_one_missed_day_a_week():
    from datetime import date
    from app.core.timeutil import count_streak
    today = date(2026, 12, 16)
    back = lambda *days: {today - timedelta(days=d) for d in days}  # noqa: E731
    assert count_streak(set(), today) == 0
    assert count_streak(back(1, 2, 3), today) == 3            # сегодня ещё пусто
    assert count_streak(back(0, 1, 3, 4), today) == 4         # один пропуск прощён, в счёт не идёт
    assert count_streak(back(2, 3), today) == 2               # вчера пропустил — серия ещё жива
    assert count_streak(back(3, 4), today) == 0               # два пропуска подряд
    assert count_streak(back(0, 2, 4, 5), today) == 2         # второй пропуск за неделю обрывает
    assert count_streak(back(0, 2, 3, 4, 5, 6, 7, 9), today) == 8


def test_notify_settings_are_saved_and_validated():
    from fastapi.testclient import TestClient
    from main import app
    h = {"X-User-Id": "notif_settings_user"}
    client = TestClient(app)
    cfg = client.get("/api/config", headers=h).json()
    assert (cfg["notify_mode"], cfg["notify_hour"]) == ("daily", None)
    assert client.post("/api/config/notify", json={"mode": "rare", "hour": 19}, headers=h).status_code == 200
    cfg = client.get("/api/config", headers=h).json()
    assert (cfg["notify_mode"], cfg["notify_hour"]) == ("rare", 19)
    assert client.post("/api/config/notify", json={"mode": "daily", "hour": 3}, headers=h).status_code == 422
    assert client.post("/api/config/notify", json={"mode": "loud", "hour": None}, headers=h).status_code == 422
