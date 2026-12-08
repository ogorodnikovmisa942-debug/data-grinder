"""
Урок как серия вопросов и карточки из понимания:
- валидатор «воды» и деление/сжатие текста урока без ИИ;
- действие экрана (выбрать / вписать / подумать) и обратная совместимость старых уроков;
- детерминированное назначение варианта подачи текста и сводка эксперимента;
- промпт урока: запрет «воды», контраст, строка LEARNER в хвосте запроса (системный промпт статичен);
- API: контекст ученика, журнал чтения, флаги «ошибся / удивило», переписать / отклонить карточку, своя аналогия.
"""
import asyncio
from collections import Counter
from unittest.mock import AsyncMock, patch

import pytest
from sqlalchemy import delete, select

from app.core.config import settings
from app.database.models import AiTelemetryLog, Card, GenerationJob, LearnerContext, LearningEvent
from app.database.session import AsyncSessionLocal
from app.services import lesson_flow
from app.services.ai_gateway import lesson_style
from app.services.ai_gateway import path_builder as pb
from app.services.ai_gateway import path_prompts as pp
from app.services.ai_gateway.path_builder import normalize_map

USER = "test_lesson_understanding_user"
SUBJECT = "test_lu_subject"


# ---------------------------------------------------------------------------
# Валидатор «воды», деление и сжатие
# ---------------------------------------------------------------------------

def test_filler_validator_finds_intros_and_polite_phrases():
    text = "Давай разберёмся. Итак, сила меняет скорость тела. Сегодня мы поговорим о массе. Это очень важно понимать!"
    found = lesson_style.find_filler(text)
    assert "давай разберёмся" in found and "сегодня мы поговорим" in found and any(f.startswith("итак") for f in found)
    assert any("важно понимать" in f for f in found)
    for clean in ("Луна обходит Землю за 27,3 суток.", "Масса и вес путают — расходятся тут: вес зависит от планеты.",
                  "Давление растёт с глубиной.", "Вы выбрали «28 суток» — но это синодический месяц."):
        assert lesson_style.find_filler(clean) == [], clean


def test_strip_filler_drops_intro_sentences_and_keeps_facts_and_grammar():
    out = lesson_style.strip_filler("Давай разберёмся. Итак, сила меняет скорость тела. Сегодня мы поговорим о массе.")
    assert out == "Сила меняет скорость тела."
    assert lesson_style.strip_filler("Давай разберёмся, почему тележку труднее сдвинуть.").startswith("Почему тележку")
    # Вырезать заход из середины фразы нельзя: грамматика сломается. Такую фразу ловит валидатор, а текст остаётся
    kept = "Представь себе тележку: пустую толкнуть легко."
    assert lesson_style.strip_filler(kept) == kept and lesson_style.has_filler(kept)
    # Текст целиком из «воды» не превращается в пустоту
    assert lesson_style.strip_filler("Давай разберёмся!") == "Давай разберёмся!"


def test_validate_lesson_text_reports_screens_with_filler():
    lesson = {"screens": [{"say": "Луна обходит Землю за 27,3 суток."},
                          {"say": "Итак, теперь главное.", "ask": {"q": "Давай посмотрим: что быстрее?"}}]}
    problems = lesson_style.validate_lesson_text(lesson)
    assert [p["screen"] for p in problems] == [1] and len(problems[0]["phrases"]) == 2


def test_long_screen_is_split_into_one_idea_chunks_without_cutting_words():
    sentence = "Импульс тела равен произведению его массы на скорость и направлен так же, как скорость."
    text = " ".join([sentence] * 4)                    # ~56 слов
    chunks = lesson_style.split_long_text(text)
    assert len(chunks) >= 2 and all(lesson_style.word_count(c) <= lesson_style.MAX_SAY_WORDS for c in chunks)
    assert " ".join(chunks) == text
    assert lesson_style.split_long_text("Короткая реплика.") == ["Короткая реплика."]


