"""Уроки колоды связным текстом, покрытие карточек уроком, дописывание непокрытых фактов в уроки от ИИ."""
import json
from pathlib import Path

from app.services import lesson_flow, lesson_paragraphs
from app.services.ai_gateway.lesson_style import split_sentences
from app.services.deck_import import topic_lesson

DECK = Path(__file__).resolve().parent.parent / "data" / "decks" / "sudoustroystvo_2026.json"


def _topic1():
    return json.loads(DECK.read_text(encoding="utf-8"))["topics"][0]


def test_deck_lesson_is_paragraphs():
    t = _topic1()
    lesson = topic_lesson(t)
    screens = lesson["screens"]
    assert lesson["para"] == lesson_paragraphs.LESSON_FORMAT == 2
    assert 3 <= len(screens) <= 6
    for s in screens[1:-1]:
        assert len(split_sentences(s["say"])) >= 2, s["say"]
        assert s["say"][0].isupper() and s["say"].rstrip()[-1] in ".!?"
    assert len(lesson["check"]) == len(t["pretest"][:2])


def test_every_card_is_covered():
    t = _topic1()
    lesson = topic_lesson(t)
    cards = [{"id": c["id"], "text": c["text"], "translation": c["translation"]} for c in t["cards"]]
    for c in cards:
        score, idx = lesson_paragraphs.card_coverage(c, lesson["screens"])
        assert score >= lesson_paragraphs.COVER_MIN, c["id"]
        assert c["id"] in lesson["screens"][idx]["cards"]
    linked = {cid for s in lesson["screens"] for cid in s.get("cards", [])}
    assert linked == {c["id"] for c in cards}


def test_presented_lesson_keeps_paragraphs_and_ask():
    t = _topic1()
    lesson = topic_lesson(t)
    cards = [{"id": i, "text": c["text"], "translation": c["translation"], "distractors": c.get("distractors")}
             for i, c in enumerate(t["cards"], 1)]
    shown = lesson_flow.present_lesson(lesson, cards, seed="1")
    assert len(shown["screens"]) == len(lesson["screens"])        # абзацы не режутся обратно на строки
    assert any(s.get("ask") for s in shown["screens"])
    assert {c["id"] for c in cards} <= {cid for s in shown["screens"] for cid in s["cards"]}


def test_old_lesson_is_detected_and_rebuilt_with_ask_kept():
    old = {"screens": [{"say": "Вступление.", "emo": "talk", "focus": []}] +
           [{"say": f"тезис номер {i} про суды", "emo": "talk", "focus": []} for i in range(1, 10)], "check": []}
    assert lesson_paragraphs.needs_rebuild(old)
    old["screens"][3]["ask"] = {"kind": "think", "q": "Почему?"}
    new = lesson_paragraphs.paragraphize(old)
    assert not lesson_paragraphs.needs_rebuild(new)
    assert len(new["screens"]) <= 4
    assert sum(1 for s in new["screens"] if s.get("ask")) == 1
    assert new["screens"][1]["say"].startswith("Тезис номер 1 про суды. Тезис")


def test_fact_sentence_forms():
    assert lesson_paragraphs.fact_sentence({"text": "Что такое мировой суд?", "translation": "Это суд первой инстанции"}) \
        == "Мировой суд — это суд первой инстанции."
    f = lesson_paragraphs.fact_sentence({"text": "Сколько судей в коллегии?", "translation": "Три"})
    assert f == "Судей в коллегии — три."


def test_ai_lesson_gets_uncovered_cards_appended():
    lesson = {"screens": [{"say": "Фотосинтез идёт в хлоропластах листа.", "emo": "talk", "focus": []},
                          {"say": "Хлорофилл поглощает красный и синий свет.", "emo": "talk", "focus": []},
                          {"say": "Кислород выделяется в атмосферу.", "emo": "happy", "focus": []}], "check": []}
    cards = [{"id": 1, "text": "Где идёт фотосинтез?", "translation": "В хлоропластах"},
             {"id": 2, "text": "Какой газ усваивают растения из воздуха?", "translation": "Углекислый газ"},
             {"id": 3, "text": "Что такое стома?", "translation": "Устьице, отверстие для газообмена"}]
    stat = lesson_paragraphs.append_uncovered(lesson, cards)
    assert stat["covered"] == 1 and stat["added_extra"] == 2
    assert len(lesson["screens"]) == 4
    assert "углекислый газ" in lesson["screens"][3]["say"] and "Стома — это устьице" in lesson["screens"][3]["say"]
    assert lesson["screens"][3]["cards"] == [2, 3]
    assert lesson_paragraphs.append_uncovered(lesson, cards)["added_extra"] == 0


ENUM_ANSWER = ("1) специальные органы; 2) юридические меры воздействия; 3) строго в установленном законом порядке; "
               "4) обязательность решений и госпринуждение; 5) гарантии законности (обжалование, надзор, контроль).")


def _fs(q, a):
    return lesson_paragraphs.fact_sentence({"text": q, "translation": a})


