#!/usr/bin/env python3
"""
Genera archivos MP3 con voz neural humana real (Microsoft Edge Neural TTS vía edge-tts,
gratis y sin API key) para todas las palabras y oraciones de data/vocabulary.json.

Salta automáticamente los archivos que ya existen para que procesar palabras nuevas
tarde solo un par de segundos.
"""

from __future__ import annotations

import argparse
import asyncio
import hashlib
import json
import re
import sys
from pathlib import Path
from typing import Any

if sys.version_info < (3, 10):
    raise SystemExit("Se requiere Python 3.10 o superior para generate_audio.py")

BOLD_RE = re.compile(r"\*\*(.+?)\*\*")
DEFAULT_VOICE = "en-US-AndrewMultilingualNeural"


def clean_markdown(text: str) -> str:
    return BOLD_RE.sub(r"\1", text).strip()


def clean_headword(term: str) -> str:
    # Limpia barras y paréntesis para lectura natural: "provide / provided that" -> "provide, provided that"
    cleaned = re.sub(r"\([^)]*\)", "", term)
    cleaned = cleaned.replace("/", ", ")
    return re.sub(r"\s+", " ", cleaned).strip()


async def synth_one(
    edge_tts_mod: Any,
    sem: asyncio.Semaphore,
    text: str,
    out_path: Path,
    voice: str,
    force: bool,
    stats: dict[str, int],
    total: int,
) -> tuple[str, bool]:
    if out_path.exists() and out_path.stat().st_size > 100 and not force:
        stats["done"] += 1
        return ("skipped", True)

    out_path.parent.mkdir(parents=True, exist_ok=True)
    tmp_path = out_path.with_suffix(".tmp.mp3")
    async with sem:
        for attempt in range(4):
            try:
                comm = edge_tts_mod.Communicate(text=text, voice=voice)
                await asyncio.wait_for(comm.save(str(tmp_path)), timeout=15.0)
                if tmp_path.exists() and tmp_path.stat().st_size > 100:
                    tmp_path.replace(out_path)
                    stats["done"] += 1
                    if stats["done"] % 50 == 0 or stats["done"] == total:
                        print(f"Progreso audio: {stats['done']}/{total}", flush=True)
                    await asyncio.sleep(0.05)
                    return ("generated", True)
            except Exception as exc:
                tmp_path.unlink(missing_ok=True)
                if attempt == 3:
                    print(f"Fallo definitivo en {out_path.name}: {exc}", flush=True)
                    stats["done"] += 1
                    return ("failed", False)
                await asyncio.sleep(1.5 * (attempt + 1))
    return ("failed", False)


def write_audio_manifest(out_dir: Path, manifest_path: Path) -> tuple[int, int, int]:
    """Limpia .tmp.mp3 huérfanos y genera public/audio-manifest.json desde disco."""
    removed_tmp = 0
    for tmp in out_dir.rglob("*.tmp.mp3"):
        tmp.unlink(missing_ok=True)
        removed_tmp += 1

    terms = sorted(
        p.stem
        for p in (out_dir / "terms").glob("*.mp3")
        if not p.name.endswith(".tmp.mp3") and p.stat().st_size > 100
    )
    senses = sorted(
        p.stem
        for p in (out_dir / "senses").glob("*.mp3")
        if not p.name.endswith(".tmp.mp3") and p.stat().st_size > 100
    )
    version = hashlib.sha256(
        json.dumps({"terms": terms, "senses": senses}, separators=(",", ":")).encode("utf-8")
    ).hexdigest()[:10]
    payload = {
        "version": version,
        "terms": terms,
        "senses": senses,
    }
    manifest_path.write_text(
        json.dumps(payload, ensure_ascii=False, separators=(",", ":")) + "\n",
        encoding="utf-8",
    )
    return len(terms), len(senses), removed_tmp


def prune_orphaned_audio(
    vocab_path: Path, out_dir: Path, manifest_path: Path, apply_delete: bool
) -> int:
    """Detecta (y opcionalmente elimina con --yes) MP3 huérfanos que ya no están en vocabulary.json."""
    entries = json.loads(vocab_path.read_text(encoding="utf-8"))
    valid_terms = {entry["slug"] for entry in entries}
    valid_senses = {
        sense["id"] for entry in entries for sense in entry.get("senses", [])
    }

    orphans: list[Path] = []
    terms_dir = out_dir / "terms"
    senses_dir = out_dir / "senses"
    if terms_dir.exists():
        for mp3 in sorted(terms_dir.glob("*.mp3")):
            if mp3.name.endswith(".tmp.mp3") or mp3.stem not in valid_terms:
                orphans.append(mp3)
    if senses_dir.exists():
        for mp3 in sorted(senses_dir.glob("*.mp3")):
            if mp3.name.endswith(".tmp.mp3") or mp3.stem not in valid_senses:
                orphans.append(mp3)

    if not orphans:
        print("No se encontraron MP3 huérfanos respecto a data/vocabulary.json.")
        return 0

    if not apply_delete:
        print(
            f"[Dry-run] Se detectaron {len(orphans)} archivo(s) huérfano(s). Ejecuta con --prune --yes para eliminarlos:"
        )
        for p in orphans[:20]:
            print(f"  - {p}")
        if len(orphans) > 20:
            print(f"  ... y {len(orphans) - 20} más.")
        return len(orphans)

    for p in orphans:
        p.unlink(missing_ok=True)
    t_count, s_count, cleaned = write_audio_manifest(out_dir, manifest_path)
    print(
        f"Poda completada: {len(orphans)} MP3 huérfano(s) eliminado(s). Manifest: {t_count} términos, {s_count} oraciones (tmp: {cleaned})."
    )
    return len(orphans)


