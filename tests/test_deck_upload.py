"""Загрузка своей колоды: JSON, Anki (.apkg), текстовый экспорт; ошибки, лимиты, предпросмотр, замена — без ИИ."""
import asyncio
import io
import json
import sqlite3
import tempfile
import zipfile
from datetime import date, timedelta
from pathlib import Path

import pytest
from sqlalchemy import delete, func, select

from app.database.migrations import run_sqlite_pragma_migrations
from app.database.models import AiTelemetryLog, Base, Card, ExamPlan, ExamTicket, KnowledgeNode
from app.database.session import AsyncSessionLocal, engine
from app.services.deck_import import DeckError, import_deck
from app.services.deck_upload import (
    MAX_CARDS, MAX_UPLOAD_BYTES, TEMPLATE, normalize_deck, parse_upload, strip_html, template_bytes,
)
from app.services.knowledge_path import wipe_subject

USER = "test_deck_upload_user"
API_USER = "test_deck_upload_api_user"
SUBJECTS = ["мини", "биология", "anki тест", "текст", "кириллица"]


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
        for s in SUBJECTS:
            await wipe_subject(db, user, s)
        await db.execute(delete(AiTelemetryLog).where(AiTelemetryLog.user_id == user))
        await db.commit()


def _json(obj) -> bytes:
    return json.dumps(obj, ensure_ascii=False).encode("utf-8")


def _make_apkg(notes, decks=None, extra_files=None, models=None) -> bytes:
    """Крошечный .apkg: zip с collection.anki2 (sqlite со схемой col/notes/cards как у Anki)."""
    decks = decks or {"1": {"name": "Default"}, "2": {"name": "Биология::Клетка"}}
    with tempfile.TemporaryDirectory() as tmp:
        path = Path(tmp) / "c.sqlite"
        conn = sqlite3.connect(path)
        conn.executescript("""
            CREATE TABLE col (id integer primary key, decks text, models text);
            CREATE TABLE notes (id integer primary key, mid integer, flds text, tags text);
            CREATE TABLE cards (id integer primary key, nid integer, did integer);
        """)
        conn.execute("INSERT INTO col VALUES (1, ?, ?)", (json.dumps(decks), json.dumps(models or {})))
        for i, (flds, tags, did, mid) in enumerate(notes, 1):
            conn.execute("INSERT INTO notes VALUES (?,?,?,?)", (i, mid, "\x1f".join(flds), tags))
            conn.execute("INSERT INTO cards VALUES (?,?,?)", (i, i, did))
        conn.commit()
        conn.close()
        buf = io.BytesIO()
        with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as zf:
            zf.write(path, "collection.anki2")
            zf.writestr("media", "{}")
            for k, v in (extra_files or {}).items():
                zf.writestr(k, v)
        return buf.getvalue()


# --- JSON ----------------------------------------------------------------------------------------------------------

def test_minimal_json_deck():
    deck, problems = parse_upload("мини.json", _json({"subject": "Мини", "cards": [{"q": "2+2?", "a": "4"}, {"q": "Столица?", "a": "Минск"}]}))
    assert problems == [] and deck["subject"] == "Мини"
    assert len(deck["topics"]) == 1 and len(deck["topics"][0]["cards"]) == 2
    assert deck["topics"][0]["cards"][0]["distractors"] == []
    assert deck["deck_id"].startswith("u_")


def test_card_fact_is_kept_and_optional():
    deck, problems = parse_upload("факт.json", _json({"subject": "Мини", "cards": [
        {"q": "Кто назначает судей?", "a": "Президент", "fact": "  Судей назначает Президент.  "}, {"q": "2+2?", "a": "4"}]}))
    assert problems == []
    cards = deck["topics"][0]["cards"]
    assert cards[0]["fact"] == "Судей назначает Президент." and "fact" not in cards[1]


def test_title_or_filename_is_enough_for_subject():
    deck, _ = parse_upload("Химия.json", _json({"cards": [{"q": "H2O?", "a": "Вода"}]}))
    assert deck["subject"] == "Химия"
    deck, _ = normalize_deck({"title": "Физика", "cards": [{"q": "F=?", "a": "ma"}]})
    assert deck["subject"] == "Физика"


def test_topic_field_groups_cards_and_template_is_valid():
    deck, problems = parse_upload("t.json", template_bytes())
    assert TEMPLATE["subject"] == deck["subject"]
    titles = [t["title"] for t in deck["topics"]]
    assert titles == ["Органоиды клетки", "Обмен веществ"]
    assert len(deck["topics"][1]["cards"]) == 2          # верхнеуровневая карточка ушла в тему по полю topic
    assert deck["topics"][0]["cards"][0]["distractors"][0] == "В рибосомах"
    assert [t["n"] for t in deck["topics"]] == [1, 2] and sum(1 for t in deck["topics"] if t["outline"]) == 1