def test_compressor_halves_text_without_intros_and_keeps_the_card_fact():
    text = ("Смотри: ты толкаешь пустую тележку, а потом полную. Почему вторую сдвинуть труднее? "
            "Потому что масса больше, а ускорение при той же силе меньше — это второй закон Ньютона. "
            "Кстати, это всем знакомо по магазину.")
    protect = set(lesson_style._stems("ускорение масса"))
    out = lesson_style.compress_text(text, 0.5, protect)
    assert lesson_style.word_count(out) <= 0.55 * lesson_style.word_count(text)
    assert "ускорение" in out and "?" not in out and not out.lower().startswith("смотри")


# ---------------------------------------------------------------------------
# Действие экрана и старые уроки
# ---------------------------------------------------------------------------

def test_normalize_ask_choose_type_think_and_invalid():
    a = lesson_flow.normalize_ask({"q": "Какая разгонится быстрее?", "options": ["Пустая", "Гружёная", "Одинаково"], "answer": 0,
                                   "why_not": ["", "Но у неё больше масса", "ускорение зависит от массы"]}, seed="x")
    assert a["kind"] == "choose" and a["options"][a["answer"]] == "Пустая"
    assert a == lesson_flow.normalize_ask({"q": "Какая разгонится быстрее?", "options": ["Пустая", "Гружёная", "Одинаково"],
                                           "answer": 0, "why_not": ["", "Но у неё больше масса", "ускорение зависит от массы"]}, seed="x")
    wrong = a["options"].index("Гружёная")
    assert a["why_not"][wrong] == "у неё больше масса" and a["why_not"][a["answer"]] == ""
    t = lesson_flow.normalize_ask({"q": "Ускорение = сила / ___", "type": "масса"})
    assert t["kind"] == "type" and t["answer"] == "масса"
    assert lesson_flow.normalize_ask({"q": "Почему Луна повёрнута к нам одной стороной?"})["kind"] == "think"
    assert lesson_flow.normalize_ask({"q": "", "options": ["a", "b"], "answer": 0}) is None
    assert lesson_flow.normalize_ask({"q": "?", "options": ["a", "a"], "answer": 0}) is None          # повтор варианта
    assert lesson_flow.normalize_ask({"q": "?", "options": ["a", "b"], "answer": 5}) is None
    assert lesson_flow.normalize_ask({"q": "?", "type": "слишком длинный ответ из многих слов"}) is None


def test_model_lesson_with_actions_is_normalized_and_filler_is_stripped():
    raw = {"screens": [
        {"ask": {"q": "Какая тележка разгонится быстрее?", "options": ["Пустая", "Гружёная", "Одинаково"], "answer": 0,
                 "why_not": ["", "масса больше", "ускорение зависит от массы"]},
         "say": "Давай разберёмся. Чем больше масса, тем меньше ускорение.", "emo": "surprised"},
        ["Итак, масса и вес — не одно и то же.", "think"],
        {"ask": {"q": "Ускорение равно силе, делённой на ___.", "type": "массу"}, "say": "Это второй закон Ньютона.", "emo": "think"},
    ], "check": []}
    lesson = pb._normalize_lesson(raw, set())
    assert lesson["screens"][0]["say"] == "Чем больше масса, тем меньше ускорение."
    assert lesson["screens"][0]["ask"]["kind"] == "choose" and lesson["screens"][2]["ask"]["kind"] == "type"
    assert lesson["screens"][1]["say"].startswith("Масса и вес") and "ask" not in lesson["screens"][1]
    assert lesson_style.validate_lesson_text(lesson) == []


CARDS = [
    {"id": 101, "text": "За сколько суток Луна обходит Землю?", "translation": "27,3 суток.",
     "distractors": ["28 суток.", "30 суток.", "24 часа."]},
    {"id": 102, "text": "Как называется вращение Луны, при котором она повёрнута к Земле одной стороной?",
     "translation": "Синхронное вращение.", "distractors": None},
]
OLD_LESSON = {"screens": [
    {"say": "Почему Луна всегда повёрнута к нам одной стороной?", "emo": "surprised", "focus": []},
    {"say": "Она поворачивается вокруг оси за то же время, за которое обходит Землю.", "emo": "talk", "focus": []},
    {"say": "Полный оборот вокруг Земли Луна делает за 27,3 суток.", "emo": "talk", "focus": []},
    {"say": "Такое вращение называют синхронное вращение.", "emo": "happy", "focus": []},
], "check": [{"q": "Что увидит наблюдатель?", "options": ["Одну сторону", "Обе стороны", "Ничего"], "answer": 0, "why": "Синхронно."}]}


