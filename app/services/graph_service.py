"""Нормализация названий предметов."""
import re
import unicodedata

DEFAULT_SUBJECT = "general"
_SUBJECT_SLASHES = re.compile(r"\s*[/\\]\s*")
_SUBJECT_DROP = re.compile(r"[?#]")


def canonical_subject_text(subject: str | None) -> str:
    """Единая форма названия предмета: NFC, нижний регистр, пробелы (в т.ч. неразрывные) схлопнуты, «/» и «\\» → «-»,
    «?» и «#» убраны (они ломают маршруты и адреса). «ё» не сводится к «е»: иначе расщепились бы уже сохранённые данные.
    Пустая строка остаётся пустой."""
    s = unicodedata.normalize("NFC", subject or "")
    s = _SUBJECT_SLASHES.sub("-", s)
    s = _SUBJECT_DROP.sub("", s)
    return " ".join(s.split()).lower()


def normalize_subject(subject: str | None) -> str:
    """Каноническое название предмета; пустое превращается в «general»."""
    return canonical_subject_text(subject) or DEFAULT_SUBJECT


def resolve_subject_alias(subject_slug: str) -> str:
    """Предмет — это ровно то название, которое ввёл пользователь, в канонической форме (см. normalize_subject).
    Пустое название даёт «general», как и normalize_subject; вызывающий, которому пустой предмет не нужен, проверяет это заранее."""
    return normalize_subject(subject_slug)


def get_all_subject_aliases(subject_slug: str) -> list[str]:
    """Названия, под которыми карточки предмета лежат в базе. Таблиц «синонимов» нет: предмет один, как назван."""
    return [resolve_subject_alias(subject_slug)]
