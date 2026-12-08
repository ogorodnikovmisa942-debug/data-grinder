"""Отчёты админки: страница /api/admin/dashboard и меню «Отчёты» в боте."""
import asyncio
from types import SimpleNamespace
from unittest.mock import patch

import pytest
from fastapi.testclient import TestClient

from app.core.config import settings
from app.services import admin_reports as ar
from main import app

TOKEN = "dash-test-token"


@pytest.fixture
def client(monkeypatch):
    monkeypatch.setattr(settings, "ADMIN_TOKEN", TOKEN)
    # with-блок запускает старт приложения: создаются таблицы базы; фоновый воркер нарезки не нужен
    with patch("app.services.generation_worker.claim_next_pending_job", return_value=None):
        with TestClient(app) as c:
            yield c


def test_dashboard_requires_token(client):
    assert client.get("/api/admin/dashboard").status_code == 403
    assert client.get("/api/admin/dashboard?token=wrong").status_code == 403


def test_dashboard_renders_with_query_token_and_header(client):
    r = client.get(f"/api/admin/dashboard?token={TOKEN}")
    assert r.status_code == 200
    assert r.headers["content-type"].startswith("text/html")
    assert r.headers["cache-control"] == "no-store" and r.headers["referrer-policy"] == "no-referrer"
    for title in ("Статус ИИ", "Расход ИИ", "Предтест", "Подача текста урока", "Прогноз повторений"):
        assert title in r.text
    assert 'name="viewport"' in r.text and "<script" not in r.text and "http://" not in r.text and "https://" not in r.text
    assert f"/api/admin/pretest/stats?token={TOKEN}" in r.text
    assert f"/api/admin/fsrs-benchmark?format=text&amp;token={TOKEN}" in r.text
    assert client.get("/api/admin/dashboard", headers={"X-Admin-Token": TOKEN}).status_code == 200


def test_dashboard_does_not_leak_secret_key(client, monkeypatch):
    monkeypatch.setattr(settings, "DEEPSEEK_API_KEY", "sk-supersecretvalue1234")
    html = client.get(f"/api/admin/dashboard?token={TOKEN}").text
    assert "sk-supersecretvalue1234" not in html


def test_report_endpoints_accept_query_token(client):
    for path in ("ai-provider", "pretest/stats", "ai-models-report", "lesson-experiment", "fsrs-benchmark"):
        assert client.get(f"/api/admin/{path}").status_code == 403, path
        assert client.get(f"/api/admin/{path}?token={TOKEN}").status_code == 200, path


def test_benchmark_lines_say_how_many_reviews_are_missing():
    assert ar.benchmark_lines({"status": "empty", "message": "Журнал повторений пуст — сравнивать нечего."}) == [
        "Журнал повторений пуст — сравнивать нечего."]
    table = {"id": "all_long_clean", "n": 40, "cards": 5, "models": [
        {"key": "app", "label": "Ваш", "log_loss": 0.4, "rmse_bins": 0.05},
        {"key": "fsrs6", "label": "FSRS-6", "log_loss": 0.39, "rmse_bins": 0.04}]}
    data = {"status": "success", "verdict": {"text": "Мало данных."},
            "report": {"summary": {"reviews": 90, "cards": 5, "users": 2}, "tables": [table]}}
    text = "\n".join(ar.benchmark_lines(data))
    assert "нужно хотя бы 1000" in text and "сейчас 40" in text and "не хватает 960" in text
    assert "Ваш (ваш алгоритм): 0.4000 / 0.0500" in text


def test_empty_report_lines_are_graceful():
    assert "нет" in ar.pretest_lines({"questions": [], "attempts": 0, "min_n": 8, "rate": 0.7, "obvious_count": 0})[0]
    assert "нет" in ar.ai_models_lines({"rows": [], "days": 30})[0]
    assert "нет" in ar.pretest_regenerate_lines({"obvious": 0, "nodes": 0, "replaced": 0})[0]
    variants = {k: {"users": 0} for k in ("typing", "instant", "compressed")}
    assert "нет" in ar.lesson_experiment_lines({"days": 30, "variants": variants, "actions": {}})[0]


