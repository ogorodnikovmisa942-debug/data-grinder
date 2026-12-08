"""
Колода пользователя: свой JSON, экспорт из Anki (.apkg) и текстовый экспорт (.txt/.tsv/.csv) — без ИИ.

Любой вход приводится к внутреннему виду «data-grinder-deck», который понимает deck_import.import_deck.
Минимум для своей колоды: предмет (или название) и карточки с вопросом q и ответом a. Остальное необязательно:
  subject, title, deck_id, exam {title, default_days}, intro [строки],
  cards [{q, a, wrong[], topic, hint, example, fact, tags[], change}]  — карточки без тем (тема берётся из topic);
                                                                       fact — та же мысль утверждением, для текста урока
  topics [{title, summary, outline [строка | {text, variants}], pretest [{q, correct, wrong[]}], cards [...]}]
  tickets [{question, topic?, points [строка | {text, variants}]}]     — билеты: план экзамена нужен и дата экзамена
  plan, changes — как в готовых колодах.
Принимаются и внутренние имена полей (text, translation, distractors).
"""
import csv
import html
import io
import json
import re
import sqlite3
import tempfile
import zipfile
from hashlib import sha1
from pathlib import Path

from app.services.deck_import import DECK_FORMAT, DeckError, check_deck

MAX_UPLOAD_BYTES = 2 * 1024 * 1024          # JSON, txt, tsv, csv
MAX_APKG_BYTES = 10 * 1024 * 1024           # .apkg со встроенными картинками и звуком больше текста
MAX_COLLECTION_BYTES = 60 * 1024 * 1024     # размер базы внутри .apkg после распаковки (защита от zip-бомбы)
MAX_CARDS = 5000
MAX_ERRORS_SHOWN = 10
MAX_FIELD = 4000

TEMPLATE_NAME = "data_grinder_deck_template.json"
TEMPLATE = {
    "format": DECK_FORMAT,
    "subject": "Биология",
    "title": "Биология: клетка",
    "exam": {"title": "Биология: билеты", "default_days": 7},
    "topics": [
        {
            "title": "Органоиды клетки",
            "summary": "Из чего состоит клетка и что делает каждый органоид.",
            "outline": [
                "Ядро хранит ДНК и управляет работой клетки.",
                {"text": "Митохондрии вырабатывают АТФ.", "variants": ["энергетические станции клетки"]},
            ],
            "pretest": [{"q": "Где в клетке хранится ДНК?", "correct": "В ядре",
                         "wrong": ["В рибосомах", "В лизосомах", "В аппарате Гольджи"]}],
            "cards": [
                {"q": "Где хранится ДНК эукариотической клетки?", "a": "В ядре",
                 "wrong": ["В рибосомах", "В лизосомах", "В аппарате Гольджи"], "hint": "органоид с оболочкой"},
                {"q": "Какую функцию выполняют митохондрии?", "a": "Вырабатывают АТФ"},
            ],
        },
        {"title": "Обмен веществ", "cards": [{"q": "Что такое метаболизм?", "a": "Совокупность химических реакций в организме"}]},
    ],
    "cards": [{"q": "Что такое фотосинтез?", "a": "Образование органических веществ из CO2 и воды на свету",
               "topic": "Обмен веществ"}],
}


def template_bytes() -> bytes:
    return json.dumps(TEMPLATE, ensure_ascii=False, indent=2).encode("utf-8")


# ---------------------------------------------------------------------------
# Текст
# ---------------------------------------------------------------------------

_BR = re.compile(r"<\s*(br\s*/?|/div|/p|/li|/tr)\s*>", re.I)
_TAG = re.compile(r"<[^>]*>")
_SOUND = re.compile(r"\[sound:[^\]]*\]")
_CLOZE = re.compile(r"\{\{c\d+::(.*?)(?:::(.*?))?\}\}", re.S)


