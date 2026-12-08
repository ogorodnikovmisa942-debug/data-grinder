"""Факт карточки прозой (без ИИ): пара «вопрос — ответ» превращается в утверждение, пригодное для текста урока.

Вопросительных предложений на выходе нет. Формы:
  «Что такое X?»                 → «X — это Y.»
  «Какие признаки X?»            → «Признаки X: a, b и c.»  (маркеры «1) …; 2) …» снимаются)
  «Кто назначает судей?»         → «Судей назначает президент.» (если ответ короткий), иначе «Назначает судей: …»
  «Когда/В какой срок …?»        → «<Предмет> — ответ.»
  «Почему X?»                    → «X, потому что y.» (если ответ не начинается с «потому что/так как/чтобы»), иначе «X: y.»
  остальное                      → «<вопрос без вопросительного слова>: ответ.»
"""
import re

from app.services.blur_markup import strip_blur_markup

_DEFINITION_RE = re.compile(r"^(?:что\s+такое|что\s+означает|что\s+значит|кто\s+такой|кто\s+такие|что\s+называют)\s+(.+?)\s*\??$",
                            re.IGNORECASE | re.DOTALL)
_NUM = r"(?:два|две|три|четыре|пять|шесть|семь|восемь|девять|десять|\d+)"
_ENUM_HEADS = ("признак", "вид", "принцип", "функци", "задач", "стади", "способ", "форм", "основани", "полномочи", "этап", "элемент",
               "условие", "условия", "требовани", "гаранти", "источник", "права", "обязанност", "цел", "метод", "тип", "категори",
               "групп", "уровн", "звень", "ступен", "инстанци", "компонент", "свойств", "черты", "особенност", "правила", "меры",
               "стороны", "участник", "субъект", "органы", "суды", "действия", "последстви", "причин", "виды")
_ENUM_Q_RE = re.compile(r"^(?:какие|каковы|назовите|перечислите|укажите)\s+(?:" + _NUM + r"\s+)?(\w+)\s*(.*)$", re.I | re.S)
_VERB_END_RE = re.compile(r"(?:ет|ёт|ит|ут|ют|ат|ят|ется|ётся|ится|ются|ятся|ают|яют|ла|ло|ли|ал|ил|ел|ть|ться)$", re.I)
_WHO_RE = re.compile(r"^(кто|что)\s+(\w+)\s+(.+)$", re.I | re.S)
_WHY_RE = re.compile(r"^(почему|зачем)\s+(.+)$", re.I | re.S)
_WHEN_RE = re.compile(r"^(?:когда|в\s+какой\s+срок|в\s+какие\s+сроки|в\s+какое\s+время|какой\s+срок|каков\s+срок|как\s+часто|сколько)\s+(.+)$",
                      re.I | re.S)
_OBLIQUE_RE = re.compile(r"^(?:кому|кого|чему|чего|кем|чем|о\s+чём|о\s+ком)\s+(\w+)\s+(.+)$", re.I | re.S)
_ADJ_END_RE = re.compile(r"(?:ен|ён|на|но|ны|ый|ой|ий)$", re.I)
_MODAL = {"можно", "нужно", "нельзя", "необходимо", "должен", "обязан", "вправе", "должны", "обязаны"}
_TAIL_Q_RE = re.compile(r"^(.+?)\s*([—–:])\s*(?:какой|какая|какое|какие|какого|какую|каким|что|как|кто|сколько|когда|где|почему|зачем|чем|"
                        r"в\s+каком|в\s+какой|по\s+каким)\b.*$", re.I | re.S)
_YESNO_RE = re.compile(r"^(\w+)\s+ли\s+(.+)$", re.I | re.S)
_INTERROG = ("для чего", "за что", "каким", "какими", "какого", "какому", "какую", "какой", "какая", "какое", "какие", "каком", "каких",
             "какова", "каково", "каков", "каковы", "чьё", "чей", "чья", "чьи", "сколько", "почему", "зачем", "когда", "где", "куда",
             "откуда", "как", "кто", "кого", "кому", "кем", "что", "чего", "чему", "чем", "назовите", "перечислите", "укажите")
