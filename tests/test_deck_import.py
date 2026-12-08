"""Готовые колоды: качество колоды «Судоустройство», импорт без ИИ (темы, уроки, карточки, план экзамена), API и CLI."""
import asyncio
import re
from datetime import date, timedelta
from unittest.mock import patch

import pytest
from sqlalchemy import delete, func, select

from app.database.migrations import run_sqlite_pragma_migrations
from app.database.models import (
    AiTelemetryLog, Base, Card, ExamPlan, ExamTicket, KnowledgeEdge, KnowledgeNode, ReviewLog, Source, utc_now,
)
from app.database.session import AsyncSessionLocal, engine
from app.services.ai_gateway.path_builder import VALID_RELATIONS
from app.services.deck_import import (
    DeckAlreadyImported, DeckError, check_deck, deck_to_path_result, import_deck, list_decks, load_deck, pretest_check,
    topic_lesson, topic_pretest,
)
from app.services.exam_prep import TICKET_ANSWER_TYPE, exam_overview, simulator_check, simulator_draw
from app.services.knowledge_path import INTRO_KEY, complete_lesson, get_path_state, next_path_step, wipe_subject

DECK_ID = "sudoustroystvo_2026"
SUBJECT = "судоустройство"
USER = "test_deck_import_user"
API_USER = "test_deck_import_api_user"
TICKET_NUMBERS = list(range(1, 29)) + list(range(34, 50))
ANSWER_TYPES = {"term", "organ", "person", "date", "number", "duration", "rule", "criterion", "consequence"}


def _norm(s: str) -> str:
    return re.sub(r"[\s.,;:!?«»\"'()\-—]+", " ", s.lower()).strip()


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


async def _cleanup(user: str):
    async with AsyncSessionLocal() as db:
        plan_ids = select(ExamPlan.id).where(ExamPlan.user_id == user)
        await db.execute(delete(ExamTicket).where(ExamTicket.plan_id.in_(plan_ids)))
        await db.execute(delete(ExamPlan).where(ExamPlan.user_id == user))
        await wipe_subject(db, user, SUBJECT)
        await db.execute(delete(AiTelemetryLog).where(AiTelemetryLog.user_id == user))
        await db.commit()


def _no_ai(*args, **kwargs):
    raise AssertionError("импорт готовой колоды не должен обращаться к ИИ")


# --- Колода: структура и качество -------------------------------------------------------------------------------

def test_deck_covers_all_44_tickets(deck):
    assert deck["subject"] == "Судоустройство"
    assert [t["n"] for t in deck["topics"]] == TICKET_NUMBERS            # 29–33 исключены
    total = sum(len(t["cards"]) for t in deck["topics"])
    assert 250 <= total <= 350
    for t in deck["topics"]:
        assert 5 <= len(t["cards"]) <= 9, t["key"]
        assert 1 <= len(t["pretest"]) <= 2, t["key"]
        assert 5 <= len(t["outline"]) <= 12, t["key"]               # тезисы эталона билета (проверка учитывает до 12)
        assert t["summary"]


def test_cards_have_three_distinct_wrong_answers(deck):
    fronts = set()
    for t in deck["topics"]:
        for c in t["cards"]:
            assert c["answer_type"] in ANSWER_TYPES, c["id"]
            assert c["secondary_text"], c["id"]
            d = [_norm(x) for x in c["distractors"]]
            assert len(d) == 3 and len(set(d)) == 3, c["id"]
            assert _norm(c["translation"]) not in d, c["id"]
            assert _norm(c["text"]) not in fronts, c["id"]                # один факт — одна карточка, без дублей
            fronts.add(_norm(c["text"]))
            for kp in c.get("key_points") or []:
                assert kp["text"] and isinstance(kp["variants"], list)


def test_every_flash_change_has_a_card_and_unverified_is_marked(deck):
    change_ids = {ch["id"] for ch in deck["changes"]}
    covered = {c["change"] for t in deck["topics"] for c in t["cards"] if c.get("change")}
    assert covered == change_ids                                        # каждое изменение ⚡ — хотя бы одна карточка
    for t in deck["topics"]:
        for c in t["cards"]:
            if "❓" in c["flags"]:
                assert "❓" in c["translation"], c["id"]                  # непроверенное помечено прямо в ответе
            if c.get("change"):
                assert "⚡" in c["flags"]
        for p in t["pretest"]:
            assert len(p["wrong"]) == 3 and p["correct"] not in p["wrong"]
            assert p["change"] is None or p["change"] in change_ids


