"""Зачёт по списку вопросов прямо в приложении: колода из «вопрос + ответ» без книги и без ИИ, вид плана, вердикт симулятора."""
import asyncio
from datetime import date, timedelta
from unittest.mock import patch

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import delete, select

from app.database.migrations import run_sqlite_pragma_migrations
from app.database.models import Base, Card, ExamPlan, ExamTicket, KnowledgeNode
from app.database.session import AsyncSessionLocal, engine
from app.services import exam_prep as ep
from app.services.deck_import import check_deck
from app.services.knowledge_path import wipe_subject
from app.services.question_deck import answer_theses, build_question_deck, deck_id_for, short_title

USER = "test_credit_by_questions_user"
SUBJECT = "test_credit_subject"
QA = (
    "Что такое суверенитет?\n"
    "Суверенитет — верховенство государственной власти внутри страны. Независимость государства во внешних отношениях. "
    "Суверенитет неделим и неотчуждаем.\n\n"
    "Функции государства\n- внутренние (экономическая, социальная)\n- внешние (оборона, дипломатия)\n\n"
    "Вопрос без ответа про форму правления"
)
TEXT_FREE = (
    "Что такое суверенитет?\nВерховенство власти внутри страны и независимость вовне.\n\n"
    "Что такое государство?\nОрганизация публичной власти на определённой территории."
)


@pytest.fixture(scope="module", autouse=True)
def _schema():
    async def go():
        async with engine.begin() as conn:
            await conn.run_sync(Base.metadata.create_all)
        await run_sqlite_pragma_migrations(engine)
    asyncio.run(go())


async def _cleanup():
    async with AsyncSessionLocal() as db:
        plan_ids = select(ExamPlan.id).where(ExamPlan.user_id == USER)
        await db.execute(delete(ExamTicket).where(ExamTicket.plan_id.in_(plan_ids)))
        await db.execute(delete(ExamPlan).where(ExamPlan.user_id == USER))
        await wipe_subject(db, USER, SUBJECT)
        await db.commit()


@pytest.fixture()
def clean():
    asyncio.run(_cleanup())
    yield
    asyncio.run(_cleanup())


def _h():
    return {"X-User-Id": USER}


def _payload(text=TEXT_FREE, days=7):
    return {"exam_date": (date.today() + timedelta(days=days)).isoformat(), "text": text}


# --- Чистый сборщик колоды -----------------------------------------------------------------------------------------

def test_theses_from_bullets_keep_the_users_points_and_variants():
    th = answer_theses("- верховенство власти / суверенитет\n- независимость")
    assert [t["text"] for t in th] == ["верховенство власти", "независимость"]
    assert th[0]["variants"] == ["суверенитет"]


def test_theses_from_free_text_split_into_sentences_and_stay_within_the_limit():
    th = answer_theses("Первое предложение достаточно длинное. Второе предложение тоже длинное! Третье, и оно не короче других?")
    assert len(th) == 3
    long_text = " ".join(f"Это предложение номер {i} достаточной длины для тезиса." for i in range(20))
    th = answer_theses(long_text)
    assert len(th) == 8 and all(t["text"] for t in th)
    assert answer_theses("") == [] and len(answer_theses("Одно короткое.")) == 1


def test_abbreviations_do_not_split_a_sentence():
    th = answer_theses("Государство, т.е. организация власти, имеет территорию и население. Оно суверенно и независимо.")
    assert len(th) == 2 and th[0]["text"].startswith("Государство, т.е. организация")


def test_short_title_cuts_on_a_word_and_keeps_short_questions():
    assert short_title("Что такое суверенитет?") == "Что такое суверенитет?"
    long = "Расскажите о " + "очень длинном вопросе " * 10
    t = short_title(long)
    assert len(t) <= 81 and t.endswith("…") and " " not in t[-2:]


