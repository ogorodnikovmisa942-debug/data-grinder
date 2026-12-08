import logging
import os
import shutil
import sqlite3
from datetime import datetime
from sqlalchemy import select, text, update
from sqlalchemy.ext.asyncio import AsyncEngine, AsyncSession
from app.database.session import AsyncSessionLocal
from app.services.graph_service import canonical_subject_text, DEFAULT_SUBJECT

logger = logging.getLogger(__name__)


def backup_sqlite_database(db_file: str = "data_grinder.db") -> None:
    """
    Автоматический снапшот базы данных перед стартом (гарантия сохранности карточек).
    Использует SQLite Native Backup API для безопасного резервного копирования без риска
    повреждения WAL-файла и несогласованности страниц.
    """
    if os.path.exists(db_file) and os.path.getsize(db_file) > 0:
        try:
            os.makedirs("backups", exist_ok=True)
            target_latest = "backups/data_grinder.latest.bak"
            today_bak = f"backups/data_grinder_{datetime.now().strftime('%Y%m%d')}.bak"

            try:
                # 1. Попытка нативного бэкапа через SQLite API
                with sqlite3.connect(db_file) as src_conn:
                    with sqlite3.connect(target_latest) as dst_latest:
                        src_conn.backup(dst_latest)
                    if not os.path.exists(today_bak):
                        with sqlite3.connect(today_bak) as dst_today:
                            src_conn.backup(dst_today)
                print("[SAFE-BACKUP] Автоматический бэкап базы успешно сохранен через SQLite Backup API в backups/")
            except Exception as sql_err:
                # 2. Фолбэк на файловое копирование, если база заблокирована или не открывается
                shutil.copy2(db_file, target_latest)
                if not os.path.exists(today_bak):
                    shutil.copy2(db_file, today_bak)
                print(f"[SAFE-BACKUP] Фолбэк на shutil.copy2: {sql_err}")
        except Exception as b_err:
            print(f"[WARNING] Не удалось создать автобэкап базы: {b_err}")


