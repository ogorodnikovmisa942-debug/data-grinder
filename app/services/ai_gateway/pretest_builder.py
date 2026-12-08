"""
Предтест темы: вопрос до урока, на котором ученик должен немного ошибиться.

Два дешёвых запроса без книги (только карточки темы), свой статичный системный промпт (pretest_prompts.py):
  1) MISCONCEPTIONS — типичные ошибки новичков по теме. Кэшируются в узле (knowledge_nodes.pretest["misconceptions"]) и при
     перегенерации повторно не запрашиваются. PATH_PRETEST_MISCONCEPTIONS=0 выключает шаг (дешевле, дистракторы слабее).
  2) PRETEST — 2 вопроса на тему (выбор, оценка числа, порядок); неверные варианты взяты из ошибок шага 1.
Каждый вопрос проходит программную проверку (pretest_quality.py): угадываемые по форме отбраковываются, тема без годного
вопроса получает один повторный запрос с перечнем причин. Сбой не фатален: тема остаётся с прежним вопросом урока.
PATH_PRETEST=0 выключает генерацию предтеста целиком. Модуль чистый: в БД ничего не пишет.
"""
import asyncio
import hashlib
import math
import os
import random
import re
import time

from .pretest_prompts import PRETEST_SYSTEM_PROMPT, build_misconceptions_task, build_pretest_task
from .pretest_quality import needs_options, validate_pretest_item

PRETEST_ENABLED = os.getenv("PATH_PRETEST", "1").lower() in ("1", "true", "yes")
MISCONCEPTIONS_ENABLED = os.getenv("PATH_PRETEST_MISCONCEPTIONS", "1").lower() in ("1", "true", "yes")
PRETEST_BATCH_NODES = 8
PRETEST_CONCURRENCY = 8
PRETEST_MAX_TOKENS = 12000
MISCONCEPTIONS_MAX_TOKENS = 6000
ITEMS_PER_NODE = 2
MAX_CARDS_IN_BLOCK = 12
MAX_MISCONCEPTIONS = 5
# Оценка расхода для Budget: запрос узла (заголовок + карточки) и ответ (2 вопроса / 4 ошибки)
PRETEST_IN_PER_NODE, PRETEST_OUT_PER_NODE = 700, 380
MISC_IN_PER_NODE, MISC_OUT_PER_NODE = 550, 160
VALID_KINDS = {"choice", "number", "order"}


def question_id(kind: str, q: str) -> str:
    """Устойчивый id вопроса: одинаковый у одного и того же вопроса в копиях курса разных пользователей."""
    norm = re.sub(r"\s+", " ", re.sub(r"[^\w\s]", " ", str(q or "").lower().replace("ё", "е"))).strip()
    return "pq_" + hashlib.sha1(f"{kind}|{norm}".encode("utf-8")).hexdigest()[:12]


def _num(value) -> float | None:
    if isinstance(value, bool) or value is None:
        return None
    if isinstance(value, (int, float)):
        return float(value) if math.isfinite(float(value)) else None
    m = re.search(r"-?\d+(?:[.,]\d+)?", str(value))
    return float(m.group(0).replace(",", ".")) if m else None


def _nice_step(lo: float, hi: float) -> float:
    span = max(hi - lo, 1e-9) / 100.0
    base = 10 ** math.floor(math.log10(span))
    for m in (1, 2, 5, 10):
        if base * m >= span:
            return round(base * m, 10)
    return base * 10


def _card_fronts(numbers, cards: list[dict]) -> list[str]:
    out = []
    for n in numbers if isinstance(numbers, list) else []:
        i = _num(n)
        if i is not None and 1 <= int(i) <= len(cards):
            front = cards[int(i) - 1]["text"]
            if front not in out:
                out.append(front)
    return out[:3]