def test_pretest_answer_not_given_away_by_length(deck):
    """Верный вариант претеста не должен выделяться длиной: заметно длиннее всех — не больше чем в каждом пятом вопросе."""
    items = [p for t in deck["topics"] for p in t["pretest"]]
    longest = sum(1 for p in items if len(p["correct"]) > 1.15 * max(len(w) for w in p["wrong"]))
    assert longest == 0


def test_seven_day_plan_covers_every_ticket(deck):
    days = [d for d in deck["plan"] if d["tickets"] != "all"]
    assert sorted(n for d in days for n in d["tickets"]) == TICKET_NUMBERS


def test_check_deck_rejects_broken_files():
    with pytest.raises(DeckError):
        check_deck({"format": "something-else"})
    with pytest.raises(DeckError):
        check_deck({"format": "data-grinder-deck", "subject": "x", "deck_id": "x",
                    "topics": [{"key": "a", "title": "A", "cards": []}, {"key": "a", "title": "B", "cards": []}]})
    with pytest.raises(DeckError):
        load_deck("../etc/passwd")


def test_lesson_and_pretest_conversion(deck):
    t = deck["topics"][9]                                               # билет 10, Конституционный Суд
    lesson = topic_lesson(t)
    assert len(lesson["screens"]) >= 3 and lesson["screens"][0]["say"].startswith("Билет 10.")
    assert len(lesson["check"]) == len(t["pretest"])
    for p, chk in zip(t["pretest"], lesson["check"]):
        assert chk["options"][chk["answer"]] == p["correct"] and sorted(chk["options"]) == sorted([p["correct"], *p["wrong"]])
        assert pretest_check(p) == chk                                  # порядок вариантов детерминирован
    answers = [topic_lesson(x)["check"][0]["answer"] for x in deck["topics"]]
    assert len(set(answers)) > 1                                        # верный вариант стоит не всегда на одном месте

    result = deck_to_path_result(deck)
    assert len(result["map"]["nodes"]) == 44 and result["intro"]["screens"]
    assert {n["tier"] for n in result["map"]["nodes"]} == {0, 1}
    assert all(e["relation"] in VALID_RELATIONS for e in result["map"]["edges"])


def test_every_topic_gets_a_new_format_pretest(deck):
    """Вопросы колоды проходят тот же фильтр «очевидности», что и сгенерированные: у каждой темы есть предтест."""
    for t in deck["topics"]:
        pt = topic_pretest(t)
        assert pt and len(pt["items"]) == len(t["pretest"]), t["key"]
        for p, item in zip(t["pretest"], pt["items"]):
            assert item["options"][item["answer"]] == p["correct"]
    result = deck_to_path_result(deck)
    assert all(result["packs"][n["key"]]["pretest"] for n in result["map"]["nodes"])


def test_list_decks_finds_the_deck():
    found = {d["id"]: d for d in list_decks()}
    assert found[DECK_ID]["topics"] == 44 and found[DECK_ID]["cards"] >= 250


# --- Импорт ---------------------------------------------------------------------------------------------------

