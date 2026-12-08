"""Готовая колода внутри приложения: «⚡ изменилось», план дня из колоды, билет по пунктам, повтор запросов без дублей."""
import asyncio
import json
from datetime import date, timedelta

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import delete, func, select

from app.database.migrations import run_sqlite_pragma_migrations
from app.database.models import (
    Base, Card, ClientRequest, ExamPlan, ExamTicket, KnowledgeNode, LearningEvent, PretestAttempt, ReviewLog,
)
from app.database.session import AsyncSessionLocal, engine
from app.services.deck_import import import_deck, load_deck
from app.services.exam_prep import deck_today_plan
from app.services.knowledge_path import INTRO_KEY, wipe_subject

DECK_ID = "sudoustroystvo_2026"
SUBJECT = "судоустройство"
USER = "test_ready_deck_in_app_user"


@pytest.fixture(scope="module")
def deck():
    return load_deck(DECK_ID)


@pytest.fixture(scope="module", autouse=True)
def _schema():
    async def go():
        async with engine.begin() as conn:
            await conn.run_sync(Base.metadata.create_all)
        await run_sqlite_pragma_migrations(engine)
    asyncio.run(go())


async def _cleanup(user: str = USER):
    async with AsyncSessionLocal() as db:
        plan_ids = select(ExamPlan.id).where(ExamPlan.user_id == user)
        await db.execute(delete(ExamTicket).where(ExamTicket.plan_id.in_(plan_ids)))
        await db.execute(delete(ExamPlan).where(ExamPlan.user_id == user))
        await wipe_subject(db, user, SUBJECT)
        for model in (ClientRequest, PretestAttempt, LearningEvent, ReviewLog):
            await db.execute(delete(model).where(model.user_id == user))
        await db.commit()


@pytest.fixture()
def imported(deck):
    """Колода, загруженная пользователю на 7 дней; после теста всё чистится."""
    asyncio.run(_cleanup())

    async def load():
        async with AsyncSessionLocal() as db:
            return await import_deck(db, USER, deck, exam_date=date.today() + timedelta(days=7))
    res = asyncio.run(load())
    yield res
    asyncio.run(_cleanup())


def _api(client):
    return {"X-User-Id": USER}


# --- План дня из колоды ------------------------------------------------------------------------------------------

PLAN = [{"day": d, "tickets": [d * 10 + 1, d * 10 + 2], "todo": f"день {d}"} for d in range(1, 8)]


def test_deck_today_plan_maps_one_day_to_one_day_when_dates_match():
    meta = {"plan": PLAN}
    start = date(2026, 12, 1)
    exam = start + timedelta(days=7)
    for offset in range(7):
        day = deck_today_plan(meta, start, start + timedelta(days=offset), exam)
        assert day["tickets"] == PLAN[offset]["tickets"] and day["day"] == offset + 1


def test_deck_today_plan_merges_days_when_time_is_short_and_loses_no_ticket():
    meta = {"plan": PLAN}
    start = date(2026, 12, 1)
    exam = start + timedelta(days=3)
    seen = []
    for offset in range(3):
        seen += deck_today_plan(meta, start, start + timedelta(days=offset), exam)["tickets"]
    assert sorted(seen) == sorted(n for d in PLAN for n in d["tickets"])


def test_deck_today_plan_stretches_when_there_is_time_and_clamps_after_the_end():
    meta = {"plan": PLAN}
    start = date(2026, 12, 1)
    exam = start + timedelta(days=14)
    assert deck_today_plan(meta, start, start, exam)["tickets"] == PLAN[0]["tickets"]
    assert deck_today_plan(meta, start, start + timedelta(days=13), exam)["tickets"] == PLAN[-1]["tickets"]
    assert deck_today_plan(meta, start, start + timedelta(days=40), exam)["tickets"] == PLAN[-1]["tickets"]
    assert deck_today_plan(meta, start, start - timedelta(days=2), exam)["tickets"] == PLAN[0]["tickets"]
    assert deck_today_plan({}, start, start, exam) is None


