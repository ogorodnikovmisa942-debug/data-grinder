"""Факт карточки прозой (без ИИ) — запасной вариант, когда у карточки нет готового поля `fact`.

Колода может принести утверждение само («fact» в карточке): тогда этот модуль не нужен. Здесь только то, что превращается
в связную фразу без риска исказить смысл; всё остальное — None, и в текст урока ничего не добавляется:
  «Что такое X?»                                   → «X — это Y.»
  «Какие/Каковы/Назовите <признаки|виды|…> X?»     → «<Признаки> X: a, b и c.»   (маркеры «1) …; 2) …» снимаются)
  «Почему X?» (в X есть подлежащее и сказуемое)    → «X, потому что y.»
  остальное: если ответ сам по себе законченное предложение — он и есть факт; иначе None.
Слова вопроса не склоняются: падежи подбирать нельзя, поэтому вопросы вроде «Кто назначает судей?» не переписываются.
"""
import re

from app.services.blur_markup import strip_blur_markup

_DEFINITION_RE = re.compile(r"^(?:что\s+такое|кто\s+такой|кто\s+такие|что\s+называют)\s+(.+?)\s*\??$",
                            re.IGNORECASE | re.DOTALL)
_NUM = r"(?:два|две|три|четыре|пять|шесть|семь|восемь|девять|десять|\d+)"
# Существительное вопроса → форма именительного падежа множественного числа («пять функций» → «функции»)
_ENUM_HEADS = {
    "признак": "признаки", "признаки": "признаки", "признаков": "признаки",
    "вид": "виды", "виды": "виды", "видов": "виды",
    "принцип": "принципы", "принципы": "принципы", "принципов": "принципы",
    "функци": "функции", "функции": "функции", "функций": "функции",
    "элемент": "элементы", "элементы": "элементы", "элементов": "элементы",
    "стади": "стадии", "стадии": "стадии", "стадий": "стадии",
    "задач": "задачи", "задачи": "задачи",
    "цел": "цели", "цели": "цели", "целей": "цели",
}
_ENUM_Q_RE = re.compile(r"^(?:какие|каковы|назовите|перечислите|укажите)\s+(?:" + _NUM + r"\s+)?(\w+)\s*(.*)$", re.I | re.S)
_WHY_RE = re.compile(r"^(почему|зачем)\s+(.+)$", re.I | re.S)
_BECAUSE_RE = re.compile(r"^(?:потому\s+что|так\s+как|поскольку|чтобы|ради|для\s+того)", re.I)
_PURPOSE_RE = re.compile(r"^(?:чтобы|для\s+того)", re.I)
_SECOND_Q_RE = re.compile(r"\s(?:и|а)\s+(?:когда|кто|что|какой|какие|какая|сколько|как|где|почему|кем|кого|кому|чем|каким|какими)\s", re.I)
_MARKER_RE = re.compile(r"(?:^|;)\s*(?:\d{1,2}[.)]|[а-яa-z]\))\s+", re.I)
_MARKED_RE = re.compile(r"^\s*(?:\d{1,2}[.)]|[а-яa-z]\))\s+", re.I)

_VERB_END_RE = re.compile(r"(?:ет|ёт|ит|ут|ют|ат|ят|ется|ётся|ится|утся|ются|атся|ятся|ал|ил|ел|ыл|ул|али|или|ели|ыли|ули)$")
_NOT_VERBS = {"совет", "комитет", "аппарат", "депутат", "бюджет", "кабинет", "результат", "документ", "билет", "акт", "ответ", "привет",
              "министерство", "правительство", "сенат", "кредит", "иммунитет", "авторитет", "суверенитет", "приоритет",
              "пленум", "кворум", "референдум"}
_BAD_START_RE = re.compile(
    r"^(?:в|во|на|по|с|со|до|при|для|за|из|от|о|об|обо|к|ко|у|через|между|над|под|без|про|перед|после|около|среди|"
    r"и|а|но|или|что|чтобы|как|если|когда|потому|так|то|же|ли|да|нет|это|он|она|оно|они|его|её|их|там|тогда|такой|такая|такие|"
    r"только|также|всё|все|иначе|затем|далее|ст|статья|ч|часть|п|пункт|гл|глава|абз|пп)\b\.?", re.I)
_MIN_WORDS = 5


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


def proper_words(*texts: str) -> set[str]:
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


