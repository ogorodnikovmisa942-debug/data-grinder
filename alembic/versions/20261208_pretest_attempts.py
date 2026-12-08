"""предтест: журнал ответов (pretest_attempts), вопросы темы (knowledge_nodes.pretest) и флаг гиперкоррекции карточки (cards.hypercorrection)

Revision ID: 20261208_pretest_attempts
Revises: 20261109_job_assoc_pref
Create Date: 2026-12-08 12:00:00.000000

Ответ до урока хранится целиком (догадка, вариант, уверенность, время): по нему видно, какие вопросы слишком очевидны.
Уверенная ошибка помечает связанные карточки темы: их первое повторение назначается чуть раньше.
"""
from typing import Sequence, Union
from alembic import op
import sqlalchemy as sa

revision: str = "20261208_pretest_attempts"
down_revision: Union[str, Sequence[str], None] = "20261109_job_assoc_pref"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def _columns(bind, table: str) -> set[str]:
    return {c["name"] for c in sa.inspect(bind).get_columns(table)}


def upgrade() -> None:
    bind = op.get_bind()
    tables = set(sa.inspect(bind).get_table_names())
    if "pretest_attempts" not in tables:
        op.create_table(
            "pretest_attempts",
            sa.Column("id", sa.Integer(), primary_key=True),
            sa.Column("user_id", sa.String(), nullable=False),
            sa.Column("node_id", sa.Integer(), sa.ForeignKey("knowledge_nodes.id", ondelete="CASCADE"), nullable=True),
            sa.Column("question_id", sa.String(length=40), nullable=False),
            sa.Column("kind", sa.String(length=12), nullable=False),
            sa.Column("guess", sa.Text(), nullable=True),
            sa.Column("choice", sa.JSON(), nullable=True),
            sa.Column("correct", sa.Boolean(), nullable=False),
            sa.Column("confidence", sa.String(length=8), nullable=True),
            sa.Column("time_ms", sa.Integer(), nullable=True),
            sa.Column("created_at", sa.DateTime(), nullable=False),
        )
        op.create_index("ix_pretest_attempts_id", "pretest_attempts", ["id"])
        op.create_index("ix_pretest_attempts_user_id", "pretest_attempts", ["user_id"])
        op.create_index("ix_pretest_attempts_node_id", "pretest_attempts", ["node_id"])
        op.create_index("ix_pretest_attempts_question_id", "pretest_attempts", ["question_id"])
        op.create_index("ix_pretest_attempts_user_node", "pretest_attempts", ["user_id", "node_id"])
    if "knowledge_nodes" in tables and "pretest" not in _columns(bind, "knowledge_nodes"):
        op.add_column("knowledge_nodes", sa.Column("pretest", sa.JSON(), nullable=True))
    if "cards" in tables and "hypercorrection" not in _columns(bind, "cards"):
        op.add_column("cards", sa.Column("hypercorrection", sa.Boolean(), nullable=True))


def downgrade() -> None:
    bind = op.get_bind()
    tables = set(sa.inspect(bind).get_table_names())
    if "cards" in tables and "hypercorrection" in _columns(bind, "cards"):
        with op.batch_alter_table("cards") as batch_op:
            batch_op.drop_column("hypercorrection")
    if "knowledge_nodes" in tables and "pretest" in _columns(bind, "knowledge_nodes"):
        with op.batch_alter_table("knowledge_nodes") as batch_op:
            batch_op.drop_column("pretest")
    if "pretest_attempts" in tables:
        op.drop_table("pretest_attempts")
