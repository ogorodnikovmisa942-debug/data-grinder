"""
Программная проверка вопросов предтеста: отбраковывает вопросы, где верный ответ угадывается по форме, без знаний.

Без вызовов ИИ и без затрат. Эвристики простые и намеренно строгие: лишний отбракованный вопрос стоит одного повторного
запроса, а «очевидный» вопрос убивает эффект предтеста (нет ошибки предсказания — нет «ага»).
validate_pretest_item(item) -> список причин отказа по-русски (пустой — вопрос годен).
"""
import re

from .coverage import _STOP

# Верный вариант длиннее самого длинного неверного во столько раз (и хотя бы на столько знаков) — угадывается по длине
LONGEST_RATIO = 1.4
LONGEST_MIN_DIFF = 12
# Неверный вариант короче верного во столько раз — «пустышка» рядом с настоящим ответом
SHORTEST_RATIO = 0.4
SHORTEST_MIN_DIFF = 10
# Уточнений (запятые, скобки, тире, цифры) в верном варианте больше, чем в любом неверном, на столько — «самый подробный»
DETAIL_MARGIN = 2
QUESTION_MAX_CHARS = 240
OPTION_MAX_CHARS = 120
STEM_PREFIX = 5

_WORD_RE = re.compile(r"[^\W\d_]{4,}")
_QUESTION_WORDS = set(
    "какой какая какое какие каких каким какую сколько почему зачем откуда куда когда кто кого кому чем чего где "
    "что-то нужно можно будет будут чтобы этот эта эти этого этому примерно около which what when where whom".split()
)
_BANNED = re.compile(
    r"(все\s+(?:выше)?перечисленн|ни\s+один\s+из|нет\s+верного|не\s+знаю|затрудняюсь|all of the above|none of the above|"
    r"выберите|какое\s+из\s+(?:утверждений|перечисленн))", re.IGNORECASE)
# Вопрос ссылается на варианты («что из этого…», «какой из перечисленных…»): без них он ни к чему не относится,
# поэтому свободная догадка перед вариантами для него бессмысленна. Это единственное место, где задан такой список.
NEEDS_OPTIONS_PATTERNS = (
    r"из\s+этого", r"из\s+этих", r"из\s+того", r"из\s+них",
    r"из\s+(?:перечисленн|предложенн|приведенн|указанн|следующ|нижеперечисленн|вышеперечисленн)\w*",
    r"из\s+вариантов", r"из\s+ответов",
    r"(?:какой|какая|какое|какие|кто|что|который|которая|которое|которые|сколько)\s+из",
    r"(?:выберите|выбери|отметьте|укажите\s+(?:верн|правильн|неверн|лишн))\w*",
    r"(?:перечисленн|приведенн|указанн|представленн|предложенн)\w*\s+(?:ниже|выше)",
    r"(?:следующ\w+|данн\w+)\s+(?:утверждени\w*|вариант\w*|ответ\w*|высказывани\w*|пункт\w*|пар(?:а|ы|у|е|ой|ам|ами|ах))",
    r"(?:ниже|выше)\s*:",
)
_NEEDS_OPTIONS = re.compile(r"(?<!\w)(?:" + "|".join(NEEDS_OPTIONS_PATTERNS) + r")(?!\w)", re.IGNORECASE)
_ABSOLUTE = re.compile(r"\b(всегда|никогда|абсолютно|полностью|исключительно|любой|любая|любое|все\s+без\s+исключения|always|never)\b",
                       re.IGNORECASE)
_HEDGE = re.compile(r"\b(обычно|как\s+правило|чаще\s+всего|может|могут|иногда|в\s+большинстве|отчасти|usually|often|may)\b",
                    re.IGNORECASE)
_JOKE = re.compile(r"(шутк|ха-ха|лол|инопланет|волшебн|магия|[!]{2,}|[\U0001F300-\U0001FAFF])", re.IGNORECASE)
_DETAIL_RE = re.compile(r"[,;:()\[\]—–]|\d+")
_NUM_RE = re.compile(r"\d+(?:[.,]\d+)?")


def needs_options(question: str) -> bool:
    """Вопрос имеет смысл только рядом с вариантами ответа (ссылается на «это», «перечисленное», «выберите»…)."""
    return bool(_NEEDS_OPTIONS.search(str(question or "").lower().replace("ё", "е")))


def _stems(text: str) -> set[str]:
    words = _WORD_RE.findall(str(text or "").lower().replace("ё", "е"))
    return {w[:STEM_PREFIX] for w in words if w not in _STOP and w not in _QUESTION_WORDS}


def _details(text: str) -> int:
    return len(_DETAIL_RE.findall(str(text or "")))


def _norm(text: str) -> str:
    return re.sub(r"\s+", " ", re.sub(r"[^\w\s]", " ", str(text or "").lower().replace("ё", "е"))).strip()


def _to_float(value) -> float | None:
    if isinstance(value, bool):
        return None
    if isinstance(value, (int, float)):
        return float(value)
    m = _NUM_RE.search(str(value or ""))
    return float(m.group(0).replace(",", ".")) if m else None