# --- Что хранит импорт ------------------------------------------------------------------------------------------

def test_import_keeps_changes_plan_and_ticket_flags(deck, imported):
    async def check():
        async with AsyncSessionLocal() as db:
            flash_cards = (await db.execute(select(func.count(Card.id)).where(
                Card.user_id == USER, Card.change_id.isnot(None)))).scalar()
            plan = (await db.execute(select(ExamPlan).where(ExamPlan.user_id == USER))).scalar_one()
            tickets = (await db.execute(select(ExamTicket).where(ExamTicket.plan_id == plan.id))).scalars().all()
        return flash_cards, plan, tickets
    flash_cards, plan, tickets = asyncio.run(check())
    assert flash_cards == sum(1 for t in deck["topics"] for c in t["cards"] if "⚡" in (c.get("flags") or [])) > 0
    assert plan.deck_meta["deck_id"] == DECK_ID and len(plan.deck_meta["plan"]) == 7
    assert {c["id"] for c in plan.deck_meta["changes"]} == {c["id"] for c in deck["changes"]}
    flagged = {t.order_idx for t in tickets if t.changes}
    assert flagged == {t["n"] for t in deck["topics"] if t.get("changes")}


def test_overview_has_today_tickets_flash_and_readiness(deck, imported):
    with TestClient(__import__("main").app) as client:
        data = client.get(f"/api/exam/{SUBJECT}", headers=_api(client)).json()
    assert data["deck"]["day"] == 1 and data["deck"]["days"] == 7
    assert data["deck"]["today_tickets"] == deck["plan"][0]["tickets"]
    assert data["deck"]["todo"] == deck["plan"][0]["todo"]
    today = {i["n"] for i in data["items"] if i["today"]}
    assert today == set(deck["plan"][0]["tickets"])
    assert data["deck"]["flash_tickets"] == sum(1 for i in data["items"] if i["flash"]) > 0
    assert len(data["deck"]["changes"]) == len(deck["changes"])
    assert data["readiness"]["flash_percent"] == 0 and data["readiness"]["percent"] == 0


# --- Фильтр «только ⚡» ------------------------------------------------------------------------------------------

def _open_all_topics():
    """Уроки всех тем пройдены: карточки и билеты доступны."""
    from app.services.knowledge_path import complete_lesson

    async def go():
        async with AsyncSessionLocal() as db:
            ids = (await db.execute(select(KnowledgeNode.id).where(
                KnowledgeNode.user_id == USER, KnowledgeNode.subject == SUBJECT))).scalars().all()
            for node_id in ids:
                await complete_lesson(db, USER, node_id, 3)
            await db.commit()
    asyncio.run(go())


def test_session_only_changes_returns_only_flash_cards(imported):
    _open_all_topics()
    with TestClient(__import__("main").app) as client:
        h = _api(client)
        plain = client.get(f"/api/session?subject={SUBJECT}&mode=new&limit_cards=200", headers=h).json()
        flash = client.get(f"/api/session?subject={SUBJECT}&mode=new&only_changes=true&limit_cards=200", headers=h).json()
    assert plain and flash
    flash_ids = {c["id"] for c in flash}

    async def flash_in_db():
        async with AsyncSessionLocal() as db:
            return set((await db.execute(select(Card.id).where(
                Card.user_id == USER, Card.change_id.isnot(None), Card.id.in_(flash_ids)))).scalars().all())
    assert asyncio.run(flash_in_db()) == flash_ids


def test_simulator_only_changes_draws_only_tickets_with_changes(imported):
    _open_all_topics()
    with TestClient(__import__("main").app) as client:
        h = _api(client)
        overview = client.get(f"/api/exam/{SUBJECT}", headers=h).json()
        flash_ns = {i["n"] for i in overview["items"] if i["flash"]}
        assert flash_ns
        for _ in range(12):
            r = client.get(f"/api/exam/{SUBJECT}/simulator/draw?only_changes=true", headers=h)
            assert r.status_code == 200 and r.json()["n"] in flash_ns
        assert client.get(f"/api/exam/{SUBJECT}/simulator/draw", headers=h).status_code == 200


