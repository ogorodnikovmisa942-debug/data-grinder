"""Своя аналогия на карточках: изменить и удалить сразу на всех карточках темы; пометки видны в списке карточек."""
import asyncio
import uuid

from sqlalchemy import select

from app.database.models import Card
from app.database.session import AsyncSessionLocal
from test_lesson_understanding import SUBJECT, USER, _build_path, client  # noqa: F401  (client — фикстура)

H = {"X-User-Id": USER}


async def _analogies(node_id):
    async with AsyncSessionLocal() as db:
        rows = (await db.execute(select(Card).where(Card.user_id == USER, Card.node_id == node_id).order_by(Card.id))).scalars().all()
        return [(c.id, (c.user_analogy or {}).get("text"), c.is_suspended) for c in rows]


def _setup(client):
    ids = asyncio.run(_build_path())
    node = ids["luna"]
    assert client.post(f"/api/path/node/{node}/analogy", headers=H, json={"text": "Луна — как кабинка"}).status_code == 200
    cards = asyncio.run(_analogies(node))
    assert len(cards) >= 3
    return node, cards


def test_delete_analogy_clears_every_card_of_node_including_suspended(client):
    node, cards = _setup(client)
    client.post(f"/api/cards/{cards[1][0]}/reject", headers=H)          # отложенная карточка тоже несёт аналогию
    assert all(t == "Луна — как кабинка" for _, t, _ in asyncio.run(_analogies(node)))
    r = client.delete(f"/api/cards/{cards[0][0]}/analogy", headers=H)
    assert r.status_code == 200 and r.json()["analogy"] is None and r.json()["cards"] == len(cards)
    assert all(t is None for _, t, _ in asyncio.run(_analogies(node)))


def test_edit_analogy_updates_all_cards_and_post_with_client_id_is_idempotent(client):
    node, cards = _setup(client)
    r = client.put(f"/api/cards/{cards[0][0]}/analogy", headers=H, json={"text": "  Луна —  как   фонарь "})
    assert r.status_code == 200 and r.json()["analogy"]["text"] == "Луна — как фонарь" and r.json()["analogy"]["breaks"] is None
    assert all(t == "Луна — как фонарь" for _, t, _ in asyncio.run(_analogies(node)))
    assert client.put(f"/api/cards/{cards[0][0]}/analogy", headers=H, json={"text": ""}).status_code == 422
    body = {"text": "", "client_id": f"cid-analogy-{uuid.uuid4().hex}"}
    assert client.post(f"/api/cards/{cards[2][0]}/analogy", headers=H, json=body).json()["cards"] == len(cards)
    assert client.post(f"/api/cards/{cards[2][0]}/analogy", headers=H, json=body).json().get("duplicate") is True
    assert all(t is None for _, t, _ in asyncio.run(_analogies(node)))


def test_foreign_user_gets_404_and_cards_untouched(client):
    node, cards = _setup(client)
    other = {"X-User-Id": "someone_else"}
    assert client.delete(f"/api/cards/{cards[0][0]}/analogy", headers=other).status_code == 404
    assert client.put(f"/api/cards/{cards[0][0]}/analogy", headers=other, json={"text": "Чужая аналогия"}).status_code == 404
    assert all(t == "Луна — как кабинка" for _, t, _ in asyncio.run(_analogies(node)))


def test_archive_list_returns_analogy_and_marks(client):
    node, cards = _setup(client)
    client.post(f"/api/card/{cards[0][0]}/mark", headers=H, json={"mark": "star", "on": True})
    rows = {c["id"]: c for c in client.get(f"/api/data/cards?subject={SUBJECT}", headers=H).json()["cards"]}
    assert rows[cards[0][0]]["marks"] == ["star"] and rows[cards[0][0]]["user_analogy"]["text"] == "Луна — как кабинка"
