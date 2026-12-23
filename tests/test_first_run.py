"""Первый запуск: проба из готовой колоды, экран загрузки отдельно от «Настроек», новичку не показываем пустое."""
import re
from pathlib import Path

from fastapi.testclient import TestClient

from app.services.deck_import import deck_sample, list_decks, load_deck
from main import app

STATIC = Path(__file__).resolve().parent.parent / "app" / "static"
client = TestClient(app)


def test_every_ready_deck_has_a_guessable_sample():
    for d in list_decks():
        deck = load_deck(d["id"])
        qs = deck_sample(deck)
        assert len(qs) == 3
        for q in qs:
            assert len(set(q["options"])) == 4 and q["why"]
            assert not any(re.search(r"\d", t) for t in [q["question"], *q["options"]])
        correct = {p["correct"] for t in deck["topics"] for p in t.get("pretest") or []}
        assert all(q["options"][q["answer"]] in correct for q in qs)


def test_sample_endpoint_does_not_load_the_deck():
    h = {"X-User-Id": "first_run_user"}
    deck_id = list_decks()[0]["id"]
    assert len(client.get(f"/api/decks/{deck_id}/sample", headers=h).json()["questions"]) == 3
    assert client.get("/api/subjects", headers=h).json() == []
    assert client.get("/api/decks/no_such_deck/sample", headers=h).status_code == 404


def test_upload_lives_on_its_own_screen():
    config = (STATIC / "components" / "screen_config.html").read_text(encoding="utf-8")
    upload = (STATIC / "components" / "screen_upload.html").read_text(encoding="utf-8")
    for dom_id in ("slicing-controls-container", "import-file", "ready-decks-block", "ai-key-card"):
        assert f'id="{dom_id}"' in upload and f'id="{dom_id}"' not in config
    assert 'id="notify-card"' in config and "openMaterialUpload()" in config


def test_hidden_starter_rows_are_really_hidden():
    """.starter-exam задаёт display:flex: без отдельного правила .hidden пустая строка группы видна всем."""
    css = (STATIC / "css" / "main.css").read_text(encoding="utf-8")
    assert ".starter-exam.hidden" in css