async def run_sqlite_pragma_migrations(engine: AsyncEngine) -> None:
    """Выполняет точечные миграции для SQLite, если в схему добавлялись новые колонки."""
    if "sqlite" not in engine.url.drivername:
        return

    async with AsyncSessionLocal() as db:
        # 1. Миграции для review_logs
        res = await db.execute(text("PRAGMA table_info(review_logs)"))
        columns = [row[1] for row in res.fetchall()]
        
        if "has_association" not in columns:
            await db.execute(text("ALTER TABLE review_logs ADD COLUMN has_association BOOLEAN DEFAULT 0"))
        if "response_time" not in columns:
            await db.execute(text("ALTER TABLE review_logs ADD COLUMN response_time INTEGER"))
        if "stability" not in columns:
            await db.execute(text("ALTER TABLE review_logs ADD COLUMN stability FLOAT"))
        if "difficulty" not in columns:
            await db.execute(text("ALTER TABLE review_logs ADD COLUMN difficulty FLOAT"))
        if "timestamp" not in columns:
            await db.execute(text("ALTER TABLE review_logs ADD COLUMN timestamp DATETIME"))
        if "is_outlier" not in columns:
            await db.execute(text("ALTER TABLE review_logs ADD COLUMN is_outlier BOOLEAN DEFAULT 0"))
        if "is_cram" not in columns:
            await db.execute(text("ALTER TABLE review_logs ADD COLUMN is_cram BOOLEAN DEFAULT 0"))
        if "answer_format" not in columns:
            await db.execute(text("ALTER TABLE review_logs ADD COLUMN answer_format VARCHAR(16)"))
        if "auto_score" not in columns:
            await db.execute(text("ALTER TABLE review_logs ADD COLUMN auto_score FLOAT"))
        if "client_id" not in columns:
            await db.execute(text("ALTER TABLE review_logs ADD COLUMN client_id VARCHAR(64)"))
            await db.execute(text("CREATE INDEX IF NOT EXISTS ix_review_logs_client_id ON review_logs (client_id)"))
        
        # 2. Миграции для cards
        res_cards = await db.execute(text("PRAGMA table_info(cards)"))
        columns_cards = [row[1] for row in res_cards.fetchall()]
        if "has_seen_intro" not in columns_cards:
            await db.execute(text("ALTER TABLE cards ADD COLUMN has_seen_intro BOOLEAN DEFAULT 0"))
        if "intro_phase" not in columns_cards:
            await db.execute(text("ALTER TABLE cards ADD COLUMN intro_phase INTEGER DEFAULT 0"))
        if "content_type" not in columns_cards:
            await db.execute(text("ALTER TABLE cards ADD COLUMN content_type VARCHAR DEFAULT 'text'"))
        if "example" not in columns_cards:
            await db.execute(text("ALTER TABLE cards ADD COLUMN example VARCHAR"))
        if "topological_rank" not in columns_cards:
            await db.execute(text("ALTER TABLE cards ADD COLUMN topological_rank INTEGER DEFAULT 0"))
        if "organ_slug" not in columns_cards:
            await db.execute(text("ALTER TABLE cards ADD COLUMN organ_slug VARCHAR"))
        if "layer" not in columns_cards:
            await db.execute(text("ALTER TABLE cards ADD COLUMN layer INTEGER DEFAULT 1"))
        if "node_id" not in columns_cards:
            await db.execute(text("ALTER TABLE cards ADD COLUMN node_id INTEGER"))
        if "answer_type" not in columns_cards:
            await db.execute(text("ALTER TABLE cards ADD COLUMN answer_type VARCHAR"))
        if "key_points" not in columns_cards:
            await db.execute(text("ALTER TABLE cards ADD COLUMN key_points JSON"))
        if "distractors" not in columns_cards:
            await db.execute(text("ALTER TABLE cards ADD COLUMN distractors JSON"))
        if "lesson_flag" not in columns_cards:
            await db.execute(text("ALTER TABLE cards ADD COLUMN lesson_flag VARCHAR(16)"))
        if "is_suspended" not in columns_cards:
            await db.execute(text("ALTER TABLE cards ADD COLUMN is_suspended BOOLEAN DEFAULT 0"))
        if "user_analogy" not in columns_cards:
            await db.execute(text("ALTER TABLE cards ADD COLUMN user_analogy JSON"))
        if "hypercorrection" not in columns_cards:
            await db.execute(text("ALTER TABLE cards ADD COLUMN hypercorrection BOOLEAN"))
        # Готовые колоды в приложении (alembic 20261209_ready_deck_in_app): «⚡ изменилось», билеты и план из колоды
        if "change_id" not in columns_cards:
            await db.execute(text("ALTER TABLE cards ADD COLUMN change_id VARCHAR(40)"))
        res_plans = await db.execute(text("PRAGMA table_info(exam_plans)"))
        columns_plans = [row[1] for row in res_plans.fetchall()]
        if columns_plans and "deck_meta" not in columns_plans:
            await db.execute(text("ALTER TABLE exam_plans ADD COLUMN deck_meta JSON"))
        res_tickets = await db.execute(text("PRAGMA table_info(exam_tickets)"))
        columns_tickets = [row[1] for row in res_tickets.fetchall()]
        if columns_tickets and "changes" not in columns_tickets:
            await db.execute(text("ALTER TABLE exam_tickets ADD COLUMN changes JSON"))
        # Пометки «⚡ изменилось» и «★ важно» для любой колоды (alembic 20261209_any_deck_marks)
        if "marks" not in columns_cards:
            await db.execute(text("ALTER TABLE cards ADD COLUMN marks JSON"))
        if columns_tickets and "marks" not in columns_tickets:
            await db.execute(text("ALTER TABLE exam_tickets ADD COLUMN marks JSON"))
        # Готовое утверждение карточки для текста урока (alembic 20261211_card_fact)
        if "fact" not in columns_cards:
            await db.execute(text("ALTER TABLE cards ADD COLUMN fact TEXT"))

        # Предтест темы: вопросы и кэш типичных ошибок новичков (alembic 20261208_pretest_attempts)
        res_nodes = await db.execute(text("PRAGMA table_info(knowledge_nodes)"))
        columns_nodes = [row[1] for row in res_nodes.fetchall()]
        if columns_nodes and "pretest" not in columns_nodes:
            await db.execute(text("ALTER TABLE knowledge_nodes ADD COLUMN pretest JSON"))

        res_practice = await db.execute(text("PRAGMA table_info(practice_items)"))
        columns_practice = [row[1] for row in res_practice.fetchall()]
        if columns_practice and "node_id" not in columns_practice:
            await db.execute(text("ALTER TABLE practice_items ADD COLUMN node_id INTEGER"))

        # 3. Миграции для user_sessions (отметки уведомлений и флаги эксперимента)
        res_users = await db.execute(text("PRAGMA table_info(user_sessions)"))
        columns_users = [row[1] for row in res_users.fetchall()]
        if "last_morning_sent" not in columns_users:
            await db.execute(text("ALTER TABLE user_sessions ADD COLUMN last_morning_sent VARCHAR"))
        if "last_evening_sent" not in columns_users:
            await db.execute(text("ALTER TABLE user_sessions ADD COLUMN last_evening_sent VARCHAR"))
        if "last_due_notified_at" not in columns_users:
            await db.execute(text("ALTER TABLE user_sessions ADD COLUMN last_due_notified_at DATETIME"))
        if "last_due_count" not in columns_users:
            await db.execute(text("ALTER TABLE user_sessions ADD COLUMN last_due_count INTEGER DEFAULT 0"))
        if "is_experiment_participant" not in columns_users:
            await db.execute(text("ALTER TABLE user_sessions ADD COLUMN is_experiment_participant BOOLEAN DEFAULT 0"))
        if "experiment_phase" not in columns_users:
            await db.execute(text("ALTER TABLE user_sessions ADD COLUMN experiment_phase INTEGER DEFAULT 1"))
        if "username" not in columns_users:
            await db.execute(text("ALTER TABLE user_sessions ADD COLUMN username VARCHAR"))
        if "full_name" not in columns_users:
            await db.execute(text("ALTER TABLE user_sessions ADD COLUMN full_name VARCHAR"))

        # 4. Миграции для user_settings (флаги эксперимента)
        res_settings = await db.execute(text("PRAGMA table_info(user_settings)"))
        columns_settings = [row[1] for row in res_settings.fetchall()]
        if "is_experiment_participant" not in columns_settings:
            await db.execute(text("ALTER TABLE user_settings ADD COLUMN is_experiment_participant BOOLEAN DEFAULT 0"))
        if "experiment_phase" not in columns_settings:
            await db.execute(text("ALTER TABLE user_settings ADD COLUMN experiment_phase INTEGER DEFAULT 1"))

        if "open_mode" not in columns_settings:
            await db.execute(text("ALTER TABLE user_settings ADD COLUMN open_mode VARCHAR(16) DEFAULT 'auto'"))
        if "timezone" not in columns_settings:
            await db.execute(text("ALTER TABLE user_settings ADD COLUMN timezone VARCHAR(64)"))

        # 5. Миграции для generation_jobs (хранение карточек для модерации в Песочнице и телеметрия)
        res_jobs = await db.execute(text("PRAGMA table_info(generation_jobs)"))
        columns_jobs = [row[1] for row in res_jobs.fetchall()]
        if "result_cards_json" not in columns_jobs:
            await db.execute(text("ALTER TABLE generation_jobs ADD COLUMN result_cards_json TEXT"))
        if "is_deferred" not in columns_jobs:
            await db.execute(text("ALTER TABLE generation_jobs ADD COLUMN is_deferred BOOLEAN DEFAULT 0"))
        if "char_count" not in columns_jobs:
            await db.execute(text("ALTER TABLE generation_jobs ADD COLUMN char_count INTEGER"))
        if "fallback_used" not in columns_jobs:
            await db.execute(text("ALTER TABLE generation_jobs ADD COLUMN fallback_used BOOLEAN DEFAULT 0"))
        if "json_repair_applied" not in columns_jobs:
            await db.execute(text("ALTER TABLE generation_jobs ADD COLUMN json_repair_applied BOOLEAN DEFAULT 0"))
        if "execution_time_ms" not in columns_jobs:
            await db.execute(text("ALTER TABLE generation_jobs ADD COLUMN execution_time_ms INTEGER"))
        if "error_trace" not in columns_jobs:
            await db.execute(text("ALTER TABLE generation_jobs ADD COLUMN error_trace TEXT"))
        if "source_name" not in columns_jobs:
            await db.execute(text("ALTER TABLE generation_jobs ADD COLUMN source_name VARCHAR"))
        if "text_hash" not in columns_jobs:
            await db.execute(text("ALTER TABLE generation_jobs ADD COLUMN text_hash VARCHAR(64)"))
        if "replace_source_id" not in columns_jobs:
            await db.execute(text("ALTER TABLE generation_jobs ADD COLUMN replace_source_id INTEGER"))
        if "depth" not in columns_jobs:
            await db.execute(text("ALTER TABLE generation_jobs ADD COLUMN depth VARCHAR(12)"))
        if "source_kind" not in columns_jobs:
            await db.execute(text("ALTER TABLE generation_jobs ADD COLUMN source_kind VARCHAR(16)"))
        if "assoc_preference" not in columns_jobs:
            await db.execute(text("ALTER TABLE generation_jobs ADD COLUMN assoc_preference VARCHAR(16)"))

        res_tel = await db.execute(text("PRAGMA table_info(ai_telemetry_logs)"))
        columns_tel = [row[1] for row in res_tel.fetchall()]
        if columns_tel and "cache_hit_tokens" not in columns_tel:
            await db.execute(text("ALTER TABLE ai_telemetry_logs ADD COLUMN cache_hit_tokens INTEGER NOT NULL DEFAULT 0"))
        if columns_tel and "cost_usd" not in columns_tel:
            await db.execute(text("ALTER TABLE ai_telemetry_logs ADD COLUMN cost_usd FLOAT NOT NULL DEFAULT 0"))
        if columns_tel and "stage" not in columns_tel:
            await db.execute(text("ALTER TABLE ai_telemetry_logs ADD COLUMN stage VARCHAR(24)"))
        if columns_tel and "paid_by" not in columns_tel:
            await db.execute(text("ALTER TABLE ai_telemetry_logs ADD COLUMN paid_by VARCHAR(8)"))

        # Свой ключ ИИ пользователя
        res_us = await db.execute(text("PRAGMA table_info(user_settings)"))
        columns_us = [row[1] for row in res_us.fetchall()]
        for col, ddl in (("ai_key_enc", "TEXT"), ("ai_base_url", "VARCHAR(200)"), ("ai_model", "VARCHAR(64)")):
            if columns_us and col not in columns_us:
                await db.execute(text(f"ALTER TABLE user_settings ADD COLUMN {col} {ddl}"))

        await db.commit()
    async with AsyncSessionLocal() as db:
        await normalize_stored_subjects(db)


