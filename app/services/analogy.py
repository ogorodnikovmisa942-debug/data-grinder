"""
Своя аналогия ученика и дешёвая проверка «где она ломается».

Придумать аналогию можно, только поняв суть (эффект генерации), но неверная аналогия закрепится. Поэтому один короткий вызов
модели (без «обдумывания», вывод до ANALOGY_MAX_TOKENS) называет границу аналогии: где она перестаёт работать. Сама граница учит.
Проверка необязательна (ANALOGY_CHECK_ENABLED) и ограничена ANALOGY_PER_DAY вызовами в сутки на пользователя.
"""
import re
import time

from fastapi import HTTPException

from app.core.config import settings
from app.services.ai_gateway import client as ai_client
from app.services.ai_gateway.lesson_style import split_sentences, strip_filler

ANALOGY_PREFIX = "analogy:"
ANALOGY_MAX_TOKENS = 220
ANALOGY_MAX_CHARS = 500
BREAKS_MAX_SENTENCES = 3
BREAKS_MAX_CHARS = 420

ANALOGY_SYSTEM = (
    "You review a learner's OWN analogy for a concept. Reply in the language of the analogy (usually Russian). "
    "Say in 1-3 short plain sentences WHERE the analogy breaks: the property of the concept that the analogy gets wrong or misses. "
    "If the analogy is wrong at its core, say so first and name the decisive difference. Never praise, never greet, "
    "no filler like 'отличная аналогия' or 'давай разберёмся'. Use only the facts given. "
    'Return strictly raw JSON: {"breaks": "..."}'
)


def check_available() -> bool:
    return bool(settings.ANALOGY_CHECK_ENABLED and (settings.DEEPSEEK_API_KEY or "").strip())


async def enforce_analogy_quota(db, user_id: str) -> None:
    """Не больше ANALOGY_PER_DAY проверок в сутки на пользователя (по телеметрии, как у «Мнемоники»)."""
    from app.services.quota import ai_events_today, _is_free_of_caps
    if _is_free_of_caps(user_id):
        return
    if await ai_events_today(db, user_id, ANALOGY_PREFIX) >= settings.ANALOGY_PER_DAY:
        raise HTTPException(status_code=429, detail=f"Проверка аналогий: не больше {settings.ANALOGY_PER_DAY} в сутки. Аналогия сохранена без проверки.")


def clean_breaks(text: str) -> str:
    """1–3 фразы, без «воды», не длиннее BREAKS_MAX_CHARS."""
    t = strip_filler(re.sub(r"\s+", " ", str(text or "")).strip())
    sentences = split_sentences(t)[:BREAKS_MAX_SENTENCES]
    out = " ".join(sentences)
    if len(out) > BREAKS_MAX_CHARS:
        out = out[:BREAKS_MAX_CHARS].rsplit(" ", 1)[0].rstrip(",;:—-") + "…"
    return out


def build_prompt(analogy: str, concept: str, summary: str, facts: list[str], learner: dict | None = None) -> str:
    lines = [
        f"CONCEPT: {concept}",
        f"SUMMARY: {summary or '-'}",
        "FACTS: " + (" | ".join(f for f in facts[:8] if f) or "-"),
    ]
    if learner and (learner.get("goal") or learner.get("known")):
        lines.append(f"LEARNER: learns it for: {learner.get('goal') or '-'}; already knows: {learner.get('known') or '-'}")
    lines.append(f"ANALOGY: {analogy}")
    return "\n".join(lines)


async def check_analogy(analogy: str, concept: str, summary: str, facts: list[str], learner: dict | None = None,
                        calls: list | None = None) -> str:
    """«Где аналогия ломается»: 1–3 фразы. calls — учёт расхода (вызывающий пишет его в телеметрию)."""
    started = time.time()
    raw, meta = await ai_client.call_deepseek(
        build_prompt(analogy, concept, summary, facts, learner),
        system_instruction=ANALOGY_SYSTEM,
        max_tokens=ANALOGY_MAX_TOKENS,
        timeout=30.0,
        temperature=0.2,
    )
    if calls is not None:
        meta = meta or {}
        calls.append({"label": "analogy#1", "duration_ms": int((time.time() - started) * 1000),
                      "prompt_tokens": meta.get("prompt_tokens", 0), "cache_hit_tokens": meta.get("cache_hit_tokens", 0),
                      "completion_tokens": meta.get("completion_tokens", 0), "cost_usd": meta.get("cost_usd", 0.0),
                      "finish_reason": meta.get("finish_reason"), "model": meta.get("model_resolved"), "error": None})
    breaks = raw.get("breaks") if isinstance(raw, dict) else None
    return clean_breaks(breaks or "")


__all__ = ["ANALOGY_PREFIX", "ANALOGY_MAX_CHARS", "check_available", "enforce_analogy_quota", "clean_breaks", "build_prompt",
           "check_analogy"]
