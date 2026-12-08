"""
Дешёвый вход: модели по этапам нарезки, свой ключ ИИ пользователя (BYOK), поставщик, совместимый с OpenAI (локальная модель),
кэш нарезки (тот же материал — ноль вызовов ИИ) и короткий путь от загрузки до первого шага.
Все вызовы модели подменены: настоящих ключей и сети нет.
"""
import asyncio
import contextlib
import io
from unittest.mock import AsyncMock, MagicMock, patch

import pytest
from fastapi import HTTPException
from fastapi.testclient import TestClient
from sqlalchemy import delete, func, select

from main import app
from app.core.config import settings
from app.database.session import AsyncSessionLocal
from app.database.models import AiTelemetryLog, Card, GenerationJob, PathCache, Source, UserSetting
from app.services import user_ai_key
from app.services.ai_gateway import client as ds
from app.services.ai_gateway import path_builder as pb
from app.services.ai_gateway import path_cache, routing
from app.services.ai_gateway.client import LLMTransientError, MODEL_FALLBACK, estimate_call_cost_usd
from app.services.generation_worker import _record_path_calls, process_generation_job
from app.services.knowledge_path import text_fingerprint, wipe_subject
from llm_fake import FakeLLM, patched

KEY = "sk-byok-SECRET-0123456789abcdef"
U1, U2 = "test_cost_entry_u1", "test_cost_entry_u2"
SUBJECT = "test_cost_entry_subject"
BOOK = (("Районный суд рассматривает дела по первой инстанции. Судья районного суда назначается Президентом. " * 8 + "\n") * 18
        + ("Нотариус удостоверяет сделки и выдаёт свидетельства о праве на наследство. Нотариальная палата объединяет нотариусов. " * 8
           + "\n") * 5)
RAW_MAP = {"title": "Суды и нотариат", "domain": "law", "nodes": [
    {"key": "b", "name": "Основа", "tier": 0, "order": 1, "summary": "s", "src": "1"},
    {"key": "t", "name": "Районный суд", "tier": 1, "order": 2, "summary": "Суд первой инстанции", "src": "2"},
    {"key": "n", "name": "Нотариат", "tier": 1, "order": 3, "summary": "Нотариус удостоверяет сделки", "src": "3"},
] + [{"key": f"s{i}", "name": f"Подтема {i}", "tier": 2, "parent": "t", "order": 3 + i, "summary": "s", "src": "4"} for i in range(1, 5)],
    "edges": []}


def run(coro):
    return asyncio.run(coro)


async def _cleanup():
    async with AsyncSessionLocal() as db:
        for user in (U1, U2):
            await wipe_subject(db, user, SUBJECT)
        await db.execute(delete(GenerationJob).where(GenerationJob.user_id.in_((U1, U2))))
        await db.execute(delete(AiTelemetryLog).where(AiTelemetryLog.user_id.in_((U1, U2))))
        await db.execute(delete(UserSetting).where(UserSetting.user_id.in_((U1, U2))))
        await db.execute(delete(PathCache).where(PathCache.owner_user_id.in_((U1, U2))))
        await db.commit()


@pytest.fixture(scope="module")
def api():
    # Фоновый воркер приложения не должен забирать задачи тестов: их запускают сами тесты
    with patch("app.services.generation_worker.claim_next_pending_job", return_value=None):
        with TestClient(app) as c:
            yield c


@pytest.fixture(autouse=True)
def _clean(api):
    run(_cleanup())
    yield
    run(_cleanup())


def _ok_response(content='{"ok": true}', usage=None):
    resp = MagicMock()
    resp.status_code = 200
    resp.json.return_value = {"choices": [{"message": {"content": content}, "finish_reason": "stop"}],
                              "usage": usage or {"prompt_tokens": 10, "completion_tokens": 2}}
    return resp


async def _store_key(user: str, base_url=None, model=None):
    async with AsyncSessionLocal() as db:
        db.add(UserSetting(user_id=user, daily_limit=10, subject_limits={"all": 10}, ai_key_enc=user_ai_key.encrypt_key(KEY),
                           ai_base_url=base_url, ai_model=model))
        await db.commit()