def test_builder_makes_topics_cards_and_unanswered_list_for_a_list():
    from app.services.exam_prep import parse_ticket_list
    items = parse_ticket_list(QA, allow_free_text=True)
    assert [it["question"] for it in items][:2] == ["Что такое суверенитет?", "Функции государства"]
    deck = build_question_deck(SUBJECT, items)
    check_deck(deck)                                           # колоду примет import_deck
    assert deck["title"] == "Вопросы" and deck["deck_id"] == deck_id_for(SUBJECT)
    assert [t["n"] for t in deck["topics"]] == [1, 2] and [u["n"] for u in deck["unanswered"]] == [3]
    sov, funcs = deck["topics"]
    assert len(sov["outline"]) == 3 and len(funcs["outline"]) == 2
    qs = [c["text"] for c in sov["cards"]]
    assert qs[0] == "Что такое суверенитет? — пункт 1 из 3" and qs[-1] == "Что такое суверенитет?"
    assert len(sov["cards"]) == 4 and sov["cards"][-1]["translation"].startswith("Суверенитет — верховенство")
    assert funcs["cards"][-1]["translation"].startswith("• внутренние")
    assert sov["label"] == "Вопрос"


def test_builder_makes_unique_titles_and_one_card_for_a_single_thesis():
    items = [{"question": "Один и тот же вопрос? " + "х" * 100 + " а", "answer": "Коротко."},
             {"question": "Один и тот же вопрос? " + "х" * 100 + " б", "answer": "Тоже коротко."}]
    deck = build_question_deck(SUBJECT, items)
    check_deck(deck)
    titles = [t["title"] for t in deck["topics"]]
    assert len(set(t.lower() for t in titles)) == 2
    assert all(len(t["cards"]) == 1 for t in deck["topics"])


# --- Через API ---------------------------------------------------------------------------------------------------

def test_plan_without_a_book_is_ready_at_once_without_ai(clean):
    with patch("app.services.exam_prep.start_matching", side_effect=AssertionError("ИИ не нужен")), \
            TestClient(__import__("main").app) as client:
        r = client.post(f"/api/exam/{SUBJECT}", json=_payload(QA), headers=_h())
        assert r.status_code == 200, r.text
        body = r.json()
        assert body["status"] == "ready" and body["tickets"] == 3 and body["missing"] == 1
        ov = client.get(f"/api/exam/{SUBJECT}", headers=_h()).json()
        assert ov["by_questions"] is True and ov["title"] == "Билеты"
        assert ov["tickets"]["ok"] == 2 and ov["tickets"]["missing"] == 1
        # вопрос без ответа: эталон вписывается обычным способом и вопрос становится рабочим
        missing = next(i for i in ov["items"] if i["status"] == "missing")
        assert client.post(f"/api/exam/ticket/{missing['id']}/answer", json={"answer": "- парламентская\n- президентская"},
                           headers=_h()).status_code == 200
        ov = client.get(f"/api/exam/{SUBJECT}", headers=_h()).json()
        assert ov["tickets"]["ok"] == 3 and ov["tickets"]["missing"] == 0
    async def check():
        async with AsyncSessionLocal() as db:
            cards = (await db.execute(select(Card).where(Card.user_id == USER, Card.subject == SUBJECT))).scalars().all()
            nodes = (await db.execute(select(KnowledgeNode).where(KnowledgeNode.user_id == USER, KnowledgeNode.subject == SUBJECT))).scalars().all()
            tickets = [c for c in cards if c.answer_type == ep.TICKET_ANSWER_TYPE]
            return len(cards), len(nodes), sorted(c.secondary_text for c in tickets)
    n_cards, n_nodes, tag = asyncio.run(check())
    assert n_nodes >= 2 and n_cards >= 2 + 4 + 3 and tag == ["Билет 1", "Билет 2", "Билет 3"]


def test_questions_only_without_a_book_is_rejected_with_a_hint(clean):
    with TestClient(__import__("main").app) as client:
        r = client.post(f"/api/exam/{SUBJECT}", json=_payload("1. Первый вопрос\n2. Второй вопрос"), headers=_h())
        assert r.status_code == 400
        assert "конспект" in r.json()["detail"] and "вместе с ответами" in r.json()["detail"]
        pv = client.post(f"/api/exam/{SUBJECT}/preview", json={"text": "1. Первый вопрос\n2. Второй вопрос"}, headers=_h()).json()
        assert pv["count"] == 2 and pv["needs_book"] is True and pv["without_book"] is False
        pv = client.post(f"/api/exam/{SUBJECT}/preview", json={"text": QA}, headers=_h()).json()
        assert pv["needs_book"] is False and pv["without_book"] is True and pv["with_answers"] == 2