async def run(
    vocab_path: Path,
    out_dir: Path,
    manifest_path: Path,
    voice: str,
    concurrency: int,
    force: bool,
    only_terms: bool,
    limit: int | None,
) -> None:
    import edge_tts as edge_tts_mod

    data = json.loads(vocab_path.read_text(encoding="utf-8"))
    sem = asyncio.Semaphore(concurrency)

    jobs: list[tuple[str, Path]] = []
    for entry in data:
        slug = entry["slug"]
        term_text = clean_headword(entry["term"])
        jobs.append((term_text, out_dir / "terms" / f"{slug}.mp3"))
        if not only_terms:
            for sense in entry["senses"]:
                sid = sense["id"]
                sentence_text = clean_markdown(sense["en"])
                jobs.append((sentence_text, out_dir / "senses" / f"{sid}.mp3"))

    if not force:
        pending_jobs = [
            (text, out_path)
            for text, out_path in jobs
            if not (out_path.exists() and out_path.stat().st_size > 100)
        ]
        existing_count = len(jobs) - len(pending_jobs)
    else:
        pending_jobs = jobs
        existing_count = 0

    if limit is not None and limit >= 0:
        pending_jobs = pending_jobs[:limit]

    stats = {"done": 0}
    total = len(pending_jobs)
    print(
        f"Pendientes a generar ahora: {total} (ya existentes: {existing_count})",
        flush=True,
    )
    tasks = [
        synth_one(edge_tts_mod, sem, text, out_path, voice, force, stats, total)
        for text, out_path in pending_jobs
    ]

    results = await asyncio.gather(*tasks)
    generated = sum(1 for status, _ in results if status == "generated")
    skipped = sum(1 for status, _ in results if status == "skipped") + existing_count
    failed = sum(1 for status, _ in results if status == "failed")
    print(
        f"Audio listo -> generados: {generated}, existentes saltados: {skipped}, fallidos: {failed}"
    )
    t_count, s_count, cleaned = write_audio_manifest(out_dir, manifest_path)
    print(
        f"Manifest actualizado ({manifest_path}): {t_count} términos, {s_count} oraciones (tmp limpiados: {cleaned})"
    )
    if failed:
        raise SystemExit(1)


def main() -> None:
    parser = argparse.ArgumentParser(
        description="Genera MP3 neurales para palabras y oraciones desde data/vocabulary.json"
    )
    parser.add_argument(
        "--vocab",
        type=Path,
        default=Path("data/vocabulary.json"),
        help="Ruta del archivo vocabulary.json",
    )
    parser.add_argument(
        "--out",
        type=Path,
        default=Path("public/audio"),
        help="Carpeta destino de MP3",
    )
    parser.add_argument(
        "--manifest",
        type=Path,
        default=Path("public/audio-manifest.json"),
        help="Archivo JSON de índice estático para evitar peticiones HEAD 404",
    )
    parser.add_argument(
        "--manifest-only",
        action="store_true",
        help="Solo regenera public/audio-manifest.json y limpia .tmp.mp3 sin conectarse a TTS",
    )
    parser.add_argument(
        "--voice",
        default=DEFAULT_VOICE,
        help="Voz neural de edge-tts",
    )
    parser.add_argument(
        "--concurrency",
        type=int,
        default=3,
        help="Peticiones simultáneas",
    )
    parser.add_argument(
        "--force",
        action="store_true",
        help="Regenera incluso los archivos que ya existen",
    )
    parser.add_argument(
        "--only-terms",
        action="store_true",
        help="Genera únicamente MP3 de palabras/términos principales",
    )
    parser.add_argument(
        "--limit",
        type=int,
        default=None,
        help="Máximo de archivos faltantes a generar en esta ejecución",
    )
    parser.add_argument(
        "--prune",
        action="store_true",
        help="Lista MP3 huérfanos que ya no existen en vocabulary.json (requiere --yes para borrar)",
    )
    parser.add_argument(
        "--yes",
        action="store_true",
        help="Confirma la eliminación física cuando se usa --prune",
    )
    args = parser.parse_args()
    if args.prune:
        prune_orphaned_audio(args.vocab, args.out, args.manifest, args.yes)
        return
    if args.manifest_only:
        t_count, s_count, cleaned = write_audio_manifest(args.out, args.manifest)
        print(
            f"Manifest actualizado ({args.manifest}): {t_count} términos, {s_count} oraciones (tmp limpiados: {cleaned})"
        )
        return
    asyncio.run(
        run(
            args.vocab,
            args.out,
            args.manifest,
            args.voice,
            args.concurrency,
            args.force,
            args.only_terms,
            args.limit,
        )
    )


if __name__ == "__main__":
    main()
