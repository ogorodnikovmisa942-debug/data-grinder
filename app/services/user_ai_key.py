"""
Свой ключ ИИ пользователя (BYOK): DeepSeek или любой API, совместимый с OpenAI.

* Ключ хранится в user_settings.ai_key_enc зашифрованным (Fernet; ключ шифрования — AI_KEY_SECRET, пусто — из TELEGRAM_BOT_TOKEN):
  утёкшая копия базы (ежедневные бэкапы уходят во внешнюю папку) ключей не раскрывает.
* Наружу ключ отдаётся только замаскированным («sk-…f9k2»), в журнал и в ошибки не пишется (routing.redact).
* При сохранении ключ проверяется пробным вызовом в несколько токенов (probe_provider — тесты её подменяют).
* Адрес поставщика — только https и только публичный адрес: сервер не должен ходить по просьбе пользователя во внутреннюю сеть.
  Локальная модель (Ollama на своём компьютере) серверу недоступна; её подключает владелец (AI_PROVIDER=openai_compatible).
"""
from __future__ import annotations

import asyncio
import base64
import hashlib
import ipaddress
import socket
from urllib.parse import urlparse

import httpx
from sqlalchemy import select

from app.core.config import settings
from app.database.models import UserSetting
from app.services.ai_gateway.routing import DEEPSEEK_HOST, Provider, mask_key, provider_kind_for

DEFAULT_BASE_URL = "https://api.deepseek.com"
DEFAULT_MODEL = "deepseek-flash"
PROBE_TIMEOUT_S = 20.0
_PREFIX = "f1:"


class UserKeyError(ValueError):
    """Понятная пользователю причина, почему ключ не принят (текст по-русски, без ключа)."""


# --- шифрование -------------------------------------------------------------------------------------------------------------

def _fernet():
    try:
        from cryptography.fernet import Fernet
    except ImportError as e:                       # pragma: no cover — пакет в requirements.txt
        raise UserKeyError("На сервере нет шифрования (пакет cryptography): свой ключ сохранить нельзя.") from e
    secret = settings.AI_KEY_SECRET or settings.TELEGRAM_BOT_TOKEN or ""
    if not secret or secret == "placeholder_bot_token":
        raise UserKeyError("На сервере не задан секрет для шифрования ключей (AI_KEY_SECRET).")
    digest = hashlib.sha256(("data-grinder/byok/" + secret).encode("utf-8")).digest()
    return Fernet(base64.urlsafe_b64encode(digest))


def encrypt_key(plain: str) -> str:
    return _PREFIX + _fernet().encrypt(plain.encode("utf-8")).decode("ascii")


def decrypt_key(stored: str | None) -> str | None:
    """None — ключа нет или его не расшифровать (сменили секрет): пользователь вводит ключ заново."""
    if not stored or not stored.startswith(_PREFIX):
        return None
    try:
        return _fernet().decrypt(stored[len(_PREFIX):].encode("ascii")).decode("utf-8")
    except Exception:  # noqa: BLE001 — InvalidToken или нет секрета: ключ считается отсутствующим
        return None


# --- адрес поставщика --------------------------------------------------------------------------------------------------------

def _is_public_host(host: str) -> bool:
    try:
        infos = socket.getaddrinfo(host, 443, proto=socket.IPPROTO_TCP)
    except OSError:
        return False
    for info in infos:
        ip = ipaddress.ip_address(info[4][0])
        if not ip.is_global:
            return False
    return bool(infos)


def normalize_base_url(raw: str | None) -> str:
    """Пусто — DeepSeek. Иначе https://хост[/путь] без хвостового «/» и «/chat/completions»."""
    url = (raw or "").strip().rstrip("/")
    if not url:
        return DEFAULT_BASE_URL
    if url.endswith("/chat/completions"):
        url = url[: -len("/chat/completions")]
    parsed = urlparse(url)
    if parsed.scheme != "https" or not parsed.hostname or parsed.username or parsed.password:
        raise UserKeyError("Адрес API должен начинаться с https:// (например, https://api.deepseek.com).")
    if parsed.hostname.lower() != DEEPSEEK_HOST and not _is_public_host(parsed.hostname):
        raise UserKeyError("Адрес API недоступен с сервера: нужен публичный адрес в интернете.")
    return url


def build_provider(api_key: str, base_url: str | None = None, model: str | None = None) -> Provider:
    url = normalize_base_url(base_url)
    kind = provider_kind_for(url)
    model = (model or "").strip()
    if not model:
        if kind != "deepseek":
            raise UserKeyError("Укажите модель: у этого поставщика нет модели по умолчанию.")
        model = DEFAULT_MODEL
    return Provider(kind, url, model[:64], api_key.strip(), byok=True)


# --- пробный вызов ------------------------------------------------------------------------------------------------------------