async def _job(user: str, replace_source_id=None) -> int:
    async with AsyncSessionLocal() as db:
        job = GenerationJob(user_id=user, subject=SUBJECT, theme="Учебник", raw_text=BOOK, status="processing", source_name="Учебник",
                            text_hash=text_fingerprint(BOOK), replace_source_id=replace_source_id, depth="standard")
        db.add(job)
        await db.commit()
        return job.id


async def _telemetry(job_id: int) -> list[AiTelemetryLog]:
    async with AsyncSessionLocal() as db:
        return (await db.execute(select(AiTelemetryLog).where(AiTelemetryLog.job_id == str(job_id),
                                                           AiTelemetryLog.user_id.in_((U1, U2))))).scalars().all()


async def _count(model, *where) -> int:
    async with AsyncSessionLocal() as db:
        return (await db.execute(select(func.count(model.id)).where(*where))).scalar() or 0


# --- 1. Модели по этапам ----------------------------------------------------------------------------------------------------

def test_stage_names_and_default_routing_changes_nothing(monkeypatch):
    assert routing.stage_of("cards*[a,b]#2") == "cards"
    assert routing.stage_of("map#alt1") == "map"
    assert routing.stage_of("facts[B1,B2]#1") == "facts"
    monkeypatch.setattr(settings, "AI_MODEL_CHEAP", "")
    monkeypatch.setattr(settings, "AI_STAGE_TIERS", "")
    # Дешёвая модель не задана: ни один этап не меняет поставщика и модель — вызовы как раньше
    for stage in routing.DEFAULT_STAGE_TIERS:
        assert routing.route(f"{stage}#1") == (None, None)


def test_cheap_tier_takes_mechanical_stages_and_env_overrides(monkeypatch):
    monkeypatch.setattr(settings, "AI_MODEL_CHEAP", "deepseek-lite")
    monkeypatch.setattr(settings, "AI_CHEAP_BASE_URL", "")
    monkeypatch.setattr(settings, "AI_STAGE_TIERS", "")
    for label in ("facts[B1]#1", "audit#2", "align#1"):
        assert routing.route(label) == (None, "deepseek-lite")
    for label in ("map#1", "cards[a]#1", "lesson[a]#1", "fill#1", "links#1", "intro#1", "gaps#1"):
        assert routing.route(label) == (None, None)

    monkeypatch.setattr(settings, "AI_STAGE_TIERS", "cards=cheap, facts=main,lesson=pro,intro=qwen-max")
    assert routing.route("cards[a]#1") == (None, "deepseek-lite")
    assert routing.route("facts[B1]#1") == (None, None)
    assert routing.route("lesson[a]#1") == (None, MODEL_FALLBACK)
    assert routing.route("intro#1") == (None, "qwen-max")

    # Дешёвая модель у другого поставщика: этап получает его целиком (адрес, ключ, модель)
    monkeypatch.setattr(settings, "AI_STAGE_TIERS", "")
    monkeypatch.setattr(settings, "AI_CHEAP_BASE_URL", "https://cheap.example.com/v1")
    monkeypatch.setattr(settings, "AI_CHEAP_API_KEY", "cheap-key-123456")
    prov, model = routing.route("audit#1")
    assert model is None and prov.kind == "openai_compatible" and prov.model == "deepseek-lite"
    assert prov.base_url == "https://cheap.example.com/v1" and "cheap-key" not in repr(prov)
    assert routing.routing_table()["audit"] == "openai_compatible@cheap.example.com/deepseek-lite"


def test_call_sends_stage_model_and_logs_stage_and_model(monkeypatch):
    monkeypatch.setattr(settings, "AI_MODEL_CHEAP", "deepseek-lite")
    monkeypatch.setattr(settings, "AI_CHEAP_BASE_URL", "")
    seen = []

    async def fake(user_prompt, **kwargs):
        seen.append(kwargs)
        model = kwargs.get("model") or "deepseek-flash"
        return {"ok": True}, {"cost_usd": 0.001, "model_requested": model, "model_resolved": model}

    log = []
    with patch("app.services.ai_gateway.client.call_deepseek", side_effect=fake):
        run(pb._call("p", 100, "facts[B1]#1", log))
        run(pb._call("p", 100, "cards[a]#1", log))
    assert seen[0]["model"] == "deepseek-lite" and "model" not in seen[1] and "provider" not in seen[1]
    assert [(c["stage"], c["model"], c["paid_by"]) for c in log] == [("facts", "deepseek-lite", "owner"), ("cards", "deepseek-flash", "owner")]


