# app/api/endpoints/imports.py
import asyncio
import io
import csv
import re
import json
import os
from typing import Optional, List

from fastapi import APIRouter, Depends, Query, HTTPException, status, UploadFile, Request
from pydantic import BaseModel, model_validator
from sqlalchemy.ext.asyncio import AsyncSession
from datetime import timedelta
from sqlalchemy import select, func

from app.database.session import get_db
from app.database.models import GenerationJob, utc_now
from app.services.generation_worker import is_deepseek_offpeak
from app.services.ai_gateway.client import format_offpeak_start_msk
from app.services.graph_service import resolve_subject_alias
from app.services.card_db_sync import (
    check_experiment_lock, save_cards_to_database
)
from app.core.auth import get_current_user_id
from app.core.config import settings
from app.core.limiter import limiter
from app.services.text_extract import (BOOK_FORMATS, SCAN_PDF_MESSAGE, ExtractError, drop_build_slides, extract_book_format,
                                       pdf_pages_text, strip_page_furniture)

import logging
logger = logging.getLogger("grinder.imports")
router = APIRouter()


MAX_PDF_PAGES = 800     # больше — отказ с понятным сообщением: раньше хвост после 500-й страницы терялся молча


def _extract_pdf_text(contents: bytes, filename: str) -> tuple[str, int]:
    """Текст PDF по страницам. Синхронная и медленная (481 страница ≈ 6 с): вызывать через asyncio.to_thread."""
    import pypdf
    reader = pypdf.PdfReader(io.BytesIO(contents))
    total_pages = len(reader.pages)
    if total_pages > MAX_PDF_PAGES:
        raise HTTPException(status_code=413, detail=f"В файле «{filename}» {total_pages} страниц, максимум {MAX_PDF_PAGES}. Разбейте его на части.")
    pages = strip_page_furniture(drop_build_slides(pdf_pages_text(reader)))
    pages_text = [f"--- {filename}: Стр. {idx+1} ---\n{txt.strip()}" for idx, txt in enumerate(pages) if txt.strip()]
    # Скан без текстового слоя: раньше такой файл молча давал «не удалось извлечь текст»
    if total_pages and sum(len(t.strip()) for t in pages) < 5 * total_pages:
        raise HTTPException(status_code=400, detail=f"«{filename}»: {SCAN_PDF_MESSAGE}")
    return "\n\n".join(pages_text), total_pages


def get_is_offpeak() -> bool:
    try:
        import app.api.endpoints.management as mgmt
        return getattr(mgmt, "is_deepseek_offpeak", is_deepseek_offpeak)()
    except Exception:
        return is_deepseek_offpeak()


def plan_queue(is_deferred_requested: bool, char_count: int, payer: str = "owner") -> tuple[bool, bool, bool, str]:
    """«Путь знаний» строит только фоновый воркер по всему материалу.
    payer — кто платит за нарезку (ai_payer): «cache» — готовая нарезка, ИИ не нужен; «user» — свой ключ пользователя.
    Возвращает (отложить до скидки, берём сразу, скидка сейчас, сообщение пользователю)."""
    is_offpeak = get_is_offpeak()
    if payer == "cache":
        return False, True, is_offpeak, "Этот материал уже нарезан: карточки будут готовы через несколько секунд, ИИ не понадобится."
    if payer == "user" and not is_deferred_requested:
        return False, True, is_offpeak, f"Материал ({char_count} знаков) взят в работу на вашем ключе ИИ: строю путь знаний."
    if is_offpeak:
        return False, True, True, f"🔥 Скидка 50% активна! Материал ({char_count} знаков) взят в работу: ИИ строит путь знаний."
    if is_deferred_requested:
        return True, False, False, (f"Материал принят. Сейчас у ИИ дорогие часы, поэтому обработка начнётся "
                                    f"в {format_offpeak_start_msk()}. Пришлю уведомление, когда карточки будут готовы.")
    return False, True, False, f"Материал ({char_count} знаков) взят в работу по пиковому тарифу: ИИ строит путь знаний."