def strip_html(s: str) -> str:
    s = _SOUND.sub("", s or "")
    s = _BR.sub("\n", s)
    s = _TAG.sub("", s)
    s = html.unescape(s).replace("\xa0", " ")
    lines = [re.sub(r"[ \t]+", " ", ln).strip() for ln in s.splitlines()]
    return re.sub(r"\n{3,}", "\n\n", "\n".join(lines)).strip()


def _s(v) -> str:
    return v.strip() if isinstance(v, str) else ""


def _list_of_str(v) -> list[str]:
    if isinstance(v, str):
        v = [v]
    return [x.strip() for x in v if isinstance(x, str) and x.strip()] if isinstance(v, list) else []


def _slug_id(seed: str) -> str:
    return "u_" + sha1(seed.encode("utf-8")).hexdigest()[:16]


def _format_errors(errors: list[str]) -> str:
    shown = errors[:MAX_ERRORS_SHOWN]
    more = len(errors) - len(shown)
    return "\n".join(shown) + (f"\nи ещё ошибок: {more}." if more > 0 else "")


# ---------------------------------------------------------------------------
# Свой JSON → внутренняя колода
# ---------------------------------------------------------------------------

def _first(d: dict, *names):
    for n in names:
        if d.get(n) not in (None, ""):
            return d[n]
    return None


def _norm_card(c, where: str, errors: list[str]) -> dict | None:
    if not isinstance(c, dict):
        errors.append(f"{where}: карточка должна быть объектом с полями q и a.")
        return None
    q, a = _first(c, "q", "text", "front"), _first(c, "a", "translation", "back")
    if not isinstance(q, str) or not q.strip():
        errors.append(f"{where}: нет вопроса (поле «q»).")
        return None
    if not isinstance(a, str) or not a.strip():
        errors.append(f"{where}: нет ответа (поле «a»).")
        return None
    q, a = q.strip(), a.strip()
    if len(q) > MAX_FIELD or len(a) > MAX_FIELD:
        errors.append(f"{where}: вопрос или ответ длиннее {MAX_FIELD} символов.")
        return None
    wrong_raw = _first(c, "wrong", "distractors")
    if wrong_raw is not None and not (isinstance(wrong_raw, list) and all(isinstance(x, str) for x in wrong_raw)):
        errors.append(f"{where}: «wrong» должно быть списком строк.")
        return None
    wrong, seen = [], {a.lower()}
    for w in _list_of_str(wrong_raw):
        if w.lower() not in seen:
            seen.add(w.lower())
            wrong.append(w)
    tags = _list_of_str(c.get("tags"))
    hint = _s(_first(c, "hint", "secondary_text")) or ", ".join(tags)
    out = {"text": q, "translation": a, "secondary_text": hint[:300], "example": _s(c.get("example"))[:MAX_FIELD],
           "distractors": wrong[:3], "flags": [], "topic": _s(c.get("topic"))}
    if c.get("change"):
        out["change"] = str(c["change"])[:40]
    fact = _s(c.get("fact"))[:MAX_FIELD]
    if fact:
        out["fact"] = fact
    return out


def _norm_points(raw, where: str, errors: list[str]) -> list[dict]:
    if raw is None:
        return []
    if not isinstance(raw, list):
        errors.append(f"{where}: «outline» должно быть списком.")
        return []
    out = []
    for i, p in enumerate(raw, 1):
        if isinstance(p, str):
            p = {"text": p}
        if not isinstance(p, dict) or not _s(p.get("text")):
            errors.append(f"{where}: тезис {i} без текста.")
            continue
        w = p.get("weight")
        out.append({"text": p["text"].strip()[:600], "variants": _list_of_str(p.get("variants"))[:8],
                    "weight": float(w) if isinstance(w, (int, float)) and not isinstance(w, bool) and w > 0 else 1.0})
    return out


