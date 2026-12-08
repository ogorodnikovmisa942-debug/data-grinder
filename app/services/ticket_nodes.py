"""Темы, которые показываются под вопросом билета: тема, совпадающая с самим вопросом, ничего не добавляет."""
import re

_NORM_RE = re.compile(r"[\W_]+", re.UNICODE)
_LEADING_NUM_RE = re.compile(r"^\s*(?:билет\s*)?\d+\s*[.)]\s*", re.IGNORECASE)


def _norm(text: str | None) -> str:
    """Без регистра, ё, знаков препинания, лишних пробелов и номера билета в начале («12. »)."""
    text = _LEADING_NUM_RE.sub("", text or "").lower().replace("ё", "е")
    return _NORM_RE.sub(" ", text).strip()


def distinct_topic_names(question: str | None, names: list[str]) -> list[str]:
    """Названия тем без тех, что повторяют вопрос билета (у готовых колод тема билета названа его вопросом)."""
    q = _norm(question)
    return [n for n in names if _norm(n) != q]
