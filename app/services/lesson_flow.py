"""
Урок как серия вопросов: «вопрос/действие → короткое объяснение как ответ на попытку → следующая мысль».

- normalize_ask: проверка действия экрана из ответа модели (выбрать вариант, вписать слово, подумать);
- present_lesson: урок для показа — старые уроки (только реплики) получают действия эвристически, длинные реплики делятся
  на экраны, экраны связываются с карточками (для «карточек из понимания»), вариант «compressed» сжимается без ИИ;
- assign_variant: детерминированное назначение варианта подачи текста для эксперимента;
- experiment_summary: сводка эксперимента для админки.
"""
import copy
import hashlib
import random
import re
from statistics import median

from app.core.config import settings
from app.services.ai_gateway import coverage
from app.services.ai_gateway.lesson_style import compress_text, split_long_text, word_count
from app.services import lesson_paragraphs
from app.services.blur_markup import strip_blur_markup

VARIANTS = ("typing", "instant", "compressed")
DEFAULT_VARIANT = "instant"
ASK_KINDS = ("choose", "type", "think")
EVENT_KINDS = {"open", "screen", "skip", "typing_skip", "answer", "surprise", "analogy", "analogy_skip", "close", "complete",
               "context_saved", "context_skipped"}
CARD_LINK_MIN = 0.6          # доля значимых слов ответа карточки, которые должны быть на экране, чтобы экран «учил» эту карточку
SKIM_MS_PER_WORD = 120       # быстрее этого текст не читают, а пролистывают (≈ 500 слов в минуту)
MAX_OPTION_CHARS = 120


# ---------------------------------------------------------------------------
# Вариант подачи текста
# ---------------------------------------------------------------------------

def assign_variant(user_id: str, node_id: int | None = None, mode: str | None = None) -> str:
    """typing | instant | compressed. mode: off (всем instant), user (по пользователю), lesson (по паре пользователь + урок)."""
    mode = (mode if mode is not None else settings.LESSON_TEXT_AB or "off").lower()
    if mode not in ("user", "lesson"):
        return DEFAULT_VARIANT
    key = f"lesson-text-v1:{user_id}" + (f":{node_id}" if mode == "lesson" else "")
    bucket = int(hashlib.sha256(key.encode("utf-8")).hexdigest()[:8], 16) % len(VARIANTS)
    return VARIANTS[bucket]


# ---------------------------------------------------------------------------
# Действие экрана
# ---------------------------------------------------------------------------

def _clean_option(text) -> str:
    t = re.sub(r"\s+", " ", str(text or "")).strip()
    return t.rstrip(".").strip() if len(t) <= MAX_OPTION_CHARS else t[:MAX_OPTION_CHARS].rstrip()


def _norm(text: str) -> str:
    return re.sub(r"\s+", " ", str(text or "").lower().replace("ё", "е")).strip(" .,;:!?«»\"")


def _clean_why_not(text) -> str:
    """«Вы выбрали X — но …»: пояснение продолжает эту фразу, поэтому лишнее «но» в начале снимается."""
    t = re.sub(r"\s+", " ", str(text or "")).strip()
    t = re.sub(r"^(?:но|однако|нет)\s*[,:—-]?\s+", "", t, flags=re.IGNORECASE)
    return t[:200]


def normalize_ask(raw, seed: str = "") -> dict | None:
    """Действие экрана или None. Формы ответа модели:
    {"q", "options", "answer", "why_not"} — выбрать; {"q", "type": "слово"} — вписать; {"q"} — подумать и раскрыть."""
    if not isinstance(raw, dict):
        return None
    q = re.sub(r"\s+", " ", str(raw.get("q") or "")).strip()
    if not q:
        return None
    kind = str(raw.get("kind") or "").strip().lower()
    typed = raw.get("type") if isinstance(raw.get("type"), str) else None
    if not kind:
        kind = "choose" if raw.get("options") else ("type" if (typed or isinstance(raw.get("answer"), str)) else "think")
    if kind == "choose":
        options = [_clean_option(o) for o in (raw.get("options") or []) if _clean_option(o)]
        try:
            answer = int(raw.get("answer"))
        except (TypeError, ValueError):
            return None
        if not (2 <= len(options) <= 4) or not (0 <= answer < len(options)) or len({_norm(o) for o in options}) != len(options):
            return None
        why = list(raw.get("why_not") or [])
        why = [_clean_why_not(why[i]) if i < len(why) else "" for i in range(len(options))]
        why[answer] = ""
        # Модель почти всегда ставит верный вариант первым: перемешиваем детерминированно
        order = list(range(len(options)))
        random.Random(f"{seed}|{q}").shuffle(order)
        out = {"kind": "choose", "q": q, "options": [options[i] for i in order], "answer": order.index(answer),
               "why_not": [why[i] for i in order]}
    elif kind == "type":
        answer = _clean_option(typed if typed is not None else raw.get("answer"))
        if not answer or word_count(answer) > 3:
            return None
        accept = [_clean_option(a) for a in (raw.get("accept") or []) if _clean_option(a)][:5]
        out = {"kind": "type", "q": q, "answer": answer, "accept": accept}
    elif kind == "think":
        out = {"kind": "think", "q": q}
    else:
        return None
    if raw.get("card_id") is not None:
        out["card_id"] = raw.get("card_id")
    return out


