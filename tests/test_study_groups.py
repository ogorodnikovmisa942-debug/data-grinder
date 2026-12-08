"""Учебные группы: создание, вступление, выход, правила очков, рейтинг и разрыв до следующего места, готовая колода у вступившего."""
import asyncio
from datetime import timedelta

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import delete, func, or_, select

from app.database.migrations import run_sqlite_pragma_migrations
from app.database.models import (
    Base, Card, ExamPlan, ExamTicket, KnowledgeNode, LearningEvent, NodeProgress, Phrase, ReviewLog, StudyGroup,
    StudyGroupMember, utc_now,
)
from app.database.session import AsyncSessionLocal, engine
from app.services.deck_import import import_deck, load_deck
from app.services.exam_prep import simulator_check
from app.services.knowledge_path import wipe_subject
from app.services.study_groups import (
    GroupError, create_group, group_scores, join_group, leave_group, parse_group_payload, standings,
)

SUBJECT = "тест учебной группы"
DECK_ID = "sudoustroystvo_2026"
DECK_SUBJECT = "судоустройство"
USERS = [f"test_groups_u{i}" for i in range(1, 6)]


def run(coro):
    return asyncio.run(coro)


@pytest.fixture(scope="module", autouse=True)
def _schema():
    async def go():
        async with engine.begin() as conn:
            await conn.run_sync(Base.metadata.create_all)
        await run_sqlite_pragma_migrations(engine)
    run(go())


async def _cleanup():
    async with AsyncSessionLocal() as db:
        gids = select(StudyGroup.id).where(or_(StudyGroup.subject.in_([SUBJECT, DECK_SUBJECT]), StudyGroup.owner_user_id.in_(USERS)))
        await db.execute(delete(StudyGroupMember).where(or_(StudyGroupMember.group_id.in_(gids), StudyGroupMember.user_id.in_(USERS))))
        await db.execute(delete(StudyGroup).where(StudyGroup.id.in_(gids)))
        for u in USERS:
            plan_ids = select(ExamPlan.id).where(ExamPlan.user_id == u)
            await db.execute(delete(ExamTicket).where(ExamTicket.plan_id.in_(plan_ids)))
            await db.execute(delete(ExamPlan).where(ExamPlan.user_id == u))
            await wipe_subject(db, u, DECK_SUBJECT)
            await wipe_subject(db, u, SUBJECT)
            await wipe_subject(db, u, "другой предмет")
            await db.execute(delete(ReviewLog).where(ReviewLog.user_id == u))
            await db.execute(delete(LearningEvent).where(LearningEvent.user_id == u))
            await db.execute(delete(NodeProgress).where(NodeProgress.user_id == u))
        await db.commit()


@pytest.fixture(autouse=True)
def clean():
    run(_cleanup())
    yield
    run(_cleanup())


# --- вспомогательные записи ---------------------------------------------------------------------------------------

async def _card(db, user, n=1, subject=SUBJECT):
    ph = Phrase(text=f"тема {user} {n}", subject=subject, user_id=user)
    db.add(ph)
    await db.flush()
    c = Card(phrase_id=ph.id, user_id=user, subject=subject, text=f"вопрос {n}", translation="ответ", next_review=utc_now())
    db.add(c)
    await db.flush()
    return c


def _log(card, when, **kw):
    base = dict(card_id=card.id, user_id=card.user_id, rating=3, review_time=when, state=2, elapsed_days=5, scheduled_days=5,
                is_cram=False, is_outlier=False)
    base.update(kw)
    return ReviewLog(**base)


async def _set_joined(db, user, when, subject=SUBJECT):
    m = (await db.execute(select(StudyGroupMember).join(StudyGroup, StudyGroup.id == StudyGroupMember.group_id)
                          .where(StudyGroupMember.user_id == user, StudyGroup.subject == subject))).scalar_one()
    m.joined_at = when
    await db.commit()


async def _score(db, user, subject=SUBJECT) -> dict:
    from app.services.study_groups import active_membership
    group = (await active_membership(db, user, subject))[0]
    return (await group_scores(db, group))[user]


# --- код приглашения ----------------------------------------------------------------------------------------------

def test_parse_group_payload():
    assert parse_group_payload("g_AbC-d_12") == "AbC-d_12"
    assert parse_group_payload(" g_abcd1234 ") == "abcd1234"
    for bad in ("", None, "inv_ABC", "deck_xyz", "g_", "g_a", "g_bad code", "g_" + "x" * 40, "G_abcd1234"):
        assert parse_group_payload(bad) is None


# --- создание, вход, выход ----------------------------------------------------------------------------------------

