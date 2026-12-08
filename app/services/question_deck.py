"""
Список вопросов с ответами → готовая колода (без ИИ и без книги).

Человек вставляет «вопрос, под ним свой ответ»: из каждой пары получается тема (название — вопрос), тезисы ответа
(пункты списка или предложения) и карточки самопроверки: по карточке на тезис и одна карточка «вопрос — полный ответ».
Колоду принимает deck_import.import_deck, он же создаёт план экзамена или зачёта. Модуль чистый: ни базы, ни сети.
"""
import hashlib
import re

from app.services.open_answer import points_from_bullets

DECK_FORMAT = "data-grinder-deck"
QUESTIONS_DECK_PREFIX = "questions_"
DECK_TITLE = "Вопросы"
MAX_THESES = 8              # тезисов из свободного ответа
MIN_THESIS_CHARS = 25       # совсем короткие предложения склеиваются с соседним
TITLE_CHARS = 80
DEFAULT_DAYS = 14

_SENTENCE_SPLIT = re.compile(r"(?<=[.!?;])\s+|\n+")
THESIS_CHARS = 300
# Сокращения, после которых точка не конец предложения. Сравнивается последнее слово целиком («режим.» ≠ «им.»).
_ABBREVIATIONS = frozenset({"т.е.", "т.к.", "т.н.", "напр.", "см.", "ст.", "п.", "им.", "проф.", "рис.", "табл."})
# Эти же сокращения нередко заканчивают предложение («… и т.д. Далее …»): склеиваем, только если дальше не заглавная буква.
_WEAK_ABBREVIATIONS = frozenset({"т.д.", "т.п.", "др.", "пр.", "гг.", "г.", "н.э.", "тыс.", "млн.", "млрд.", "руб.", "коп.", "кв.", "км."})
_SPACED_ABBREVIATIONS = {"т.": ("д.", "е.", "п.", "к.", "н."), "н.": ("э.",)}     # «т. д.», «т. е.», «н. э.»
_INITIAL = re.compile(r"^[A-ZА-ЯЁ]\.$")


def deck_id_for(subject: str) -> str:
    """Одна колода вопросов на предмет: повторная загрузка заменяет прежнюю, а не множит темы."""
    return QUESTIONS_DECK_PREFIX + hashlib.sha1((subject or "").strip().lower().encode("utf-8")).hexdigest()[:16]


def is_question_deck(deck_id: str | None) -> bool:
    return bool(deck_id) and str(deck_id).startswith(QUESTIONS_DECK_PREFIX)


def short_title(question: str, limit: int = TITLE_CHARS) -> str:
    """Название темы из вопроса: целиком, если короткий; иначе обрезка по слову с многоточием."""
    q = " ".join((question or "").split())
    if len(q) <= limit:
        return q
    cut = q[:limit].rsplit(" ", 1)[0].rstrip(" ,;:-—–")
    return (cut or q[:limit]) + "…"


def _ends_with_abbreviation(fragment: str, following: str = "") -> bool:
    """Заканчивается ли fragment сокращением (или инициалом), после которого following — продолжение того же предложения."""
    tokens = fragment.split()
    if not tokens:
        return False
    last = tokens[-1].lower()
    if len(tokens) > 1 and last in _SPACED_ABBREVIATIONS.get(tokens[-2].lower(), ()):
        last = tokens[-2].lower() + last                                  # «т. е.» → «т.е.»
    nxt = following.strip()
    if last in _ABBREVIATIONS or _INITIAL.match(tokens[-1]):
        return True
    if last in _WEAK_ABBREVIATIONS:
        return bool(nxt) and not nxt[0].isupper()
    return bool(nxt) and nxt.split()[0].lower() in _SPACED_ABBREVIATIONS.get(last, ())


def _cut_words(text: str, limit: int = THESIS_CHARS) -> str:
    """Обрезка по границе слова с многоточием, если текст длиннее limit."""
    if len(text) <= limit:
        return text
    cut = text[:limit].rsplit(None, 1)[0].rstrip(" ,;:-—–") if " " in text[:limit] else text[:limit]
    return cut + "…"