def _norm_pretest(raw, where: str, problems: list[str]) -> list[dict]:
    out = []
    for i, p in enumerate(raw if isinstance(raw, list) else [], 1):
        if not isinstance(p, dict):
            continue
        q, correct = _s(p.get("q")), _s(_first(p, "correct", "a"))
        wrong = [w for w in _list_of_str(p.get("wrong")) if w.lower() != correct.lower()]
        if not q or not correct or len(wrong) < 2:
            problems.append(f"{where}: претест {i} пропущен (нужны q, correct и минимум два wrong).")
            continue
        out.append({"id": f"{where}-{i}", "q": q, "correct": correct, "wrong": wrong[:3], "why": _s(p.get("why"))})
    return out


def normalize_deck(raw, default_name: str = "") -> tuple[dict, list[str]]:
    """Своя колода (любая степень подробности) → внутренняя колода + нефатальные замечания.
    Ошибки структуры собираются все сразу и поднимаются одним DeckError."""
    errors: list[str] = []
    problems: list[str] = []
    if not isinstance(raw, dict):
        raise DeckError("Файл должен содержать JSON-объект с полями subject и cards.")
    if raw.get("format") not in (None, DECK_FORMAT):
        raise DeckError(f"Неизвестный формат «{raw.get('format')}». Ожидается «{DECK_FORMAT}».")
    subject = _s(raw.get("subject")) or _s(raw.get("title")) or default_name.strip()
    if not subject:
        errors.append("Не указан предмет: добавьте поле «subject» или «title».")
    title = _s(raw.get("title")) or subject

    topics: list[dict] = []
    by_title: dict[str, dict] = {}

    def topic_for(name: str, src: dict | None = None) -> dict:
        key = name.lower()
        t = by_title.get(key)
        if t is None:
            n = len(topics) + 1
            t = {"n": n, "key": f"t{n}", "title": name[:120], "section": None, "summary": "", "outline": [],
                 "pretest": [], "cards": []}
            topics.append(t)
            by_title[key] = t
        if src:
            t["summary"] = t["summary"] or _s(src.get("summary"))[:500]
        return t

    raw_topics = raw.get("topics")
    if raw_topics is not None and not isinstance(raw_topics, list):
        errors.append("«topics» должно быть списком.")
        raw_topics = []
    for ti, rt in enumerate(raw_topics or [], 1):
        if not isinstance(rt, dict):
            errors.append(f"Тема {ti}: должна быть объектом.")
            continue
        name = _s(_first(rt, "title", "name"))
        if not name:
            errors.append(f"Тема {ti}: нет названия (поле «title»).")
            continue
        t = topic_for(name, rt)
        where = f"Тема «{name}»"
        t["outline"] += _norm_points(rt.get("outline"), where, errors)
        t["pretest"] += _norm_pretest(rt.get("pretest"), where, problems)
        cards = rt.get("cards")
        if cards is not None and not isinstance(cards, list):
            errors.append(f"{where}: «cards» должно быть списком.")
            continue
        for ci, rc in enumerate(cards or [], 1):
            c = _norm_card(rc, f"{where}, карточка {ci}", errors)
            if c:
                c.pop("topic")
                t["cards"].append(c)

    top_cards = raw.get("cards")
    if top_cards is not None and not isinstance(top_cards, list):
        errors.append("«cards» должно быть списком.")
        top_cards = []
    for ci, rc in enumerate(top_cards or [], 1):
        c = _norm_card(rc, f"Карточка {ci}", errors)
        if c:
            t = topic_for(c.pop("topic") or title or subject)
            t["cards"].append(c)

    raw_tickets = raw.get("tickets")
    if raw_tickets is not None and not isinstance(raw_tickets, list):
        errors.append("«tickets» должно быть списком.")
        raw_tickets = []
    for i, rt in enumerate(raw_tickets or [], 1):
        q = _s(_first(rt, "question", "title")) if isinstance(rt, dict) else ""
        if not q:
            errors.append(f"Билет {i}: нет вопроса (поле «question»).")
            continue
        t = topic_for(_s(rt.get("topic")) or q)
        t["outline"] += _norm_points(rt.get("points") or rt.get("outline"), f"Билет {i}", errors)

    total = sum(len(t["cards"]) for t in topics)
    if not errors and total == 0:
        errors.append("В колоде нет карточек: добавьте «cards» с полями q и a.")
    if total > MAX_CARDS:
        errors.append(f"Слишком много карточек: {total}, допустимо не больше {MAX_CARDS}.")
    if errors:
        raise DeckError(_format_errors(errors))
    topics = [t for t in topics if t["cards"] or t["outline"]]
    for i, t in enumerate(topics, 1):
        t["n"], t["key"] = i, f"t{i}"

    exam = raw.get("exam") if isinstance(raw.get("exam"), dict) else {}
    try:
        days = int(exam.get("default_days") or 7)
    except (TypeError, ValueError):
        days = 7
    deck = {
        "format": DECK_FORMAT, "format_version": 1,
        "deck_id": _slug_id(_s(raw.get("deck_id")) or subject.lower()),
        "version": raw.get("version") or 1, "subject": subject[:80], "title": title[:200],
        "exam": {"title": _s(exam.get("title")) or "Билеты", "default_days": max(1, min(days, 365))},
        "intro": _list_of_str(raw.get("intro")),
        "links": [], "topics": topics,
        "plan": raw.get("plan") if isinstance(raw.get("plan"), list) else [],
        "changes": raw.get("changes") if isinstance(raw.get("changes"), list) else [],
    }
    check_deck(deck)
    return deck, problems