def test_create_join_leave():
    async def go():
        async with AsyncSessionLocal() as db:
            g, created = await create_group(db, USERS[0], "  Тест  учебной ГРУППЫ ", "Аня")
            assert created and g.subject == SUBJECT and len(g.code) == 8 and g.owner_user_id == USERS[0]
            again, created2 = await create_group(db, USERS[0], SUBJECT)
            assert not created2 and again.id == g.id                       # один предмет — одна группа

            res = await join_group(db, USERS[1], g.code, "Боря")
            assert res["group"].id == g.id and res["note"] == "Загрузите материал по предмету."   # у вошедшего предмета нет
            again = await join_group(db, USERS[1], g.code)
            assert again["already"] is True

            data = await standings(db, USERS[1], SUBJECT)
            assert data["me"]["total"] == 2 and {m["name"] for m in data["members"]} == {"Аня", "Боря"}
            assert data["group"]["invite_link"].endswith(f"?start=g_{g.code}")

            assert await leave_group(db, USERS[1], SUBJECT) is True
            assert await leave_group(db, USERS[1], SUBJECT) is False
            assert await standings(db, USERS[1], SUBJECT) is None
            assert (await standings(db, USERS[0], SUBJECT))["me"]["total"] == 1

            # Вернулся — снова в группе, строка не дублируется
            await join_group(db, USERS[1], g.code, "Боря")
            n = (await db.execute(select(func.count(StudyGroupMember.id)).where(StudyGroupMember.user_id == USERS[1]))).scalar()
            assert n == 1

            with pytest.raises(LookupError):
                await join_group(db, USERS[2], "nonexist1")
    run(go())


def test_join_other_group_of_same_subject_leaves_old():
    async def go():
        async with AsyncSessionLocal() as db:
            a, _ = await create_group(db, USERS[0], SUBJECT)
            b, _ = await create_group(db, USERS[1], SUBJECT)
            assert a.id != b.id
            await join_group(db, USERS[2], a.code)
            await join_group(db, USERS[2], b.code)
            rows = (await db.execute(select(StudyGroupMember.group_id, StudyGroupMember.left_at)
                                     .where(StudyGroupMember.user_id == USERS[2]))).all()
            assert {gid: left is None for gid, left in rows} == {a.id: False, b.id: True}
            assert (await standings(db, USERS[2], SUBJECT))["group"]["code"] == b.code
    run(go())


def test_display_name_fallback():
    async def go():
        async with AsyncSessionLocal() as db:
            g, _ = await create_group(db, USERS[0], SUBJECT, "Аня")
            await join_group(db, USERS[1], g.code)                      # имени нет ни в Telegram, ни в записи бота
            names = [m["name"] for m in (await standings(db, USERS[0], SUBJECT))["members"]]
            assert "Аня" in names and "Участник 2" in names
    run(go())


# --- очки ---------------------------------------------------------------------------------------------------------

def test_review_points_rules():
    async def go():
        now = utc_now()
        async with AsyncSessionLocal() as db:
            await create_group(db, USERS[0], SUBJECT)
            await _set_joined(db, USERS[0], now - timedelta(hours=3))
            c1, c2, c3, c4, c5 = [await _card(db, USERS[0], i) for i in range(1, 6)]
            other = await _card(db, USERS[0], 9, subject="другой предмет")
            t = now - timedelta(minutes=30)
            db.add_all([
                _log(c1, t), _log(c1, t + timedelta(minutes=5)),                          # одна карточка в сутки: один раз
                _log(c2, t, state=2, elapsed_days=1, scheduled_days=5),                   # раньше срока: не считается
                _log(c3, t, state=0, elapsed_days=0, scheduled_days=0),                   # новая карточка: считается
                _log(c4, t, is_cram=True),                                                # штурм: не считается
                _log(c5, now - timedelta(hours=5)),                                       # до вступления
                _log(other, t),                                                           # другой предмет
            ])
            await db.commit()
            s = await _score(db, USERS[0])
            assert s["reviews"] == 2 and s["score"] == 2
            # Ещё одно повторение той же карточки в тот же день очков не добавляет
            db.add(_log(c1, now - timedelta(minutes=1)))
            await db.commit()
            assert (await _score(db, USERS[0]))["reviews"] == 2
    run(go())


def test_review_next_day_counts_again():
    async def go():
        now = utc_now()
        async with AsyncSessionLocal() as db:
            await create_group(db, USERS[0], SUBJECT)
            await _set_joined(db, USERS[0], now - timedelta(days=5))
            c = await _card(db, USERS[0])
            db.add_all([_log(c, now - timedelta(days=2)), _log(c, now - timedelta(days=1))])
            await db.commit()
            assert (await _score(db, USERS[0]))["reviews"] == 2
    run(go())


