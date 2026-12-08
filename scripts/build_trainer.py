"""Собирает автономный офлайн-тренажёр (один HTML-файл) из колоды data/decks/<deck_id>.json.

    python scripts/build_trainer.py sudoustroystvo_2026
    → data/decks/sudoustroystvo_trainer.html  (или --out путь)

Внутри файла всё: стили, скрипт, колода. Внешних запросов нет, работает с file:// и на телефоне.
"""
import argparse
import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from app.services.deck_import import check_deck, load_deck  # noqa: E402

TEMPLATE = Path(__file__).resolve().parent / "trainer_template.html"


def build(deck: dict) -> str:
    check_deck(deck)
    data = json.dumps(deck, ensure_ascii=False, separators=(",", ":"))
    # Внутри <script> нельзя встречать "</" (закроет тег) и разрывы строк U+2028/2029.
    data = data.replace("</", "<\\/").replace("\u2028", "\\u2028").replace("\u2029", "\\u2029")
    html = TEMPLATE.read_text(encoding="utf-8")
    title = deck.get("title") or deck.get("subject") or "Тренажёр"
    title = title.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")
    return html.replace("__TITLE__", title).replace("__DECK_JSON__", data)


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description="Собрать офлайн-тренажёр из готовой колоды.")
    ap.add_argument("deck", help="id колоды из data/decks/ или путь к JSON")
    ap.add_argument("--out", help="куда записать HTML (по умолчанию data/decks/<subject>_trainer.html)")
    args = ap.parse_args(argv)
    deck = load_deck(args.deck)
    out = Path(args.out) if args.out else ROOT / "data" / "decks" / (deck["deck_id"].rsplit("_", 1)[0] + "_trainer.html")
    out.write_text(build(deck), encoding="utf-8")
    print(f"Тренажёр: {out} ({out.stat().st_size // 1024} КБ)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
