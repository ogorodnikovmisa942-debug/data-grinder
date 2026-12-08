# app/bot/admin_report_views.py
"""Меню «Отчёты» в админке бота: те же сервисные функции, что и у HTTP-отчётов (app/services/admin_reports.py)."""
import csv
import io
import json
from html import escape

from aiogram.types import BufferedInputFile, CallbackQuery, InlineKeyboardButton, InlineKeyboardMarkup

from app.database.session import AsyncSessionLocal
from app.database.models import utc_now
from app.services import admin_reports as ar

MAX_TEXT = 3800            # лимит Telegram — 4096 знаков на сообщение
REPORT_DAYS = 30
REGEN_LIMIT = 10


def build_reports_keyboard() -> InlineKeyboardMarkup:
    return InlineKeyboardMarkup(inline_keyboard=[
        [InlineKeyboardButton(text="🧮 Точность FSRS", callback_data="admin_rep_bench")],
        [InlineKeyboardButton(text="🧩 Предтест: очевидные вопросы", callback_data="admin_rep_pretest")],
        [InlineKeyboardButton(text="💰 Расход ИИ по этапам", callback_data="admin_rep_ai")],
        [InlineKeyboardButton(text="📖 Подача текста урока (A/B)", callback_data="admin_rep_lesson")],
        [InlineKeyboardButton(text="🤖 Статус ИИ и модели", callback_data="admin_rep_provider")],
        [InlineKeyboardButton(text="🔙 Главное меню", callback_data="admin_menu")],
    ])


def _back_keyboard(extra: list[list[InlineKeyboardButton]] | None = None) -> InlineKeyboardMarkup:
    rows = list(extra or [])
    rows.append([InlineKeyboardButton(text="📊 К отчётам", callback_data="admin_reports"),
                 InlineKeyboardButton(text="🔙 Главное меню", callback_data="admin_menu")])
    return InlineKeyboardMarkup(inline_keyboard=rows)


def render_report(title: str, lines: list[str]) -> str:
    """Заголовок + строки, значения экранированы под HTML; длинное обрезается под лимит Telegram."""
    out = [f"<b>{escape(title)}</b>", ""]
    size = len(out[0])
    for i, line in enumerate(lines):
        part = escape(line)
        if size + len(part) > MAX_TEXT:
            out.append(f"<i>…обрезано, ещё строк: {len(lines) - i}. Полные данные — в файле ниже, если он есть.</i>")
            break
        out.append(part)
        size += len(part) + 1
    return "\n".join(out)


def _json_file(data, name: str) -> BufferedInputFile:
    payload = json.dumps(data, ensure_ascii=False, indent=2, default=str).encode("utf-8")
    return BufferedInputFile(payload, filename=f"{name}_{utc_now().strftime('%Y%m%d_%H%M')}.json")


def _csv_file(rows: list[dict], name: str) -> BufferedInputFile:
    out = io.StringIO()
    out.write("﻿")
    if rows:
        writer = csv.DictWriter(out, fieldnames=list(rows[0].keys()), lineterminator="\n")
        writer.writeheader()
        writer.writerows(rows)
    return BufferedInputFile(out.getvalue().encode("utf-8"), filename=f"{name}_{utc_now().strftime('%Y%m%d_%H%M')}.csv")


async def _show(callback: CallbackQuery, title: str, lines: list[str], extra_rows=None, files=()):
    await callback.message.edit_text(render_report(title, lines), reply_markup=_back_keyboard(extra_rows), parse_mode="HTML")
    for f in files:
        await callback.message.answer_document(f)


async def handle_report_action(callback: CallbackQuery, action: str) -> bool:
    """Обрабатывает admin_reports / admin_rep_*. Возвращает True, если действие относилось к отчётам.
    Права администратора проверяет вызывающий обработчик."""
    if action == "admin_reports":
        await callback.message.edit_text(
            "📊 <b>ОТЧЁТЫ</b>\n\nВыберите отчёт. Подробнее, как читать цифры, — в docs/ADMIN.md.",
            reply_markup=build_reports_keyboard(), parse_mode="HTML")
        await callback.answer()
        return True

    if action == "admin_rep_bench":
        await callback.answer("Считаю, это может занять до минуты…")
        async with AsyncSessionLocal() as db:
            data = await ar.benchmark_data(db)
        files = []
        if data["status"] == "success":
            files = [BufferedInputFile(data["table"].encode("utf-8"), filename=f"fsrs_benchmark_{utc_now().strftime('%Y%m%d_%H%M')}.txt"),
                     _json_file(data["report"], "fsrs_benchmark")]
        await _show(callback, "🧮 Точность FSRS", ar.benchmark_lines(data), files=files)

    elif action == "admin_rep_pretest":
        await callback.answer()
        async with AsyncSessionLocal() as db:
            data = await ar.pretest_stats_data(db)
        extra = [[InlineKeyboardButton(text="♻️ Перегенерировать очевидные", callback_data="admin_rep_pretest_regen")]] \
            if data["obvious_count"] else None
        await _show(callback, "🧩 Предтест", ar.pretest_lines(data), extra, [_json_file(data, "pretest_stats")] if data["questions"] else [])

    elif action == "admin_rep_pretest_regen":
        # Шаг подтверждения: вызов ИИ платный, поэтому сразу не запускаем
        await callback.answer()
        await callback.message.edit_text(
            "♻️ <b>Перегенерировать очевидные вопросы предтеста?</b>\n\n"
            f"ИИ заменит слишком лёгкие вопросы (до {REGEN_LIMIT} тем за раз). Это платный вызов, "
            "порядка $0.0005 на тему. Остальные вопросы останутся.",
            reply_markup=InlineKeyboardMarkup(inline_keyboard=[
                [InlineKeyboardButton(text="✅ Да, перегенерировать", callback_data="admin_rep_pretest_regen_ok")],
                [InlineKeyboardButton(text="✖️ Отмена", callback_data="admin_rep_pretest")],
            ]), parse_mode="HTML")

    elif action == "admin_rep_pretest_regen_ok":
        await callback.answer("Запрашиваю новые вопросы…")
        async with AsyncSessionLocal() as db:
            report = await ar.pretest_regenerate_data(db, limit=REGEN_LIMIT)
        await _show(callback, "♻️ Перегенерация предтеста", ar.pretest_regenerate_lines(report))

    elif action == "admin_rep_ai":
        await callback.answer()
        async with AsyncSessionLocal() as db:
            data = await ar.ai_models_data(db, days=REPORT_DAYS)
        files = [_csv_file(data["rows"], "ai_models_report")] if data["rows"] else []
        await _show(callback, "💰 Расход ИИ по этапам", ar.ai_models_lines(data), files=files)

    elif action == "admin_rep_lesson":
        await callback.answer()
        async with AsyncSessionLocal() as db:
            data = await ar.lesson_experiment_data(db, days=REPORT_DAYS)
        has_data = any(v["users"] for v in data["variants"].values())
        await _show(callback, "📖 Подача текста урока", ar.lesson_experiment_lines(data),
                    files=[_json_file(data, "lesson_experiment")] if has_data else [])

    elif action == "admin_rep_provider":
        await callback.answer()
        await _show(callback, "🤖 Статус ИИ", ar.ai_provider_lines(ar.ai_provider_data()))

    else:
        return False
    return True
