"""настройки напоминаний: режим и час

Revision ID: 20261223_notify_settings
Revises: 20261210_study_groups
Create Date: 2026-12-23 10:00:00.000000

- user_settings.notify_mode: daily | rare | off (пусто = daily);
- user_settings.notify_hour: час по местному времени (пусто = когда человек обычно занимается).
"""
from typing import Sequence, Union
from alembic import op
import sqlalchemy as sa

revision: str = "20261223_notify_settings"
down_revision: Union[str, Sequence[str], None] = "20261210_study_groups"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None

COLUMNS = (("notify_mode", sa.String(length=8)), ("notify_hour", sa.Integer()))


def upgrade() -> None:
    have = {c["name"] for c in sa.inspect(op.get_bind()).get_columns("user_settings")}
    for name, type_ in COLUMNS:
        if name not in have:
            op.add_column("user_settings", sa.Column(name, type_, nullable=True))


def downgrade() -> None:
    have = {c["name"] for c in sa.inspect(op.get_bind()).get_columns("user_settings")}
    with op.batch_alter_table("user_settings") as batch:
        for name, _ in COLUMNS:
            if name in have:
                batch.drop_column(name)
