# app/services/generation_worker.py
import re
import time
import html
import asyncio
from datetime import datetime, timezone
from sqlalchemy import select, update, text
from app.database.session import AsyncSessionLocal
from app.database.models import GenerationJob, UserSetting, utc_now
from app.services.ai_gateway.client import is_deepseek_offpeak_now, record_ai_telemetry
from app.services.ai_gateway.path_builder import build_learning_path
from app.services.ai_gateway import path_cache
from app.services.ai_gateway.routing import stage_of, use_provider
from app.services.knowledge_path import save_learning_path, normalize_subject, build_course_context, text_fingerprint
from app.services.user_ai_key import user_key_state
from app.core.config import settings
from aiogram import Bot
from aiogram.types import InlineKeyboardMarkup, InlineKeyboardButton, WebAppInfo
from aiogram.client.session.aiohttp import AiohttpSession

def is_deepseek_offpeak() -> bool:
    """Активно ли окно скидки DeepSeek 50% (пик: пн–пт 01:00–04:00 и 06:00–10:00 UTC, остальное — скидка)."""
    now_utc = None
    # Поддержка мокирования datetime.utcnow в тестах
    if hasattr(datetime, "utcnow") and hasattr(datetime.utcnow, "return_value"):
        now_utc = datetime.utcnow().replace(tzinfo=timezone.utc)
    return is_deepseek_offpeak_now(now_utc)

async def send_worker_telegram_push(chat_id: int | str, text_msg: str, reply_markup=None, parse_mode: str = "HTML"):
    """Отправляет push-уведомление в Telegram пользователю."""
    token = settings.TELEGRAM_BOT_TOKEN
    if not token or token == "placeholder_bot_token":
        return
    session = None
    try:
        session = AiohttpSession(timeout=15)
        bot = Bot(token=token, session=session)
        await bot.send_message(
            chat_id=int(chat_id),
            text=text_msg,
            parse_mode=parse_mode,
            reply_markup=reply_markup
        )
    except Exception as e:
        print(f"[Worker Notifier] Не удалось доставить Telegram push ({chat_id}): {e}")
    finally:
        if session:
            await session.close()

def cost_breakdown(calls: list[dict]) -> str:
    """Расход по этапам для журнала: map, cards, audit, fill, lesson, links, intro (по началу названия вызова)."""
    agg: dict[str, float] = {}
    for c in calls:
        stage = re.split(r"[\[#]", c.get("label") or "?")[0].rstrip("*")
        agg[stage] = agg.get(stage, 0.0) + c.get("cost_usd", 0.0)
    return ", ".join(f"{k} ${v:.4f}" for k, v in agg.items())


async def _record_path_calls(job_id: int, user_id: str, calls: list[dict]) -> None:
    """Пишет каждый вызов LLM в ai_telemetry_logs со стоимостью (в т.ч. неудачные, но оплаченные), этапом и моделью:
    по ним владелец сравнивает модели этапов по цене (routing.py). Вызовы на ключе пользователя помечены paid_by="user"."""
    for c in calls:
        await record_ai_telemetry(
            job_id=str(job_id),
            user_id=user_id,
            model_requested=c.get("model_requested") or settings.DEEPSEEK_MODEL or "deepseek-flash",
            model_resolved=c.get("model") or "none",
            stage=c.get("stage") or stage_of(c.get("label")),
            paid_by=c.get("paid_by"),
            input_chars=0,
            prompt_tokens=c.get("prompt_tokens", 0),
            completion_tokens=c.get("completion_tokens", 0),
            cache_hit=c.get("cache_hit_tokens", 0) > 0,
            cache_hit_tokens=c.get("cache_hit_tokens", 0),
            cost_usd=c.get("cost_usd", 0.0),
            is_truncated=c.get("finish_reason") == "length",
            duration_ms=c.get("duration_ms", 0),
            status="failed" if c.get("error") else "success",
            error_message=c.get("error"),
        )