# --- бот ---

class FakeMessage:
    def __init__(self):
        self.edits, self.docs = [], []

    async def edit_text(self, text, reply_markup=None, parse_mode=None):
        self.edits.append((text, reply_markup, parse_mode))

    async def answer_document(self, doc, **kw):
        self.docs.append(doc)


class FakeCallback:
    def __init__(self, data, uid):
        self.data, self.from_user, self.message, self.answers = data, SimpleNamespace(id=uid), FakeMessage(), []

    async def answer(self, text=None, show_alert=False):
        self.answers.append(text)


ADMIN_ID = 4242001


def _press(data, uid=ADMIN_ID):
    from app.bot import admin_handlers
    cb = FakeCallback(data, uid)
    asyncio.run(admin_handlers.handle_admin_callbacks(cb))
    return cb


def test_bot_reports_menu_is_in_admin_keyboard_and_admin_only():
    from app.bot import admin_handlers
    from app.bot.keyboards import build_admin_keyboard
    buttons = [b.callback_data for row in build_admin_keyboard(1).inline_keyboard for b in row]
    assert "admin_reports" in buttons
    denied = _press("admin_reports", uid=1)
    assert denied.answers == ["❌ Доступ запрещен"] and not denied.message.edits
    with patch.object(admin_handlers, "ADMIN_USERS", {ADMIN_ID}):
        cb = _press("admin_reports")
    text, markup, mode = cb.message.edits[0]
    assert mode == "HTML" and "ОТЧЁТЫ" in text
    assert {"admin_rep_bench", "admin_rep_pretest", "admin_rep_ai", "admin_rep_lesson", "admin_rep_provider"} <= {
        b.callback_data for row in markup.inline_keyboard for b in row}


def test_bot_every_report_replies_in_russian_html_without_crash(client):
    from app.bot import admin_handlers
    with patch.object(admin_handlers, "ADMIN_USERS", {ADMIN_ID}):
        for data, title in (("admin_rep_bench", "Точность FSRS"), ("admin_rep_pretest", "Предтест"),
                            ("admin_rep_ai", "Расход ИИ"), ("admin_rep_lesson", "Подача текста урока"),
                            ("admin_rep_provider", "Статус ИИ")):
            cb = _press(data)
            text, markup, mode = cb.message.edits[0]
            assert mode == "HTML" and title in text, data
            assert any(b.callback_data == "admin_reports" for row in markup.inline_keyboard for b in row)


def test_bot_report_text_is_escaped_and_truncated():
    from app.bot.admin_report_views import render_report, MAX_TEXT
    out = render_report("A", ["<script>&"] + ["x" * 500] * 30)
    assert "&lt;script&gt;&amp;" in out and "<script>" not in out
    assert len(out) < 4096 and "обрезано" in out and MAX_TEXT < 4096


def test_bot_pretest_regeneration_needs_confirmation():
    from app.bot import admin_handlers
    calls = []

    async def fake_regen(db, limit=10):
        calls.append(limit)
        return {"obvious": 3, "nodes": 2, "replaced": 3, "failed": 0, "cost_usd": 0.001}

    with patch.object(admin_handlers, "ADMIN_USERS", {ADMIN_ID}), patch.object(ar, "pretest_regenerate_data", fake_regen):
        ask = _press("admin_rep_pretest_regen")
        assert calls == [] and "Перегенерировать" in ask.message.edits[0][0]
        assert "admin_rep_pretest_regen_ok" in [b.callback_data for row in ask.message.edits[0][1].inline_keyboard for b in row]
        done = _press("admin_rep_pretest_regen_ok")
    assert calls == [10] and "заменено: 3" in done.message.edits[0][0]
