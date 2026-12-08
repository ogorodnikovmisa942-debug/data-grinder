"""
Уроки связным текстом и покрытие карточек уроком (без ИИ).

- paragraphize: экраны «один тезис — одна строка» собираются в абзацы по 3-5 тезисов, фразы склеиваются в сплошной текст;
  вопрос экрана (ask) остаётся у экрана с его тезисом (не больше одного на экран), карточки экранов объединяются;
- ensure_card_coverage: карточка, ответа которой нет в тексте урока, получает утверждение (не вопрос) — готовое поле `fact`
  колоды или, если его нет, осторожную прозу (fact_prose); утверждение дописывается в конец самого похожего экрана или на
  финальный экран, который начинается естественно («И ещё.», «Ещё два момента.»). Нет связного утверждения — текст не
  добавляется, карточка только привязывается к самому похожему экрану;
- append_uncovered: то же для уроков от ИИ — недостающие факты дописываются короткими экранами в конец.
"""
import copy
import math
import re

from app.services.ai_gateway import coverage
from app.services.blur_markup import strip_blur_markup
from app.services.fact_prose import fact_prose
from app.services.fact_prose_v2 import fact_prose_v2

LESSON_FORMAT = 4                 # метка "para": урок собран абзацами (2 — факты карточек прозой, 3 — готовое `fact` карточки или безопасный запас,
                                  # 4 — экран не длиннее MAX_SCREEN_CHARS); у старых ключа нет
MAX_SCREEN_CHARS = 560            # длиннее абзац на телефоне уже не читается одним экраном: факт уходит на следующий
THESES_PER_SCREEN = 4             # целевой размер абзаца
MAX_BODY_SCREENS = 4              # абзацев (без вступления и финального экрана с добавленными фактами)
COVER_MIN = 0.6                   # доля значимых слов ответа, чтобы карточка считалась покрытой экраном
PLACE_MIN = 0.3                   # доля слов факта, общих с экраном, чтобы вписать факт в этот экран
MAX_FACTS_PER_EXTRA = 3
_COUNT_WORDS = {2: "два", 3: "три", 4: "четыре"}


def extra_lead(n: int) -> str:
    """Начало финального экрана с добавленными фактами: связка по числу фактов, а не повтор текста карточек."""
    if n <= 1:
        return "И ещё."
    if n in _COUNT_WORDS:
        return f"Ещё {_COUNT_WORDS[n]} момента."
    return "Ещё несколько моментов."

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
    """Факт карточки для текста урока: готовое поле `fact` — как есть; иначе осторожная проза из вопроса и ответа
    (см. fact_prose); если связной фразы не получается — пустая строка, и текст урока карточка не пополняет."""
    own = re.sub(r"\s+", " ", strip_blur_markup(str(_get(card, "fact") or ""))).strip()
    if own:
        return own
    return fact_prose(_get(card, "text"), _get(card, "translation")) or ""


def prose_v2_sentence(card) -> str:
    """Факт карточки в формате para 2 (замороженная версия fact_prose): нужен, чтобы убрать такие дописки при пересборке."""
    return fact_prose_v2(_get(card, "text"), _get(card, "translation")) or ""


