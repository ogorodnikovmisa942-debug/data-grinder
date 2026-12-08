"""Акценты в тексте урока: точные подстроки say, не больше четырёх на экран, без пересечений."""
import json
from pathlib import Path

from app.services import lesson_flow, lesson_paragraphs
from app.services.deck_import import topic_lesson

DECK = Path(__file__).resolve().parent.parent / "data" / "decks" / "sudoustroystvo_2026.json"


def _shown():
    t = json.loads(DECK.read_text(encoding="utf-8"))["topics"][0]
    cards = [{"id": i, "text": c["text"], "translation": c["translation"], "distractors": c.get("distractors")}
             for i, c in enumerate(t["cards"], 1)]
    return lesson_flow.present_lesson(topic_lesson(t), cards, seed="1")["screens"]


def test_accents_are_exact_substrings_without_overlaps():
    screens = _shown()
    assert any(s["accents"] for s in screens)
    for s in screens:
        acc = s["accents"]
        assert len(acc) <= lesson_paragraphs.MAX_ACCENTS
        spans = []
        for a in acc:
            assert a["kind"] in ("term", "key", "number")
            assert a["text"] in s["say"]
            start = s["say"].index(a["text"])
            spans.append((start, start + len(a["text"])))
        spans.sort()
        assert all(spans[i][1] <= spans[i + 1][0] for i in range(len(spans) - 1))
        assert "[[" not in s["say"] and "**" not in s["say"]


def test_topic_screens_get_terms_refs_and_lead_inline():
    screens = _shown()
    by_text = {a["text"]: a["kind"] for s in screens for a in s["accents"]}
    assert by_text.get("Предмет") == "term"
    assert by_text.get("гл. 6 Конституции") == "number"
    last = screens[-1]
    lead = next(l for l in ("Ещё два момента", "Ещё три момента", "И ещё") if last["say"].startswith(l + "."))
    assert {"text": lead, "kind": "term"} in last["accents"]      # связка остаётся в тексте и подсвечивается там же
    assert all("label" not in s for s in screens)


def test_markup_is_stripped_and_accented_first():
    say, acc = lesson_paragraphs.compute_accents("Суд применяет **закон** и [[норму права]] в 1861 году. Подать жалобу можно в течение 10 дней.")
    assert say == "Суд применяет закон и норму права в 1861 году. Подать жалобу можно в течение 10 дней."
    assert acc[:2] == [{"text": "закон", "kind": "key"}, {"text": "норму права", "kind": "key"}]
    assert {"text": "1861 году", "kind": "number"} in acc
    assert {"text": "10 дней", "kind": "number"} in acc


def test_card_key_term_matches_inflected_word_and_limit():
    card = {"id": 1, "text": "Что такое апелляция?", "translation": "Жалоба на [[нерешённое]] дело"}
    say, acc = lesson_paragraphs.compute_accents(
        "Апелляцией обжалуют решения. Ст. 5 и ст. 6 и ст. 7 и ст. 8 и ст. 9 важны. Срок 3 года.", [card])
    assert {"text": "Апелляцией", "kind": "key"} in acc
    assert len(acc) <= 4
    assert all(a["text"] in say for a in acc)