def test_enumeration_card_becomes_statement():
    f = _fs("Какие признаки правоохранительной деятельности?", ENUM_ANSWER)
    assert f.startswith("Признаки правоохранительной деятельности: специальные органы, юридические меры воздействия, ")
    assert f.endswith("гарантии законности (обжалование, надзор, контроль).")
    assert "1)" not in f and ";" not in f and "?" not in f
    assert _fs("Какие пять признаков у правоохранительной деятельности?", ENUM_ANSWER).startswith("Признаки правоохранительной деятельности: ")


def test_fact_forms_are_declarative():
    assert _fs("Кто назначает судей?", "Президент") == "Судей назначает президент."
    assert _fs("Кто ведёт Реестр адвокатов?", "Министерство юстиции") == "Реестр адвокатов ведёт министерство юстиции."
    assert _fs("В какой срок подаётся жалоба?", "В течение месяца") == "Подаётся жалоба — в течение месяца."
    assert _fs("Почему суд независим?", "Так решил законодатель") == "Суд независим, потому что так решил законодатель."
    assert _fs("Почему суд независим?", "Потому что закон так говорит") == "Суд независим: потому что закон так говорит."
    assert _fs("Какой орган надзирает?", "КГК") == "Орган надзирает: КГК."          # аббревиатура остаётся прописной
    assert _fs("Назовите права судьи.", "Рассматривать дела; повышать квалификацию") == "Права судьи: рассматривать дела и повышать квалификацию."
    assert _fs("Можно ли допросить адвоката?", "Нет: тайна") == "Можно допросить адвоката: нет, тайна."


def test_no_question_marks_in_any_deck_fact():
    d = json.loads(DECK.read_text(encoding="utf-8"))
    for t in d["topics"]:
        for c in t["cards"]:
            assert "?" not in _fs(c["text"], c["translation"]), c["text"]


def test_topic1_lesson_has_no_questions_and_no_card_copies():
    t = json.loads(DECK.read_text(encoding="utf-8"))["topics"][1]
    lesson = topic_lesson(t)
    for i, s in enumerate(lesson["screens"]):
        if i > 0:
            assert "?" not in s["say"], s["say"]
    text = " ".join(s["say"] for s in lesson["screens"])
    assert "Ещё важно" not in text
    assert "Чем ведают органы юстиции" not in text
    assert "Органы юстиции в узком смысле ведают" in text           # факт вписан в экран про юстицию, а не вынесен в конец


def test_extra_screen_starts_naturally_when_nothing_is_similar():
    lesson = {"screens": [{"say": "Вступление.", "emo": "talk", "focus": []},
                          {"say": "Фотосинтез идёт в листьях растений.", "emo": "talk", "focus": []},
                          {"say": "Хлорофилл поглощает свет.", "emo": "happy", "focus": []}]}
    cards = [{"id": 1, "text": "Кто основал Рим?", "translation": "Ромул"},
             {"id": 2, "text": "Сколько ног у паука?", "translation": "Восемь"}]
    lesson_paragraphs.ensure_card_coverage(lesson, cards)
    last = lesson["screens"][-1]["say"]
    assert last.startswith("Ещё два момента.") and "?" not in last
    assert lesson_paragraphs.extra_lead(1) == "И ещё."


def test_para1_lesson_is_rebuilt_without_duplicated_facts():
    t = json.loads(DECK.read_text(encoding="utf-8"))["topics"][1]
    cards = [{"id": i, "text": c["text"], "translation": c["translation"]} for i, c in enumerate(t["cards"], 1)]
    new = topic_lesson(t)
    # урок, сохранённый до para 2: те же абзацы + дописки «Вопрос? Ответ.» (в середине и на финальном экране)
    old = json.loads(json.dumps(new))
    old["para"] = 1
    facts = [lesson_paragraphs.legacy_fact_sentence(c) for c in cards[:3]]
    assert all(f.count("?") == 1 for f in facts)
    old["screens"][1]["say"] += " " + facts[0]
    old["screens"].append({"say": "Ещё важно. " + facts[1] + " " + facts[2], "emo": "happy", "focus": [], "cards": [cards[1]["id"], cards[2]["id"]]})
    assert lesson_paragraphs.needs_rebuild(old) and not lesson_paragraphs.needs_rebuild(new)
    rebuilt = lesson_paragraphs.rebuild_lesson(old, cards)
    assert rebuilt["para"] == 2 and not lesson_paragraphs.needs_rebuild(rebuilt)
    text = " ".join(s["say"] for s in rebuilt["screens"])
    assert "?" not in " ".join(s["say"] for s in rebuilt["screens"][1:])
    assert "Ещё важно" not in text and not any(f in text for f in facts)
    assert [s["say"] for s in rebuilt["screens"]] == [s["say"] for s in new["screens"]]
    for c in cards:
        assert lesson_paragraphs.card_coverage(c, rebuilt["screens"])[0] >= lesson_paragraphs.COVER_MIN, c["id"]


def test_accents_still_work_after_prose_facts():
    t = json.loads(DECK.read_text(encoding="utf-8"))["topics"][1]
    cards = [{"id": i, "text": c["text"], "translation": c["translation"]} for i, c in enumerate(t["cards"], 1)]
    screens = topic_lesson(t)["screens"]
    lesson_paragraphs.annotate_accents(screens, cards)
    assert all("accents" in s for s in screens) and any(s["accents"] for s in screens)