def test_ticket_detail_has_points_and_change_notes(imported):
    with TestClient(__import__("main").app) as client:
        h = _api(client)
        items = client.get(f"/api/exam/{SUBJECT}", headers=h).json()["items"]
        flash = next(i for i in items if i["flash"])
        d = client.get(f"/api/exam/ticket/{flash['id']}", headers=h).json()
        assert d["n"] == flash["n"] and d["points"] and d["flash"]
        assert d["changes"] and {"what", "before", "now"} <= set(d["changes"][0])
        assert client.get("/api/exam/ticket/99999999", headers=h).status_code == 404
        assert client.get(f"/api/exam/ticket/{flash['id']}", headers={"X-User-Id": "somebody_else"}).status_code == 404


# --- Повторная отправка не задваивает записи --------------------------------------------------------------------

def _first_topic_node():
    async def go():
        async with AsyncSessionLocal() as db:
            return (await db.execute(select(KnowledgeNode).where(
                KnowledgeNode.user_id == USER, KnowledgeNode.subject == SUBJECT, KnowledgeNode.node_key != INTRO_KEY,
                KnowledgeNode.pretest.isnot(None)).order_by(KnowledgeNode.id).limit(1))).scalar_one()
    return asyncio.run(go())


def _count(model, *where):
    async def go():
        async with AsyncSessionLocal() as db:
            return (await db.execute(select(func.count(model.id)).where(model.user_id == USER, *where))).scalar()
    return asyncio.run(go())


def test_retried_pretest_attempt_is_recorded_once(imported):
    node = _first_topic_node()
    item = node.pretest["items"][0]
    body = {"question_id": item["id"], "choice": 0, "guess": "не знаю", "confidence": "unsure", "time_ms": 900,
            "client_id": "pt-retry-1"}
    with TestClient(__import__("main").app) as client:
        h = _api(client)
        first = client.post(f"/api/path/node/{node.id}/pretest", json=body, headers=h)
        again = client.post(f"/api/path/node/{node.id}/pretest", json=body, headers=h)
        other = client.post(f"/api/path/node/{node.id}/pretest", json={**body, "client_id": "pt-retry-2"}, headers=h)
    assert first.status_code == again.status_code == other.status_code == 200
    assert "duplicate" not in first.json() and again.json()["duplicate"] is True
    assert _count(PretestAttempt, PretestAttempt.node_id == node.id) == 2          # первый и второй (другой id)


def test_retried_lesson_completion_and_events_are_recorded_once(imported):
    node = _first_topic_node()
    with TestClient(__import__("main").app) as client:
        h = _api(client)
        done = {"checkpoint_score": 2, "client_id": "complete-1"}
        assert client.post(f"/api/path/node/{node.id}/complete", json=done, headers=h).status_code == 200
        again = client.post(f"/api/path/node/{node.id}/complete", json=done, headers=h)
        assert again.status_code == 200 and again.json()["duplicate"] is True
        events = {"events": [{"kind": "screen", "screen": 1, "duration_ms": 1500}], "client_id": "events-1"}
        saved = client.post(f"/api/path/node/{node.id}/lesson-events", json=events, headers=h).json()
        again = client.post(f"/api/path/node/{node.id}/lesson-events", json=events, headers=h).json()
    assert saved["saved"] == 1 and again["duplicate"] is True and again["saved"] == 0
    assert _count(LearningEvent, LearningEvent.node_id == node.id, LearningEvent.kind == "complete") == 1
    assert _count(LearningEvent, LearningEvent.node_id == node.id, LearningEvent.kind == "screen") == 1