def normalize_pretest_item(raw, cards: list[dict] | None = None) -> tuple[dict | None, list[str]]:
    """Ответ модели → вопрос в формате приложения. Возвращает (вопрос | None, причины отказа)."""
    if not isinstance(raw, dict):
        return None, ["не объект"]
    kind = str(raw.get("k") or raw.get("kind") or "choice").strip().lower()
    q = re.sub(r"\s+", " ", str(raw.get("q") or "")).strip()
    why = re.sub(r"\s+", " ", str(raw.get("why") or "")).strip()
    if kind not in VALID_KINDS:
        return None, ["неизвестный вид вопроса"]
    item: dict = {"id": question_id(kind, q), "kind": kind, "q": q, "why": why, "cards": _card_fronts(raw.get("cards"), cards or []),
            "needs_options": needs_options(q)}
    rng = random.Random(item["id"])          # детерминированно: повторная нормализация даёт тот же порядок
    if kind == "choice":
        options = [re.sub(r"\s+", " ", str(o)).strip() for o in (raw.get("options") or []) if str(o).strip()]
        answer = _num(raw.get("answer"))
        answer = int(answer) if answer is not None else -1
        miss = [re.sub(r"\s+", " ", str(m or "")).strip() for m in (raw.get("miss") or [])]
        miss = (miss + [""] * len(options))[:len(options)]
        item.update(options=options, answer=answer, miss=miss)
        problems = validate_pretest_item(item)
        if problems:
            return None, problems
        # Модель почти всегда ставит верный ответ первым — перемешиваем вместе с пояснениями к вариантам
        order = list(range(len(options)))
        rng.shuffle(order)
        item["options"] = [options[i] for i in order]
        item["miss"] = [miss[i] for i in order]
        item["answer"] = order.index(answer)
        item["miss"][item["answer"]] = ""
    elif kind == "number":
        answer, tol, lo, hi = _num(raw.get("answer")), _num(raw.get("tol")), _num(raw.get("min")), _num(raw.get("max"))
        item.update(answer=answer, tol=tol if tol is not None else 0.2, min=lo, max=hi,
                    unit=str(raw.get("unit") or "").strip()[:20])
        problems = validate_pretest_item(item)
        if problems:
            return None, problems
        item["step"] = _nice_step(lo, hi)
    else:
        items = [re.sub(r"\s+", " ", str(o)).strip() for o in (raw.get("items") or []) if str(o).strip()]
        item["items"] = items
        problems = validate_pretest_item(item)
        if problems:
            return None, problems
        shown = items[:]
        for _ in range(6):                    # показанный порядок не должен совпадать с верным
            rng.shuffle(shown)
            if shown != items:
                break
        item["shown"] = shown
    return item, []


def normalize_pretest_nodes(raw, requested: list[str], cards_by_node: dict[str, list[dict]]) -> tuple[dict[str, list[dict]], dict[str, list[str]]]:
    """{ключ: годные вопросы} и {ключ: причины отказа} только для запрошенных узлов."""
    got: dict[str, list[dict]] = {}
    rejected: dict[str, list[str]] = {}
    wanted = set(requested)
    for node in (raw or {}).get("nodes") or [] if isinstance(raw, dict) else []:
        if not isinstance(node, dict):
            continue
        key = str(node.get("key") or "").strip()
        if key not in wanted or key in got:
            continue
        items, seen = [], set()
        for r in node.get("items") or []:
            item, problems = normalize_pretest_item(r, cards_by_node.get(key) or [])
            if item and item["id"] not in seen:
                seen.add(item["id"])
                items.append(item)
            elif problems:
                rejected.setdefault(key, []).extend(problems)
        got[key] = items[:ITEMS_PER_NODE]
    return got, rejected


def normalize_misconceptions(raw, requested: list[str]) -> dict[str, list[str]]:
    out: dict[str, list[str]] = {}
    wanted = set(requested)
    for node in (raw or {}).get("nodes") or [] if isinstance(raw, dict) else []:
        if not isinstance(node, dict):
            continue
        key = str(node.get("key") or "").strip()
        if key not in wanted:
            continue
        items = []
        for m in node.get("m") or node.get("misconceptions") or []:
            text = re.sub(r"\s+", " ", str(m or "")).strip()
            if text and len(text.split()) <= 30 and text not in items:
                items.append(text)
        if items:
            out[key] = items[:MAX_MISCONCEPTIONS]
    return out


