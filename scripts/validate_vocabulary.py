#!/usr/bin/env python3
"""Valida la integridad estructural y lingüística de data/vocabulary.json."""

from __future__ import annotations

import json
import re
import sys
from pathlib import Path

VALID_POS = {
    "verb",
    "phrasal verb",
    "noun",
    "adjective",
    "adverb",
    "connector",
    "phrase",
    "idiom",
    "preposition",
}
VALID_TAGS = {
    # Registro
    "daily",
    "spoken",
    "slang",
    "formal",
    "academic",
    # Dominio
    "work",
    "tech",
    "finance",
    "travel",
    "health",
    "social",
    "emotions",
    "legal",
    "food",
    "weather",
    "sports",
    "culture",
    # Rasgo lingüístico
    "grammar",
    "irregular-verb",
    "collocation",
    "descriptive",
    "false-friend",
}
IPA_CHARS_RE = re.compile(r"[əɪʊθðʃʒŋæɑɔɛʌˈˌːɡɹɾ]")
BOLD_GROUP_RE = re.compile(r"\*\*(.*?)\*\*")
HTML_TAG_RE = re.compile(r"<[a-zA-Z/!][^>]*>")


def validate_file(vocab_path: Path) -> list[str]:
    if not vocab_path.exists():
        return [f"No existe {vocab_path}"]

    data = json.loads(vocab_path.read_text(encoding="utf-8"))
    if not isinstance(data, list) or len(data) == 0:
        return ["data/vocabulary.json debe ser un arreglo JSON no vacío"]

    errors: list[str] = []
    seen_slugs: set[str] = set()
    seen_sids: set[str] = set()

    for idx, entry in enumerate(data):
        if not isinstance(entry, dict):
            errors.append(f"[{idx}] Entrada no es objeto")
            continue

        slug = entry.get("slug", "")
        if not slug or not re.fullmatch(r"[a-z0-9-]+", slug):
            errors.append(f"[{idx}] slug inválido: {slug!r}")
        elif slug in seen_slugs:
            errors.append(f"[{slug}] slug duplicado")
        seen_slugs.add(slug)

        if entry.get("id") != slug:
            errors.append(f"[{slug}] id {entry.get('id')!r} != slug")

        pos = entry.get("pos", "")
        if pos not in VALID_POS:
            errors.append(f"[{slug}] pos inválido: {pos!r}")

        for field in ("term", "pronunciationEs", "ipa"):
            val = entry.get(field, "")
            if not isinstance(val, str) or not val.strip():
                errors.append(f"[{slug}] campo vacío: {field}")
            elif HTML_TAG_RE.search(val):
                errors.append(f"[{slug}] HTML detectado en {field}")

        pron = entry.get("pronunciationEs", "")
        if isinstance(pron, str) and IPA_CHARS_RE.search(pron):
            errors.append(f"[{slug}] símbolo IPA prohibido en pronunciationEs: {pron!r}")

        tags = entry.get("tags", [])
        if not isinstance(tags, list) or not (1 <= len(tags) <= 4):
            errors.append(f"[{slug}] tags debe tener 1..4 elementos")
        elif any(not isinstance(t, str) or t != t.lower() for t in tags):
            errors.append(f"[{slug}] tags debe ir en minúsculas: {tags!r}")
        elif len(set(tags)) != len(tags):
            errors.append(f"[{slug}] tags duplicados en la ficha: {tags!r}")
        elif any(t not in VALID_TAGS for t in tags):
            unknown = [t for t in tags if t not in VALID_TAGS]
            errors.append(f"[{slug}] tags fuera del vocabulario cerrado: {unknown!r}")

        senses = entry.get("senses", [])
        if not isinstance(senses, list) or not senses:
            errors.append(f"[{slug}] senses vacío")
            continue

        for s_idx, s in enumerate(senses, start=1):
            sid = s.get("id", "")
            expected_sid = f"{slug}-{s_idx}"
            if sid != expected_sid:
                errors.append(f"[{slug}] sense #{s_idx} id {sid!r} != {expected_sid!r}")
            if sid in seen_sids:
                errors.append(f"[{sid}] id de sentido duplicado")
            seen_sids.add(sid)

            for field in ("meaningEs", "en", "es"):
                val = s.get(field, "")
                if not isinstance(val, str) or not val.strip():
                    errors.append(f"[{sid}] campo vacío: {field}")
                elif HTML_TAG_RE.search(val):
                    errors.append(f"[{sid}] HTML detectado en {field}")

            for field in ("en", "es"):
                val = s.get(field, "")
                if isinstance(val, str):
                    cnt = val.count("**")
                    if cnt < 2 or cnt % 2 != 0:
                        errors.append(f"[{sid}] negritas ** desbalanceadas en {field}")
                    if any(m.group(1) != m.group(1).strip() for m in BOLD_GROUP_RE.finditer(val)):
                        errors.append(f"[{sid}] espacio interno junto a ** en {field}")

            for opt in ("pattern", "note"):
                val = s.get(opt)
                if val is not None and HTML_TAG_RE.search(str(val)):
                    errors.append(f"[{sid}] HTML detectado en {opt}")

    return errors


def main() -> None:
    vocab_path = Path(sys.argv[1]) if len(sys.argv) > 1 else Path("data/vocabulary.json")
    errors = validate_file(vocab_path)
    data = json.loads(vocab_path.read_text(encoding="utf-8"))
    total_senses = sum(len(e.get("senses", [])) for e in data)
    print(f"Vocabulario: {len(data)} fichas, {total_senses} sentidos -> {len(errors)} errores")
    if errors:
        for err in errors[:30]:
            print(" -", err)
        raise SystemExit(1)


if __name__ == "__main__":
    main()
