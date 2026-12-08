# app/services/admin_reports.py
"""Отчёты администратора: один источник данных и текста для HTTP-эндпоинтов, HTML-страницы и бота.

Функции *_data собирают данные (async, принимают сессию БД), функции *_lines превращают их в короткие
строки по-русски БЕЗ разметки. Экранирование (HTML) делает тот, кто показывает: бот или страница.
"""
import asyncio
from datetime import timedelta
from typing import Optional

from sqlalchemy import Integer, func, select

from app.core.config import settings
from app.database.models import AiTelemetryLog, utc_now

BENCHMARK_MIN_REVIEWS = 1000   # как в fsrs_benchmark.verdict: меньше — вывод только предварительный


# --- FSRS: ваш алгоритм против эталонного -----------------------------------------------------------------------------

async def benchmark_data(db, user_id: Optional[str] = None, fit: bool = False) -> dict:
    """Проигрывает журнал повторений через ваш FSRS и ванильные; ничего не меняет в базе."""
    from app.services.fsrs_benchmark import load_reviews_from_db, run_benchmark, format_report

    reviews = await load_reviews_from_db(db, user_id=user_id)
    if not reviews:
        return {"status": "empty", "message": "Журнал повторений пуст — сравнивать нечего.", "reviews": 0}
    source = "база приложения" + (f", пользователь {user_id}" if user_id else "")
    report = await asyncio.to_thread(run_benchmark, reviews, fit=fit, fit_max_evals=200, source=source)
    return {"status": "success", "reviews": len(reviews), "verdict": report["verdict"],
            "table": format_report(report), "report": report}


def benchmark_lines(data: dict) -> list[str]:
    if data.get("status") != "success":
        return [data.get("message") or "Нет данных для сравнения."]
    report = data["report"]
    s = report["summary"]
    main = next((t for t in report["tables"] if t["id"] == "all_long_clean"), None)
    n_main = main["n"] if main else 0
    lines = [f"Повторений в журнале: {s['reviews']}, карточек: {s['cards']}, пользователей: {s['users']}.",
             f"Для сравнения пригодно повторов через сутки и дольше: {n_main}."]
    if n_main < BENCHMARK_MIN_REVIEWS:
        lines.append(f"Пока мало данных: нужно хотя бы {BENCHMARK_MIN_REVIEWS} таких повторов, "
                     f"сейчас {n_main} (не хватает {BENCHMARK_MIN_REVIEWS - n_main}). Цифры ниже ориентировочные.")
    if main and main["models"] and main["n"]:
        lines.append("Модель: ошибка прогноза (log loss) / калибровка (RMSE). Чем меньше, тем лучше.")
        for m in sorted(main["models"], key=lambda m: m["log_loss"] if m["log_loss"] is not None else 9e9):
            mark = " (ваш алгоритм)" if m["key"] == "app" else ""
            lines.append(f"{m['label']}{mark}: {m['log_loss']:.4f} / {m['rmse_bins']:.4f}")
    lines.append("Вывод: " + data["verdict"]["text"])
    return lines


# --- Предтест ---------------------------------------------------------------------------------------------------------

async def pretest_stats_data(db, min_n: Optional[int] = None, rate: Optional[float] = None) -> dict:
    """Доля верных первых ответов по каждому вопросу; obvious — «слишком очевидный», на перегенерацию."""
    from app.database.models import KnowledgeNode
    from app.services.pretest import question_stats, find_item, OBVIOUS_MIN_N, OBVIOUS_RATE
    stats = await question_stats(db, min_n=min_n, rate=rate)
    node_ids = {s["node_id"] for s in stats if s["node_id"]}
    nodes = ({n.id: n for n in (await db.execute(select(KnowledgeNode).where(KnowledgeNode.id.in_(node_ids)))).scalars().all()}
             if node_ids else {})
    for s in stats:
        node = nodes.get(s["node_id"])
        item = find_item(node, s["question_id"]) if node else None
        s["node_name"] = node.name if node else None
        s["subject"] = node.subject if node else None
        s["question"] = item["q"] if item else None
    return {
        "status": "success",
        "min_n": min_n or OBVIOUS_MIN_N,
        "rate": rate or OBVIOUS_RATE,
        "questions": stats,
        "obvious_count": sum(1 for s in stats if s["obvious"]),
        "attempts": sum(s["attempts"] for s in stats),
    }