async def ai_payer(db: AsyncSession, user_id: str, subject: str, text_hash: str, replace_source_id: int | None,
                   depth: str | None, source_kind: str | None, assoc: str | None) -> str:
    """Кто заплатит за нарезку: «cache» — такая нарезка уже есть (тот же текст, настройки, курс и модели), расход 0;
    «user» — у пользователя свой ключ ИИ; «owner» — ключ владельца (квоты и часы скидки)."""
    from app.services.ai_gateway import path_cache
    from app.services.generation_worker import effective_assoc_preference, job_cache_key
    from app.services.knowledge_path import build_course_context
    from app.services.user_ai_key import get_user_provider
    provider = await get_user_provider(db, user_id)
    if settings.PATH_CACHE:
        course = await build_course_context(db, user_id, subject, exclude_source_id=replace_source_id)
        job = {"text_hash": text_hash, "depth": depth, "source_kind": source_kind,
               "assoc_preference": await effective_assoc_preference(db, user_id, assoc)}
        if await path_cache.has(db, job_cache_key(job, course, provider), user_id):
            return "cache"
    return "user" if provider else "owner"


async def guard_new_job(db: AsyncSession, user_id: str, char_count: int, is_deferred: bool = False, payer: str = "owner") -> bool:
    """Не даёт одному пользователю сжечь бюджет ИИ: лимит размера, активных задач и задач в час, тариф и месячная квота.
    Возвращает, можно ли обработать материал сразу (иначе — только в ночной очереди со скидкой).
    Нарезка не за счёт владельца (payer «user» — свой ключ, «cache» — готовая) не тратит квоту и не ждёт часов скидки;
    лимиты размера, активных задач и задач в час остаются: воркер один на всех."""
    from app.services.card_db_sync import is_admin_or_dev
    from app.services.quota import enforce_new_job
    if char_count > settings.MAX_IMPORT_CHARS:
        raise HTTPException(
            status_code=status.HTTP_413_REQUEST_ENTITY_TOO_LARGE,
            detail=f"Материал слишком большой ({char_count:,} знаков, максимум {settings.MAX_IMPORT_CHARS:,}). Разбейте его на части.".replace(",", " "),
        )
    if is_admin_or_dev(user_id):
        return True
    owner_pays = payer == "owner"
    instant_allowed = await enforce_new_job(db, user_id, char_count, is_deferred) if owner_pays else True
    active = (await db.execute(
        select(func.count(GenerationJob.id)).where(
            GenerationJob.user_id == user_id, GenerationJob.status.in_(("pending", "processing"))
        )
    )).scalar() or 0
    if active >= settings.MAX_ACTIVE_JOBS_PER_USER:
        raise HTTPException(status_code=429, detail="У вас уже есть задачи в обработке. Дождитесь их завершения или отмените лишние.")
    recent = (await db.execute(
        select(func.count(GenerationJob.id)).where(
            GenerationJob.user_id == user_id, GenerationJob.created_at >= utc_now() - timedelta(hours=1)
        )
    )).scalar() or 0
    if recent >= settings.MAX_JOBS_PER_HOUR:
        raise HTTPException(status_code=429, detail="Слишком много загрузок за час. Попробуйте позже.")
    if not owner_pays:
        return True
    if settings.OFFPEAK_ONLY:
        # Пока нет оплаты — только в часы скидки: в пик задача ждёт в очереди, вне пика plan_queue берёт её сразу
        return False
    return instant_allowed


async def resolve_import_target(db: AsyncSession, user_id: str, subject: str, text: str, confirmed: bool) -> dict:
    """Новый материал ДОБАВЛЯЕТСЯ к курсу предмета и ничего не стирает. Исключение — тот же самый материал, загруженный ещё раз:
    его прежняя нарезка заменяется новой (остальные материалы не затрагиваются); если по ней уже есть повторения — только
    с явным согласием. Возвращает отпечаток текста и id заменяемого материала (или None)."""
    from app.services.knowledge_path import text_fingerprint, find_duplicate_source, source_reviews
    text_hash = text_fingerprint(text)
    dup = await find_duplicate_source(db, user_id, subject, text_hash)
    if not dup:
        return {"text_hash": text_hash, "replace_source_id": None}
    reviews = await source_reviews(db, dup.id)
    if reviews > 0 and not confirmed:
        raise HTTPException(status_code=409, detail={
            "code": "duplicate_source",
            "source": dup.name,
            "cards": dup.cards_count,
            "reviews": reviews,
            "message": (
                f"Этот материал уже загружен («{dup.name}»): {dup.cards_count} карточек и {reviews} ответов по ним. "
                "Новая нарезка заменит карточки и ответы именно этого материала, остальные материалы курса останутся. Заменить?"
            ),
        })
    return {"text_hash": text_hash, "replace_source_id": dup.id}


