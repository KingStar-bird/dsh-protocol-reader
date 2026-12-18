#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Page-anchored document model for the DSH protocol reader.

One extraction pass turns a PDF into the model every other feature reads:

    <cache>/
        doc.json                 document identity, page sizes, outline, stats
        pages/pNNNN.json         words (normalized boxes) + blocks (paragraphs)
        pages_clean/pNNNN.txt    body text only (headers/footers/page numbers dropped)
        pages_raw/pNNNN.txt      text layer exactly as extracted (audit baseline)
        img/pNNNN-<dpi>.png      lazily rendered page image, cached per dpi
        build-report.json        what was dropped and why, plus spot checks

Design rules that matter downstream (see docs/PLAN.md §4.1):

* **Normalized geometry.** Every box is stored as fractions of the page width
  and height, so zoom, DPI changes and other renderers never invalidate it.
* **Words are the anchor unit.** A highlight is a word range on one page plus a
  quote for validation; that is stable where pixel coordinates are not.
* **Blocks are the translation/al/alignment unit.** A block is one paragraph
  from the PDF's own text blocks, with de-hyphenated text for translation and
  the original text kept for display.
* **Headers, footers and line numbers are detected, not hard-coded.** A line in
  the top/bottom margin whose "signature" (digits collapsed) repeats across a
  large share of pages is a running header/footer; a bare number in the margin
  is a page number. Nothing here knows about a specific standard.

Usage:
    python docmodel.py build  <pdf> --cache <dir> [--force] [--max-pages N]
    python docmodel.py render <cache> <page> --dpi 144 --out <png>
    python docmodel.py info   <cache>

`build` prints one JSON line per progress event on stdout, so the Host can
stream progress to the UI without a second protocol.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import math
import re
import sys
import time
from pathlib import Path

# The Host reads this process's stdout as UTF-8 JSON lines. On Windows the default
# is the console code page (often GBK), which corrupts any event carrying a
# non-ASCII path or message and makes the Host's line parser fail.
if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8")
if hasattr(sys.stderr, "reconfigure"):
    sys.stderr.reconfigure(encoding="utf-8")

SCHEMA = 1
EXTRACT_VERSION = "docmodel/1"

# Wingdings/Symbol glyphs that FrameMaker-era tools leak into the text layer.
GLYPHS = {
    "\uf06c": "•",
    "\uf09f": "•",
    "\uf0b7": "•",
    "\uf0a7": "•",
    "\uf0d8": "•",
    "\uf0e0": "→",
    "\u00ad": "",
    "\u00a0": " ",
    "\u200b": "",
    "\ufeff": "",
}


def log(event: dict) -> None:
    sys.stdout.write(json.dumps(event, ensure_ascii=False) + "\n")
    sys.stdout.flush()


def die(message: str) -> "NoReturn":  # type: ignore[name-defined]
    log({"event": "error", "message": message})
    raise SystemExit(1)


def norm_text(text: str) -> str:
    for src, dst in GLYPHS.items():
        text = text.replace(src, dst)
    return re.sub(r"\s+", " ", text).strip()


def join_lines(lines: list[str]) -> str:
    """Join PDF lines into one paragraph, merging hyphenated line breaks.

    `limita-` + `tion` becomes `limitation`, while a real compound such as
    `Send-Queue-` + `Drain` keeps its hyphen because the fragment before the
    dash already contains one.
    """
    out = ""
    for raw in lines:
        line = raw.rstrip()
        if not line:
            continue
        if not out:
            out = line
            continue
        if out.endswith("-") and len(out) > 2 and out[-2].isalnum() and line[:1].islower():
            tail = re.search(r"(\S+)-$", out)
            if tail and "-" in tail.group(1):
                out = out + line
            else:
                out = out[:-1] + line
        else:
            out = f"{out} {line}"
    return out


def signature(text: str) -> str:
    """Cross-page identity of a running header/footer line: digits and ids collapsed."""
    low = norm_text(text).lower()
    low = re.sub(r"\d+", "#", low)
    low = re.sub(r"[^a-z#\u4e00-\u9fff]+", " ", low)
    return re.sub(r"\s+", " ", low).strip()


def round_box(x0: float, y0: float, x1: float, y1: float, w: float, h: float) -> list[float]:
    return [
        round(max(0.0, min(1.0, x0 / w)), 5),
        round(max(0.0, min(1.0, y0 / h)), 5),
        round(max(0.0, min(1.0, x1 / w)), 5),
        round(max(0.0, min(1.0, y1 / h)), 5),
    ]


