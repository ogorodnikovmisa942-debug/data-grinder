"""Регрессии аудита валидаторов карточек: ссылки на текст, дедупликация, нейтральность к предмету, переносы, разделы, окна, ключи."""
import re
import unittest

from app.services.ai_gateway import answer_judge
from app.services.ai_gateway.blacklist import is_structurally_invalid_card, strip_secondary_spoilers
from app.services.ai_gateway.card_quality import dedupe_against, dedupe_cards
from app.services.ai_gateway.coverage import extract_sections, join_wrapped, split_windows
from app.services.ai_gateway.exam_prompts import EXAM_MATCHER_SYSTEM_PROMPT
from app.services.ai_gateway.path_builder import _slug, strip_text_reference
from app.services.ai_gateway.pretest_quality import needs_options
from app.services.text_extract import clean_source_text


def _card(q, a):
    return {"text": q, "translation": a}


class TestTextReference(unittest.TestCase):
    def test_legit_questions_pass(self):
        for q in ("Какие основы конституционного строя закреплены в главе 1 Конституции РФ?",
                  "Какие нормы содержатся в источнике права, называемом обычаем?",
                  "Какой параметр указан в параграфе 3 ст. 5 ГПК РФ?",
                  "Какой материал используется в разделе сварки?"):
            self.assertFalse(strip_text_reference(q)[1], q)

    def test_real_references_rejected(self):
        for q in ("Что сказано в этом тексте о государстве?", "Какой вывод делает автор текста?", "Что определено в данном параграфе?",
                  "Что в учебнике названо правом?", "Какие признаки перечислены в главе 3?", "Что описано в разделе 2 о налогах?",
                  "Что рассматривается в приведённом материале?"):
            self.assertTrue(strip_text_reference(q)[1], q)


class TestDedupe(unittest.TestCase):
    def test_numeric_answers_are_distinct(self):
        by = {"a": [_card("С какого возраста наступает полная ответственность по общему правилу?", "18 лет")],
              "b": [_card("С какого возраста наступает полная ответственность по общему правилу для граждан?", "16 лет")]}
        self.assertEqual(dedupe_cards(by), 0)
        by2 = {"a": [_card("Какой возраст указан в правиле о совершеннолетии?", "18")],
               "b": [_card("Какой возраст указан в правиле о совершеннолетии гражданина?", "16")]}
        self.assertEqual(dedupe_cards(by2), 0)
        cards = {"a": [_card("Какой возраст указан в правиле о совершеннолетии гражданина?", "16 лет"),
                       _card("Другой вопрос про срок давности иска?", "3 года")]}
        self.assertEqual(dedupe_against(cards, [("Какой возраст указан в правиле о совершеннолетии?", "18 лет")]), 0)

    def test_true_duplicates_still_removed(self):
        by = {"a": [_card("Какой возраст указан в правиле о совершеннолетии?", "18 лет")],
              "b": [_card("Какой возраст указан в правиле о совершеннолетии гражданина?", "18 лет")]}
        self.assertEqual(dedupe_cards(by), 1)


class TestNeutralBlacklist(unittest.TestCase):
    def test_same_behaviour_for_any_subject(self):
        law = is_structurally_invalid_card({"text": "К какой группе относится орган прокуратуры?", "translation": "К органам надзора"})
        bio = is_structurally_invalid_card({"text": "К какой группе относится орган сердце?", "translation": "К органам кровообращения"})
        self.assertEqual(law[0], bio[0])

    def test_spoiler_stems_not_law_specific(self):
        self.assertEqual(strip_secondary_spoilers("Что это?", "Закон о нормах", "Курс | Закон"), "Курс")

    def test_contrastive_has_non_law_example(self):
        self.assertIn("Фотосинтез", EXAM_MATCHER_SYSTEM_PROMPT)


class TestNeedsOptions(unittest.TestCase):
    def test_pair_word_exact(self):
        self.assertFalse(needs_options("Какие данные парламент обязан публиковать ежегодно?"))
        self.assertFalse(needs_options("Какова роль данной партии в системе власти?"))
        self.assertTrue(needs_options("Какая из следующих пар верна?"))


class TestHyphenWrap(unittest.TestCase):
    def test_keeps_compound_hyphen(self):
        self.assertEqual(join_wrapped("Санкт-\nПетербург"), "Санкт-Петербург")
        self.assertEqual(join_wrapped("научно-\nтехнический"), "научно-технический")
        self.assertEqual(join_wrapped("пол-\nлитра"), "пол-литра")
        self.assertEqual(join_wrapped("социально-\nэкономический"), "социально-экономический")

    def test_joins_real_wrap(self):
        self.assertEqual(join_wrapped("госу-\nдарство"), "государство")
        self.assertEqual(clean_source_text("госу-\nдарство и Санкт-\nПетербург"), "государство и Санкт-Петербург")


class TestSections(unittest.TestCase):
    def _book(self, first_line):
        body = "Текст раздела. " * 40
        parts = [first_line + "\n" + body]
        for i in range(2, 8):
            parts.append(f"1.{i}. Раздел номер {i}\n{body}")
        return "\n".join(parts)

    def test_body_line_not_section(self):
        text = self._book("1.1. Начало") + "\n3.5 млн человек проживает в стране.\n" + "x" * 500
        titles = [s["title"] for s in extract_sections(text)]
        self.assertFalse(any("млн" in t for t in titles))

    def test_heading_with_year_kept_and_toc_dropped(self):
        text = self._book("1.1. Реформы 1861")
        self.assertIn("Реформы 1861", [s["title"] for s in extract_sections(text)])
        toc = "1.1. Реформы ........ 12\n1.2.  Другое  14\n" + text
        self.assertEqual([s["title"] for s in extract_sections(toc)].count("Реформы 1861"), 1)


class TestWindows(unittest.TestCase):
    def test_no_newlines_cut_at_sentence_or_space(self):
        text = ("слово " * 30 + "конец предложения. ") * 20
        spans = split_windows(text, 200)
        self.assertEqual(spans[0][0], 0)
        self.assertEqual(spans[-1][1], len(text))
        self.assertEqual(sum(b - a for a, b in spans), len(text))
        for a, b in spans[:-1]:
            self.assertEqual(text[b - 1], " ")

    def test_long_unbroken_word_still_progresses(self):
        text = "я" * 1000
        self.assertEqual(sum(b - a for a, b in split_windows(text, 300)), 1000)


class TestSlug(unittest.TestCase):
    def test_cyrillic_translit(self):
        self.assertEqual(_slug("Государство"), "gosudarstvo")
        self.assertEqual(_slug("Тема 1"), "tema_1")
        self.assertEqual(_slug("node_a"), "node_a")
        self.assertTrue(re.fullmatch(r"[a-z0-9_]+", _slug("Щука и Ёж")))


class TestJudgePrompt(unittest.TestCase):
    def test_prompt_matches_input(self):
        self.assertNotIn("weight", answer_judge.JUDGE_SYSTEM_PROMPT)
        self.assertIn("reference points", answer_judge.JUDGE_SYSTEM_PROMPT)
