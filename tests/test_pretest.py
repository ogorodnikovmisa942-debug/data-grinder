"""Предтест темы: проверка вопросов на «угадываемость по форме», генерация через типичные ошибки новичков,
журнал попыток, «слишком очевидные» вопросы и сигнал гиперкоррекции для FSRS."""
import asyncio
from datetime import timedelta
from types import SimpleNamespace
from unittest.mock import patch

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import delete, select

from app.core.config import settings
from app.database.models import Card, KnowledgeNode, NodeProgress, Phrase, PretestAttempt, ReviewLog, utc_now
from app.database.session import AsyncSessionLocal
from app.services import pretest as pretest_service
from app.services.ai_gateway import pretest_builder
from app.services.ai_gateway.path_prompts import PATH_BUILDER_SYSTEM_PROMPT
from app.services.ai_gateway.pretest_prompts import PRETEST_SYSTEM_PROMPT
from app.services.ai_gateway.pretest_quality import validate_pretest_item
from app.services.knowledge_path import complete_lesson

USER = "test_pretest_user"
SUBJECT = "test_pretest_subject"
Q_FALL = "Камень и шарик в 10 раз легче него уронили с одной высоты в трубке без воздуха. Что упадёт раньше?"


def choice(q, options, answer):
    return {"kind": "choice", "q": q, "options": options, "answer": answer}


# ---------------------------------------------------------------------------
# 1. Программная проверка вопросов
# ---------------------------------------------------------------------------

def test_validator_accepts_fair_items_of_every_kind():
    assert validate_pretest_item(choice(Q_FALL, ["Камень, он тяжелее", "Оба одновременно", "Шарик, он плотнее"], 1)) == []
    assert validate_pretest_item({"kind": "number", "q": "Примерно какую скорость наберёт тело за 3 секунды падения?",
                                  "answer": 29.4, "tol": 0.2, "min": 0, "max": 100}) == []
    assert validate_pretest_item({"kind": "order", "q": "Расставь от самого быстрого падения в воздухе к самому медленному.",
                                  "items": ["Камень", "Мяч", "Лист бумаги"]}) == []


def test_validator_rejects_right_option_that_is_longest_and_most_detailed():
    problems = validate_pretest_item(choice("Кто рассматривает такой спор?", [
        "Мировой судья", "Прокурор района", "Районный суд (первая инстанция), по месту жительства ответчика, за 2 месяца"], 2))
    assert "верный вариант заметно длиннее остальных" in problems
    assert "верный вариант подробнее остальных" in problems


def test_validator_rejects_right_option_echoing_the_question():
    problems = validate_pretest_item(choice("Какой принцип требует учитывать историю явления?",
                                            ["Принцип историзма", "Принцип системности", "Принцип объективности"], 0))
    assert problems == ["верный вариант повторяет слова вопроса"]
    # Если слово вопроса есть и в неверных вариантах — подсказки нет
    assert validate_pretest_item(choice("Какой суд рассматривает спор о разделе имущества?",
                                        ["Районный суд", "Мировой суд", "Арбитражный суд"], 0)) == []


@pytest.mark.parametrize("options,reason", [
    (["Оба одновременно", "Камень", "Луна"], "неверный вариант слишком короткий рядом с верным"),
    (["Оба одновременно", "Все перечисленные", "Камень тяжелее"], "служебный вариант («все перечисленные», «не знаю»)"),
    (["Оба одновременно", "Инопланетяне решат", "Камень тяжелее"], "шуточный или абсурдный неверный вариант"),
    (["Через 2 секунды", "Сразу же", "Через минуту"], "варианты разного вида: число только в части вариантов"),
])
def test_validator_rejects_absurd_or_mismatched_distractors(options, reason):
    assert reason in validate_pretest_item(choice("Что упадёт раньше?", options, 0))


