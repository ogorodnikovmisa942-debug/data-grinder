"""готовое утверждение карточки (fact) для текста урока

Revision ID: 20261211_card_fact
Revises: 20261210_study_groups
Create Date: 2026-12-11 12:00:00.000000

- cards.fact: та же мысль, что в вопросе и ответе, одним-двумя предложениями-утверждениями (поле `fact` колоды).
"""
from typing import Sequence, Union
from alembic import op
import sqlalchemy as sa

revision: str = "20261211_card_fact"
down_revision: Union[str, Sequence[str], None] = "20261210_study_groups"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def _columns(bind, table: str) -> set[str]:
    return {c["name"] for c in sa.inspect(bind).get_columns(table)}


def upgrade() -> None:
    bind = op.get_bind()
    if "cards" in set(sa.inspect(bind).get_table_names()) and "fact" not in _columns(bind, "cards"):
        op.add_column("cards", sa.Column("fact", sa.Text(), nullable=True))


def downgrade() -> None:
    bind = op.get_bind()
    if "cards" in set(sa.inspect(bind).get_table_names()) and "fact" in _columns(bind, "cards"):
        with op.batch_alter_table("cards") as batch_op:
            batch_op.drop_column("fact")
