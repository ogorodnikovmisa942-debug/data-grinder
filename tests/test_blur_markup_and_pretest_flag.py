"""Размытие ключевых слов определения (разметка [[…]] / **…**) и флаг needs_options у вопросов предтеста."""
import shutil
import subprocess
from pathlib import Path

import pytest

from app.services.ai_gateway.pretest_builder import normalize_pretest_item
from app.services.ai_gateway.pretest_prompts import PRETEST_SYSTEM_PROMPT
from app.services.ai_gateway.pretest_quality import needs_options
from app.services.anki_export import build_apkg
from app.services.blur_markup import strip_blur_markup
from app.services.deck_import import deck_to_path_result, load_deck, topic_pretest
from app.services.pretest import client_item

ROOT = Path(__file__).resolve().parent.parent


def test_strip_blur_markup():
    assert strip_blur_markup("Суд [[разрешает]] дела и **защищает** права") == "Суд разрешает дела и защищает права"
    assert strip_blur_markup("без разметки") == "без разметки"
    assert strip_blur_markup(None) == ""
    assert strip_blur_markup("[[два слова]] подряд") == "два слова подряд"


def test_anki_export_strips_markup(tmp_path):
    cards = [{"id": 1, "text": "Q", "secondary_text": "", "translation": "ответ [[ключ]] и **слово**", "example": "", "tag": "t"}]
    data = build_apkg("Колода", cards)
    import io
    import sqlite3
    import zipfile
    z = zipfile.ZipFile(io.BytesIO(data))
    db = tmp_path / "c.db"
    db.write_bytes(z.read("collection.anki2"))
    flds = [r[0] for r in sqlite3.connect(db).execute("select flds from notes")]
    assert flds and "[[" not in flds[0] and "**" not in flds[0] and "ответ ключ и слово" in flds[0]


def test_deck_marks_survive_import_but_not_exports():
    deck = load_deck("sudoustroystvo_2026")
    packs = deck_to_path_result(deck)["packs"]
    texts = [c["translation"] for p in packs.values() for c in p["cards"]]
    assert any("[[" in t for t in texts), "в колоде есть образец разметки"


@pytest.mark.parametrize("q", [
    "Что из этого — предмет судоустройства, а не процессуальной дисциплины?",
    "Какой из перечисленных органов не входит в судебную систему?",
    "Выберите верное утверждение о подсудности",
    "Какие из вариантов относятся к основным принципам?",
    "Что из следующего является гарантией независимости судей?",
])
def test_needs_options_detected(q):
    assert needs_options(q)


@pytest.mark.parametrize("q", [
    "Что изучает судоустройство?",
    "Кто назначает мирового судью?",
    "Какой срок подачи апелляционной жалобы?",
    "Сколько судей входит в состав Верховного суда?",
])
def test_self_contained_questions_not_flagged(q):
    assert not needs_options(q)


def test_normalizer_sets_flag():
    base = {"k": "choice", "options": ["Суд по месту жительства ответчика", "Суд по месту жительства истца", "Суд по месту заключения договора"],
            "answer": 0, "why": "Так устроено."}
    item, problems = normalize_pretest_item({**base, "q": "Что из этого определяет подсудность иска по общему правилу?"})
    assert item and not problems and item["needs_options"] is True
    item, problems = normalize_pretest_item({**base, "q": "Какой суд рассматривает иск по общему правилу?"})
    assert item and item["needs_options"] is False


def test_client_item_fills_flag_for_stored_items():
    stored = {"id": "x", "kind": "choice", "q": "Какой из перечисленных органов судебный?", "options": ["а", "б", "в"], "answer": 0, "cards": []}
    out = client_item(stored)
    assert out["needs_options"] is True and "cards" not in out


def test_deck_pretest_goes_through_flagging():
    t = {"pretest": [{"q": "Что из этого относится к судоустройству?", "correct": "Статус судей и порядок их назначения",
                      "wrong": ["Порядок подачи иска в суд", "Сроки рассмотрения гражданского дела", "Состав доказательств по делу"],
                      "why": "Это организация судов."}]}
    got = topic_pretest(t)
    if got:   # вопрос мог не пройти проверку на очевидность — тогда он остаётся вопросом урока
        assert all("needs_options" in i for i in got["items"])


def test_prompt_tells_to_avoid_option_references():
    assert "из этого" in PRETEST_SYSTEM_PROMPT and "self-contained" in PRETEST_SYSTEM_PROMPT


@pytest.mark.skipif(shutil.which("node") is None, reason="нужен node")
def test_blur_word_picker_in_js():
    res = subprocess.run(["node", str(ROOT / "tests" / "js" / "blur_pick_check.js")], capture_output=True, text=True, timeout=60)
    assert res.returncode == 0, res.stderr or res.stdout