def test_price_table_per_model(monkeypatch):
    monkeypatch.setattr(settings, "AI_MODEL_PRICES", "llama3.1:8b=0/0/0;qwen-turbo=0.05/0.3/0.6")
    assert estimate_call_cost_usd(0, 1_000_000, 1_000_000, offpeak=True, model="llama3.1:8b") == 0.0
    # Скидка вне пика — только у DeepSeek
    assert estimate_call_cost_usd(0, 1_000_000, 0, offpeak=True, model="qwen-turbo") == 0.3
    flash = estimate_call_cost_usd(0, 1_000_000, 0, offpeak=True, model="deepseek-flash")
    assert flash == round(settings.DEEPSEEK_PRICE_CACHE_MISS / 2, 6)
    assert estimate_call_cost_usd(0, 1_000_000, 0, offpeak=True, model=MODEL_FALLBACK) > flash
    table = routing.price_table()
    assert table["llama3.1:8b"]["output"] == 0 and table["deepseek-flash"]["offpeak_discount"] is True


def test_telemetry_keeps_stage_model_payer_and_quota_ignores_user_paid():
    calls = [
        {"label": "facts[B1]#1", "stage": "facts", "model": "deepseek-lite", "model_requested": "deepseek-lite", "cost_usd": 0.01,
         "paid_by": "owner", "prompt_tokens": 10, "completion_tokens": 5},
        {"label": "cards[a]#1", "stage": "cards", "model": "deepseek-flash", "cost_usd": 0.5, "paid_by": "user",
         "prompt_tokens": 10, "completion_tokens": 5},
    ]
    run(_record_path_calls(987654, U1, calls))
    rows = sorted(run(_telemetry(987654)), key=lambda r: r.stage)
    assert [(r.stage, r.model_resolved, r.model_requested, r.paid_by) for r in rows] == [
        ("cards", "deepseek-flash", settings.DEEPSEEK_MODEL, "user"), ("facts", "deepseek-lite", "deepseek-lite", "owner")]

    async def spent():
        from app.services.quota import usage
        async with AsyncSessionLocal() as db:
            return (await usage(db, U1))["month_spend_usd"]
    assert run(spent()) == 0.01            # вызов на ключе пользователя в квоту владельца не идёт


# --- 3. Поставщик, совместимый с OpenAI (Ollama, LM Studio, vLLM) -------------------------------------------------------------

def test_openai_compatible_provider_from_env(monkeypatch):
    monkeypatch.setattr(settings, "AI_PROVIDER", "openai_compatible")
    monkeypatch.setattr(settings, "AI_BASE_URL", "http://localhost:11434/v1")
    monkeypatch.setattr(settings, "AI_API_KEY", "")
    monkeypatch.setattr(settings, "AI_MODEL", "llama3.1:8b")
    monkeypatch.setattr(settings, "AI_JSON_MODE", True)
    monkeypatch.setattr(settings, "AI_MODEL_PRICES", "llama3.1:8b=0/0/0")
    resp = _ok_response('```json\n{"cards": [{"t": "Вопрос?"}],}\n```',
                        {"prompt_tokens": 100, "completion_tokens": 10, "prompt_tokens_details": {"cached_tokens": 40}})
    with patch("httpx.AsyncClient.post", new_callable=AsyncMock, return_value=resp) as post:
        raw, meta = run(ds.call_deepseek("Запрос", system_instruction="SYS"))
    url, kwargs = post.call_args[0][0], post.call_args[1]
    assert url == "http://localhost:11434/v1/chat/completions"
    assert "Authorization" not in kwargs["headers"]                    # локальной модели ключ не нужен
    assert "thinking" not in kwargs["json"] and kwargs["json"]["model"] == "llama3.1:8b"
    assert kwargs["json"]["response_format"] == {"type": "json_object"}
    assert raw["cards"][0]["t"] == "Вопрос?"                           # JSON из ответа локальной модели чинится тем же разбором
    assert (meta["cache_hit_tokens"], meta["cache_miss_tokens"], meta["cost_usd"]) == (40, 60, 0.0)
    assert meta["provider"] == "openai_compatible" and meta["model_resolved"] == "llama3.1:8b"

    # Нет модели — у локального поставщика нет страховочной deepseek-v4-pro: ошибка сразу, без второго запроса
    bad = MagicMock(status_code=404, text="model not found")
    with patch("httpx.AsyncClient.post", new_callable=AsyncMock, return_value=bad) as post:
        with pytest.raises(RuntimeError):
            run(ds.call_deepseek("Запрос", system_instruction="SYS"))
    assert post.call_count == 1

    monkeypatch.setattr(settings, "AI_JSON_MODE", False)              # LM Studio не принимает json_object
    with patch("httpx.AsyncClient.post", new_callable=AsyncMock, return_value=_ok_response()) as post:
        run(ds.call_deepseek("Запрос", system_instruction="SYS"))
    assert "response_format" not in post.call_args[1]["json"]


