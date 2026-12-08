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
    assert lesson["para"] == lesson_paragraphs.LESSON_FORMAT == 4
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
    assert lesson_paragraphs.fact_sentence({"text": "Сколько судей в коллегии?", "translation": "Три"}) == ""    # без падежей не переписываем
    own = {"text": "Сколько судей в КС и на какой срок?", "translation": "12 судей, 11 лет.", "fact": "В Конституционном Суде 12 судей, срок их полномочий — 11 лет."}
    assert lesson_paragraphs.fact_sentence(own) == own["fact"]                     # готовое `fact` берётся как есть


def test_ai_lesson_gets_uncovered_cards_appended():
    lesson = {"screens": [{"say": "Фотосинтез идёт в хлоропластах листа.", "emo": "talk", "focus": []},
                          {"say": "Хлорофилл поглощает красный и синий свет.", "emo": "talk", "focus": []},
                          {"say": "Кислород выделяется в атмосферу.", "emo": "happy", "focus": []}], "check": []}
    cards = [{"id": 1, "text": "Где идёт фотосинтез?", "translation": "В хлоропластах"},
             {"id": 2, "text": "Какой газ усваивают растения из воздуха?", "translation": "Углекислый газ",
              "fact": "Из воздуха растения усваивают углекислый газ."},
             {"id": 3, "text": "Что такое стома?", "translation": "Устьице, отверстие для газообмена"},
             {"id": 4, "text": "Кто открыл фотосинтез?", "translation": "Пристли"}]
    stat = lesson_paragraphs.append_uncovered(lesson, cards)
    assert stat["covered"] == 1 and stat["added_extra"] == 2          # карточка 4: связной фразы нет, текст не добавляется
    assert len(lesson["screens"]) == 4
    assert "углекислый газ" in lesson["screens"][3]["say"] and "Стома — это устьице" in lesson["screens"][3]["say"]
    assert "Пристли" not in lesson["screens"][3]["say"]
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


def test_fact_prose_keeps_only_confident_patterns():
    assert _fs("Назовите принципы судьи.", "Законность; независимость") == "Принципы судьи: законность и независимость."
    assert _fs("Назовите права судьи.", "Рассматривать дела; повышать квалификацию") == ""     # «права» — неоднозначная форма
    assert _fs("Какие пять функций у судебной власти?", "Правосудие; конституционный контроль; судебный контроль") \
        == "Функции судебной власти: правосудие, конституционный контроль и судебный контроль."      # без «Функций …»
    assert _fs("Назовите признаки конституционных принципов.", "Нормативность, системность") == "Признаки конституционных принципов: нормативность, системность."
    assert _fs("Почему судоустройство называют основой процесса?", "Так решил законодатель") \
        == "Судоустройство называют основой процесса, потому что так решил законодатель."
    # то, что падежно не переписать, не переписывается
    assert _fs("Кто назначает судей?", "Президент") == ""
    assert _fs("Кто ведёт Реестр адвокатов?", "Министерство юстиции") == ""
    assert _fs("В какой срок подаётся жалоба?", "В течение месяца") == ""
    assert _fs("Можно ли допросить адвоката?", "Нет: тайна") == ""
    assert _fs("Какой орган надзирает?", "КГК") == ""


def test_self_contained_answer_is_used_alone():
    f = _fs("Что шире — судебная власть или правосудие, и почему?",
            "Судебная власть шире. Кроме правосудия, она включает конституционный контроль и судебный контроль.")
    assert f == "Судебная власть шире. Кроме правосудия, она включает конституционный контроль и судебный контроль."