def legacy_fact_sentence(card) -> str:
    """Формат фактов до para 2 — «Вопрос? Ответ.»; нужен, чтобы убрать такие дописки из старых уроков при пересборке."""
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
    вписываются в самый похожий экран (кроме вступления) или на финальный экран. Меняет lesson на месте;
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
        if not fact:        # связного факта нет: текст не дописываем, карточка привязывается к самому похожему экрану
            if idx is None:
                idx = 1 if len(screens) > 1 else 0
            if screens:
                _attach(screens[idx], cid)
            continue
        fs = _stems(fact)
        best, best_i = 0.0, None
        for i, s in enumerate(screens):
            if i == 0 and len(screens) > 1:
                continue
            sim = len(fs & _screen_stems(s)) / max(1, len(fs))
            if sim > best:
                best, best_i = sim, i
        if best_i is not None and best >= PLACE_MIN and len(screens[best_i]["say"]) + len(fact) + 1 <= MAX_SCREEN_CHARS:
            screens[best_i]["say"] = f"{screens[best_i]['say']} {fact}".strip()
            _attach(screens[best_i], cid)
            stat["added_inline"] += 1
        else:
            leftovers.append((cid, fact))
    stat["added_extra"] = len(leftovers)
    if leftovers:
        if len(screens) > 1 and screens[-1].get("emo") == "happy":
            screens[-1]["emo"] = "talk"
        chunks: list[list[tuple]] = [[]]
        for item in leftovers:          # экраны по MAX_FACTS_PER_EXTRA фактов и не длиннее MAX_SCREEN_CHARS
            cur = chunks[-1]
            size = sum(len(f) + 1 for _, f in cur) + len(item[1]) + 30
            if cur and (len(cur) >= MAX_FACTS_PER_EXTRA or size > MAX_SCREEN_CHARS):
                chunks.append([item])
            else:
                cur.append(item)
        for n, part in enumerate(chunks):
            screens.append({"say": f"{extra_lead(len(part))} " + " ".join(f for _, f in part), "emo": "talk", "focus": [],
                            "cards": [cid for cid, _ in part if cid is not None]})
        screens[-1]["emo"] = "happy"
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
        screens.append({"say": (f"{extra_lead(len(part))} " if i == 0 else "") + " ".join(f for _, f in part), "emo": "talk", "focus": [],
                        "cards": [cid for cid, _ in part if cid is not None]})
    stat["added_extra"] = len(missing)
    return stat


def needs_rebuild(lesson: dict | None) -> bool:
    """Урок колоды старого формата: либо абзацы с фактами карточек в старом виде (para 1 — «вопрос? ответ», para 2 — проза без `fact`), либо без метки para —
    без вопросов и подсветки, с экранами-тезисами (не абзацами)."""
    if not isinstance(lesson, dict) or len(lesson.get("screens") or []) <= 2:
        return False
    para = lesson.get("para")
    if para:
        return isinstance(para, int) and para < LESSON_FORMAT
    for s in lesson["screens"]:
        if not isinstance(s, dict) or s.get("ask") or s.get("focus") or s.get("visual"):
            return False
    return True


_OLD_LEADS_RE = re.compile(r"^\s*Ещё важно\.\s*")
_EXTRA_LEAD_RE = re.compile(r"^\s*(?:И ещё|Ещё (?:два|три|четыре) момента|Ещё несколько моментов)\.\s*")


def strip_legacy_facts(lesson: dict, cards: list) -> dict:
    """Урок para 1-2 → без дописанных фактов: исходные тезисы в базе не хранятся, поэтому фразы-дописки вырезаются по тексту
    карточек (формат para 1 «вопрос? ответ», формат para 2 — проза fact_prose_v2). Экраны, оставшиеся
    пустыми (финальные «Ещё важно» / «И ещё»), удаляются."""
    out = copy.deepcopy(lesson)
    drop: dict = {}
    for c in cards:
        cid = _get(c, "id")
        for f in (legacy_fact_sentence(c), prose_v2_sentence(c), fact_sentence(c)):
            if f:
                drop.setdefault(cid, [])
                if f not in drop[cid]:
                    drop[cid].append(f)
    screens = []
    for i, s in enumerate(out.get("screens") or []):
        if not isinstance(s, dict):
            continue
        say = str(s.get("say") or "")
        if i > 0:
            removed = False
            for cid, variants in drop.items():
                for f in sorted(variants, key=len, reverse=True):
                    if f in say:
                        say = say.replace(" " + f, "", 1) if " " + f in say else say.replace(f, "", 1)
                        removed = True
                        if cid in (s.get("cards") or []):
                            s["cards"] = [x for x in s["cards"] if x != cid]
                        break
            say = _OLD_LEADS_RE.sub("", say).strip()
            if removed:
                say = _EXTRA_LEAD_RE.sub("", say).strip()
            if not say:
                continue
        s["say"] = say
        screens.append(s)
    if len(screens) > 1:
        screens[-1]["emo"] = "happy"
    out["screens"] = screens
    return out