def test_old_lesson_gets_actions_heuristically_and_links_screens_to_cards():
    out = lesson_flow.present_lesson(OLD_LESSON, CARDS, "instant", seed="7")
    assert OLD_LESSON["screens"][0].get("ask") is None                     # исходный урок не меняется
    screens = out["screens"]
    assert out["format"] == 2 and out["check"] == OLD_LESSON["check"]
    # «Крючок» + следующий экран → «подумайте → ответ»
    assert screens[0]["ask"]["kind"] == "think" and screens[0]["ask"]["q"].startswith("Почему Луна")
    assert screens[0]["say"].startswith("Она поворачивается")
    # Экран с коротким ответом карточки → пропуск с вариантами из дистракторов карточки
    cloze = screens[1]["ask"]
    assert cloze["kind"] == "choose" and "___" in cloze["q"] and cloze["options"][cloze["answer"]] == "27,3 суток"
    assert set(cloze["options"]) == {"27,3 суток", "28 суток", "30 суток"} and screens[1]["cards"] == [101]
    # Без дистракторов — вписать слово, если ответ короткий
    assert screens[2]["ask"]["kind"] == "type" and screens[2]["ask"]["answer"] == "Синхронное вращение"
    assert 102 in screens[2]["cards"]
    # Детерминированно: тот же урок — те же варианты
    assert lesson_flow.present_lesson(OLD_LESSON, CARDS, "instant", seed="7") == out


def test_old_trivial_lesson_still_renders_unchanged_and_intro_is_not_converted():
    trivial = {"screens": [{"say": "a", "emo": "talk", "focus": []}] * 3, "check": []}
    out = lesson_flow.present_lesson(trivial, [{"id": 1, "translation": "Ответ.", "distractors": ["Б.", "В."]}], "instant")
    assert [s["say"] for s in out["screens"]] == ["a", "a", "a"] and all("ask" not in s for s in out["screens"])
    intro = {"screens": [{"say": "Курс из 6 основ. Начнём с первой темы?", "emo": "talk"}, {"say": "Сначала основы.", "emo": "talk"}],
             "check": []}
    assert all("ask" not in s for s in lesson_flow.present_lesson(intro, [], "instant", convert=False)["screens"])
    assert lesson_flow.present_lesson(None, CARDS) is None
    # Экран в старой краткой форме (строка) тоже не ломает показ
    assert lesson_flow.present_lesson({"screens": ["Просто текст."], "check": []}, [])["screens"][0]["say"] == "Просто текст."


def test_compressed_variant_is_shorter_and_long_screens_are_split():
    wordy = {"screens": [
        {"say": "Итак, смотри: Луна обходит Землю за 27,3 суток. Кстати, это всем известно. Интересно, правда? "
                "Об этом писали ещё древние астрономы, и это очень красиво.", "emo": "talk"},
        {"say": " ".join(["Луна светит отражённым солнечным светом и не излучает собственного видимого света вовсе."] * 4), "emo": "talk"},
    ], "check": []}
    full = lesson_flow.present_lesson(wordy, CARDS, "instant")
    short = lesson_flow.present_lesson(wordy, CARDS, "compressed")
    assert lesson_flow.lesson_words(short) <= 0.6 * lesson_flow.lesson_words(full)
    assert "27,3" in " ".join(s["say"] + (s.get("ask") or {}).get("q", "") for s in short["screens"])
    assert len(full["screens"]) >= 3                                     # длинный экран разделён по фразам


# ---------------------------------------------------------------------------
# Вариант подачи текста и сводка
# ---------------------------------------------------------------------------

