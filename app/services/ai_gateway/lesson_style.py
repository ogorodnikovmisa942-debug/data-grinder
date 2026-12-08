"""
Стиль текста урока без ИИ: поиск «воды» (вежливые вступления, «давай разберёмся»), деление длинной реплики на экраны
и сжатие текста вдвое для варианта эксперимента «compressed».

Всё здесь детерминировано и дёшево: работает и на свежих уроках (после ответа модели), и на старых уроках из базы.
"""
import re

# Промпт урока просит не больше 30 слов на экран; программа делит экран, только если модель заметно вышла за предел
MAX_SAY_WORDS = 30
SPLIT_SAY_WORDS = 40

# Фразы-«вода»: вступления и связки, которые ничего не сообщают. Мозг узнаёт по ним сгенерированный текст и перестаёт читать.
FILLER_PATTERNS: list[str] = [
    r"давай(?:те)?\s+(?:же\s+)?(?:разбер[её]мся|разберем|посмотрим|начн[её]м|вспомним|поговорим|подумаем|представим|узнаем|изучим|выясним|рассмотрим)",
    r"сегодня\s+мы\s+(?:с\s+тобой\s+|с\s+вами\s+)?(?:поговорим|узнаем|разбер[её]м|изучим|познакомимся|рассмотрим)",
    r"в\s+этом\s+(?:уроке|разделе|блоке)",
    r"в\s+(?:этой|данной)\s+теме",
    r"(?:это\s+)?(?:очень\s+)?важно\s+(?:понимать|понять|знать|помнить|отметить)",
    r"(?:стоит|следует|необходимо|нужно)\s+(?:отметить|подчеркнуть|сказать)",
    r"не\s+секрет,?\s+что",
    r"(?:отличный|хороший|интересный|правильный)\s+вопрос",
    r"представь(?:те)?\s+себе",
    r"добро\s+пожаловать",
    r"ну\s+что\s*ж",
    r"поехали",
    r"приступим",
    r"не\s+(?:волнуйся|волнуйтесь|бойся|бойтесь|переживай|переживайте)",
    r"(?:это\s+)?(?:совсем\s+|вовсе\s+)?не\s+(?:так\s+)?сложно",
    r"вс[её]\s+(?:очень\s+)?просто",
    r"как\s+(?:ты\s+|вы\s+)?(?:уже\s+)?(?:знаешь|знаете|наверное\s+знаешь|наверное\s+знаете)",
    r"наверняка\s+(?:ты|вы)\s+(?:слышал|слышали|знаешь|знаете)",
    r"(?:итак|в\s+общем|короче\s+говоря|таким\s+образом),?\s*(?=[а-яёa-z])",
    r"прежде\s+чем\s+(?:начать|мы\s+начн[её]м|начн[её]м)",
    r"(?:интересно|любопытно),?\s+правда\?",
]
FILLER_RE = re.compile(r"(?<![а-яёa-z])(?:" + "|".join(FILLER_PATTERNS) + r")", re.IGNORECASE)

# Мягкие «заходы» в начале фразы: в сжатом варианте выбрасываются, в обычном остаются (это ещё не вода, но и не смысл)
SOFT_LEAD_RE = re.compile(
    r"^(?:смотри|смотрите|представь|представьте|кстати|короче|так\s+вот|слушай|слушайте|знаешь\s+что|итак|в\s+общем|окей|ок)"
    r"\s*[,:—–-]?\s+", re.IGNORECASE)

_SENT_SPLIT_RE = re.compile(r"(?<=[.!?…])\s+(?=[«\"(A-ZА-ЯЁ])")
_WORD_RE = re.compile(r"[\wёЁ]+(?:[-'][\wёЁ]+)*", re.UNICODE)
_STEM_LEN = 5


def words(text: str) -> list[str]:
    return _WORD_RE.findall(text or "")


def word_count(text: str) -> int:
    return len(words(text))


def split_sentences(text: str) -> list[str]:
    text = re.sub(r"\s+", " ", str(text or "")).strip()
    if not text:
        return []
    return [s.strip() for s in _SENT_SPLIT_RE.split(text) if s.strip()]


def find_filler(text: str) -> list[str]:
    """Все фразы-«вода» в тексте (в нижнем регистре). Пустой список — текст чистый."""
    return [m.group(0).strip().lower() for m in FILLER_RE.finditer(text or "")]


def has_filler(text: str) -> bool:
    return bool(FILLER_RE.search(text or ""))


def _capitalize(s: str) -> str:
    for i, ch in enumerate(s):
        if ch.isalpha():
            return s[:i] + ch.upper() + s[i + 1:]
    return s


def _content_words(text: str) -> int:
    return sum(1 for w in words(text) if len(w) >= 3)


