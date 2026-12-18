"""Create a small DOCX fixture so the reader's DOCX path can be exercised.

The document mirrors the PDF fixture: a heading, numbered sections, paragraph
text with a compliance clause, so translation and anchoring see realistic input.

    python samples/make_test_docx.py
"""
from pathlib import Path

from docx import Document
from docx.shared import Pt

HERE = Path(__file__).resolve().parent
OUT = HERE / "test-protocol.docx"

SECTIONS = [
    ("2.3 Header Validation", [
        "A responder that detects a header validation failure shall silently drop the packet "
        "and shall increment the local error counter. It shall not generate a negative "
        "acknowledgement, because the requester may be unable to distinguish the failure "
        "from fabric loss.",
        "C2-11: A requester shall treat a silent drop as a timeout, not as a protocol error.",
    ]),
    ("9.6.1.5 Response Processing", [
        "The responder processes a request in the order the requests were received on the "
        "queue pair. Processing order across different queue pairs is not constrained by "
        "this specification.",
        "C9-26: A responder shall not report a completion for a request before all preceding "
        "requests on the same queue pair have been processed to a state from which their "
        "completions cannot be reordered.",
    ]),
    ("9.7 Completion Queues", [
        "A completion queue entry contains an operation code, a status field and a queue pair "
        "context. The consumer shall treat an unknown status value as an error.",
    ]),
]


def main() -> int:
    document = Document()
    document.add_heading("Example Fabric Transport Specification", level=0)
    document.add_paragraph("Release 1.0 - 2026-12-08 (DOCX fixture for the protocol reader)")
    for title, paragraphs in SECTIONS:
        document.add_heading(title, level=1)
        for text in paragraphs:
            paragraph = document.add_paragraph(text)
            paragraph.paragraph_format.space_after = Pt(6)
    document.save(OUT)
    print(f"wrote {OUT} ({OUT.stat().st_size} bytes)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