# Прежний «пресет декомпозиции» теперь задаёт глубину: High-Yield — стандарт, «Полный» — подробно, «Экспресс» — кратко
_DEPTH_BY_PRESET = {"atomic": "standard", "detailed": "detailed", "blitz": "compact", "cheatsheet": "compact", "single_deep": "standard"}


def job_options(depth: str | None, source_kind: str | None, granularity_mode: str | None = None) -> tuple[str, str | None]:
    """(глубина, тип материала) для задачи: явно названные значения главнее пресета; неизвестные — «стандарт» и «определить самому»."""
    from app.services.ai_gateway.source_profile import DEPTHS, KINDS
    d = (depth or "").strip().lower()
    if d not in DEPTHS:
        d = _DEPTH_BY_PRESET.get((granularity_mode or "").strip().lower(), "standard")
    k = (source_kind or "").strip().lower()
    return d, (k if k in KINDS else None)


SUBJECT_NAME_CHARS = 40


def default_subject(name: str) -> str:
    """Предмет не выбран — называем его по файлу или первой строке текста: на один ввод меньше до первой карточки."""
    base = re.sub(r"\.[A-Za-z0-9]{1,5}$", "", (name or "").strip())
    base = re.sub(r"[_\-.=]+", " ", base)
    base = re.sub(r"\s+", " ", base).strip()
    if len(base) > SUBJECT_NAME_CHARS:      # обрезаем по границе слова, а не посреди него
        head = base[:SUBJECT_NAME_CHARS + 1]
        base = head.rsplit(" ", 1)[0] if " " in head else base[:SUBJECT_NAME_CHARS]
    return base.strip().lower() or "новый предмет"


def unread_files_warnings(failed: list[str]) -> list[str]:
    """Предупреждение о файлах, которые не удалось прочитать: остальные при этом загружены."""
    if not failed:
        return []
    names = ", ".join(f"«{n}»" for n in dict.fromkeys(failed))
    return [f"Не удалось прочитать: {names}. Остальные файлы загружены."]


def _normalize_assoc_preference(value: str | None) -> str | None:
    v = (value or "").strip().lower()
    return v if v in ("visual", "acoustic") else None


class ImportIn(BaseModel):
    text: str
    subject: str = ""                    # Целевой предмет, выбранный человеком
    density: str = "medium"
    volume: str = "medium"
    priority: str = "balanced"
    assoc_preference: Optional[str] = None
    granularity_mode: str = "atomic"     # "atomic" | "single_deep" | "cheatsheet"
    custom_instruction: str = ""        # Свободные пожелания пользователя
    commit_now: bool = False            # False = вернуть в Песочницу (Staging)
    confirm_replace: bool = False       # согласие заменить уже изучаемый путь предмета
    is_deferred: bool = False           # True = отправить в очередь Ночного Грайндера (-50% стоимости)
    depth: str = ""                     # compact | standard | detailed; пусто — по пресету
    source_kind: str = ""               # textbook | article | notes | guide | lecture | glossary | language; пусто — определить самому


class PresetImportIn(BaseModel):
    preset_name: str
    commit_now: bool = False  # False = вернуть в Песочницу (Staging)


class CardStagingItem(BaseModel):
    text: str = ""
    secondary_text: Optional[str] = ""
    translation: str = ""
    example: Optional[str] = ""
    initial_difficulty_tier: Optional[str] = "medium"
    mnemonic: dict | str | None = None
    theme: Optional[str] = ""

    @model_validator(mode="before")
    @classmethod
    def normalize_fields(cls, data):
        if isinstance(data, dict):
            if not data.get("text"):
                data["text"] = data.get("front") or data.get("question") or ""
            if not data.get("secondary_text"):
                data["secondary_text"] = data.get("secondary") or data.get("hint") or ""
            if not data.get("translation"):
                data["translation"] = data.get("back") or data.get("answer") or data.get("definition") or ""
        return data


class StagingCommitIn(BaseModel):
    subject: str
    theme: str
    cards: list[CardStagingItem]
    job_id: Optional[int] = None
    knowledge_graph: Optional[dict] = None


