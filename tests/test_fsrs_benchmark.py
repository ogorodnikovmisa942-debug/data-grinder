"""Проверка прогноза FSRS: метрики, проигрывание журнала, эталонные FSRS, синтетика и неизменность расписания."""
import asyncio
import hashlib
import itertools
import json
import math
import random
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace

import pytest

from app.services import fsrs_benchmark as fb
from app.services import fsrs_core
from app.services.fsrs_reference import FSRS, FSRS6_DEFAULT, FSRS6_LOWER, FSRS6_UPPER

T0 = datetime(2026, 3, 1, 9, 0, 0)


def rev(card, hours, rating, **kw):
    return fb.Review(card_id=str(card), time=T0 + timedelta(hours=hours), rating=rating, **kw)


# ---------------------------------------------------------------------------
# 1. Расписание приложения не меняется незаметно. Эталон пересняли после исправления формул Review
#    (прирост с «−1», Hard/Easy только на прирост, S и D до ответа, min после провала, защита от S = 0).
# ---------------------------------------------------------------------------
GOLDEN_SCHEDULER_SHA256 = "675c3fa40c625b60b5dfcd0dc3fa94457b2ea68b5d876d9bd5f2c6d41c88d6fd"


def _scheduler_grid_hash():
    now = datetime(2026, 3, 1, 12, 0, 0)
    h = hashlib.sha256()
    n = 0
    grid = itertools.product([0, 1, 2, 3, 7], [1, 2, 3, 4], [0.0, 0.4, 2.4, 15.7], [1.0, 5.5, 9.7],
                             [None, 0.003, 1.5, 12.0, 200.0], [0, 1200, 5000, 20000], [0.8, 0.9, 0.97],
                             [0.75, 1.0, 1.25])
    saved = random.getstate()
    try:
        for i, (st, r, s, d, el, rt, tr, f) in enumerate(grid):
            card = SimpleNamespace(state=st, stability=s, difficulty=d,
                                   last_review=None if el is None else now - timedelta(days=el))
            random.seed(i)
            try:
                S, D, state, nxt, e = fsrs_core.calculate_intervals(card, r, now, response_time=rt,
                                                                    target_retention=tr, retention_factor=f)
            except Exception as ex:  # исключений быть не должно; если появятся — эталон их зафиксирует
                h.update(f"{i}|ERR|{type(ex).__name__}\n".encode())
                n += 1
                continue
            h.update(f"{i}|{S:.10f}|{D:.10f}|{state}|{nxt.isoformat()}|{float(e):.10f}\n".encode())
            n += 1
    finally:
        random.setstate(saved)
    return n, h.hexdigest()


def test_scheduler_golden_grid_unchanged():
    n, digest = _scheduler_grid_hash()
    assert n == 43200
    assert digest == GOLDEN_SCHEDULER_SHA256


@pytest.mark.parametrize("case, expected", [
    ((0, 1, 0.0, 1.0, None, 0, 0.8, 0.75), (0.4, 4.56, 1, "2026-03-01T12:05:00")),
    ((0, 4, 15.7, 1.0, 12.0, 1200, 0.9, 1.25), (5.8, 1.74, 2, "2026-03-10T12:00:00")),
    ((1, 4, 2.4, 5.5, 0.003, 20000, 0.8, 1.0), (5.8, 4.94, 2, "2026-03-14T12:00:00")),
    ((2, 2, 2.4, 1.0, None, 20000, 0.97, 1.25), (2.4, 1.8907, 2, "2026-03-02T12:00:00")),   # повтор сразу: S не растёт
    ((2, 4, 0.4, 9.7, None, 0, 0.97, 0.75), (0.4, 8.8009, 2, "2026-03-02T12:00:00")),
    ((3, 4, 0.0, 9.7, 12.0, 5000, 0.8, 1.25), (5.8, 8.84, 2, "2026-03-17T12:00:00")),
])
def test_scheduler_golden_samples(case, expected):
    now = datetime(2026, 3, 1, 12, 0, 0)
    st, r, s, d, el, rt, tr, f = case
    card = SimpleNamespace(state=st, stability=s, difficulty=d, last_review=None if el is None else now - timedelta(days=el))
    grid_index = {c: i for i, c in enumerate(itertools.product(
        [0, 1, 2, 3, 7], [1, 2, 3, 4], [0.0, 0.4, 2.4, 15.7], [1.0, 5.5, 9.7], [None, 0.003, 1.5, 12.0, 200.0],
        [0, 1200, 5000, 20000], [0.8, 0.9, 0.97], [0.75, 1.0, 1.25]))}[case]
    saved = random.getstate()
    random.seed(grid_index)
    try:
        S, D, state, nxt, _ = fsrs_core.calculate_intervals(card, r, now, response_time=rt, target_retention=tr,
                                                            retention_factor=f)
    finally:
        random.setstate(saved)
    assert S == pytest.approx(expected[0], abs=1e-9)
    assert D == pytest.approx(expected[1], abs=1e-9)
    assert (state, nxt.isoformat()) == expected[2:]