async def probe_provider(provider: Provider) -> None:
    """Самый дешёвый настоящий вызов: несколько токенов в ответе. Ошибка — UserKeyError с причиной (без текста ответа поставщика)."""
    payload = {
        "model": provider.model,
        "messages": [{"role": "system", "content": "Reply with a JSON object."},
                     {"role": "user", "content": 'Return {"ok": true} as json.'}],
        "max_tokens": 8,
        "temperature": 0,
    }
    if provider.json_mode:
        payload["response_format"] = {"type": "json_object"}
    if provider.is_deepseek:
        payload["thinking"] = {"type": "disabled"}
    try:
        async with httpx.AsyncClient(timeout=PROBE_TIMEOUT_S, follow_redirects=False) as client:
            res = await asyncio.wait_for(client.post(
                f"{provider.base_url}/chat/completions",
                headers={"Authorization": f"Bearer {provider.api_key}", "Content-Type": "application/json"}, json=payload),
                PROBE_TIMEOUT_S)
    except (httpx.HTTPError, asyncio.TimeoutError, OSError) as e:
        raise UserKeyError(f"Не удалось связаться с {provider.host}: {type(e).__name__}.") from None
    if res.status_code == 200:
        return
    if res.status_code in (401, 403):
        raise UserKeyError("Ключ не подошёл: поставщик ответил «нет доступа».")
    if res.status_code == 402:
        raise UserKeyError("На счёте у поставщика нет денег: пополните баланс и сохраните ключ снова.")
    if res.status_code in (400, 404, 422):
        raise UserKeyError(f"Поставщик не принял запрос: проверьте название модели «{provider.model}» и адрес API.")
    raise UserKeyError(f"Поставщик ответил ошибкой {res.status_code}. Попробуйте позже.")


# --- хранение ---------------------------------------------------------------------------------------------------------------

async def _row(db, user_id: str) -> UserSetting | None:
    return (await db.execute(select(UserSetting).where(UserSetting.user_id == user_id))).scalar_one_or_none()


def _provider_from_row(row: UserSetting | None) -> Provider | None:
    if not row or not row.ai_key_enc:
        return None
    plain = decrypt_key(row.ai_key_enc)
    if not plain:
        return None
    url = row.ai_base_url or DEFAULT_BASE_URL
    return Provider(provider_kind_for(url), url, row.ai_model or DEFAULT_MODEL, plain, byok=True)


async def get_user_provider(db, user_id: str) -> Provider | None:
    """Поставщик на ключе пользователя или None (ключа нет, BYOK выключен, ключ не расшифровать)."""
    if not settings.BYOK_ENABLED or not user_id:
        return None
    return _provider_from_row(await _row(db, user_id))


async def user_key_state(db, user_id: str) -> tuple[Provider | None, bool]:
    """(поставщик на ключе пользователя или None, сохранён ли ключ, который больше не расшифровать)."""
    if not settings.BYOK_ENABLED or not user_id:
        return None, False
    row = await _row(db, user_id)
    prov = _provider_from_row(row)
    return prov, bool(row and row.ai_key_enc and not prov)


async def has_user_key(db, user_id: str) -> bool:
    return (await get_user_provider(db, user_id)) is not None


async def key_status(db, user_id: str) -> dict:
    """Для настроек: только маска, адрес и модель. Сам ключ наружу не отдаётся никогда."""
    row = await _row(db, user_id)
    prov = _provider_from_row(row)
    stored_but_broken = bool(row and row.ai_key_enc and not prov)
    return {
        "enabled": settings.BYOK_ENABLED,
        "has_key": prov is not None,
        "masked": mask_key(prov.api_key) if prov else "",
        "base_url": (row.ai_base_url if row and row.ai_base_url else ""),
        "model": (row.ai_model if row and row.ai_model else ""),
        "needs_reentry": stored_but_broken,
    }


async def save_user_key(db, user_id: str, api_key: str, base_url: str | None = None, model: str | None = None) -> dict:
    if not settings.BYOK_ENABLED:
        raise UserKeyError("Свой ключ ИИ сейчас отключён на сервере.")
    api_key = (api_key or "").strip().strip('"\'')
    if len(api_key) < 8 or any(ch.isspace() for ch in api_key):
        raise UserKeyError("Это не похоже на ключ API: вставьте его целиком, без пробелов.")
    provider = build_provider(api_key, base_url, model)
    await probe_provider(provider)
    enc = encrypt_key(api_key)
    row = await _row(db, user_id)
    if not row:
        row = UserSetting(user_id=user_id, daily_limit=10, subject_limits={"all": 10})
        db.add(row)
    row.ai_key_enc = enc
    row.ai_base_url = None if provider.base_url == DEFAULT_BASE_URL else provider.base_url
    row.ai_model = None if provider.model == DEFAULT_MODEL else provider.model
    await db.commit()
    return await key_status(db, user_id)


async def delete_user_key(db, user_id: str) -> dict:
    row = await _row(db, user_id)
    if row:
        row.ai_key_enc = None
        row.ai_base_url = None
        row.ai_model = None
        await db.commit()
    return await key_status(db, user_id)