def test_default_provider_is_still_deepseek():
    prov = routing.default_provider()
    assert settings.AI_PROVIDER == "deepseek" and prov.is_deepseek and prov.host == "api.deepseek.com"


# --- 2. Свой ключ ИИ ---------------------------------------------------------------------------------------------------------

def test_byok_key_is_validated_stored_encrypted_and_only_masked(api):
    h = {"X-User-Id": U1}
    with patch.object(user_ai_key, "probe_provider", new=AsyncMock()) as probe:
        r = api.post("/api/config/ai-key", headers=h, json={"api_key": KEY})
    assert r.status_code == 200, r.text
    assert KEY not in r.text and r.json()["has_key"] and r.json()["masked"] == routing.mask_key(KEY)
    prov = probe.call_args[0][0]
    assert prov.api_key == KEY and prov.is_deepseek and prov.model == "deepseek-flash" and prov.byok

    g = api.get("/api/config/ai-key", headers=h)
    assert g.json()["has_key"] and KEY not in g.text
    cfg = api.get("/api/config", headers=h)
    assert cfg.json()["has_ai_key"] is True and KEY not in cfg.text

    async def stored():
        async with AsyncSessionLocal() as db:
            return (await db.execute(select(UserSetting.ai_key_enc).where(UserSetting.user_id == U1))).scalar()
    enc = run(stored())
    assert KEY not in enc and user_ai_key.decrypt_key(enc) == KEY

    d = api.delete("/api/config/ai-key", headers=h)
    assert d.status_code == 200 and d.json()["has_key"] is False


def test_byok_rejects_bad_key_and_unsafe_address(api):
    h = {"X-User-Id": U1}
    unauthorized = MagicMock(status_code=401, text=f"Incorrect API key provided: {KEY}")
    with patch("httpx.AsyncClient.post", new_callable=AsyncMock, return_value=unauthorized):
        r = api.post("/api/config/ai-key", headers=h, json={"api_key": KEY})
    assert r.status_code == 400 and "не подошёл" in r.json()["detail"] and KEY not in r.text
    assert api.get("/api/config/ai-key", headers=h).json()["has_key"] is False

    for url in ("http://api.example.com/v1", "https://127.0.0.1/v1", "https://localhost:11434/v1"):
        with patch.object(user_ai_key, "probe_provider", new=AsyncMock()) as probe:
            r = api.post("/api/config/ai-key", headers=h, json={"api_key": KEY, "base_url": url, "model": "m"})
        assert r.status_code == 400 and not probe.called, url
    # У чужого поставщика нет модели по умолчанию
    with patch.object(user_ai_key, "_is_public_host", return_value=True), \
            patch.object(user_ai_key, "probe_provider", new=AsyncMock()):
        r = api.post("/api/config/ai-key", headers=h, json={"api_key": KEY, "base_url": "https://openrouter.ai/api/v1"})
    assert r.status_code == 400 and "модель" in r.json()["detail"]