def rebuild_lesson(lesson: dict, cards: list | None = None) -> dict:
    """Пересборка сохранённого урока колоды под текущий формат: para 1-2 — убрать старые дописки и вписать факты заново;
    без метки — собрать абзацы из тезисов."""
    if isinstance(lesson, dict) and lesson.get("para"):
        out = strip_legacy_facts(lesson, cards or [])
        out["para"] = LESSON_FORMAT
        if cards:
            ensure_card_coverage(out, cards)
        return out
    return paragraphize(lesson, cards)


# ---------------------------------------------------------------------------
# Акценты в тексте экрана: точные подстроки say, которые фронтенд подсвечивает цветом прямо в тексте
# ---------------------------------------------------------------------------

MAX_ACCENTS = 4
MAX_PER_KIND = 2                   # терминов и ключей на экран не больше, чтобы осталось место числам и ссылкам на нормы
_VERBISH_RE = re.compile(r"(?:ет|ёт|ит|ут|ют|ат|ят|ся|ть)$")
ACCENT_STEM_MIN = 5                # общий префикс слов (устойчиво к падежам), знаков
_MARK_RE = re.compile(r"\[\[(.+?)\]\]|\*\*(.+?)\*\*", re.S)
_WORD_RE = re.compile(r"[\w-]+", re.UNICODE)
_SENT_START_RE = re.compile(r"(?:^|(?<=[.!…])\s+)(?=[A-ZА-ЯЁ])")
_TERM_RE = re.compile(r"([^\s—:.!?,;«»\"()][^—:.!?,;«»\"()]*?)\s*(?:—|:)(?=\s)")
_REF_RE = re.compile(r"\b(?:гл|ст|п|ч|абз|пп)\.\s*\d+(?:[-.]\d+)*(?:\s+[А-ЯЁ][а-яё]+)?")
_QTY_RE = re.compile(r"\b\d+(?:[,.]\d+)?\s*(?:%|дн\w*|суток|сутки|лет|год\w*|месяц\w*|недел\w*|час\w*|тыс\w*|млн|руб\w*|базов\w+\s+величин\w*)")
_YEAR_RE = re.compile(r"\b(?:1[0-9]{3}|20[0-9]{2})\b(?:\s+год\w*)?")
_LEAD_RE = re.compile(r"^(И ещё|Ещё (?:два|три|четыре) момента|Ещё несколько моментов)\.")


def _norm_word(w: str) -> str:
    return w.lower().replace("ё", "е")


def _words(text: str) -> list[tuple[str, int, int]]:
    return [(_norm_word(m.group()), m.start(), m.end()) for m in _WORD_RE.finditer(text)]


def _same_word(a: str, b: str) -> bool:
    if a == b:
        return True
    n = 0
    for x, y in zip(a, b):
        if x != y:
            break
        n += 1
    return n >= ACCENT_STEM_MIN and n >= min(len(a), len(b)) - 3


def _find_term(say_words: list, term: str) -> list[tuple[int, int]]:
    """Вхождения термина (слова подряд, с учётом окончаний) в тексте: [(start, end)]."""
    tw = [w for w, _, _ in _words(term)]
    if not tw or (len(tw) == 1 and len(tw[0]) < ACCENT_STEM_MIN):
        return []
    out = []
    for i in range(len(say_words) - len(tw) + 1):
        if all(_same_word(say_words[i + j][0], tw[j]) for j in range(len(tw))):
            out.append((say_words[i][1], say_words[i + len(tw) - 1][2]))
    return out


