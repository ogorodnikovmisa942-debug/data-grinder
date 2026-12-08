"""
Кто и какой моделью выполняет вызов ИИ: поставщик (DeepSeek или любой совместимый с OpenAI — Ollama, LM Studio, vLLM),
модель по этапу нарезки и свой ключ пользователя (BYOK).

Этапы (по началу метки вызова в path_builder: «map#1», «cards[a,b]#1», «facts[...]», «audit#2» …) делятся на ярусы:
  * main  — основная модель (DEEPSEEK_MODEL / AI_MODEL): карта, карточки, уроки, связи, вводный урок, добор;
  * cheap — механические этапы: факты конспекта, проверка карточек по книге, проверка охвата и сопоставление тем;
            модель AI_MODEL_CHEAP; пока она не задана, они идут основной моделью (поведение не меняется);
  * pro   — страховочная deepseek-v4-pro;
  * любое другое значение в AI_STAGE_TIERS — имя модели у основного поставщика.

Кэш DeepSeek: запросы MAP, GAPS, CARDS, FACTS, LINKS начинаются с книги и читают её из кэша. Кэш у каждой модели свой, поэтому этап
с книгой на другой модели один раз платит за книгу полностью (≈ 5¢ за 450 страниц вне пика). Если дешёвая модель не намного дешевле,
верните факты на основную: AI_STAGE_TIERS="facts=main". Сравнить можно в телеметрии (stage, model_resolved, cost_usd).

Свой ключ пользователя кладётся в contextvar на время его задачи (use_provider): все вызовы конвейера идут на него, ярусы не
применяются (у пользователя одна модель), второй поставщик владельца не подключается.
"""
from __future__ import annotations

import contextvars
import re
from contextlib import contextmanager
from dataclasses import dataclass, field
from urllib.parse import urlparse

from app.core.config import settings

DEEPSEEK_HOST = "api.deepseek.com"


@dataclass(frozen=True)
class Provider:
    """Куда слать запрос. Ключ не попадает в repr: объект можно печатать в журнал."""
    kind: str                                   # "deepseek" | "openai_compatible"
    base_url: str
    model: str
    api_key: str = field(default="", repr=False)
    byok: bool = False                          # ключ пользователя: платит он, квоты владельца не трогаем
    json_mode: bool = True

    @property
    def is_deepseek(self) -> bool:
        return self.kind == "deepseek"

    @property
    def host(self) -> str:
        return (urlparse(self.base_url).hostname or "").lower()

    def signature(self) -> str:
        """Чем режется материал — для ключа кэша (без ключа доступа)."""
        return f"{self.kind}@{self.host}/{self.model}"


def provider_kind_for(base_url: str) -> str:
    host = (urlparse(base_url or "").hostname or DEEPSEEK_HOST).lower()
    return "deepseek" if host == DEEPSEEK_HOST else "openai_compatible"


def default_provider() -> Provider:
    """Поставщик владельца из настроек (читаются в момент вызова: тесты и админка меняют settings на ходу)."""
    if settings.AI_PROVIDER == "openai_compatible" and settings.AI_BASE_URL:
        return Provider("openai_compatible", settings.AI_BASE_URL, settings.AI_MODEL or settings.DEEPSEEK_MODEL,
                        settings.AI_API_KEY, json_mode=settings.AI_JSON_MODE)
    return Provider("deepseek", settings.DEEPSEEK_BASE_URL, settings.DEEPSEEK_MODEL or "deepseek-flash", settings.DEEPSEEK_API_KEY)


def cheap_provider() -> Provider | None:
    """Дешёвая модель у другого поставщика (AI_CHEAP_BASE_URL). None — у основного или не задана."""
    if not (settings.AI_MODEL_CHEAP and settings.AI_CHEAP_BASE_URL):
        return None
    return Provider(provider_kind_for(settings.AI_CHEAP_BASE_URL), settings.AI_CHEAP_BASE_URL, settings.AI_MODEL_CHEAP,
                    settings.AI_CHEAP_API_KEY, json_mode=settings.AI_JSON_MODE)


# --- свой ключ пользователя на время задачи ------------------------------------------------------------------------------

_user_provider: contextvars.ContextVar[Provider | None] = contextvars.ContextVar("user_ai_provider", default=None)


def user_provider() -> Provider | None:
    return _user_provider.get()


@contextmanager
def use_provider(provider: Provider | None):
    """Все вызовы ИИ внутри блока (и в задачах, созданных внутри) идут к этому поставщику. None — ничего не меняет."""
    token = _user_provider.set(provider) if provider else None
    try:
        yield
    finally:
        if token is not None:
            _user_provider.reset(token)


def current_provider() -> Provider:
    return user_provider() or default_provider()


# --- ярусы этапов ---------------------------------------------------------------------------------------------------------

DEFAULT_STAGE_TIERS = {
    "map": "main", "gaps": "main", "cards": "main", "links": "main", "intro": "main", "fill": "main", "lesson": "main",
    "facts": "cheap",       # список фактов по блокам книги: выписка, а не формулировка вопросов
    "audit": "cheap",       # проверка: подтверждает ли кусок книги ответ карточки
    "align": "cheap",       # какие темы нового материала совпадают с темами курса
}
_STAGE_RE = re.compile(r"[\[#]")