def _review(s, d, rating, elapsed_days):
    now = datetime(2026, 3, 1, 12, 0, 0)
    card = SimpleNamespace(state=2, stability=s, difficulty=d, last_review=now - timedelta(days=elapsed_days))
    return fsrs_core.calculate_intervals(card, rating, now)


@pytest.mark.parametrize("s, d, elapsed", [(10.0, 5.0, 10.0), (2.4, 1.0, 3.0), (40.0, 8.5, 25.0), (0.4, 9.7, 1.0)])
@pytest.mark.parametrize("rating", [1, 2, 3, 4])
def test_review_stability_matches_reference_formulas(s, d, elapsed, rating):
    """Рост и падение стабильности в Review — те же формулы, что у эталонного FSRS-4.5 с весами приложения."""
    from app.services.fsrs_reference import FSRS
    ref = FSRS("fsrs4.5", params=fsrs_core.W)
    r = fsrs_core.predict_retrievability(s, elapsed)
    expected = ref._forget_s(s, d, r) if rating == 1 else ref._recall_s(s, d, r, rating)
    S, *_ = _review(s, d, rating, elapsed)
    assert S == pytest.approx(max(0.1, expected), rel=1e-12)


def test_review_stability_sanity():
    s_good_now, *_ = _review(10.0, 5.0, 3, 0.0)
    assert s_good_now == pytest.approx(10.0)                       # повтор сразу же не растит S
    s_hard, *_ = _review(10.0, 5.0, 2, 10.0)
    s_good, *_ = _review(10.0, 5.0, 3, 10.0)
    s_easy, *_ = _review(10.0, 5.0, 4, 10.0)
    s_again, *_ = _review(10.0, 5.0, 1, 10.0)
    assert s_again <= 10.0 < s_hard < s_good < s_easy              # «Трудно» после верного ответа S не уменьшает
    assert s_good == pytest.approx(29.0, abs=0.1)                  # вовремя: ≈ ×2.9, а не ×22 как до исправления


@pytest.mark.parametrize("s, d", [(0.0, 5.0), (None, None), (-1.0, 0.0)])
@pytest.mark.parametrize("rating", [1, 2, 3, 4])
def test_review_with_broken_state_does_not_crash(s, d, rating):
    S, D, state, nxt, _ = _review(s, d, rating, 3.0)
    assert S > 0 and 1.0 <= D <= 10.0 and state in (2, 3)


def test_adaptive_factor_golden():
    fac = [fsrs_core.calculate_adaptive_retention_factor([{"rating": 1}] * k + [{"rating": 3}] * (30 - k)) for k in range(31)]
    assert fac[:9] == pytest.approx([1.1, 1.0333333333333334, 1.0, 1.0, 1.0, 1.0, 1.0, 0.7833333333333334, 0.7666666666666666])
    assert all(v == 0.75 for v in fac[9:])