# ---------------------------------------------------------------------------
# Простая колода из строк (Anki .apkg, txt/tsv/csv)
# ---------------------------------------------------------------------------

def deck_from_rows(rows: list[dict], name: str, problems: list[str]) -> dict:
    """rows: [{"q", "a", "topic", "tags"}] → внутренняя колода (темы — по полю topic)."""
    if not rows:
        raise DeckError("В файле не найдено ни одной карточки.")
    if len(rows) > MAX_CARDS:
        raise DeckError(f"Слишком много карточек: {len(rows)}, допустимо не больше {MAX_CARDS}.")
    name = name.strip() or "Колода"
    raw = {"subject": name, "title": name, "cards": [
        {"q": r["q"], "a": r["a"], "topic": r.get("topic") or "", "tags": r.get("tags") or []} for r in rows]}
    deck, more = normalize_deck(raw)
    problems += more
    return deck


# --- текстовый экспорт Anki -------------------------------------------------

_SEP_NAMES = {"tab": "\t", "comma": ",", "semicolon": ";", "space": " ", "pipe": "|", "colon": ":"}


def decode_text(data: bytes) -> str:
    for enc in ("utf-8-sig", "cp1251"):
        try:
            return data.decode(enc)
        except UnicodeDecodeError:
            continue
    raise DeckError("Не удалось прочитать файл: нужна кодировка UTF-8.")