@pytest.mark.parametrize("raw, fragment", [
    ({"subject": "X"}, "нет карточек"),
    ({"cards": [{"q": "a", "a": "b"}]}, None),                     # предмет возьмётся из имени файла — не ошибка
    ({"subject": "X", "cards": [{"q": "вопрос"}]}, "Карточка 1: нет ответа"),
    ({"subject": "X", "cards": [{"q": "в", "a": "о"}, {"a": "о"}]}, "Карточка 2: нет вопроса"),
    ({"subject": "X", "cards": [{"q": "в", "a": "о", "wrong": "не список"}]}, "«wrong» должно быть списком"),
    ({"subject": "X", "topics": [{"cards": []}]}, "Тема 1: нет названия"),
    ({"subject": "X", "topics": [{"title": "Т", "cards": [{"q": "в", "a": ""}]}]}, "Тема «Т», карточка 1: нет ответа"),
    ({"subject": "X", "cards": "нет"}, "«cards» должно быть списком"),
    ({"format": "other", "subject": "X", "cards": []}, "Неизвестный формат"),
])
def test_invalid_deck_errors(raw, fragment):
    if fragment is None:
        assert normalize_deck(raw, default_name="файл")[0]["subject"] == "файл"
        return
    with pytest.raises(DeckError) as e:
        normalize_deck(raw)
    assert fragment in str(e.value)


def test_errors_are_collected_and_capped():
    cards = [{"q": f"в{i}"} for i in range(30)]
    with pytest.raises(DeckError) as e:
        normalize_deck({"subject": "X", "cards": cards})
    msg = str(e.value)
    assert "Карточка 1: нет ответа" in msg and "Карточка 10:" in msg and "Карточка 11:" not in msg and "ещё ошибок: 20" in msg


def test_bad_json_and_bad_extension_and_empty():
    with pytest.raises(DeckError, match="корректным JSON"):
        parse_upload("a.json", b"{not json")
    with pytest.raises(DeckError, match="Поддерживаются"):
        parse_upload("a.pdf", b"x")
    with pytest.raises(DeckError, match="пустой"):
        parse_upload("a.json", b"")