def card_key_terms(card) -> list[str]:
    """Ключевые термины карточки: слова разметки размытия в ответе, определяемое слово перед « — », предмет вопроса «Что такое X?»."""
    tr = str(_get(card, "translation") or "")
    terms = [m.group(1) or m.group(2) for m in _MARK_RE.finditer(tr)]
    plain = re.sub(r"\s+", " ", strip_blur_markup(tr)).strip()
    head = re.match(r"^([^—:.!?;,]{3,40}?)\s+—\s", plain)
    if head and len(head.group(1).split()) <= 4 and all(len(w) >= 3 for w in head.group(1).split()[:1]):
        terms.append(head.group(1))
    q = re.sub(r"\s+", " ", strip_blur_markup(str(_get(card, "text") or ""))).strip()
    m = _DEFINITION_RE.match(q)
    if m:
        terms.append(m.group(1))
    return [t.strip() for t in terms if t and t.strip()]


def compute_accents(say: str, cards: list | None = None) -> tuple[str, list[dict]]:
    """(say без разметки [[…]]/**…**, акценты). Акцент — {"text": подстрока say, "kind": "term"|"key"|"number"};
    не больше MAX_ACCENTS, без пересечений, порядок как в тексте. Приоритет: разметка, связка финального экрана (остаётся в тексте),
    ключевые термины карточек экрана, определяемое слово в начале фразы, числа и ссылки на нормы."""
    say = str(say or "")
    cands: list[tuple[int, int, str]] = []          # (start, end, kind) в порядке приоритета

    # a) явная разметка: снимаем и запоминаем позиции
    parts, pos, out_len = [], 0, 0
    for m in _MARK_RE.finditer(say):
        parts.append(say[pos:m.start()])
        out_len += m.start() - pos
        inner = m.group(1) if m.group(1) is not None else m.group(2)
        cands.append((out_len, out_len + len(inner), "key"))
        parts.append(inner)
        out_len += len(inner)
        pos = m.end()
    parts.append(say[pos:])
    say = "".join(parts)

    lead = _LEAD_RE.match(say)
    if lead:
        cands.append((lead.start(1), lead.end(1), "term"))

    say_words = _words(say)
    for card in cards or []:
        for term in card_key_terms(card):
            hits = _find_term(say_words, term)
            if hits:
                cands.append((hits[0][0], hits[0][1], "key"))

    for sm in _SENT_START_RE.finditer(say):
        start = sm.end()
        if say[:sm.start()].rstrip().endswith("?"):
            continue                                  # после вопроса идёт ответ, а не определяемое слово
        m = _TERM_RE.match(say, start)
        if m and len(m.group(1).split()) <= 5 and m.group(1)[0].isupper() \
                and not any(_VERBISH_RE.search(_norm_word(w)) for w in m.group(1).split()[1:]):     # «Курс изучает организацию:» — не термин
            cands.append((m.start(1), m.end(1), "term"))

    for rx in (_REF_RE, _QTY_RE, _YEAR_RE):
        cands += [(m.start(), m.end(), "number") for m in rx.finditer(say)]

    chosen: list[tuple[int, int, str]] = []
    seen: set[str] = set()
    for s, e, kind in cands:
        text = say[s:e]
        if len(chosen) >= MAX_ACCENTS or text.lower() in seen:
            continue
        if kind != "number" and sum(1 for _, _, k in chosen if k == kind) >= MAX_PER_KIND:
            continue
        if any(s < ce and cs < e for cs, ce, _ in chosen):
            continue
        chosen.append((s, e, kind))
        seen.add(text.lower())
    chosen.sort()
    return say, [{"text": say[s:e], "kind": kind} for s, e, kind in chosen]


def annotate_accents(screens: list[dict], cards: list | None = None) -> None:
    """Каждому экрану: say без разметки и accents (см. compute_accents). Берутся карточки, привязанные к экрану."""
    by_id = {_get(c, "id"): c for c in cards or [] if _get(c, "id") is not None}
    for s in screens:
        linked = [by_id[cid] for cid in s.get("cards") or [] if cid in by_id]
        s["say"], s["accents"] = compute_accents(s.get("say"), linked)


__all__ = ["paragraphize", "rebuild_lesson", "strip_legacy_facts", "legacy_fact_sentence", "prose_v2_sentence", "extra_lead", "ensure_card_coverage", "append_uncovered", "fact_sentence", "sentence", "needs_rebuild", "card_coverage",
           "compute_accents", "annotate_accents", "card_key_terms"]
