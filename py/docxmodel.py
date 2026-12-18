#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Page-anchored document model for DOCX files, without LibreOffice.

The Harness ships a bundled LibreOffice, but it is not usable on every machine
(on this one `dsoffice.exe` dies with an access violation, and the built-in
converter then reports a broken pipe). Rather than make DOCX support depend on
that, this script lays the document out itself and emits **exactly the same cache
layout** `docmodel.py` produces, so the reader, translation, anchoring and the
agent tools treat PDF and DOCX identically:

    <cache>/
        doc.json                 identity, page sizes, outline, stats
        pages/pNNNN.json         words (normalized boxes) + blocks (paragraphs)
        pages_clean/pNNNN.txt    body text
        pages_raw/pNNNN.txt      plain extracted text (audit baseline)
        img/pNNNN-<dpi>.png      rendered page, drawn FROM the same word boxes

Because the page image and the text layer come from one layout pass, a highlight
computed from word indices lands on the glyphs in the image by construction.

Usage:
    python docxmodel.py build  <docx> --cache <dir> [--force] [--max-pages N]
    python docxmodel.py render <cache> <page...> [--dpi 144] [--out <png>]
    python docxmodel.py info   <cache>
"""
from __future__ import annotations

import argparse
import hashlib
import json
import re
import sys
import time
from pathlib import Path

# The Host reads this process's stdout as UTF-8 JSON lines; the Windows default is
# the console code page, which would corrupt non-ASCII paths and messages.
if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8")
if hasattr(sys.stderr, "reconfigure"):
    sys.stderr.reconfigure(encoding="utf-8")

SCHEMA = 1
EXTRACT_VERSION = "docxmodel/1"

# A4 in PostScript points, matching how the PDF side measures pages.
PAGE_W = 595.28
PAGE_H = 841.89
MARGIN_X = 64.0
MARGIN_TOP = 64.0
MARGIN_BOTTOM = 64.0

BODY_PT = 10.5
LINE_FACTOR = 1.45
PARA_GAP = 5.0
HEADING_PT = {1: 16.0, 2: 13.5, 3: 12.0}
TABLE_PT = 9.5

# Microsoft YaHei covers Latin and CJK in one file, so a single font keeps the
# text layer, the translation column and the rendered page visually consistent.
FONT_REGULAR = r"C:\Windows\Fonts\msyh.ttc"
FONT_BOLD = r"C:\Windows\Fonts\msyhbd.ttc"
FONT_FALLBACK = r"C:\Windows\Fonts\simsun.ttc"

# Fraction of the page's left column where a heading number may start.
SECTION_RE = re.compile(r"^(\d+(?:\.\d+)*)\.?\s+\S")
CHAPTER_RE = re.compile(r"^(chapter|annex|part|appendix)\s+[0-9a-z]+", re.I)
BOLD_STYLE_RE = re.compile(r"(heading|标题|title)", re.I)


def log(event: dict) -> None:
    sys.stdout.write(json.dumps(event, ensure_ascii=False) + "\n")
    sys.stdout.flush()


def die(message: str) -> "NoReturn":  # type: ignore[name-defined]
    log({"event": "error", "message": message})
    raise SystemExit(1)


def norm_text(text: str) -> str:
    text = text.replace("\u00a0", " ").replace("\u00ad", "").replace("\u200b", "")
    return re.sub(r"[ \t]+", " ", text).strip()


def signature_of(text: str) -> str:
    return re.sub(r"\s+", " ", re.sub(r"\d+", "#", norm_text(text).lower())).strip()


class Measure:
    """Word widths in points, measured once per (text, size, bold) triple."""

    def __init__(self) -> None:
        from PIL import ImageFont

        self._fonts: dict[tuple[int, bool], object] = {}
        self._ImageFont = ImageFont
        self._widths: dict[tuple[str, int, bool], float] = {}
        self._factor = 8

    def font(self, size_pt: float, bold: bool):
        key = (max(1, int(round(size_pt * self._factor))), bold)
        cached = self._fonts.get(key)
        if cached is not None:
            return cached
        for path in ((FONT_BOLD if bold else FONT_REGULAR), FONT_REGULAR, FONT_FALLBACK):
            try:
                cached = self._ImageFont.truetype(path, key[0])
                break
            except OSError:
                continue
        if cached is None:
            cached = self._ImageFont.load_default()
        self._fonts[key] = cached
        return cached

    def width(self, text: str, size_pt: float, bold: bool) -> float:
        key = (text, int(round(size_pt * 10)), bold)
        cached = self._widths.get(key)
        if cached is not None:
            return cached
        font = self.font(size_pt, bold)
        try:
            width = font.getlength(text) / self._factor
        except Exception:  # noqa: BLE001 - a broken font metric must not stop the build
            width = len(text) * size_pt * 0.55
        self._widths[key] = width
        return width


def split_words(text: str) -> list[str]:
    """Split into drawable tokens: Latin runs by space, CJK per character cluster."""
    tokens: list[str] = []
    for chunk in text.split(" "):
        if chunk == "":
            continue
        buffer = ""
        for char in chunk:
            if ord(char) >= 0x2E80:
                if buffer:
                    tokens.append(buffer)
                    buffer = ""
                tokens.append(char)
            else:
                buffer += char
        if buffer:
            tokens.append(buffer)
    return tokens


def wrap_paragraph(text: str, size_pt: float, bold: bool, max_width: float, measure: Measure) -> list[list[str]]:
    """Greedy wrap into lines of words, honouring CJK per-character breaks."""
    tokens = split_words(text)
    if not tokens:
        return []
    space = measure.width(" ", size_pt, bold)
    lines: list[list[str]] = []
    current: list[str] = []
    current_width = 0.0
    for token in tokens:
        width = measure.width(token, size_pt, bold)
        extra = width if not current else width + space
        if current and current_width + extra > max_width:
            lines.append(current)
            current = [token]
            current_width = width
        else:
            current.append(token)
            current_width += extra
    if current:
        lines.append(current)
    return lines


def docx_blocks(path: Path) -> list[dict]:
    """Read the document as an ordered list of blocks with a text role."""
    from docx import Document
    from docx.table import Table
    from docx.text.paragraph import Paragraph

    document = Document(str(path))
    blocks: list[dict] = []
    body = document.element.body
    for child in body.iterchildren():
        tag = child.tag.split('}')[-1]
        if tag == 'p':
            paragraph = Paragraph(child, document)
            text = norm_text(paragraph.text)
            if text == "":
                continue
            style = (paragraph.style.name if paragraph.style is not None else "") or ""
            level = 0
            match = re.search(r"heading\s*(\d+)|标题\s*(\d+)", style, re.I)
            if match:
                level = int(match.group(1) or match.group(2))
            elif style.strip().lower() in ("title", "标题"):
                level = 1
            if level == 0 and SECTION_RE.match(text) and len(text) <= 140:
                level = 2
            blocks.append({
                "text": text,
                "level": min(3, level),
                "kind": "heading" if level > 0 else "para",
            })
        elif tag == 'tbl':
            table = Table(child, document)
            for row in table.rows:
                cells = [norm_text(cell.text) for cell in row.cells]
                cells = [cell for cell in cells if cell != ""]
                if not cells:
                    continue
                blocks.append({
                    "text": "  |  ".join(cells),
                    "level": 0,
                    "kind": "table-row",
                })
    return blocks


def build(path: Path, cache: Path, force: bool, max_pages: int | None) -> int:
    if not path.exists():
        die(f"missing DOCX: {path}")
    cache.mkdir(parents=True, exist_ok=True)
    file_hash = hashlib.sha256(path.read_bytes()).hexdigest()
    doc_id = file_hash[:16]
    started = time.time()
    doc_json_path = cache / "doc.json"
    if doc_json_path.exists() and not force:
        try:
            existing = json.loads(doc_json_path.read_text(encoding="utf-8"))
            if existing.get("sha256") == file_hash and existing.get("schema") == SCHEMA:
                log({"event": "reused", "docId": existing["docId"], "pages": existing["pages"], "cache": str(cache)})
                return 0
        except Exception:  # noqa: BLE001 - a broken cache is rebuilt
            pass

    log({"event": "open", "docx": str(path), "bytes": path.stat().st_size})
    blocks = docx_blocks(path)
    measure = Measure()

    columns_width = PAGE_W - MARGIN_X * 2
    pages: list[list[dict]] = []
    words_page: list[list[dict]] = []
    page_blocks: list[dict] = []
    y = MARGIN_TOP
    words: list[dict] = []
    current: list[dict] = []

    def flush_page() -> None:
        # `page_blocks` is the list a page owns. It must be a fresh list after a
        # page break: appending to the old one kept mutating pages already added
        # to `pages`, so every page ended up sharing one cumulative block list
        # and a multi-page DOCX reported every paragraph on every page.
        nonlocal y, words, current, page_blocks
        pages.append(current)
        words_page.append(words)
        y = MARGIN_TOP
        words = []
        current = []
        page_blocks = []

    section = None
    chapter = None
    headings: list[dict] = []
    for block in blocks:
        text = block["text"]
        kind = block["kind"]
        level = block["level"]
        if level == 1:
            chapter = text
            heading_match = SECTION_RE.match(text)
            if heading_match:
                section = heading_match.group(1)
        elif level > 0:
            heading_match = SECTION_RE.match(text)
            if heading_match:
                section = heading_match.group(1)
        size = HEADING_PT.get(level, BODY_PT) if level > 0 else (TABLE_PT if kind == "table-row" else BODY_PT)
        bold = level > 0
        lines = wrap_paragraph(text, size, bold, columns_width, measure)
        if not lines:
            continue
        line_height = size * LINE_FACTOR
        gap_before = PARA_GAP if (current or words) else 0.0
        need = gap_before + len(lines) * line_height + (PARA_GAP if level > 0 else 0)
        if y + need > PAGE_H - MARGIN_BOTTOM and (current or words):
            flush_page()
            gap_before = 0.0
            need = len(lines) * line_height
        first_line_index = len(current)
        space = measure.width(" ", size, bold)
        for line in lines:
            x = MARGIN_X
            for token in line:
                width = measure.width(token, size, bold)
                words.append({
                    "t": token,
                    "b": [
                        round(x / PAGE_W, 5),
                        round(y / PAGE_H, 5),
                        round((x + width) / PAGE_W, 5),
                        round((y + size * 1.2) / PAGE_H, 5),
                    ],
                    "size": round(size, 2),
                    "bold": 1 if bold else 0,
                })
                x += width + space
            y += line_height
        last_line_index = len(current)
        if words:
            pass
        page_blocks.append({
            "text": text,
            "kind": "heading" if level > 0 else "para",
            "section": section,
            "chapter": chapter,
            "level": level,
            "size": size,
            "wordFrom": len(words) - sum(len(line) for line in lines),
            "wordTo": len(words) - 1,
        })
        current = page_blocks
        y += PARA_GAP if level > 0 else 0.0
        if level > 0:
            headings.append({"page": len(pages) + 1, "text": text, "section": section or text, "level": level, "chapter": chapter})
    flush_page()

    # Pages beyond the requested maximum are dropped so a huge document can be
    # inspected cheaply with --max-pages.
    total_pages = len(pages)
    if max_pages is not None:
        total_pages = min(total_pages, max_pages)
        pages = pages[:total_pages]
        words_page = words_page[:total_pages]

    (cache / "pages").mkdir(exist_ok=True)
    (cache / "pages_clean").mkdir(exist_ok=True)
    (cache / "pages_raw").mkdir(exist_ok=True)
    (cache / "img").mkdir(exist_ok=True)

    total_words = 0
    total_blocks = 0
    for index in range(total_pages):
        number = index + 1
        page_words = words_page[index]
        for position, word in enumerate(page_words):
            word["i"] = position
        total_words += len(page_words)
        # Block rectangles come from the word boxes they own, so a highlight or a
        # translation column built from either one agrees.
        page_block_list: list[dict] = []
        for block in pages[index]:
            owned = page_words[block["wordFrom"]:block["wordTo"] + 1]
            if not owned:
                continue
            x0 = min(word["b"][0] for word in owned)
            y0 = min(word["b"][1] for word in owned)
            x1 = max(word["b"][2] for word in owned)
            y1 = max(word["b"][3] for word in owned)
            page_block_list.append({
                "id": f"p{number:04d}b{len(page_block_list):03d}",
                "rect": [round(x0, 5), round(y0, 5), round(x1, 5), round(y1, 5)],
                "text": block["text"],
                "textNorm": norm_text(block["text"]),
                "fontSize": block["size"],
                "bold": 1 if block["kind"] == "heading" else 0,
                "heading": 1 if block["kind"] == "heading" else 0,
                "kind": block["kind"],
                "section": block["section"],
                "chapter": block["chapter"],
                "wordFrom": block["wordFrom"],
                "wordTo": block["wordTo"],
                "words": len(owned),
            })
        total_blocks += len(page_block_list)
        model = {
            "page": number,
            "width": round(PAGE_W, 3),
            "height": round(PAGE_H, 3),
            "words": page_words,
            "blocks": page_block_list,
            "droppedWords": 0,
            "text": "\n".join(block["text"] for block in page_block_list),
        }
        (cache / "pages" / f"p{number:04d}.json").write_text(
            json.dumps(model, ensure_ascii=False, separators=(",", ":")), encoding="utf-8", newline="\n")
        (cache / "pages_clean" / f"p{number:04d}.txt").write_text(model["text"] + "\n", encoding="utf-8", newline="\n")
        (cache / "pages_raw" / f"p{number:04d}.txt").write_text(model["text"] + "\n", encoding="utf-8", newline="\n")
        if number % 25 == 0 or number == total_pages:
            log({"event": "progress", "page": number, "pages": total_pages, "words": total_words, "blocks": total_blocks})

    outline = []
    seen_sections = set()
    for heading in headings:
        level = 1 if heading.get("level") == 1 else 2
        key = (heading["text"], heading["page"])
        if key in seen_sections:
            continue
        seen_sections.add(key)
        outline.append({"level": level, "title": heading["text"][:120], "page": heading["page"]})

    payload = {
        "schema": SCHEMA,
        "extractVersion": EXTRACT_VERSION,
        "docId": doc_id,
        "sha256": file_hash,
        "path": str(path),
        "fileName": path.name,
        "bytes": path.stat().st_size,
        "mtimeMs": int(path.stat().st_mtime * 1000),
        "pages": total_pages,
        "pageSizes": [[round(PAGE_W, 3), round(PAGE_H, 3)] for _ in range(total_pages)],
        "outline": outline,
        "hasTextLayer": total_words > 0,
        "bodyFontSize": BODY_PT,
        "dropSignatures": [],
        "stats": {
            "words": total_words,
            "blocks": total_blocks,
            "droppedWords": 0,
            "emptyPages": 0,
            "headings": len(outline),
            "buildMs": int((time.time() - started) * 1000),
        },
        "createdAt": time.strftime("%Y-%m-%dT%H:%M:%S%z"),
        "layout": {
            "engine": EXTRACT_VERSION,
            "pageWidth": PAGE_W,
            "pageHeight": PAGE_H,
            "marginX": MARGIN_X,
            "bodyPt": BODY_PT,
            "fonts": [FONT_REGULAR, FONT_BOLD],
        },
    }
    doc_json_path.write_text(json.dumps(payload, ensure_ascii=False, indent=1), encoding="utf-8", newline="\n")
    (cache / "build-report.json").write_text(json.dumps({
        "docId": doc_id,
        "pages": total_pages,
        "warnings": [] if total_words > 0 else ["no text extracted from the DOCX"],
        "spotChecks": [{"page": 1, "chars": len(pages[0]) if pages else 0}],
    }, ensure_ascii=False, indent=1), encoding="utf-8", newline="\n")
    log({"event": "done", "docId": doc_id, "pages": total_pages, "words": total_words, "blocks": total_blocks,
         "droppedWords": 0, "buildMs": int((time.time() - started) * 1000), "cache": str(cache)})
    return 0


def render_page_image(model: dict, dpi: int):
    """Draw one page model into a PIL image.

    Shared by the one-shot CLI below and by ``render_server.py``, so a DOCX page
    cannot look different depending on which code path produced it.
    @param model - the page model (`width`, `height`, `words`).
    @param dpi - target resolution.
    @returns a PIL ``Image`` in RGB.
    """
    from PIL import Image, ImageDraw, ImageFont

    scale = dpi / 72.0
    width = int(round(model["width"] * scale))
    height = int(round(model["height"] * scale))
    image = Image.new("RGB", (width, height), "white")
    draw = ImageDraw.Draw(image)
    font_cache: dict[tuple[int, bool], object] = {}
    for word in model["words"]:
        size_px = max(1, int(round(word.get("size", BODY_PT) * scale)))
        bold = bool(word.get("bold"))
        key = (size_px, bold)
        font = font_cache.get(key)
        if font is None:
            for path_try in ((FONT_BOLD if bold else FONT_REGULAR), FONT_REGULAR, FONT_FALLBACK):
                try:
                    font = ImageFont.truetype(path_try, size_px)
                    break
                except OSError:
                    continue
            if font is None:
                font = ImageFont.load_default()
            font_cache[key] = font
        box = word["b"]
        draw.text(
            (box[0] * width, box[1] * height),
            word["t"],
            fill=(17, 17, 17),
            font=font,
            anchor="la",
        )
    return image


def render(cache: Path, pages: list[int], dpi: int, out: Path | None) -> int:
    doc_json = json.loads((cache / "doc.json").read_text(encoding="utf-8"))
    total = doc_json["pages"]
    for page in pages:
        if page < 1 or page > total:
            log({"event": "warn", "message": f"page out of range 1..{total}: {page}"})
            continue
        target = out if (out is not None and len(pages) == 1) else (cache / "img" / f"p{page:04d}-{dpi}.png")
        if target.exists() and target.stat().st_size > 0:
            log({"event": "image", "page": page, "dpi": dpi, "path": str(target), "bytes": target.stat().st_size, "cached": 1})
            continue
        target.parent.mkdir(parents=True, exist_ok=True)
        model = json.loads((cache / "pages" / f"p{page:04d}.json").read_text(encoding="utf-8"))
        image = render_page_image(model, dpi)
        image.save(target, "PNG", optimize=False)
        log({"event": "image", "page": page, "dpi": dpi, "path": str(target), "bytes": target.stat().st_size, "cached": 0})
    return 0


def info(cache: Path) -> int:
    doc_json = json.loads((cache / "doc.json").read_text(encoding="utf-8"))
    log({"event": "info", **{key: doc_json[key] for key in ("docId", "fileName", "pages", "hasTextLayer", "stats", "createdAt")},
         "outlineTop": doc_json["outline"][:5]})
    return 0


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Page-anchored document model for DOCX")
    sub = parser.add_subparsers(dest="cmd", required=True)

    build_cmd = sub.add_parser("build")
    build_cmd.add_argument("docx")
    build_cmd.add_argument("--cache", required=True)
    build_cmd.add_argument("--force", action="store_true")
    build_cmd.add_argument("--max-pages", type=int, default=None)

    render_cmd = sub.add_parser("render")
    render_cmd.add_argument("cache")
    render_cmd.add_argument("page", type=int, nargs="+")
    render_cmd.add_argument("--dpi", type=int, default=144)
    render_cmd.add_argument("--out", default=None)

    info_cmd = sub.add_parser("info")
    info_cmd.add_argument("cache")

    args = parser.parse_args(argv)
    if args.cmd == "build":
        return build(Path(args.docx), Path(args.cache), args.force, args.max_pages)
    if args.cmd == "render":
        return render(Path(args.cache), args.page, args.dpi, Path(args.out) if args.out else None)
    if args.cmd == "info":
        return info(Path(args.cache))
    return 2


if __name__ == "__main__":
    sys.exit(main())