def parse_text_deck(data: bytes, name: str) -> tuple[dict, list[str]]:
    text = decode_text(data).replace("\r\n", "\n").replace("\r", "\n")
    problems: list[str] = []
    sep, is_html, cols = None, False, {}
    body: list[str] = []
    for ln in text.split("\n"):
        if ln.startswith("#") and not body:
            m = re.match(r"#\s*([a-z ]+?)\s*[:=]\s*(.*)$", ln, re.I)
            if not m:
                continue
            k, v = m.group(1).lower().strip(), m.group(2).strip()
            if k == "separator":
                sep = _SEP_NAMES.get(v.lower()) or (v if len(v) == 1 else None)
            elif k == "html":
                is_html = v.lower() == "true"
            elif k in ("deck column", "tags column", "notetype column") and v.isdigit() and int(v) > 0:
                cols[k.split()[0]] = int(v) - 1
            continue
        body.append(ln)
    body_text = "\n".join(body).strip("\n")
    if not body_text.strip():
        raise DeckError("В файле нет строк с карточками.")
    if sep is None:
        sep = "\t" if "\t" in body_text else (";" if ";" in body_text else ",")
    try:
        parsed = list(csv.reader(io.StringIO(body_text), delimiter=sep, quotechar='"'))
    except csv.Error as e:
        raise DeckError(f"Не удалось разобрать файл как таблицу: {e}") from e
    special = set(cols.values())
    rows = []
    for i, rec in enumerate(parsed, 1):
        if not any(x.strip() for x in rec):
            continue
        fields = [x for j, x in enumerate(rec) if j not in special]
        if len(fields) < 2:
            problems.append(f"Строка {i}: меньше двух столбцов, пропущена.")
            continue
        q, a = fields[0], fields[1]
        if is_html or "<" in q or "<" in a:
            q, a = strip_html(q), strip_html(a)
        q, a = q.strip(), a.strip()
        if not q or not a:
            problems.append(f"Строка {i}: пустой вопрос или ответ, пропущена.")
            continue
        topic = strip_html(rec[cols["deck"]]).replace("::", " — ") if "deck" in cols and cols["deck"] < len(rec) else ""
        tags = rec[cols["tags"]].split() if "tags" in cols and cols["tags"] < len(rec) else []
        rows.append({"q": q, "a": a, "topic": topic, "tags": tags})
    return deck_from_rows(rows, name, problems), problems


# --- Anki .apkg ------------------------------------------------------------

def _readonly_db(path: Path) -> sqlite3.Connection:
    """База из чужого файла: только чтение и только SELECT (авторизатор запрещает всё остальное)."""
    conn = sqlite3.connect(f"file:{path}?mode=ro", uri=True)

    def deny(action, *_):
        allowed = (sqlite3.SQLITE_SELECT, sqlite3.SQLITE_READ, sqlite3.SQLITE_FUNCTION)
        return sqlite3.SQLITE_OK if action in allowed else sqlite3.SQLITE_DENY
    conn.execute("PRAGMA query_only = ON")
    conn.set_authorizer(deny)
    return conn


def _cloze(text: str) -> tuple[str, str]:
    return (_CLOZE.sub(lambda m: f"[{m.group(2) or '…'}]", text), _CLOZE.sub(lambda m: m.group(1), text))


def parse_apkg(data: bytes, name: str) -> tuple[dict, list[str]]:
    problems: list[str] = []
    try:
        zf = zipfile.ZipFile(io.BytesIO(data))
    except zipfile.BadZipFile as e:
        raise DeckError("Файл не похож на экспорт Anki (.apkg): это не zip-архив.") from e
    with zf:
        names = {i.filename: i for i in zf.infolist()}
        member = next((n for n in ("collection.anki21", "collection.anki2") if n in names), None)
        if member is None:
            if "collection.anki21b" in names:
                raise DeckError("Колода сохранена в новом формате Anki. Экспортируйте её ещё раз с галочкой "
                                "«Поддержка старых версий Anki» или в виде текста («Заметки в виде простого текста»).")
            raise DeckError("В архиве нет базы коллекции Anki (collection.anki2).")
        info = names[member]
        if info.file_size > MAX_COLLECTION_BYTES:
            raise DeckError("База внутри архива слишком велика.")
        with tempfile.TemporaryDirectory(prefix="deck_apkg_") as tmp:
            path = Path(tmp) / "collection.sqlite"
            written = 0
            with zf.open(info) as src, open(path, "wb") as dst:
                while chunk := src.read(1 << 20):
                    written += len(chunk)
                    if written > MAX_COLLECTION_BYTES:
                        raise DeckError("База внутри архива слишком велика.")
                    dst.write(chunk)
            rows = _read_collection(path, problems)
    return deck_from_rows(rows, name, problems), problems