def test_resubmitting_the_list_replaces_the_question_deck_without_a_book(clean):
    with TestClient(__import__("main").app) as client:
        assert client.post(f"/api/exam/{SUBJECT}", json=_payload(TEXT_FREE), headers=_h()).status_code == 200
        r = client.post(f"/api/exam/{SUBJECT}", json=_payload(QA), headers=_h())
        assert r.status_code == 200 and r.json()["by_questions"] is True and r.json()["tickets"] == 3
        ov = client.get(f"/api/exam/{SUBJECT}", headers=_h()).json()
        assert ov["tickets"]["total"] == 3


# --- Добавление вопросов в колоду вопросов -------------------------------------------------------------------------

def _mark_and_age(question_part="суверенитет"):
    async def go():
        async with AsyncSessionLocal() as db:
            cards = (await db.execute(select(Card).where(Card.user_id == USER, Card.subject == SUBJECT))).scalars().all()
            cards = [c for c in cards if c.answer_type != ep.TICKET_ANSWER_TYPE]
            card = next(c for c in cards if question_part in c.text.lower() and c.text.endswith("?"))
            card.stability, card.state = 42.0, 2
            t = (await db.execute(select(ExamTicket).join(ExamPlan, ExamPlan.id == ExamTicket.plan_id)
                                  .where(ExamPlan.user_id == USER, ExamPlan.active == True,  # noqa: E712
                                         ExamTicket.question.ilike(f"%{question_part}%")))).scalars().first()
            t.marks = ["star"]
            await db.commit()
    asyncio.run(go())


def _state():
    async def go():
        async with AsyncSessionLocal() as db:
            cards = (await db.execute(select(Card).where(Card.user_id == USER, Card.subject == SUBJECT))).scalars().all()
            cards = [c for c in cards if c.answer_type != ep.TICKET_ANSWER_TYPE]
            kept = [c.stability for c in cards if "суверенитет" in c.text.lower() and c.text.endswith("?")]
            tickets = (await db.execute(select(ExamTicket).join(ExamPlan, ExamPlan.id == ExamTicket.plan_id)
                                        .where(ExamPlan.user_id == USER, ExamPlan.active == True))).scalars().all()  # noqa: E712
            return kept, {t.question: t.marks for t in tickets}
    return asyncio.run(go())


def test_adding_questions_keeps_progress_marks_and_adds_tickets_without_ai(clean):
    more = "Что такое суверенитет?\nДубликат, не добавится.\n\nЧто такое право?\nСистема общеобязательных норм, охраняемых государством.\n\nЧто такое закон?\nАкт высшей юридической силы."
    with patch("app.services.exam_prep.start_matching", side_effect=AssertionError("ИИ не нужен")), \
            TestClient(__import__("main").app) as client:
        assert client.post(f"/api/exam/{SUBJECT}", json=_payload(QA), headers=_h()).status_code == 200
        _mark_and_age()
        r = client.post(f"/api/exam/{SUBJECT}/tickets", json={"text": more}, headers=_h())
        assert r.status_code == 200, r.text
        assert r.json()["added"] == 2
        ov = client.get(f"/api/exam/{SUBJECT}", headers=_h()).json()
        assert ov["by_questions"] is True and ov["tickets"]["total"] == 5
    kept, marks = _state()
    assert kept and all(s == 42.0 for s in kept)
    assert marks["Что такое суверенитет?"] == ["star"]
    assert "Что такое право?" in marks


def test_free_tier_can_extend_and_resubmit_its_own_question_plan(clean, monkeypatch):
    from app.core.config import settings
    monkeypatch.setattr(settings, "QUOTAS_ENABLED", True)
    with TestClient(__import__("main").app) as client:
        assert client.post(f"/api/exam/{SUBJECT}", json=_payload(TEXT_FREE), headers=_h()).status_code == 200
        r = client.post(f"/api/exam/{SUBJECT}/tickets", json={"text": "Что такое право?\nСистема норм, охраняемых государством.\n\nЧто такое закон?\nАкт высшей силы."}, headers=_h())
        assert r.status_code == 200 and r.json()["added"] == 2
        r = client.post(f"/api/exam/{SUBJECT}", json=_payload(QA), headers=_h())
        assert r.status_code == 200, r.text
