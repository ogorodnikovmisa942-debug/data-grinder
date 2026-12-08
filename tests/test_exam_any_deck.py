"""Подготовка к экзамену для любой колоды: план по дням из билетов и даты, пометки «⚡» и «★», фильтр по пометкам, билет по пунктам."""
import asyncio
from datetime import date, timedelta
from unittest.mock import patch

from fastapi.testclient import TestClient
from sqlalchemy import select

import test_exam_prep as tep
from app.database.models import Card, ExamPlan, ExamTicket, ReviewLog, utc_now
from app.database.session import AsyncSessionLocal
from app.services import exam_prep as ep
from app.services.exam_prep import auto_day_plan, deck_today_plan
from app.services.marks import card_marks, parse_marks, set_mark, ticket_marks
import uuid

M1, C1 = f"m-{uuid.uuid4().hex[:12]}", f"c-{uuid.uuid4().hex[:12]}"


# --- План по дням из билетов ----------------------------------------------------------------------------------------

def test_auto_day_plan_spreads_tickets_in_order_and_keeps_the_last_days_for_review():
    days = auto_day_plan(list(range(1, 11)), span=10)
    assert len(days) == 10
    assert [d["day"] for d in days] == list(range(1, 11))
    flat = [n for d in days[:8] for n in d["tickets"]]
    assert flat == list(range(1, 11))                              # ни один билет не потерян, порядок сохранён
    assert [len(d["tickets"]) for d in days[:8]] == [2, 2, 1, 1, 1, 1, 1, 1]
    assert days[8]["tickets"] == [] and days[9]["tickets"] == [] and "Прогон" in days[9]["todo"]


def test_auto_day_plan_for_short_and_long_spans():
    one = auto_day_plan([3, 1, 2], span=1)
    assert one == [{"day": 1, "tickets": [1, 2, 3], "todo": one[0]["todo"]}]
    two = auto_day_plan(list(range(1, 5)), span=2)                 # дней не больше резерва: прогонных дней нет
    assert [d["tickets"] for d in two] == [[1, 2], [3, 4]]
    few = auto_day_plan([1, 2], span=30)                           # билетов меньше дней: остальные дни без новых билетов
    assert sum(1 for d in few if d["tickets"]) == 2
    assert auto_day_plan([], span=5)[0]["tickets"] == []


def test_auto_plan_feeds_the_same_today_logic_as_a_deck_plan():
    start = date(2026, 12, 1)
    exam = start + timedelta(days=10)
    meta = {"plan": auto_day_plan(list(range(1, 21)), 10), "auto": True}
    seen = []
    for k in range(10):
        day = deck_today_plan(meta, start, start + timedelta(days=k), exam)
        assert day["day"] == k + 1 and day["days"] == 10
        seen += day["tickets"]
    assert sorted(seen) == list(range(1, 21))


def test_parse_marks_and_alias():
    assert parse_marks("star,flash,bogus") == ["star", "flash"]
    assert parse_marks("", only_changes=True) == ["flash"]
    assert parse_marks("star", only_changes=True) == ["star", "flash"]
    assert set_mark(None, "star", True) == ["star"] and set_mark(["star"], "star", True) == ["star"]
    assert set_mark(["star", "flash"], "star", False) == ["flash"]


# --- Сценарий через API на экзамене, собранном ИИ ----------------------------------------------------------------------

def _ticket(plan_id, status="ok"):
    async def go():
        async with AsyncSessionLocal() as db:
            return (await db.execute(select(ExamTicket).where(ExamTicket.plan_id == plan_id, ExamTicket.status == status)
                                     .order_by(ExamTicket.order_idx))).scalars().first()
    return asyncio.run(go())


async def _make(days=10):
    nodes = await tep._build()
    async with AsyncSessionLocal() as db:
        plan = await ep.create_plan(db, tep.USER, tep.SUBJECT, "Билеты", date.today() + timedelta(days=days), [
            {"question": "Расскажите о теме", "answer": ""}, {"question": "Вопрос не из книги", "answer": ""}])
        plan_id = plan.id
    with patch("app.services.ai_gateway.exam_matcher.match_tickets", side_effect=tep._fake_match):
        await ep.run_plan_matching(plan_id)
    return nodes, plan_id