def sha256_of(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1 << 20), b""):
            digest.update(chunk)
    return digest.hexdigest()


def margin_bands(height: float) -> tuple[float, float]:
    return 0.085 * height, 0.925 * height


def zone_lines(words: list[tuple], height: float) -> list[dict]:
    """Group margin words into lines (by rounded baseline) with a signature."""
    top, bottom = margin_bands(height)
    picked = [w for w in words if w[1] < top or w[3] > bottom]
    lines: list[dict] = []
    for w in sorted(picked, key=lambda item: (round(item[1] / 3.0), item[0])):
        key = round(w[1] / 3.0)
        if lines and lines[-1]["key"] == key:
            lines[-1]["words"].append(w)
        else:
            lines.append({"key": key, "words": [w]})
    out = []
    for line in lines:
        text = " ".join(w[4] for w in line["words"])
        out.append({
            "y0": min(w[1] for w in line["words"]),
            "y1": max(w[3] for w in line["words"]),
            "text": text,
            "signature": signature(text),
            "digits_only": bool(re.fullmatch(r"[\divxlcIVXLC\s\-–—.|]+", norm_text(text))) and bool(re.search(r"\d", text)),
        })
    return out


def dict_lines(page) -> list[dict]:
    """The page's text lines as the block pass sees them (bbox + text + font facts)."""
    out = []
    for block in page.get_text("dict").get("blocks", []):
        if block.get("type") != 0:
            continue
        for line in block.get("lines", []):
            spans = line.get("spans", [])
            text = "".join(span.get("text", "") for span in spans)
            if not text.strip():
                continue
            x0, y0, x1, y1 = line.get("bbox", (0, 0, 0, 0))
            out.append({
                "x0": x0, "y0": y0, "x1": x1, "y1": y1, "text": text,
                "size": max((span.get("size", 0.0) for span in spans), default=0.0),
                "flags": max((span.get("flags", 0) for span in spans), default=0),
            })
    return out


def detect_drop_signatures(doc, pages: int, sample_limit: int = 400) -> dict:
    """Count running header/footer signatures across sampled pages.

    Signatures are computed on **dict lines** — the same segmentation the block
    pass consumes — so a header split into several text objects on one baseline
    is still recognised, and a header merged into one line is too.
    """
    counts: dict[str, int] = {}
    seen = 0
    step = max(1, math.ceil(pages / sample_limit))
    for index in range(0, pages, step):
        page = doc[index]
        height = page.rect.height or 1.0
        for line in dict_lines(page):
            if not (line["y0"] < margin_bands(height)[0] or line["y1"] > margin_bands(height)[1]):
                continue
            sig = signature(line["text"])
            if not sig or len(sig) < 2:
                continue
            counts[sig] = counts.get(sig, 0) + 1
        seen += 1
    # Running headers differ per chapter, so a signature usually appears on a
    # minority of sampled pages; 10% is low enough to catch per-chapter headers
    # and high enough that unique margin text (a stray footnote) survives.
    threshold = max(3, int(0.10 * seen))
    return {"counts": counts, "threshold": threshold, "sampled": seen, "step": step}


def dropped_signatures(scan: dict, pages: int) -> set[str]:
    """Signatures frequent enough to be running headers/footers."""
    counts = scan["counts"]
    threshold = scan["threshold"]
    return {sig for sig, count in counts.items() if count >= threshold}


def is_margin_line(y0: float, y1: float, text: str, height: float, drop: set[str]) -> bool:
    """Whether a header/footer line should be dropped.

    A line is furniture when it overlaps the top or bottom margin band **and** it
    is a bare number, a repeated running-header signature, a fragment of one, or
    very short. The band test uses either edge so a line straddling the boundary
    still counts — that is exactly the shape of the running headers in real
    standards. Fragment matching matters because some generators split a running
    header into several text objects on one baseline.
    """
    top, bottom = margin_bands(height)
    if not (y0 < top or y1 > bottom):
        return False
    clean = norm_text(text)
    if not clean:
        return True
    if re.search(r"\d", clean) and re.fullmatch(r"[\divxlcIVXLC\s\-–—.|]+", clean):
        return True
    sig = signature(clean)
    if sig and sig in drop:
        return True
    if sig:
        for known in drop:
            if len(known) < 6 or len(sig) < 6:
                continue
            if sig in known or known in sig:
                return True
    return len(clean) <= 3


