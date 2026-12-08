"""учебные группы с накопительным рейтингом

Revision ID: 20261210_study_groups
Revises: 20261209_any_deck_marks
Create Date: 2026-12-10 10:00:00.000000

- study_groups: группа (код-приглашение, предмет, необязательная готовая колода);
- study_group_members: участники (имя, когда вошёл и вышел).
"""
from typing import Sequence, Union
from alembic import op
import sqlalchemy as sa

revision: str = "20261210_study_groups"
down_revision: Union[str, Sequence[str], None] = "20261209_any_deck_marks"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    tables = set(sa.inspect(op.get_bind()).get_table_names())
    if "study_groups" not in tables:
        op.create_table(
            "study_groups",
            sa.Column("id", sa.Integer(), primary_key=True),
            sa.Column("code", sa.String(length=16), nullable=False),
            sa.Column("subject", sa.String(), nullable=False),
            sa.Column("deck_id", sa.String(length=64), nullable=True),
            sa.Column("title", sa.String(), nullable=False),
            sa.Column("owner_user_id", sa.String(), nullable=False),
            sa.Column("created_at", sa.DateTime(), nullable=False, server_default=sa.func.now()),
        )
        op.create_index("ix_study_groups_id", "study_groups", ["id"])
        op.create_index("ix_study_groups_code", "study_groups", ["code"], unique=True)
        op.create_index("ix_study_groups_subject", "study_groups", ["subject"])
        op.create_index("ix_study_groups_owner_user_id", "study_groups", ["owner_user_id"])
    if "study_group_members" not in tables:
        op.create_table(
            "study_group_members",
            sa.Column("id", sa.Integer(), primary_key=True),
            sa.Column("group_id", sa.Integer(), sa.ForeignKey("study_groups.id", ondelete="CASCADE"), nullable=False),
            sa.Column("user_id", sa.String(), nullable=False),
            sa.Column("display_name", sa.String(), nullable=False),
            sa.Column("joined_at", sa.DateTime(), nullable=False, server_default=sa.func.now()),
            sa.Column("left_at", sa.DateTime(), nullable=True),
            sa.UniqueConstraint("group_id", "user_id", name="uq_study_group_members_group_user"),
        )
        op.create_index("ix_study_group_members_id", "study_group_members", ["id"])
        op.create_index("ix_study_group_members_group_id", "study_group_members", ["group_id"])
        op.create_index("ix_study_group_members_user_id", "study_group_members", ["user_id"])


def downgrade() -> None:
    tables = set(sa.inspect(op.get_bind()).get_table_names())
    if "study_group_members" in tables:
        op.drop_table("study_group_members")
    if "study_groups" in tables:
        op.drop_table("study_groups")
