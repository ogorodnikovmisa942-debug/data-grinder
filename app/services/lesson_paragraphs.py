"""
Уроки связным текстом и покрытие карточек уроком (без ИИ).

- paragraphize: экраны «один тезис — одна строка» собираются в абзацы по 3-5 тезисов, фразы склеиваются в сплошной текст;
  вопрос экрана (ask) остаётся у экрана с его тезисом (не больше одного на экран), карточки экранов объединяются;
- ensure_card_coverage: карточка, ответа которой нет в тексте урока, получает фразу «вопрос? ответ» — в самый похожий
  экран или в финальный экран «Ещё важно»;
- append_uncovered: то же для уроков от ИИ — недостающие факты дописываются короткими экранами в конец.
"""
import copy
import math
import re

from app.services.ai_gateway import coverage
from app.services.blur_markup import strip_blur_markup

LESSON_FORMAT = 1                 # метка "para": урок собран абзацами; у старых (по тезису на экран) ключа нет
THESES_PER_SCREEN = 4             # целевой размер абзаца
MAX_BODY_SCREENS = 4              # абзацев (без вступления и «Ещё важно»)
COVER_MIN = 0.6                   # доля значимых слов ответа, чтобы карточка считалась покрытой экраном
PLACE_MIN = 0.3                   # доля слов факта, общих с экраном, чтобы вписать факт в этот экран
MAX_FACTS_PER_EXTRA = 3
EXTRA_LEAD = "Ещё важно."

_DEFINITION_RE = re.compile(r"^(?:что\s+такое|что\s+означает|что\s+значит|кто\s+такой|кто\s+такие|что\s+называют)\s+(.+?)\s*\??$",
                            re.IGNORECASE | re.DOTALL)


def _get(card, name, default=None):
    return card.get(name, default) if isinstance(card, dict) else getattr(card, name, default)


def _capitalize(s: str) -> str:
    for i, ch in enumerate(s):
        if ch.isalpha():
            return s[:i] + ch.upper() + s[i + 1:]
    return s


def _lower_first(s: str) -> str:
    # Аббревиатуры («КГС», «ПИКоАП») не трогаем
    return s if s[:2].isupper() else s[:1].lower() + s[1:]


def sentence(text: str) -> str:
    """Тезис → предложение: с заглавной буквы, с точкой в конце, без пунктов списка."""
    t = re.sub(r"\s+", " ", str(text or "")).strip()
    t = re.sub(r"^(?:[-–—•*]|\d+[.)])\s+", "", t).rstrip(" ;,:")
    if not t:
        return ""
    t = _capitalize(t)
    return t if t[-1] in ".!?…" else t + "."


def fact_sentence(card) -> str:
    """Факт карточки прозой: определение «X — это Y.», иначе «Вопрос? Ответ.»."""
    q = re.sub(r"\s+", " ", strip_blur_markup(str(_get(card, "text") or ""))).strip()
    a = re.sub(r"\s+", " ", strip_blur_markup(str(_get(card, "translation") or ""))).strip()
    if not a:
        return ""
    a_clean = a.rstrip(" ;,")
    m = _DEFINITION_RE.match(q)
    if m:
        body = re.sub(r"^это\s+", "", a_clean, flags=re.IGNORECASE)
        return sentence(f"{m.group(1).strip()} — это {_lower_first(body)}")
    if not q:
        return sentence(a_clean)
    q = q if q[-1] in "?!.…" else q + "?"
    return f"{_capitalize(q)} {sentence(a_clean)}"


def _stems(text: str) -> set[str]:
    return set(coverage.stems(text))


def _screen_stems(s: dict) -> set[str]:
    ask = s.get("ask") if isinstance(s.get("ask"), dict) else {}
    opts = ask.get("options") or []
    if ask.get("kind") == "choose" and isinstance(ask.get("answer"), int) and 0 <= ask["answer"] < len(opts):
        right = opts[ask["answer"]]
    else:
        right = ask.get("answer") if isinstance(ask.get("answer"), str) else ""
    return _stems(f"{s.get('say') or ''} {ask.get('q') or ''} {right}")


def card_coverage(card, screens: list[dict]) -> tuple[float, int | None]:
    """Лучший экран для ответа карточки: (доля слов ответа на экране, индекс экрана)."""
    answer = {"translation": strip_blur_markup(str(_get(card, "translation") or ""))}
    best, idx = 0.0, None
    for i, s in enumerate(screens):
        score = coverage.card_in_lesson(answer, _screen_stems(s))
        if score > best:
            best, idx = score, i
    return best, idx


def _attach(screen: dict, cid) -> None:
    if cid is not None and cid not in screen.setdefault("cards", []):
        screen["cards"].append(cid)


def _group_sizes(n: int) -> list[int]:
    """Размеры абзацев для n тезисов: ~THESES_PER_SCREEN в абзаце, от 2 до MAX_BODY_SCREENS абзацев (если тезисов хватает)."""
    if n <= 0:
        return []
    groups = min(MAX_BODY_SCREENS, max(2 if n >= 4 else 1, math.ceil(n / (THESES_PER_SCREEN + 1))))
    base, extra = divmod(n, groups)
    return [base + (1 if i < extra else 0) for i in range(groups)]