def test_exam_without_deck_gets_a_day_plan_and_ticket_view():
    nodes, plan_id = asyncio.run(_make(days=10))
    try:
        with patch("app.services.generation_worker.claim_next_pending_job", return_value=None):
            client = TestClient(__import__("main").app)
            h = {"X-User-Id": tep.USER}
            ov = client.get(f"/api/exam/{tep.SUBJECT}", headers=h).json()
            deck = ov["deck"]
            assert deck["auto"] is True and deck["day"] == 1 and deck["days"] == 10
            assert deck["today_tickets"] == [1] and deck["todo"]
            assert [i["today"] for i in ov["items"]] == [True, False]
            assert ov["marks"] == {"flash": 0, "star": 0}

            # Билет по пунктам для билета, собранного ИИ: тезисы эталона, тема, пометки
            t = _ticket(plan_id)
            d = client.get(f"/api/exam/ticket/{t.id}", headers=h).json()
            assert d["points"] == [{"text": "Тема — главное", "variants": ["главное"]}]
            assert d["nodes"] == ["Тема"] and d["marks"] == [] and d["flash"] is False

            # Новая дата: день 1 из нового числа дней
            assert client.post(f"/api/exam/{tep.SUBJECT}/date", json={"exam_date": (date.today() + timedelta(days=4)).isoformat()}, headers=h).status_code == 200
            deck = client.get(f"/api/exam/{tep.SUBJECT}", headers=h).json()["deck"]
            assert deck["day"] == 1 and deck["days"] == 4
            assert client.post(f"/api/exam/{tep.SUBJECT}/date", json={"exam_date": "2001-01-01"}, headers=h).status_code == 400
    finally:
        asyncio.run(tep._cleanup())


def test_added_tickets_wait_for_matching_and_skip_duplicates():
    nodes, plan_id = asyncio.run(_make(days=10))
    try:
        with patch("app.services.generation_worker.claim_next_pending_job", return_value=None), \
                patch("app.api.endpoints.exam.start_matching") as started:
            client = TestClient(__import__("main").app)
            h = {"X-User-Id": tep.USER}
            r = client.post(f"/api/exam/{tep.SUBJECT}/tickets", json={"text": "1. Расскажите о теме\n2. Совсем новый билет"}, headers=h)
            assert r.status_code == 200 and r.json()["added"] == 1
            started.assert_called_once()
            assert started.call_args.kwargs.get("keep_ready") is True
            ov = client.get(f"/api/exam/{tep.SUBJECT}", headers=h).json()
            assert ov["status"] == "ready" and ov["tickets"]["pending"] == 1 and ov["tickets"]["total"] == 3
            # Разбор дописывает билеты: пока он не готов, в плане по дням их нет
            assert 3 not in ov["deck"]["today_tickets"]
    finally:
        asyncio.run(tep._cleanup())


