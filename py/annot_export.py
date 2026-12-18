#!/usr/bin/env python3
"""Write the reader's annotations into a real PDF.

Why
===

Annotations live in ``<cache>/annotations.jsonl`` so the reader can re-anchor them
against its word model. That is right for the reader, but it keeps the markup
trapped inside this tool: the exported PDF is what a colleague, a reviewer or
Acrobat opens.

The stored rectangles are already normalized fractions of the page, so converting
them back to PDF user space is exact: ``x * page.rect.width``. No text matching is
involved and nothing can drift.

Safety rules
============

* The source PDF is opened read-only and never modified. Output goes to a
  separate ``-annotated.pdf`` next to it.
* The output is written to a temporary sibling and renamed into place, so a crash
  cannot leave a half-written PDF where the old one used to be.
* A rect outside the page is clipped instead of failing the whole export.
* One bad annotation is reported and skipped; the rest still land.
"""
from __future__ import annotations

import argparse
import json
import os
import sys
from pathlib import Path

# Highlight colours, matching the reader's palette (RGB 0..1, stroke colour).
PALETTE = {
    "yellow": (0.96, 0.77, 0.27),
    "green": (0.43, 0.78, 0.51),
    "blue": (0.35, 0.59, 0.90),
    "pink": (0.94, 0.55, 0.71),
    "purple": (0.67, 0.55, 0.90),
}
DEFAULT_COLOR = PALETTE["yellow"]
AUTHOR = "protocol-reader"


def emit(payload: dict) -> None:
    """Write one JSON line and flush (Host reads line by line)."""
    sys.stdout.write(json.dumps(payload, ensure_ascii=False) + "\n")
    sys.stdout.flush()


def fail(message: str) -> int:
    emit({"event": "error", "message": message})
    return 1


def main(argv: list[str] | None = None) -> int:
    sys.stdout.reconfigure(encoding="utf-8")
    parser = argparse.ArgumentParser(description="Export reader annotations into a PDF copy")
    parser.add_argument("--source", required=True, help="source PDF path")
    parser.add_argument("--annotations", required=True, help="JSON file with an array of annotations")
    parser.add_argument("--out", required=True, help="destination PDF path")
    args = parser.parse_args(argv)

    try:
        import pymupdf as fitz
    except ImportError:  # pragma: no cover
        import fitz  # type: ignore

    source = Path(args.source)
    out = Path(args.out)
    if not source.exists():
        return fail(f"source PDF not found: {source}")

    try:
        payload = json.loads(Path(args.annotations).read_text(encoding="utf-8"))
    except Exception as error:  # noqa: BLE001
        return fail(f"cannot read annotations: {error}")
    items = payload if isinstance(payload, list) else payload.get("items", [])
    if not isinstance(items, list):
        items = []

    document = fitz.open(source)
    applied = 0
    skipped = 0
    try:
        for item in items:
            if not isinstance(item, dict):
                skipped += 1
                continue
            try:
                page_number = int(item.get("page") or 0)
            except (TypeError, ValueError):
                skipped += 1
                continue
            if page_number < 1 or page_number > document.page_count:
                skipped += 1
                continue
            page = document[page_number - 1]
            rect = page.rect
            width = float(rect.width)
            height = float(rect.height)
            quads = []
            for raw in item.get("rects") or []:
                if not isinstance(raw, (list, tuple)) or len(raw) != 4:
                    continue
                try:
                    x0, y0, x1, y1 = (float(value) for value in raw)
                except (TypeError, ValueError):
                    continue
                # Normalized fractions -> page user space, clipped to the page.
                box = fitz.Rect(
                    rect.x0 + max(0.0, min(1.0, min(x0, x1))) * width,
                    rect.y0 + max(0.0, min(1.0, min(y0, y1))) * height,
                    rect.x0 + max(0.0, min(1.0, max(x0, x1))) * width,
                    rect.y0 + max(0.0, min(1.0, max(y0, y1))) * height,
                )
                if box.is_empty or box.width <= 0 or box.height <= 0:
                    continue
                quads.append(box)
            if not quads:
                skipped += 1
                continue
            try:
                annot = page.add_highlight_annot(quads)
                color = PALETTE.get(str(item.get("color") or ""), DEFAULT_COLOR)
                annot.set_colors(stroke=color)
                comment = str(item.get("comment") or "").strip()
                if comment:
                    annot.set_info(content=comment, title=AUTHOR)
                else:
                    annot.set_info(title=AUTHOR)
                annot.update()
                applied += 1
            except Exception as error:  # noqa: BLE001 - one bad annotation must not lose the rest
                emit({"event": "warn", "message": f"page {page_number}: {error}"})
                skipped += 1
                continue

        out.parent.mkdir(parents=True, exist_ok=True)
        temporary = out.with_name(f".{out.name}.{os.getpid()}.tmp")
        try:
            # Full save (garbage-collect + deflate) to a temp sibling, then atomic
            # rename: the destination is never observed half-written.
            document.save(temporary, garbage=3, deflate=True)
        finally:
            document.close()
        os.replace(temporary, out)
    except Exception as error:  # noqa: BLE001
        try:
            document.close()
        except Exception:  # noqa: BLE001
            pass
        return fail(str(error))

    emit({"event": "done", "applied": applied, "skipped": skipped, "out": str(out), "bytes": out.stat().st_size})
    return 0


if __name__ == "__main__":
    sys.exit(main())