def test_retried_card_answer_is_not_counted_twice(imported):
    _open_all_topics()

    async def a_card():
        async with AsyncSessionLocal() as db:
            return (await db.execute(select(Card.id).where(Card.user_id == USER, Card.change_id.isnot(None)).limit(1))).scalar()
    card_id = asyncio.run(a_card())
    body = {"card_id": card_id, "rating": 3, "response_time": 4000, "client_id": "ans-1", "answered_at": 1}
    with TestClient(__import__("main").app) as client:
        h = _api(client)
        assert client.post("/api/answer", json=body, headers=h).json() == {"status": "success"}
        assert client.post("/api/answer", json=body, headers=h).json()["duplicate"] is True
    assert _count(ReviewLog, ReviewLog.card_id == card_id) == 1


# --- Аварийный режим не пугает при посильном плане колоды ---------------------------------------------------------

def test_emergency_not_needed_for_deck_plan_that_fits_the_days(imported):
    with TestClient(__import__("main").app) as client:
        data = client.get(f"/api/exam/{SUBJECT}", headers=_api(client)).json()
    assert data["emergency"]["needed"] is False       # 7 дней, колода рассчитана на до 9 билетов в день


def test_emergency_needed_when_deck_is_squeezed_into_three_days(deck):
    asyncio.run(_cleanup())

    async def load():
        async with AsyncSessionLocal() as db:
            await import_deck(db, USER, deck, exam_date=date.today() + timedelta(days=3))
    asyncio.run(load())
    try:
        with TestClient(__import__("main").app) as client:
            data = client.get(f"/api/exam/{SUBJECT}", headers=_api(client)).json()
        assert data["emergency"]["needed"] is True
        # три дня: дни плана колоды объединены, ни один билет не потерян
        assert data["deck"]["days"] == 3 and data["deck"]["today_tickets"]
    finally:
        asyncio.run(_cleanup())


# --- Утверждения карточек (`fact`) в уроках ------------------------------------------------------------------------

def test_import_stores_fact_and_old_lesson_is_rebuilt_with_backfilled_facts(imported):
    from app.services import lesson_paragraphs
    node = _first_topic_node()

    async def cards_with_fact():
        async with AsyncSessionLocal() as db:
            return (await db.execute(select(func.count(Card.id)).where(Card.user_id == USER, Card.fact.isnot(None)))).scalar()
    total = sum(len(t["cards"]) for t in load_deck(DECK_ID)["topics"])
    assert asyncio.run(cards_with_fact()) == total > 0                          # при импорте факт записан каждой карточке колоды

    async def age():
        """Колода, импортированная до `fact`: у карточек факта нет, урок собран по формату para 2 с дописками."""
        async with AsyncSessionLocal() as db:
            await db.execute(Card.__table__.update().where(Card.user_id == USER).values(fact=None))
            n = (await db.execute(select(KnowledgeNode).where(KnowledgeNode.id == node.id))).scalar_one()
            cards = [c for c in (await db.execute(select(Card).where(Card.node_id == node.id))).scalars()]
            lesson = json.loads(json.dumps(n.lesson))
            lesson["para"] = 2
            extra = " ".join(lesson_paragraphs.prose_v2_sentence(c) for c in cards[:2])
            lesson["screens"].append({"say": "Ещё два момента. " + extra, "emo": "happy", "focus": [], "cards": [c.id for c in cards[:2]]})
            n.lesson = lesson
            await db.commit()
    asyncio.run(age())
    _open_all_topics()
    with TestClient(__import__("main").app) as client:
        h = _api(client)
        res = client.get(f"/api/path/node/{node.id}/lesson", headers=h).json()
    screens = res["lesson"]["screens"]
    text = " ".join(s["say"] for s in screens)
    assert text.count("Ещё два момента") <= 1                                   # дописки para 2 убраны, связка не повторяется
    deck_t = load_deck(DECK_ID)["topics"][0]
    assert asyncio.run(cards_with_fact()) >= len(deck_t["cards"])               # факты подставлены из JSON колоды
    assert all(text.count(c["fact"]) <= 1 for c in deck_t["cards"])             # и ничего не продублировано
    assert any(c["fact"] in text for c in deck_t["cards"])


