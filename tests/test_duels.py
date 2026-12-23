"""Дуэли: одинаковые вопросы, запись соперника без подсказок, очки, дразнилки и их выключатель, реванш, сообщения."""
import asyncio
import re
from datetime import datetime, timedelta
from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import delete, or_, select, update

from app.database.migrations import run_sqlite_pragma_migrations
from app.database.models import Base, Duel, DuelRun, ReviewLog, UserSession, UserSetting, utc_now
from app.database.session import AsyncSessionLocal, engine
from app.services import duels
from app.services.deck_import import list_decks, load_deck
from main import app

client = TestClient(app)
A, B, C = "duel_a", "duel_b", "duel_c"
DAY = datetime(2026, 12, 16, 12, 0)     # 15:00 МСК


def run(coro):
    return asyncio.run(coro)


def call(user, method, url, status=200, **json):
    r = client.request(method, f"/api/duels{url}", headers={"X-User-Id": user}, **({"json": json} if method == "POST" else {}))
    assert r.status_code == status, r.text
    return r.json()


@pytest.fixture(autouse=True)
def _clean():
    async def go():
        async with engine.begin() as conn:
            await conn.run_sync(Base.metadata.create_all)
        await run_sqlite_pragma_migrations(engine)
        async with AsyncSessionLocal() as db:
            ids = select(Duel.id).where(or_(Duel.creator_id.in_([A, B, C]), Duel.opponent_id.in_([A, B, C])))
            await db.execute(delete(DuelRun).where(DuelRun.duel_id.in_(ids)))
            await db.execute(delete(Duel).where(or_(Duel.creator_id.in_([A, B, C]), Duel.opponent_id.in_([A, B, C]))))
            await db.execute(delete(UserSetting).where(UserSetting.user_id.in_([A, B, C])))
            await db.execute(delete(UserSession).where(UserSession.telegram_id.in_([A, B, C])))
            for u, name in ((A, "Миша"), (B, "Аня"), (C, "Лев")):
                db.add(UserSession(telegram_id=u, user_id=u, full_name=name))
            await db.commit()
    run(go())
    yield


def answers_of(duel_id):
    async def go():
        async with AsyncSessionLocal() as db:
            return [q["answer"] for q in (await db.get(Duel, duel_id)).questions]
    return run(go())


def play(user, duel_id, right, taunt=None):
    key = answers_of(duel_id)
    for i, a in enumerate(key):
        q = call(user, "POST", f"/{duel_id}/question")
        assert q["index"] == i and "answer" not in q
        r = call(user, "POST", f"/{duel_id}/answer", index=i, choice=a if i < right else (a + 1) % 4)
        assert r["mine"]["correct"] is (i < right)
        if taunt and i == 0:
            call(user, "POST", f"/{duel_id}/taunt", slot="0", moment=taunt, number=0)
    assert r["finished"]


def code_of(state):
    return state["invite_link"].split("start=d_")[1]


def new_duel(right=5, taunt="right"):
    d = call(A, "POST", "")
    play(A, d["id"], right, taunt)
    state = call(A, "GET", f"/{d['id']}")
    return d["id"], code_of(state)


def test_full_duel_and_ghost_does_not_leak_answers():
    duel_id, code = new_duel(right=4)
    joined = call(B, "POST", "/join", code=code)
    assert joined["status"] == "play" and joined["opponent"]["name"] == "Миша"
    assert joined["opponent"]["answers"] == [] and joined["opponent"]["taunts"] == {} and joined["opponent"]["score"] == 0
    assert joined["rival_correct"] is None
    q = call(B, "POST", f"/{duel_id}/question")
    assert q["rival_ms"] is not None and not {"answer", "rival", "why", "rival_taunt"} & set(q)
    r = call(B, "POST", f"/{duel_id}/answer", index=0, choice=answers_of(duel_id)[0])
    assert r["rival"]["correct"] and r["rival_taunt"]["text"]
    again = call(B, "POST", f"/{duel_id}/answer", index=0, choice=(r["answer"] + 1) % 4)
    assert again["mine"] == r["mine"]                      # повтор запроса ничего не меняет
    call(B, "POST", f"/{duel_id}/answer", 409, index=3, choice=0)
    for i, a in list(enumerate(answers_of(duel_id)))[1:]:
        call(B, "POST", f"/{duel_id}/question")
        call(B, "POST", f"/{duel_id}/answer", index=i, choice=a)
    s = call(B, "GET", f"/{duel_id}")
    assert (s["status"], s["result"], s["my_correct"], s["rival_correct"]) == ("done", "win", 7, 4)
    assert call(A, "GET", f"/{duel_id}")["result"] == "lose"
    assert s["head_to_head"]["win"] == 1 and len(s["review"]) == 7
    call(B, "POST", f"/{duel_id}/question", 409)


def test_only_one_opponent_and_outsiders_see_nothing():
    duel_id, code = new_duel()
    assert call(A, "POST", "/join", code=code)["status"] == "open"      # своя ссылка места не занимает
    call(B, "POST", "/join", code=code)
    call(C, "POST", "/join", 409, code=code)
    call(C, "GET", f"/{duel_id}", 404)
    call(B, "POST", "/join", 404, code="nosuchcode")


def test_more_right_answers_always_beat_speed():
    assert duels.points(True, 0) * 4 < duels.points(True, duels.LIMIT_MS) * 5
    assert duels.QUESTIONS * duels.POINTS_SPEED < duels.POINTS_CORRECT
    assert duels.points(False, 0) == 0