def test_validator_rejects_test_wise_cues_and_giveaways():
    hedged = validate_pretest_item(choice("Как часто проводится такая проверка?",
                                          ["Как правило, раз в год", "Всегда раз в день", "Никогда не проводится"], 0))
    assert "абсолютные слова только в неверных вариантах" in hedged
    assert "осторожная оговорка только в верном варианте" in hedged
    assert "ответ есть в самом вопросе" in validate_pretest_item(
        {"kind": "number", "q": "Верно ли, что ускорение равно 9,8?", "answer": 9.8, "tol": 0.1, "min": 0, "max": 50})
    assert "ответ вне диапазона шкалы" in validate_pretest_item(
        {"kind": "number", "q": "Сколько дней?", "answer": 120, "tol": 0.1, "min": 0, "max": 100})
    assert "порядок виден по числам в пунктах" in validate_pretest_item(
        {"kind": "order", "q": "Расставь по времени.", "items": ["1990 год", "2000 год", "2010 год"]})
    assert "вопрос требует видеть варианты («выберите…»)" in validate_pretest_item(
        choice("Выберите верное утверждение о падении.", ["Оба одновременно", "Камень раньше", "Шарик раньше"], 0))


# ---------------------------------------------------------------------------
# 2. Нормализация ответа модели и генерация через типичные ошибки
# ---------------------------------------------------------------------------

CARDS = [{"text": "С каким ускорением падают тела без воздуха?", "translation": "С одинаковым, 9,8 м/с²."},
         {"text": "Какую скорость наберёт тело за 3 секунды падения?", "translation": "29,4 м/с."}]
PATH_MAP = {"nodes": [{"key": "padenie", "name": "Свободное падение", "summary": "Как падают тела."}], "edges": []}

GOOD_ITEMS = [
    {"k": "choice", "q": Q_FALL, "options": ["Оба одновременно", "Камень, он тяжелее", "Шарик, он плотнее"], "answer": 0,
     "miss": ["", "Так кажется из-за воздуха.", "Плотность тут ни при чём."], "why": "На деле без воздуха масса не важна.", "cards": [1]},
    {"k": "number", "q": "Примерно какую скорость наберёт тело за 3 секунды падения?", "answer": 29.4, "unit": "м/с",
     "tol": 0.2, "min": 0, "max": 100, "why": "Скорость растёт на 9,8 м/с каждую секунду.", "cards": [2]},
]
BAD_ITEM = {"k": "choice", "q": "Кто рассматривает такой спор?", "answer": 2,
            "options": ["Мировой судья", "Прокурор", "Районный суд (первая инстанция), по месту жительства ответчика, за 2 месяца"]}


def test_normalize_keeps_answer_through_shuffle_and_links_cards():
    got, rejected = pretest_builder.normalize_pretest_nodes({"nodes": [{"key": "padenie", "items": GOOD_ITEMS + [BAD_ITEM]}]},
                                                            ["padenie"], {"padenie": CARDS})
    items = got["padenie"]
    assert [i["kind"] for i in items] == ["choice", "number"]
    c = items[0]
    assert c["options"][c["answer"]] == "Оба одновременно" and c["miss"][c["answer"]] == ""
    assert c["miss"][c["options"].index("Камень, он тяжелее")] == "Так кажется из-за воздуха."
    assert c["cards"] == [CARDS[0]["text"]] and c["id"].startswith("pq_")
    assert items[1]["step"] > 0 and items[1]["unit"] == "м/с"
    assert "верный вариант заметно длиннее остальных" in rejected["padenie"]


class FakePretestLLM:
    def __init__(self, items_by_attempt):
        self.items_by_attempt = items_by_attempt
        self.calls = []

    async def __call__(self, user_prompt, system_instruction=None, **kwargs):
        self.calls.append((user_prompt, system_instruction))
        meta = {"cost_usd": 0.0001, "prompt_tokens": 500, "completion_tokens": 100, "cache_hit_tokens": 0}
        if "TYPE: MISCONCEPTIONS" in user_prompt:
            return {"nodes": [{"key": "padenie", "m": ["Тяжёлое падает быстрее — так подсказывает опыт с пером."]}]}, meta
        n = sum(1 for p, _ in self.calls if "TYPE: PRETEST" in p)
        return {"nodes": [{"key": "padenie", "items": self.items_by_attempt[min(n, len(self.items_by_attempt)) - 1]}]}, meta


def run_build(fake, **kwargs):
    calls = []

    async def call(user_prompt, **kw):
        return await fake(user_prompt, **kw)
    with patch("app.services.ai_gateway.client.call_deepseek", side_effect=call):
        result, report = asyncio.run(pretest_builder.build_pretests(PATH_MAP, {"padenie": CARDS}, ["padenie"], calls, **kwargs))
    return result, report, calls


