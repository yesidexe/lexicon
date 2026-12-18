#!/usr/bin/env python3
"""Exporta data/vocabulary.json a un archivo XML limpio compatible con AlgoApp."""

from __future__ import annotations

import argparse
import html
import json
import re
from pathlib import Path
import xml.etree.ElementTree as ET


BOLD_RE = re.compile(r"\*\*(.+?)\*\*")


def markdown_bold_to_html(text: str) -> str:
    """Escapa texto plano y convierte **negrita** en <strong><em>...</em></strong>."""
    parts: list[str] = []
    last = 0
    for match in BOLD_RE.finditer(text):
        parts.append(html.escape(text[last : match.start()]))
        inner = html.escape(match.group(1))
        parts.append(f"<strong><em>{inner}</em></strong>")
        last = match.end()
    parts.append(html.escape(text[last:]))
    return "".join(parts)


def build_front_html(entry: dict) -> str:
    pron = html.escape(entry["pronunciationEs"])
    ipa = html.escape(entry.get("ipa", ""))
    ipa_part = f" <em>({ipa})</em>" if ipa else ""
    header = f"<p><strong>{pron}</strong>{ipa_part}</p>"

    senses = entry["senses"]
    if len(senses) == 1:
        body = f"<p>{markdown_bold_to_html(senses[0]['en'])}</p>"
    else:
        items = "".join(
            f"<li>{markdown_bold_to_html(s['en'])}</li>" for s in senses
        )
        body = f"<ul>{items}</ul>"
    return f"{header}\n{body}"


def build_back_html(entry: dict) -> str:
    senses = entry["senses"]
    if len(senses) == 1:
        body = f"<p>{markdown_bold_to_html(senses[0]['es'])}</p>"
    else:
        items = "".join(
            f"<li>{markdown_bold_to_html(s['es'])}</li>" for s in senses
        )
        body = f"<ul>{items}</ul>"

    notes = [s["note"] for s in senses if s.get("note")]
    if not notes:
        return body

    notes_html = "".join(
        '<p><span style="color: rgb(0, 0, 0); background-color: rgb(241, 196, 15);">'
        f"<strong>Nota:</strong> {html.escape(note)}</span></p>"
        for note in notes
    )
    return f"{body}\n{notes_html}"


def export_deck(input_path: Path, output_path: Path, deck_name: str) -> int:
    data = json.loads(input_path.read_text(encoding="utf-8"))

    deck = ET.Element("deck", {"name": deck_name})
    fields = ET.SubElement(deck, "fields")
    ET.SubElement(fields, "rich-text", {"name": "Frente", "sides": "11"})
    ET.SubElement(fields, "rich-text", {"name": "Envés", "sides": "01"})
    cards_el = ET.SubElement(deck, "cards")

    for entry in data:
        card_el = ET.SubElement(cards_el, "card")
        back_el = ET.SubElement(card_el, "rich-text", {"name": "Envés"})
        back_el.text = build_back_html(entry)
        front_el = ET.SubElement(card_el, "rich-text", {"name": "Frente"})
        front_el.text = build_front_html(entry)

    xml_bytes = ET.tostring(deck, encoding="utf-8")
    output_path.write_bytes(xml_bytes)
    return len(data)


def main() -> None:
    parser = argparse.ArgumentParser(
        description="Genera un mazo XML de AlgoApp desde data/vocabulary.json"
    )
    parser.add_argument(
        "--input",
        type=Path,
        default=Path("data/vocabulary.json"),
        help="Ruta del archivo JSON maestro",
    )
    parser.add_argument(
        "--output",
        type=Path,
        default=Path("data/lexicon-deck.xml"),
        help="Ruta del archivo XML de salida",
    )
    parser.add_argument(
        "--deck-name",
        default="Lexicon",
        help="Nombre del mazo exportado",
    )
    args = parser.parse_args()
    count = export_deck(args.input, args.output, args.deck_name)
    print(f"Exportadas {count} tarjetas limpias a {args.output}")


if __name__ == "__main__":
    main()
