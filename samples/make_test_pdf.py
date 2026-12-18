#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Generate a small synthetic protocol PDF used as a deterministic fixture.

It mimics the shape the reader must handle: a cover page, a printed table of
contents, numbered chapters/sections, body paragraphs with hyphenated line
breaks, a compliance-rule clause (``C9-26:``) and a figure/table list. Twelve
pages is enough to exercise paging, outline jumping and search without a
1000-page download.

    python samples/make_test_pdf.py
"""
from __future__ import annotations

from pathlib import Path

import fitz

HERE = Path(__file__).resolve().parent
OUT = HERE / "test-protocol.pdf"

PAGE_W, PAGE_H = 612, 792
MARGIN_X = 72
BODY_TOP = 96
BODY_BOTTOM = 720

TITLE = "Example Fabric Transport Specification"
VERSION = "Release 1.0 - 2026-12-08"

CHAPTERS = [
    (
        "Chapter 1: Introduction",
        [
            ("1.1 Scope", [
                "This specification defines the example fabric transport layer: the packet formats, "
                "the queue pair model and the compliance rules a conforming implementation shall follow.",
                "The transport is designed for lossless fabrics and therefore relies on credit-based flow "
                "control and on a bounded reordering window at the receiver.",
                "The queue pair state transitions are shown in Figure 1, and Table 1 lists the "
                "operation code assignments.",
            ]),
            ("1.2 Terminology", [
                "Requester: the endpoint that issues a request message. Responder: the endpoint that "
                "executes the request and returns one response message.",
                "Completion: the receiver-side signal that a work request has finished. A completion "
                "does not imply that the peer has observed the update.",
                "Figure 1 Queue pair state transitions",
            ]),
            ("1.3 Conformance", [
                "C1-01: An implementation shall support at least one reliable service type.",
                "C1-02: An implementation may omit the unreliable datagram service type.",
            ]),
        ],
    ),
    (
        "Chapter 2: Packet Formats",
        [
            ("2.1 Base Transport Header", [
                "Every request and response carries a 12-byte base transport header. The header contains "
                "the operation code, the destination queue pair number and a 24-bit packet sequence number.",
                "The reserved fields shall be transmitted as zero and shall be ignored on reception, so "
                "that later extensions can assign meaning to them without a version change.",
                "Figure 2 Base transport header layout",
            ]),
            ("2.2 Extended Transport Headers", [
                "Extended headers follow the base header in a fixed order. The presence of each extended "
                "header is derived from the operation code; implementations shall not infer it from the "
                "packet length.",
                "C2-07: When an extended header is present, the invariant CRC shall cover it.",
            ]),
            ("2.3 Header Validation", [
                "A responder that detects a header validation failure shall silently drop the packet and "
                "shall increment the local error counter. It shall not generate a negative acknowledgement, "
                "because the requester may be unable to distinguish the failure from fabric loss.",
                "Figure 3 Completion queue entry layout",
            ]),
        ],
    ),
    (
        "Chapter 9: Transport Behaviour",
        [
            ("9.6.1.5 Response Processing", [
                "The responder processes a request in the order the requests were received on the queue "
                "pair. Processing order across different queue pairs is not constrained by this "
                "specification.",
                "C9-26: A responder shall not report a completion for a request before all preceding "
                "requests on the same queue pair have been processed to a state from which their "
                "completions cannot be reordered.",
                "9.6.1.5.1 Retry Semantics. When a retry is requested, the requester shall reuse the same "
                "packet sequence number so that the responder can detect the duplicate.",
            ]),
            ("9.7 Completion Queues", [
                "A completion queue entry contains an operation code, a status field and a queue pair "
                "context. The consumer shall treat an unknown status value as an error.",
                "C9-31: A completion queue shall retain entries until the consumer polls them; it shall not "
                "discard entries when a doorbell is rung.",
            ]),
        ],
    ),
]

# List-of-figures targets must match the pages the captions really sit on: cover 1,
# TOC 2, then one page per section (see `planned` in main). Figure 1 lands on the
# 1.2 Terminology page, Figure 2 on 2.1, Figure 3 on 2.3, Table 1 on 2.1, Table 2
# on 9.6.1.5.
FIGURES = [
    (1, "Queue pair state transitions", 4),
    (2, "Base transport header layout", 6),
    (3, "Completion queue entry layout", 8),
]
TABLES = [
    (1, "Operation code assignments", 6),
    (2, "Status field values", 9),
    (3, "Completion queue entry fields", 10),
]


def cover(page: fitz.Page) -> None:
    page.insert_text((MARGIN_X, 240), TITLE, fontsize=24, fontname="hebo", color=(0.1, 0.2, 0.35))
    page.insert_text((MARGIN_X, 280), VERSION, fontsize=13, fontname="helv", color=(0.25, 0.3, 0.35))
    page.insert_text((MARGIN_X, 320), "Example Fabric Trade Association", fontsize=11, fontname="helv")
    page.insert_text(
        (MARGIN_X, 700),
        "This fixture is generated by samples/make_test_pdf.py. It is not a real standard.",
        fontsize=8,
        fontname="heit",
        color=(0.45, 0.45, 0.45),
    )


def toc_page(page: fitz.Page, entries: list[tuple[int, str, int]]) -> None:
    page.insert_text((MARGIN_X, 110), "Table of Contents", fontsize=16, fontname="hebo")
    y = 150
    for _level, text, target in entries:
        dots = "." * max(4, 68 - len(text))
        page.insert_text((MARGIN_X, y), f"{text} {dots} {target}", fontsize=9.5, fontname="helv")
        y += 18


# A small real table per section, so the knowledge base can exercise cell
# extraction (columns, wrapped cells, a footnote) rather than only caption lines.
# `columns` are absolute x positions; a value that needs more width wraps like a
# cell does in a real standard.
TABLE_SPECS: dict[str, dict] = {
    "2.1 Base Transport Header": {
        "caption": "Table 1 Operation code assignments",
        "columns": [MARGIN_X, MARGIN_X + 120, MARGIN_X + 260],
        "header": ["OpCode", "Name", "Service"],
        "rows": [
            ["0x00", "SEND", "RC or UC"],
            ["0x01", "RDMA WRITE", "RC"],
            ["0x04", "SEND", "UD"],
        ],
        "note": "a. Codes not listed here are reserved.",
    },
    "9.6.1.5 Response Processing": {
        "caption": "Table 2 Status field values",
        "columns": [MARGIN_X, MARGIN_X + 120, MARGIN_X + 230],
        "header": ["Status", "Value", "Meaning"],
        "rows": [
            ["Success", "0x00", "Completed successfully."],
            ["Timeout", "0x10", "Retry limit exceeded."],
        ],
        "note": None,
    },
    "9.7 Completion Queues": {
        "caption": "Table 3 Completion queue entry fields",
        "columns": [MARGIN_X, MARGIN_X + 120, MARGIN_X + 230],
        "header": ["Field", "Bits", "Description"],
        "rows": [
            ["OpCode", "8", "The operation code of the completed request."],
            ["Status", "8", "The completion status."],
            ["WQE", "16", "The work queue element address."],
        ],
        "note": "a. Bits are counted from the most significant bit.",
    },
}


def draw_table(page: fitz.Page, y: float, spec: dict) -> float:
    """Draw one table: caption, header, rows and an optional footnote."""
    page.insert_text((MARGIN_X, y), spec["caption"], fontsize=10, fontname="hebo")
    y += 18
    columns = spec["columns"]
    for row in [spec["header"], *spec["rows"]]:
        for index, cell in enumerate(row):
            if index < len(columns):
                page.insert_text((columns[index], y), cell, fontsize=9, fontname="helv")
        y += 14
    if spec.get("note"):
        page.insert_text((MARGIN_X, y + 2), spec["note"], fontsize=8.5, fontname="heit", color=(0.35, 0.35, 0.35))
        y += 12
    return y + 10


def body_page(page: fitz.Page, heading: str | None, paragraphs: list[str], page_no: int, rule: bool) -> None:
    # Page decoration that the extractor must strip: running header and footer page number.
    page.insert_text((MARGIN_X, 60), TITLE, fontsize=8, fontname="helv", color=(0.5, 0.5, 0.5))
    page.insert_text((PAGE_W - MARGIN_X - 30, 60), "Proprietary", fontsize=8, fontname="helv", color=(0.5, 0.5, 0.5))
    page.insert_text((PAGE_W / 2 - 12, 750), str(page_no), fontsize=9, fontname="helv", color=(0.4, 0.4, 0.4))

    y = BODY_TOP
    if heading:
        page.insert_text((MARGIN_X, y), heading, fontsize=13, fontname="hebo")
        y += 26
    for text in paragraphs:
        # Wrap at ~78 characters to force multi-line paragraphs (and hyphenation points).
        words = text.split()
        line = ""
        for word in words:
            if len(line) + len(word) + 1 > 78:
                page.insert_text((MARGIN_X, y), line, fontsize=10, fontname="helv")
                y += 15
                line = word
            else:
                line = f"{line} {word}".strip()
        if line:
            page.insert_text((MARGIN_X, y), line, fontsize=10, fontname="helv")
            y += 22
    spec = TABLE_SPECS.get(heading or "")
    if spec is not None:
        y = draw_table(page, y + 4, spec)
    if rule:
        page.insert_text((MARGIN_X, y + 6), "NOTE - This page is part of the synthetic fixture.", fontsize=8.5,
                         fontname="heit", color=(0.4, 0.4, 0.4))


def main() -> int:
    doc = fitz.open()
    pages: list[fitz.Page] = []
    pages.append(doc.new_page(width=PAGE_W, height=PAGE_H))
    cover(pages[-1])
    # The printed TOC is page 2 and is written once every other page number is
    # known. Keep its index, not the Page object: PyMuPDF page handles are not
    # guaranteed to survive later new_page() calls, and doc[1] is stable.
    doc.new_page(width=PAGE_W, height=PAGE_H)

    # Reserve the two list pages so their numbers are known before writing the TOC.
    planned = 2 + 2 + sum(1 + len(sections) for _, sections in CHAPTERS)
    fig_page, tab_page = planned + 1, planned + 2

    outline: list[list] = [[1, "Chapter 1: Introduction", 4]]

    page_no = 3
    outline_map: dict[str, int] = {}
    current_outline: list[list] = []
    for chapter_title, sections in CHAPTERS:
        chapter_page = page_no
        current_outline.append([1, chapter_title, chapter_page])
        for index, (heading, paragraphs) in enumerate(sections):
            p = doc.new_page(width=PAGE_W, height=PAGE_H)
            pages.append(p)
            body_page(p, heading, paragraphs, page_no, rule=True)
            outline_map[heading] = page_no
            current_outline.append([2, heading, page_no])
            if index == len(sections) - 1:
                # leave room: next chapter starts on a new page
                pass
            page_no += 1

    # Figure/table list pages (front matter style, after the chapters in this fixture).
    for kind, rows in (("List of Figures", FIGURES), ("List of Tables", TABLES)):
        p = doc.new_page(width=PAGE_W, height=PAGE_H)
        pages.append(p)
        p.insert_text((MARGIN_X, 110), kind, fontsize=16, fontname="hebo")
        y = 150
        for number, title, target in rows:
            label = "Figure" if kind.endswith("Figures") else "Table"
            dots = "." * max(4, 60 - len(title))
            p.insert_text((MARGIN_X, y), f"{label} {number} {title} {dots} {target}", fontsize=10, fontname="helv")
            y += 20
        page_no += 1

    # The printed TOC on page 2, now that every page number is fixed.
    toc_entries: list[tuple[int, str, int]] = []
    for chapter_title, sections in CHAPTERS:
        toc_entries.append((1, chapter_title, outline_map.get(sections[0][0], 4)))
        for heading, _ in sections:
            toc_entries.append((2, heading, outline_map.get(heading, 4)))
    toc_page(doc[1], toc_entries)

    doc.set_toc([[level, text, page] for level, text, page in toc_entries])
    doc.set_metadata({"title": TITLE, "author": "fixture", "subject": "synthetic protocol fixture"})
    doc.save(OUT, deflate=True, garbage=3)
    total = doc.page_count
    doc.close()
    print(f"wrote {OUT} ({OUT.stat().st_size} bytes, {total} pages)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