def test_variant_assignment_is_deterministic_and_balanced():
    assert lesson_flow.assign_variant("u1", 5, mode="off") == "instant"
    by_user = [lesson_flow.assign_variant(f"user{i}", 1, mode="user") for i in range(300)]
    assert by_user == [lesson_flow.assign_variant(f"user{i}", 99, mode="user") for i in range(300)]   # за пользователем
    counts = Counter(by_user)
    assert set(counts) == set(lesson_flow.VARIANTS) and min(counts.values()) > 60
    per_lesson = {lesson_flow.assign_variant("same", n, mode="lesson") for n in range(30)}
    assert per_lesson == set(lesson_flow.VARIANTS)                                                   # за уроком
    assert lesson_flow.assign_variant("same", 3, mode="lesson") == lesson_flow.assign_variant("same", 3, mode="lesson")


def test_experiment_summary_counts_completion_reading_and_skips():
    ev = [
        {"user_id": "a", "node_id": 1, "kind": "open", "variant": "typing"},
        {"user_id": "a", "node_id": 1, "kind": "screen", "variant": "typing", "duration_ms": 6000, "words": 20},
        {"user_id": "a", "node_id": 1, "kind": "typing_skip", "variant": "typing"},
        {"user_id": "a", "node_id": 1, "kind": "complete", "variant": "typing"},
        {"user_id": "b", "node_id": 2, "kind": "open", "variant": "compressed"},
        {"user_id": "b", "node_id": 2, "kind": "screen", "variant": "compressed", "duration_ms": 1000, "words": 20},
        {"user_id": "b", "node_id": 2, "kind": "skip", "variant": "compressed"},
        {"user_id": "b", "node_id": 2, "kind": "answer", "variant": "compressed", "payload": {"correct": True}},
        {"user_id": "b", "node_id": 2, "kind": "close", "variant": "compressed"},
        {"user_id": "b", "node_id": None, "kind": "card_reject", "variant": None},
    ]
    s = lesson_flow.experiment_summary(ev)
    t, c = s["variants"]["typing"], s["variants"]["compressed"]
    assert t["completion_rate"] == 1.0 and t["typing_skips"] == 1 and t["median_ms_per_word"] == 300 and t["skim_share"] == 0
    assert c["completion_rate"] == 0 and c["abandoned"] == 1 and c["skim_share"] == 1.0 and c["answer_accuracy"] == 1.0
    assert s["variants"]["instant"]["lessons_opened"] == 0 and s["actions"]["card_reject"] == 1


# ---------------------------------------------------------------------------
# Промпт
# ---------------------------------------------------------------------------

def test_lesson_prompt_bans_filler_asks_for_contrast_and_actions_and_stays_static():
    sp = pp.PATH_BUILDER_SYSTEM_PROMPT
    for marker in ('TASK "LESSON"', "ALIGNMENT LAW", "ceil(N/3)+2 screens", "at most 30 words", "H4. STYLE", "NO FILLER",
                   "давай разберёмся", "X и Y путают — расходятся тут", "Вы выбрали X — но", '"why_not"', "LEARNER line",
                   "NO AVERAGE EXAMPLE"):
        assert marker in sp, marker
    assert "{" not in sp.split("PART A")[0] and "LEARNER: learns" not in sp
    for rule in ("Minimum Information Principle", "Absolute Prohibition of Lists & Enumerations", "Zero-Spoiler Law",
                 "No binary Yes/No cards", "Anti-giveaway", "B3. DISTRACTORS"):
        assert rule in sp
    task = pp.build_lessons_task("### n1 | Тема | tier 0", "notes", {"goal": "экзамен в июне", "known": "школьная физика"})
    assert "LEARNER: learns it for: экзамен в июне; already knows: школьная физика" in task and "SOURCE TYPE: notes" in task
    assert "LEARNER" not in pp.build_lessons_task("x") and "LEARNER" not in pp.build_lessons_task("x", None, {"goal": " ", "known": ""})


def test_coverage_counts_answers_given_in_actions():
    from app.services.ai_gateway import coverage
    lesson = {"screens": [{"say": "Это второй закон.", "ask": {"kind": "type", "q": "Ускорение = сила / ___", "answer": "масса"}}]}
    assert "масса" in coverage.lesson_text(lesson)


# ---------------------------------------------------------------------------
# API
# ---------------------------------------------------------------------------

