#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Assertions on the knowledge-base builder, run against the fixture PDF.

The builder is the part of the plugin that must work for a standard it has never
seen, so its tests check properties rather than exact strings: a profile was
detected, sections cover the page range, requirement statements carry obligation
words, and the search index actually answers queries.
"""
from __future__ import annotations

import json
import sqlite3
import subprocess
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
PDF = ROOT / "samples" / "test-protocol.pdf"
DOCMODEL = ROOT / "py" / "docmodel.py"
KBBUILD = ROOT / "py" / "kb_build.py"

# Test output contains non-ASCII detail strings; a Windows console would raise on
# the default code page.
if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")

FAILURES = []
PASSES = []


def ok(label: str, condition: bool, detail: str = "") -> None:
    if condition:
        PASSES.append(label)
        print(f"     OK   {label}" + (f" — {detail}" if detail else ""))
    else:
        FAILURES.append(label)
        print(f"     FAIL {label}" + (f" — {detail}" if detail else ""))


def run(args: list[str], timeout: int = 300) -> subprocess.CompletedProcess:
    # The scripts force UTF-8 on their own stdout; `replace` is a belt for stray
    # bytes from a third-party library so a cosmetic glitch cannot fail the suite.
    return subprocess.run(
        [sys.executable, *args],
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        timeout=timeout,
    )


def main() -> int:
    print("  -- builder " + "-" * 46)
    if not PDF.exists():
        print("     SKIP builder — fixture PDF missing")
        return 0

    with tempfile.TemporaryDirectory() as temp:
        cache = Path(temp) / "cache"
        out = Path(temp) / "kb"

        built = run([str(DOCMODEL), "build", str(PDF), "--cache", str(cache), "--force"])
        if built.returncode != 0:
            ok("document model builds", False, (built.stderr or "").strip()[:200])
            return 1
        ok("document model builds", (cache / "doc.json").exists())

        kb = run([str(KBBUILD), "build", str(cache), "--out", str(out), "--force"])
        ok("knowledge base builds", kb.returncode == 0, (kb.stderr or "").strip()[:200])
        manifest_path = out / "kb.json"
        if not manifest_path.exists():
            ok("manifest written", False)
            return 1
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))

        print("  -- artifacts " + "-" * 45)
        for name in (
            "profile.json", "REPORT.md", "sections.jsonl", "clauses.jsonl",
            "toc.tsv", "figures.tsv", "tables.tsv", "glossary.tsv", "terms-auto.tsv",
            "full-clean.txt", "index.sqlite",
        ):
            ok(f"artifact {name}", (out / name).exists())
        ok("chapter files written", len(list((out / "chapters").glob("*.txt"))) >= 1)

        print("  -- profile " + "-" * 47)
        profile = manifest["profile"]
        ok("clause id families detected", len(profile["clauseIds"]) >= 1, str([item["name"] for item in profile["clauseIds"]]))
        ok("obligation words detected", any(item["name"] == "shall" for item in profile["normativeWords"]))
        ok("figure caption convention detected", profile.get("figureCaption") is not None, str((profile.get("figureCaption") or {}).get("name")))
        # Tables regressed silently once: a caption pattern that also matched plain
        # numbers made the "dash" family win, and a fix to that pattern left the
        # plain family missing, so every table vanished from the KB while the build
        # still reported success. Pin both the convention and the extraction.
        ok("table caption convention detected", profile.get("tableCaption") is not None, str((profile.get("tableCaption") or {}).get("name")))

        print("  -- content " + "-" * 47)
        stats = manifest["stats"]
        ok("sections extracted", stats["sections"] > 0, f"{stats['sections']} sections")
        ok("requirement paragraphs extracted", stats["clauses"] > 0, f"{stats['clauses']} paragraphs")
        ok("figures extracted", stats["figures"] > 0, f"{stats['figures']} figures")
        ok("tables extracted", stats["tables"] > 0, f"{stats['tables']} tables")

        sections = [json.loads(line) for line in (out / "sections.jsonl").read_text(encoding="utf-8").splitlines() if line.strip()]
        ok("every section has a page", all(isinstance(item.get("page"), int) and item["page"] > 0 for item in sections))
        ok("section ranges are ordered", all(item["endPage"] >= item["page"] for item in sections))

        clauses = [json.loads(line) for line in (out / "clauses.jsonl").read_text(encoding="utf-8").splitlines() if line.strip()]
        ok("every clause has a page", all(item.get("page", 0) > 0 for item in clauses))
        ok("clause ids were captured", any(item["ids"] for item in clauses), str([item["ids"] for item in clauses if item["ids"]][:2]))

        print("  -- table cells " + "-" * 43)
        table_lines = [line.split("\t") for line in (out / "tables.tsv").read_text(encoding="utf-8").splitlines() if line.strip()]
        table_header = table_lines[0]
        ok("tables.tsv carries cell columns", "cells" in table_header and "notes" in table_header, ",".join(table_header))
        table_rows = [dict(zip(table_header, line)) for line in table_lines[1:]]
        filled = [row for row in table_rows if row.get("cells") and json.loads(row["cells"])]
        ok("table cells extracted", len(filled) >= 3, f"{len(filled)} of {len(table_rows)} tables")
        first_table = next((row for row in table_rows if row.get("number") == "1"), None)
        matrix = json.loads(first_table["cells"]) if first_table and first_table.get("cells") else []
        ok("header row is split into cells", bool(matrix) and matrix[0] == ["OpCode", "Name", "Service"], str(matrix[:1]))
        ok("data rows become cell rows", len(matrix) == 4 and matrix[1] == ["0x00", "SEND", "RC or UC"], str(matrix[1:2]))
        ok("rows/cols counters match the matrix", first_table is not None and int(first_table["rows"]) == len(matrix) and int(first_table["cols"]) == 3,
           f"{first_table['rows']}x{first_table['cols']}" if first_table else "missing")
        notes = json.loads(first_table["notes"]) if first_table and first_table.get("notes") else []
        ok("table footnote is a note, not a row", notes[:1] == ["a. Codes not listed here are reserved."], str(notes))
        ok("table notes never leak into the cell matrix", all("reserved." not in cell for row in matrix for cell in row), str(matrix[-1:]))

        print("  -- auto term candidates " + "-" * 35)
        auto_lines = [line.split("\t") for line in (out / "terms-auto.tsv").read_text(encoding="utf-8").splitlines() if line.strip()]
        auto_header = auto_lines[0]
        ok("terms-auto.tsv is written", auto_header == ["term", "kind", "page", "count", "definition"], ",".join(auto_header))
        auto_rows = [dict(zip(auto_header, line)) for line in auto_lines[1:]]
        auto_terms = {row["term"]: row for row in auto_rows}
        ok("a prose-defined term is found", "Requester" in auto_terms and "Completion" in auto_terms, ",".join(auto_terms))
        ok("a candidate carries its page and count", auto_terms.get("Requester", {}).get("page") == "4" and int(auto_terms.get("Requester", {}).get("count", 0)) > 0,
           json.dumps(auto_terms.get("Requester", {}), ensure_ascii=False)[:80])
        ok("the definition is the defining sentence", "endpoint" in auto_terms.get("Requester", {}).get("definition", "")
           and "Responder:" not in auto_terms.get("Requester", {}).get("definition", ""), auto_terms.get("Requester", {}).get("definition", "")[:60])
        ok("clause ids are not terms", not any(row["term"] in {"C1-01", "C1-02", "C2-07", "C9-26"} for row in auto_rows), ",".join(row["term"] for row in auto_rows))
        glossary_terms = set()
        glossary_lines = (out / "glossary.tsv").read_text(encoding="utf-8").splitlines()
        for line in glossary_lines[1:]:
            if line.strip():
                glossary_terms.add(line.split("\t")[0].lower())
        ok("candidates never duplicate the glossary", all(row["term"].lower() not in glossary_terms for row in auto_rows))

        print("  -- search index " + "-" * 41)
        connection = sqlite3.connect(out / "index.sqlite")
        try:
            pages = connection.execute("SELECT count(*) FROM pages_fts").fetchone()[0]
            ok("pages indexed", pages > 0, f"{pages} pages")
            hits = connection.execute(
                "SELECT page FROM pages_fts WHERE pages_fts MATCH ? ORDER BY bm25(pages_fts) LIMIT 3",
                ('"shall"',),
            ).fetchall()
            ok("full text search answers", len(hits) > 0, f"{len(hits)} hits")
            ok("search hits carry a page", all(row[0] > 0 for row in hits))
        finally:
            connection.close()

    table_cell_unit()
    term_candidate_unit()
    docx_pagination_unit()
    semantic_fingerprint_unit()

    total = len(PASSES) + len(FAILURES)
    print(f"\n  builder: {len(PASSES)}/{total} passed")
    return 0 if not FAILURES else 1


def semantic_fingerprint_unit() -> None:
    """Semantic index staleness: content edits and embedding-model changes."""
    import importlib.util

    print("  -- semantic index fingerprints (unit) " + "-" * 25)
    spec = importlib.util.spec_from_file_location("embed_unit", ROOT / "py" / "embed.py")
    assert spec is not None and spec.loader is not None
    embed = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(embed)
    rows = [{"blockId": "p1b1", "quote": "The responder shall drop the packet."}, {"blockId": "p1b2", "quote": "The requester shall retry."}]
    edited = [{"blockId": "p1b1", "quote": "The responder must drop the packet."}, {"blockId": "p1b2", "quote": "The requester shall retry."}]
    ok("an unchanged row set hashes the same", embed.source_hash(rows) == embed.source_hash([dict(row) for row in rows]))
    # "shall" -> "must": same blockId, same length (20 -> 20 for the quote); the old
    # length-only fingerprint did not change and the index stayed marked current.
    ok("a same-length wording edit changes the fingerprint", embed.source_hash(rows) != embed.source_hash(edited), f"{embed.source_hash(rows)} vs {embed.source_hash(edited)}")

    with tempfile.TemporaryDirectory() as tmp:
        kb = Path(tmp) / "kb"
        kb.mkdir()
        (kb / "clauses.jsonl").write_text("\n".join(json.dumps(row) for row in rows) + "\n", encoding="utf-8")
        model_a = Path(tmp) / "model-a"
        model_b = Path(tmp) / "model-b"
        for index, model in enumerate((model_a, model_b)):
            (model / "onnx").mkdir(parents=True)
            (model / "tokenizer.json").write_text('{"model": {"type": "BPE"}}', encoding="utf-8")
            (model / "onnx" / "model_quantized.onnx").write_bytes(b"onnx-" + bytes([index]) * 32)

        def write_index(source_hash: str, stamp: str) -> None:
            artifact = kb / "semantic.sqlite"
            if artifact.exists():
                artifact.unlink()
            connection = sqlite3.connect(str(artifact))
            try:
                connection.execute("CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT)")
                connection.execute("CREATE TABLE clause_vectors (id INTEGER PRIMARY KEY, blockId TEXT, page INTEGER, section TEXT, kind TEXT, vec BLOB)")
                meta = {"version": "1", "model": model_a.name, "dim": "384", "clauses": "2", "sourceHash": source_hash, "builtAt": "now", "buildMs": "1"}
                if stamp:
                    meta["modelStamp"] = stamp
                connection.executemany("INSERT INTO meta VALUES (?,?)", list(meta.items()))
                connection.executemany("INSERT INTO clause_vectors VALUES (?,?,?,?,?,?)", [(i, row["blockId"], 1, "s1", "requirement", b"\0" * 8) for i, row in enumerate(rows)])
                connection.commit()
            finally:
                connection.close()

        stamp_a = embed.model_stamp(model_a)
        stamp_b = embed.model_stamp(model_b)
        ok("the model stamp identifies the model files", bool(stamp_a) and bool(stamp_b) and stamp_a != stamp_b, f"{stamp_a} vs {stamp_b}")
        write_index(embed.source_hash(rows), stamp_a)
        current = embed.status(kb, model_a)
        ok("a matching index reports fresh", current["available"] is True and current["stale"] is False and current.get("modelChanged") is False, json.dumps(current))
        # Different model with the same (384) dimension: the old code only compared
        # the source hash, so it reported fresh and dotted vectors across models.
        other = embed.status(kb, model_b)
        ok("a different embedding model is detected even at the same dimension", other["stale"] is True and other["modelChanged"] is True and other["sourceChanged"] is False, json.dumps(other))
        # Replaced model files under the same directory name also invalidate.
        (model_a / "onnx" / "model_quantized.onnx").write_bytes(b"replaced-" + b"x" * 40)
        replaced = embed.status(kb, model_a)
        ok("replaced model files under the same name invalidate the index", replaced["stale"] is True and replaced["modelChanged"] is True, json.dumps(replaced))
        # Same-length edit in the KB while the model stays the same.
        (kb / "clauses.jsonl").write_text("\n".join(json.dumps(row) for row in edited) + "\n", encoding="utf-8")
        write_index(embed.source_hash(rows), embed.model_stamp(model_b))
        changed = embed.status(kb, model_b)
        ok("a same-length clause edit in the KB is detected as stale", changed["stale"] is True and changed["sourceChanged"] is True and changed["modelChanged"] is False, json.dumps(changed))
        # An index without a stamp predates the check and is rebuilt once.
        write_index(embed.source_hash(edited), "")
        legacy = embed.status(kb, model_b)
        ok("an index without a model stamp is stale once", legacy["stale"] is True and legacy["modelChanged"] is True, json.dumps(legacy))


def docx_pagination_unit() -> None:
    """A multi-page DOCX must not duplicate blocks across pages."""
    import importlib.util

    print("  -- docx pagination (unit) " + "-" * 34)
    try:
        from docx import Document
    except ImportError:
        ok("python-docx is installed for the pagination test", False, "pip install python-docx")
        return
    spec = importlib.util.spec_from_file_location("docxmodel_unit", ROOT / "py" / "docxmodel.py")
    assert spec is not None and spec.loader is not None
    dm = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(dm)
    with tempfile.TemporaryDirectory() as tmp:
        docx_path = Path(tmp) / "long.docx"
        document = Document()
        for number in range(1, 61):
            document.add_paragraph(f"Paragraph {number:02d} " + ("queue pair state transition requires a valid header. " * 4))
        document.save(str(docx_path))
        cache = Path(tmp) / "cache"
        cache.mkdir()
        dm.build(docx_path, cache, True, None)
        meta = json.loads((cache / "doc.json").read_text(encoding="utf-8"))
        pages = [json.loads((cache / "pages" / f"p{n:04d}.json").read_text(encoding="utf-8")) for n in range(1, meta["pages"] + 1)]
        blocks = [block for page in pages for block in page["blocks"]]
        texts = [block["text"] for block in blocks]
        ok("multi-page DOCX produces several pages", meta["pages"] >= 2, f'{meta["pages"]} pages')
        ok("each paragraph appears exactly once", len(blocks) == 60 and len(set(texts)) == 60, f"{len(blocks)} blocks, {len(set(texts))} distinct")
        ok("no page carries the whole document", all(len(page["blocks"]) < 60 for page in pages), str([len(page["blocks"]) for page in pages]))
        ok("block ids are unique across pages", len({block["id"] for block in blocks}) == len(blocks))
        ok("each block's word range lies inside its own page", all(0 <= block["wordFrom"] <= block["wordTo"] < len(page["words"]) for page in pages for block in page["blocks"]),
           str([(page["page"], len(page["words"]), len(page["blocks"])) for page in pages][:4]))
        ok("page text is the page's own blocks", all(page["text"] == "\n".join(block["text"] for block in page["blocks"]) for page in pages))
        ok("block count matches the reported stats", meta["stats"]["blocks"] == len(blocks), f'{meta["stats"]["blocks"]} vs {len(blocks)}')


def term_candidate_unit() -> None:
    """Auto term candidates on synthetic prose and table cells."""
    import importlib.util

    print("  -- auto term candidates (unit) " + "-" * 28)
    spec = importlib.util.spec_from_file_location("kb_build_unit", KBBUILD)
    kb = importlib.util.module_from_spec(spec)
    assert spec.loader is not None
    spec.loader.exec_module(kb)

    blocks = [
        {"id": "p1b0", "kind": "para", "text": "Requester: the endpoint that issues a request message. More later."},
        {"id": "p1b1", "kind": "para", "text": "Remote Direct Memory Access (RDMA) allows direct access."},
        {"id": "p1b2", "kind": "para", "text": "BootAgent (OS) is started by the platform."},
        {"id": "p1b3", "kind": "para", "text": "Bits: 15-12 11-8 7-0 15-0"},
        {"id": "p1b4", "kind": "para", "text": "C1-01: An implementation shall support at least one service type."},
        {"id": "p1b5", "kind": "para", "text": "This is a sentence that should not define a term."},
    ]
    page = {"page": 1, "blocks": blocks, "text": "\n".join(block["text"] for block in blocks)}
    rows = kb.build_term_candidates([page], [], set())
    terms = {row["term"] for row in rows}
    ok("a colon definition is a candidate", "Requester" in terms, ",".join(sorted(terms)))
    ok("an expanded acronym is a candidate", "RDMA" in terms, ",".join(sorted(terms)))
    ok("a mismatched acronym is rejected", "OS" not in terms, ",".join(sorted(terms)))
    ok("a table cell is not a definition", "Bits" not in terms, ",".join(sorted(terms)))
    ok("a clause id is not a term", "C1-01" not in terms, ",".join(sorted(terms)))
    ok("a stop word start is rejected", "This" not in terms, ",".join(sorted(terms)))
    ok("the definition keeps only the first sentence", next((row["definition"] for row in rows if row["term"] == "Requester"), "") == "the endpoint that issues a request message.",
       next((row["definition"] for row in rows if row["term"] == "Requester"), ""))
    ok("glossary terms are excluded", all(row["term"] != "Requester" for row in kb.build_term_candidates([page], ["Requester"], set())),
       ",".join(row["term"] for row in kb.build_term_candidates([page], ["Requester"], set())))
    skipped = kb.build_term_candidates([page], [], {"p1b0"})
    ok("skipped blocks are skipped", all(row["term"] != "Requester" for row in skipped), ",".join(sorted(row["term"] for row in skipped)))


def table_cell_unit() -> None:
    """Cell extraction on a hand-built page: wrapped cell, two-column row, prose stop."""
    import importlib.util

    print("  -- table cells (unit) " + "-" * 37)
    spec = importlib.util.spec_from_file_location("kb_build_unit", KBBUILD)
    kb = importlib.util.module_from_spec(spec)
    assert spec.loader is not None
    spec.loader.exec_module(kb)

    def word(index: int, text: str, x0: float, y0: float, x1: float, y1: float) -> dict:
        return {"i": index, "t": text, "b": [x0, y0, x1, y1]}

    words = [
        # caption
        word(0, "Table", 0.10, 0.10, 0.13, 0.112), word(1, "7", 0.14, 0.10, 0.15, 0.112),
        word(2, "Test", 0.16, 0.10, 0.18, 0.112), word(3, "table", 0.19, 0.10, 0.23, 0.112),
        # header row: two blocks at the same y
        word(4, "Field", 0.10, 0.15, 0.15, 0.162), word(5, "Meaning", 0.40, 0.15, 0.48, 0.162),
        # data row: the first cell wraps onto a second line
        word(6, "Long", 0.10, 0.20, 0.13, 0.212), word(7, "field", 0.135, 0.20, 0.165, 0.212),
        word(8, "name", 0.10, 0.22, 0.13, 0.232),
        word(9, "some", 0.40, 0.20, 0.44, 0.212), word(10, "description", 0.45, 0.20, 0.52, 0.212),
        # footnote
        word(11, "a.", 0.10, 0.25, 0.115, 0.260), word(12, "Reserved", 0.12, 0.25, 0.16, 0.260),
        # a paragraph after the table: must end the region
        word(13, "This", 0.10, 0.30, 0.14, 0.312), word(14, "is", 0.145, 0.30, 0.16, 0.312),
        word(15, "a", 0.165, 0.30, 0.172, 0.312), word(16, "paragraph", 0.18, 0.30, 0.24, 0.312),
        word(17, "of", 0.245, 0.30, 0.26, 0.312), word(18, "text", 0.265, 0.30, 0.30, 0.312),
        word(19, "that", 0.305, 0.30, 0.34, 0.312), word(20, "runs", 0.345, 0.30, 0.38, 0.312),
        word(21, "across", 0.385, 0.30, 0.43, 0.312), word(22, "the", 0.435, 0.30, 0.46, 0.312),
        word(23, "page", 0.465, 0.30, 0.50, 0.312), word(24, "width.", 0.505, 0.30, 0.56, 0.312),
    ]
    blocks = [
        {"id": "p1b0", "rect": [0.10, 0.10, 0.24, 0.113], "kind": "para", "heading": 0, "text": "Table 7 Test table", "textNorm": "Table 7 Test table"},
        {"id": "p1b1", "rect": [0.10, 0.15, 0.16, 0.163], "kind": "para", "heading": 0, "text": "Field", "textNorm": "Field"},
        {"id": "p1b2", "rect": [0.40, 0.15, 0.49, 0.163], "kind": "para", "heading": 0, "text": "Meaning", "textNorm": "Meaning"},
        {"id": "p1b3", "rect": [0.10, 0.20, 0.17, 0.233], "kind": "para", "heading": 0, "text": "Long field name", "textNorm": "Long field name"},
        {"id": "p1b4", "rect": [0.40, 0.20, 0.53, 0.213], "kind": "para", "heading": 0, "text": "some description", "textNorm": "some description"},
        {"id": "p1b5", "rect": [0.10, 0.25, 0.17, 0.262], "kind": "para", "heading": 0, "text": "a. Reserved", "textNorm": "a. Reserved"},
        {"id": "p1b6", "rect": [0.10, 0.30, 0.57, 0.313], "kind": "para", "heading": 0, "text": "This is a paragraph of text that runs across the page width.", "textNorm": "This is a paragraph of text that runs across the page width."},
    ]
    page = {"page": 1, "words": words, "blocks": blocks}
    rows, notes = kb.extract_table_cells(page, "p1b0", {"p1b0"})
    ok("two columns are detected", all(len(row) == 2 for row in rows), str([len(row) for row in rows]))
    ok("the header row is one row", rows[:1] == [["Field", "Meaning"]], str(rows[:1]))
    ok("the wrapped cell is joined in order", len(rows) > 1 and rows[1][0] == "Long field name", str(rows[1:2]))
    ok("the second cell keeps its text", len(rows) > 1 and rows[1][1] == "some description", str(rows[1:2]))
    ok("the footnote becomes a note", notes == ["a. Reserved"], str(notes))
    ok("the paragraph ends the region", len(rows) == 2, f"{len(rows)} row(s)")


if __name__ == "__main__":
    sys.exit(main())