def test_size_limits():
    with pytest.raises(DeckError, match="слишком большой"):
        parse_upload("a.txt", b"a\tb\n" * (MAX_UPLOAD_BYTES // 4 + 10))
    many = {"subject": "X", "cards": [{"q": f"в{i}", "a": "о"} for i in range(MAX_CARDS + 1)]}
    with pytest.raises(DeckError, match="Слишком много карточек"):
        normalize_deck(many)
    rows = "\n".join(f"в{i}\tо" for i in range(MAX_CARDS + 1)).encode()
    with pytest.raises(DeckError, match="Слишком много карточек"):
        parse_upload("a.txt", rows)


def test_wrong_answers_are_deduplicated_and_limited():
    deck, _ = normalize_deck({"subject": "X", "cards": [
        {"q": "в", "a": "Да", "wrong": ["да", "Нет", "Нет", "Может", "Никогда", "Всегда"]}]})
    assert deck["topics"][0]["cards"][0]["distractors"] == ["Нет", "Может", "Никогда"]


def test_pretest_with_too_few_wrong_is_skipped_with_note():
    deck, problems = normalize_deck({"subject": "X", "topics": [{"title": "Т", "cards": [{"q": "в", "a": "о"}],
                                                                  "pretest": [{"q": "в", "correct": "о", "wrong": ["н"]}]}]})
    assert deck["topics"][0]["pretest"] == [] and "претест 1 пропущен" in problems[0]


# --- Anki ----------------------------------------------------------------------------------------------------------

def test_apkg_import_strips_html_keeps_deck_and_tags():
    data = _make_apkg([
        (["<div>Что делает <b>ядро</b>?<br>Кратко</div>", "Хранит&nbsp;ДНК [sound:a.mp3]<img src=\"x.png\">"], " bio  важное ", 2, 10),
        (["Вопрос по умолчанию", "Ответ", "лишнее поле"], "", 1, 10),
        (["<img src=\"x.png\">", "только картинка"], "", 2, 10),
    ], extra_files={"0": b"\x89PNG not run"})
    deck, problems = parse_upload("Анки тест.apkg", data)
    topics = {t["title"]: t for t in deck["topics"]}
    assert set(topics) == {"Биология — Клетка", "Анки тест"}
    c = topics["Биология — Клетка"]["cards"][0]
    assert c["text"] == "Что делает ядро?\nКратко" and c["translation"] == "Хранит ДНК" and c["secondary_text"] == "bio, важное"
    assert len(problems) == 1 and "пустое поле" in problems[0]


def test_apkg_cloze_note():
    models = {"7": {"type": 1}}
    data = _make_apkg([(["Столица Беларуси — {{c1::Минск}}.", "доп"], "", 1, 7)], models=models)
    deck, _ = parse_upload("c.apkg", data)
    card = deck["topics"][0]["cards"][0]
    assert card["text"] == "Столица Беларуси — […]." and card["translation"] == "Столица Беларуси — Минск."


def test_apkg_rejects_bad_archives():
    with pytest.raises(DeckError, match="не zip"):
        parse_upload("a.apkg", b"not a zip")
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as zf:
        zf.writestr("collection.anki21b", b"zstd")
    with pytest.raises(DeckError, match="новом формате"):
        parse_upload("a.apkg", buf.getvalue())
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as zf:
        zf.writestr("readme", b"x")
    with pytest.raises(DeckError, match="нет базы"):
        parse_upload("a.apkg", buf.getvalue())
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as zf:
        zf.writestr("collection.anki2", b"this is not sqlite" * 10)
    with pytest.raises(DeckError, match="Не удалось"):
        parse_upload("a.apkg", buf.getvalue())


def test_apkg_decompressed_size_limit(monkeypatch):
    import app.services.deck_upload as du
    monkeypatch.setattr(du, "MAX_COLLECTION_BYTES", 100)
    with pytest.raises(DeckError, match="слишком велика"):
        parse_upload("a.apkg", _make_apkg([(["в", "о"], "", 1, 1)]))


def test_sqlite_is_read_only_and_denies_writes():
    from app.services.deck_upload import _readonly_db
    with tempfile.TemporaryDirectory() as tmp:
        p = Path(tmp) / "x.sqlite"
        c = sqlite3.connect(p)
        c.execute("CREATE TABLE t (a)")
        c.commit()
        c.close()
        ro = _readonly_db(p)
        with pytest.raises(sqlite3.Error):
            ro.execute("INSERT INTO t VALUES (1)")
        with pytest.raises(sqlite3.Error):
            ro.execute("ATTACH DATABASE ':memory:' AS m")
        ro.close()


# --- txt / tsv / csv -----------------------------------------------------------------------------------------------

def test_txt_tab_separated_with_headers_and_html():
    text = ("#separator:tab\n#html:true\n#deck column:3\n#tags column:4\n"
            "Что такое <b>ген</b>?\tЕдиница <i>наследственности</i>\tБиология::Генетика\tbio hard\n"
            "\n"
            "Одна колонка\n"
            "Пусто\t\tX\t\n")
    deck, problems = parse_upload("Генетика.txt", text.encode("utf-8"))
    card = deck["topics"][0]["cards"][0]
    assert deck["topics"][0]["title"] == "Биология — Генетика" and card["text"] == "Что такое ген?"
    assert card["translation"] == "Единица наследственности" and card["secondary_text"] == "bio, hard"
    assert len(deck["topics"][0]["cards"]) == 1 and len(problems) == 2


def test_txt_plain_and_csv_semicolon_and_quotes():
    deck, _ = parse_upload("Текст.txt", "а\tб\nв\tг\n".encode())
    assert [c["text"] for c in deck["topics"][0]["cards"]] == ["а", "в"]
    deck, _ = parse_upload("т.csv", '"Привет, мир";"Hello\nworld"\nx;y\n'.encode())
    assert deck["topics"][0]["cards"][0]["translation"] == "Hello\nworld"
    deck, _ = parse_upload("т.csv", "a,b\nc,d\n".encode("cp1251"))
    assert len(deck["topics"][0]["cards"]) == 2
    deck, _ = parse_upload("т.tsv", "#separator:pipe\nq|a\n".encode())
    assert deck["topics"][0]["cards"][0]["translation"] == "a"
    with pytest.raises(DeckError, match="нет строк"):
        parse_upload("e.txt", b"#separator:tab\n#html:true\n")


def test_strip_html():
    assert strip_html("a<br>b&amp;c <span style='x'>d</span>[sound:x.mp3]") == "a\nb&c d"


# --- Импорт и API --------------------------------------------------------------------------------------------------

def test_import_minimal_deck_has_no_exam_and_cards_work_without_options():
    deck, _ = parse_upload("мини.json", _json({"subject": "Мини", "cards": [{"q": "2+2?", "a": "4"}, {"q": "3+3?", "a": "6"}]}))

    async def scenario():
        await _cleanup(USER)
        try:
            async with AsyncSessionLocal() as db:
                res = await import_deck(db, USER, deck, with_exam=False)
            assert res["cards"] == 2 and res["tickets"] == 0 and res["plan_id"] is None
            async with AsyncSessionLocal() as db:
                cards = (await db.execute(select(Card).where(Card.user_id == USER))).scalars().all()
                nodes = (await db.execute(select(KnowledgeNode).where(KnowledgeNode.user_id == USER))).scalars().all()
            assert all(not c.distractors and c.answer_type is None and c.translation for c in cards)
            assert nodes and all(n.lesson_status == "ready" for n in nodes)
            # даже если вызвать с датой, но билетов нет: плана нет
            async with AsyncSessionLocal() as db:
                res = await import_deck(db, USER, deck, exam_date=date.today() + timedelta(days=3), replace=True)
            assert res["plan_id"] is None
        finally:
            await _cleanup(USER)

    asyncio.run(scenario())


def test_import_deck_with_tickets_creates_plan():
    deck, _ = parse_upload("б.json", _json({"subject": "Биология", "tickets": [
        {"question": "Клетка", "points": ["Ядро хранит ДНК", {"text": "Митохондрии дают АТФ", "variants": ["энергия"]}]}],
        "cards": [{"q": "ДНК где?", "a": "В ядре", "topic": "Клетка"}]}))

    async def scenario():
        await _cleanup(USER)
        try:
            async with AsyncSessionLocal() as db:
                res = await import_deck(db, USER, deck, exam_date=date.today() + timedelta(days=5))
            assert res["tickets"] == 1 and res["plan_id"]
            async with AsyncSessionLocal() as db:
                n = (await db.execute(select(func.count(ExamTicket.id)).where(ExamTicket.user_id == USER))).scalar()
            assert n == 1
        finally:
            await _cleanup(USER)

    asyncio.run(scenario())


def test_api_template_preview_commit_replace_and_errors():
    from fastapi.testclient import TestClient
    from main import app

    asyncio.run(_cleanup(API_USER))
    headers = {"X-User-Id": API_USER}
    body = _json({"subject": "Кириллица", "cards": [{"q": "в1", "a": "о1"}, {"q": "в2", "a": "о2", "wrong": ["н1", "н2", "н3"]}]})
    files = lambda name=("к.json"), data=body: {"file": (name, data, "application/octet-stream")}  # noqa: E731
    try:
        with TestClient(app) as client:
            r = client.get("/api/decks/template", headers=headers)
            assert r.status_code == 200 and "attachment" in r.headers["content-disposition"]
            assert json.loads(r.content)["format"] == "data-grinder-deck"
            assert client.get("/api/decks", headers=headers).status_code == 200

            r = client.post("/api/decks/upload", files=files(), headers=headers)
            assert r.status_code == 200, r.text
            p = r.json()
            assert p["cards"] == 2 and p["cards_with_options"] == 1 and p["committed"] is False and p["already_imported"] is False
            assert p["first_cards"][0]["q"] == "в1"
            assert client.get(f"/api/exam/кириллица", headers=headers).json().get("active") is not True

            bad = client.post("/api/decks/upload", files=files("x.json", _json({"subject": "X", "cards": [{"q": "в"}]})), headers=headers)
            assert bad.status_code == 422 and "Карточка 1: нет ответа" in bad.json()["detail"]
            assert client.post("/api/decks/upload", files=files("x.pdf", b"x"), headers=headers).status_code == 422
            past = (date.today() - timedelta(days=1)).isoformat()
            assert client.post(f"/api/decks/upload?commit=true&exam_date={past}", files=files(), headers=headers).status_code == 422

            r = client.post("/api/decks/upload?commit=true", files=files(), headers=headers)
            assert r.status_code == 200 and r.json()["cards"] == 2 and r.json()["committed"] is True and r.json()["tickets"] == 0
            r = client.post("/api/decks/upload", files=files(), headers=headers)
            assert r.json()["already_imported"] is True
            assert client.post("/api/decks/upload?commit=true", files=files(), headers=headers).status_code == 409
            r = client.post("/api/decks/upload?commit=true&replace=true", files=files(), headers=headers)
            assert r.status_code == 200 and r.json()["replaced"] is True

            apkg = _make_apkg([(["Вопрос", "Ответ"], "", 2, 1)])
            r = client.post("/api/decks/upload?commit=true", files=files("anki тест.apkg", apkg), headers=headers)
            assert r.status_code == 200 and r.json()["cards"] == 1
    finally:
        asyncio.run(_cleanup(API_USER))