BROKEN_BEFORE = [
    ("Судоустройство и процессуальные дисциплины путают. Что изучает каждая?",
     "Судоустройство — [[организацию]]: систему органов, их структуру, компетенцию, порядок формирования, статус работников. Процесс — [[процедуру]]: как рассматривается дело."),
    ("В какой части курса изучают третейские суды, МАС и Суд ЕАЭС?", "Во второй — «Судебная система»: как суды, не входящие в судебную систему Беларуси."),
    ("Связь с какой дисциплиной идёт через гл. 6 Конституции «Суд» и ст. 6 о разделении властей?", "С конституционным правом."),
    ("Что сделал Указ № 6 от 29.11.2013 «О совершенствовании судебной системы»?",
     "Объединил ВС и Высший Хозяйственный Суд, переименовал хозяйственные суды в экономические, передал организационное обеспечение судов Верховному Суду."),
    ("Свойство «подзаконность» закреплено какой статьёй Конституции и что значит?", "Ст. 110: судьи независимы и подчиняются только закону."),
    ("Какие пять функций у судебной власти?", "Правосудие; конституционный контроль; судебный контроль; разъяснение законодательства (Пленум ВС); обеспечение исполнения судебных решений."),
]
GARBLED = ("Что изучает каждая — судоустройство", "В части курса изучают", "Связь с какой дисциплиной", "Сделал Указ", "Функций судебной власти", "Ст. 110:")


def test_garbled_forms_never_come_back_without_fact():
    for q, a in BROKEN_BEFORE:
        f = _fs(q, a)
        assert f == "" or (f[0].isupper() and f[-1] in ".!" and "?" not in f), (q, f)
        assert not any(g in f for g in GARBLED), (q, f)
    assert _fs(*BROKEN_BEFORE[1]) == "" and _fs(*BROKEN_BEFORE[2]) == "" and _fs(*BROKEN_BEFORE[3]) == "" and _fs(*BROKEN_BEFORE[4]) == ""
    assert _fs(*BROKEN_BEFORE[0]) == ""


def test_card_without_fact_text_is_only_linked_to_a_screen():
    lesson = {"screens": [{"say": "Вступление.", "emo": "talk", "focus": []},
                          {"say": "Фотосинтез идёт в листьях растений.", "emo": "talk", "focus": []},
                          {"say": "Хлорофилл поглощает свет.", "emo": "happy", "focus": []}]}
    before = [s["say"] for s in lesson["screens"]]
    lesson_paragraphs.ensure_card_coverage(lesson, [{"id": 7, "text": "Кто открыл Америку?", "translation": "Колумб"}])
    assert [s["say"] for s in lesson["screens"]] == before
    assert any(7 in s.get("cards", []) for s in lesson["screens"])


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
    cards = [{"id": 1, "text": "Кто основал Рим?", "translation": "Ромул", "fact": "Рим основал Ромул."},
             {"id": 2, "text": "Сколько ног у паука?", "translation": "Восемь", "fact": "У паука восемь ног."}]
    lesson_paragraphs.ensure_card_coverage(lesson, cards)
    last = lesson["screens"][-1]["say"]
    assert last.startswith("Ещё два момента.") and "?" not in last
    assert lesson_paragraphs.extra_lead(1) == "И ещё."


def _topic_cards(idx=1, with_fact=True):
    t = json.loads(DECK.read_text(encoding="utf-8"))["topics"][idx]
    cards = [{"id": i, "text": c["text"], "translation": c["translation"], **({"fact": c["fact"]} if with_fact else {})}
             for i, c in enumerate(t["cards"], 1)]
    return t, cards


def test_every_deck_card_has_a_clean_fact():
    d = json.loads(DECK.read_text(encoding="utf-8"))
    for t in d["topics"]:
        for c in t["cards"]:
            f = c.get("fact") or ""
            assert f and f.lstrip("«").upper()[:1] == f.lstrip("«")[:1] and f[-1] in ".!" and "?" not in f and "[[" not in f, c["id"]
            assert not f.lower().startswith(("вопрос:", "ответ:")), c["id"]


def test_deck_fact_is_used_verbatim_in_lesson():
    t, cards = _topic_cards(1)
    text = " ".join(s["say"] for s in topic_lesson(t)["screens"])
    assert "Органы юстиции в узком смысле ведают регистрацией, нотариатом, адвокатурой и принудительным исполнением." in text