def test_import_builds_course_and_exam_plan_without_ai(deck):
    async def scenario():
        await _cleanup(USER)
        try:
            with patch("app.services.ai_gateway.client.call_deepseek", side_effect=_no_ai):
                async with AsyncSessionLocal() as db:
                    exam_day = date.today() + timedelta(days=7)
                    res = await import_deck(db, USER, deck, exam_date=exam_day)
                assert res["nodes"] == 44 and res["cards"] == sum(len(t["cards"]) for t in deck["topics"])
                assert res["tickets"] == 44 and res["exam_date"] == exam_day.isoformat()

                async with AsyncSessionLocal() as db:
                    # Темы, уроки, вводный урок (платная догенерация вводного урока не нужна)
                    nodes = (await db.execute(select(KnowledgeNode).where(
                        KnowledgeNode.user_id == USER, KnowledgeNode.subject == SUBJECT))).scalars().all()
                    assert sum(1 for n in nodes if n.node_key == INTRO_KEY) == 1
                    topics = [n for n in nodes if n.node_key != INTRO_KEY]
                    assert len(topics) == 44 and all(n.lesson_status == "ready" and n.lesson["check"] for n in topics)
                    edges = (await db.execute(select(func.count(KnowledgeEdge.id)).where(KnowledgeEdge.user_id == USER))).scalar()
                    assert edges == len(deck["links"])
                    src = (await db.execute(select(Source).where(Source.user_id == USER))).scalar_one()
                    assert src.cost_usd == 0.0 and src.nodes_count == 44

                    # Карточки: дистракторы, тезисы, привязка к темам
                    cards = (await db.execute(select(Card).where(
                        Card.user_id == USER, Card.subject == SUBJECT, Card.answer_type != TICKET_ANSWER_TYPE))).scalars().all()
                    assert len(cards) == res["cards"]
                    assert all(c.node_id and c.state == 0 and len(c.distractors) == 3 for c in cards)
                    with_points = sum(1 for t in deck["topics"] for c in t["cards"] if c.get("key_points"))
                    assert sum(1 for c in cards if c.key_points) == with_points > 0

                    # План экзамена: номера билетов как в зачёте, у каждого — тема и письменная карточка с тезисами
                    plan = (await db.execute(select(ExamPlan).where(ExamPlan.user_id == USER))).scalar_one()
                    assert plan.status == "ready" and plan.active and plan.cost_usd == 0.0
                    tickets = (await db.execute(select(ExamTicket).where(ExamTicket.plan_id == plan.id)
                                                .order_by(ExamTicket.order_idx))).scalars().all()
                    assert [t.order_idx for t in tickets] == TICKET_NUMBERS
                    assert all(t.status == "ok" and len(t.node_ids) == 1 and t.card_id for t in tickets)
                    t34 = next(t for t in tickets if t.order_idx == 34)
                    tcard = (await db.execute(select(Card).where(Card.id == t34.card_id))).scalar_one()
                    assert tcard.content_type == "open" and tcard.answer_type == TICKET_ANSWER_TYPE
                    assert tcard.secondary_text == "Билет 34" and tcard.key_points and tcard.translation.startswith("• ")

                    ov = await exam_overview(db, USER, SUBJECT)
                    assert ov["status"] == "ready" and ov["tickets"]["total"] == 44 and ov["tickets"]["ok"] == 44
                    assert ov["readiness"]["percent"] == 0 and ov["nodes"]["required"] == 44

                    # Путь: первым шагом — вводный урок из колоды
                    step = await next_path_step(db, USER, SUBJECT, [])
                    assert step["type"] == "intro"
                    state = await get_path_state(db, USER, SUBJECT)
                    assert all(n["status"] == "open" for n in state["nodes"])       # все темы доступны сразу

                    # Тема пройдена и выучена → билет попадает в симулятор, ответ проверяется по тезисам
                    await complete_lesson(db, USER, t34.node_ids[0], 1)
                    for c in (await db.execute(select(Card).where(Card.node_id == t34.node_ids[0]))).scalars().all():
                        c.state, c.next_review = 2, utc_now() + timedelta(days=5)
                        db.add(ReviewLog(card_id=c.id, user_id=USER, rating=3, review_time=utc_now(), state=0))
                    await db.commit()
                    draw = await simulator_draw(db, USER, SUBJECT)
                    assert draw["n"] == 34 and draw["points"] == len(deck["topics"][28]["outline"])
                    answer = ("Прокуратура — единая и централизованная система органов во главе с Генеральным прокурором. "
                              "Надзор за точным и единообразным исполнением законов, ст. 125 Конституции.")
                    check = await simulator_check(db, USER, draw["ticket_id"], answer)
                    assert check["matched"] >= 2 and 0 < check["percent"] < 100 and check["missed"]
                    ov = await exam_overview(db, USER, SUBJECT)
                    assert ov["tickets"]["ready"] == 1
                    tcard.state, tcard.stability = 2, 30.0                        # билет закреплён надолго
                    await db.commit()
                    ov = await exam_overview(db, USER, SUBJECT)
                    assert ov["readiness"]["percent"] == round(100 / 44) and ov["tickets"]["strong"] == 1

                async with AsyncSessionLocal() as db:
                    spent = (await db.execute(select(func.count(AiTelemetryLog.id)).where(AiTelemetryLog.user_id == USER))).scalar()
                    assert spent == 0
        finally:
            await _cleanup(USER)

    asyncio.run(scenario())


