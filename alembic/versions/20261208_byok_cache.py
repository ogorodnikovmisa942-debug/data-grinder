"""свой ключ ИИ пользователя, этап и плательщик в телеметрии, кэш нарезки

Revision ID: 20261208_byok_cache
Revises: 20261208_pretest_attempts
Create Date: 2026-12-08 12:00:00.000000
"""
from typing import Sequence, Union
from alembic import op
import sqlalchemy as sa

revision: str = "20261208_byok_cache"
down_revision: Union[str, Sequence[str], None] = "20261208_pretest_attempts"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None

_USER_COLS = (("ai_key_enc", sa.Text()), ("ai_base_url", sa.String(length=200)), ("ai_model", sa.String(length=64)))
_TEL_COLS = (("stage", sa.String(length=24)), ("paid_by", sa.String(length=8)))


def _tables(bind) -> set[str]:
    return set(sa.inspect(bind).get_table_names())


def _columns(bind, table: str) -> set[str]:
    return {c["name"] for c in sa.inspect(bind).get_columns(table)}


def upgrade() -> None:
    bind = op.get_bind()
    tables = _tables(bind)
    for table, cols in (("user_settings", _USER_COLS), ("ai_telemetry_logs", _TEL_COLS)):
        if table not in tables:
            continue
        have = _columns(bind, table)
        with op.batch_alter_table(table) as batch_op:
            for name, type_ in cols:
                if name not in have:
                    batch_op.add_column(sa.Column(name, type_, nullable=True))
    if "path_cache" not in tables:
        op.create_table(
            "path_cache",
            sa.Column("id", sa.Integer(), primary_key=True, autoincrement=True),
            sa.Column("cache_key", sa.String(length=64), nullable=False),
            sa.Column("text_hash", sa.String(length=64), nullable=False),
            sa.Column("owner_user_id", sa.String(length=64), nullable=False),
            sa.Column("result_z", sa.LargeBinary(), nullable=False),
            sa.Column("cards_count", sa.Integer(), nullable=False, server_default="0"),
            sa.Column("cost_usd", sa.Float(), nullable=False, server_default="0"),
            sa.Column("hits", sa.Integer(), nullable=False, server_default="0"),
            sa.Column("created_at", sa.DateTime(), nullable=False, server_default=sa.func.now()),
            sa.Column("last_hit_at", sa.DateTime(), nullable=True),
        )
        op.create_index("ix_path_cache_id", "path_cache", ["id"])
        op.create_index("ix_path_cache_cache_key", "path_cache", ["cache_key"], unique=True)
        op.create_index("ix_path_cache_text_hash", "path_cache", ["text_hash"])
        op.create_index("ix_path_cache_owner_user_id", "path_cache", ["owner_user_id"])


def downgrade() -> None:
    bind = op.get_bind()
    tables = _tables(bind)
    if "path_cache" in tables:
        op.drop_table("path_cache")
    for table, cols in (("user_settings", _USER_COLS), ("ai_telemetry_logs", _TEL_COLS)):
        if table not in tables:
            continue
        have = _columns(bind, table)
        with op.batch_alter_table(table) as batch_op:
            for name, _ in cols:
                if name in have:
                    batch_op.drop_column(name)