def _node_block(node: dict, cards: list[dict], misconceptions: list[str] | None = None) -> str:
    lines = [f"### {node['key']} | {node['name']}", f"SUMMARY: {node.get('summary') or '-'}", "CARDS:"]
    lines += [f"{i}. Q: {c['text']} | A: {c['translation']}" for i, c in enumerate(cards[:MAX_CARDS_IN_BLOCK], 1)]
    if misconceptions:
        lines.append("MISCONCEPTIONS:")
        lines += [f"- {m}" for m in misconceptions]
    return "\n".join(lines)


async def _call(prompt: str, max_tokens: int, label: str, calls_log: list, temperature: float = 0.3) -> dict:
    """Один запрос с системным промптом предтеста; расход пишется в общий журнал вызовов курса."""
    from . import path_builder as pb
    from .client import LLMCallError
    from . import routing
    # Тот же выбор модели, что у остальных этапов нарезки: свой ключ пользователя — его поставщиком, ярус по этапу.
    provider, stage_model = routing.route(label)
    extra: dict = {}
    if provider is not None:
        extra["provider"] = provider
    if stage_model:
        extra["model"] = stage_model
    started = time.time()
    try:
        res, meta = await pb._get_call_deepseek()(prompt, system_instruction=PRETEST_SYSTEM_PROMPT, max_tokens=max_tokens,
                                                  timeout=pb.LLM_TIMEOUT_S, temperature=temperature, **extra)
    except LLMCallError as e:
        pb._log_call(calls_log, label, started, e.meta, error=str(e)[:200])
        raise
    except Exception as e:  # noqa: BLE001
        pb._log_call(calls_log, label, started, {}, error=f"{type(e).__name__}: {str(e)[:150]}")
        raise
    pb._log_call(calls_log, label, started, meta)
    return res


async def build_misconceptions(path_map: dict, cards_by_node: dict[str, list[dict]], keys: list[str], calls_log: list,
                               cached: dict[str, list[str]] | None = None) -> dict[str, list[str]]:
    """Типичные ошибки новичков по темам; уже известные (cached) повторно не запрашиваются."""
    by_key = {n["key"]: n for n in path_map["nodes"]}
    result = {k: v for k, v in (cached or {}).items() if v}
    todo = [k for k in keys if k in by_key and cards_by_node.get(k) and k not in result]
    sem = asyncio.Semaphore(PRETEST_CONCURRENCY)

    async def run(chunk: list[str]) -> dict[str, list[str]]:
        async with sem:
            blocks = "\n\n".join(_node_block(by_key[k], cards_by_node[k]) for k in chunk)
            try:
                raw = await _call(build_misconceptions_task(blocks), MISCONCEPTIONS_MAX_TOKENS, f"misconceptions[{','.join(chunk)}]", calls_log)
            except Exception as e:  # noqa: BLE001
                print(f"[Pretest WARN] MISCONCEPTIONS {chunk}: {e}", flush=True)
                return {}
            return normalize_misconceptions(raw, chunk)

    chunks = [todo[i:i + PRETEST_BATCH_NODES] for i in range(0, len(todo), PRETEST_BATCH_NODES)]
    for part in await asyncio.gather(*(run(c) for c in chunks)):
        result.update(part)
    return result


def _nudge(rejected: dict[str, list[str]], avoid: dict[str, list[str]] | None) -> str:
    lines = []
    for key, reasons in rejected.items():
        lines.append(f"{key}: the previous items were rejected by the app: {'; '.join(dict.fromkeys(reasons))}.")
    for key, qs in (avoid or {}).items():
        if qs:
            lines.append(f"{key}: these questions were TOO OBVIOUS (most learners answered them correctly), write harder ones that "
                         f"target a misconception: {' | '.join(qs)}")
    return ("NOTE:\n" + "\n".join(lines)) if lines else ""