async def process_generation_job(job_id: int, is_offpeak: bool):
    """Строит «Путь знаний» по материалу задачи: карта → уроки и карточки → сохранение в БД."""
    job_start_time = time.time()

    async with AsyncSessionLocal() as db:
        job = (await db.execute(select(GenerationJob).filter(GenerationJob.id == job_id))).scalar_one_or_none()
        if not job:
            return
        effective_assoc = await effective_assoc_preference(db, job.user_id, job.assoc_preference)
        user_provider, key_broken = await user_key_state(db, job.user_id)
        # Зачем человек учит предмет и что уже знает (анкета в два поля): примеры уроков берутся из его мира
        from app.database.models import LearnerContext
        ctx = (await db.execute(select(LearnerContext).where(
            LearnerContext.user_id == job.user_id, LearnerContext.subject == normalize_subject(job.subject)))).scalar_one_or_none()
        learner = {"goal": ctx.goal, "known": ctx.known} if ctx and not ctx.skipped and (ctx.goal or ctx.known) else None
        job_data = {
            "learner": learner,
            "id": job.id,
            "user_id": job.user_id,
            "telegram_id": job.telegram_id,
            "subject": normalize_subject(job.subject),
            "theme": job.theme,
            "raw_text": job.raw_text,
            "source_name": job.source_name or job.theme,
            "text_hash": job.text_hash,
            "replace_source_id": job.replace_source_id,
            "depth": job.depth,
            "source_kind": job.source_kind,
            "assoc_preference": effective_assoc,
        }

    char_count = len(job_data["raw_text"] or "")
    tariff_label = "со скидкой 50%" if is_offpeak else "по пиковому тарифу"
    print(f"[Generation Worker] Задача #{job_id} («{job_data['theme']}», {char_count} зн.) {tariff_label}...", flush=True)

    calls: list[dict] = []
    try:
        clean_text = re.sub(r'=== [^=]+ ===', '', job_data["raw_text"] or "")
        clean_text = re.sub(r'--- [^\n]+ ---', '', clean_text).strip()
        if len(clean_text) < 15:
            raise ValueError("Распознанный текст слишком короткий или пуст (менее 15 знаков). Похоже, в документе нет текста.")

        if job_data.get("telegram_id"):
            await send_worker_telegram_push(
                job_data["telegram_id"],
                f"Материал «<b>{html.escape(str(job_data['theme']))}</b>» взят в обработку.\n"
                "ИИ строит карту предмета, уроки и карточки. Это займёт несколько минут.",
            )

        if key_broken:
            # Задачу приняли как идущую на ключе пользователя (без квот и ожидания скидки): тратить ключ владельца нельзя
            raise ValueError("Ваш ключ ИИ больше не читается на сервере. Введите его заново в настройках («Свой ключ ИИ»).")

        async with AsyncSessionLocal() as db:
            course = await build_course_context(db, job_data["user_id"], job_data["subject"], exclude_source_id=job_data["replace_source_id"])
        # Уроки с анкетой ученика личные: такую нарезку не берём из общего кэша и не кладём в него
        personal = bool(job_data.get("learner"))
        key = job_cache_key(job_data, course, user_provider)
        result = None
        if not personal:
            async with AsyncSessionLocal() as db:
                result = await path_cache.load(db, key, job_data["user_id"])
        if result is not None:
            print(f"[Generation Worker] Задача #{job_id}: готовая нарезка из кэша, ИИ не вызывается "
                  f"(сэкономлено ${result['from_cache']['saved_usd']:.4f}).", flush=True)
            await record_ai_telemetry(job_id=str(job_id), user_id=job_data["user_id"], model_requested="cache", model_resolved="cache",
                                      input_chars=char_count, stage="cache", status="cache_hit", cost_usd=0.0)
        else:
            try:
                build_kwargs = {"calls": calls, "course": course, "depth": job_data["depth"], "source_kind": job_data["source_kind"]}
                if job_data.get("assoc_preference"):
                    build_kwargs["assoc_preference"] = job_data["assoc_preference"]
                if job_data.get("learner"):
                    build_kwargs["learner"] = job_data["learner"]
                with use_provider(user_provider):
                    result = await build_learning_path(job_data["raw_text"], job_data["subject"], **build_kwargs)
            finally:
                await _record_path_calls(job_id, job_data["user_id"], calls)
            if not personal:
                async with AsyncSessionLocal() as db:
                    await path_cache.store(db, key, job_data["text_hash"] or text_fingerprint(job_data["raw_text"]), job_data["user_id"], result)

        async with AsyncSessionLocal() as db:
            j = (await db.execute(select(GenerationJob).filter(GenerationJob.id == job_id))).scalar_one_or_none()
            if not j or j.status == "cancelled":
                print(f"[Generation Worker] Задача #{job_id} отменена пользователем. Результат не сохраняется.", flush=True)
                return
            stats = await save_learning_path(
                db, job_data["user_id"], job_data["subject"], result,
                source_name=job_data["source_name"], text_hash=job_data["text_hash"], chars=char_count,
                cost_usd=sum(c.get("cost_usd", 0.0) for c in calls), replace_source_id=job_data["replace_source_id"],
            )
            j.theme = stats["title"]
            j.cards_count = stats["cards"]
            j.status = "completed"
            j.processed_at = utc_now()
            j.char_count = char_count
            j.execution_time_ms = int((time.time() - job_start_time) * 1000)
            j.error_message = None
            j.error_trace = None
            await db.commit()

        cost = sum(c.get("cost_usd", 0.0) for c in calls)
        print(
            f"[Generation Worker] Задача #{job_id} готова за {(time.time() - job_start_time):.0f} с: "
            f"{stats['nodes']} узлов, {stats['cards']} карточек, ${cost:.4f}.", flush=True
        )
        # Качество колоды в журнале: охват по оглавлению и однотипность вопросов (полный отчёт: scripts/coverage_report.py)
        print(f"[Generation Worker] Охват: {result.get('gap_report')}; вопросы: {result.get('stats')}", flush=True)
        print(f"[Generation Worker] Расход по этапам: {cost_breakdown(calls)}", flush=True)
        # Что ученик получил не полностью: темы без карточек и без урока, потолок карточек предмета (иначе «готово» скрывает потери)
        holes = len(result.get("missing_nodes") or [])
        capped = ((result.get("stats") or {}).get("deck_policy") or {}).get("limited_by") == "course"
        notes = ([f"{holes} тем остались без карточек (сбой ИИ), загрузите материал ещё раз"] if holes else []) + \
                (["достигнут потолок карточек предмета: часть материала в колоду не вошла"] if capped else [])
        if notes:
            print(f"[Generation Worker WARN] Задача #{job_id}: " + "; ".join(notes), flush=True)

        if job_data.get("telegram_id"):
            webapp_url = getattr(settings, "WEBAPP_URL", "https://datagrinder.site")
            markup = InlineKeyboardMarkup(inline_keyboard=[[InlineKeyboardButton(
                text="[ОТКРЫТЬ ПУТЬ ЗНАНИЙ]",
                web_app=WebAppInfo(url=f"{webapp_url}#path_{job_data['subject']}"),
            )]])
            await send_worker_telegram_push(
                job_data["telegram_id"],
                f"Путь знаний «<b>{html.escape(stats['title'])}</b>» готов: "
                f"{stats['nodes']} тем, {stats['cards']} карточек.\nНачните с основ."
                + "".join(f"\n⚠️ {html.escape(n)}." for n in notes),
                reply_markup=markup,
            )
        await _rematch_exam_after_source(job_data)

    except Exception as proc_err:
        import traceback
        trace_err = traceback.format_exc()
        execution_time_ms = int((time.time() - job_start_time) * 1000)
        print(f"[Generation Worker ERROR] Сбой задачи #{job_id} ({execution_time_ms} мс): {proc_err}\n{trace_err}", flush=True)
        async with AsyncSessionLocal() as db:
            j = (await db.execute(select(GenerationJob).filter(GenerationJob.id == job_id))).scalar_one_or_none()
            if j:
                j.status = "failed"
                j.error_message = str(proc_err)[:500]
                j.error_trace = trace_err
                j.char_count = char_count
                j.execution_time_ms = execution_time_ms
                j.processed_at = utc_now()
                await db.commit()
        if job_data.get("telegram_id"):
            await send_worker_telegram_push(
                job_data["telegram_id"],
                f"Не удалось обработать «{html.escape(str(job_data['theme']))}»: {html.escape(str(proc_err)[:200])}",
            )

