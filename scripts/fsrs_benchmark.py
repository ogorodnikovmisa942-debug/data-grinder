#!/usr/bin/env python3
"""
Даёт ли выигрыш доработанный FSRS? Проигрывает журнал повторений (ReviewLog) через ваш алгоритм
(app/services/fsrs_core.py) и ванильные FSRS-4 / 4.5 / 5 / 6 и сравнивает прогноз «вспомнит ли» с фактом:
log loss, RMSE по корзинам прогноза, AUC. Подробно: docs/FSRS_BENCHMARK.md.

Использование:
    python scripts/fsrs_benchmark.py                              # база приложения (DATABASE_URL из .env)
    python scripts/fsrs_benchmark.py --db-url sqlite+aiosqlite:///./data_grinder.db --user 123456
    python scripts/fsrs_benchmark.py --export-csv logs.csv        # только выгрузить журнал в CSV и выйти
    python scripts/fsrs_benchmark.py --csv logs.csv               # офлайн: свой CSV или выгрузка
                                                                  # /api/admin/export/experiment-dataset?all_users=true
    python scripts/fsrs_benchmark.py --synthetic 2000 --truth fsrs6   # синтетические ученики с известной памятью
    ... --json report.json        # полный отчёт в JSON («-» — в stdout вместо таблицы)
    ... --no-fit                  # без подбора параметров FSRS-6 (быстрее)

Ничего не пишет в базу.
"""
import argparse
import asyncio
import json
import os
import sys

sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), "..")))

from app.services import fsrs_benchmark as fb  # noqa: E402


async def _load_db(url: str | None, user: str | None):
    from app.database.session import create_db_engine
    from sqlalchemy.ext.asyncio import async_sessionmaker, AsyncSession

    engine = create_db_engine(url, debug=False)
    try:
        maker = async_sessionmaker(bind=engine, class_=AsyncSession, expire_on_commit=False)
        async with maker() as db:
            return await fb.load_reviews_from_db(db, user_id=user)
    finally:
        await engine.dispose()


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description="Сравнение прогноза вашего FSRS с ванильным FSRS на журнале повторений")
    src = ap.add_mutually_exclusive_group()
    src.add_argument("--csv", help="CSV с журналом (свой формат или выгрузка experiment-dataset)")
    src.add_argument("--synthetic", type=int, metavar="N", help="синтетика: N карточек учеников с известной памятью")
    ap.add_argument("--db-url", help="адрес базы (по умолчанию DATABASE_URL приложения)")
    ap.add_argument("--user", help="только этот user_id")
    ap.add_argument("--export-csv", metavar="PATH", help="сохранить загруженный журнал в CSV и выйти")
    ap.add_argument("--truth", choices=["fsrs6", "app"], default="fsrs6",
                    help="синтетика: истинная модель памяти (fsrs6 — FSRS-6 с известными параметрами, app — ваш алгоритм)")
    ap.add_argument("--seed", type=int, default=42)
    ap.add_argument("--no-fit", action="store_true", help="не подбирать параметры FSRS-6")
    ap.add_argument("--fit-max-evals", type=int, default=400, help="предел вычислений целевой функции при подборе")
    ap.add_argument("--test-share", type=float, default=0.2, help="доля времени в конце журнала под тест (0.2 = 20%%)")
    ap.add_argument("--bins", type=int, default=20, help="корзин для RMSE(bins)")
    ap.add_argument("--json", metavar="PATH", help="записать отчёт в JSON («-» — в stdout)")
    args = ap.parse_args(argv)

    extra = []
    synthetic_info = None
    if args.synthetic:
        reviews, synthetic_info = fb.simulate_reviews(args.synthetic, seed=args.seed, truth=args.truth)
        oracle = fb.oracle_model(synthetic_info)
        if oracle:
            extra.append(oracle)
        source = f"синтетика: {args.synthetic} карточек, истина = {args.truth}, seed = {args.seed}"
    elif args.csv:
        reviews = fb.load_reviews_from_csv(args.csv)
        source = f"CSV {args.csv}"
    else:
        reviews = asyncio.run(_load_db(args.db_url, args.user))
        source = "база приложения" + (f", пользователь {args.user}" if args.user else "")
    if args.user and not args.synthetic:
        reviews = [r for r in reviews if r.user_id == args.user]

    if args.export_csv:
        with open(args.export_csv, "w", encoding="utf-8", newline="") as fh:
            fh.write(fb.reviews_to_csv(reviews))
        print(f"Записано повторений: {len(reviews)} → {args.export_csv}")
        return 0

    if not reviews:
        print("Журнал повторений пуст — сравнивать нечего.")
        return 1

    report = fb.run_benchmark(reviews, fit=not args.no_fit, fit_max_evals=args.fit_max_evals,
                              test_share=args.test_share, n_bins=args.bins, extra_models=extra, source=source)
    if synthetic_info:
        report["synthetic"] = synthetic_info
    if args.json == "-":
        print(json.dumps(report, ensure_ascii=False, indent=2))
        return 0
    print(fb.format_report(report))
    if args.json:
        with open(args.json, "w", encoding="utf-8") as fh:
            json.dump(report, fh, ensure_ascii=False, indent=2)
        print(f"\nJSON: {args.json}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