def test_misconceptions_feed_the_pretest_prompt_with_its_own_cached_system_prompt(monkeypatch):
    monkeypatch.setattr(pretest_builder, "PRETEST_ENABLED", True)
    monkeypatch.setattr(pretest_builder, "MISCONCEPTIONS_ENABLED", True)
    fake = FakePretestLLM([GOOD_ITEMS])
    result, report, calls = run_build(fake)
    kinds = ["MISCONCEPTIONS" if "TYPE: MISCONCEPTIONS" in p else "PRETEST" for p, _ in fake.calls]
    assert kinds == ["MISCONCEPTIONS", "PRETEST"]
    assert "MISCONCEPTIONS:\n- Тяжёлое падает быстрее" in fake.calls[1][0]
    # Свой статичный системный промпт; промпт конвейера книги (кэш) в эти запросы не идёт
    assert all(sys_prompt == PRETEST_SYSTEM_PROMPT for _, sys_prompt in fake.calls)
    assert "{" not in PRETEST_SYSTEM_PROMPT.split("TASK")[0] and PRETEST_SYSTEM_PROMPT not in PATH_BUILDER_SYSTEM_PROMPT
    assert len(result["padenie"]["items"]) == 2 and result["padenie"]["misconceptions"]
    assert report["with_items"] == 1 and len(calls) == 2 and all(c["cost_usd"] > 0 for c in calls)


def test_cached_misconceptions_skip_the_call_and_env_switch_disables_the_step(monkeypatch):
    monkeypatch.setattr(pretest_builder, "PRETEST_ENABLED", True)
    monkeypatch.setattr(pretest_builder, "MISCONCEPTIONS_ENABLED", True)
    fake = FakePretestLLM([GOOD_ITEMS])
    result, _, _ = run_build(fake, misconceptions={"padenie": ["Кэш: тяжёлое падает быстрее."]})
    assert all("TYPE: PRETEST" in p for p, _ in fake.calls) and "Кэш: тяжёлое" in fake.calls[0][0]
    assert result["padenie"]["misconceptions"] == ["Кэш: тяжёлое падает быстрее."]

    monkeypatch.setattr(pretest_builder, "MISCONCEPTIONS_ENABLED", False)
    fake = FakePretestLLM([GOOD_ITEMS])
    run_build(fake)
    assert all("TYPE: PRETEST" in p for p, _ in fake.calls) and "MISCONCEPTIONS:" not in fake.calls[0][0]

    monkeypatch.setattr(pretest_builder, "PRETEST_ENABLED", False)
    fake = FakePretestLLM([GOOD_ITEMS])
    result, report, _ = run_build(fake)
    assert result == {} and fake.calls == [] and report["skipped"]


def test_rejected_items_get_one_retry_with_the_reasons(monkeypatch):
    monkeypatch.setattr(pretest_builder, "PRETEST_ENABLED", True)
    monkeypatch.setattr(pretest_builder, "MISCONCEPTIONS_ENABLED", False)
    fake = FakePretestLLM([[BAD_ITEM], GOOD_ITEMS[:1]])
    result, report, _ = run_build(fake)
    assert len(fake.calls) == 2 and "верный вариант заметно длиннее остальных" in fake.calls[1][0]
    assert [i["kind"] for i in result["padenie"]["items"]] == ["choice"] and report["retried"] == 1


# ---------------------------------------------------------------------------
# 3. Журнал попыток, очевидные вопросы, гиперкоррекция
# ---------------------------------------------------------------------------

def stored_items():
    got, _ = pretest_builder.normalize_pretest_nodes({"nodes": [{"key": "padenie", "items": GOOD_ITEMS}]}, ["padenie"], {"padenie": CARDS})
    return got["padenie"]


async def cleanup():
    async with AsyncSessionLocal() as db:
        node_ids = select(KnowledgeNode.id).where(KnowledgeNode.subject == SUBJECT)
        await db.execute(delete(PretestAttempt).where(PretestAttempt.node_id.in_(node_ids)))
        await db.execute(delete(PretestAttempt).where(PretestAttempt.user_id.like(f"{USER}%")))
        await db.execute(delete(NodeProgress).where(NodeProgress.node_id.in_(node_ids)))
        card_ids = select(Card.id).where(Card.subject == SUBJECT)
        await db.execute(delete(ReviewLog).where(ReviewLog.card_id.in_(card_ids)))
        await db.execute(delete(Card).where(Card.subject == SUBJECT))
        await db.execute(delete(Phrase).where(Phrase.subject == SUBJECT))
        await db.execute(delete(KnowledgeNode).where(KnowledgeNode.subject == SUBJECT))
        await db.commit()