def test_para1_lesson_is_rebuilt_without_duplicated_facts():
    t, cards = _topic_cards(1)
    new = topic_lesson(t)
    base = topic_lesson({**t, "cards": []})             # абзацы только из тезисов, как они лежали в базе до дописок
    # урок, сохранённый до para 2: те же абзацы + дописки «Вопрос? Ответ.» (в середине и на финальном экране)
    old = json.loads(json.dumps(base))
    old["para"] = 1
    facts = [lesson_paragraphs.legacy_fact_sentence(c) for c in cards[:3]]
    assert all(f.count("?") == 1 for f in facts)
    old["screens"][1]["say"] += " " + facts[0]
    old["screens"].append({"say": "Ещё важно. " + facts[1] + " " + facts[2], "emo": "happy", "focus": [], "cards": [cards[1]["id"], cards[2]["id"]]})
    assert lesson_paragraphs.needs_rebuild(old) and not lesson_paragraphs.needs_rebuild(new)
    rebuilt = lesson_paragraphs.rebuild_lesson(old, cards)
    assert rebuilt["para"] == lesson_paragraphs.LESSON_FORMAT and not lesson_paragraphs.needs_rebuild(rebuilt)
    text = " ".join(s["say"] for s in rebuilt["screens"])
    assert "?" not in " ".join(s["say"] for s in rebuilt["screens"][1:])
    assert "Ещё важно" not in text and not any(f in text for f in facts)
    assert [s["say"] for s in rebuilt["screens"]] == [s["say"] for s in new["screens"]]
    for c in cards:
        assert lesson_paragraphs.card_coverage(c, rebuilt["screens"])[0] >= lesson_paragraphs.COVER_MIN, c["id"]


def test_para2_lesson_is_rebuilt_without_old_prose_and_with_facts():
    t, cards = _topic_cards(1)
    no_fact = [{k: v for k, v in c.items() if k != "fact"} for c in cards]
    new = topic_lesson(t)
    old = json.loads(json.dumps(topic_lesson({**t, "cards": []})))
    old["para"] = 2
    prose = [lesson_paragraphs.prose_v2_sentence(c) for c in no_fact[:4]]
    assert all(prose) and all("?" not in p for p in prose)
    old["screens"][1]["say"] += " " + prose[0]                                        # вписано в середину абзаца
    old["screens"].append({"say": "Ещё три момента. " + " ".join(prose[1:]), "emo": "happy", "focus": [],
                           "cards": [c["id"] for c in no_fact[1:4]]})                    # и отдельный финальный экран
    assert lesson_paragraphs.needs_rebuild(old)
    rebuilt = lesson_paragraphs.rebuild_lesson(old, cards)
    text = " ".join(s["say"] for s in rebuilt["screens"])
    assert not any(p in text for p in prose) and "Ещё три момента" not in text
    assert [s["say"] for s in rebuilt["screens"]] == [s["say"] for s in new["screens"]]
    assert all(text.count(c["fact"]) <= 1 for c in cards)                              # факты не продублированы


def test_accents_still_work_after_prose_facts():
    t = json.loads(DECK.read_text(encoding="utf-8"))["topics"][1]
    cards = [{"id": i, "text": c["text"], "translation": c["translation"]} for i, c in enumerate(t["cards"], 1)]
    screens = topic_lesson(t)["screens"]
    lesson_paragraphs.annotate_accents(screens, cards)
    assert all("accents" in s for s in screens) and any(s["accents"] for s in screens)


def test_no_screen_is_too_long_in_whole_deck():
    """Факты карточек не раздувают абзац: экран с дописанными фактами не длиннее MAX_SCREEN_CHARS."""
    deck = json.loads(DECK.read_text(encoding="utf-8"))
    for t in deck["topics"]:
        lesson = topic_lesson(t)
        for s in lesson["screens"][1:]:
            if lesson_paragraphs.MAX_SCREEN_CHARS < len(s["say"]):
                # длинным может быть только абзац из самих тезисов, без дописанных фактов
                facts = [c.get("fact") for c in t.get("cards") or [] if c.get("fact")]
                assert not any(f in s["say"] for f in facts), (t.get("title"), len(s["say"]))