def _read_collection(path: Path, problems: list[str]) -> list[dict]:
    try:
        conn = _readonly_db(path)
        try:
            col = conn.execute("SELECT decks, models FROM col LIMIT 1").fetchone()
            decks_json, models_json = (json.loads(x or "{}") for x in col) if col else ({}, {})
            note_rows = conn.execute("SELECT id, mid, flds, tags FROM notes ORDER BY id").fetchall()
            card_deck = dict(conn.execute("SELECT nid, MIN(did) FROM cards GROUP BY nid").fetchall())
        finally:
            conn.close()
    except (sqlite3.Error, ValueError, TypeError) as e:
        raise DeckError("Не удалось прочитать заметки Anki: база повреждена или в неизвестном формате.") from e
    if len(note_rows) > MAX_CARDS:
        raise DeckError(f"Слишком много карточек: {len(note_rows)}, допустимо не больше {MAX_CARDS}.")
    deck_names = {str(k): _s(v.get("name")) for k, v in decks_json.items() if isinstance(v, dict)}
    cloze_models = {str(k) for k, v in models_json.items() if isinstance(v, dict) and v.get("type") == 1}
    rows = []
    for nid, mid, flds, tags in note_rows:
        parts = (flds or "").split("\x1f")
        if str(mid) in cloze_models:
            q, a = _cloze(parts[0])
            q, a = strip_html(q), strip_html(a)
        elif len(parts) >= 2:
            q, a = strip_html(parts[0]), strip_html(parts[1])
        else:
            problems.append(f"Заметка {nid}: меньше двух полей, пропущена.")
            continue
        if not q or not a:
            problems.append(f"Заметка {nid}: пустое поле (возможно, только картинка), пропущена.")
            continue
        dn = deck_names.get(str(card_deck.get(nid)), "")
        topic = "" if dn in ("", "Default", "По умолчанию") else dn.replace("::", " — ")
        rows.append({"q": q, "a": a, "topic": topic, "tags": (tags or "").split()})
    return rows


# ---------------------------------------------------------------------------
# Вход: файл → внутренняя колода
# ---------------------------------------------------------------------------

def parse_upload(filename: str, data: bytes) -> tuple[dict, list[str]]:
    """Содержимое загруженного файла → (колода для import_deck, замечания). Тип определяется по расширению."""
    fname = (filename or "").strip()
    ext = Path(fname).suffix.lower()
    stem = Path(fname).stem
    if not data:
        raise DeckError("Файл пустой.")
    limit = MAX_APKG_BYTES if ext == ".apkg" else MAX_UPLOAD_BYTES
    if len(data) > limit:
        raise DeckError(f"Файл слишком большой: допустимо не больше {limit // (1024 * 1024)} МБ.")
    if ext == ".json":
        try:
            raw = json.loads(decode_text(data))
        except json.JSONDecodeError as e:
            raise DeckError(f"Файл не является корректным JSON: строка {e.lineno}, столбец {e.colno} ({e.msg}).") from e
        return normalize_deck(raw, default_name=stem)
    if ext == ".apkg":
        return parse_apkg(data, stem)
    if ext in (".txt", ".tsv", ".csv"):
        return parse_text_deck(data, stem)
    raise DeckError("Поддерживаются файлы .json, .apkg, .txt, .tsv и .csv.")


def deck_preview(deck: dict, problems: list[str]) -> dict:
    cards = [(t["title"], c) for t in deck["topics"] for c in t["cards"]]
    return {
        "subject": deck["subject"], "title": deck["title"], "topics": len(deck["topics"]), "cards": len(cards),
        "cards_with_options": sum(1 for _, c in cards if len(c.get("distractors") or []) >= 2),
        "tickets": sum(1 for t in deck["topics"] if t.get("outline")),
        "first_cards": [{"topic": t, "q": c["text"][:200], "a": c["translation"][:200]} for t, c in cards[:5]],
        "problems": problems[:20], "problems_total": len(problems),
    }