async def make_node(user: str = USER, items=None) -> tuple[int, list[int]]:
    async with AsyncSessionLocal() as db:
        node = KnowledgeNode(user_id=user, subject=SUBJECT, node_key="padenie", name="Свободное падение", tier=0, prereq_keys=[],
                             order_idx=0, lesson={"screens": [{"say": "a", "emo": "talk", "focus": []}] * 3, "check": []},
                             lesson_status="ready", pretest={"items": items if items is not None else stored_items(),
                                                             "misconceptions": ["Тяжёлое падает быстрее."]})
        db.add(node)
        phrase = Phrase(text="Свободное падение", subject=SUBJECT, user_id=user)
        db.add(phrase)
        await db.flush()
        cards = [Card(phrase_id=phrase.id, user_id=user, subject=SUBJECT, text=c["text"], translation=c["translation"],
                      state=0, next_review=utc_now(), node_id=node.id, difficulty=5.5, stability=0.0) for c in CARDS]
        db.add_all(cards)
        await db.commit()
        return node.id, [c.id for c in cards]


@pytest.fixture
def client():
    with patch("app.services.generation_worker.claim_next_pending_job", return_value=None):
        with TestClient(__import__("main").app) as c:
            asyncio.run(cleanup())
            yield c
            asyncio.run(cleanup())


def test_lesson_serves_a_pretest_and_attempts_are_logged_with_server_side_check(client):
    node_id, _ = asyncio.run(make_node())
    h = {"X-User-Id": USER}
    data = client.get(f"/api/path/node/{node_id}/lesson", headers=h).json()
    item = data["pretest"]
    assert item and item["id"].startswith("pq_") and "cards" not in item

    items = {i["id"]: i for i in stored_items()}
    stored = items[item["id"]]
    right = stored["answer"]
    wrong = (right + 1) % len(stored["options"]) if stored["kind"] == "choice" else stored["answer"] * 3
    r = client.post(f"/api/path/node/{node_id}/pretest", headers=h, json={
        "question_id": item["id"], "choice": wrong, "guess": "  камень  раньше ", "confidence": "sure", "time_ms": 5400})
    assert r.status_code == 200 and r.json()["correct"] is False
    r = client.post(f"/api/path/node/{node_id}/pretest", headers=h, json={"question_id": item["id"], "choice": right})
    assert r.json()["correct"] is True

    async def rows():
        async with AsyncSessionLocal() as db:
            return (await db.execute(select(PretestAttempt).where(PretestAttempt.node_id == node_id).order_by(PretestAttempt.id))).scalars().all()
    first, second = asyncio.run(rows())
    assert (first.user_id, first.question_id, first.correct, first.confidence, first.time_ms) == (USER, item["id"], False, "sure", 5400)
    assert first.guess == "камень раньше" and first.choice == wrong and first.kind == stored["kind"]
    assert second.guess is None and second.confidence is None and second.correct is True

    assert client.post(f"/api/path/node/{node_id}/pretest", headers=h, json={"question_id": "pq_unknown", "choice": 0}).status_code == 404
    assert client.post(f"/api/path/node/{node_id}/pretest", headers=h,
                       json={"question_id": item["id"], "choice": 0, "confidence": "maybe"}).status_code == 422
    assert client.post(f"/api/path/node/{node_id}/pretest", headers={"X-User-Id": "someone_else"},
                       json={"question_id": item["id"], "choice": 0}).status_code == 404


def test_check_answer_for_number_and_order():
    items = stored_items()
    number = next(i for i in items if i["kind"] == "number")
    assert pretest_service.check_answer(number, 30) and pretest_service.check_answer(number, 24.0)
    assert not pretest_service.check_answer(number, 20) and not pretest_service.check_answer(number, "abc")
    order = pretest_builder.normalize_pretest_item({"k": "order", "q": "Расставь от быстрого падения к медленному.",
                                                    "items": ["Камень", "Мяч", "Лист бумаги"]})[0]
    right = [order["shown"].index(t) for t in order["items"]]
    assert pretest_service.check_answer(order, right) and not pretest_service.check_answer(order, right[::-1])
    assert not pretest_service.check_answer(order, [9, 9, 9])