# ---------------------------------------------------------------------------
# Старые уроки: действия по эвристике
# ---------------------------------------------------------------------------

def _get(card, name, default=None):
    return card.get(name, default) if isinstance(card, dict) else getattr(card, name, default)


def _short_answer(translation: str) -> str:
    return _clean_option(translation)


def _find_word(haystack: str, needle: str) -> int:
    """Позиция needle в haystack как целых слов, без учёта регистра и ё/е; -1 — нет."""
    h = haystack.lower().replace("ё", "е")
    n = needle.lower().replace("ё", "е")
    m = re.search(r"(?<![\w])" + re.escape(n) + r"(?![\w])", h)
    return m.start() if m else -1


def cloze_from_cards(say: str, cards: list, used: set, seed: str = "") -> dict | None:
    """Экран, в котором прямо назван короткий ответ карточки, становится вопросом с пропуском:
    варианты — ответ и дистракторы карточки, без дистракторов — вписать слово."""
    for c in cards:
        cid = _get(c, "id")
        if cid in used:
            continue
        ans = _short_answer(strip_blur_markup(_get(c, "translation") or ""))
        if len(ans) < 2 or word_count(ans) > 4 or len(ans) > 0.6 * len(say):
            continue
        pos = _find_word(say, ans)
        if pos < 0:
            continue
        q = f"{say[:pos]}___{say[pos + len(ans):]}"
        distractors = []
        for d in _get(c, "distractors") or []:
            d = _short_answer(d)
            if d and _norm(d) != _norm(ans) and _norm(d) not in {_norm(x) for x in distractors}:
                distractors.append(d)
        used.add(cid)
        if len(distractors) >= 2:
            ask = normalize_ask({"q": q, "options": [ans] + distractors[:2], "answer": 0}, seed=f"{seed}|{cid}")
        elif word_count(ans) <= 2:
            ask = normalize_ask({"q": q, "type": ans})
        else:
            ask = None
        if ask:
            ask["card_id"] = cid
            ask["auto"] = True
            return ask
    return None


def _screen_text(s: dict) -> str:
    ask = s.get("ask") or {}
    opts = ask.get("options") or []
    right = opts[ask["answer"]] if ask.get("kind") == "choose" and 0 <= ask.get("answer", -1) < len(opts) else (ask.get("answer") or "")
    return f"{s.get('say') or ''} {ask.get('q') or ''} {right}"


def link_cards(screens: list[dict], cards: list) -> None:
    """Каждой карточке — экран, который лучше всех называет её ответ (не ниже CARD_LINK_MIN): screen["cards"] = [id, ...]."""
    stems = [set(coverage.stems(_screen_text(s))) for s in screens]
    for s in screens:
        s["cards"] = []
    for c in cards:
        cid = _get(c, "id")
        card = {"translation": strip_blur_markup(_get(c, "translation") or "")}
        best, best_score = None, 0.0
        for i, st in enumerate(stems):
            score = coverage.card_in_lesson(card, st)
            if score > best_score:
                best, best_score = i, score
        explicit = next((i for i, s in enumerate(screens) if (s.get("ask") or {}).get("card_id") == cid), None)
        if explicit is not None:
            best, best_score = explicit, 1.0
        if best is not None and best_score >= CARD_LINK_MIN and cid not in screens[best]["cards"]:
            screens[best]["cards"].append(cid)


