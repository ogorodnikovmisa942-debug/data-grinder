"""урок как серия вопросов: карточки из понимания, журнал учебных событий, контекст ученика

Revision ID: 20261208_lesson_understanding
Revises: 20261109_job_assoc_pref
Create Date: 2026-12-08 12:00:00.000000

- cards.lesson_flag: на этом экране урока человек ошибся (erred) или удивился (surprised) — карточка идёт первой;
- cards.is_suspended: «не нужна» — карточка отложена, не удалена;
- cards.user_analogy: своя аналогия и где она ломается;
- learning_events: чтение экранов урока (вариант подачи, время, пропуски), ответы, правки и отказы от карточек;
- learner_contexts: зачем учит и что уже знает (один раз на предмет).
"""
from typing import Sequence, Union
from alembic import op
import sqlalchemy as sa

revision: str = "20261208_lesson_understanding"
down_revision: Union[str, Sequence[str], None] = "20261109_job_assoc_pref"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def _columns(bind, table: str) -> set[str]:
    return {c["name"] for c in sa.inspect(bind).get_columns(table)}


def _tables(bind) -> set[str]:
    return set(sa.inspect(bind).get_table_names())


def upgrade() -> None:
    bind = op.get_bind()
    if "cards" in _tables(bind):
        cols = _columns(bind, "cards")
        # Простой ADD COLUMN, без пересоздания таблицы cards (как в прежних миграциях)
        if "lesson_flag" not in cols:
            op.add_column("cards", sa.Column("lesson_flag", sa.String(length=16), nullable=True))
        if "is_suspended" not in cols:
            op.add_column("cards", sa.Column("is_suspended", sa.Boolean(), nullable=True, server_default=sa.false()))
        if "user_analogy" not in cols:
            op.add_column("cards", sa.Column("user_analogy", sa.JSON(), nullable=True))

    if "learning_events" not in _tables(bind):
        op.create_table(
            "learning_events",
            sa.Column("id", sa.Integer(), primary_key=True),
            sa.Column("user_id", sa.String(), nullable=False),
            sa.Column("subject", sa.String(), nullable=True),
            sa.Column("node_id", sa.Integer(), nullable=True),
            sa.Column("card_id", sa.Integer(), nullable=True),
            sa.Column("kind", sa.String(length=24), nullable=False),
            sa.Column("variant", sa.String(length=16), nullable=True),
            sa.Column("screen", sa.Integer(), nullable=True),
            sa.Column("duration_ms", sa.Integer(), nullable=True),
            sa.Column("words", sa.Integer(), nullable=True),
            sa.Column("payload", sa.JSON(), nullable=True),
            sa.Column("created_at", sa.DateTime(), nullable=False, server_default=sa.func.now()),
        )
        op.create_index("ix_learning_events_id", "learning_events", ["id"])
        op.create_index("ix_learning_events_user_id", "learning_events", ["user_id"])
        op.create_index("ix_learning_events_node_id", "learning_events", ["node_id"])
        op.create_index("ix_learning_events_kind_created", "learning_events", ["kind", "created_at"])

    if "learner_contexts" not in _tables(bind):
        op.create_table(
            "learner_contexts",
            sa.Column("id", sa.Integer(), primary_key=True),
            sa.Column("user_id", sa.String(), nullable=False),
            sa.Column("subject", sa.String(), nullable=False),
            sa.Column("goal", sa.Text(), nullable=True),
            sa.Column("known", sa.Text(), nullable=True),
            sa.Column("skipped", sa.Boolean(), nullable=False, server_default=sa.false()),
            sa.Column("created_at", sa.DateTime(), nullable=False, server_default=sa.func.now()),
            sa.Column("updated_at", sa.DateTime(), nullable=False, server_default=sa.func.now()),
            sa.UniqueConstraint("user_id", "subject", name="uq_learner_contexts_user_subject"),
        )
        op.create_index("ix_learner_contexts_id", "learner_contexts", ["id"])
        op.create_index("ix_learner_contexts_user_id", "learner_contexts", ["user_id"])


def downgrade() -> None:
    bind = op.get_bind()
    if "learner_contexts" in _tables(bind):
        op.drop_table("learner_contexts")
    if "learning_events" in _tables(bind):
        op.drop_table("learning_events")
    if "cards" in _tables(bind):
        cols = _columns(bind, "cards")
        drop = [c for c in ("user_analogy", "is_suspended", "lesson_flag") if c in cols]
        if drop:
            with op.batch_alter_table("cards") as batch_op:
                for c in drop:
                    batch_op.drop_column(c)