def is_side_number(text: str, x0: float, x1: float, width: float) -> bool:
    """Bare line numbers set in a page's outer margin (left or right gutter)."""
    clean = norm_text(text)
    if not clean or not re.fullmatch(r"\d{1,4}", clean):
        return False
    return x1 <= 0.075 * width or x0 >= 0.935 * width


def extract_page(page, number: int, drop: set[str], body_size: float, state: dict,
                 chapter: str | None, page_section: str | None) -> dict:
    width = page.rect.width or 1.0
    height = page.rect.height or 1.0
    raw_words = page.get_text("words")
    lines = dict_lines(page)

    # One drop decision per text line, used for both the word stream and the
    # block text so the two can never disagree about what the body is.
    dropped_boxes: list[tuple[float, float, float, float]] = []
    for line in lines:
        line["drop"] = is_margin_line(line["y0"], line["y1"], line["text"], height, drop) or is_side_number(
            line["text"], line["x0"], line["x1"], width)
        if line["drop"]:
            dropped_boxes.append((line["x0"], line["y0"], line["x1"], line["y1"]))

    def in_dropped_line(x0: float, y0: float, x1: float, y1: float) -> bool:
        cx = (x0 + x1) / 2
        cy = (y0 + y1) / 2
        for bx0, by0, bx1, by1 in dropped_boxes:
            if bx0 - 2 <= cx <= bx1 + 2 and by0 - 2 <= cy <= by1 + 2:
                return True
        return False

    words: list[dict] = []
    dropped = 0
    side = 0.075 * width
    right = 0.935 * width
    for w in raw_words:
        text = norm_text(w[4])
        if not text:
            continue
        if in_dropped_line(w[0], w[1], w[2], w[3]) or is_side_number(w[4], w[0], w[2], width):
            dropped += 1
            continue
        words.append({
            "i": len(words),
            "t": text,
            "b": round_box(w[0], w[1], w[2], w[3], width, height),
        })
    words.sort(key=lambda item: (round(item["b"][1], 3), item["b"][0]))
    for index, word in enumerate(words):
        word["i"] = index

    blocks: list[dict] = []
    for block in page.get_text("dict").get("blocks", []):
        if block.get("type") != 0:
            continue
        bx0, by0, bx1, by1 = block.get("bbox", (0, 0, 0, 0))
        kept: list[str] = []
        font_sizes: list[float] = []
        flags = 0
        runs: list[dict] = []
        for line in block.get("lines", []):
            spans = line.get("spans", [])
            text = "".join(span.get("text", "") for span in spans)
            if not text.strip():
                continue
            x0, y0, x1, y1 = line.get("bbox", (0, 0, 0, 0))
            if is_margin_line(y0, y1, text, height, drop) or is_side_number(text, x0, x1, width):
                continue
            kept.append(text)
            for span in spans:
                size = span.get("size", 0.0)
                span_bold = 1 if (span.get("flags", 0) & 16) else 0
                font_sizes.append(size)
                flags = max(flags, span.get("flags", 0))
                span_text = span.get("text", "")
                if span_text == "":
                    continue
                # Merge adjacent spans of the same style: a run list is what lets
                # later stages separate a bold glossary term from its definition
                # inside one paragraph-level block.
                if runs and runs[-1]["b"] == span_bold and abs(runs[-1]["s"] - round(size, 1)) < 0.15:
                    runs[-1]["t"] += span_text
                else:
                    runs.append({"t": span_text, "b": span_bold, "s": round(size, 1)})
        if not kept:
            continue
        text = join_lines(kept)
        clean = norm_text(text)
        if not clean or len(clean) < 1:
            continue
        biggest = max(font_sizes) if font_sizes else 0.0
        bold = bool(flags & 16)
        ratio = biggest / body_size if body_size else 1.0
        numbered = bool(SECTION_RE.match(clean)) or bool(CHAPTER_RE.match(clean))
        # Real standards mix numbered headings at body size (bold) with larger
        # unnumbered titles, so either signal alone can mark a heading.
        heading = (numbered and (bold or ratio >= 1.03)) or ratio >= 1.18 or (bold and ratio >= 1.08)
        is_heading = bool(heading and len(clean) <= 180)
        box = round_box(bx0, by0, bx1, by1, width, height)
        matched = [
            w["i"] for w in words
            if box[0] - 0.01 <= (w["b"][0] + w["b"][2]) / 2 <= box[2] + 0.01
            and box[1] - 0.01 <= (w["b"][1] + w["b"][3]) / 2 <= box[3] + 0.01
        ]
        blocks.append({
            "id": f"p{number:04d}b{len(blocks):03d}",
            "rect": box,
            "text": text,
            "textNorm": clean,
            "fontSize": round(biggest, 2),
            "bold": 1 if bold else 0,
            "heading": 1 if is_heading else 0,
            "wordFrom": matched[0] if matched else None,
            "wordTo": matched[-1] if matched else None,
            "words": len(matched),
            **({"runs": runs} if len(runs) > 1 else {}),
        })
    blocks.sort(key=lambda item: (round(item["rect"][1], 3), item["rect"][0]))

    # Section/chapter labels are carried in reading order: the page opens with the
    # section the outline assigns to it, a detected heading refines it, and every
    # following block inherits it — across page boundaries. That is what lets a
    # translation, a search hit or an annotation name "9.6.1.5" without
    # re-deriving it from text.
    if page_section:
        state["section"] = page_section
    for block in blocks:
        found = section_of(block)
        if found:
            state["section"] = found
        block["section"] = state["section"]
        block["chapter"] = chapter
        block["kind"] = "heading" if block["heading"] else "para"

    body_text = "\n".join(b["text"] for b in blocks)
    return {
        "page": number,
        "width": round(width, 3),
        "height": round(height, 3),
        "words": words,
        "blocks": blocks,
        "droppedWords": dropped,
        "text": body_text,
    }