def test_byok_call_uses_user_key_no_owner_fallback_and_redacts_errors(monkeypatch):
    monkeypatch.setattr(settings, "FALLBACK_AI_BASE_URL", "https://second.example.com/v1")
    monkeypatch.setattr(settings, "FALLBACK_AI_API_KEY", "owner-second-key")
    monkeypatch.setattr(settings, "FALLBACK_AI_MODEL", "second-model")
    user = user_ai_key.build_provider(KEY)
    out = io.StringIO()
    with routing.use_provider(user), contextlib.redirect_stdout(out):
        with patch("httpx.AsyncClient.post", new_callable=AsyncMock, return_value=_ok_response()) as post:
            _, meta = run(ds.call_deepseek("p", system_instruction="S"))
        assert post.call_args[1]["headers"]["Authorization"] == f"Bearer {KEY}"
        assert meta["paid_by"] == "user"
        # Сбой у поставщика пользователя: второй поставщик владельца не подключается (его деньги), ключ не попадает в ошибку
        busy = MagicMock(status_code=503, text=f"overloaded for key {KEY}")
        with patch("httpx.AsyncClient.post", new_callable=AsyncMock, return_value=busy) as post:
            with pytest.raises(LLMTransientError) as err:
                run(ds.call_deepseek("p", system_instruction="S"))
        assert post.call_count == 1 and KEY not in str(err.value)
        denied = MagicMock(status_code=401, text=f"Incorrect API key provided: {KEY[:-4]}****")
        with patch("httpx.AsyncClient.post", new_callable=AsyncMock, return_value=denied):
            with pytest.raises(RuntimeError) as err:
                run(ds.call_deepseek("p", system_instruction="S"))
        assert KEY[:-4] not in str(err.value)
    assert routing.user_provider() is None                            # вне задачи — снова ключ владельца
    assert KEY not in out.getvalue() and KEY[:-4] not in out.getvalue()


def test_byok_upload_skips_quota_and_offpeak_wait(api):
    run(_store_key(U1))

    def blocked(*a, **k):
        raise HTTPException(status_code=402, detail={"code": "quota", "message": "квота"})

    body = {"text": BOOK, "subject": SUBJECT}
    with patch.object(settings, "OFFPEAK_ONLY", True), patch.object(settings, "QUOTAS_ENABLED", True), \
            patch("app.services.quota.enforce_new_job", side_effect=blocked), \
            patch("app.api.endpoints.management.is_deepseek_offpeak", return_value=False):
        mine = api.post("/api/config/import", headers={"X-User-Id": U1}, json=body)
        other = api.post("/api/config/import", headers={"X-User-Id": U2}, json=body)
        cfg = api.get("/api/config", headers={"X-User-Id": U1}).json()
    assert mine.status_code == 200, mine.text
    assert mine.json()["is_immediate"] is True and mine.json()["ai_payer"] == "user"
    assert other.status_code == 402                                    # без своего ключа квоты владельца действуют
    assert cfg["offpeak_only"] is False and cfg["has_ai_key"] is True


def test_byok_job_runs_on_user_key_and_key_never_logged(monkeypatch):
    run(_store_key(U1))
    seen = []
    fake = FakeLLM(raw_map=RAW_MAP, cost=0.002)

    async def call(user_prompt, **kwargs):
        seen.append(kwargs.get("provider"))
        res, meta = await fake(user_prompt, **kwargs)
        return res, {**meta, "model_resolved": kwargs["provider"].model, "paid_by": "user"}

    out = io.StringIO()
    with patch("app.services.ai_gateway.client.call_deepseek", side_effect=call), contextlib.redirect_stdout(out):
        job_id = run(_job(U1))
        run(process_generation_job(job_id, is_offpeak=False))
    assert seen and all(p is not None and p.api_key == KEY and p.byok for p in seen)
    rows = run(_telemetry(job_id))
    assert rows and all(r.paid_by == "user" for r in rows)
    assert all(KEY not in (r.error_message or "") for r in rows)
    assert KEY not in out.getvalue()


def test_byok_unreadable_key_fails_job_instead_of_spending_owner_money():
    async def broken():
        async with AsyncSessionLocal() as db:
            db.add(UserSetting(user_id=U1, daily_limit=10, ai_key_enc="f1:not-a-valid-token"))
            await db.commit()
    run(broken())
    with patch("app.services.ai_gateway.client.call_deepseek", new=AsyncMock(side_effect=AssertionError("ИИ вызван"))):
        job_id = run(_job(U1))
        run(process_generation_job(job_id, is_offpeak=True))

    async def status():
        async with AsyncSessionLocal() as db:
            return (await db.execute(select(GenerationJob).where(GenerationJob.id == job_id))).scalar_one()
    job = run(status())
    assert job.status == "failed" and "ключ" in job.error_message.lower()