def _verbish(word: str) -> bool:
    w = re.sub(r"[^\w-]", "", word)
    return len(w) >= 4 and w.islower() and w not in _NOT_VERBS and bool(_VERB_END_RE.search(w))


def _has_verb(text: str) -> bool:
    return any(_verbish(w) for w in text.split())


_ADJ_RE = re.compile(r"(?:ый|ий|ой|ая|яя|ое|ее|ые|ие|ого|его|ому|ему|ым|им|ую|юю|ых|их|ыми|ими)$", re.I)


def _stem(w: str) -> str:
    w = re.sub(r"[^\w-]", "", w.lower())
    return w[:5]


def _self_contained(a: str, q: str) -> bool:
    """Ответ можно привести без вопроса: законченное предложение, подлежащее которого названо в вопросе. Обрывки
    («Объединил ВС…», «Во второй — …», «Должностные лица …») не годятся: подлежащее у них осталось в вопросе."""
    words = a.split()
    if len(words) < _MIN_WORDS or "?" in a:
        return False
    first = words[0]
    if not (first[0].isupper() or first[0] in "«\"") or _BAD_START_RE.match(first.strip("«\"").lower()):
        return False
    if re.match(r"^\S+(?:\s+\S+){0,2}\s+—\s+(?!это\b)", a):
        return False                                   # «X — Y» без сказуемого: определение или ярлык, не предложение
    subject = first
    if _ADJ_RE.search(re.sub(r"[^\w-]", "", first.lower())):    # «Судебная власть шире…»: подлежащее — существительное после прилагательного
        subject = words[1]
        if _ADJ_RE.search(subject.lower()) or _verbish(subject):
            return False
    if _verbish(subject.lower()) or not _has_verb(a):
        return False
    q_words = [re.sub(r"[^\w-]", "", w.lower()) for w in q.split()]
    sw = re.sub(r"[^\w-]", "", subject.lower())
    if len(sw) < 4:
        return sw in q_words
    return any(qw.startswith(_stem(sw)) for qw in q_words if len(qw) >= 4)


def fact_prose(question: str, answer: str) -> str | None:
    q = re.sub(r"\s+", " ", strip_blur_markup(str(question or ""))).strip()
    a = re.sub(r"\s+", " ", strip_blur_markup(str(answer or ""))).strip()
    if not a:
        return None
    a_clean = a.rstrip(" ;,")
    compound = bool(_SECOND_Q_RE.search(q + " ")) or q.count("?") > 1
    m = _DEFINITION_RE.match(q)
    if m and not compound:
        body = re.sub(r"^это\s+", "", a_clean, flags=re.IGNORECASE)
        if not re.match(r"(?:да|нет)\b", body, re.I) and not _has_verb(" ".join(body.split()[:3])):
            return sentence(f"{m.group(1).strip()} — это {lower_first(body)}")
    qs = q.rstrip("?!… ").strip()
    if qs.endswith(".") and not re.search(r"\b[а-яё]{1,3}\.$", qs):
        qs = qs[:-1].strip()
    y = flatten_enum(a_clean)
    proper = proper_words(qs, a)

    m = _ENUM_Q_RE.match(qs)
    if m and not compound and m.group(1).lower() in _ENUM_HEADS and not _has_verb(m.group(2)):
        rest = re.sub(r"^у\s+", "", m.group(2).strip())
        if rest and not _BAD_START_RE.match(y.lower()):
            head = capitalize(_ENUM_HEADS[m.group(1).lower()])
            return sentence(f"{head} {rest}: {lower_join(y.rstrip(' ;,.'), proper)}")

    m = _WHY_RE.match(qs)
    if m and not compound:
        subject = m.group(2).strip()
        if m.group(1).lower() == "почему" and len(subject.split()) >= 3 and _has_verb(subject):
            lead = capitalize(subject)
            if _BECAUSE_RE.match(y):
                return sentence(f"{lead}, {y.rstrip(' ;,.')}")
            return sentence(f"{lead}, потому что {lower_join(y.rstrip(' ;,.'), proper)}")
        if m.group(1).lower() == "зачем" and len(subject.split()) >= 3 and _has_verb(subject) and _PURPOSE_RE.match(y):
            return sentence(f"{capitalize(subject)}, {y.rstrip(' ;,.')}")

    if _self_contained(a_clean, qs):
        return sentence(a_clean)
    return None