def test_predict_retrievability_matches_scheduler_formula():
    assert fsrs_core.predict_retrievability(5.0, 5.0) == pytest.approx(0.9)
    assert fsrs_core.predict_retrievability(5.0, 0.0) == 1.0
    assert fsrs_core.predict_retrievability(0.0, 3.0) == 0.0
    assert fsrs_core.predict_retrievability(None, 3.0) == 0.0
    card = SimpleNamespace(stability=4.0, last_review=None)
    assert fsrs_core.card_retrievability(card, T0) is None
    card.last_review = T0
    assert fsrs_core.card_retrievability(card, T0 + timedelta(days=2)) == pytest.approx(0.9 ** 0.5)


@pytest.mark.parametrize("prior", [3.5, 5.5, 7.5, 6.5, 3.0])
@pytest.mark.parametrize("rating", [1, 2, 3, 4])
@pytest.mark.parametrize("rt", [0, 1500, 5000, 20000, 45000])
def test_prior_difficulty_is_recovered_from_first_log(prior, rating, rt):
    card = SimpleNamespace(state=0, stability=0.0, difficulty=prior, last_review=None)
    _, d, _, _, _ = fsrs_core.calculate_intervals(card, rating, T0, response_time=fb.effective_response_time(rt))
    first = fb.Review(card_id="c", time=T0, rating=rating, state=0, difficulty=d, response_time=rt)
    assert fb.infer_prior_difficulty(first) == pytest.approx(prior)
    assert fb.infer_prior_difficulty(fb.Review(card_id="c", time=T0, rating=3)) == 5.5


# ---------------------------------------------------------------------------
# 2. Метрики
# ---------------------------------------------------------------------------
def test_log_loss_values_and_clipping():
    assert fb.log_loss([1, 0], [0.8, 0.3]) == pytest.approx(-(math.log(0.8) + math.log(0.7)) / 2)
    worst = fb.log_loss([1, 0], [0.0, 1.0])
    assert math.isfinite(worst) and worst == pytest.approx(-math.log(fb.EPS))
    assert math.isnan(fb.log_loss([], []))


def test_rmse_bins():
    # идеальная калибровка: в корзине 0.75 ровно 3 из 4 вспомнили
    assert fb.rmse_bins([1, 1, 1, 0], [0.75] * 4) == pytest.approx(0.0)
    # две корзины: 0.9 при факте 0.5 (2 шт.), 0.2 при факте 0 (2 шт.) → sqrt((2·0.16 + 2·0.04)/4)
    assert fb.rmse_bins([1, 0, 0, 0], [0.9, 0.9, 0.2, 0.2]) == pytest.approx(math.sqrt((2 * 0.16 + 2 * 0.04) / 4))
    # прогноз 1.0 попадает в последнюю корзину
    assert fb.rmse_bins([1], [1.0]) == pytest.approx(0.0)


def test_auc():
    assert fb.auc([0, 0, 1, 1], [0.1, 0.2, 0.8, 0.9]) == 1.0
    assert fb.auc([1, 1, 0, 0], [0.1, 0.2, 0.8, 0.9]) == 0.0
    assert fb.auc([0, 1, 0, 1], [0.5] * 4) == 0.5
    assert fb.auc([0, 1, 1], [0.3, 0.3, 0.9]) == pytest.approx(0.75)
    assert fb.auc([1, 1], [0.2, 0.9]) is None


def test_delta_ci_is_zero_for_identical_models_and_signed():
    rows = [fb.Row(card_id=str(i % 5), user_id="u", time=T0, y=i % 2, delta_days=2, same_day=False, flagged=False,
                   preds={"app": 0.6, "same": 0.6, "better": 0.9 if i % 2 else 0.1}) for i in range(40)]
    d = fb.delta_ci(rows, "same", "app")
    assert d["mean"] == 0.0 and d["lo"] == 0.0 and d["hi"] == 0.0
    b = fb.delta_ci(rows, "better", "app")
    assert b["mean"] < 0 and b["hi"] < 0