def test_late_answer_does_not_count():
    d = call(A, "POST", "")
    call(A, "POST", f"/{d['id']}/question")

    async def rewind():
        async with AsyncSessionLocal() as db:
            await db.execute(update(DuelRun).where(DuelRun.duel_id == d["id"]).values(question_started_at=utc_now() - timedelta(seconds=40)))
            await db.commit()
    run(rewind())
    assert call(A, "POST", f"/{d['id']}/question")["elapsed_ms"] >= 40_000     # перезагрузка не обнуляет время
    r = call(A, "POST", f"/{d['id']}/answer", index=0, choice=answers_of(d["id"])[0])
    assert r["mine"] == {"choice": None, "ms": duels.LIMIT_MS, "correct": False, "points": 0}


def test_taunts_fit_the_moment_and_can_be_switched_off():
    duel_id, code = new_duel()
    call(A, "POST", f"/{duel_id}/taunt", 409, slot="0", moment="wrong", number=0)    # ответ был верным
    call(A, "POST", f"/{duel_id}/taunt", 409, slot="final", moment="win", number=0)   # соперник ещё не играл
    call(A, "POST", f"/{duel_id}/taunt", slot="final", moment="call", number=0)
    call(B, "GET", "")
    call(B, "POST", "/taunts", off=True)
    call(B, "POST", "/join", code=code)
    call(B, "POST", f"/{duel_id}/question")
    assert call(B, "POST", f"/{duel_id}/answer", index=0, choice=None)["rival_taunt"] is None
    assert call(B, "GET", "")["taunts_off"] is True


def test_rematch_is_single_and_brings_new_questions():
    duel_id, code = new_duel()
    call(B, "POST", "/join", code=code)
    call(A, "POST", "", 409, rematch_of=duel_id)                # ещё не доиграна
    play(B, duel_id, 2)
    r = call(B, "POST", "", rematch_of=duel_id)
    assert call(A, "POST", "", rematch_of=duel_id)["id"] == r["id"]
    assert call(A, "GET", f"/{r['id']}")["status"] == "wait"
    call(A, "POST", f"/{r['id']}/question", 409)
    play(B, r["id"], 7)
    assert call(A, "GET", "")["my_turn"] == 1
    play(A, r["id"], 7)

    async def questions():
        async with AsyncSessionLocal() as db:
            return [{q["q"] for q in (await db.get(Duel, i)).questions} for i in (duel_id, r["id"])]
    old, new = run(questions())
    assert not old & new


def notices(now):
    async def go():
        async with AsyncSessionLocal() as db:
            return [(to, text) for _, to, text in await duels.pending_notices(db, now) if to in (A, B)]
    return run(go())


def set_finish(duel_id, at):
    async def go():
        async with AsyncSessionLocal() as db:
            await db.execute(update(DuelRun).where(DuelRun.duel_id == duel_id).values(finished_at=at))
            await db.commit()
    run(go())


def test_one_result_message_with_the_taunt_inside():
    duel_id, code = new_duel(right=4)
    assert notices(DAY) == []
    call(B, "POST", "/join", code=code)
    play(B, duel_id, 6)
    call(B, "POST", f"/{duel_id}/taunt", slot="final", moment="win", number=0)
    set_finish(duel_id, DAY)
    assert notices(DAY + timedelta(seconds=10)) == []                          # ждём последнее слово
    assert notices(DAY.replace(hour=22)) == []                                 # ночь по Москве
    sent = notices(DAY + timedelta(minutes=2))
    assert len(sent) == 1 and sent[0][0] == A
    assert "Аня побеждает вас 6:4" in sent[0][1] and duels.load_taunts()["win"][0]["text"] in sent[0][1]
    assert "/\\M/\\" in sent[0][1] and "<pre>" in sent[0][1]                    # кот в короне
    assert notices(DAY + timedelta(minutes=3)) == []


def test_messages_respect_never_mode():
    duel_id, code = new_duel()
    call(B, "POST", "/join", code=code)
    play(B, duel_id, 3)
    set_finish(duel_id, DAY)
    client.post("/api/config/notify", json={"mode": "off", "hour": None}, headers={"X-User-Id": A})
    assert notices(DAY + timedelta(minutes=2)) == []


def test_duel_does_not_touch_reviews():
    new_duel()

    async def logs():
        async with AsyncSessionLocal() as db:
            return (await db.execute(select(ReviewLog.id).where(ReviewLog.user_id == A))).first()
    assert run(logs()) is None


def test_every_deck_has_enough_fair_questions():
    for d in list_decks():
        pool = duels.question_pool(load_deck(d["id"]))
        assert len(pool) >= duels.QUESTIONS * 3
        assert not any(o.endswith(".") for q in pool for o in q["options"])   # точка выдавала бы верный ответ


def test_taunts_file_is_complete():
    taunts = duels.load_taunts()
    for m in duels.MOMENTS:
        assert taunts[m], f"нет дразнилок для {m}"
        assert all(t["cat"] in duels.CAT_FACES and 0 < len(t["text"]) <= 40 for t in taunts[m])


def test_telegram_cats_match_the_app():
    js = (Path(__file__).resolve().parents[1] / "app/static/js/modules/09_lesson.js").read_text(encoding="utf-8")
    for name, lines in duels.CAT_FACES.items():
        block = re.search(rf"^    {name}:\s.*$", js, re.M).group(0)
        first = "', '".join(x.replace("\\", "\\\\").replace("'", "\\'") for x in lines)
        assert all(len(x) == 9 for x in lines) and f"frames: [['{first}'," in block, name


def test_payload():
    assert duels.parse_duel_payload("d_abcd1234") == "abcd1234"
    assert duels.parse_duel_payload("deck_x") is None and duels.parse_duel_payload("g_abcd") is None