def _card(text, translation, distractors=None):
    return {"text": text, "secondary_text": "Тест | Луна", "translation": translation, "example": "", "initial_difficulty_tier": "medium",
            "layer": 0, "answer_type": "term", "distractors": distractors}


def _fake_result():
    path_map = normalize_map({"title": "Луна", "domain": "physics", "nodes": [
        {"key": "luna", "name": "Луна", "tier": 0, "order": 1},
        {"key": "orbit", "name": "Орбита", "tier": 1, "order": 2},
    ], "edges": []})
    packs = {
        "luna": {"lesson": OLD_LESSON, "cards": [
            _card(CARDS[0]["text"], CARDS[0]["translation"], CARDS[0]["distractors"]),
            _card(CARDS[1]["text"], CARDS[1]["translation"]),
            _card("Чем светит Луна?", "Отражённым солнечным светом."),
        ]},
        "orbit": {"lesson": OLD_LESSON, "cards": [_card("Что такое орбита?", "Путь тела вокруг другого тела.")]},
    }
    return {"map": path_map, "packs": packs, "facts": {}, "missing_nodes": [], "calls": [], "cost_usd": 0.0}


SEEN_KWARGS: list[dict] = []


async def _fake_build(text, subject, calls=None, course=None, **options):
    SEEN_KWARGS.append(options)
    return _fake_result()


async def _cleanup():
    from app.services.knowledge_path import wipe_subject
    async with AsyncSessionLocal() as db:
        await wipe_subject(db, USER, SUBJECT)
        for model in (GenerationJob, AiTelemetryLog, LearningEvent, LearnerContext):
            await db.execute(delete(model).where(model.user_id == USER))
        await db.commit()


async def _build_path(learner: dict | None = None) -> dict:
    from app.services.generation_worker import process_generation_job
    await _cleanup()
    async with AsyncSessionLocal() as db:
        if learner:
            db.add(LearnerContext(user_id=USER, subject=SUBJECT, **learner))
        job = GenerationJob(user_id=USER, subject=SUBJECT, theme="Луна", raw_text="Текст о Луне " * 10, status="processing",
                            source_name="Учебник")
        db.add(job)
        await db.commit()
        job_id = job.id
    with patch("app.services.generation_worker.build_learning_path", side_effect=_fake_build):
        await process_generation_job(job_id, is_offpeak=True)
    from app.database.models import KnowledgeNode
    async with AsyncSessionLocal() as db:
        return {n.node_key: n.id for n in (await db.execute(select(KnowledgeNode).where(KnowledgeNode.user_id == USER))).scalars().all()}


@pytest.fixture()
def client():
    from fastapi.testclient import TestClient
    from main import app
    with patch("app.services.generation_worker.claim_next_pending_job", return_value=None):
        with TestClient(app) as c:                       # lifespan: новые таблицы и колонки
            yield c
    asyncio.run(_cleanup())


def test_learner_context_reaches_lesson_generation(client):
    SEEN_KWARGS.clear()
    asyncio.run(_build_path({"goal": "экзамен", "known": "школьный курс"}))
    assert SEEN_KWARGS[-1].get("learner") == {"goal": "экзамен", "known": "школьный курс"}
    SEEN_KWARGS.clear()
    asyncio.run(_build_path({"goal": None, "known": None, "skipped": True}))
    assert "learner" not in SEEN_KWARGS[-1]