# --- 4. Кэш нарезки --------------------------------------------------------------------------------------------------------

def test_identical_reupload_costs_zero_ai_calls(monkeypatch):
    monkeypatch.setattr(settings, "PATH_CACHE", True)
    fake = FakeLLM(raw_map=RAW_MAP, cost=0.003)
    with patched(fake):
        first = run(_job(U1))
        run(process_generation_job(first, is_offpeak=True))
    assert fake.log and run(_count(PathCache, PathCache.owner_user_id == U1)) == 1
    cards_before = run(_count(Card, Card.user_id == U1, Card.subject == SUBJECT))
    assert cards_before > 0

    async def source_id():
        async with AsyncSessionLocal() as db:
            return (await db.execute(select(Source.id).where(Source.user_id == U1, Source.subject == SUBJECT))).scalar_one()
    # Повторная загрузка того же файла заменяет прежнюю нарезку (replace_source_id ставит загрузка по отпечатку текста)
    with patch("app.services.ai_gateway.client.call_deepseek", new=AsyncMock(side_effect=AssertionError("ИИ вызван"))) as ai:
        second = run(_job(U1, replace_source_id=run(source_id())))
        run(process_generation_job(second, is_offpeak=True))
    assert not ai.called
    assert run(_count(Card, Card.user_id == U1, Card.subject == SUBJECT)) == cards_before
    rows = run(_telemetry(second))
    assert [(r.stage, r.status, r.cost_usd) for r in rows] == [("cache", "cache_hit", 0.0)]
    async def job_state():
        async with AsyncSessionLocal() as db:
            return (await db.execute(select(GenerationJob).where(GenerationJob.id == second))).scalar_one()
    assert run(job_state()).status == "completed"


def test_cache_is_copied_into_other_users_tables_and_can_be_kept_private(monkeypatch):
    monkeypatch.setattr(settings, "PATH_CACHE", True)
    monkeypatch.setattr(settings, "PATH_CACHE_SHARED", True)
    with patched(FakeLLM(raw_map=RAW_MAP, cost=0.003)):
        run(process_generation_job(run(_job(U1)), is_offpeak=True))
    mine = run(_count(Card, Card.user_id == U1, Card.subject == SUBJECT))

    with patch("app.services.ai_gateway.client.call_deepseek", new=AsyncMock(side_effect=AssertionError("ИИ вызван"))):
        run(process_generation_job(run(_job(U2)), is_offpeak=True))
    assert run(_count(Card, Card.user_id == U2, Card.subject == SUBJECT)) == mine      # свои копии карточек
    assert run(_count(Card, Card.user_id == U1, Card.subject == SUBJECT)) == mine      # у первого ничего не изменилось

    async def wipe_u2():
        async with AsyncSessionLocal() as db:
            await wipe_subject(db, U2, SUBJECT)
            await db.commit()
    run(wipe_u2())
    monkeypatch.setattr(settings, "PATH_CACHE_SHARED", False)
    fake = FakeLLM(raw_map=RAW_MAP, cost=0.003)
    with patched(fake):
        run(process_generation_job(run(_job(U2)), is_offpeak=True))
    assert fake.log                                                    # чужая нарезка без общего кэша не берётся


def test_cache_key_depends_on_settings_course_and_models(monkeypatch):
    base = dict(depth="standard", source_kind=None, assoc=None, course=None)
    k = path_cache.cache_key("h", **base)
    assert k == path_cache.cache_key("h", **base)
    assert k != path_cache.cache_key("h2", **base)
    assert k != path_cache.cache_key("h", **{**base, "depth": "detailed"})
    assert k != path_cache.cache_key("h", **{**base, "course": {"nodes": [{"key": "a", "name": "A", "tier": 1}], "cards": {}}})
    assert k != path_cache.cache_key("h", **base, provider_signature="openai_compatible@x/llama")
    monkeypatch.setattr(settings, "AI_MODEL_CHEAP", "deepseek-lite")
    assert k != path_cache.cache_key("h", **base)                      # другие модели этапов — другая нарезка
    monkeypatch.setattr(settings, "PATH_CACHE_VERSION", "2")
    assert path_cache.cache_key("h", **base) != k


