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
    assert lesson["para"] == 1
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
    assert f == "Сколько судей в коллегии? Три."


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
    assert "Углекислый газ" in lesson["screens"][3]["say"] and "Стома — это устьице" in lesson["screens"][3]["say"]
    assert lesson["screens"][3]["cards"] == [2, 3]
    assert lesson_paragraphs.append_uncovered(lesson, cards)["added_extra"] == 0