def test_lesson_and_ticket_points():
    async def go():
        now = utc_now()
        async with AsyncSessionLocal() as db:
            await create_group(db, USERS[0], SUBJECT)
            await _set_joined(db, USERS[0], now - timedelta(hours=3))
            nodes = []
            for i in range(3):
                n = KnowledgeNode(user_id=USERS[0], subject=SUBJECT, node_key=f"k{i}", name=f"Тема {i}")
                db.add(n)
                nodes.append(n)
            alien = KnowledgeNode(user_id=USERS[0], subject="другой предмет", node_key="x", name="Чужая")
            db.add(alien)
            await db.flush()
            db.add_all([
                NodeProgress(user_id=USERS[0], node_id=nodes[0].id, lesson_done=True, lesson_done_at=now - timedelta(hours=1)),
                NodeProgress(user_id=USERS[0], node_id=nodes[1].id, lesson_done=True, lesson_done_at=now - timedelta(hours=5)),   # до вступления
                NodeProgress(user_id=USERS[0], node_id=nodes[2].id, lesson_done=False, lesson_done_at=None),                      # не пройден
                NodeProgress(user_id=USERS[0], node_id=alien.id, lesson_done=True, lesson_done_at=now - timedelta(hours=1)),      # другой предмет
            ])
            c1, c2 = await _card(db, USERS[0], 1), await _card(db, USERS[0], 2)
            ev = lambda card, when: LearningEvent(user_id=USERS[0], subject=SUBJECT, card_id=card.id, kind="ticket_answer", created_at=when)
            db.add_all([
                ev(c1, now - timedelta(hours=1)), ev(c1, now - timedelta(minutes=10)),    # один билет в сутки — один раз
                ev(c2, now - timedelta(hours=1)),
                ev(c2, now - timedelta(hours=6)),                                         # до вступления
                LearningEvent(user_id=USERS[0], subject=SUBJECT, card_id=c1.id, kind="open", created_at=now),  # другое событие
            ])
            await db.commit()
            s = await _score(db, USERS[0])
            assert (s["lessons"], s["tickets"], s["reviews"]) == (1, 2, 0)
            assert s["score"] == 10 + 2 * 5
    run(go())


def test_ticket_event_written_by_simulator():
    user = USERS[0]
    async def go():
        async with AsyncSessionLocal() as db:
            await import_deck(db, user, load_deck(DECK_ID))
            t = (await db.execute(select(ExamTicket).where(ExamTicket.user_id == user, ExamTicket.card_id.is_not(None)).limit(1))).scalar_one()
            await simulator_check(db, user, t.id, "")                                    # пустой ответ следа не оставляет
            assert (await db.execute(select(func.count(LearningEvent.id)).where(LearningEvent.user_id == user, LearningEvent.kind == "ticket_answer"))).scalar() == 0
            await simulator_check(db, user, t.id, "Какой-то письменный ответ")
            await simulator_check(db, user, t.id, "Ещё раз")
            ev = (await db.execute(select(LearningEvent).where(LearningEvent.user_id == user, LearningEvent.kind == "ticket_answer"))).scalars().all()
            assert len(ev) == 2 and all(e.subject == DECK_SUBJECT and e.card_id == t.card_id for e in ev)
            # в рейтинге это один билет в сутки
            await create_group(db, user, DECK_SUBJECT)
            await _set_joined(db, user, utc_now() - timedelta(hours=1), DECK_SUBJECT)
            assert (await _score(db, user, DECK_SUBJECT))["tickets"] == 1
    run(go())


# --- рейтинг ------------------------------------------------------------------------------------------------------