def test_obvious_questions_are_flagged_and_exposed_in_admin_stats(client, monkeypatch):
    items = stored_items()
    easy, hard = items[0]["id"], items[1]["id"]

    async def seed():
        node_id, _ = await make_node()
        async with AsyncSessionLocal() as db:
            for u in range(10):
                user = f"{USER}_{u}"
                # 8 из 10 учеников ответили на «лёгкий» вопрос верно с первого раза (80% > 70%)
                db.add(PretestAttempt(user_id=user, node_id=node_id, question_id=easy, kind="choice", choice=0, correct=u < 8,
                                      confidence="sure", created_at=utc_now() - timedelta(minutes=5)))
                # Повтор после урока (верно) не считается: учитывается первая попытка ученика
                db.add(PretestAttempt(user_id=user, node_id=node_id, question_id=hard, kind="number", choice=1, correct=u < 3,
                                      confidence="unsure", created_at=utc_now() - timedelta(minutes=5)))
                db.add(PretestAttempt(user_id=user, node_id=node_id, question_id=hard, kind="number", choice=29, correct=True,
                                      confidence="sure", created_at=utc_now()))
            await db.commit()
        return node_id
    node_id = asyncio.run(seed())

    async def stats(**kw):
        async with AsyncSessionLocal() as db:
            return {s["question_id"]: s for s in await pretest_service.question_stats(db, [easy, hard], **kw)}
    s = asyncio.run(stats())
    assert s[easy]["attempts"] == 10 and s[easy]["correct_rate"] == 0.8 and s[easy]["obvious"] and s[easy]["label"] == "слишком очевидный"
    assert s[hard]["correct_rate"] == 0.3 and not s[hard]["obvious"] and s[hard]["confident_wrong"] == 0
    assert not asyncio.run(stats(min_n=11))[easy]["obvious"]          # мало учеников — судить рано

    # Очевидный вопрос больше не показывается, пока у темы есть другой
    async def shown(user):
        async with AsyncSessionLocal() as db:
            node = (await db.execute(select(KnowledgeNode).where(KnowledgeNode.id == node_id))).scalar_one()
            return (await pretest_service.pretest_payload(db, node, user))["id"]
    assert {asyncio.run(shown(f"viewer_{i}")) for i in range(6)} == {hard}

    monkeypatch.setattr(settings, "ADMIN_TOKEN", "pretest-admin-token")
    assert client.get("/api/admin/pretest/stats").status_code == 403
    data = client.get("/api/admin/pretest/stats", headers={"X-Admin-Token": "pretest-admin-token"}).json()
    row = next(q for q in data["questions"] if q["question_id"] == easy)
    assert row["obvious"] and row["node_name"] == "Свободное падение" and row["question"] == Q_FALL
    assert data["obvious_count"] >= 1


def test_regenerate_replaces_only_obvious_questions_using_cached_misconceptions(client, monkeypatch):
    items = stored_items()
    easy = items[0]["id"]

    async def seed():
        node_id, _ = await make_node()
        async with AsyncSessionLocal() as db:
            for u in range(9):
                db.add(PretestAttempt(user_id=f"{USER}_{u}", node_id=node_id, question_id=easy, kind="choice", choice=0, correct=True,
                                      created_at=utc_now()))
            await db.commit()
        return node_id
    node_id = asyncio.run(seed())
    new_item = {"k": "order", "q": "Расставь от самого быстрого падения в воздухе к самому медленному.",
                "items": ["Камень", "Мяч", "Лист бумаги"], "why": "Решает сопротивление воздуха."}
    fake = FakePretestLLM([[new_item]])
    monkeypatch.setattr(settings, "ADMIN_TOKEN", "pretest-admin-token")

    async def call(user_prompt, **kw):
        return await fake(user_prompt, **kw)
    with patch("app.services.ai_gateway.client.call_deepseek", side_effect=call):
        r = client.post("/api/admin/pretest/regenerate", headers={"X-Admin-Token": "pretest-admin-token"})
    assert r.status_code == 200 and r.json()["replaced"] == 1
    assert all("TYPE: PRETEST" in p for p, _ in fake.calls)            # ошибки новичков взяты из кэша узла
    assert "TOO OBVIOUS" in fake.calls[0][0] and Q_FALL in fake.calls[0][0]

    async def node_pretest():
        async with AsyncSessionLocal() as db:
            return (await db.execute(select(KnowledgeNode).where(KnowledgeNode.id == node_id))).scalar_one().pretest
    pt = asyncio.run(node_pretest())
    assert [i["kind"] for i in pt["items"]] == ["number", "order"] and easy in pt["replaced"]
    assert pt["misconceptions"] == ["Тяжёлое падает быстрее."]