# --- 4. ИИ-КОНВЕЙЕР ИМПОРТА И ПЕСОЧНИЦА (STAGING SANDBOX) ---
@router.post("/config/import")
@limiter.limit("60/hour")
async def import_raw_text(
    request: Request,
    payload: ImportIn, 
    current_user: str = Depends(get_current_user_id),
    db: AsyncSession = Depends(get_db)
):
    await check_experiment_lock(current_user, db)
    if not payload.text.strip(): 
        return {"status": "error", "message": "Входящий текст пуст."}
    
    target_sub = payload.subject.strip()
    if not target_sub:
        first_line = next((l.strip() for l in payload.text.strip().split("\n") if l.strip() and not l.strip().startswith(("===", "---"))), "")
        target_sub = default_subject(first_line)
    target_sub = resolve_subject_alias(target_sub)

    target = await resolve_import_target(db, current_user, target_sub, payload.text, payload.confirm_replace)
    depth, source_kind = job_options(payload.depth, payload.source_kind, payload.granularity_mode)
    assoc = _normalize_assoc_preference(payload.assoc_preference)
    payer = await ai_payer(db, current_user, target_sub, target["text_hash"], target["replace_source_id"], depth, source_kind, assoc)
    instant_ok = await guard_new_job(db, current_user, len(payload.text.strip()), payload.is_deferred, payer=payer)
    effective_deferred, is_immediate, is_offpeak, msg = plan_queue(payload.is_deferred or not instant_ok, len(payload.text.strip()), payer)

    meaningful_lines = [
        l.strip() for l in payload.text.strip().split("\n")
        if l.strip() and not l.strip().startswith("===") and not l.strip().startswith("---")
    ]
    if meaningful_lines:
        extracted_theme = meaningful_lines[0][:40].strip()
    else:
        first_line = payload.text.strip().split("\n")[0][:40].strip()
        extracted_theme = first_line.replace("===", "").strip() or "Новый блок знаний"

    job = GenerationJob(
        user_id=current_user,
        telegram_id=current_user if current_user.isdigit() else None,
        subject=target_sub,
        theme=extracted_theme,
        raw_text=payload.text.strip(),
        granularity_mode=payload.granularity_mode,
        density=payload.density,
        volume=payload.volume,
        custom_instruction=payload.custom_instruction.strip(),
        is_deferred=effective_deferred,
        source_name=extracted_theme,
        text_hash=target["text_hash"],
        replace_source_id=target["replace_source_id"],
        depth=depth,
        source_kind=source_kind,
        assoc_preference=assoc,
        status="pending"
    )
    db.add(job)
    await db.commit()
    await db.refresh(job)

    return {
        "status": "queued",
        "job_id": job.id,
        "subject": target_sub,
        "theme": job.theme,
        "is_immediate": is_immediate,
        "is_offpeak": is_offpeak,
        "ai_payer": payer,
        "message": msg
    }


# --- 4.1 ФИКСАЦИЯ ОДОБРЕННЫХ КАРТОЧЕК ИЗ ПЕСОЧНИЦЫ (STAGING COMMIT) ---
@router.post("/config/import/commit")
async def commit_staging_cards(
    payload: StagingCommitIn,
    current_user: str = Depends(get_current_user_id),
    db: AsyncSession = Depends(get_db)
):
    await check_experiment_lock(current_user, db)
    if not payload.cards:
        raise HTTPException(status_code=400, detail="Список одобренных карточек пуст.")

    try:
        cards_created, clean_sub, clean_title = await save_cards_to_database(
            cards_data=[c.dict() for c in payload.cards],
            subject_slug=payload.subject,
            phrase_title=payload.theme,
            user_id=current_user,
            db=db
        )
        await db.flush()
        if payload.job_id:
            stmt_job = select(GenerationJob).filter(GenerationJob.id == payload.job_id, GenerationJob.user_id == current_user)
            res_job = await db.execute(stmt_job)
            job = res_job.scalar_one_or_none()
            if job:
                job.status = "completed"
                job.cards_count = cards_created
                job.result_cards_json = None


        await db.commit()
        return {
            "status": "success", 
            "subject": clean_sub, 
            "theme": clean_title, 
            "cards_count": cards_created
        }
    except Exception as e:
        await db.rollback()
        logger.exception("Ошибка сохранения из песочницы")
        raise HTTPException(status_code=500, detail="Не удалось сохранить карточки. Попробуйте ещё раз.")


