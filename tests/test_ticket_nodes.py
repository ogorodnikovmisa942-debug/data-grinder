"""Подзаголовок билета не повторяет его вопрос."""
from app.services.ticket_nodes import distinct_topic_names


def test_topic_equal_to_question_is_dropped():
    assert distinct_topic_names("Что такое суд?", ["Что такое суд"]) == []
    assert distinct_topic_names("Что такое суд?", ["  ЧТО ТАКОЕ  СУД ? "]) == []
    assert distinct_topic_names("Система судов", ["12. Система судов"]) == []


def test_other_topics_are_kept_in_order():
    assert distinct_topic_names("Что такое суд?", ["Что такое суд", "Судебная власть", "Принципы"]) == ["Судебная власть", "Принципы"]
    assert distinct_topic_names("Вопрос", []) == []
    assert distinct_topic_names(None, ["Тема"]) == ["Тема"]