def test_ranking_ties_and_gap():
    async def go():
        now = utc_now()
        async with AsyncSessionLocal() as db:
            g, _ = await create_group(db, USERS[0], SUBJECT, "Первая")
            for u, name in zip(USERS[1:4], ("Вторая", "Третий", "Четвёртый")):
                await join_group(db, u, g.code, name)
            for i, u in enumerate(USERS[:4]):
                await _set_joined(db, u, now - timedelta(hours=10 - i))          # USERS[0] вошёл раньше всех
            # очки: u0=0, u1=30 (3 урока), u2=30, u3=10
            for u, k in ((USERS[1], 3), (USERS[2], 3), (USERS[3], 1)):
                for j in range(k):
                    n = KnowledgeNode(user_id=u, subject=SUBJECT, node_key=f"r{j}", name=f"Т{j}")
                    db.add(n)
                    await db.flush()
                    db.add(NodeProgress(user_id=u, node_id=n.id, lesson_done=True, lesson_done_at=now - timedelta(minutes=5)))
            await db.commit()

            top = await standings(db, USERS[1], SUBJECT)
            assert [m["name"] for m in top["members"]] == ["Вторая", "Третий", "Четвёртый", "Первая"]   # при равенстве — кто вошёл раньше
            assert [m["score"] for m in top["members"]] == [30, 30, 10, 0]
            assert top["me"] == {"rank": 1, "score": 30, "total": 4} and top["gap_to_next"] is None

            third = await standings(db, USERS[2], SUBJECT)
            assert third["me"]["rank"] == 2 and third["gap_to_next"] == 1          # ровно столько же: чтобы обойти, нужно ещё очко
            assert [m["is_me"] for m in third["members"]] == [False, True, False, False]

            last = await standings(db, USERS[0], SUBJECT)
            assert last["me"]["rank"] == 4 and last["gap_to_next"] == 10 - 0 + 1
    run(go())


# --- готовая колода -----------------------------------------------------------------------------------------------

def test_join_ready_deck_group_imports_deck():
    async def go():
        async with AsyncSessionLocal() as db:
            await import_deck(db, USERS[0], load_deck(DECK_ID))
            g, _ = await create_group(db, USERS[0], DECK_SUBJECT)
            assert g.deck_id == DECK_ID and g.title == load_deck(DECK_ID)["title"]

            res = await join_group(db, USERS[1], g.code)
            assert res["imported"] is True and res["note"] is None
            cards = (await db.execute(select(func.count(Card.id)).where(Card.user_id == USERS[1], Card.subject == DECK_SUBJECT))).scalar()
            plans = (await db.execute(select(func.count(ExamPlan.id)).where(ExamPlan.user_id == USERS[1]))).scalar()
            assert cards > 0 and plans == 1

            # Уже есть предмет — ничего не перезаписываем
            before = cards
            await leave_group(db, USERS[1], DECK_SUBJECT)
            res = await join_group(db, USERS[1], g.code)
            assert res["imported"] is False and res["note"] is None
            assert (await db.execute(select(func.count(Card.id)).where(Card.user_id == USERS[1], Card.subject == DECK_SUBJECT))).scalar() == before
    run(go())


def test_own_material_group_does_not_copy_data():
    async def go():
        async with AsyncSessionLocal() as db:
            await _card(db, USERS[0])
            await db.commit()
            g, _ = await create_group(db, USERS[0], SUBJECT)
            assert g.deck_id is None
            res = await join_group(db, USERS[1], g.code)
            assert res["imported"] is False and res["note"]
            assert (await db.execute(select(func.count(Card.id)).where(Card.user_id == USERS[1]))).scalar() == 0
    run(go())


def test_group_member_limit():
    from app.services import study_groups
    async def go():
        async with AsyncSessionLocal() as db:
            g, _ = await create_group(db, USERS[0], SUBJECT)
            old, study_groups.MAX_MEMBERS = study_groups.MAX_MEMBERS, 1
            try:
                with pytest.raises(GroupError):
                    await join_group(db, USERS[1], g.code)
            finally:
                study_groups.MAX_MEMBERS = old
    run(go())


# --- API ----------------------------------------------------------------------------------------------------------

def test_api_flow():
    def h(u):
        return {"X-User-Id": u}
    with TestClient(__import__("main").app) as client:
        assert client.get("/api/groups/" + SUBJECT, headers=h(USERS[0])).status_code == 404
        r = client.post("/api/groups/" + SUBJECT, headers=h(USERS[0]))
        assert r.status_code == 200, r.text
        body = r.json()
        assert body["created"] is True and len(body["code"]) == 8 and "start=g_" + body["code"] in body["invite_link"]
        assert client.post("/api/groups/" + SUBJECT, headers=h(USERS[0])).json()["code"] == body["code"]

        assert client.post("/api/groups/join", json={"code": "net-takoy"}, headers=h(USERS[1])).status_code == 404
        j = client.post("/api/groups/join", json={"code": body["code"]}, headers=h(USERS[1]))
        assert j.status_code == 200 and j.json()["note"] == "Загрузите материал по предмету."

        g = client.get("/api/groups/" + SUBJECT, headers=h(USERS[1])).json()
        assert g["me"]["total"] == 2 and g["group"]["code"] == body["code"] and len(g["members"]) == 2
        assert client.post(f"/api/groups/{SUBJECT}/leave", headers=h(USERS[1])).json() == {"left": True}
        assert client.get("/api/groups/" + SUBJECT, headers=h(USERS[1])).status_code == 404