def pretest_lines(data: dict, max_items: int = 10) -> list[str]:
    qs = data["questions"]
    if not qs:
        return ["Ответов на вопросы предтеста пока нет — судить не по чему."]
    lines = [f"Вопросов с ответами: {len(qs)}, всего первых ответов: {data['attempts']}.",
             f"«Слишком очевидный» вопрос: не менее {data['min_n']} учеников ответили, и верно более {round(data['rate'] * 100)}%.",
             f"Слишком очевидных сейчас: {data['obvious_count']}."]
    obvious = sorted((q for q in qs if q["obvious"]), key=lambda q: -q["correct_rate"])
    for q in obvious[:max_items]:
        title = q.get("question") or q["question_id"]
        topic = f" [{q['node_name']}]" if q.get("node_name") else ""
        lines.append(f"{round(q['correct_rate'] * 100)}% верно ({q['correct']}/{q['attempts']}){topic}: {title}")
    if len(obvious) > max_items:
        lines.append(f"…и ещё {len(obvious) - max_items} (полный список в файле).")
    return lines


async def pretest_regenerate_data(db, limit: int = 10) -> dict:
    """Новые вопросы для тем с «слишком очевидными» вопросами (вызов ИИ). Коммитит сам."""
    from app.services.pretest import regenerate_obvious
    from app.services.generation_worker import _record_path_calls
    calls: list[dict] = []
    report = await regenerate_obvious(db, limit=limit, calls=calls)
    await db.commit()
    if calls:
        await _record_path_calls("pretest-regenerate", "admin", calls)
    return {"status": "success", **report, "cost_usd": round(sum(c.get("cost_usd", 0.0) for c in calls), 6)}


def pretest_regenerate_lines(report: dict) -> list[str]:
    if not report.get("obvious"):
        return ["Слишком очевидных вопросов нет — перегенерировать нечего."]
    lines = [f"Очевидных вопросов: {report['obvious']}, тем обработано: {report.get('nodes', 0)}, "
             f"вопросов заменено: {report.get('replaced', 0)}."]
    if report.get("failed"):
        lines.append(f"Не удалось получить новые вопросы для тем: {report['failed']} (повторите позже).")
    lines.append(f"Расход на ИИ: ${report.get('cost_usd', 0):.4f}.")
    return lines


# --- Расход ИИ по этапам и моделям ------------------------------------------------------------------------------------

async def ai_models_data(db, days: int = 30) -> dict:
    from app.services.ai_gateway.routing import price_table, routing_table
    since = utc_now() - timedelta(days=days)
    rows = (await db.execute(
        select(AiTelemetryLog.stage, AiTelemetryLog.model_resolved, AiTelemetryLog.paid_by,
               func.count(AiTelemetryLog.id), func.sum(AiTelemetryLog.cost_usd),
               func.sum(AiTelemetryLog.prompt_tokens), func.sum(AiTelemetryLog.cache_hit_tokens),
               func.sum(AiTelemetryLog.completion_tokens),
               func.sum(func.cast(AiTelemetryLog.status == "failed", Integer)),
               func.sum(func.cast(AiTelemetryLog.is_truncated, Integer)))
        .where(AiTelemetryLog.created_at >= since)
        .group_by(AiTelemetryLog.stage, AiTelemetryLog.model_resolved, AiTelemetryLog.paid_by)
        .order_by(func.sum(AiTelemetryLog.cost_usd).desc())
    )).all()
    return {"status": "success", "days": days, "routing": routing_table(), "prices": price_table(), "rows": [
        {"stage": r[0] or "?", "model": r[1], "paid_by": r[2] or "owner", "calls": int(r[3] or 0),
         "cost_usd": round(float(r[4] or 0.0), 6), "prompt_tokens": int(r[5] or 0), "cache_hit_tokens": int(r[6] or 0),
         "completion_tokens": int(r[7] or 0), "failed": int(r[8] or 0), "truncated": int(r[9] or 0)}
        for r in rows]}


