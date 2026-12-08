"""Разбор списка билетов и ответов, предложения колоды вопросов, единая нормализация предметов и её миграция, предупреждения импорта."""
import asyncio
import unicodedata

import pytest
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession, create_async_engine

from app.api.endpoints.imports import default_subject, unread_files_warnings
from app.database.migrations import normalize_stored_subjects
from app.database.models import Base, LearnerContext, Phrase
from app.services import question_deck as qd
from app.services.exam_prep import parse_ticket_list
from app.services.graph_service import normalize_subject, resolve_subject_alias, get_all_subject_aliases
from app.services.knowledge_path import normalize_subject as kp_normalize_subject
from app.services.open_answer import parse_questions


# --- A. parse_ticket_list ---

def test_numbered_questions_with_plain_answers_without_blank_lines():
    items = parse_ticket_list("1. Что такое право?\nПраво — система норм.\n2. Что такое государство?\nГосударство — организация власти.")
    assert items == [
        {"question": "Что такое право?", "answer": "Право — система норм."},
        {"question": "Что такое государство?", "answer": "Государство — организация власти."},
    ]


def test_ticket_words_with_bullets_without_blank_lines():
    items = parse_ticket_list("Билет 1. Право\n- система норм\n- обеспечивается государством\nБилет 2. Государство\n- организация власти")
    assert [i["question"] for i in items] == ["Право", "Государство"]
    assert items[0]["answer"] == "- система норм\n- обеспечивается государством"
    assert items[1]["answer"] == "- организация власти"


def test_inline_numbered_list_on_one_line():
    items = parse_ticket_list("1. Что такое право? 2. Что такое государство? 3. Формы правления")
    assert [i["question"] for i in items] == ["Что такое право?", "Что такое государство?", "Формы правления"]


def test_single_question_answer_pair_with_free_text():
    assert parse_ticket_list("Что такое право?\nПраво — система норм.", allow_free_text=True) == [
        {"question": "Что такое право?", "answer": "Право — система норм."}]


def test_plain_unnumbered_list_stays_list_of_questions():
    items = parse_ticket_list("Понятие государства\nФормы правления")
    assert [(i["question"], i["answer"]) for i in items] == [("Понятие государства", ""), ("Формы правления", "")]


def test_decimal_in_answer_is_not_a_new_ticket():
    items = parse_ticket_list("1. Число пи\nПриблизительно 3.14 в обычной записи.\n2. Число е")
    assert len(items) == 2 and "3.14" in items[0]["answer"]


def test_duplicate_question_keeps_both_answers():
    items = parse_ticket_list("1. Что такое право?\nПервый ответ.\n\n2. Что такое право?\nВторой ответ.\n\n3. Что такое право?\nПервый ответ.")
    assert len(items) == 1
    assert items[0]["answer"] == "Первый ответ.\nВторой ответ."


def test_duplicate_question_fills_empty_answer():
    items = parse_ticket_list("1. Что такое право?\n2. Что такое право?\nСистема норм.")
    assert items == [{"question": "Что такое право?", "answer": "Система норм."}]


# --- B. однобуквенные метки ---

def test_initials_are_not_answer_marks_in_open_questions():
    items = parse_questions("1. Кто такой Ленин\nВ. И. Ленин — вождь революции.\n\n2. Кто Маркс\nК. Маркс — философ.")
    assert items[0] == {"question": "Кто такой Ленин", "answer": "В. И. Ленин — вождь революции."}
    assert items[1]["answer"] == "К. Маркс — философ."


def test_one_letter_marks_with_colon_still_work():
    assert parse_questions("В: Что такое право?\nО: Система норм.") == [{"question": "Что такое право?", "answer": "Система норм."}]
    assert parse_questions("Q) What?\nA) That.")[0]["answer"] == "That."


def test_latin_initial_is_not_answer_mark_in_exam_list():
    items = parse_ticket_list("1. Who wrote it\nA. Smith wrote it.\n\n2. Who read it\nB. Jones read it.")
    assert items[0]["answer"] == "A. Smith wrote it."


# --- C. предложения ---

def test_abbreviation_is_whole_word_not_suffix():
    # «режим.» заканчивается на «им.», но это конец предложения
    assert qd._sentences("Действует особый режим. Он вводится указом.") == ["Действует особый режим.", "Он вводится указом."]


@pytest.mark.parametrize("text, expected", [
    ("Площадь — 3 тыс. кв. км. Второй факт.", ["Площадь — 3 тыс. кв. км.", "Второй факт."]),
    ("Это было в IV тыс. до н.э. на юге. Второй факт.", ["Это было в IV тыс. до н.э. на юге.", "Второй факт."]),
    ("Налог составил 5 руб. 20 коп. в день. Потом вырос.", ["Налог составил 5 руб. 20 коп. в день.", "Потом вырос."]),
    ("Рис. 3 показывает схему. Табл. 2 — данные.", ["Рис. 3 показывает схему.", "Табл. 2 — данные."]),
    ("Это норма, т. е. правило. Далее вывод.", ["Это норма, т. е. правило.", "Далее вывод."]),
    ("Признаки, и т. д. и т. п. не важны. Конец.", ["Признаки, и т. д. и т. п. не важны.", "Конец."]),
    ("А. С. Пушкин родился в Москве. Умер в Петербурге.", ["А. С. Пушкин родился в Москве.", "Умер в Петербурге."]),
    ("Число 3.14 важно. Ещё факт.", ["Число 3.14 важно.", "Ещё факт."]),
])
def test_sentences_abbreviations(text, expected):
    assert qd._sentences(text) == expected


