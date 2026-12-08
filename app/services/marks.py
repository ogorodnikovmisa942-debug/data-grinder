"""
Пометки пользователя на карточках и билетах: «⚡ изменилось» и «★ важно».
Хранятся списком кодов в cards.marks / exam_tickets.marks. Готовые колоды помечают «⚡» через cards.change_id и
exam_tickets.changes: это тот же «⚡», отдельно его записывать не нужно.
"""
from sqlalchemy import String, cast, or_

MARK_FLASH = "flash"
MARK_STAR = "star"
MARKS = (MARK_FLASH, MARK_STAR)
MARK_LABELS = {MARK_FLASH: "⚡ изменилось", MARK_STAR: "★ важно"}


def parse_marks(raw: str | None = None, only_changes: bool = False) -> list[str]:
    """Фильтр из запроса: «flash», «star» или «flash,star»; only_changes=true — прежнее имя фильтра «⚡»."""
    out = [m for m in dict.fromkeys(x.strip() for x in (raw or "").split(",")) if m in MARKS]
    if only_changes and MARK_FLASH not in out:
        out.append(MARK_FLASH)
    return out


def card_marks(card) -> list[str]:
    own = set(card.marks or [])
    if card.change_id:
        own.add(MARK_FLASH)
    return [m for m in MARKS if m in own]


def ticket_marks(ticket) -> list[str]:
    own = set(ticket.marks or [])
    if ticket.changes:
        own.add(MARK_FLASH)
    return [m for m in MARKS if m in own]


def set_mark(current, mark: str, on: bool) -> list[str]:
    """Новый список пометок: повторная установка и повторное снятие ничего не меняют."""
    marks = set(current or [])
    if on:
        marks.add(mark)
    else:
        marks.discard(mark)
    return [m for m in MARKS if m in marks]


def card_marks_clause(card_model, marks: list[str]):
    """SQL-условие «у карточки есть любая из пометок»."""
    parts = []
    for m in marks:
        parts.append(cast(card_model.marks, String).like(f'%"{m}"%'))
        if m == MARK_FLASH:
            parts.append(card_model.change_id.isnot(None))
    return or_(*parts)