def choice_problems(question: str, options: list[str], answer: int) -> list[str]:
    """Причины, по которым вариант с выбором угадывается по форме (пустой список — годен)."""
    problems: list[str] = []
    if len(options) < 3 or len(options) > 4:
        problems.append("нужно 3–4 варианта")
        return problems
    if not (0 <= answer < len(options)):
        problems.append("нет верного варианта")
        return problems
    if len({_norm(o) for o in options}) != len(options):
        problems.append("повторяющиеся варианты")
    if any(len(o) > OPTION_MAX_CHARS for o in options):
        problems.append("слишком длинный вариант")
    right = options[answer]
    wrong = [o for i, o in enumerate(options) if i != answer]

    # 1. Верный — заметно самый длинный
    longest_wrong = max(len(o) for o in wrong)
    if len(right) >= LONGEST_RATIO * longest_wrong and len(right) - longest_wrong >= LONGEST_MIN_DIFF:
        problems.append("верный вариант заметно длиннее остальных")
    # 2. Верный — самый подробный (уточнения, скобки, цифры)
    if _details(right) >= max(_details(o) for o in wrong) + DETAIL_MARGIN:
        problems.append("верный вариант подробнее остальных")
    # 3. Верный повторяет слова вопроса, которых нет у неверных
    q_stems = _stems(question)
    echo_right = _stems(right) & q_stems
    echo_wrong = set().union(*(_stems(o) & q_stems for o in wrong))
    if echo_right - echo_wrong:
        problems.append("верный вариант повторяет слова вопроса")
    if _norm(right) and _norm(right) in _norm(question):
        problems.append("ответ есть в самом вопросе")
    # 4. Абсурдные и «пустые» неверные варианты
    for o in wrong:
        if _BANNED.search(o):
            problems.append("служебный вариант («все перечисленные», «не знаю»)")
            break
    if any(_JOKE.search(o) for o in wrong):
        problems.append("шуточный или абсурдный неверный вариант")
    if any(len(o) <= SHORTEST_RATIO * len(right) and len(right) - len(o) >= SHORTEST_MIN_DIFF for o in wrong):
        problems.append("неверный вариант слишком короткий рядом с верным")
    if bool(_NUM_RE.search(right)) and not all(_NUM_RE.search(o) for o in wrong):
        problems.append("варианты разного вида: число только в части вариантов")
    # 5. Подсказки «тестовой смекалки»: абсолютные слова только у неверных, осторожные — только у верного
    if not _ABSOLUTE.search(right) and wrong and all(_ABSOLUTE.search(o) for o in wrong):
        problems.append("абсолютные слова только в неверных вариантах")
    if _HEDGE.search(right) and not any(_HEDGE.search(o) for o in wrong):
        problems.append("осторожная оговорка только в верном варианте")
    return problems


def number_problems(question: str, answer, tol, lo, hi) -> list[str]:
    problems: list[str] = []
    a, t, mn, mx = _to_float(answer), _to_float(tol), _to_float(lo), _to_float(hi)
    if a is None:
        return ["нет числового ответа"]
    if t is None or not (0 < t <= 0.5):
        problems.append("допуск должен быть от 0 до 50%")
    if mn is None or mx is None or not (mn < a < mx):
        problems.append("ответ вне диапазона шкалы")
    elif mx > mn:
        pos = (a - mn) / (mx - mn)
        if pos < 0.05 or pos > 0.95:
            problems.append("ответ у самого края шкалы")
    nums = {float(n.replace(",", ".")) for n in _NUM_RE.findall(question or "")}
    if a in nums:
        problems.append("ответ есть в самом вопросе")
    return problems


def order_problems(question: str, items: list[str]) -> list[str]:
    problems: list[str] = []
    if not (3 <= len(items) <= 5):
        return ["нужно 3–5 пунктов"]
    if len({_norm(i) for i in items}) != len(items):
        problems.append("повторяющиеся пункты")
    low = [_norm(i) for i in items]
    nums = [_to_float(i) for i in items]
    if all(n is not None for n in nums) and (nums == sorted(nums) or nums == sorted(nums, reverse=True)):
        problems.append("порядок виден по числам в пунктах")
    q = _norm(question)
    positions = [q.find(x) for x in low]
    if all(p >= 0 for p in positions) and positions == sorted(positions):
        problems.append("вопрос перечисляет пункты в верном порядке")
    return problems


def validate_pretest_item(item: dict) -> list[str]:
    """Причины отказа для нормализованного вопроса предтеста (kind, q, options/answer | answer/tol/min/max | items)."""
    if not isinstance(item, dict):
        return ["не объект"]
    q = str(item.get("q") or "").strip()
    problems: list[str] = []
    if not q:
        return ["пустой вопрос"]
    if len(q) > QUESTION_MAX_CHARS:
        problems.append("вопрос слишком длинный")
    if _BANNED.search(q):
        problems.append("вопрос требует видеть варианты («выберите…»)")
    kind = item.get("kind")
    if kind == "choice":
        problems += choice_problems(q, [str(o) for o in item.get("options") or []], int(item.get("answer", -1)))
    elif kind == "number":
        problems += number_problems(q, item.get("answer"), item.get("tol"), item.get("min"), item.get("max"))
    elif kind == "order":
        problems += order_problems(q, [str(o) for o in item.get("items") or []])
    else:
        problems.append("неизвестный вид вопроса")
    return list(dict.fromkeys(problems))


__all__ = ["validate_pretest_item", "needs_options", "NEEDS_OPTIONS_PATTERNS", "choice_problems", "number_problems", "order_problems"]
