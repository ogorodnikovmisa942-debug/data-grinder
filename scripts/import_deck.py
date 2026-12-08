#!/usr/bin/env python3
"""
Загрузка готовой колоды (data/decks/*.json) пользователю — без ИИ и без затрат.

Создаёт предмет, темы «Пути знаний» с уроками, карточки (с дистракторами и тезисами) и готовый план экзамена
(билет на тему), так что режим экзамена — готовность, симулятор, проверка по тезисам — работает сразу.

Примеры:
    python scripts/import_deck.py --list
    python scripts/import_deck.py --user 123456789 --deck sudoustroystvo_2026
    python scripts/import_deck.py --user 123456789 --file data/decks/sudoustroystvo_2026.json --exam-date 2026-12-15
    python scripts/import_deck.py --user 123456789 --deck sudoustroystvo_2026 --replace   # загрузить заново (прогресс по совпадающим карточкам сохранится)
"""
import argparse
import asyncio
import os
import sys
from datetime import date

sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), "..")))

from sqlalchemy import select  # noqa: E402

from app.database.models import Base, UserSession, UserSetting  # noqa: E402
from app.database.migrations import run_sqlite_pragma_migrations  # noqa: E402
from app.database.session import AsyncSessionLocal, engine  # noqa: E402
from app.services.deck_import import DeckAlreadyImported, DeckError, import_deck, list_decks, load_deck  # noqa: E402


def parse_args(argv=None):
    p = argparse.ArgumentParser(description="Загрузить готовую колоду пользователю (без ИИ).")
    p.add_argument("--user", help="Telegram ID пользователя (он же user_id в базе)")
    src = p.add_mutually_exclusive_group()
    src.add_argument("--deck", help="имя колоды из data/decks/ без .json, например sudoustroystvo_2026")
    src.add_argument("--file", help="путь к JSON-файлу колоды")
    p.add_argument("--exam-date", type=date.fromisoformat, help="дата экзамена ГГГГ-ММ-ДД (по умолчанию: сегодня + срок из колоды)")
    p.add_argument("--no-exam", action="store_true", help="не создавать план экзамена")
    p.add_argument("--replace", action="store_true", help="колода уже загружена: заменить (прогресс по совпадающим карточкам сохранится)")
    p.add_argument("--list", action="store_true", help="показать доступные колоды")
    return p.parse_args(argv)


async def run(args) -> int:
    if args.list:
        for d in list_decks():
            print(f"{d['id']}: {d['title']} — тем {d['topics']}, карточек {d['cards']}")
        return 0
    if not args.user or not (args.deck or args.file):
        print("Нужны --user и --deck (или --file). Справка: --help", file=sys.stderr)
        return 2
    try:
        deck = load_deck(args.file or args.deck)
    except DeckError as e:
        print(f"Ошибка: {e}", file=sys.stderr)
        return 1

    async with engine.begin() as conn:          # на свежей базе таблиц может ещё не быть
        await conn.run_sync(Base.metadata.create_all)
    await run_sqlite_pragma_migrations(engine)

    user_id = str(args.user).strip()
    async with AsyncSessionLocal() as db:
        known = (await db.execute(select(UserSession.id).where(UserSession.user_id == user_id))).first() or \
                (await db.execute(select(UserSetting.id).where(UserSetting.user_id == user_id))).first()
        if not known:
            print(f"Внимание: пользователь {user_id} ещё не открывал приложение. Колода загрузится и появится при первом входе.")
        try:
            res = await import_deck(db, user_id, deck, exam_date=args.exam_date, replace=args.replace,
                                    with_exam=not args.no_exam)
        except DeckAlreadyImported as e:
            print(f"{e} (флаг --replace)", file=sys.stderr)
            return 1
    print(f"Готово: предмет «{deck['subject']}», тем {res['nodes']}, карточек {res['cards']}"
          + (f", билетов {res['tickets']}, экзамен {res['exam_date']}" if res["plan_id"] else "")
          + (" (прежняя загрузка заменена)" if res["replaced"] else "") + ". Затраты на ИИ: 0.")
    return 0


if __name__ == "__main__":
    sys.exit(asyncio.run(run(parse_args())))