async def effective_assoc_preference(db, user_id: str, job_pref: str | None) -> str | None:
    """Вид подсказок-ассоциаций задачи: выбранный при загрузке, иначе из настроек пользователя."""
    if job_pref in ("visual", "acoustic"):
        return job_pref
    user_setting = (await db.execute(select(UserSetting).filter(UserSetting.user_id == user_id))).scalar_one_or_none()
    if user_setting and user_setting.assoc_preference in ("visual", "acoustic"):
        return user_setting.assoc_preference
    return None


def job_cache_key(job_data: dict, course: dict | None, user_provider=None) -> str:
    """Ключ кэша нарезки задачи (path_cache.cache_key): тот же текст, настройки, курс и модели — та же нарезка."""
    return path_cache.cache_key(
        job_data.get("text_hash") or text_fingerprint(job_data.get("raw_text") or ""),
        depth=job_data.get("depth"), source_kind=job_data.get("source_kind"), assoc=job_data.get("assoc_preference"),
        course=course, provider_signature=user_provider.signature() if user_provider else None)


async def _rematch_exam_after_source(job_data: dict) -> None:
    """Новый материал мог закрыть билеты «нет в книге»: ищем заново только их (один дешёвый разбор) и сообщаем, сколько нашлось."""
    if settings.TESTING:
        return
    try:
        from app.services.exam_prep import rematch_after_new_source
        from app.services.quota import allows_rematch
        async with AsyncSessionLocal() as db:
            if not await allows_rematch(db, job_data["user_id"]):
                return
        res = await rematch_after_new_source(job_data["user_id"], job_data["subject"])
        if res and job_data.get("telegram_id"):
            await send_worker_telegram_push(
                job_data["telegram_id"],
                f"Новый материал помог с билетами: найдено {res['closed']} из {res['missing']}, которых раньше не было в книге.",
            )
        if res:
            print(f"[Generation Worker] Билеты после нового материала: найдено {res['closed']} из {res['missing']}", flush=True)
    except Exception as e:  # noqa: BLE001 — на результат загрузки не влияет
        print(f"[Generation Worker WARN] повторный разбор билетов: {e}", flush=True)