def test_lesson_api_presents_questions_context_events_and_flags(client):
    ids = asyncio.run(_build_path())
    h = {"X-User-Id": USER}
    data = client.get(f"/api/path/node/{ids['luna']}/lesson", headers=h).json()
    assert data["delivery"]["variant"] in lesson_flow.VARIANTS and data["subject"] == SUBJECT
    assert data["learner_context"]["asked"] is False
    screens = data["lesson"]["screens"]
    assert screens[0]["ask"]["kind"] == "think" and screens[1]["ask"]["kind"] == "choose"
    assert len(data["lesson"]["check"]) == 1

    # Контекст ученика: один раз на предмет, можно пропустить
    r = client.put(f"/api/path/{SUBJECT}/learner-context", json={"goal": "  экзамен  в июне ", "known": ""}, headers=h).json()
    assert r["asked"] and r["goal"] == "экзамен в июне" and not r["skipped"]
    assert client.get(f"/api/path/node/{ids['luna']}/lesson", headers=h).json()["learner_context"]["goal"] == "экзамен в июне"
    assert client.put(f"/api/path/{SUBJECT}/learner-context", json={"skip": True}, headers=h).json()["skipped"] is True

    # Журнал чтения: сервер сам пишет open/complete, клиентские complete не принимает
    r = client.post(f"/api/path/node/{ids['luna']}/lesson-events", headers=h, json={"events": [
        {"kind": "screen", "screen": 0, "duration_ms": 4200, "words": 18},
        {"kind": "skip", "screen": 1}, {"kind": "complete"}, {"kind": "bogus"}]}).json()
    assert r["saved"] == 2
    assert client.post(f"/api/path/node/{ids['luna']}/lesson-events", headers={"X-User-Id": "someone_else"},
                       json={"events": []}).status_code == 404

    # Завершение с флагами: карточки экранов с ошибкой и удивлением помечены, чужие id игнорируются
    flagged_id = screens[1]["cards"][0]
    surprised_id = screens[2]["cards"][0]
    r = client.post(f"/api/path/node/{ids['luna']}/complete", headers=h, json={"checkpoint_score": 1, "flags": [
        {"card_id": surprised_id, "reason": "surprised"}, {"card_id": flagged_id, "reason": "erred"},
        {"card_id": flagged_id, "reason": "surprised"}, {"card_id": 999999999, "reason": "erred"}]}).json()
    assert r["flagged"] == 2
    queue = client.get(f"/api/session?subject={SUBJECT}&mode=new&node_id={ids['luna']}", headers=h).json()
    assert [c["id"] for c in queue][:2] == sorted([flagged_id, surprised_id], key=lambda i: [c["id"] for c in queue].index(i))
    assert {queue[0]["lesson_flag"], queue[1]["lesson_flag"]} == {"erred", "surprised"} and queue[2]["lesson_flag"] is None

    async def kinds():
        async with AsyncSessionLocal() as db:
            return Counter(e.kind for e in (await db.execute(select(LearningEvent).where(LearningEvent.user_id == USER))).scalars())
    k = asyncio.run(kinds())
    assert k["open"] == 2 and k["complete"] == 1 and k["screen"] == 1 and k["skip"] == 1 and k["context_saved"] == 1


def test_rewrite_and_reject_card_are_logged_and_reject_suspends_not_deletes(client):
    ids = asyncio.run(_build_path())
    h = {"X-User-Id": USER}
    assert client.post(f"/api/path/node/{ids['luna']}/complete", headers=h, json={"checkpoint_score": 1}).status_code == 200
    queue = client.get(f"/api/session?subject={SUBJECT}&mode=new&node_id={ids['luna']}", headers=h).json()
    first, second = queue[0]["id"], queue[1]["id"]

    r = client.post(f"/api/cards/{first}/rewrite", headers=h, json={"text": "Сколько длится оборот Луны вокруг Земли?",
                                                                    "translation": "Около 27 суток."})
    assert r.status_code == 200 and r.json()["translation"] == "Около 27 суток."
    assert client.post(f"/api/cards/{first}/rewrite", headers={"X-User-Id": "someone_else"},
                       json={"text": "Чужое?", "translation": "Нет."}).status_code == 404
    assert client.post(f"/api/cards/{first}/rewrite", headers=h, json={"text": "", "translation": "x"}).status_code == 422

    assert client.post(f"/api/cards/{second}/reject", headers=h).json()["suspended"] is True
    after = [c["id"] for c in client.get(f"/api/session?subject={SUBJECT}&mode=new&node_id={ids['luna']}", headers=h).json()]
    assert second not in after and first in after

    async def check():
        async with AsyncSessionLocal() as db:
            c1 = (await db.execute(select(Card).where(Card.id == first))).scalar_one()
            c2 = (await db.execute(select(Card).where(Card.id == second))).scalar_one_or_none()
            ev = (await db.execute(select(LearningEvent).where(LearningEvent.user_id == USER,
                                                               LearningEvent.kind.in_(["card_rewrite", "card_reject"])))).scalars().all()
            return c1, c2, ev
    c1, c2, ev = asyncio.run(check())
    assert c1.text == "Сколько длится оборот Луны вокруг Земли?" and c1.distractors is None      # ответ другой — дистракторы сброшены
    assert c2 is not None and c2.is_suspended is True                                             # не удалена
    rewrite = next(e for e in ev if e.kind == "card_rewrite")
    assert rewrite.payload["old"]["translation"] == "27,3 суток." and {e.kind for e in ev} == {"card_rewrite", "card_reject"}

    # Отклонённая карточка не держит тему: путь считает только активные карточки
    from app.services.knowledge_path import get_path_state

    async def total():
        async with AsyncSessionLocal() as db:
            state = await get_path_state(db, USER, SUBJECT)
            return next(n["cards_total"] for n in state["nodes"] if n["key"] == "luna")
    assert asyncio.run(total()) == 2
    assert client.post(f"/api/cards/{second}/restore", headers=h).json()["suspended"] is False
    assert asyncio.run(total()) == 3