def test_upload_of_cached_material_runs_now_even_in_peak(api, monkeypatch):
    monkeypatch.setattr(settings, "PATH_CACHE", True)
    with patch.object(settings, "OFFPEAK_ONLY", False):
        first = api.post("/api/config/import", headers={"X-User-Id": U1}, json={"text": BOOK, "subject": SUBJECT})
    assert first.status_code == 200 and first.json()["ai_payer"] == "owner"
    with patched(FakeLLM(raw_map=RAW_MAP, cost=0.003)):
        run(process_generation_job(first.json()["job_id"], is_offpeak=True))

    with patch.object(settings, "OFFPEAK_ONLY", True), \
            patch("app.api.endpoints.management.is_deepseek_offpeak", return_value=False):
        again = api.post("/api/config/import", headers={"X-User-Id": U1}, json={"text": BOOK, "subject": SUBJECT})
    data = again.json()
    assert again.status_code == 200, again.text
    assert data["ai_payer"] == "cache" and data["is_immediate"] is True and "уже нарезан" in data["message"]
    with patch("app.services.ai_gateway.client.call_deepseek", new=AsyncMock(side_effect=AssertionError("ИИ вызван"))):
        run(process_generation_job(data["job_id"], is_offpeak=False))


# --- 5. Путь от материала до первого шага --------------------------------------------------------------------------------------

def test_subject_is_named_after_the_file_when_not_chosen(api):
    from app.api.endpoints.imports import default_subject
    assert default_subject("Гражданское_право-2024.pdf") == "гражданское право 2024"
    assert default_subject("") == "новый предмет"
    r = api.post("/api/config/import", headers={"X-User-Id": U1}, json={"text": "Химия\n" + BOOK})
    assert r.status_code == 200 and r.json()["subject"] == "химия"

    async def wipe():
        async with AsyncSessionLocal() as db:
            await db.execute(delete(GenerationJob).where(GenerationJob.user_id == U1))
            await db.commit()
    run(wipe())


def test_frontend_opens_ready_subject_and_has_key_field():
    from pathlib import Path
    root = Path(__file__).resolve().parents[1]
    js = (root / "app/static/js/app.js").read_text(encoding="utf-8")
    html = (root / "app/static/index.html").read_text(encoding="utf-8")
    assert "thisJob.status === 'completed'" in js and "openReadySubject" in js      # готово — сразу «Учёба» этого предмета
    assert "subjectFromMaterial(files[0].name)" in js                                 # предмет можно не вводить
    assert 'id="ai-key-card"' in html and "Свой ключ ИИ" in html
    assert (root / "docs/ENTRY_FUNNEL.md").exists()


def test_admin_report_compares_stages_and_models(api):
    run(_record_path_calls(987655, U1, [
        {"label": "facts[B1]#1", "stage": "facts", "model": "deepseek-lite", "cost_usd": 0.01, "prompt_tokens": 100,
         "completion_tokens": 50, "cache_hit_tokens": 80},
        {"label": "facts[B2]#1", "stage": "facts", "model": "deepseek-lite", "cost_usd": 0.02, "error": "битый JSON"},
    ]))
    with patch.object(settings, "ADMIN_TOKEN", "test-admin-token"):
        assert api.get("/api/admin/ai-models-report").status_code == 403
        r = api.get("/api/admin/ai-models-report", headers={"X-Admin-Token": "test-admin-token"})
        status = api.get("/api/admin/ai-provider", headers={"X-Admin-Token": "test-admin-token"}).json()
    assert r.status_code == 200
    row = next(x for x in r.json()["rows"] if x["stage"] == "facts" and x["model"] == "deepseek-lite")
    assert row["calls"] >= 2 and row["failed"] >= 1 and row["cost_usd"] >= 0.03
    assert status["routing"]["facts"].endswith("/deepseek-flash") and "deepseek-flash" in status["prices"]