# --- 4.2 ЗАГРУЗКА ПАЧЕК ФАЙЛОВ НА КОДОВОМ УРОВНЕ (PDF, TXT, MD, CSV) ---
@router.post("/config/import/file")
@limiter.limit("60/hour")
async def import_file_at_code_level(
    request: Request,
    current_user: str = Depends(get_current_user_id),
    db: AsyncSession = Depends(get_db)
):
    await check_experiment_lock(current_user, db)
    form = await request.form()
    
    raw_files = form.getlist("files")
    if not raw_files and "file" in form:
        raw_files = [form.get("file")]
    
    upload_list: list[UploadFile] = [
        f for f in raw_files 
        if hasattr(f, "filename") and f.filename
    ]
    if not upload_list:
        raise HTTPException(status_code=400, detail="Не передано ни одного файла.")
    if len(upload_list) > settings.MAX_IMPORT_FILES:
        raise HTTPException(status_code=413, detail=f"Слишком много файлов за раз (максимум {settings.MAX_IMPORT_FILES}).")

    target_sub = resolve_subject_alias(str(form.get("subject", "")).strip() or default_subject(upload_list[0].filename or ""))

    density = str(form.get("density", "medium"))
    volume = str(form.get("volume", "auto"))
    priority = str(form.get("priority", "balanced"))
    assoc_preference = _normalize_assoc_preference(str(form.get("assoc_preference", "")))
    granularity_mode = str(form.get("granularity_mode", "atomic"))
    custom_instruction = str(form.get("custom_instruction", "")).strip()
    commit_now = str(form.get("commit_now", "")).lower() == "true"
    is_deferred = str(form.get("is_deferred", "")).lower() == "true"

    all_cards: list[dict] = []
    all_extracted_texts: list[str] = []
    file_titles: list[str] = []
    failed_files: list[str] = []

    for up_file in upload_list:
        filename = (up_file.filename or "file").lower()
        file_titles.append(up_file.filename or "файл")
        contents = await up_file.read(settings.MAX_IMPORT_FILE_BYTES + 1)
        if len(contents) > settings.MAX_IMPORT_FILE_BYTES:
            raise HTTPException(
                status_code=413,
                detail=f"Файл «{up_file.filename}» больше {settings.MAX_IMPORT_FILE_BYTES // (1024 * 1024)} МБ.",
            )
        extracted_text = ""
        cards_before = len(all_cards)
        failed_before = len(failed_files)

        # 1. Формат PDF: извлечение через pypdf
        if filename.endswith(".pdf"):
            try:
                extracted_text, total_pages = await asyncio.to_thread(_extract_pdf_text, contents, up_file.filename)
                print(f"[PDF Import] {up_file.filename}: {total_pages} страниц ({len(extracted_text)} знаков).")
            except HTTPException:
                raise
            except Exception as e:
                print(f"[WARN] Ошибка чтения PDF {up_file.filename}: {e}")
                failed_files.append(up_file.filename or "файл")

        # 2. Формат CSV / TSV: прямой парсинг
        elif filename.endswith(".csv") or filename.endswith(".tsv"):
            delimiter = "\t" if filename.endswith(".tsv") else ","
            try:
                text_stream = io.StringIO(contents.decode("utf-8-sig", errors="ignore"))
                reader = csv.reader(text_stream, delimiter=delimiter)
                for row in reader:
                    if len(row) >= 2 and row[0].strip() and row[1].strip():
                        all_cards.append({
                            "text": row[0].strip(),
                            "secondary_text": row[2].strip() if len(row) > 2 else "",
                            "translation": row[1].strip(),
                            "example": "",
                            "initial_difficulty_tier": "medium",
                            "mnemonic": None
                        })
            except Exception as e:
                print(f"[WARN] Ошибка чтения CSV {up_file.filename}: {e}")
                failed_files.append(up_file.filename or "файл")

        # 2а. Колода Anki (.apkg): готовые карточки, ИИ не нужен
        elif filename.endswith(".apkg"):
            from app.services.anki_export import ApkgError, read_apkg
            try:
                all_cards.extend(read_apkg(contents))
            except ApkgError as e:
                raise HTTPException(status_code=400, detail=f"{up_file.filename}: {e}")

        # 3. Обычный текстовый или Markdown файл
        elif filename.endswith(".txt") or filename.endswith(".md"):
            try:
                extracted_text = contents.decode("utf-8-sig", errors="ignore")
            except Exception as e:
                print(f"[WARN] Ошибка чтения TXT {up_file.filename}: {e}")
                failed_files.append(up_file.filename or "файл")

        # 4. Формат DOCX
        elif filename.endswith(".docx"):
            try:
                import docx
                doc = docx.Document(io.BytesIO(contents))
                doc_paragraphs = []
                for p in doc.paragraphs:
                    p_text = p.text.strip()
                    if p_text:
                        doc_paragraphs.append(p_text)
                for table in doc.tables:
                    for row in table.rows:
                        row_cells = [c.text.strip() for c in row.cells if c.text.strip()]
                        if row_cells:
                            doc_paragraphs.append(" | ".join(row_cells))
                extracted_text = "\n\n".join(doc_paragraphs)
                print(f"[DOCX Import] {up_file.filename}: извлечено {len(doc_paragraphs)} параграфов ({len(extracted_text)} знаков).")
            except Exception as e:
                print(f"[WARN] Ошибка чтения DOCX {up_file.filename}: {e}")
                failed_files.append(up_file.filename or "файл")

        # 5. Формат PPTX
        elif filename.endswith(".pptx"):
            try:
                from pptx import Presentation
                prs = Presentation(io.BytesIO(contents))
                slides_text = []
                for s_idx, slide in enumerate(prs.slides, 1):
                    slide_lines = []
                    for shape in slide.shapes:
                        if hasattr(shape, "text") and shape.text.strip():
                            slide_lines.append(shape.text.strip())
                    if slide_lines:
                        slides_text.append(f"--- {up_file.filename}: Слайд {s_idx} ---\n" + "\n".join(slide_lines))
                extracted_text = "\n\n".join(slides_text)
                print(f"[PPTX Import] {up_file.filename}: извлечено {len(slides_text)} слайдов ({len(extracted_text)} знаков).")
            except Exception as e:
                print(f"[WARN] Ошибка чтения PPTX {up_file.filename}: {e}")
                failed_files.append(up_file.filename or "файл")

        # 6. Книжные форматы: EPUB, FB2, ODT, HTML
        elif filename.endswith(BOOK_FORMATS):
            try:
                extracted_text = await asyncio.to_thread(extract_book_format, filename, contents)
                print(f"[Book Import] {up_file.filename}: {len(extracted_text)} знаков.")
            except ExtractError as e:
                raise HTTPException(status_code=400, detail=f"«{up_file.filename}»: {e}")

        else:
            raise HTTPException(status_code=400, detail=(
                f"Формат «{up_file.filename}» не поддерживается. Подойдут PDF, Word (DOCX), EPUB, FB2, ODT, HTML, "
                "PowerPoint (PPTX), TXT/MD, CSV и колоды Anki. Старый .doc и .djvu сохраните в PDF или DOCX."))

        if not extracted_text.strip() and len(all_cards) == cards_before and len(failed_files) == failed_before:
            failed_files.append(up_file.filename or "файл")     # прочитался, но текста нет (скан без текстового слоя, пустой файл)
        if extracted_text.strip():
            all_extracted_texts.append(f"=== ДОКУМЕНТ: {up_file.filename} ===\n" + extracted_text.strip())

    if all_extracted_texts:
        combined_text = "\n\n".join(all_extracted_texts)
        target = await resolve_import_target(db, current_user, target_sub, combined_text,
                                             str(form.get("confirm_replace", "")).lower() == "true")
        depth, source_kind = job_options(str(form.get("depth", "")), str(form.get("source_kind", "")), granularity_mode)
        payer = await ai_payer(db, current_user, target_sub, target["text_hash"], target["replace_source_id"],
                               depth, source_kind, assoc_preference)
        instant_ok = await guard_new_job(db, current_user, len(combined_text), is_deferred, payer=payer)
        effective_deferred, is_immediate, is_offpeak, msg = plan_queue(is_deferred or not instant_ok, len(combined_text), payer)

        theme_name = f"Пакетный импорт ({len(upload_list)} док.): {', '.join(file_titles[:2])}"
        if len(file_titles) > 2:
            theme_name += f" и ещё {len(file_titles) - 2}"

        job = GenerationJob(
            user_id=current_user,
            telegram_id=current_user if current_user.isdigit() else None,
            subject=target_sub,
            theme=theme_name,
            raw_text=combined_text,
            granularity_mode=granularity_mode,
            density=density,
            volume=volume,
            custom_instruction=custom_instruction,
            is_deferred=effective_deferred,
            source_name=", ".join(file_titles[:3])[:200] + (f" и ещё {len(file_titles) - 3}" if len(file_titles) > 3 else ""),
            text_hash=target["text_hash"],
            replace_source_id=target["replace_source_id"],
            depth=depth,
            source_kind=source_kind,
            assoc_preference=assoc_preference,
            status="pending"
        )
        db.add(job)
        await db.commit()
        await db.refresh(job)

        return {
            "status": "queued",
            "job_id": job.id,
            "subject": target_sub,
            "theme": theme_name,
            "is_immediate": is_immediate,
            "is_offpeak": is_offpeak,
            "ai_payer": payer,
            "message": msg,
            "warnings": unread_files_warnings(failed_files),
        }

    if all_cards:
        # Готовые карточки (CSV, Anki) сразу в предмет: ИИ и расход не нужны, ответы по уже имеющимся карточкам не трогаем
        theme_name = (file_titles[0] if len(file_titles) == 1 else f"Импорт ({len(file_titles)} файла)")[:80]
        created, clean_sub, clean_title = await save_cards_to_database(
            cards_data=all_cards, subject_slug=target_sub, phrase_title=theme_name, user_id=current_user, db=db)
        await db.commit()
        return {"status": "success", "cards_count": created, "subject": clean_sub, "theme": clean_title,
                "warnings": unread_files_warnings(failed_files)}

    raise HTTPException(status_code=400, detail="Не удалось извлечь текст из переданных файлов.")