def _sentences(text: str) -> list[str]:
    parts: list[str] = []
    for piece in _SENTENCE_SPLIT.split(text or ""):
        piece = piece.strip()
        if not piece:
            continue
        if parts and _ends_with_abbreviation(parts[-1], piece):   # «т.е. …», «ст. 5», «А. С. Пушкин»: точка не конец предложения
            parts[-1] = f"{parts[-1]} {piece}"
        else:
            parts.append(piece)
    return parts


def answer_theses(answer: str, max_free: int = MAX_THESES) -> list[dict]:
    """Тезисы ответа: пункты списка («- тезис / вариант») как есть; свободный текст — по предложениям, не больше max_free
    (лишние соседние предложения склеиваются, очень короткие присоединяются к соседу). Всегда хотя бы один тезис, если ответ не пуст."""
    answer = (answer or "").strip()
    if not answer:
        return []
    bullets = points_from_bullets(answer)
    if bullets:
        return [{"text": b["text"], "variants": list(b.get("variants") or []), "weight": 1.0} for b in bullets]
    merged: list[str] = []
    for s in _sentences(answer):
        s = s.strip(" \t;")
        if not s:
            continue
        if merged and (len(merged[-1]) < MIN_THESIS_CHARS):
            merged[-1] = f"{merged[-1]} {s}"
        else:
            merged.append(s)
    if len(merged) > 1 and len(merged[-1]) < MIN_THESIS_CHARS:      # короткий хвост присоединяем к предыдущему
        tail = merged.pop()
        merged[-1] = f"{merged[-1]} {tail}"
    if len(merged) > max_free:
        size, extra = divmod(len(merged), max_free)
        grouped, pos = [], 0
        for i in range(max_free):
            take = size + (1 if i < extra else 0)
            grouped.append(" ".join(merged[pos:pos + take]))
            pos += take
        merged = grouped
    merged = [_cut_words(m) for m in merged if m] or [_cut_words(answer)]
    return [{"text": m, "variants": [], "weight": 1.0} for m in merged]


def _thesis_line(t: dict) -> str:
    return t["text"] + (f" ({', '.join(t['variants'])})" if t.get("variants") else "")


def _full_answer(theses: list[dict], answer: str) -> str:
    if len(theses) > 1 and points_from_bullets(answer):
        return "\n".join(f"• {_thesis_line(t)}" for t in theses)
    return answer.strip()


def build_question_deck(subject: str, items: list[dict], title: str | None = None) -> dict:
    """Колода из разобранного списка вопросов [{"question", "answer"}]. Вопросы с ответом становятся темами (номер = место в списке),
    без ответа — попадают в deck["unanswered"]: для них создаётся билет «нужен эталон», который пользователь впишет сам."""
    label = "Вопрос"
    topics, unanswered, used_titles = [], [], set()
    for n, it in enumerate(items, 1):
        question = " ".join((it.get("question") or "").split())[:500]
        answer = (it.get("answer") or "").strip()
        if not question:
            continue
        theses = answer_theses(answer)
        if not theses:
            unanswered.append({"n": n, "question": question})
            continue
        name = short_title(question)
        if name.lower() in used_titles:
            name = f"{name} ({n})"
        used_titles.add(name.lower())
        total = len(theses)
        cards = []
        if total > 1:
            for k, th in enumerate(theses, 1):
                cards.append({"id": f"q{n}_{k}", "text": f"{question} — пункт {k} из {total}"[:500], "translation": _thesis_line(th),
                              "secondary_text": f"{label} {n}", "distractors": [], "flags": []})
        cards.append({"id": f"q{n}_full", "text": question, "translation": _full_answer(theses, answer)[:3000],
                      "secondary_text": f"{label} {n}", "distractors": [], "flags": []})
        topics.append({
            "n": n, "key": f"q{n}", "title": name, "question": question, "section": label + "ы", "label": label,
            "summary": question if name != question else "", "outline": theses, "pretest": [], "cards": cards,
        })
    return {
        "format": DECK_FORMAT, "format_version": 1, "deck_id": deck_id_for(subject), "version": 1,
        "subject": subject, "title": (title or DECK_TITLE).strip()[:200],
        "exam": {"title": (title or "Билеты").strip()[:120], "default_days": DEFAULT_DAYS},
        "intro": [], "links": [], "topics": topics, "unanswered": unanswered, "plan": [], "changes": [],
    }
