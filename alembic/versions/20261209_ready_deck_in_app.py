"""готовая колода в приложении: «⚡ изменилось», план и билеты из колоды, идемпотентность записей с телефона

Revision ID: 20261209_ready_deck_in_app
Revises: 20261208_lesson_understanding
Create Date: 2026-12-09 10:00:00.000000

- cards.change_id: карточка про изменение законодательства (id изменения из колоды);
- exam_plans.deck_meta: план по дням и список изменений готовой колоды;
- exam_tickets.changes: какие изменения затрагивают билет;
- client_requests: id запросов с телефона (предтест, прохождение урока, события урока): повтор не пишется дважды.
"""
from typing import Sequence, Union
from alembic import op
import sqlalchemy as sa

revision: str = "20261209_ready_deck_in_app"
down_revision: Union[str, Sequence[str], None] = "20261208_lesson_understanding"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def _columns(bind, table: str) -> set[str]:
    return {c["name"] for c in sa.inspect(bind).get_columns(table)}


def _tables(bind) -> set[str]:
    return set(sa.inspect(bind).get_table_names())


def upgrade() -> None:
    bind = op.get_bind()
    tables = _tables(bind)
    if "cards" in tables and "change_id" not in _columns(bind, "cards"):
        op.add_column("cards", sa.Column("change_id", sa.String(length=40), nullable=True))
        op.create_index("ix_cards_change_id", "cards", ["change_id"])
    if "exam_plans" in tables and "deck_meta" not in _columns(bind, "exam_plans"):
        op.add_column("exam_plans", sa.Column("deck_meta", sa.JSON(), nullable=True))
    if "exam_tickets" in tables and "changes" not in _columns(bind, "exam_tickets"):
        op.add_column("exam_tickets", sa.Column("changes", sa.JSON(), nullable=True))
    if "client_requests" not in tables:
        op.create_table(
            "client_requests",
            sa.Column("id", sa.Integer(), primary_key=True),
            sa.Column("user_id", sa.String(), nullable=False),
            sa.Column("client_id", sa.String(length=64), nullable=False),
            sa.Column("kind", sa.String(length=24), nullable=True),
            sa.Column("created_at", sa.DateTime(), nullable=False, server_default=sa.func.now()),
            sa.UniqueConstraint("user_id", "client_id", name="uq_client_requests_user_client"),
        )
        op.create_index("ix_client_requests_id", "client_requests", ["id"])
        op.create_index("ix_client_requests_user_id", "client_requests", ["user_id"])
        op.create_index("ix_client_requests_created_at", "client_requests", ["created_at"])


def downgrade() -> None:
    bind = op.get_bind()
    tables = _tables(bind)
    if "client_requests" in tables:
        op.drop_table("client_requests")
    for table, col in (("exam_tickets", "changes"), ("exam_plans", "deck_meta"), ("cards", "change_id")):
        if table in tables and col in _columns(bind, table):
            if table == "cards":
                op.drop_index("ix_cards_change_id", table_name="cards")
            with op.batch_alter_table(table) as batch_op:
                batch_op.drop_column(col)