def test_marks_toggle_dedup_and_filters():
    nodes, plan_id = asyncio.run(_make(days=10))
    try:
        with patch("app.services.generation_worker.claim_next_pending_job", return_value=None):
            client = TestClient(__import__("main").app)
            h = {"X-User-Id": tep.USER}
            sub = tep.SUBJECT
            t = _ticket(plan_id)

            async def card_id():
                async with AsyncSessionLocal() as db:
                    return (await db.execute(select(ExamTicket.card_id).where(ExamTicket.id == t.id))).scalar()
            cid = asyncio.run(card_id())

            # Пометка билета: включить, повтор с тем же client_id не меняет, снять
            r = client.post(f"/api/exam/ticket/{t.id}/mark", json={"mark": "star", "on": True, "client_id": M1}, headers=h)
            assert r.status_code == 200 and r.json()["marks"] == ["star"]
            r = client.post(f"/api/exam/ticket/{t.id}/mark", json={"mark": "star", "on": False, "client_id": M1}, headers=h)
            assert r.json()["duplicate"] is True and r.json()["marks"] == ["star"]       # повтор не записан второй раз
            assert client.post(f"/api/exam/ticket/{t.id}/mark", json={"mark": "bogus"}, headers=h).status_code == 400
            assert client.post(f"/api/exam/ticket/{t.id}/mark", json={"mark": "star"}, headers={"X-User-Id": "other"}).status_code == 404

            # Карточка билета получила ту же пометку; сессия экзамена и общая очередь понимают фильтр
            sess = client.get(f"/api/session?subject={sub}&mode=cram&marks=star", headers=h).json()
            assert sess == []                                                          # карточка ещё не изучена
            async def learn():
                async with AsyncSessionLocal() as db:
                    c = (await db.execute(select(Card).where(Card.id == cid))).scalar_one()
                    c.state, c.next_review = 2, utc_now() - timedelta(days=1)
                    await db.commit()
            asyncio.run(learn())
            sess = client.get(f"/api/session?subject={sub}&mode=review&marks=star", headers=h).json()
            assert [c["id"] for c in sess] == [cid] and sess[0]["marks"] == ["star"]
            assert client.get(f"/api/session?subject={sub}&mode=review&marks=flash", headers=h).json() == []
            assert client.get(f"/api/session?subject={sub}&mode=review&only_changes=true", headers=h).json() == []   # прежнее имя «⚡»
            assert [c["id"] for c in client.get(f"/api/session?subject={sub}&mode=review&marks=flash,star", headers=h).json()] == [cid]

            # Пометка карточки в очереди копируется на билет; повтор с тем же client_id ничего не меняет
            r = client.post(f"/api/card/{cid}/mark", json={"mark": "flash", "on": True, "client_id": C1}, headers=h)
            assert r.json()["marks"] == ["flash", "star"]
            assert client.post(f"/api/card/{cid}/mark", json={"mark": "flash", "on": False, "client_id": C1}, headers=h).json()["duplicate"] is True
            assert client.post(f"/api/card/{cid}/mark", json={"mark": "x"}, headers=h).status_code == 400
            assert client.post(f"/api/card/{cid}/mark", json={"mark": "star"}, headers={"X-User-Id": "other"}).status_code == 404
            assert client.get(f"/api/session?subject={sub}&mode=review&only_changes=true", headers=h).json()[0]["id"] == cid
            assert client.get(f"/api/exam/ticket/{t.id}", headers=h).json()["marks"] == ["flash", "star"]
            client.post(f"/api/card/{cid}/mark", json={"mark": "flash", "on": False}, headers=h)

            # Список билетов, готовность, прогресс по пометкам
            ov = client.get(f"/api/exam/{sub}", headers=h).json()
            assert ov["marks"] == {"flash": 0, "star": 1}
            assert ov["items"][0]["marks"] == ["star"] and ov["items"][1]["marks"] == []
            assert ov["readiness"]["marks"]["star"] > 0 and ov["readiness"]["marks"]["flash"] == 0

            # Симулятор: пока тема не пройдена, билетов нет; после урока фильтр выбирает только отмеченные
            async def study():
                async with AsyncSessionLocal() as db:
                    from app.services.knowledge_path import complete_lesson
                    for k in ("base", "topic"):
                        await complete_lesson(db, tep.USER, nodes[k], 0)
                    await db.commit()
                    await tep._learn(db, nodes["base"])
                    await tep._learn(db, nodes["topic"])
            asyncio.run(study())
            assert client.get(f"/api/exam/{sub}/simulator/draw?marks=star", headers=h).json()["ticket_id"] == t.id
            r = client.get(f"/api/exam/{sub}/simulator/draw?marks=flash", headers=h)
            assert r.status_code == 409 and "изменилось" in r.json()["detail"]
            assert client.get(f"/api/exam/{sub}/simulator/draw?only_changes=true", headers=h).status_code == 409

            # Снять пометку
            assert client.post(f"/api/exam/ticket/{t.id}/mark", json={"mark": "star", "on": False}, headers=h).json()["marks"] == []
            assert client.get(f"/api/exam/{sub}/simulator/draw?marks=star", headers=h).status_code == 409
    finally:
        asyncio.run(tep._cleanup())


def test_legacy_changes_count_as_the_flash_mark():
    ticket = ExamTicket(plan_id=1, user_id="u", order_idx=1, question="q", changes=["c1"], marks=["star"])
    assert ticket_marks(ticket) == ["flash", "star"]
    assert card_marks(Card(change_id="c1")) == ["flash"] and card_marks(Card()) == []