# ---------------------------------------------------------------------------
# 3. Проигрывание журнала
# ---------------------------------------------------------------------------
def _small_log():
    return [
        rev("a", 0, 3, log_id=1, state=0), rev("a", 0.5, 1, log_id=2), rev("a", 30, 3, log_id=3),
        rev("a", 100, 3, log_id=4), rev("b", 1, 4, log_id=5, state=0), rev("b", 200, 1, log_id=6),
        rev("c", 2, 3, log_id=7, state=0),                         # одна запись — не участвует
        rev("d", 5, 3, log_id=8, state=2),                         # история до журнала
        rev("d", 5, 3, log_id=9),                                  # то же время — порядок по id
    ]


def test_replay_order_independent_and_first_review_not_predicted():
    log = _small_log()
    models = fb.default_models()
    rows1, stats = fb.replay(log, models)
    shuffled = list(log)
    random.Random(3).shuffle(shuffled)
    rows2, _ = fb.replay(shuffled, fb.default_models())
    key = lambda rows: [(r.card_id, r.time, r.y, tuple(sorted((k, v) for k, v in r.preds.items()))) for r in rows]
    assert key(rows1) == key(rows2)
    assert stats["reviews"] == 9 and stats["cards"] == 4 and stats["predictions"] == 9 - 4
    assert stats["cards_single_review"] == 1 and stats["cards_with_history_before_log"] == 1
    a_rows = [r for r in rows1 if r.card_id == "a"]
    assert [round(r.delta_days, 4) for r in a_rows] == [round(0.5 / 24, 4), round(29.5 / 24, 4), round(70 / 24, 4)]
    assert [r.same_day for r in a_rows] == [True, False, False]
    assert [r.y for r in a_rows] == [0, 1, 1]
    d_rows = [r for r in rows1 if r.card_id == "d"]
    assert len(d_rows) == 1 and d_rows[0].delta_days == 0 and d_rows[0].same_day


def test_prediction_does_not_see_its_own_outcome():
    log = _small_log()
    flipped = [fb.Review(**{**r.__dict__, "rating": 1}) if r.log_id == 3 else r for r in log]
    rows_a, _ = fb.replay(log, fb.default_models())
    rows_b, _ = fb.replay(flipped, fb.default_models())
    pa = next(r.preds for r in rows_a if r.card_id == "a" and r.time == T0 + timedelta(hours=30))
    pb = next(r.preds for r in rows_b if r.card_id == "a" and r.time == T0 + timedelta(hours=30))
    assert pa == pb
    qa = next(r.preds for r in rows_a if r.card_id == "a" and r.time == T0 + timedelta(hours=100))
    qb = next(r.preds for r in rows_b if r.card_id == "a" and r.time == T0 + timedelta(hours=100))
    assert qa["fsrs6"] != qb["fsrs6"]
    # у вашего алгоритма в фазе заучивания исход не меняет S (Again сохраняет S, Good ставит W[2]) — прогноз тот же
    assert qa["app"] == qb["app"]


def test_cram_review_does_not_change_app_state_but_changes_vanilla():
    base = [rev("x", 0, 3, log_id=1, state=0), rev("x", 48, 3, log_id=2), rev("x", 24 * 20, 3, log_id=3)]
    with_cram = base[:2] + [rev("x", 24 * 5, 1, log_id=10, is_cram=True)] + base[2:]
    r1, _ = fb.replay(base, fb.default_models())
    r2, _ = fb.replay(with_cram, fb.default_models())
    last1, last2 = r1[-1].preds, r2[-1].preds
    assert last1["app"] == pytest.approx(last2["app"])           # штурм не трогает карточку
    assert last1["fsrs6"] != pytest.approx(last2["fsrs6"])       # для памяти это повторение
    assert r2[1].flagged and not r1[1].flagged


def test_app_logged_uses_stability_from_log():
    log = [rev("x", 0, 3, log_id=1, state=0, stability=2.0), rev("x", 48, 3, log_id=2, stability=7.0)]
    rows, _ = fb.replay(log, [fb.AppLoggedModel()])
    assert rows[0].preds["app_logged"] == pytest.approx(0.9 ** (2.0 / 2.0))


