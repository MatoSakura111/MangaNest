#!/usr/bin/env python3
"""Incremental JPEG -> WebP sidecar converter for prebaked cover images.

Defaults to --dry-run. Pass --apply to write .webp files next to .jpg files
without modifying or deleting any source JPEG.
"""

from __future__ import annotations

import argparse
import sys
from pathlib import Path

DEFAULT_COVERS_DIR = (
    Path(__file__).resolve().parent.parent / "webapp" / "dist" / "prebaked" / "covers"
)
JPEG_EXTS = {".jpg", ".jpeg"}


def iter_jpegs(root: Path) -> list[Path]:
    """Return sorted JPEG files directly inside or beneath root."""
    return sorted(
        p for p in root.rglob("*") if p.is_file() and p.suffix.lower() in JPEG_EXTS
    )


def needs_convert(src: Path, dst: Path) -> bool:
    """True when dst is absent or older than src."""
    if not dst.exists():
        return True
    return dst.stat().st_mtime < src.stat().st_mtime


def fmt_mb(num_bytes: int) -> str:
    return f"{num_bytes / (1024 * 1024):.2f} MB"


def load_pillow():
    """Import Pillow lazily so --dry-run works even without it installed."""
    try:
        from PIL import Image
    except ImportError:
        print(
            "Pillow is required to encode WebP. Install it with:\n"
            "  python -m pip install pillow",
            file=sys.stderr,
        )
        return None
    return Image


def convert_one(image_mod, src: Path, dst: Path, quality: int) -> tuple[int, int]:
    """Write src to dst as WebP via a sibling temp file; never touch src."""
    tmp = dst.with_name(f"{dst.name}.tmp")
    try:
        with image_mod.open(src) as img:
            if img.mode not in ("RGB", "RGBA"):
                img = img.convert("RGB")
            img.save(tmp, format="WEBP", quality=quality, method=4)
        tmp.replace(dst)
    except Exception:
        if tmp.exists():
            tmp.unlink()
        raise
    return src.stat().st_size, dst.stat().st_size


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Convert cover JPEGs to sidecar WebP files without deleting JPEGs."
    )
    parser.add_argument(
        "--dir",
        type=Path,
        default=DEFAULT_COVERS_DIR,
        help=f"Covers directory to scan (default: {DEFAULT_COVERS_DIR})",
    )
    parser.add_argument(
        "--quality",
        type=int,
        default=80,
        help="WebP encoding quality 1..100 (default: 80)",
    )
    parser.add_argument(
        "--limit",
        type=int,
        default=None,
        help="Maximum number of files to convert in this run (default: unlimited)",
    )
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument(
        "--dry-run",
        action="store_true",
        help="Report counts and sizes without writing files (default)",
    )
    mode.add_argument(
        "--apply",
        action="store_true",
        help="Write .webp sidecars next to source .jpg files",
    )
    args = parser.parse_args(argv)
    if not (1 <= args.quality <= 100):
        parser.error("--quality must be between 1 and 100")
    if args.limit is not None and args.limit < 0:
        parser.error("--limit must be >= 0")
    return args


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv)
    root: Path = args.dir
    if not root.is_dir():
        print(f"Directory not found: {root}", file=sys.stderr)
        return 1

    jpegs = iter_jpegs(root)
    total_bytes = sum(p.stat().st_size for p in jpegs)
    pending: list[tuple[Path, Path]] = []
    skipped = 0
    for src in jpegs:
        dst = src.with_suffix(".webp")
        if needs_convert(src, dst):
            pending.append((src, dst))
        else:
            skipped += 1

    batch = pending[: args.limit] if args.limit is not None else pending
    batch_bytes = sum(src.stat().st_size for src, _ in batch)

    mode_label = "apply" if args.apply else "dry-run"
    print(f"Mode: {mode_label}")
    print(f"Dir: {root}")
    print(f"Quality: {args.quality}")
    print(f"Total JPEGs: {len(jpegs)} ({fmt_mb(total_bytes)})")
    print(f"Skipped (up-to-date .webp): {skipped}")
    print(f"Pending: {len(pending)} | Selected: {len(batch)} ({fmt_mb(batch_bytes)})")

    if not args.apply:
        print("Dry-run only; no files written. Pass --apply to generate .webp sidecars.")
        return 0

    if not batch:
        print("Nothing to convert.")
        return 0

    image_mod = load_pillow()
    if image_mod is None:
        return 1

    converted = 0
    failed = 0
    in_bytes = 0
    out_bytes = 0
    for src, dst in batch:
        try:
            src_sz, dst_sz = convert_one(image_mod, src, dst, args.quality)
            converted += 1
            in_bytes += src_sz
            out_bytes += dst_sz
        except Exception as exc:
            failed += 1
            print(f"FAIL {src}: {exc}", file=sys.stderr)

    pct = (1.0 - out_bytes / in_bytes) * 100.0 if in_bytes else 0.0
    print(
        f"Converted: {converted} | Failed: {failed} | "
        f"Size: {fmt_mb(in_bytes)} -> {fmt_mb(out_bytes)} ({pct:.1f}% smaller)"
    )
    return 1 if failed else 0


if __name__ == "__main__":
    raise SystemExit(main())