def present_lesson(lesson: dict | None, cards: list | None = None, variant: str = DEFAULT_VARIANT, seed: str = "",
                   convert: bool = True) -> dict | None:
    """Урок для показа. Исходный урок в базе не меняется.
    - экран без действия: вопрос-«крючок» («…почему?») + следующий экран = «подумайте → ответ»; реплика с коротким ответом
      карточки = вопрос с пропуском; остальные экраны остаются просто текстом (старые уроки показываются как раньше);
    - реплика длиннее SPLIT_SAY_WORDS слов делится на экраны по фразам (одна мысль — один экран);
    - variant == "compressed": каждая реплика вдвое короче, без вступлений и «воды» (факты карточек защищены)."""
    if not isinstance(lesson, dict) or not lesson.get("screens"):
        return lesson
    cards = list(cards or [])
    out = copy.deepcopy(lesson)
    src = [s if isinstance(s, dict) else {"say": str(s)} for s in out.get("screens") or []]
    protect = set()
    for c in cards:
        protect.update(w for w in coverage.stems(strip_blur_markup(_get(c, "translation") or "")))

    used: set = set()
    screens: list[dict] = []
    i = 0
    while i < len(src):
        s = dict(src[i])
        i += 1
        s["say"] = str(s.get("say") or "").strip()
        ask = normalize_ask(s.get("ask"), seed=seed) if s.get("ask") else None
        if ask and ask.get("card_id") is not None:
            used.add(ask["card_id"])
        if ask is None and convert:
            nxt = src[i] if i < len(src) else None
            if (s["say"].endswith("?") and word_count(s["say"]) <= 35 and not s.get("visual")
                    and isinstance(nxt, dict) and not nxt.get("ask") and str(nxt.get("say") or "").strip()):
                # «Крючок» без ответа + следующий экран: сначала подумать, потом прочитать ответ
                ask = {"kind": "think", "q": s["say"], "auto": True}
                focus = list(dict.fromkeys(list(s.get("focus") or []) + list(nxt.get("focus") or [])))[:3]
                s = {**nxt, "say": str(nxt.get("say") or "").strip(), "focus": focus}
                i += 1
            else:
                ask = cloze_from_cards(s["say"], cards, used, seed=seed)
        if ask:
            s["ask"] = ask
        else:
            s.pop("ask", None)
        if variant == "compressed" and s["say"]:
            s["say"] = compress_text(s["say"], 0.5, protect)
        # Урок-абзацы (колода): текст не режем на строки, абзац читается целиком
        chunks = [s["say"]] if out.get("para") else (split_long_text(s["say"]) or [s["say"]])
        s["say"] = chunks[0]
        screens.append(s)
        for extra in chunks[1:]:
            screens.append({"say": extra, "emo": "talk", "focus": list(s.get("focus") or [])})

    link_cards(screens, cards)
    lesson_paragraphs.annotate_accents(screens, cards)     # цветовые акценты прямо в тексте; разметка [[ ]] / ** ** снимается
    out["screens"] = screens
    out["format"] = 2
    return out


def lesson_words(lesson: dict | None) -> int:
    return sum(word_count(str(s.get("say") or "")) for s in (lesson or {}).get("screens") or [] if isinstance(s, dict))


# ---------------------------------------------------------------------------
# Сводка эксперимента
# ---------------------------------------------------------------------------

def experiment_summary(events: list) -> dict:
    """events — строки LearningEvent (или dict с теми же полями). Возвращает сводку по вариантам подачи текста."""
    per: dict[str, dict] = {v: {"users": set(), "opened": set(), "completed": set(), "screens": 0, "ms_per_word": [],
                                "skimmed": 0, "skips": 0, "typing_skips": 0, "answers": 0, "correct": 0, "closed": set()}
                            for v in VARIANTS}
    actions = {"card_rewrite": 0, "card_reject": 0, "card_restore": 0, "analogy": 0, "surprise": 0}
    for e in events:
        kind = _get(e, "kind")
        if kind in actions:
            actions[kind] += 1
        v = _get(e, "variant")
        if v not in per:
            continue
        p = per[v]
        user, node = _get(e, "user_id"), _get(e, "node_id")
        p["users"].add(user)
        if kind == "open":
            p["opened"].add((user, node))
        elif kind == "complete":
            p["completed"].add((user, node))
        elif kind == "close":
            p["closed"].add((user, node))
        elif kind == "screen":
            p["screens"] += 1
            words, ms = _get(e, "words") or 0, _get(e, "duration_ms") or 0
            if words > 0 and ms > 0:
                mpw = ms / words
                p["ms_per_word"].append(mpw)
                if mpw < SKIM_MS_PER_WORD:
                    p["skimmed"] += 1
        elif kind == "skip":
            p["skips"] += 1
        elif kind == "typing_skip":
            p["typing_skips"] += 1
        elif kind == "answer":
            p["answers"] += 1
            if (_get(e, "payload") or {}).get("correct"):
                p["correct"] += 1
    variants = {}
    for v, p in per.items():
        opened = len(p["opened"] | p["completed"])
        timed = p["ms_per_word"]
        variants[v] = {
            "users": len(p["users"]),
            "lessons_opened": opened,
            "lessons_completed": len(p["completed"]),
            "completion_rate": round(len(p["completed"]) / opened, 3) if opened else None,
            "abandoned": len(p["closed"] - p["completed"]),
            "screens_read": p["screens"],
            "median_ms_per_word": round(median(timed)) if timed else None,
            "skim_share": round(p["skimmed"] / len(timed), 3) if timed else None,
            "skips": p["skips"],
            "typing_skips": p["typing_skips"],
            "skips_per_lesson": round((p["skips"] + p["typing_skips"]) / opened, 2) if opened else None,
            "answer_accuracy": round(p["correct"] / p["answers"], 3) if p["answers"] else None,
        }
    return {"mode": settings.LESSON_TEXT_AB, "variants": variants, "actions": actions, "skim_ms_per_word": SKIM_MS_PER_WORD}


__all__ = [
    "VARIANTS", "DEFAULT_VARIANT", "EVENT_KINDS", "assign_variant", "normalize_ask", "cloze_from_cards", "link_cards",
    "present_lesson", "lesson_words", "experiment_summary",
]