# ---------------------------------------------------------------------------
# 4. Эталонные FSRS
# ---------------------------------------------------------------------------
def test_reference_curves():
    for version in ("fsrs4", "fsrs4.5", "fsrs5", "fsrs6"):
        f = FSRS(version)
        assert f.retrievability(10.0, 10.0) == pytest.approx(0.9)   # S — срок падения до 90% во всех версиях
        assert f.retrievability(10.0, 0) == 1.0
        assert f.retrievability(10.0, 30.0) < f.retrievability(10.0, 20.0)
    with pytest.raises(ValueError):
        FSRS("fsrs6", [1.0] * 5)


def test_fsrs6_matches_py_fsrs_package():
    pyfsrs = pytest.importorskip("fsrs")
    from fsrs.scheduler import DEFAULT_PARAMETERS, LOWER_BOUNDS_PARAMETERS, UPPER_BOUNDS_PARAMETERS
    assert tuple(FSRS6_DEFAULT) == tuple(DEFAULT_PARAMETERS)
    assert tuple(FSRS6_LOWER) == tuple(LOWER_BOUNDS_PARAMETERS)
    assert tuple(FSRS6_UPPER) == tuple(UPPER_BOUNDS_PARAMETERS)
    rng = random.Random(11)
    scheduler = pyfsrs.Scheduler(enable_fuzzing=False)
    for _ in range(30):
        card = pyfsrs.Card()
        model = fb.VanillaModel("fsrs6", FSRS("fsrs6"))
        t = datetime(2026, 1, 1, 8, 0, tzinfo=timezone.utc)
        st = None
        for k in range(8):
            rating = rng.choice([1, 2, 3, 3, 3, 4])
            r = fb.Review(card_id="z", time=t.replace(tzinfo=None), rating=rating)
            if st is not None:
                expected_r = scheduler.get_card_retrievability(card, t)
                if (t - card.last_review).days >= 1:
                    assert model.predict(st, r) == pytest.approx(expected_r, rel=1e-9)
            card, _ = scheduler.review_card(card, pyfsrs.Rating(rating), t)
            st = model.start(r, None) if st is None else model.update(st, r, None)
            assert st[0].stability == pytest.approx(card.stability, rel=1e-9)
            assert st[0].difficulty == pytest.approx(card.difficulty, rel=1e-9)
            t += timedelta(hours=rng.choice([0.2, 3, 20, 30, 24 * 4, 24 * 15, 24 * 60]))


# ---------------------------------------------------------------------------
# 5. Синтетика: правильно заданная модель выигрывает
# ---------------------------------------------------------------------------
def _main_table(report, table_id="all_long_clean"):
    t = next(t for t in report["tables"] if t["id"] == table_id)
    return {m["key"]: m for m in t["models"]}


def test_synthetic_truth_fsrs6_oracle_wins():
    reviews, info = fb.simulate_reviews(600, seed=5, truth="fsrs6")
    assert info["true_params"] != list(FSRS6_DEFAULT)
    rows, _ = fb.replay(reviews, fb.default_models() + [fb.oracle_model(info)])
    assert all(r.preds["oracle"] == pytest.approx(r.preds["_true_p"], abs=1e-12) for r in rows)
    report = fb.run_benchmark(reviews, fit=False, extra_models=[fb.oracle_model(info)])
    table = _main_table(report)
    best = min(table.values(), key=lambda m: m["log_loss"])
    assert best["key"] == "oracle"
    assert table["oracle"]["delta_log_loss_vs_app"]["hi"] < 0


