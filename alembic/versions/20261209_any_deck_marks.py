"""пометки «⚡ изменилось» и «★ важно» на карточках и билетах любой колоды

Revision ID: 20261209_any_deck_marks
Revises: 20261209_ready_deck_in_app
Create Date: 2026-12-09 14:00:00.000000

- cards.marks: список пометок пользователя («flash», «star»);
- exam_tickets.marks: то же для билетов.
Прежние cards.change_id и exam_tickets.changes остаются и считаются пометкой «flash».
"""
from typing import Sequence, Union
from alembic import op
import sqlalchemy as sa

revision: str = "20261209_any_deck_marks"
down_revision: Union[str, Sequence[str], None] = "20261209_ready_deck_in_app"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def _columns(bind, table: str) -> set[str]:
    return {c["name"] for c in sa.inspect(bind).get_columns(table)}


def upgrade() -> None:
    bind = op.get_bind()
    tables = set(sa.inspect(bind).get_table_names())
    for table in ("cards", "exam_tickets"):
        if table in tables and "marks" not in _columns(bind, table):
            op.add_column(table, sa.Column("marks", sa.JSON(), nullable=True))


def downgrade() -> None:
    bind = op.get_bind()
    tables = set(sa.inspect(bind).get_table_names())
    for table in ("cards", "exam_tickets"):
        if table in tables and "marks" in _columns(bind, table):
            with op.batch_alter_table(table) as batch_op:
                batch_op.drop_column("marks")