async def reset_stalled_jobs():
    """Сбрасывает зависшие задачи 'processing' обратно в 'pending' при старте сервера."""
    try:
        async with AsyncSessionLocal() as db:
            await db.execute(
                update(GenerationJob)
                .filter(GenerationJob.status == "processing")
                .values(status="pending")
            )
            await db.commit()
    except Exception as e:
        print(f"[Generation Worker] Замечание при сбросе очереди: {e}")

async def claim_next_pending_job(is_offpeak: bool) -> int | None:
    """Атомарно захватывает следующую подходящую задачу из БД в статус 'processing'."""
    try:
        async with AsyncSessionLocal() as db:
            # Атомарный UPDATE ... RETURNING id исключает гонки нескольких воркеров
            # В непиковое время (скидка 50%) берем любую задачу, в дневное — только is_deferred == False
            if is_offpeak:
                sub_condition = "status = 'pending'"
            else:
                sub_condition = "status = 'pending' AND (is_deferred = 0 OR is_deferred IS NULL)"

            claim_query = text(f"""
                UPDATE generation_jobs
                SET status = 'processing'
                WHERE id = (
                    SELECT id FROM generation_jobs
                    WHERE {sub_condition}
                    ORDER BY id ASC
                    LIMIT 1
                )
                RETURNING id
            """)
            res = await db.execute(claim_query)
            row = res.fetchone()
            await db.commit()
            if row:
                return row[0]
            return None
    except Exception as e:
        # Фолбэк для СУБД без поддержки RETURNING
        try:
            async with AsyncSessionLocal() as db:
                stmt = select(GenerationJob).filter(GenerationJob.status == "pending")
                if not is_offpeak:
                    stmt = stmt.filter(GenerationJob.is_deferred == False)
                stmt = stmt.order_by(GenerationJob.id.asc()).limit(1)
                job = (await db.execute(stmt)).scalar_one_or_none()
                if job:
                    job.status = "processing"
                    await db.commit()
                    return job.id
                return None
        except Exception as fallback_err:
            print(f"[Generation Worker] Ошибка захвата задачи: {fallback_err}")
            return None

async def generation_worker_loop():
    """Главный фоновый цикл обработки задач очереди ночного и фонового грайнда."""
    print("[Generation Worker] Фоновый воркер генерации запущен (скидка DeepSeek: всё время, кроме пн–пт 04:00–07:00 и 09:00–13:00 МСК).")
    await reset_stalled_jobs()

    while True:
        try:
            is_offpeak = is_deepseek_offpeak()
            claimed_job_id = await claim_next_pending_job(is_offpeak)
            if claimed_job_id is not None:
                await process_generation_job(claimed_job_id, is_offpeak)
                continue
        except Exception as loop_err:
            print(f"[Generation Worker] Ошибка в рабочем цикле: {loop_err}")

        await asyncio.sleep(3)  # Быстрая проверка каждые 3 секунды для мгновенной реакции
