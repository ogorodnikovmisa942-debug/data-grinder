"""Разметка ключевых слов определения: [[слово]] или **слово**.

Хранится прямо в тексте ответа карточки; приложение скрывает размеченные слова размытием, а везде,
где ответ показывается или выгружается как обычный текст, разметка снимается.
"""
import re

_MARK_RE = re.compile(r"\[\[(.+?)\]\]|\*\*(.+?)\*\*", re.S)


def strip_blur_markup(text):
    """Убирает [[…]] и **…** вокруг слов, оставляя сами слова."""
    if not text or not isinstance(text, str):
        return text or ""
    return _MARK_RE.sub(lambda m: m.group(1) if m.group(1) is not None else m.group(2), text)
