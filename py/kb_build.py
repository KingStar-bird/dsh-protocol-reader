#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Build a knowledge base from any standards document, without knowing its format.

The point of this file is **genericity**. A reader that only indexes the InfiniBand
specification is a demo; the goal is that dropping in IEEE 802.1Q, PCIe Base, 3GPP
TS 38.211 or GB/T 22239 produces a usable knowledge base with no code change.

That is done by detecting the document's own conventions first (its *profile*),
then driving every artifact from that profile:

    profile = {
      clauseIds:   which identifier families this document uses for requirements
                   (IB: C9-26 / o9-26;  IEEE: 5.2.3;  3GPP: TS 38.211 §5.3.1)
      figures/tables: how captions are labelled (Figure 4-1 / Fig. 3 / TABLE II / 图 2)
      normative:   which obligation words it uses (shall/should/may; 应/宜/可/必须)
      glossary:    which outline entry is the terms chapter, if any
    }

Everything is evidence-based: a family is only adopted when it actually occurs
often enough in this document, and the profile records the counts so a human (or
the agent) can see why. Nothing here mentions a specific standard.

Output (one directory per document):

    kb.json                manifest: identity, source mapping, profile, stats
    REPORT.md              build verification: what was detected, what was skipped
    profile.json           the detected profile alone (hand-editable, see --profile)
    sections.jsonl         every section: id, title, level, page range
    chapters/*.txt         body text per top-level chapter, with [[p.NNNN]] anchors
    toc.tsv                level / title / page / chapter file / line offset
    clauses.jsonl          requirement statements: id, section, page, quote, kind
    figures.tsv tables.tsv caption label, number, title, page, blockId (+ cell rows)
    glossary.tsv           term, definition, page (only when a glossary is found)
    full-clean.txt         whole document text with page anchors
    index.sqlite           FTS5 index over pages and clauses (search fast path)

Usage:
    python kb_build.py build  <cache> --out <kbdir> [--profile <json>] [--force]
    python kb_build.py info   <kbdir>
"""
from __future__ import annotations

import argparse
import hashlib
import json
import re
import sqlite3
import sys
import time
from datetime import datetime
from pathlib import Path

# The Host reads this process's stdout as UTF-8 JSON lines; the Windows default is
# the console code page, which would corrupt non-ASCII paths and messages.
if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8")
if hasattr(sys.stderr, "reconfigure"):
    sys.stderr.reconfigure(encoding="utf-8")

KB_VERSION = 4
BUILDER = "kb_build/4"

# ---------------------------------------------------------------------------
# Profile candidates. Each entry is a *family*, not a document-specific rule:
# the builder counts them and adopts the ones this document actually uses.
# ---------------------------------------------------------------------------

CLAUSE_FAMILIES = [
    # (name, pattern, description)
    ("dash-rule", r"\b[CcRrOo]\d{1,3}-\d{1,3}\b", "letter-prefixed rule ids such as C9-26"),
    ("dotted-section", r"\b\d{1,2}(?:\.\d{1,2}){2,}\b", "dotted section numbers such as 5.3.1.2"),
    ("spec-section", r"\b(?:TS|TR|RFC|IEEE)\s?\d{2,5}(?:\.\d+)*\b", "standard-document ids such as TS 38.211"),
    ("section-sign", r"\u00a7\s?\d+(?:\.\d+)*", "section sign references such as §5.3"),
    ("bracket-clause", r"\bRule\s+\d+(?:\.\d+)*\b", "named rule references"),
]

FIGURE_FAMILIES = [
    # A dashed/lettered label needs an actual separator (4-1, 4.1) or a letter
    # prefix (A1, A-1). The old `[\dA-Z]+[-.]?\d+` also matched a plain two-digit
    # number ("Figure 10"), which made the dash family absorb every caption of 10+
    # and — because only one family is adopted — silently dropped single-digit
    # numbers ("Figure 8") from the knowledge base.
    ("figure-dash", r"^(?:Figure|FIGURE|Fig\.)\s+([\dA-Z]+[-.]\d+|[A-Z]\d+)\s*[:.\u2014-]?\s*(.*)$"),
    ("figure-plain", r"^(?:Figure|FIGURE|Fig\.)\s+(\d+)\s*[:.\u2014-]?\s*(.*)$"),
    ("figure-cn", r"^\u56fe\s*(\d+(?:[-.]\d+)?)\s*[:.\uff1a]?\s*(.*)$"),
]

TABLE_FAMILIES = [
    ("table-dash", r"^(?:Table|TABLE)\s+([\dA-Z]+[-.]\d+|[A-Z]\d+)\s*[:.\u2014-]?\s*(.*)$"),
    # Plain decimal labels ("Table 10") need their own family: without it the
    # fixed dash pattern matches nothing and every table of a standard numbered
    # 1, 2, 3, ... is dropped.
    ("table-plain", r"^(?:Table|TABLE)\s+(\d+)\s*[:.\u2014-]?\s*(.*)$"),
    ("table-roman", r"^(?:Table|TABLE)\s+([IVX]+)\s*[:.\u2014-]?\s*(.*)$"),
    ("table-cn", r"^\u8868\s*(\d+(?:[-.]\d+)?)\s*[:.\uff0c\uff1a]?\s*(.*)$"),
]

NORMATIVE_WORDS = [
    ("shall", r"\bshall\b"),
    ("shall not", r"\bshall\s+not\b"),
    ("should", r"\bshould\b"),
    ("should not", r"\bshould\s+not\b"),
    ("may", r"\bmay\b"),
    ("must", r"\bmust\b"),
    ("required", r"\bis\s+required\b"),
    ("shall-cn", r"\u5e94\u5f53|\u5e94\u8be5"),
    ("shall-not-cn", r"\u4e0d\u5f97"),
    ("should-cn", r"\u5b9c"),
    ("may-cn", r"\u53ef\u4ee5"),
    ("must-cn", r"\u5fc5\u987b"),
]

GLOSSARY_NAMES = re.compile(
    r"^(?:terms?\s+and\s+definitions?|definitions?|glossary|abbreviations|acronyms|"
    r"terms,?\s+definitions,?\s+and\s+abbreviations|\u672f\u8bed(?:\u548c\u5b9a\u4e49)?|\u7f29\u7565\u8bed|\u5b9a\u4e49)$",
    re.I,
)

# A paragraph counts as a requirement statement when it carries an obligation word
# and is not obviously a table cell or a caption.
MIN_CLAUSE_CHARS = 40
MAX_CLAUSE_CHARS = 2000


def strip_leader(title: str) -> str:
    """Remove dot leaders and a trailing page number, plus leaked bullet glyphs."""
    text = re.sub(r"[.\u00b7\u2026\s]{3,}\d{1,4}$", "", title or "")
    text = re.sub(r"[.\u00b7\u2026]{3,}", " ", text)
    # FrameMaker-era tools leak a Wingdings bullet as a leading 'v'/'b' glyph.
    text = re.sub(r"^([vbn\u2022])(?=[A-Z\u4e00-\u9fff])", "", text.strip())
    return re.sub(r"\s{2,}", " ", text).strip(" .:\u2014-")


def glossary_kind(title: str) -> bool:
    """Whether a heading title names the document's glossary/definitions chapter.

    A whole-title match is required: substring matching would accept a table-of-
    contents line such as `Chapter 2: Glossary .... 84`.
    """
    cleaned = strip_leader(title)
    cleaned = re.sub(r"^(?:chapter|annex|part|appendix)\s+[0-9ivxl]+\s*[:\u2014-]?\s*", "", cleaned, flags=re.I)
    cleaned = re.sub(r"^\d+(?:\.\d+)*\s+", "", cleaned)
    return bool(GLOSSARY_NAMES.match(cleaned.strip()))


def log(event: dict) -> None:
    sys.stdout.write(json.dumps(event, ensure_ascii=False) + "\n")
    sys.stdout.flush()


def die(message: str) -> "NoReturn":  # type: ignore[name-defined]
    log({"event": "error", "message": message})
    raise SystemExit(1)


def slugify(text: str, limit: int = 60) -> str:
    slug = re.sub(r"[^0-9A-Za-z\u4e00-\u9fff]+", "-", text or "").strip("-").lower()
    return (slug or "untitled")[:limit]


def read_json(path: Path):
    return json.loads(path.read_text(encoding="utf-8"))


def write_text(path: Path, text: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text, encoding="utf-8", newline="\n")


def write_jsonl(path: Path, rows: list[dict]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("w", encoding="utf-8", newline="\n") as handle:
        for row in rows:
            handle.write(json.dumps(row, ensure_ascii=False) + "\n")


# ---------------------------------------------------------------------------
# Load the page model produced by docmodel.py / docxmodel.py
# ---------------------------------------------------------------------------

def load_pages(cache: Path) -> tuple[dict, list[dict]]:
    doc = read_json(cache / "doc.json")
    pages = []
    for number in range(1, int(doc["pages"]) + 1):
        path = cache / "pages" / f"p{number:04d}.json"
        if not path.exists():
            continue
        pages.append(read_json(path))
    return doc, pages


# ---------------------------------------------------------------------------
# Profile detection
# ---------------------------------------------------------------------------

def detect_profile(doc: dict, pages: list[dict]) -> dict:
    """Count convention families in the document and keep the ones it actually uses.

    Detection is intentionally conservative: an adopted family must clear both an
    absolute floor and a density floor, so a stray "Figure 3" in a sentence does
    not turn into a caption convention.
    """
    total_chars = 0
    clause_counts: dict[str, int] = {name: 0 for name, _, _ in CLAUSE_FAMILIES}
    normative_counts: dict[str, int] = {name: 0 for name, _ in NORMATIVE_WORDS}
    figure_hits: dict[str, list[tuple[int, int, str, str]]] = {name: [] for name, _ in FIGURE_FAMILIES}
    table_hits: dict[str, list[tuple[int, int, str, str]]] = {name: [] for name, _ in TABLE_FAMILIES}
    figure_patterns = {name: re.compile(pattern) for name, pattern in FIGURE_FAMILIES}
    table_patterns = {name: re.compile(pattern) for name, pattern in TABLE_FAMILIES}
    clause_patterns = {name: re.compile(pattern) for name, pattern, _ in CLAUSE_FAMILIES}
    normative_patterns = {name: re.compile(pattern, re.I) for name, pattern in NORMATIVE_WORDS}

    for page in pages:
        number = page["page"]
        text = page.get("text") or ""
        total_chars += len(text)
        for name, pattern in clause_patterns.items():
            clause_counts[name] += len(pattern.findall(text))
        for name, pattern in normative_patterns.items():
            normative_counts[name] += len(pattern.findall(text))
        for block in page.get("blocks") or []:
            line = (block.get("textNorm") or block.get("text") or "").strip()
            if not line or len(line) > 200:
                continue
            # A "List of Figures" / "List of Tables" entry is not a caption: it has
            # dot leaders running to a page number. Letting it through made the
            # first entry win (figures.tsv is keyed by number), so "Figure 43"
            # pointed at the list page instead of the real figure.
            if re.search(r"[.\u00b7\u2026]{3,}", line):
                continue
            for name, pattern in figure_patterns.items():
                match = pattern.match(line)
                if match:
                    figure_hits[name].append((number, block["id"], match.group(1), (match.group(2) or "").strip()))
                    break
            for name, pattern in table_patterns.items():
                match = pattern.match(line)
                if match:
                    table_hits[name].append((number, block["id"], match.group(1), (match.group(2) or "").strip()))
                    break

    pages_count = max(1, len(pages))
    # A family is adopted when it appears at least a few times AND on a reasonable
    # share of pages; figures/tables are rarer, so they only need the absolute floor.
    def dense(count: int, per_page_floor: float = 0.02) -> bool:
        return count >= 5 and count >= per_page_floor * pages_count

    clause_ids = [
        {"name": name, "pattern": pattern, "description": description, "count": clause_counts[name]}
        for name, pattern, description in CLAUSE_FAMILIES
        if dense(clause_counts[name])
    ]
    clause_ids.sort(key=lambda item: -item["count"])

    def pick_captions(hits: dict[str, list], minimum: int = 3) -> dict | None:
        for name, _ in (FIGURE_FAMILIES if hits is figure_hits else TABLE_FAMILIES):
            if len(hits[name]) >= minimum:
                pattern = dict(FIGURE_FAMILIES).get(name) or dict(TABLE_FAMILIES)[name]
                return {"name": name, "pattern": pattern, "count": len(hits[name])}
        return None

    normative = [
        {"name": name, "pattern": pattern, "count": normative_counts[name]}
        for name, pattern in NORMATIVE_WORDS
        if normative_counts[name] >= 5
    ]
    normative.sort(key=lambda item: -item["count"])

    # Glossary: a heading whose whole title names it (preferred over the outline,
    # whose entries can carry a table-of-contents line).
    glossary_entry = None
    for page in pages:
        for block in page.get("blocks") or []:
            title = block.get("textNorm") or block.get("text") or ""
            if block.get("heading") and glossary_kind(title):
                glossary_entry = {"title": strip_leader(title)[:80], "page": page["page"]}
                break
        if glossary_entry is not None:
            break
    if glossary_entry is None:
        for entry in doc.get("outline") or []:
            if entry.get("level", 9) <= 2 and glossary_kind(str(entry.get("title") or "")):
                glossary_entry = {"title": strip_leader(str(entry.get("title")))[:80], "page": entry["page"]}
                break

    numbering = "dotted" if dense(clause_counts.get("dotted-section", 0)) else (
        "chapter-dash" if figure_hits.get("figure-dash") or table_hits.get("table-dash") else "unknown"
    )

    return {
        "builder": BUILDER,
        "documentKind": "standard" if clause_ids or normative else "prose",
        "sectionNumbering": numbering,
        "clauseIds": clause_ids,
        "figureCaption": pick_captions(figure_hits),
        "tableCaption": pick_captions(table_hits),
        "normativeWords": normative,
        "glossary": glossary_entry,
        "evidence": {
            "pages": len(pages),
            "chars": total_chars,
            "clauseCounts": clause_counts,
            "normativeCounts": normative_counts,
            "figureCounts": {name: len(hits) for name, hits in figure_hits.items()},
            "tableCounts": {name: len(hits) for name, hits in table_hits.items()},
        },
    }


# ---------------------------------------------------------------------------
# Artifacts
# ---------------------------------------------------------------------------

def build_sections(doc: dict, pages: list[dict], profile: dict) -> list[dict]:
    """Turn the outline (or detected headings) into a section list with page ranges."""
    raw = []
    for entry in doc.get("outline") or []:
        raw.append({"title": str(entry.get("title") or "").strip(), "level": int(entry.get("level") or 1), "page": int(entry.get("page") or 1)})
    if not raw:
        # No bookmarks: derive the skeleton from heading blocks, using how deeply
        # the heading is numbered as its level.
        for page in pages:
            for block in page.get("blocks") or []:
                if not block.get("heading"):
                    continue
                title = (block.get("textNorm") or block.get("text") or "").strip()
                match = re.match(r"^(\d+(?:\.\d+)*)", title)
                level = min(4, (match.group(1).count(".") + 1) if match else 1)
                raw.append({"title": title[:160], "level": level, "page": page["page"]})
    if not raw:
        raw = [{"title": "Document", "level": 1, "page": 1}]

    def section_id(title: str) -> str:
        match = re.match(r"^(\d+(?:\.\d+)*)", title)
        if match:
            return match.group(1)
        return ""

    total = int(doc["pages"])
    sections = []
    for index, entry in enumerate(raw):
        end = total
        for later in raw[index + 1:]:
            if later["level"] <= entry["level"] and later["page"] >= entry["page"]:
                end = max(entry["page"], later["page"] - 1)
                break
        sections.append({
            "id": section_id(entry["title"]) or f"s{index + 1}",
            "title": entry["title"],
            "level": entry["level"],
            "page": entry["page"],
            "endPage": end,
        })
    return sections


def build_chapters(kb_dir: Path, doc: dict, pages: list[dict], sections: list[dict]) -> list[dict]:
    """Write one text file per top-level section, with a page anchor per page."""
    tops = [section for section in sections if section["level"] == 1]
    if not tops:
        tops = [{"id": "all", "title": doc.get("fileName") or "document", "page": 1, "endPage": int(doc["pages"]), "level": 1}]
    chapters = []
    for index, top in enumerate(tops):
        start = top["page"]
        stop = top["endPage"] if index + 1 < len(tops) else int(doc["pages"])
        stop = max(start, min(stop, int(doc["pages"])))
        name = f"{index + 1:02d}-{slugify(top['title'])}.txt"
        lines: list[str] = [f"# {top['title']}", ""]
        offsets: dict[int, int] = {}
        for page in pages:
            if page["page"] < start or page["page"] > stop:
                continue
            offsets[page["page"]] = len(lines) + 1
            lines.append(f"[[p.{page['page']:04d}]]")
            for block in page.get("blocks") or []:
                text = (block.get("textNorm") or block.get("text") or "").strip()
                if text:
                    lines.append(text)
            lines.append("")
        write_text(kb_dir / "chapters" / name, "\n".join(lines) + "\n")
        chapters.append({
            "file": f"chapters/{name}",
            "title": top["title"],
            "id": top["id"],
            "page": start,
            "endPage": stop,
            "lines": len(lines),
            "pageOffsets": offsets,
        })
    return chapters


def build_toc(kb_dir: Path, sections: list[dict], chapters: list[dict]) -> None:
    """toc.tsv: level, id, title, page, chapter file and line offset inside it."""
    rows = ["level\tid\ttitle\tpage\tchapter\tline"]
    def chapter_of(page: int) -> tuple[str, int]:
        for chapter in chapters:
            if chapter["page"] <= page <= chapter["endPage"]:
                offset = chapter["pageOffsets"].get(page)
                if offset is None:
                    nearest = [value for key, value in chapter["pageOffsets"].items() if key <= page]
                    offset = max(nearest) if nearest else 1
                return chapter["file"], offset
        return "", 0
    for section in sections:
        file, line = chapter_of(section["page"])
        rows.append(f"{section['level']}\t{section['id']}\t{section['title']}\t{section['page']}\t{file}\t{line}")
    write_text(kb_dir / "toc.tsv", "\n".join(rows) + "\n")


def build_clauses(pages: list[dict], profile: dict, sections: list[dict], table_ids: set[str] | None = None) -> list[dict]:
    """Every paragraph that states an obligation, plus every detected clause id.

    This is the generic replacement for the hand-written `rules.tsv`: instead of a
    regex for one standard's rule ids, it uses the obligation vocabulary the
    document itself employs.

    Rows inside a table or figure region are flagged `table: True`: they are cell
    fragments ("Packet Length PktLen 11 This field identifies…") rather than
    sentences. They stay in the keyword index, but the semantic index and the
    default clause listing skip them.
    """
    table_ids = table_ids or set()
    id_patterns = [re.compile(item["pattern"]) for item in profile.get("clauseIds") or []]
    normative = [re.compile(item["pattern"], re.I) for item in profile.get("normativeWords") or []]
    if not id_patterns and not normative:
        return []
    section_of_page = {}
    for section in sections:
        for page in range(section["page"], section["endPage"] + 1):
            section_of_page.setdefault(page, section)

    rows = []
    for page in pages:
        section = section_of_page.get(page["page"])
        for block in page.get("blocks") or []:
            text = (block.get("textNorm") or block.get("text") or "").strip()
            if len(text) < MIN_CLAUSE_CHARS or len(text) > MAX_CLAUSE_CHARS:
                continue
            ids = []
            for pattern in id_patterns:
                ids.extend(pattern.findall(text))
            words = []
            for pattern in normative:
                words.extend(match.group(0).lower() for match in pattern.finditer(text))
            if not ids and not words:
                continue
            kind = "requirement" if words else "reference"
            row = {
                "page": page["page"],
                "blockId": block.get("id"),
                "section": (section or {}).get("id", ""),
                "sectionTitle": (section or {}).get("title", ""),
                "kind": kind,
                "ids": sorted(set(ids))[:12],
                "words": sorted(set(words))[:12],
                "quote": text,
            }
            if block.get("id") in table_ids:
                row["table"] = True
            rows.append(row)
    return rows


def clean_caption_title(title: str) -> str:
    """Drop dot leaders and a trailing page number from a table-of-figures line."""
    text = re.sub(r"[.\u00b7\s]{3,}\d{1,4}$", "", title or "")
    text = re.sub(r"[.\u00b7]{3,}", " ", text)
    return re.sub(r"\s{2,}", " ", text).strip(" .:\u2014-")


def build_captions(pages: list[dict], profile: dict) -> tuple[list[dict], list[dict]]:
    """Figures and tables from the caption convention the document uses.

    A caption is a short line that starts with the label. Long lines are rejected
    because in-body references ("… see Figure 12 Work Queue Operations There are
    three classes of …") run into the following sentence; they are not captions.
    When one number appears several times, the shortest title wins — the caption
    itself is shorter than the sentences that cite it.
    """
    def collect(key: str) -> list[dict]:
        spec = profile.get(key)
        if not spec:
            return []
        pattern = re.compile(spec["pattern"])
        best: dict[str, dict] = {}
        for page in pages:
            for block in page.get("blocks") or []:
                line = (block.get("textNorm") or block.get("text") or "").strip()
                if not line or len(line) > 140:
                    continue
                match = pattern.match(line)
                if not match:
                    continue
                number = match.group(1)
                title = clean_caption_title((match.group(2) or ""))
                if len(title) > 120:
                    continue
                current = best.get(number)
                candidate = {"number": number, "title": title, "page": page["page"], "blockId": block.get("id")}
                if current is None or len(title) < len(current["title"]) or (
                    len(title) == len(current["title"]) and page["page"] < current["page"]
                ):
                    best[number] = candidate
        return sorted(best.values(), key=lambda row: (len(row["number"]), row["number"], row["page"]))
    return collect("figureCaption"), collect("tableCaption")


def build_glossary(pages: list[dict], profile: dict, sections: list[dict]) -> list[dict]:
    """Term definitions from the detected glossary section.

    Two shapes are handled, both common in standards: a bold/heading term followed
    by its definition paragraph, and a single paragraph of the form `term: text`.
    The section ends at the next heading of the same or a higher level, so a
    glossary does not bleed into the following chapter.
    """
    entry = profile.get("glossary")
    if not entry:
        return []
    start = int(entry["page"])
    total = int(pages[-1]["page"]) if pages else start
    stop = total
    for section in sections:
        if section["page"] == start:
            stop = section["endPage"]
            break
    else:
        for section in sections:
            if section["page"] <= start <= section["endPage"]:
                stop = section["endPage"]
                break
    stop = min(total, max(start, stop), start + 200)

    rows = []
    for page in pages:
        if page["page"] < start or page["page"] > stop:
            continue
        blocks = page.get("blocks") or []
        for index, block in enumerate(blocks):
            text = (block.get("textNorm") or block.get("text") or "").strip()
            if not text or len(text) > 400:
                continue
            if glossary_kind(text):
                continue
            # A glossary paragraph often carries the term as a bold run and the
            # definition as the following regular run inside one block. The page
            # model keeps those style runs, so the split is exact rather than
            # guessed from punctuation.
            runs = block.get("runs") or []
            if len(runs) > 1 and runs[0].get("b") == 1:
                term = re.sub(r"\s+", " ", "".join(run["t"] for run in runs if run.get("b") == 1)).strip(" :\u2013\u2014")
                definition = re.sub(r"\s+", " ", "".join(run["t"] for run in runs if not run.get("b"))).strip()
                if term and len(definition) >= 10 and len(term) <= 80:
                    rows.append({"term": term, "definition": definition, "page": page["page"]})
                    continue
            match = re.match(r"^([A-Za-z][A-Za-z0-9 _\-/().]{1,60}?)\s*[:\u2013\u2014]\s+(.{10,})$", text)
            if match:
                rows.append({"term": match.group(1).strip(), "definition": match.group(2).strip(), "page": page["page"]})
                continue
            if block.get("bold") and 1 <= len(text) <= 60 and index + 1 < len(blocks):
                following = (blocks[index + 1].get("textNorm") or blocks[index + 1].get("text") or "").strip()
                if len(following) >= 12:
                    rows.append({"term": text.rstrip(":"), "definition": following, "page": page["page"]})
    # Collapse duplicates, keeping the first (definitions are stated once).
    seen = set()
    unique = []
    for row in rows:
        key = row["term"].lower()
        if key in seen:
            continue
        seen.add(key)
        unique.append(row)
    return unique


# Auto term candidates: names the document defines in its prose, outside the
# glossary chapter. Three definition shapes cover most standards, and an acronym
# in parentheses ("Remote Direct Memory Access (RDMA)") is the fourth signal.
# Nothing here knows any specific standard.
TERM_DEFINITION_PATTERNS = [
    (r"^([A-Z][A-Za-z0-9 _\-/().]{1,60}?)\s*[:\u2013\u2014]\s+(.{10,})$", "definition-colon"),
    (r"^([A-Z][A-Za-z0-9 _\-/().]{1,60}?)\s+(?:refers to|means|denotes|is defined as)\s+(.{10,})$", "definition-phrase"),
    (r"^([A-Z][A-Za-z0-9 _\-/().]{1,60}?)\s+is\s+(?:a|an|the)\s+(.{15,})$", "definition-is"),
]
TERM_ACRONYM = re.compile(r"([A-Z][A-Za-z0-9 _\-/]{2,60})\s*\(\s*([A-Z][A-Z0-9\-/]{1,9})\s*\)")
ACRONYM_FILLER = {"of", "the", "for", "and", "to", "a", "an", "in", "on", "by", "with", "per", "at", "or"}
TERM_STOP = {
    "this", "that", "these", "those", "there", "it", "the", "a", "an", "if", "when", "where",
    "each", "every", "some", "all", "any", "no", "not", "such", "one", "two", "three", "in",
    "for", "on", "at", "to", "by", "with", "as", "because", "however", "note", "figure",
    "table", "section", "chapter", "see", "also", "then", "both", "either", "neither",
    "these", "its", "their", "our", "you", "we", "they", "which", "what", "who", "how",
}
TERM_CANDIDATE_LIMIT = 120


def table_block_ids(pages: list[dict], tables: list[dict], figures: list[dict]) -> set[str]:
    """Ids of every block inside a table region (captions included).

    The prose-term extractor skips these: a table cell like "Bits: 15-12 11-8…"
    looks exactly like a definition sentence, and the table's vocabulary is already
    covered by the glossary.
    """
    caption_ids = {row.get("blockId") for row in [*tables, *figures] if row.get("blockId")}
    by_page = {page["page"]: page for page in pages}
    skip: set[str] = set()
    for row in tables:
        try:
            page_no = int(row.get("page"))
        except (TypeError, ValueError):
            continue
        page = by_page.get(page_no)
        if page is None:
            continue
        ids = {caption_id for caption_id in caption_ids if caption_id and caption_id.startswith(f"p{page_no:04d}b")}
        for block_id in ids:
            skip.add(block_id)
        for block in _table_region(page, row.get("blockId"), caption_ids) or []:
            if block.get("id"):
                skip.add(block["id"])
    return skip


def acronym_matches(acronym: str, expansion: str) -> bool:
    """Whether an acronym plausibly abbreviates the expansion before the parens.

    "Remote Direct Memory Access (RDMA)" and "Read Only (RO)" pass; "BootAgent
    (OS)" does not. Filler words ("of", "the", "for") may be skipped, and one
    extra acronym letter is tolerated for plurals ("QP" over "Queue Pair").
    """
    words = [word for word in re.findall(r"[A-Za-z0-9]+", expansion)]
    if not words:
        return False
    all_initials = "".join(word[0] for word in words).upper()
    significant = "".join(word[0] for word in words if word.lower() not in ACRONYM_FILLER).upper()
    target = acronym.upper()
    for initials in (all_initials, significant):
        position = 0
        for letter in target:
            found = initials.find(letter, position)
            if found == -1:
                break
            position = found + 1
        else:
            return True
    return False


def build_term_candidates(pages: list[dict], glossary_terms: list[str], skip_blocks: set[str] | None = None) -> list[dict]:
    """Term candidates the document defines in prose (not in its glossary chapter).

    Only signals a human can verify are emitted: a definition-shaped sentence
    ("Requester: the endpoint that…", "X is a …", "X refers to …") or an acronym
    expanded in parentheses. Each carries its page, the shape that found it and
    how often the term occurs, so a reviewer can sort by confidence.
    """
    known = {str(term).strip().lower() for term in glossary_terms if str(term).strip()}
    full_lower = "\n".join((page.get("text") or "") for page in pages).lower()
    token_counts: dict[str, int] = {}
    for token in re.findall(r"[A-Za-z0-9_]+", full_lower):
        token_counts[token] = token_counts.get(token, 0) + 1

    def occurrences(term: str) -> int:
        lowered = term.lower()
        if " " in term:
            return full_lower.count(lowered)
        return token_counts.get(lowered, 0)

    def acceptable(term: str, definition: str) -> bool:
        cleaned = re.sub(r"\s+", " ", term).strip(" :-")
        if len(cleaned) < 2 or len(cleaned) > 60:
            return False
        if not re.search(r"[A-Za-z]", cleaned):
            return False
        words = cleaned.split()
        if len(words) > 6:
            return False
        # "C1-01:" / "9.6.1.5:" are clause ids at the start of a requirement,
        # not a term being defined.
        if re.fullmatch(r"[A-Za-z]?\d+(?:[.-]\d+)+", cleaned):
            return False
        if cleaned.lower() in TERM_STOP or words[0].lower() in TERM_STOP:
            return False
        # A one-letter word ("VE R") is a diagram fragment, not a term.
        if any(len(word) == 1 for word in words):
            return False
        if cleaned.lower() in known:
            return False
        if len(definition.strip()) < 12:
            return False
        # A definition is prose: require a few real words and a sentence ending.
        # "Bits: 15-12 11-8 7-0" and "Field: Class Field SubClass Field" are table
        # or diagram cells; requiring terminal punctuation removes them without a
        # dictionary.
        if len(re.findall(r"[A-Za-z]{2,}", definition)) < 3:
            return False
        if not definition.rstrip().endswith((".", ";")):
            return False
        return True

    best: dict[str, dict] = {}

    def remember(term: str, kind: str, page: int, definition: str, weight: int) -> None:
        cleaned = re.sub(r"\s+", " ", term).strip(" :-")
        key = cleaned.lower()
        score = occurrences(cleaned) * weight
        current = best.get(key)
        # Keep the defining sentence only: the rest of the paragraph is usually
        # the next sentence's context, not part of the definition.
        raw_definition = re.sub(r"\s+", " ", definition).strip()
        first_sentence = re.split(r"(?<=[.;])\s+", raw_definition, maxsplit=1)[0]
        candidate = {
            "term": cleaned,
            "kind": kind,
            "page": page,
            "count": occurrences(cleaned),
            "definition": first_sentence[:220],
            "score": score,
        }
        if current is None or candidate["score"] > current["score"]:
            best[key] = candidate

    for page in pages:
        for block in page.get("blocks") or []:
            if skip_blocks and block.get("id") in skip_blocks:
                continue
            if block.get("kind") == "heading":
                continue
            text = (block.get("textNorm") or block.get("text") or "").strip()
            if not text or len(text) > 400:
                continue
            for pattern, kind in TERM_DEFINITION_PATTERNS:
                match = re.match(pattern, text)
                if match and acceptable(match.group(1), match.group(2)):
                    remember(match.group(1), kind, page["page"], match.group(2), 3)
                    break
            for match in TERM_ACRONYM.finditer(text):
                expanded, acronym = match.group(1).strip(), match.group(2).strip()
                if acronym.lower() in TERM_STOP or acronym.lower() in known:
                    continue
                if len(acronym) < 2 or not re.search(r"[A-Z]", acronym):
                    continue
                if len(expanded.split()) > 6:
                    continue
                # "IP (BITS The Internet Protocol)" picked up the word before the
                # expansion; a real expansion does not start with an all-caps word.
                first_word = expanded.split()[0] if expanded.split() else ""
                if len(first_word) >= 2 and first_word.isupper():
                    continue
                if first_word.lower() in {"figure", "table", "note", "chapter", "section"}:
                    continue
                if not acronym_matches(acronym, expanded):
                    continue
                remember(acronym, "acronym", page["page"], expanded, 2)

    ranked = sorted(best.values(), key=lambda item: (-item["score"], item["term"].lower()))
    return ranked[:TERM_CANDIDATE_LIMIT]


def build_full_text(kb_dir: Path, pages: list[dict]) -> None:
    lines = []
    for page in pages:
        lines.append(f"[[p.{page['page']:04d}]]")
        for block in page.get("blocks") or []:
            text = (block.get("textNorm") or block.get("text") or "").strip()
            if text:
                lines.append(text)
        lines.append("")
    write_text(kb_dir / "full-clean.txt", "\n".join(lines) + "\n")


def build_index(kb_dir: Path, doc: dict, pages: list[dict], clauses: list[dict], sections: list[dict]) -> dict:
    """SQLite FTS5 index so search is a lookup, not a scan."""
    path = kb_dir / "index.sqlite"
    if path.exists():
        path.unlink()
    try:
        connection = sqlite3.connect(path)
    except sqlite3.Error as error:  # pragma: no cover - only on a broken Python build
        return {"available": False, "error": str(error)}
    try:
        connection.executescript(
            """
            CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT);
            CREATE TABLE sections (id TEXT, title TEXT, level INTEGER, page INTEGER, end_page INTEGER);
            CREATE VIRTUAL TABLE pages_fts USING fts5(page UNINDEXED, section, text, tokenize='unicode61');
            CREATE VIRTUAL TABLE clauses_fts USING fts5(page UNINDEXED, section, ids, quote, tokenize='unicode61');
            """
        )
        connection.executemany(
            "INSERT INTO sections VALUES (?,?,?,?,?)",
            [(item["id"], item["title"], item["level"], item["page"], item["endPage"]) for item in sections],
        )
        section_of_page = {}
        for section in sections:
            for page in range(section["page"], section["endPage"] + 1):
                section_of_page.setdefault(page, section["id"])
        connection.executemany(
            "INSERT INTO pages_fts (page, section, text) VALUES (?,?,?)",
            [(page["page"], section_of_page.get(page["page"], ""), page.get("text") or "") for page in pages],
        )
        connection.executemany(
            "INSERT INTO clauses_fts (page, section, ids, quote) VALUES (?,?,?,?)",
            [(row["page"], row["section"], " ".join(row["ids"]), row["quote"]) for row in clauses],
        )
        connection.executemany(
            "INSERT INTO meta VALUES (?,?)",
            [
                ("kbVersion", str(KB_VERSION)),
                ("builder", BUILDER),
                ("sha256", doc.get("sha256") or ""),
                ("pages", str(doc.get("pages") or 0)),
                ("builtAt", datetime.now().astimezone().isoformat(timespec="milliseconds")),
            ],
        )
        connection.commit()
        return {"available": True, "path": "index.sqlite", "pagesIndexed": len(pages), "clausesIndexed": len(clauses)}
    except sqlite3.Error as error:
        return {"available": False, "error": str(error)}
    finally:
        connection.close()


def write_report(kb_dir: Path, doc: dict, profile: dict, sections: list[dict], clauses: list[dict],
                 figures: list[dict], tables: list[dict], glossary: list[dict], index: dict, elapsed_ms: int,
                 term_candidates: int = 0) -> None:
    lines = [
        f"# Knowledge base report: {doc.get('fileName')}",
        "",
        f"- source: `{doc.get('path')}`",
        f"- pages: {doc.get('pages')}",
        f"- words: {(doc.get('stats') or {}).get('words', 0)}",
        f"- built in: {elapsed_ms} ms by {BUILDER}",
        "",
        "## Detected profile",
        "",
        "The profile is inferred from this document; nothing is hard-coded per standard.",
        "",
        f"- section numbering: {profile['sectionNumbering']}",
        f"- document kind: {profile['documentKind']}",
        f"- clause id families: {', '.join(f'{item['name']} ({item['count']})' for item in profile['clauseIds']) or 'none detected'}",
        f"- normative words: {', '.join(f'{item['name']} ({item['count']})' for item in profile['normativeWords'][:8]) or 'none detected'}",
        f"- figure captions: {profile['figureCaption']['name'] + f' ({profile['figureCaption']['count']})' if profile.get('figureCaption') else 'none detected'}",
        f"- table captions: {profile['tableCaption']['name'] + f' ({profile['tableCaption']['count']})' if profile.get('tableCaption') else 'none detected'}",
        f"- glossary section: {profile['glossary']['title'] + f' (p.{profile['glossary']['page']})' if profile.get('glossary') else 'none detected'}",
        "",
        "## Artifacts",
        "",
        f"- sections: {len(sections)}",
        f"- requirement paragraphs: {len(clauses)}",
        f"- figures: {len(figures)}",
        f"- tables: {len(tables)}",
        f"- table cells: {sum(1 for row in tables if row.get('cells'))} of {len(tables)} tables have a cell matrix",
        f"- glossary terms: {len(glossary)}",
        f"- auto term candidates: {term_candidates}",
        f"- search index: {'FTS5 ready' if index.get('available') else 'unavailable, search falls back to a scan'}",
        "",
    ]
    if not profile.get("clauseIds") and not profile.get("normativeWords"):
        lines += [
            "## Warnings",
            "",
            "- No obligation vocabulary or clause ids were detected. The document may be a",
            "  guide rather than a standard, or its text layer may be missing.",
            "",
        ]
    write_text(kb_dir / "REPORT.md", "\n".join(lines))


# ---------------------------------------------------------------------------
# Table cells
# ---------------------------------------------------------------------------

# Table rows are recovered from the page model alone (no PDF re-open, no model):
# a row is the blocks that overlap vertically; cells are the word clusters a row
# splits into. Columns come from the *table-wide* x-projection — a gap that no
# word on any row crosses — because within-cell spaces can be as wide as the
# gap between two tight columns (0.01 normalised) and per-row gap thresholds
# cannot tell them apart.
TABLE_PROSE_WIDTH = 0.42   # a one-cluster block this wide is a paragraph, not a row
TABLE_PROSE_WORDS = 8
TABLE_CELL_GAP = 0.012     # per-row fallback gap when the projection finds one column
TABLE_COLUMN_GAP = 0.006   # table-wide gap that separates two columns
TABLE_ROW_OVERLAP = 0.004  # vertical overlap that makes two blocks the same row
TABLE_LEADERS = {"•", "-", "–", "*", "·", "▪", "○", "✓"}
# "A7.6.3.2.5 HEARTBEAT" is a section heading even when the block kind missed it.
TABLE_SECTION_HEAD = re.compile(r"^[A-Za-z]?\d+(?:\.\d+){2,}\b")
TABLE_NOTE = re.compile(r"^(?:[a-z]\.\s|(?:NOTE|Note|Notes)\s*[-,:]\s)")


def _cell_block_words(page: dict, block: dict) -> list[dict]:
    """Words whose centre lies inside the block rect.

    `wordFrom`/`wordTo` look like a range into the page word list, but the word
    list interleaves columns, so consecutive indices belong to different blocks
    (a two-column header block's range contained the neighbouring column's
    words). Geometry is the reliable membership test.
    """
    rect = block.get("rect")
    if not rect:
        return []
    x0, y0, x1, y1 = rect
    out = []
    for word in page.get("words") or []:
        box = word.get("b")
        if not box:
            continue
        cx = (box[0] + box[2]) / 2
        cy = (box[1] + box[3]) / 2
        if x0 - 0.004 <= cx <= x1 + 0.004 and y0 - 0.003 <= cy <= y1 + 0.003:
            out.append(word)
    return out


def _cell_x_clusters(words: list[dict], gap: float) -> list[tuple[float, float]]:
    boxes = sorted(((w["b"][0], w["b"][2]) for w in words if w.get("b")), key=lambda pair: pair[0])
    if not boxes:
        return []
    clusters = []
    left, right = boxes[0]
    for x0, x1 in boxes[1:]:
        if x0 - right > gap:
            clusters.append((left, right))
            left, right = x0, x1
        else:
            right = max(right, x1)
    clusters.append((left, right))
    return clusters


def _cell_normalize(words: list[dict]) -> list[dict]:
    """Drop a leading list bullet so a bulleted paragraph is not read as two cells."""
    ordered = sorted(words, key=lambda w: (w["b"][1], w["b"][0]))
    if ordered and ordered[0]["t"] in TABLE_LEADERS:
        ordered = ordered[1:]
    return ordered


def _cell_is_prose(page: dict, block: dict) -> bool:
    words = _cell_normalize(_cell_block_words(page, block))
    if len(words) < TABLE_PROSE_WORDS:
        return False
    if len(_cell_x_clusters(words, TABLE_CELL_GAP)) > 1:
        return False
    xs0 = min(w["b"][0] for w in words)
    xs1 = max(w["b"][2] for w in words)
    return (xs1 - xs0) >= TABLE_PROSE_WIDTH


def _cell_is_section_head(page: dict, block: dict) -> bool:
    """A section heading the block kind missed.

    A short, tightly-set line that starts with a dotted number. The length and gap
    checks matter: a table row can also start with a dotted number
    ("1.2.1 2004-11-30 Release 1.2 augmented…"), and stopping there cut the table
    short.
    """
    text = (block.get("textNorm") or block.get("text") or "").strip()
    if not TABLE_SECTION_HEAD.match(text):
        return False
    words = _cell_block_words(page, block)
    if len(words) > 8:
        return False
    return len(_cell_x_clusters(words, TABLE_CELL_GAP)) <= 1


def _table_region(page: dict, caption_id: str, caption_ids: set[str]) -> list[dict] | None:
    """Blocks belonging to the table under one caption, in reading order."""
    blocks = [b for b in (page.get("blocks") or []) if b.get("rect")]
    caption = next((b for b in blocks if b.get("id") == caption_id), None)
    if caption is None:
        return None
    cap_y = caption["rect"][3]
    after = sorted((b for b in blocks if b["rect"][1] > cap_y - 0.005 and b["id"] != caption_id),
                   key=lambda b: (b["rect"][1], b["rect"][0]))
    region = []
    for block in after:
        if block.get("kind") == "heading" or block.get("id") in caption_ids:
            break
        if _cell_is_section_head(page, block):
            break
        if _cell_is_prose(page, block):
            break
        region.append(block)
    return region


def _table_rows(page: dict, region: list[dict]) -> list[list[dict]]:
    """Group region blocks into rows by vertical overlap, returning each row's words."""
    groups: list[dict] = []
    for block in sorted(region, key=lambda b: (b["rect"][1], b["rect"][0])):
        y0, y1 = block["rect"][1], block["rect"][3]
        if groups and y0 < groups[-1]["y1"] - TABLE_ROW_OVERLAP:
            group = groups[-1]
            group["blocks"].append(block)
            group["y1"] = max(group["y1"], y1)
        else:
            groups.append({"y0": y0, "y1": y1, "blocks": [block]})
    rows = []
    for group in groups:
        words = []
        seen = set()
        for block in group["blocks"]:
            for word in _cell_block_words(page, block):
                if word.get("i") in seen:
                    continue
                seen.add(word.get("i"))
                words.append(word)
        rows.append(words)
    return rows


def _table_columns(rows: list[list[dict]]) -> list[tuple[float, float]]:
    """Column x-ranges from the table-wide x-projection."""
    all_words = [w for row in rows for w in row if w.get("b")]
    boxes = sorted(((w["b"][0], w["b"][2]) for w in all_words), key=lambda pair: pair[0])
    if not boxes:
        return []
    merged = []
    left, right = boxes[0]
    for x0, x1 in boxes[1:]:
        if x0 - right > TABLE_COLUMN_GAP:
            merged.append((left, right))
            left, right = x0, x1
        else:
            right = max(right, x1)
    merged.append((left, right))
    return merged


def _table_split_row(words: list[dict], cols: list[tuple[float, float]]) -> list[str]:
    """Assign each word to one column, then order inside the cell by y then x."""
    if not cols:
        return []
    buckets: list[list[dict]] = [[] for _ in cols]
    for word in words:
        box = word.get("b")
        if not box:
            continue
        cx = (box[0] + box[2]) / 2
        best = 0
        best_overlap = -1.0
        for index, (x0, x1) in enumerate(cols):
            overlap = min(box[2], x1) - max(box[0], x0)
            if x0 <= cx <= x1:
                overlap = max(overlap, 1.0)
            if overlap > best_overlap:
                best_overlap = overlap
                best = index
        if best_overlap > 0:
            buckets[best].append(word)
        else:
            nearest = min(range(len(cols)), key=lambda index: min(abs(cx - cols[index][0]), abs(cx - cols[index][1])))
            buckets[nearest].append(word)
    cells = []
    for bucket in buckets:
        bucket.sort(key=lambda w: (round(w["b"][1], 3), w["b"][0]))
        cells.append(" ".join(w["t"] for w in bucket).strip())
    return cells


def extract_table_cells(page: dict | None, caption_id: str | None, caption_ids: set[str]) -> tuple[list[list[str]], list[str]]:
    """Cells and footnotes for one table caption.

    Returns `(rows, notes)`. The extraction is deliberately conservative: a table
    whose region cannot be delimited cleanly yields no rows rather than made-up
    cells. Footnoted rows ("a. remaining space reserved…", "NOTE: …") explain the
    table but are not rows, and their x-range spills left of the first column;
    keeping them as notes avoids inventing a column for them.
    """
    if page is None or not caption_id:
        return [], []
    region = _table_region(page, caption_id, caption_ids)
    if not region:
        return [], []
    rows = _table_rows(page, region)
    if not rows:
        return [], []
    texts = [" ".join(w["t"] for w in words).strip() for words in rows]
    notes: list[str] = []
    data_rows: list[list[dict]] = []
    for index, words in enumerate(rows):
        text = texts[index]
        if index > 0 and TABLE_NOTE.match(text):
            notes.append(text)
            continue
        data_rows.append(words)
    if not data_rows:
        return [], notes
    cols = _table_columns(data_rows)
    if len(cols) <= 1:
        # A single-column table, or columns too close for the projection: split by
        # per-row gaps instead.
        out = []
        for words in data_rows:
            cells = []
            for x0, x1 in _cell_x_clusters(words, TABLE_CELL_GAP):
                picked = sorted((w for w in words if w.get("b") and w["b"][0] >= x0 - 0.003 and w["b"][2] <= x1 + 0.003),
                                key=lambda w: (round(w["b"][1], 3), w["b"][0]))
                cells.append(" ".join(w["t"] for w in picked).strip())
            out.append(cells)
        return out, notes
    return [_table_split_row(words, cols) for words in data_rows], notes


def build_table_cells(pages: list[dict], tables: list[dict], figures: list[dict]) -> list[dict]:
    """Attach `rows`/`cols`/`cells`/`notes` to every table row (in place)."""
    caption_ids = {row.get("blockId") for row in [*tables, *figures] if row.get("blockId")}
    by_page = {page["page"]: page for page in pages}
    for row in tables:
        try:
            page_no = int(row.get("page"))
        except (TypeError, ValueError):
            page_no = None
        cells, notes = extract_table_cells(by_page.get(page_no), row.get("blockId"), caption_ids)
        row["rows"] = len(cells)
        row["cols"] = max((len(line) for line in cells), default=0)
        row["cells"] = cells
        row["notes"] = notes
    return tables


# ---------------------------------------------------------------------------
# Commands
# ---------------------------------------------------------------------------

def build(cache: Path, out: Path, profile_path: Path | None, force: bool) -> int:
    started = time.time()
    if not (cache / "doc.json").exists():
        die(f"no document model at {cache}: open the file in the reader first")
    doc, pages = load_pages(cache)
    if not pages:
        die(f"the document model at {cache} has no pages")

    if out.exists() and not force and (out / "kb.json").exists():
        existing = read_json(out / "kb.json")
        if existing.get("sha256") == doc.get("sha256") and existing.get("kbVersion") == KB_VERSION:
            log({"event": "reused", "kbId": existing.get("kbId"), "kbDir": str(out)})
            return 0

    profile = detect_profile(doc, pages)
    if profile_path is not None:
        override = read_json(profile_path)
        profile.update(override)
        profile["overridden"] = True
    log({"event": "profile", "clauseIds": [item["name"] for item in profile["clauseIds"]],
         "normative": [item["name"] for item in profile["normativeWords"][:6]],
         "figure": (profile.get("figureCaption") or {}).get("name"),
         "table": (profile.get("tableCaption") or {}).get("name"),
         "glossary": (profile.get("glossary") or {}).get("title")})

    out.mkdir(parents=True, exist_ok=True)
    (out / "chapters").mkdir(exist_ok=True)
    write_text(out / "profile.json", json.dumps(profile, ensure_ascii=False, indent=1) + "\n")

    sections = build_sections(doc, pages, profile)
    log({"event": "sections", "count": len(sections)})
    chapters = build_chapters(out, doc, pages, sections)
    build_toc(out, sections, chapters)
    log({"event": "chapters", "count": len(chapters)})

    # Captions first: the table/figure regions they delimit tell the clause and
    # term extractors which blocks are cell fragments rather than prose.
    figures, tables = build_captions(pages, profile)
    table_ids = table_block_ids(pages, tables, figures)

    clauses = build_clauses(pages, profile, sections, table_ids)
    write_jsonl(out / "clauses.jsonl", clauses)
    write_jsonl(out / "sections.jsonl", sections)
    log({"event": "clauses", "count": len(clauses), "tableRows": sum(1 for row in clauses if row.get("table"))})

    # `blockId` is what makes a caption citable: an answer can point at the exact
    # block and the citation can be verified mechanically.
    write_text(out / "figures.tsv", "number\ttitle\tpage\tblockId\n" + "".join(f"{row['number']}\t{row['title']}\t{row['page']}\t{row.get('blockId') or ''}\n" for row in figures))
    build_table_cells(pages, tables, figures)
    # `cells` is the JSON cell matrix of the table (one array per row) and `notes`
    # its footnotes; both are single-line JSON so the TSV stays tab-safe.
    def _table_line(entry: dict) -> str:
        cells = json.dumps(entry.get("cells") or [], ensure_ascii=False, separators=(",", ":")) if entry.get("cells") else ""
        notes = json.dumps(entry.get("notes") or [], ensure_ascii=False, separators=(",", ":")) if entry.get("notes") else ""
        return (f"{entry['number']}\t{entry['title']}\t{entry['page']}\t{entry.get('blockId') or ''}"
                f"\t{entry.get('rows', 0)}\t{entry.get('cols', 0)}\t{cells}\t{notes}\n")
    write_text(out / "tables.tsv", "number\ttitle\tpage\tblockId\trows\tcols\tcells\tnotes\n" + "".join(_table_line(row) for row in tables))
    log({"event": "captions", "figures": len(figures), "tables": len(tables),
         "tableCells": sum(1 for row in tables if row.get("cells"))})

    glossary = build_glossary(pages, profile, sections)
    write_text(out / "glossary.tsv", "term\tdefinition\tpage\n" + "".join(
        f"{row['term']}\t{row['definition'].replace(chr(9), ' ')}\t{row['page']}\n" for row in glossary))
    log({"event": "glossary", "count": len(glossary)})

    # Term candidates defined in the prose (outside the glossary chapter): these
    # feed the existing AI-candidate review flow, so the reviewer starts from a
    # list the document actually uses instead of waiting for the model to guess.
    term_candidates = build_term_candidates(pages, [row["term"] for row in glossary], table_ids)
    write_text(out / "terms-auto.tsv", "term\tkind\tpage\tcount\tdefinition\n" + "".join(
        f"{row['term']}\t{row['kind']}\t{row['page']}\t{row['count']}\t{row['definition'].replace(chr(9), ' ')}\n"
        for row in term_candidates))
    log({"event": "terms-auto", "count": len(term_candidates)})

    build_full_text(out, pages)
    index = build_index(out, doc, pages, clauses, sections)
    elapsed = int((time.time() - started) * 1000)

    kb_id = hashlib.sha1(f"{doc.get('sha256')}:{doc.get('pages')}".encode("utf-8")).hexdigest()[:12]
    manifest = {
        "kbVersion": KB_VERSION,
        "builder": BUILDER,
        "kbId": kb_id,
        "kbDir": str(out.resolve()),
        "title": doc.get("fileName"),
        "source": {
            "path": doc.get("path"),
            "fileName": doc.get("fileName"),
            "sha256": doc.get("sha256"),
            "bytes": doc.get("bytes"),
            "pages": doc.get("pages"),
            "extractVersion": doc.get("extractVersion"),
        },
        "cache": str(cache),
        # Millisecond precision: a rebuild of a small document can finish inside the
        # same second as the previous one, and callers (the KB panel, tests) poll
        # `builtAt` to know the new build has landed.
        "builtAt": datetime.now().astimezone().isoformat(timespec="milliseconds"),
        "buildMs": elapsed,
        "profile": profile,
        "stats": {
            "sections": len(sections),
            "chapters": len(chapters),
            "clauses": len(clauses),
            "figures": len(figures),
            "tables": len(tables),
            "glossary": len(glossary),
            "termCandidates": len(term_candidates),
        },
        "index": index,
    }
    write_text(out / "kb.json", json.dumps(manifest, ensure_ascii=False, indent=1) + "\n")
    write_report(out, doc, profile, sections, clauses, figures, tables, glossary, index, elapsed, len(term_candidates))
    log({"event": "done", "kbId": kb_id, "kbDir": str(out), "pages": doc.get("pages"),
         "sections": len(sections), "clauses": len(clauses), "figures": len(figures), "tables": len(tables),
         "glossary": len(glossary), "ms": elapsed})
    return 0


def info(kb_dir: Path) -> int:
    manifest = read_json(kb_dir / "kb.json")
    log({"event": "info", **manifest})
    return 0


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Build a knowledge base from any standards document")
    sub = parser.add_subparsers(dest="cmd", required=True)
    build_cmd = sub.add_parser("build")
    build_cmd.add_argument("cache")
    build_cmd.add_argument("--out", required=True)
    build_cmd.add_argument("--profile", default=None)
    build_cmd.add_argument("--force", action="store_true")
    info_cmd = sub.add_parser("info")
    info_cmd.add_argument("kbdir")
    args = parser.parse_args(argv)
    if args.cmd == "build":
        return build(Path(args.cache), Path(args.out), Path(args.profile) if args.profile else None, args.force)
    if args.cmd == "info":
        return info(Path(args.kbdir))
    return 2


if __name__ == "__main__":
    sys.exit(main())