# --- 4.2.0 ВЫГРУЗКА КАРТОЧЕК ИЗ ЗАДАЧИ В ПЕСОЧНИЦУ (STAGING SANDBOX) ---
@router.get("/config/import/staging/job/{job_id}")
async def get_staging_job_cards(
    job_id: int,
    current_user: str = Depends(get_current_user_id),
    db: AsyncSession = Depends(get_db)
):
    """Возвращает сформированные карточки фоновой задачи для разбора в Песочнице."""
    stmt = select(GenerationJob).filter(GenerationJob.id == job_id, GenerationJob.user_id == current_user)
    res = await db.execute(stmt)
    job = res.scalar_one_or_none()
    if not job:
        raise HTTPException(status_code=404, detail="Задача не найдена или нет прав доступа.")

    if not job.result_cards_json:
        if job.status in ("pending", "processing"):
            raise HTTPException(status_code=400, detail="Карточки ещё нарезаются ИИ в фоновом режиме. Пожалуйста, подождите завершения.")
        elif job.status == "failed":
            raise HTTPException(status_code=400, detail=f"Ошибка обработки: {job.error_message or 'Неизвестная ошибка'}")
        elif job.status == "completed":
            raise HTTPException(status_code=400, detail="Карточки из этой задачи уже были сохранены в базу знаний.")
        else:
            raise HTTPException(status_code=400, detail="Для этой задачи нет готовых карточек.")

    try:
        cards = json.loads(job.result_cards_json)
    except Exception as e:
        logger.exception("Ошибка распаковки карточек job=%s", job_id)
        raise HTTPException(status_code=500, detail="Не удалось прочитать результат нарезки.")

    return {
        "status": "staging",
        "job_id": job.id,
        "subject": job.subject,
        "theme": job.theme,
        "cards": cards
    }