def strip_sentence_filler(sentence: str) -> str:
    """Убирает «воду» из одной фразы. Пустая строка — фраза целиком была водой.
    Вырезается только заход в начале фразы, отделённый знаком («Итак, …», «Давай разберёмся: …»): вырезка из середины
    ломает грамматику («Представь себе тележку» → «Тележку»). Такие фразы ловит find_filler при проверке ответа модели."""
    sentence = str(sentence or "").strip()
    if _content_words(FILLER_RE.sub(" ", sentence)) < 2:
        return ""                                  # «Сегодня мы поговорим о массе.» — фраза только объявляет тему
    cleaned = sentence
    while True:
        m = FILLER_RE.match(cleaned)
        if not m:
            break
        rest = cleaned[m.end():]
        if not (m.group(0).rstrip().endswith(",") or re.match(r"^\s*(?:[,:;—–!.…?-]|$)", rest)):
            break
        cleaned = re.sub(r"^[\s,:;—–\-!.…?]+", "", rest)
    if _content_words(cleaned) < 2 or not re.search(r"[\wёЁ]", cleaned):
        return ""
    return _capitalize(cleaned) if cleaned != sentence else sentence


def strip_filler(text: str) -> str:
    """Текст без фраз-«воды»: пустые после чистки фразы выпадают. Если вычищено всё, возвращает исходный текст."""
    if not has_filler(text):
        return str(text or "").strip()
    kept = [c for c in (strip_sentence_filler(s) for s in split_sentences(text)) if c]
    return " ".join(kept) if kept else str(text or "").strip()


def validate_lesson_text(lesson: dict | None) -> list[dict]:
    """Проверка урока на «воду»: [{"screen": i, "phrases": [...]}] для каждого экрана с найденными фразами."""
    problems = []
    for i, s in enumerate((lesson or {}).get("screens") or []):
        if not isinstance(s, dict):
            continue
        ask = s.get("ask") if isinstance(s.get("ask"), dict) else {}
        found = find_filler(" ".join([str(s.get("say") or ""), str(ask.get("q") or "")]))
        if found:
            problems.append({"screen": i, "phrases": found})
    return problems


def split_long_text(text: str, max_words: int = MAX_SAY_WORDS, split_over: int = SPLIT_SAY_WORDS) -> list[str]:
    """Одна мысль — один экран: текст длиннее split_over слов делится по фразам на куски до max_words слов.
    Одна слишком длинная фраза режется по «;» или « — », слова не обрываются никогда."""
    text = re.sub(r"\s+", " ", str(text or "")).strip()
    if word_count(text) <= split_over:
        return [text] if text else []
    pieces: list[str] = []
    for sent in split_sentences(text):
        if word_count(sent) > split_over:
            parts = [p.strip() for p in re.split(r"(?<=;)\s+|\s+—\s+(?=[^—]{20,})", sent) if p.strip()]
            if len(parts) > 1 and all(word_count(p) >= 4 for p in parts):
                pieces += [_capitalize(p.rstrip(";").strip()) for p in parts]
                continue
        pieces.append(sent)
    chunks: list[str] = []
    current = ""
    for p in pieces:
        if current and word_count(current) + word_count(p) > max_words:
            chunks.append(current)
            current = p
        else:
            current = f"{current} {p}".strip()
    if current:
        chunks.append(current)
    return chunks


def _stems(text: str) -> set[str]:
    return {w.lower().replace("ё", "е")[:_STEM_LEN] for w in words(text) if len(w) >= 3}


def _sentence_value(sentence: str, protect: set[str]) -> float:
    """Чем больше в фразе фактов (ответы карточек, числа, имена), тем дороже её выбросить."""
    stems = _stems(sentence)
    score = 3.0 * len(stems & protect) + 2.0 * len(re.findall(r"\d", sentence)) ** 0.5
    score += sum(1 for w in words(sentence)[1:] if w[:1].isupper()) * 0.7
    if sentence.rstrip().endswith("?"):
        score -= 2.0                          # риторический вопрос: на него уже ответил вопрос экрана
    if has_filler(sentence):
        score -= 3.0
    return score


def compress_text(text: str, ratio: float = 0.5, protect: set[str] | None = None) -> str:
    """Сжатие без ИИ: без «воды» и мягких заходов, затем выбрасываем наименее ценные фразы, пока текст длиннее ratio
    от исходного. Самая ценная фраза остаётся всегда, порядок фраз сохраняется."""
    original = re.sub(r"\s+", " ", str(text or "")).strip()
    if not original:
        return original
    target = max(6, int(round(word_count(original) * ratio)))
    protect = protect or set()
    sentences = []
    for s in split_sentences(strip_filler(original)):
        s2 = SOFT_LEAD_RE.sub("", s).strip()
        sentences.append(_capitalize(s2) if _content_words(s2) >= 2 else s)
    if not sentences:
        return original
    values = [_sentence_value(s, protect) for s in sentences]
    keep = list(range(len(sentences)))
    while len(keep) > 1 and sum(word_count(sentences[i]) for i in keep) > target:
        weakest = min(keep, key=lambda i: (values[i], -i))
        keep.remove(weakest)
    return " ".join(sentences[i] for i in keep)


__all__ = [
    "MAX_SAY_WORDS", "SPLIT_SAY_WORDS", "FILLER_PATTERNS", "FILLER_RE",
    "words", "word_count", "split_sentences", "find_filler", "has_filler", "strip_filler", "strip_sentence_filler",
    "validate_lesson_text", "split_long_text", "compress_text",
]
