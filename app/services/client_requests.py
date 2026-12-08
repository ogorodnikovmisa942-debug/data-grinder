"""
Идемпотентность записей с телефона: клиент кладёт ответ в очередь с собственным id и повторяет отправку, пока не получит
подтверждение. Если подтверждение потерялось по дороге, повтор не должен записать ответ второй раз.
Ответы на карточки дедуплицируются по review_logs.client_id; остальные записи (предтест, прохождение урока, события урока) — здесь.
"""
from datetime import timedelta

from sqlalchemy import delete, select
from sqlalchemy.exc import IntegrityError

from app.database.models import ClientRequest, utc_now

KEEP_DAYS = 14   # столько живёт отметка: очередь на телефоне не хранит ответы дольше (ANSWER_QUEUE в клиенте)


async def already_done(db, user_id: str, client_id: str | None) -> bool:
    """Запрос с этим id уже записан (повтор): ничего делать не нужно."""
    if not client_id:
        return False
    return (await db.execute(
        select(ClientRequest.id).where(ClientRequest.user_id == user_id, ClientRequest.client_id == client_id).limit(1)
    )).scalar() is not None


async def mark_done(db, user_id: str, client_id: str | None, kind: str) -> None:
    """Отмечает запрос выполненным в той же транзакции, что и сама запись: либо оба сохранятся, либо ни один."""
    if client_id:
        db.add(ClientRequest(user_id=user_id, client_id=client_id[:64], kind=kind))


async def commit_once(db, user_id: str, client_id: str | None, kind: str) -> bool:
    """Коммит записи вместе с отметкой запроса. False — параллельный повтор успел раньше (запись откатывается, дубля нет)."""
    await mark_done(db, user_id, client_id, kind)
    try:
        await db.commit()
    except IntegrityError:
        await db.rollback()
        return False
    return True


async def purge_old(db) -> int:
    res = await db.execute(delete(ClientRequest).where(ClientRequest.created_at < utc_now() - timedelta(days=KEEP_DAYS)))
    await db.commit()
    return res.rowcount or 0
