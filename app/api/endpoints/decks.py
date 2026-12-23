# app/api/endpoints/decks.py
"""Готовые колоды (data/decks/): список и загрузка себе в курс — без ИИ и без затрат."""
from datetime import date
from typing import Optional

from fastapi import APIRouter, Depends, File, HTTPException, Request, UploadFile
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import Response
from pydantic import BaseModel
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.auth import get_current_user_id
from app.core.limiter import limiter
from app.database.session import get_db
from app.services.card_db_sync import check_experiment_lock
from app.services.deck_import import (
    DeckAlreadyImported, DeckError, deck_fingerprint, deck_sample, import_deck, list_decks, load_deck,
)
from app.services.deck_upload import (
    MAX_APKG_BYTES, TEMPLATE_NAME, deck_preview, parse_upload, template_bytes,
)
from app.services.knowledge_path import find_duplicate_source, normalize_subject

router = APIRouter()


class DeckImportIn(BaseModel):
    exam_date: Optional[date] = None   # пусто — сегодня + срок из колоды
    replace: bool = False              # колода уже загружена: заменить (прогресс по совпадающим карточкам сохранится)
    with_exam: bool = True


@router.get("/decks")
async def get_decks(current_user: str = Depends(get_current_user_id)):
    return {"decks": list_decks()}


@router.get("/decks/template")
async def deck_template(current_user: str = Depends(get_current_user_id)):
    """Пример своей колоды (JSON): скачать, заменить содержимое и загрузить обратно."""
    return Response(content=template_bytes(), media_type="application/json", headers={
        "Content-Disposition": f"attachment; filename=\"{TEMPLATE_NAME}\""})


@router.get("/decks/{deck_id}/sample")
async def ready_deck_sample(deck_id: str, current_user: str = Depends(get_current_user_id)):
    """Проба для новичка: три вопроса из готовой колоды. Ничего не загружает и не записывает."""
    try:
        deck = load_deck(deck_id)
    except DeckError as e:
        raise HTTPException(status_code=404, detail=str(e))
    return {"title": deck.get("title"), "questions": deck_sample(deck)}


@router.post("/decks/upload")
@limiter.limit("30/hour")
async def upload_deck(
    request: Request,
    file: UploadFile = File(...),
    commit: bool = False,
    replace: bool = False,
    exam_date: Optional[date] = None,
    current_user: str = Depends(get_current_user_id),
    db: AsyncSession = Depends(get_db),
):
    """Своя колода из файла (.json, .apkg, .txt/.tsv/.csv) без ИИ. Без commit — только предпросмотр (счётчики, первые
    карточки, замечания, «уже загружена»); с commit=true — загрузка. Повторная загрузка — только с replace=true."""
    await check_experiment_lock(current_user, db)
    data = await file.read(MAX_APKG_BYTES + 1)
    try:
        deck, problems = await run_in_threadpool(parse_upload, file.filename or "", data)
    except DeckError as e:
        raise HTTPException(status_code=422, detail=str(e))
    existing = await find_duplicate_source(db, current_user, normalize_subject(deck["subject"]), deck_fingerprint(deck))
    if not commit:
        return {**deck_preview(deck, problems), "already_imported": existing is not None, "committed": False}
    if exam_date and exam_date < date.today():
        raise HTTPException(status_code=422, detail="Дата экзамена уже прошла.")
    try:
        result = await import_deck(db, current_user, deck, exam_date=exam_date, replace=replace,
                                   with_exam=exam_date is not None)
    except DeckAlreadyImported as e:
        raise HTTPException(status_code=409, detail=str(e))
    except DeckError as e:
        raise HTTPException(status_code=422, detail=str(e))
    return {**result, "committed": True, "problems": problems[:20]}


@router.post("/decks/{deck_id}/import")
async def import_ready_deck(
    deck_id: str,
    payload: DeckImportIn,
    current_user: str = Depends(get_current_user_id),
    db: AsyncSession = Depends(get_db),
):
    await check_experiment_lock(current_user, db)
    try:
        deck = load_deck(deck_id)
    except DeckError as e:
        raise HTTPException(status_code=404, detail=str(e))
    if payload.exam_date and payload.exam_date < date.today():
        raise HTTPException(status_code=422, detail="Дата экзамена уже прошла.")
    try:
        return await import_deck(db, current_user, deck, exam_date=payload.exam_date, replace=payload.replace,
                                 with_exam=payload.with_exam)
    except DeckAlreadyImported as e:
        raise HTTPException(status_code=409, detail=str(e))