def test_synthetic_truth_app_reproduced_exactly_and_app_wins():
    reviews, info = fb.simulate_reviews(600, seed=9, truth="app")
    assert any(r.is_cram for r in reviews) and any(r.is_outlier for r in reviews)
    rows, _ = fb.replay(reviews, fb.default_models())
    # проигрывание журнала восстанавливает состояние приложения точь-в-точь (априорная сложность, штурм, выбросы)
    assert all(r.preds["app"] == pytest.approx(r.preds["_true_p"], abs=1e-12) for r in rows)
    assert all(r.preds["app_logged"] == pytest.approx(r.preds["_true_p"], abs=1e-12) for r in rows)
    report = fb.run_benchmark(reviews, fit=False)
    table = _main_table(report)
    for key in ("fsrs4", "fsrs4.5", "fsrs5", "fsrs6", "const"):
        assert table["app"]["log_loss"] < table[key]["log_loss"], key
    assert report["verdict"]["code"] == "app_better"


def test_fitted_fsrs6_beats_defaults_on_time_split():
    reviews, info = fb.simulate_reviews(800, seed=3, truth="fsrs6")
    report = fb.run_benchmark(reviews, fit=True, fit_max_evals=120, extra_models=[fb.oracle_model(info)])
    assert report["fit"]["status"] == "ok"
    assert report["fit"]["train_objective_end"] < report["fit"]["train_objective_start"]
    test = _main_table(report, "test_long_clean")
    assert test["fsrs6_fit"]["log_loss"] < test["fsrs6"]["log_loss"]
    ids = [t["id"] for t in report["tables"]]
    assert ids == ["all_long_clean", "all_long_with_flagged", "test_long_clean", "same_day_clean"]
    text = fb.format_report(report)
    assert "ВЫВОД:" in text and "RMSE(bins)" in text
    json.dumps(report, ensure_ascii=False)


def test_fit_skipped_on_small_data():
    reviews, _ = fb.simulate_reviews(20, seed=1)
    report = fb.run_benchmark(reviews, fit=True)
    assert report["fit"]["status"] == "skipped" and "мало данных" in report["fit"]["reason"]


def test_empty_and_single_review_logs():
    report = fb.run_benchmark([rev("a", 0, 3, state=0)], fit=True)
    assert report["summary"]["cards_single_review"] == 1
    assert report["verdict"]["code"] == "no_data"
    assert "ВЫВОД" in fb.format_report(report)


# ---------------------------------------------------------------------------
# 6. Загрузка: CSV, выгрузка админки, база, CLI, админский эндпоинт
# ---------------------------------------------------------------------------
def test_csv_roundtrip_and_admin_export_format(tmp_path):
    reviews, _ = fb.simulate_reviews(30, seed=2)
    text = fb.reviews_to_csv(reviews)
    back = fb.load_reviews_from_csv(text, is_text=True)
    assert len(back) == len(reviews)
    assert [(r.card_id, r.time, r.rating, r.is_cram, r.is_outlier, r.stability) for r in back] == \
           [(r.card_id, r.time, r.rating, r.is_cram, r.is_outlier, r.stability) for r in reviews]

    admin_csv = ("﻿user_id,log_id,card_id,subject_id,rating,response_time,is_outlier,is_cram,stability,difficulty,"
                 "elapsed_days,scheduled_days,mental_effort,perceived_retention,true_retention,session_duration,review_time\n"
                 "u1,1,10,law,3,4000,0,0,2.4,4.93,0,0,,,,,2026-03-01T09:00:00\n"
                 "u1,1,10,law,3,4000,0,0,2.4,4.93,0,0,5,,,,2026-03-01T09:00:00\n"
                 "u1,2,10,law,1,300,1,0,0.5,6.1,2,2,,,,,2026-03-03T09:00:00+00:00\n")
    path = tmp_path / "experiment.csv"
    path.write_bytes(admin_csv.encode("utf-8"))
    rows = fb.load_reviews_from_csv(str(path))
    assert [r.log_id for r in rows] == [1, 2]
    assert rows[1].is_outlier and rows[1].time == datetime(2026, 3, 3, 9, 0)
    with pytest.raises(ValueError):
        fb.load_reviews_from_csv("a,b\n1,2\n", is_text=True)