_SECOND_Q_RE = re.compile(r"\s(?:и|а)\s+(?:когда|кто|что|какой|какие|какая|сколько|как|где|почему|кем|кого|кому|чем|каким|какими)\s", re.I)
_BECAUSE_RE = re.compile(r"^(?:потому\s+что|так\s+как|поскольку|чтобы|ради|для\s+того)", re.I)
_MARKER_RE = re.compile(r"(?:^|;)\s*(?:\d{1,2}[.)]|[а-яa-z]\))\s+", re.I)
_MARKED_RE = re.compile(r"^\s*(?:\d{1,2}[.)]|[а-яa-z]\))\s+", re.I)
_PREP_Q_RE = re.compile(r"^(в|на|по|с|до|при|для|за|из|от|о|об)\s+(?:каком|какой|каких|какие|какую|каким|какого|какому|какими|какое)\s+", re.I)


def capitalize(s: str) -> str:
    for i, ch in enumerate(s):
        if ch.isalpha():
            return s[:i] + ch.upper() + s[i + 1:]
    return s


def sentence(text: str) -> str:
    t = re.sub(r"\s+", " ", str(text or "")).strip()
    t = re.sub(r"^(?:[-–—•*]|\d+[.)])\s+", "", t).rstrip(" ;,:")
    if not t:
        return ""
    t = capitalize(t)
    return t if t[-1] in ".!?…" else t + "."


def lower_first(s: str) -> str:
    return s if s[:2].isupper() else s[:1].lower() + s[1:]


def flatten_enum(a: str) -> str:
    """«1) a; 2) b; 3) c» → «a, b и c» (маркеры убраны). Список через «;» без запятых внутри — так же; иначе пункты через «; »."""
    t = a.strip()
    if _MARKED_RE.match(t):
        t = _MARKER_RE.sub(";", t).lstrip("; ")
    items = [x.strip(" ;,.") for x in t.split(";") if x.strip(" ;,.")]
    if len(items) < 2:
        return items[0] if items else t.strip(" ;,")
    if any("," in re.sub(r"\([^)]*\)", "", x) for x in items):
        return "; ".join(items)
    return ", ".join(items[:-1]) + " и " + items[-1]


def _proper_words(*texts: str) -> set[str]:
    """Слова с заглавной не в начале предложения (имена, названия): их не переводим в строчные."""
    out = set()
    for t in texts:
        for m in re.finditer(r"[A-ZА-ЯЁ][\w-]*", t):
            before = t[:m.start()].rstrip()
            if before and before[-1] not in ".!?…":
                out.add(m.group().lower())
    return out


def lower_join(y: str, proper: set[str]) -> str:
    """Ответ в середине фразы: первая буква строчная, кроме аббревиатур («КГС») и имён собственных."""
    m = re.match(r"\S+", y)
    if not m:
        return y
    core = re.sub(r"[^\w-]", "", m.group())
    if not core[:1].isalpha() or (len(core) > 1 and core.isupper()) or core.lower() in proper or (len(core) <= 2 and m.group().endswith(".")):
        return y
    return y[:1].lower() + y[1:]


def _strip_interrogative(q: str) -> str:
    pm = _PREP_Q_RE.match(q)
    if pm:
        return f"{pm.group(1)} {q[pm.end():]}"
    low = q.lower()
    for w in _INTERROG:
        if low.startswith(w + " "):
            return q[len(w):].strip()
    return q


def _after_colon(lead: str, y: str, proper: set[str], sep: str = ":") -> str:
    y = lower_join(y.rstrip(" ;,."), proper)
    lead = lead.rstrip(" :,—-")
    if sep == ":" and ":" in y:
        sep = "—"
    return sentence(f"{lead}{sep} {y}" if sep == ":" else f"{lead} {sep} {y}")


