"""дуэли: вопросы, прохождения, выключатель дразнилок

Revision ID: 20261224_duels
Revises: 20261223_notify_settings
Create Date: 2026-12-24 10:00:00.000000
"""
from typing import Sequence, Union
from alembic import op
import sqlalchemy as sa

revision: str = "20261224_duels"
down_revision: Union[str, Sequence[str], None] = "20261223_notify_settings"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    insp = sa.inspect(op.get_bind())
    tables = set(insp.get_table_names())
    if "duels" not in tables:
        op.create_table(
            "duels",
            sa.Column("id", sa.Integer(), primary_key=True),
            sa.Column("code", sa.String(length=16), nullable=False),
            sa.Column("deck_id", sa.String(length=64), nullable=False),
            sa.Column("title", sa.String(), nullable=False),
            sa.Column("questions", sa.JSON(), nullable=False),
            sa.Column("creator_id", sa.String(), nullable=False),
            sa.Column("opponent_id", sa.String(), nullable=True),
            sa.Column("rematch_of", sa.Integer(), nullable=True, unique=True),
            sa.Column("call_notified_at", sa.DateTime(), nullable=True),
            sa.Column("result_notified_at", sa.DateTime(), nullable=True),
            sa.Column("created_at", sa.DateTime(), nullable=False, server_default=sa.func.now()),
        )
        op.create_index("ix_duels_id", "duels", ["id"])
        op.create_index("ix_duels_code", "duels", ["code"], unique=True)
        op.create_index("ix_duels_creator_id", "duels", ["creator_id"])
        op.create_index("ix_duels_opponent_id", "duels", ["opponent_id"])
    if "duel_runs" not in tables:
        op.create_table(
            "duel_runs",
            sa.Column("id", sa.Integer(), primary_key=True),
            sa.Column("duel_id", sa.Integer(), sa.ForeignKey("duels.id", ondelete="CASCADE"), nullable=False),
            sa.Column("user_id", sa.String(), nullable=False),
            sa.Column("display_name", sa.String(), nullable=False),
            sa.Column("answers", sa.JSON(), nullable=False),
            sa.Column("taunts", sa.JSON(), nullable=False),
            sa.Column("question_started_at", sa.DateTime(), nullable=True),
            sa.Column("finished_at", sa.DateTime(), nullable=True),
            sa.UniqueConstraint("duel_id", "user_id", name="uq_duel_runs_duel_user"),
        )
        op.create_index("ix_duel_runs_id", "duel_runs", ["id"])
        op.create_index("ix_duel_runs_duel_id", "duel_runs", ["duel_id"])
        op.create_index("ix_duel_runs_user_id", "duel_runs", ["user_id"])
    if "duel_taunts_off" not in {c["name"] for c in insp.get_columns("user_settings")}:
        op.add_column("user_settings", sa.Column("duel_taunts_off", sa.Boolean(), nullable=True))


def downgrade() -> None:
    insp = sa.inspect(op.get_bind())
    tables = set(insp.get_table_names())
    for name in ("duel_runs", "duels"):
        if name in tables:
            op.drop_table(name)
    if "duel_taunts_off" in {c["name"] for c in insp.get_columns("user_settings")}:
        with op.batch_alter_table("user_settings") as batch:
            batch.drop_column("duel_taunts_off")
