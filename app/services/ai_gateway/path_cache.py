"""
Кэш нарезки: один и тот же материал с теми же настройками не режется ИИ второй раз.

Ключ — отпечаток текста (knowledge_path.text_fingerprint: без колонтитулов «=== файл ===», пробелов и регистра) + глубина, тип
материала, вид подсказок-ассоциаций + отпечаток курса предмета (новый материал режется с оглядкой на уже имеющиеся темы и
карточки) + модели этапов (routing) + версия конвейера и его настройки из окружения. Что-то изменилось — другой ключ, нарезка заново.

Хранится результат build_learning_path (карта, уроки, карточки, конспект) в zlib-JSON. При попадании результат сохраняется в таблицы
нового владельца обычным save_learning_path: у каждого пользователя свои копии узлов и карточек, прогресс не общий.

Кто получает готовую нарезку:
  * тот же пользователь — всегда (повторная загрузка того же файла стоит 0);
  * другой пользователь — при PATH_CACHE_SHARED=1 (по умолчанию). Получить её может только тот, у кого уже есть точно такой же
    текст: нарезка выводится из текста и ничего сверх него не раскрывает. Курс другого пользователя в нарезку не попадает — его
    отпечаток входит в ключ, поэтому чужой непустой курс никогда не совпадёт с вашим.
Не кэшируется: нарезка с дырами (темы без карточек после сбоя ИИ — повторная загрузка должна их достроить) и нарезка без ИИ
(словарь: она и так бесплатна).
"""
from __future__ import annotations

import hashlib
import json
import os
import zlib

from sqlalchemy import select, update

from app.core.config import settings
from . import routing

# Меняется при изменении промптов или конвейера, которое должно дать другие карточки: старые записи кэша перестают совпадать
PIPELINE_VERSION = "2026-12-08"
# Настройки конвейера из окружения, от которых зависит колода
_ENV_KNOBS = ("PATH_CHARS_PER_CARD", "PATH_FACTS", "PATH_FACTS_SCALE", "PATH_QUALITY_GATE", "PATH_MAX_CARDS_PER_SOURCE",
              "PATH_COURSE_CARD_CAP", "PATH_THINK_CORE", "PATH_CARD_CAPS", "PATH_MAX_TOTAL_CARDS")


def course_fingerprint(course: dict | None) -> str:
    """Отпечаток курса предмета, к которому добавляется материал: темы и вопросы-ответы в устойчивом порядке."""
    if not course or not course.get("nodes"):
        return "none"
    nodes = sorted((n.get("key") or "", n.get("name") or "", n.get("tier"), n.get("parent") or "") for n in course["nodes"])
    cards = {k: sorted((c.get("q") or "", c.get("a") or "") for c in v) for k, v in (course.get("cards") or {}).items()}
    blob = json.dumps({"n": nodes, "c": sorted(cards.items()), "i": bool(course.get("has_intro"))}, ensure_ascii=False)
    return hashlib.sha256(blob.encode("utf-8")).hexdigest()


def cache_key(text_hash: str, *, depth: str | None, source_kind: str | None, assoc: str | None, course: dict | None,
              provider_signature: str | None = None) -> str:
    """provider_signature — чем режется материал (свой ключ пользователя); пусто — модели владельца по этапам."""
    parts = {
        "v": PIPELINE_VERSION, "cv": settings.PATH_CACHE_VERSION, "t": text_hash, "d": depth or "", "k": source_kind or "",
        "a": assoc or "", "c": course_fingerprint(course), "m": provider_signature or routing.routing_signature(),
        "env": {k: os.getenv(k, "") for k in _ENV_KNOBS},
    }
    return hashlib.sha256(json.dumps(parts, sort_keys=True, ensure_ascii=False).encode("utf-8")).hexdigest()


async def has(db, key: str, user_id: str) -> bool:
    """Есть ли готовая нарезка, которую этот пользователь может получить (для загрузки: такую задачу можно запускать сразу)."""
    if not settings.PATH_CACHE or not key:
        return False
    from app.database.models import PathCache
    q = select(PathCache.id).where(PathCache.cache_key == key)
    if not settings.PATH_CACHE_SHARED:
        q = q.where(PathCache.owner_user_id == user_id)
    return (await db.execute(q.limit(1))).first() is not None


async def load(db, key: str, user_id: str) -> dict | None:
    """Готовый результат build_learning_path (без телеметрии вызовов) или None. Считает попадание."""
    if not settings.PATH_CACHE or not key:
        return None
    from app.database.models import PathCache, utc_now
    q = select(PathCache).where(PathCache.cache_key == key)
    if not settings.PATH_CACHE_SHARED:
        q = q.where(PathCache.owner_user_id == user_id)
    row = (await db.execute(q.limit(1))).scalar_one_or_none()
    if not row:
        return None
    try:
        result = json.loads(zlib.decompress(row.result_z).decode("utf-8"))
    except (zlib.error, ValueError) as e:
        print(f"[Path Cache WARN] запись #{row.id} не читается ({e}), режем заново", flush=True)
        return None
    await db.execute(update(PathCache).where(PathCache.id == row.id).values(hits=PathCache.hits + 1, last_hit_at=utc_now()))
    await db.commit()
    result["calls"] = []
    result["cost_usd"] = 0.0
    result["from_cache"] = {"saved_usd": round(row.cost_usd or 0.0, 6), "same_user": row.owner_user_id == user_id}
    return result


def cacheable(result: dict) -> bool:
    return bool(result.get("packs")) and not result.get("missing_nodes") and bool(result.get("calls"))


async def store(db, key: str, text_hash: str, user_id: str, result: dict) -> bool:
    """Сохраняет нарезку для повторного использования. Сбой кэша на задачу не влияет."""
    if not settings.PATH_CACHE or not key or not cacheable(result):
        return False
    from app.database.models import PathCache
    try:
        if (await db.execute(select(PathCache.id).where(PathCache.cache_key == key))).first():
            return False
        clean = {k: v for k, v in result.items() if k not in ("calls", "from_cache")}
        blob = zlib.compress(json.dumps(clean, ensure_ascii=False, default=list).encode("utf-8"), 6)
        db.add(PathCache(cache_key=key, text_hash=text_hash or "", owner_user_id=str(user_id)[:64], result_z=blob,
                         cards_count=sum(len(p.get("cards") or []) for p in (clean.get("packs") or {}).values()),
                         cost_usd=float(result.get("cost_usd") or 0.0)))
        await db.commit()
        return True
    except Exception as e:  # noqa: BLE001
        await db.rollback()
        print(f"[Path Cache WARN] не сохранено: {e}", flush=True)
        return False