def test_reimport_keeps_progress_of_matching_cards(deck):
    import copy
    from app.database.models import NodeProgress

    async def scenario():
        await _cleanup(USER)
        try:
            async with AsyncSessionLocal() as db:
                await import_deck(db, USER, deck, with_exam=False)
            t0 = deck["topics"][0]
            keep_text, drop_text = t0["cards"][0]["text"], t0["cards"][1]["text"]
            async with AsyncSessionLocal() as db:
                card = (await db.execute(select(Card).where(Card.user_id == USER, Card.text == keep_text))).scalars().first()
                card.stability, card.difficulty, card.state, card.lapses = 12.5, 6.1, 2, 1
                card.last_review, card.next_review, card.is_anchored = utc_now(), utc_now() + timedelta(days=12), True
                card.marks = ["star"]
                db.add(ReviewLog(card_id=card.id, user_id=USER, rating=3, review_time=utc_now()))
                node = (await db.execute(select(KnowledgeNode).where(
                    KnowledgeNode.user_id == USER, KnowledgeNode.name == t0["title"][:120]))).scalar_one()
                db.add(NodeProgress(user_id=USER, node_id=node.id, lesson_done=True, checkpoint_score=2, lesson_done_at=utc_now()))
                await db.commit()

            v2 = copy.deepcopy(deck)
            cards = v2["topics"][0]["cards"]
            cards[0]["text"] = keep_text.upper().rstrip("?.") + " ?"        # регистр и знаки — та же карточка
            cards.pop(1)
            cards.append({**copy.deepcopy(t0["cards"][2]), "text": "Совершенно новый вопрос колоды?"})
            async with AsyncSessionLocal() as db:
                res = await import_deck(db, USER, v2, replace=True, with_exam=False)
            assert res["carried"]["removed"] >= 1 and res["carried"]["lessons"] == 1

            async with AsyncSessionLocal() as db:
                kept = (await db.execute(select(Card).where(Card.user_id == USER, Card.text == cards[0]["text"]))).scalar_one()
                assert (kept.stability, kept.difficulty, kept.state, kept.lapses) == (12.5, 6.1, 2, 1)
                assert kept.is_anchored and kept.marks == ["star"]
                assert kept.last_review is not None and kept.next_review > utc_now() + timedelta(days=10)
                logs = (await db.execute(select(func.count(ReviewLog.id)).where(ReviewLog.card_id == kept.id))).scalar()
                assert logs == 1
                fresh = (await db.execute(select(Card).where(Card.user_id == USER, Card.text == "Совершенно новый вопрос колоды?"))).scalar_one()
                assert fresh.state == 0 and fresh.last_review is None and not fresh.is_anchored
                gone = (await db.execute(select(func.count(Card.id)).where(Card.user_id == USER, Card.text == drop_text))).scalar()
                assert gone == 0
                total = (await db.execute(select(func.count(Card.id)).where(Card.user_id == USER))).scalar()
                assert total == sum(len(t["cards"]) for t in v2["topics"])
                done = (await db.execute(select(NodeProgress).join(KnowledgeNode, KnowledgeNode.id == NodeProgress.node_id).where(
                    NodeProgress.user_id == USER, KnowledgeNode.name == t0["title"][:120]))).scalar_one()
                assert done.lesson_done and done.checkpoint_score == 2
        finally:
            await _cleanup(USER)

    asyncio.run(scenario())


def test_reimport_needs_replace_and_keeps_one_active_plan(deck):
    async def scenario():
        await _cleanup(USER)
        try:
            async with AsyncSessionLocal() as db:
                await import_deck(db, USER, deck)
            async with AsyncSessionLocal() as db:
                with pytest.raises(DeckAlreadyImported):
                    await import_deck(db, USER, deck)
            async with AsyncSessionLocal() as db:
                res = await import_deck(db, USER, deck, replace=True, with_exam=True)
                assert res["replaced"] is True
            async with AsyncSessionLocal() as db:
                nodes = (await db.execute(select(func.count(KnowledgeNode.id)).where(
                    KnowledgeNode.user_id == USER, KnowledgeNode.node_key != INTRO_KEY))).scalar()
                assert nodes == 44
                plans = (await db.execute(select(ExamPlan).where(ExamPlan.user_id == USER))).scalars().all()
                assert len(plans) == 2 and sum(1 for p in plans if p.active) == 1
                ticket_cards = (await db.execute(select(func.count(Card.id)).where(
                    Card.user_id == USER, Card.answer_type == TICKET_ANSWER_TYPE))).scalar()
                assert ticket_cards == 44                                   # неначатые карточки старого плана удалены
                plain = (await db.execute(select(func.count(Card.id)).where(
                    Card.user_id == USER, Card.answer_type != TICKET_ANSWER_TYPE))).scalar()
                assert plain == sum(len(t["cards"]) for t in deck["topics"])
                default_day = (await db.execute(select(ExamPlan.exam_date).where(
                    ExamPlan.user_id == USER, ExamPlan.active == True))).scalar_one()  # noqa: E712
                assert 6 <= (default_day - date.today()).days <= 8             # по умолчанию — через неделю
        finally:
            await _cleanup(USER)

    asyncio.run(scenario())