def test_thesis_cut_on_word_boundary_with_ellipsis():
    theses = qd.answer_theses("слово " * 100)
    assert len(theses) == 1
    text = theses[0]["text"]
    assert text.endswith("слово…") and len(text) <= qd.THESIS_CHARS + 1
    assert qd.answer_theses("Коротко и ясно, без обрезки.")[0]["text"] == "Коротко и ясно, без обрезки."


# --- D. предметы ---

@pytest.mark.parametrize("raw, expected", [
    ("  Теория   Права ", "теория права"),
    ("Теория права", "теория права"),
    ("ТГП/история", "тгп-история"),
    ("ТГП / история", "тгп-история"),
    ("а\\б", "а-б"),
    ("Что? #1", "что 1"),
    ("Всё о праве", "всё о праве"),     # ё не сводится к е
    ("", "general"),
    ("   ", "general"),
])
def test_normalize_subject(raw, expected):
    assert normalize_subject(raw) == expected
    assert kp_normalize_subject(raw) == expected
    assert resolve_subject_alias(raw) == expected
    assert get_all_subject_aliases(raw) == [expected]


def test_subject_nfc():
    assert normalize_subject(unicodedata.normalize("NFD", "Йод")) == normalize_subject(unicodedata.normalize("NFC", "Йод")) == "йод"


def test_normalized_subject_is_idempotent_and_route_safe():
    n = normalize_subject("ТГП/история?#")
    assert normalize_subject(n) == n and not set("/\\?#") & set(n)


def _run_migration(setup, check):
    async def go():
        eng = create_async_engine("sqlite+aiosqlite:///:memory:")
        async with eng.begin() as conn:
            await conn.run_sync(Base.metadata.create_all)
        async with AsyncSession(eng, expire_on_commit=False) as db:
            await setup(db)
            await db.commit()
            first = await normalize_stored_subjects(db)
            second = await normalize_stored_subjects(db)
            await check(db, first, second)
        await eng.dispose()
    asyncio.run(go())


def test_subject_migration_renames_and_is_idempotent():
    async def setup(db):
        db.add_all([Phrase(text="a", subject="ТГП/История", user_id="u1"), Phrase(text="b", subject="Право", user_id="u1"),
                    LearnerContext(user_id="u1", subject="ТГП/История"), Phrase(text="c", subject="право", user_id="u1")])

    async def check(db, first, second):
        subjects = sorted((await db.execute(select(Phrase.subject).where(Phrase.user_id == "u1"))).scalars().all())
        assert subjects == ["Право", "право", "тгп-история"]
        assert (await db.execute(select(LearnerContext.subject))).scalar_one() == "тгп-история"
        assert any(old == "ТГП/История" for _, old, _ in first["renamed"])
        # «Право» совпало бы с уже занятым «право» у того же пользователя: объединения нет
        assert any(old == "Право" for _, old, _ in first["skipped"])
        assert second["renamed"] == []

    _run_migration(setup, check)


def test_subject_migration_is_per_user():
    async def setup(db):
        db.add_all([Phrase(text="a", subject="Право", user_id="u1"), Phrase(text="b", subject="право", user_id="u2")])

    async def check(db, first, second):
        rows = {(u, s) for u, s in (await db.execute(select(Phrase.user_id, Phrase.subject))).all()}
        assert rows == {("u1", "право"), ("u2", "право")}

    _run_migration(setup, check)


def test_subject_migration_skips_when_two_names_collapse_to_one():
    async def setup(db):
        db.add_all([Phrase(text="a", subject="Я  Право", user_id="u1"), Phrase(text="b", subject="Я право ", user_id="u1")])

    async def check(db, first, second):
        subjects = sorted((await db.execute(select(Phrase.subject))).scalars().all())
        assert subjects.count("я право") == 1 and len(subjects) == 2
        assert len(first["renamed"]) == 1 and len(first["skipped"]) == 1

    _run_migration(setup, check)


# --- E. импорт ---

def test_default_subject_cuts_on_word_boundary():
    name = default_subject("Теория государства и права Учебник для вузов Москва 2023.pdf")
    assert len(name) <= 40 and not name.endswith(" ")
    assert name == "теория государства и права учебник для"
    assert default_subject("a" * 60 + ".pdf") == "a" * 40
    assert default_subject("") == "новый предмет"


def test_unread_files_warning_text():
    assert unread_files_warnings([]) == []
    assert unread_files_warnings(["a.pdf", "b.docx", "a.pdf"]) == ["Не удалось прочитать: «a.pdf», «b.docx». Остальные файлы загружены."]


# --- F. домен колоды вопросов ---

def test_question_deck_has_neutral_domain():
    from app.services.deck_import import deck_to_path_result
    deck = qd.build_question_deck("право", [{"question": "Что такое право?", "answer": "Система норм, обеспечиваемая государством."}])
    assert deck_to_path_result(deck)["map"]["domain"] == "generic"