@router.delete("/config/import/staging/job/{job_id}")
async def delete_staging_job(
    job_id: int,
    current_user: str = Depends(get_current_user_id),
    db: AsyncSession = Depends(get_db)
):
    """Удаляет задачу генерации и все её карточки из песочницы/базы данных."""
    stmt = select(GenerationJob).filter(GenerationJob.id == job_id, GenerationJob.user_id == current_user)
    res = await db.execute(stmt)
    job = res.scalar_one_or_none()
    if not job:
        raise HTTPException(status_code=404, detail="Задача не найдена или нет прав доступа.")

    await db.delete(job)
    await db.commit()
    return {"status": "success", "message": f"Колода задачи #{job_id} успешно удалена из песочницы."}


# --- 4.2.1 ОЧЕРЕДЬ НОЧНОГО ГРАЙНДА И ФОНОВЫХ ЗАДАЧ ---
@router.get("/config/import/queue")
async def get_import_queue(
    current_user: str = Depends(get_current_user_id),
    db: AsyncSession = Depends(get_db)
):
    """Возвращает статус задач пользователя в очереди Ночного Грайндера и фоновых задач."""
    stmt = (
        select(GenerationJob)
        .filter(GenerationJob.user_id == current_user)
        .order_by(GenerationJob.id.desc())
        .limit(10)
    )
    res = await db.execute(stmt)
    jobs = res.scalars().all()
    return {
        "status": "success",
        "jobs": [
            {
                "id": j.id,
                "subject": j.subject,
                "theme": j.theme,
                "status": j.status,
                "cards_count": j.cards_count,
                "has_cards": bool(j.result_cards_json),
                "error_message": j.error_message,
                "created_at": j.created_at.isoformat() if j.created_at else None,
                "processed_at": j.processed_at.isoformat() if j.processed_at else None
            }
            for j in jobs
        ]
    }