def test_confident_error_flags_linked_cards_and_shortens_only_their_first_interval(client):
    node_id, card_ids = asyncio.run(make_node())
    h = {"X-User-Id": USER}
    choice_item = next(i for i in stored_items() if i["kind"] == "choice")
    wrong = (choice_item["answer"] + 1) % 3
    # Уверенная ошибка в вопросе о первой карточке; на второй вопрос — неуверенная ошибка (флага не даёт)
    client.post(f"/api/path/node/{node_id}/pretest", headers=h, json={"question_id": choice_item["id"], "choice": wrong, "confidence": "sure"})
    number_item = next(i for i in stored_items() if i["kind"] == "number")
    client.post(f"/api/path/node/{node_id}/pretest", headers=h, json={"question_id": number_item["id"], "choice": 1, "confidence": "unsure"})

    async def complete_and_read():
        async with AsyncSessionLocal() as db:
            await complete_lesson(db, USER, node_id, 1)
            await db.commit()
            return {c.id: c.hypercorrection for c in (await db.execute(select(Card).where(Card.node_id == node_id))).scalars().all()}
    flags = asyncio.run(complete_and_read())
    assert flags[card_ids[0]] is True and not flags[card_ids[1]]

    # Обе карточки проходят одинаковый путь: введение (Good) → вспомнил (Good) → первый интервал в днях
    for cid in card_ids:
        for _ in range(2):
            assert client.post("/api/answer", headers=h, json={"card_id": cid, "rating": 3, "response_time": 4000}).status_code == 200

    async def schedule():
        async with AsyncSessionLocal() as db:
            return {c.id: c for c in (await db.execute(select(Card).where(Card.node_id == node_id))).scalars().all()}
    cards = asyncio.run(schedule())
    flagged, plain = cards[card_ids[0]], cards[card_ids[1]]
    assert flagged.state == plain.state == 2
    i_flagged = flagged.next_review - flagged.last_review
    i_plain = plain.next_review - plain.last_review
    assert i_plain == timedelta(days=2)                                   # без флага расписание прежнее
    assert i_flagged == i_plain * pretest_service.HYPERCORRECTION_FACTOR    # с флагом — чуть раньше
    assert not flagged.hypercorrection                                     # поправка однократная


def test_adjust_first_review_touches_only_flagged_first_graduation():
    now = utc_now()
    nxt = now + timedelta(days=4)
    plain = SimpleNamespace(hypercorrection=False)
    assert pretest_service.adjust_first_review(plain, 1, 2, now, nxt) == nxt
    flagged = SimpleNamespace(hypercorrection=True)
    assert pretest_service.adjust_first_review(flagged, 2, 2, now, nxt) == nxt              # не первый интервал
    assert pretest_service.adjust_first_review(flagged, 0, 1, now, now + timedelta(minutes=30)) == now + timedelta(minutes=30)
    assert flagged.hypercorrection
    short = pretest_service.adjust_first_review(flagged, 0, 2, now, nxt)
    assert now < short < nxt and not flagged.hypercorrection
    tiny = SimpleNamespace(hypercorrection=True)
    assert pretest_service.adjust_first_review(tiny, 1, 2, now, now + timedelta(hours=6)) == now + timedelta(hours=6)   # не позже исходного