async def _seed_db(url, reviews):
    from app.database.session import Base, create_db_engine
    from app.database import models  # noqa: F401
    from sqlalchemy.ext.asyncio import async_sessionmaker, AsyncSession
    engine = create_db_engine(url, debug=False)
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)
    maker = async_sessionmaker(bind=engine, class_=AsyncSession, expire_on_commit=False)
    async with maker() as db:
        for i, r in enumerate(reviews):
            db.add(models.ReviewLog(card_id=int(r.card_id.replace("syn", "")) + 1, user_id=r.user_id, rating=r.rating,
                                    review_time=r.time, timestamp=r.time, state=r.state, stability=r.stability,
                                    difficulty=r.difficulty, response_time=r.response_time, is_outlier=r.is_outlier,
                                    is_cram=r.is_cram))
        await db.commit()
    return engine, maker


def test_db_loader_cli_and_admin_endpoint(tmp_path, monkeypatch, capsys):
    reviews, _ = fb.simulate_reviews(40, seed=4)
    url = f"sqlite+aiosqlite:///{tmp_path / 'bench.db'}"

    async def scenario():
        engine, maker = await _seed_db(url, reviews)
        async with maker() as db:
            loaded = await fb.load_reviews_from_db(db)
            one_user = await fb.load_reviews_from_db(db, user_id=reviews[0].user_id)
        await engine.dispose()
        return loaded, one_user

    loaded, one_user = asyncio.run(scenario())
    assert len(loaded) == len(reviews)
    assert 0 < len(one_user) <= len(reviews)
    assert [r.rating for r in fb.sort_reviews(loaded)] == [r.rating for r in fb.sort_reviews(reviews)]

    # CLI: база → таблица и JSON; база → CSV → офлайн-прогон
    import importlib.util, pathlib
    spec = importlib.util.spec_from_file_location(
        "fsrs_benchmark_cli", pathlib.Path(__file__).resolve().parents[1] / "scripts" / "fsrs_benchmark.py")
    cli = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(cli)
    out_json = tmp_path / "r.json"
    assert cli.main(["--db-url", url, "--no-fit", "--json", str(out_json)]) == 0
    assert "ВЫВОД:" in capsys.readouterr().out
    assert json.loads(out_json.read_text(encoding="utf-8"))["summary"]["reviews"] == len(reviews)
    out_csv = tmp_path / "logs.csv"
    assert cli.main(["--db-url", url, "--export-csv", str(out_csv)]) == 0
    assert cli.main(["--csv", str(out_csv), "--no-fit"]) == 0
    assert cli.main(["--synthetic", "60", "--no-fit", "--json", "-"]) == 0
    assert '"synthetic"' in capsys.readouterr().out

    # Админский эндпоинт: без токена 403, с токеном — таблица по базе
    from fastapi.testclient import TestClient
    from main import app
    from app.core.config import settings
    from app.database.session import get_db, create_db_engine
    from sqlalchemy.ext.asyncio import async_sessionmaker, AsyncSession

    monkeypatch.setattr(settings, "ADMIN_TOKEN", "bench-secret")

    async def override_db():
        engine = create_db_engine(url, debug=False)
        maker = async_sessionmaker(bind=engine, class_=AsyncSession, expire_on_commit=False)
        try:
            async with maker() as db:
                yield db
        finally:
            await engine.dispose()

    app.dependency_overrides[get_db] = override_db
    try:
        client = TestClient(app)
        assert client.get("/api/admin/fsrs-benchmark").status_code == 403
        assert client.get("/api/admin/fsrs-benchmark", headers={"X-Admin-Token": "wrong"}).status_code == 403
        r = client.get("/api/admin/fsrs-benchmark", headers={"X-Admin-Token": "bench-secret"})
        assert r.status_code == 200
        data = r.json()
        assert data["status"] == "success" and "ВЫВОД:" in data["table"]
        assert data["report"]["summary"]["reviews"] == len(reviews)
        r = client.get("/api/admin/fsrs-benchmark?format=text&token=bench-secret")
        assert r.status_code == 200 and "Log loss" in r.text
    finally:
        app.dependency_overrides.pop(get_db, None)