def test_api_lists_and_imports_ready_deck():
    from fastapi.testclient import TestClient
    from main import app

    asyncio.run(_cleanup(API_USER))
    try:
        with TestClient(app) as client:
            headers = {"X-User-Id": API_USER}
            r = client.get("/api/decks", headers=headers)
            assert r.status_code == 200 and any(d["id"] == DECK_ID for d in r.json()["decks"])
            assert client.post("/api/decks/no_such_deck/import", json={}, headers=headers).status_code == 404
            assert client.post("/api/decks/Bad.Name/import", json={}, headers=headers).status_code == 404
            past = (date.today() - timedelta(days=1)).isoformat()
            assert client.post(f"/api/decks/{DECK_ID}/import", json={"exam_date": past}, headers=headers).status_code == 422
            day = (date.today() + timedelta(days=6)).isoformat()
            r = client.post(f"/api/decks/{DECK_ID}/import", json={"exam_date": day}, headers=headers)
            assert r.status_code == 200, r.text
            assert r.json()["tickets"] == 44 and r.json()["exam_date"] == day
            r = client.post(f"/api/decks/{DECK_ID}/import", json={}, headers=headers)
            assert r.status_code == 409
            r = client.get(f"/api/exam/{SUBJECT}", headers=headers)
            assert r.status_code == 200 and r.json()["status"] == "ready" and r.json()["tickets"]["total"] == 44
            # Курс из колоды: перед первым уроком не спрашивают «зачем учите» и «что уже знаете»
            node_id = asyncio.run(_first_node_id(API_USER))
            lesson = client.get(f"/api/path/node/{node_id}/lesson", headers=headers).json()
            assert lesson["from_deck"] is True and lesson["learner_context"]["asked"] is True
    finally:
        asyncio.run(_cleanup(API_USER))


async def _first_node_id(user: str) -> int:
    async with AsyncSessionLocal() as db:
        return (await db.execute(select(KnowledgeNode.id).where(
            KnowledgeNode.user_id == user, KnowledgeNode.node_key != INTRO_KEY).order_by(KnowledgeNode.order_idx).limit(1))).scalar_one()


def test_cli_imports_for_user(capsys):
    import scripts.import_deck as cli

    asyncio.run(_cleanup(USER))
    try:
        code = asyncio.run(cli.run(cli.parse_args(["--user", USER, "--deck", DECK_ID, "--exam-date",
                                                   (date.today() + timedelta(days=5)).isoformat()])))
        out = capsys.readouterr().out
        assert code == 0 and "билетов 44" in out and "Затраты на ИИ: 0" in out
        code = asyncio.run(cli.run(cli.parse_args(["--user", USER, "--deck", DECK_ID])))
        assert code == 1                                                     # повтор без --replace не затирает прогресс
        assert asyncio.run(cli.run(cli.parse_args(["--list"]))) == 0
        assert DECK_ID in capsys.readouterr().out
    finally:
        asyncio.run(_cleanup(USER))


def test_offline_trainer_is_self_contained_and_up_to_date():
    import json
    import re

    import scripts.build_trainer as bt
    from app.services.deck_import import DECKS_DIR, load_deck

    deck = load_deck(DECK_ID)
    html = bt.build(deck)
    assert not re.search(r"https?://", html)                                 # ни одного внешнего запроса
    assert "<script src" not in html and "<link" not in html
    m = re.search(r'<script type="application/json" id="deck-data">(.*?)</script>', html, re.S)
    assert m and json.loads(m.group(1)) == deck                               # колода встроена целиком
    assert "__DECK_JSON__" not in html and "__TITLE__" not in html
    committed = (DECKS_DIR / "sudoustroystvo_trainer.html").read_text(encoding="utf-8")
    assert committed == html, "пересоберите: python scripts/build_trainer.py " + DECK_ID