@router.delete("/config/import/queue/{job_id}")
async def cancel_import_queue_job(
    job_id: int,
    current_user: str = Depends(get_current_user_id),
    db: AsyncSession = Depends(get_db)
):
    """Отменяет или удаляет задачу пользователя в очереди ночной генерации (включая задачи со статусом ready_for_review)."""
    stmt = select(GenerationJob).filter(GenerationJob.id == job_id, GenerationJob.user_id == current_user)
    res = await db.execute(stmt)
    job = res.scalar_one_or_none()
    if not job:
        raise HTTPException(status_code=404, detail="Задача не найдена или нет прав доступа.")
    
    if job.status in ("completed", "failed", "cancelled"):
        raise HTTPException(status_code=400, detail=f"Нельзя отменить задачу в статусе {job.status}.")
        
    job.status = "cancelled"
    job.error_message = "Отменено пользователем"
    await db.commit()
    return {"status": "success", "message": f"Задача #{job_id} успешно отменена."}


# --- 4.3 ИМПОРТ ГОТОВОЙ БИБЛИОТЕКИ ---
@router.post("/config/import/preset")
async def import_preset_library(
    payload: PresetImportIn, 
    current_user: str = Depends(get_current_user_id),
    db: AsyncSession = Depends(get_db)
):
    await check_experiment_lock(current_user, db)
    
    preset_name = payload.preset_name.strip().lower()
    if not re.match(r'^[a-z0-9_]+$', preset_name):
        raise HTTPException(status_code=400, detail="Недопустимое имя пресета.")
    preset_filename = f"{preset_name}.json"
    preset_path = os.path.join("app", "static", "presets", preset_filename)
    
    if not os.path.exists(preset_path):
        raise HTTPException(status_code=404, detail="Библиотека не найдена.")
        
    try:
        with open(preset_path, "r", encoding="utf-8") as f:
            parsed_data = json.load(f)
    except Exception as e:
        logger.exception("Ошибка чтения пресета")
        raise HTTPException(status_code=500, detail="Не удалось прочитать файл пресета.")
        
    subject_slug = parsed_data.get("subject_slug", "generic").lower()
    phrase_title = parsed_data.get("phrase_title", "Новый блок знаний")
    cards = parsed_data.get("cards", [])

    if not payload.commit_now:
        return {
            "status": "staging",
            "subject": subject_slug,
            "theme": phrase_title,
            "cards": cards
        }
        
    try:
        cards_created, clean_sub, clean_title = await save_cards_to_database(
            cards_data=cards,
            subject_slug=subject_slug,
            phrase_title=phrase_title,
            user_id=current_user,
            db=db
        )
        if cards_created > 0:
            await db.commit()
            return {"status": "success", "subject": clean_sub, "theme": clean_title, "cards_count": cards_created}
        else:
            await db.rollback()
            return {"status": "error", "message": "В библиотеке нет валидных карточек."}
    except Exception as e:
        await db.rollback()
        logger.exception("Ошибка БД при импорте пресета")
        raise HTTPException(status_code=500, detail="Ошибка базы данных. Попробуйте ещё раз.")