def test_own_analogy_is_checked_cheaply_stored_on_cards_and_rate_limited(client, monkeypatch):
    ids = asyncio.run(_build_path())
    h = {"X-User-Id": USER}
    monkeypatch.setattr(settings, "DEEPSEEK_API_KEY", "sk-test")
    monkeypatch.setattr(settings, "ANALOGY_CHECK_ENABLED", True)
    monkeypatch.setattr(settings, "ANALOGY_PER_DAY", 1)
    fake = AsyncMock(return_value=({"breaks": "Давай разберёмся. Карусель крутит мотор, а Луну никто не толкает. Вторая фраза. Третья. Четвёртая."},
                                   {"cost_usd": 0.0001, "prompt_tokens": 120, "completion_tokens": 40, "model_resolved": "deepseek-flash"}))
    with patch("app.services.ai_gateway.client.call_deepseek", fake):
        r = client.post(f"/api/path/node/{ids['luna']}/analogy", headers=h, json={"text": "Луна — как кабинка на карусели"}).json()
        assert r["checked"] is True and r["cards"] == 3
        assert r["breaks"].startswith("Карусель крутит мотор") and "Четвёртая" not in r["breaks"]      # без «воды», 1–3 фразы
        prompt = fake.call_args[0][0]
        assert "ANALOGY: Луна — как кабинка на карусели" in prompt and "27,3 суток" in prompt
        # Лимит в сутки: аналогия сохраняется, но без проверки
        r2 = client.post(f"/api/path/node/{ids['luna']}/analogy", headers=h, json={"text": "Луна — как собака на поводке"}).json()
        assert r2["checked"] is False and r2["note"] and fake.call_count == 1
    monkeypatch.setattr(settings, "ANALOGY_CHECK_ENABLED", False)
    r3 = client.post(f"/api/path/node/{ids['luna']}/analogy", headers=h, json={"text": "Луна — как фонарь"}).json()
    assert r3["checked"] is False and r3["note"] is None

    client.post(f"/api/path/node/{ids['luna']}/complete", headers=h, json={"checkpoint_score": 1})
    queue = client.get(f"/api/session?subject={SUBJECT}&mode=new&node_id={ids['luna']}", headers=h).json()
    assert all(c["user_analogy"]["text"] == "Луна — как фонарь" for c in queue)


def test_admin_lesson_experiment_summary(client, monkeypatch):
    ids = asyncio.run(_build_path())
    monkeypatch.setattr(settings, "ADMIN_TOKEN", "test-admin-token")
    client.get(f"/api/path/node/{ids['luna']}/lesson", headers={"X-User-Id": USER})
    assert client.get("/api/admin/lesson-experiment").status_code == 403
    r = client.get("/api/admin/lesson-experiment", headers={"X-Admin-Token": "test-admin-token"}).json()
    assert set(r["variants"]) == set(lesson_flow.VARIANTS)
    assert sum(v["lessons_opened"] for v in r["variants"].values()) >= 1 and "actions" in r