def fact_prose(question: str, answer: str) -> str:
    q = re.sub(r"\s+", " ", strip_blur_markup(str(question or ""))).strip()
    a = re.sub(r"\s+", " ", strip_blur_markup(str(answer or ""))).strip()
    if not a:
        return ""
    a_clean = a.rstrip(" ;,")
    m = _DEFINITION_RE.match(q)
    if m:
        body = re.sub(r"^это\s+", "", a_clean, flags=re.IGNORECASE)
        return sentence(f"{m.group(1).strip()} — это {lower_first(body)}")
    q = q.rstrip("?!… ").strip()
    if q.endswith(".") and not re.search(r"\b[а-яё]{1,3}\.$", q):
        q = q[:-1].strip()
    y = flatten_enum(a_clean)
    y = re.sub(r"^(да|нет)\s*[:—–-]\s+", lambda mm: mm.group(1) + ", ", y, flags=re.I)
    if not q:
        return sentence(y)
    tail = _TAIL_Q_RE.match(q)
    if tail and not _DEFINITION_RE.match(q):         # «Принцип X — что он значит?» → «Принцип X — ответ.»
        return _after_colon(capitalize(tail.group(1)), y, _proper_words(q, a), ":" if tail.group(2) == ":" else "—")
    if _SECOND_Q_RE.search(q + " ") or "?" in q:
        return sentence(y)                    # составной вопрос: ответ содержательнее обрывка вопроса
    proper = _proper_words(q, a)

    m = _ENUM_Q_RE.match(q)
    if m and m.group(1).lower().startswith(_ENUM_HEADS) and not any(_VERB_END_RE.search(w) for w in m.group(2).split()):
        rest = re.sub(r"^у\s+", "", m.group(2).strip())
        head = m.group(1)
        if head.lower().endswith("ов") and len(head) > 4:          # «пять признаков» → «признаки»
            stem = head[:-2]
            head = stem + ("и" if stem[-1] in "кгхжшщч" else "ы")
        return _after_colon(f"{capitalize(head)} {rest}".strip(), y, proper)

    m = _WHY_RE.match(q)
    if m:
        lead = capitalize(m.group(2).strip())
        if m.group(1).lower() == "почему" and not _BECAUSE_RE.match(y):
            return sentence(f"{lead}, потому что {lower_join(y.rstrip(' ;,.'), proper)}")
        return _after_colon(lead, y, proper)

    m = _WHO_RE.match(q)
    if m and _VERB_END_RE.search(m.group(2)):
        verb, obj = m.group(2), m.group(3).strip()
        if m.group(1).lower() == "кто" and len(y.split()) <= 12 and ";" not in y:
            return sentence(f"{capitalize(obj)} {verb} {lower_join(y.rstrip(' ;,.'), proper)}")
        return _after_colon(f"{capitalize(verb)} {obj}", y, proper)

    m = _OBLIQUE_RE.match(q)
    if m and (_VERB_END_RE.search(m.group(1)) or _ADJ_END_RE.search(m.group(1))):
        lead = f"{capitalize(m.group(2).strip())} {m.group(1)}"
        if len(y.split()) <= 14 and ";" not in y:
            return sentence(f"{lead} {lower_join(y.rstrip(' ;,.'), proper)}")
        return _after_colon(lead, y, proper)

    m = _WHEN_RE.match(q)
    if m:
        lead = capitalize(m.group(1).strip())
        if re.match(r"(?:какой|каков)\s+срок", q, re.I):
            lead = "Срок " + m.group(1).strip()
        return _after_colon(lead, y, proper, "—")

    m = _YESNO_RE.match(q)
    if m and re.match(r"(?:да|нет)\b", y, re.I):
        words = m.group(2).split()
        if m.group(1).lower() in _MODAL or len(words) < 2:
            lead = f"{capitalize(m.group(1))} {m.group(2)}"
        else:
            lead = f"{capitalize(words[0])} {m.group(1).lower()} {' '.join(words[1:])}".strip()
        return _after_colon(lead, y, proper)

    lead = capitalize(_strip_interrogative(q) or q)
    return _after_colon(lead, y, proper)