def paragraphize(lesson: dict, cards: list | None = None) -> dict:
    """Урок «по тезису на экран» → урок абзацами. Первый экран (вступление) остаётся; остальные собираются в группы,
    ask берётся первый в группе (остальные отбрасываются), cards объединяются. Карточки без покрытия вписываются в текст."""
    out = copy.deepcopy(lesson)
    src = [s if isinstance(s, dict) else {"say": str(s)} for s in out.get("screens") or []]
    out["para"] = LESSON_FORMAT
    if len(src) <= 2:
        out["screens"] = src
        return out
    screens = [src[0]]
    pos = 0
    body = src[1:]
    for size in _group_sizes(len(body)):
        chunk = body[pos:pos + size]
        pos += size
        sents = [x for x in (sentence(s.get("say")) for s in chunk) if x]
        screen = {"say": " ".join(sents), "emo": "talk", "focus": []}
        for s in chunk:
            screen["focus"] = list(dict.fromkeys(screen["focus"] + list(s.get("focus") or [])))[:3]
            for cid in s.get("cards") or []:
                _attach(screen, cid)
        ask = next((s["ask"] for s in chunk if isinstance(s.get("ask"), dict) and s["ask"]), None)
        if ask:
            screen["ask"] = ask
            _attach(screen, ask.get("card_id"))
        screens.append(screen)
    screens[-1]["emo"] = "happy"
    out["screens"] = screens
    if cards:
        ensure_card_coverage(out, cards)
    return out


def ensure_card_coverage(lesson: dict, cards: list) -> dict:
    """Каждая карточка узла должна быть названа в уроке: ответ >= COVER_MIN слов на одном экране. Недостающие факты
    вписываются в самый похожий экран (кроме вступления) или в финальный экран «Ещё важно». Меняет lesson на месте;
    возвращает {"cards", "covered", "added_inline", "added_extra"}."""
    screens = lesson.get("screens") or []
    stat = {"cards": len(cards), "covered": 0, "added_inline": 0, "added_extra": 0}
    leftovers: list[tuple] = []
    for c in cards:
        cid = _get(c, "id")
        score, idx = card_coverage(c, screens)
        if score >= COVER_MIN and idx is not None:
            stat["covered"] += 1
            _attach(screens[idx], cid)
            continue
        fact = fact_sentence(c)
        if not fact:
            continue
        fs = _stems(fact)
        best, best_i = 0.0, None
        for i, s in enumerate(screens):
            if i == 0 and len(screens) > 1:
                continue
            sim = len(fs & _screen_stems(s)) / max(1, len(fs))
            if sim > best:
                best, best_i = sim, i
        if best_i is not None and best >= PLACE_MIN:
            screens[best_i]["say"] = f"{screens[best_i]['say']} {fact}".strip()
            _attach(screens[best_i], cid)
            stat["added_inline"] += 1
        else:
            leftovers.append((cid, fact))
    stat["added_extra"] = len(leftovers)
    if leftovers:
        if len(screens) > 1 and screens[-1].get("emo") == "happy":
            screens[-1]["emo"] = "talk"
        screens.append({"say": f"{EXTRA_LEAD} " + " ".join(f for _, f in leftovers), "emo": "happy", "focus": [],
                        "cards": [cid for cid, _ in leftovers if cid is not None]})
    lesson["screens"] = screens
    return stat


def append_uncovered(lesson: dict | None, cards: list) -> dict:
    """Урок от ИИ: карточки без покрытия получают короткие экраны-факты в конце (по MAX_FACTS_PER_EXTRA на экран), без вызова ИИ.
    Экраны добавляются в lesson["screens"] на месте; возвращает счётчики."""
    stat = {"cards": len(cards or []), "covered": 0, "added_inline": 0, "added_extra": 0}
    if not isinstance(lesson, dict) or not lesson.get("screens") or not cards:
        return stat
    screens = lesson["screens"]
    missing: list[tuple] = []
    for c in cards:
        score, _idx = card_coverage(c, screens)
        if score >= COVER_MIN:
            stat["covered"] += 1
            continue
        fact = fact_sentence(c)
        if fact:
            missing.append((_get(c, "id"), fact))
    for i in range(0, len(missing), MAX_FACTS_PER_EXTRA):
        part = missing[i:i + MAX_FACTS_PER_EXTRA]
        screens.append({"say": (f"{EXTRA_LEAD} " if i == 0 else "") + " ".join(f for _, f in part), "emo": "talk", "focus": [],
                        "cards": [cid for cid, _ in part if cid is not None]})
    stat["added_extra"] = len(missing)
    return stat


def needs_rebuild(lesson: dict | None) -> bool:
    """Урок колоды старого формата: без метки para, без вопросов и подсветки, с экранами-тезисами (не абзацами)."""
    if not isinstance(lesson, dict) or lesson.get("para") or len(lesson.get("screens") or []) <= 2:
        return False
    for s in lesson["screens"]:
        if not isinstance(s, dict) or s.get("ask") or s.get("focus") or s.get("visual"):
            return False
    return True


__all__ = ["paragraphize", "ensure_card_coverage", "append_uncovered", "fact_sentence", "sentence", "needs_rebuild", "card_coverage"]