def body_font_size(doc, pages: int) -> float:
    """Median span size over the sampled pages: the reference for heading detection."""
    sizes: list[float] = []
    step = max(1, math.ceil(pages / 40))
    for index in range(0, pages, step):
        try:
            data = doc[index].get_text("dict")
        except Exception:
            continue
        for block in data.get("blocks", []):
            if block.get("type") != 0:
                continue
            for line in block.get("lines", []):
                for span in line.get("spans", []):
                    if span.get("text", "").strip():
                        sizes.append(span.get("size", 0.0))
    if not sizes:
        return 10.0
    sizes.sort()
    return sizes[len(sizes) // 2] or 10.0


SECTION_RE = re.compile(r"^(\d+(?:\.\d+)*)\.?\s+\S")
CHAPTER_RE = re.compile(r"^(chapter|annex|part|appendix)\s+[0-9a-z]+", re.I)


def section_of(block: dict) -> str | None:
    if not block.get("heading"):
        return None
    match = SECTION_RE.match(block["textNorm"])
    if match:
        return match.group(1)
    return None


def build(pdf_path: Path, cache: Path, force: bool, max_pages: int | None) -> int:
    try:
        import pymupdf as fitz  # PyMuPDF >= 1.24 exposes both names
    except ImportError:  # pragma: no cover - older installs only ship `fitz`
        import fitz  # type: ignore

    if not pdf_path.exists():
        die(f"missing PDF: {pdf_path}")
    cache.mkdir(parents=True, exist_ok=True)
    doc_json_path = cache / "doc.json"
    started = time.time()
    file_hash = sha256_of(pdf_path)
    if doc_json_path.exists() and not force:
        existing = json.loads(doc_json_path.read_text(encoding="utf-8"))
        if existing.get("sha256") == file_hash and existing.get("schema") == SCHEMA:
            log({"event": "reused", "docId": existing["docId"], "pages": existing["pages"], "cache": str(cache)})
            return 0

    log({"event": "open", "pdf": str(pdf_path), "bytes": pdf_path.stat().st_size})
    doc = fitz.open(pdf_path)
    pages = doc.page_count
    if max_pages is not None:
        pages = min(pages, max_pages)

    scan = detect_drop_signatures(doc, pages)
    drop = dropped_signatures(scan, pages)
    body_size = body_font_size(doc, pages)
    log({"event": "analyzed", "pages": pages, "bodyFontSize": body_size, "dropSignatures": sorted(drop)[:20], "dropCount": len(drop)})

    (cache / "pages").mkdir(exist_ok=True)
    (cache / "pages_clean").mkdir(exist_ok=True)
    (cache / "pages_raw").mkdir(exist_ok=True)
    (cache / "img").mkdir(exist_ok=True)

    outline: list[dict] = []
    try:
        for level, title, page_no in doc.get_toc(simple=True):
            if page_no < 1 or page_no > pages:
                continue
            outline.append({"level": int(level), "title": norm_text(title), "page": int(page_no)})
    except Exception as error:  # pragma: no cover - malformed outline is not fatal
        log({"event": "warn", "message": f"outline unreadable: {error}"})
    outline.sort(key=lambda item: (item["page"], item["level"]))
    # Chapter per page from the level-1 outline entries; pages before the first
    # entry (cover, printed TOC) keep no chapter.
    level1 = [item for item in outline if item["level"] == 1]
    chapter_of_page: list[str | None] = [None] * (pages + 1)
    for index, item in enumerate(level1):
        end = level1[index + 1]["page"] - 1 if index + 1 < len(level1) else pages
        for page_no in range(max(1, item["page"]), min(pages, end) + 1):
            chapter_of_page[page_no] = item["title"]

    # The deepest outline entry at or before a page names that page's section.
    # Detected headings refine it inside the page, but this alone already gives
    # every block a section label when a document ships bookmarks.
    def label_of(item: dict | None) -> str | None:
        if item is None:
            return None
        match = SECTION_RE.match(item["title"])
        return match.group(1) if match else item["title"][:80]

    section_of_page: list[str | None] = [None] * (pages + 1)
    deeper = sorted((item for item in outline if item["level"] >= 2), key=lambda it: it["page"])
    pointer = 0
    current: dict | None = None
    for page_no in range(1, pages + 1):
        while pointer < len(deeper) and deeper[pointer]["page"] <= page_no:
            current = deeper[pointer]
            pointer += 1
        section_of_page[page_no] = label_of(current)

    page_sizes: list[list[float]] = []
    headings: list[dict] = []
    total_words = 0
    total_dropped = 0
    total_blocks = 0
    empty_pages = 0
    state: dict = {"section": None}
    for index in range(pages):
        page = doc[index]
        number = index + 1
        model = extract_page(page, number, drop, body_size, state, chapter_of_page[number], section_of_page[number])
        page_sizes.append([model["width"], model["height"]])
        total_words += len(model["words"])
        total_dropped += model["droppedWords"]
        total_blocks += len(model["blocks"])
        if not model["text"].strip():
            empty_pages += 1
        for block in model["blocks"]:
            if block["heading"] and block["section"]:
                headings.append({"page": number, "text": block["textNorm"], "section": block["section"]})
        (cache / "pages" / f"p{number:04d}.json").write_text(
            json.dumps(model, ensure_ascii=False, separators=(",", ":")), encoding="utf-8", newline="\n")
        (cache / "pages_clean" / f"p{number:04d}.txt").write_text(model["text"] + "\n", encoding="utf-8", newline="\n")
        (cache / "pages_raw" / f"p{number:04d}.txt").write_text(
            page.get_text(), encoding="utf-8", newline="\n")
        if number % 50 == 0 or number == pages:
            log({"event": "progress", "page": number, "pages": pages, "words": total_words, "blocks": total_blocks})

    outline = []
    try:
        for level, title, page in doc.get_toc(simple=True):
            if page < 1 or page > pages:
                continue
            outline.append({"level": int(level), "title": norm_text(title), "page": int(page)})
    except Exception as error:  # pragma: no cover - malformed outline is not fatal
        log({"event": "warn", "message": f"outline unreadable: {error}"})
    outline.sort(key=lambda item: (item["page"], item["level"]))

    if not outline:
        # No bookmarks: derive a skeleton from detected headings, keeping the
        # numbering depth as the level.
        for heading in headings:
            depth = heading["section"].count(".") + 1
            outline.append({"level": min(6, depth), "title": heading["text"], "page": heading["page"]})

    has_text = total_words > pages * 5
    doc_id = file_hash[:16]
    payload = {
        "schema": SCHEMA,
        "extractVersion": EXTRACT_VERSION,
        "docId": doc_id,
        "sha256": file_hash,
        "path": str(pdf_path),
        "fileName": pdf_path.name,
        "bytes": pdf_path.stat().st_size,
        "mtimeMs": int(pdf_path.stat().st_mtime * 1000),
        "pages": pages,
        "pageSizes": page_sizes,
        "outline": outline,
        "hasTextLayer": has_text,
        "bodyFontSize": round(body_size, 2),
        "dropSignatures": sorted(drop),
        "stats": {
            "words": total_words,
            "blocks": total_blocks,
            "droppedWords": total_dropped,
            "emptyPages": empty_pages,
            "headings": len(headings),
            "buildMs": int((time.time() - started) * 1000),
        },
        "createdAt": time.strftime("%Y-%m-%dT%H:%M:%S%z"),
    }
    doc_json_path.write_text(json.dumps(payload, ensure_ascii=False, indent=1), encoding="utf-8", newline="\n")

    report = {
        "docId": doc_id,
        "pages": pages,
        "warnings": [],
        "spotChecks": [],
    }
    if not has_text:
        report["warnings"].append("no text layer detected: pages render as images only; annotation/translation need OCR")
    for sample in sorted({1, max(1, pages // 3), max(1, pages // 2), max(1, pages - 1)}):
        page_file = cache / "pages_clean" / f"p{sample:04d}.txt"
        text = page_file.read_text(encoding="utf-8").strip()
        report["spotChecks"].append({
            "page": sample,
            "chars": len(text),
            "firstLine": text.split("\n")[0][:120] if text else "",
        })
    (cache / "build-report.json").write_text(json.dumps(report, ensure_ascii=False, indent=1), encoding="utf-8", newline="\n")
    doc.close()
    log({"event": "done", "docId": doc_id, "pages": pages, "words": total_words, "blocks": total_blocks,
         "droppedWords": total_dropped, "buildMs": int((time.time() - started) * 1000), "cache": str(cache)})
    return 0


def render(cache: Path, pages: list[int], dpi: int, out: Path | None) -> int:
    try:
        import pymupdf as fitz
    except ImportError:  # pragma: no cover
        import fitz  # type: ignore

    doc_json = json.loads((cache / "doc.json").read_text(encoding="utf-8"))
    pdf_path = Path(doc_json["path"])
    if not pdf_path.exists():
        die(f"source PDF moved or deleted: {pdf_path}")
    total = doc_json["pages"]
    wanted = []
    for page in pages:
        if page < 1 or page > total:
            log({"event": "warn", "message": f"page out of range 1..{total}: {page}"})
            continue
        target = out if (out is not None and len(pages) == 1) else (cache / "img" / f"p{page:04d}-{dpi}.png")
        if target.exists() and target.stat().st_size > 0:
            log({"event": "image", "page": page, "dpi": dpi, "path": str(target), "bytes": target.stat().st_size, "cached": 1})
            continue
        wanted.append((page, target))
    if not wanted:
        return 0
    target_dir = wanted[0][1].parent
    target_dir.mkdir(parents=True, exist_ok=True)
    doc = fitz.open(pdf_path)
    try:
        for page, target in wanted:
            pix = doc[page - 1].get_pixmap(dpi=dpi)
            pix.save(target)
            log({"event": "image", "page": page, "dpi": dpi, "path": str(target), "bytes": target.stat().st_size, "cached": 0})
    finally:
        doc.close()
    return 0


def info(cache: Path) -> int:
    doc_json = json.loads((cache / "doc.json").read_text(encoding="utf-8"))
    log({"event": "info", **{k: doc_json[k] for k in ("docId", "fileName", "pages", "hasTextLayer", "stats", "createdAt")},
         "outlineTop": doc_json["outline"][:5]})
    return 0


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Page-anchored document model builder")
    sub = parser.add_subparsers(dest="cmd", required=True)

    build_cmd = sub.add_parser("build")
    build_cmd.add_argument("pdf")
    build_cmd.add_argument("--cache", required=True)
    build_cmd.add_argument("--force", action="store_true")
    build_cmd.add_argument("--max-pages", type=int, default=None)

    render_cmd = sub.add_parser("render")
    render_cmd.add_argument("cache")
    render_cmd.add_argument("page", type=int, nargs="+", help="one or more 1-based page numbers")
    render_cmd.add_argument("--dpi", type=int, default=144)
    render_cmd.add_argument("--out", default=None)

    info_cmd = sub.add_parser("info")
    info_cmd.add_argument("cache")

    args = parser.parse_args(argv)
    if args.cmd == "build":
        return build(Path(args.pdf), Path(args.cache), args.force, args.max_pages)
    if args.cmd == "render":
        return render(Path(args.cache), args.page, args.dpi, Path(args.out) if args.out else None)
    if args.cmd == "info":
        return info(Path(args.cache))
    return 2


if __name__ == "__main__":
    sys.exit(main())