def _subject_tables():
    """Таблицы, где у пользователя есть название предмета (определяются по моделям, а не списком)."""
    from app.database.models import Base
    return [t for t in Base.metadata.sorted_tables if "subject" in t.c and "user_id" in t.c]


async def normalize_stored_subjects(db: AsyncSession) -> dict:
    """Переименовывает сохранённые названия предметов в каноническую форму (graph_service.canonical_subject_text).
    Идемпотентно. Объединений нет: если каноническое имя уже занято у этого пользователя (в любой таблице), предмет
    остаётся как есть, и это пишется в лог. Возвращает {"renamed": [...], "skipped": [...]}."""
    tables = _subject_tables()
    per_user: dict[str, set[str]] = {}
    for t in tables:
        for user_id, subject in (await db.execute(select(t.c.user_id, t.c.subject).distinct())).all():
            if subject is not None and user_id is not None:
                per_user.setdefault(user_id, set()).add(subject)
    renamed, skipped = [], []
    for user_id, used in per_user.items():
        for old in sorted(used):
            new = canonical_subject_text(old) or DEFAULT_SUBJECT
            if new == old:
                continue
            if new in used:
                logger.warning("[SUBJECT-MIGRATION] пропуск: у пользователя %s предмет %r совпал бы с существующим %r", user_id, old, new)
                skipped.append((user_id, old, new))
                continue
            for t in tables:
                await db.execute(update(t).where(t.c.user_id == user_id, t.c.subject == old).values(subject=new))
            used.discard(old)
            used.add(new)
            renamed.append((user_id, old, new))
    if renamed:
        await db.commit()
    return {"renamed": renamed, "skipped": skipped}