def stage_of(label: str | None) -> str:
    """«cards*[a,b]#2» → «cards»: этап по метке вызова (как в журнале расходов generation_worker.cost_breakdown)."""
    return _STAGE_RE.split(label or "?")[0].rstrip("*") or "?"


def stage_tiers() -> dict[str, str]:
    tiers = dict(DEFAULT_STAGE_TIERS)
    for part in (settings.AI_STAGE_TIERS or "").split(","):
        stage, _, tier = part.partition("=")
        if stage.strip() and tier.strip():
            tiers[stage.strip()] = tier.strip()
    return tiers


def route(label: str | None) -> tuple[Provider | None, str | None]:
    """(поставщик, модель) для вызова этапа. (None, None) — по умолчанию: основной поставщик и модель, как раньше.
    Со своим ключом пользователя — всегда его поставщик и его модель."""
    user = user_provider()
    if user:
        return user, None
    tier = stage_tiers().get(stage_of(label), "main")
    if tier == "main":
        return None, None
    if tier == "cheap":
        if not settings.AI_MODEL_CHEAP:
            return None, None
        other = cheap_provider()
        return (other, None) if other else (None, settings.AI_MODEL_CHEAP)
    if tier == "pro":
        from .client import MODEL_FALLBACK
        return None, MODEL_FALLBACK
    return None, tier                     # имя модели у основного поставщика


def routing_table() -> dict[str, str]:
    """Для админки и ключа кэша: этап → поставщик/модель."""
    out = {}
    for stage in sorted(stage_tiers()):
        prov, model = route(stage)
        base = prov or current_provider()
        out[stage] = f"{base.kind}@{base.host}/{model or base.model}"
    return out


def routing_signature() -> str:
    return ";".join(f"{k}={v}" for k, v in routing_table().items())


# --- цены моделей ---------------------------------------------------------------------------------------------------------

# Множители deepseek-v4-pro к ценам flash: вход 4.4×, хит кэша 7.33×, выход 3.3× (тарифы DeepSeek, пиковые: 1.32 / 0.044 / 3.96 $ за 1 млн)
PRO_MULT = {"hit": 7.33, "miss": 4.4, "out": 3.3}


def model_prices(model: str | None) -> tuple[float, float, float, bool]:
    """$ за 1 млн токенов в пиковые часы: (хит кэша, мисс, вывод, есть ли скидка 50% вне пика).
    AI_MODEL_PRICES задаёт цены других моделей (локальная — 0/0/0). Неизвестная модель считается по ценам deepseek-flash,
    как и раньше: прогноз расхода лучше завысить, чем потерять."""
    base = (settings.DEEPSEEK_PRICE_CACHE_HIT, settings.DEEPSEEK_PRICE_CACHE_MISS, settings.DEEPSEEK_PRICE_OUTPUT)
    for part in (settings.AI_MODEL_PRICES or "").split(";"):
        name, _, prices = part.partition("=")
        if model and name.strip() == model:
            try:
                hit, miss, out = (float(x) for x in prices.split("/"))
                return hit, miss, out, False
            except ValueError:
                break
    from .client import MODEL_FALLBACK
    if model == MODEL_FALLBACK:
        return base[0] * PRO_MULT["hit"], base[1] * PRO_MULT["miss"], base[2] * PRO_MULT["out"], True
    return base[0], base[1], base[2], True


def price_table() -> dict[str, dict]:
    """Цены известных моделей для админки: сравнить расход этапов на разных моделях."""
    from .client import MODEL_FALLBACK, MODEL_MAIN
    names = {MODEL_MAIN, MODEL_FALLBACK, settings.DEEPSEEK_MODEL}
    names |= {p.partition("=")[0].strip() for p in (settings.AI_MODEL_PRICES or "").split(";") if "=" in p}
    if settings.AI_MODEL_CHEAP:
        names.add(settings.AI_MODEL_CHEAP)
    table = {}
    for name in sorted(n for n in names if n):
        hit, miss, out, discount = model_prices(name)
        table[name] = {"cache_hit": hit, "cache_miss": miss, "output": out, "offpeak_discount": discount}
    return table


def mask_key(key: str | None) -> str:
    """«sk-a…f9k2»: показать, что ключ есть, не раскрывая его."""
    key = (key or "").strip()
    if not key:
        return ""
    if len(key) <= 10:
        return "•" * 4
    return f"{key[:3]}…{key[-4:]}"


def redact(text: str | None, *secrets: str | None) -> str:
    """Текст ошибки поставщика без ключей доступа (OpenAI-подобные API повторяют часть ключа в ответе 401)."""
    text = str(text or "")
    for s in secrets:
        s = (s or "").strip()
        if len(s) >= 6:
            text = text.replace(s, mask_key(s))
            if len(s) >= 16:
                text = text.replace(s[:-4], mask_key(s))    # ключ, повторённый без хвоста
    return text