def test_legacy_course_falls_back_to_the_first_lesson_check(client):
    async def seed():
        node_id, _ = await make_node(items=[])
        async with AsyncSessionLocal() as db:
            node = (await db.execute(select(KnowledgeNode).where(KnowledgeNode.id == node_id))).scalar_one()
            node.pretest = None
            node.lesson = {**node.lesson, "check": [{"q": "Что упадёт раньше в трубке без воздуха?",
                                                      "options": ["Камень", "Оба сразу", "Шарик"], "answer": 1, "why": "Масса не важна."}]}
            await db.commit()
        return node_id
    node_id = asyncio.run(seed())
    item = client.get(f"/api/path/node/{node_id}/lesson", headers={"X-User-Id": USER}).json()["pretest"]
    assert item["legacy"] is True and item["kind"] == "choice"
    r = client.post(f"/api/path/node/{node_id}/pretest", headers={"X-User-Id": USER}, json={"question_id": item["id"], "choice": 1})
    assert r.json()["correct"] is True


def test_saved_path_keeps_the_pretest_of_each_node():
    from app.services.ai_gateway.path_builder import normalize_map
    from app.services.knowledge_path import save_learning_path, wipe_subject
    path_map = normalize_map({"title": "Курс", "domain": "physics", "nodes": [
        {"key": "base", "name": "Основа", "tier": 0, "order": 1}, {"key": "topic", "name": "Тема", "tier": 1, "order": 2}], "edges": []})
    lesson = {"screens": [{"say": "a", "emo": "talk", "focus": []}] * 3, "check": []}
    card = {"text": "Вопрос?", "translation": "Ответ.", "layer": 1, "initial_difficulty_tier": "medium"}
    result = {"map": path_map, "packs": {
        "base": {"lesson": lesson, "cards": [card], "pretest": {"items": stored_items(), "misconceptions": ["Ошибка."]}},
        "topic": {"lesson": lesson, "cards": [{**card, "text": "Другой вопрос?"}]}}, "facts": {}}

    async def scenario():
        async with AsyncSessionLocal() as db:
            await wipe_subject(db, USER, SUBJECT)
            await save_learning_path(db, USER, SUBJECT, result, source_name="Тест")
            await db.commit()
            nodes = {n.node_key: n for n in (await db.execute(select(KnowledgeNode).where(
                KnowledgeNode.user_id == USER, KnowledgeNode.subject == SUBJECT))).scalars().all()}
            assert len(nodes["base"].pretest["items"]) == 2 and nodes["topic"].pretest is None
            await wipe_subject(db, USER, SUBJECT)
            await db.commit()
    asyncio.run(scenario())


def test_pipeline_attaches_pretest_to_packs_and_keeps_book_requests_unchanged(monkeypatch):
    """Полный прогон: предтест идёт отдельными запросами без книги; запросы с книгой и их кэшируемый префикс прежние."""
    from llm_fake import FakeLLM, patched, keys_of
    from app.services.ai_gateway import path_builder as pb
    from app.services.ai_gateway.path_prompts import build_source_block
    monkeypatch.setattr(pretest_builder, "PRETEST_ENABLED", True)
    monkeypatch.setattr(pretest_builder, "MISCONCEPTIONS_ENABLED", True)
    m_raw = {"title": "T", "domain": "physics", "nodes": [
        {"key": "a", "name": "A", "tier": 0, "order": 1}, {"key": "b", "name": "B", "tier": 1, "order": 2}], "edges": []}
    fake = FakeLLM(raw_map=m_raw)
    fake.handlers["MISCONCEPTIONS"] = lambda prompt, f: {"nodes": [{"key": k, "m": [f"Ошибка новичка про {k}."]} for k in keys_of(prompt)]}
    fake.handlers["PRETEST"] = lambda prompt, f: {"nodes": [{"key": k, "items": GOOD_ITEMS} for k in keys_of(prompt)]}
    with patched(fake):
        res = asyncio.run(pb.build_learning_path("КНИГА", "subj"))
    assert all(len(p["pretest"]["items"]) == 2 for p in res["packs"].values())
    assert res["packs"]["a"]["pretest"]["misconceptions"] == ["Ошибка новичка про a."]
    assert res["stats"]["pretest"]["with_items"] == 2
    assert fake.of("MISCONCEPTIONS") and fake.of("PRETEST")
    assert not any("КНИГА" in p for p in fake.of("PRETEST") + fake.of("MISCONCEPTIONS"))
    prefix = build_source_block("КНИГА")
    assert all(p.startswith(prefix) for p in fake.of("MAP") + fake.of("CARDS"))