async def build_pretests(path_map: dict, cards_by_node: dict[str, list[dict]], keys: list[str], calls_log: list,
                         budget=None, source_type: str | None = None, misconceptions: dict[str, list[str]] | None = None,
                         avoid: dict[str, list[str]] | None = None, force: bool = False,
                         must_keep: float = 0.0) -> tuple[dict[str, dict], dict]:
    """Предтест тем keys: {ключ: {"items": [...], "misconceptions": [...]}} и отчёт. Никогда не бросает исключений.
    misconceptions — уже известные ошибки новичков (кэш узла), avoid — {ключ: [слишком очевидные вопросы]} для перегенерации,
    must_keep — сколько бюджета сберечь на обязательные этапы (уроки)."""
    if not (PRETEST_ENABLED or force):
        return {}, {"skipped": "PATH_PRETEST=0"}
    by_key = {n["key"]: n for n in path_map["nodes"]}
    keys = [k for k in dict.fromkeys(keys) if k in by_key and cards_by_node.get(k)]
    if not keys:
        return {}, {"nodes": 0}
    use_misc = MISCONCEPTIONS_ENABLED
    if budget is not None:
        need_misc = sum(1 for k in keys if not (misconceptions or {}).get(k)) if use_misc else 0
        est = (budget.cost(miss=PRETEST_IN_PER_NODE * len(keys), out=PRETEST_OUT_PER_NODE * len(keys))
               + budget.cost(miss=MISC_IN_PER_NODE * need_misc, out=MISC_OUT_PER_NODE * need_misc))
        if not budget.allows("предтест", est, must_keep):
            return {}, {"nodes": len(keys), "skipped": "бюджет"}
    try:
        misc = (await build_misconceptions(path_map, cards_by_node, keys, calls_log, misconceptions) if use_misc
                else {k: v for k, v in (misconceptions or {}).items() if v})
    except Exception as e:  # noqa: BLE001
        print(f"[Pretest WARN] MISCONCEPTIONS: {e}", flush=True)
        misc = dict(misconceptions or {})

    sem = asyncio.Semaphore(PRETEST_CONCURRENCY)
    rejected_all: dict[str, list[str]] = {}

    async def run(chunk: list[str], nudge: str, attempt: int) -> dict[str, list[dict]]:
        async with sem:
            blocks = "\n\n".join(_node_block(by_key[k], cards_by_node[k], misc.get(k)) for k in chunk)
            try:
                raw = await _call(build_pretest_task(blocks, source_type, nudge), PRETEST_MAX_TOKENS,
                                  f"pretest[{','.join(chunk)}]#{attempt}", calls_log, temperature=0.3 if attempt == 1 else 0.7)
            except Exception as e:  # noqa: BLE001
                print(f"[Pretest WARN] PRETEST {chunk} #{attempt}: {e}", flush=True)
                return {}
            got, rejected = normalize_pretest_nodes(raw, chunk, cards_by_node)
            for k, reasons in rejected.items():
                rejected_all.setdefault(k, []).extend(reasons)
            return got

    items: dict[str, list[dict]] = {}
    chunks = [keys[i:i + PRETEST_BATCH_NODES] for i in range(0, len(keys), PRETEST_BATCH_NODES)]
    first_nudge = _nudge({}, avoid)
    for part in await asyncio.gather(*(run(c, first_nudge, 1) for c in chunks)):
        items.update({k: v for k, v in part.items() if v})
    retry = [k for k in keys if not items.get(k)]
    if retry:
        nudge = _nudge({k: rejected_all.get(k, ["ответа не было"]) for k in retry}, {k: v for k, v in (avoid or {}).items() if k in retry})
        rchunks = [retry[i:i + PRETEST_BATCH_NODES] for i in range(0, len(retry), PRETEST_BATCH_NODES)]
        for part in await asyncio.gather(*(run(c, nudge, 2) for c in rchunks)):
            items.update({k: v for k, v in part.items() if v})

    result = {k: {"items": items[k], "misconceptions": misc.get(k, [])} for k in keys if items.get(k)}
    reasons: dict[str, int] = {}
    for rs in rejected_all.values():
        for r in rs:
            reasons[r] = reasons.get(r, 0) + 1
    report = {"nodes": len(keys), "with_items": len(result), "items": sum(len(v["items"]) for v in result.values()),
              "misconceptions_nodes": sum(1 for k in keys if misc.get(k)), "retried": len(retry), "rejected": reasons}
    return result, report


__all__ = [
    "PRETEST_ENABLED", "MISCONCEPTIONS_ENABLED", "question_id", "normalize_pretest_item", "normalize_pretest_nodes",
    "normalize_misconceptions", "build_misconceptions", "build_pretests",
]