def ai_models_lines(data: dict, max_rows: int = 12) -> list[str]:
    rows = data["rows"]
    if not rows:
        return [f"За {data['days']} дн. вызовов ИИ в журнале нет."]
    owner = [r for r in rows if r["paid_by"] != "user"]
    user = [r for r in rows if r["paid_by"] == "user"]
    total = sum(r["cost_usd"] for r in owner)
    lines = [f"За {data['days']} дн. ваш расход: ${total:.4f} ({sum(r['calls'] for r in owner)} вызовов)."]
    if user:
        lines.append(f"На ключах пользователей: {sum(r['calls'] for r in user)} вызовов (вам не в расход).")
    lines.append("Этап / модель: вызовов, расход, сбоев, обрезано, из кэша токенов")
    for r in rows[:max_rows]:
        who = " [ключ пользователя]" if r["paid_by"] == "user" else ""
        lines.append(f"{r['stage']} / {r['model']}{who}: {r['calls']}, ${r['cost_usd']:.4f}, "
                     f"{r['failed']}, {r['truncated']}, {r['cache_hit_tokens']}")
    if len(rows) > max_rows:
        lines.append(f"…и ещё {len(rows) - max_rows} строк (полный отчёт в файле).")
    return lines


# --- Статус ИИ --------------------------------------------------------------------------------------------------------

def ai_provider_data() -> dict:
    from app.services.ai_gateway.routing import price_table, routing_table
    has_key = bool(settings.DEEPSEEK_API_KEY)

    def mask_key(k: str) -> str:
        if not k:
            return ""
        if len(k) <= 8:
            return "***"
        return f"{k[:4]}...{k[-4:]}"

    return {
        "status": "success",
        "provider": "deepseek",
        "model": settings.DEEPSEEK_MODEL,
        "active_has_key": has_key,
        "deepseek": {
            "model": settings.DEEPSEEK_MODEL,
            "base_url": settings.DEEPSEEK_BASE_URL,
            "has_key": has_key,
            "key_masked": mask_key(settings.DEEPSEEK_API_KEY),
        },
        # Модели по этапам нарезки и цены (ai_gateway/routing.py): AI_MODEL_CHEAP, AI_STAGE_TIERS, AI_MODEL_PRICES
        "routing": routing_table(),
        "prices": price_table(),
    }


def ai_provider_lines(data: dict) -> list[str]:
    d = data["deepseek"]
    lines = [f"Провайдер: {data['provider']}, основная модель: {d['model']}.",
             "Ключ: " + (f"задан ({d['key_masked']})" if d["has_key"] else "НЕ ЗАДАН — добавьте DEEPSEEK_API_KEY в .env"),
             "Модель по этапам нарезки:"]
    lines += [f"{stage}: {route}" for stage, route in data["routing"].items()]
    return lines


# --- Эксперимент с подачей текста урока -------------------------------------------------------------------------------

async def lesson_experiment_data(db, days: int = 30) -> dict:
    from app.database.models import LearningEvent
    from app.services.lesson_flow import experiment_summary
    since = utc_now() - timedelta(days=days)
    rows = (await db.execute(select(LearningEvent).where(LearningEvent.created_at >= since))).scalars().all()
    return {"status": "success", "days": days, **experiment_summary(rows)}


def _pct(v) -> str:
    return "—" if v is None else f"{round(v * 100)}%"


VARIANT_LABELS = {"typing": "печатается по буквам", "instant": "сразу целиком", "compressed": "сжатый текст"}


def lesson_experiment_lines(data: dict) -> list[str]:
    variants = data["variants"]
    if not any(v["users"] for v in variants.values()):
        return [f"За {data['days']} дн. событий по урокам нет — сравнивать пока нечего."]
    lines = [f"За {data['days']} дн. Режим подачи сейчас: {data.get('mode')}.",
             "Вариант: учеников, уроков открыто/пройдено (доля), мс на слово, пролистано, точность ответов"]
    for key, v in variants.items():
        label = VARIANT_LABELS.get(key, key)
        mpw = "—" if v["median_ms_per_word"] is None else str(v["median_ms_per_word"])
        lines.append(f"{label}: {v['users']}, {v['lessons_opened']}/{v['lessons_completed']} ({_pct(v['completion_rate'])}), "
                     f"{mpw}, {_pct(v['skim_share'])}, {_pct(v['answer_accuracy'])}")
    a = data["actions"]
    lines.append(f"Правок карточек: {a['card_rewrite']}, отказов от карточек: {a['card_reject']}, "
                 f"возвратов: {a['card_restore']}.")
    return lines
