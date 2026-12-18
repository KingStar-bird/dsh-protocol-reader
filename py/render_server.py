#!/usr/bin/env python3
"""Persistent page renderer.

Why this exists
===============

The reader used to spawn ``python docmodel.py render ...`` once per request. That
works, but essentially every request paid a fixed cost larger than the work:

    measured on the 1981-page IB specification, 144 dpi, cold page
    ---------------------------------------------------------------
    python process start        56 ms
    import PyMuPDF             177 ms
    open the document          200 ms
    render + PNG encode        ~60 ms
    ---------------------------------------------------------------
    total per cold page        ~730 ms end to end

Only the last line is real work. This process stays alive, keeps the rendered
document open, and reuses one PyMuPDF import, so the same page costs the render
plus the encode and nothing else.

Protocol
========

One JSON object per line, stdin for requests and stdout for events. Every
response echoes the request's ``id`` so the Host can keep several requests in
flight.

    -> {"id":1,"op":"render","cache":"C:/x/4041ce151c","pages":[10,11],"dpi":144}
    <- {"id":1,"event":"image","page":10,"path":"...","bytes":241000,"cached":0,"ms":48}
    <- {"id":1,"event":"done","count":2,"ms":97}

    -> {"id":2,"op":"ping"}
    <- {"id":2,"event":"pong","docs":1,"uptimeMs":51000}

    -> {"op":"shutdown"}

A failing request becomes ``{"event":"error",...}``; the process keeps running,
because one unreadable page must not cost the caller its warm process.

Design rules worth keeping
==========================

* **Atomic writes.** The Host treats "file exists and is non-empty" as a valid
  cache entry. A crash halfway through a write must not leave a truncated PNG
  behind, so images are written to a temporary sibling and renamed into place.
* **Colour-aware encoding.** Rendering a text page in greyscale is 2x faster to
  encode and half the size on disk, and is visually identical because the page is
  black on white anyway. Pages carrying colour (a figure, a coloured link) are
  rendered in RGB. A cheap low-resolution probe decides, so colour is never lost.
* **Reopen on rebuild.** ``doc.json`` is stamped (mtime + size); when it changes
  the document is reopened, so a ``--force`` rebuild cannot serve stale renders.
"""
from __future__ import annotations

import io
import json
import os
import sys
import time
from pathlib import Path

#: Exit when nothing has been asked of us for this long. The Host has its own
#: idle timer; this is the backstop for the case where the Host dies.
IDLE_EXIT_S = 600.0

#: Rendering below this many pixels is not worth a colour probe.
PROBE_MIN_DPIX = 1

#: A pixel counts as "coloured" when its extreme channel spread exceeds this.
CHROMA_SPREAD = 12

#: Fraction of sampled probe pixels that must be coloured for the page to be
#: rendered in RGB. Deliberately low: a coloured link or a coloured rule in a
#: figure is meaningful, while anti-aliasing noise on black text is not.
CHROMA_RATIO = 0.0004


#: zlib level used for colour pages. Measured on the IB specification at 110/144/
#: 198 dpi against MuPDF's own PNG writer, which is the alternative:
#:
#:     dpi   MuPDF PNG        Pillow level 2     size penalty
#:     110   48 ms / 209 KB   31 ms / 260 KB    +24%
#:     144   75 ms / 283 KB   44 ms / 348 KB    +23%
#:     198  132 ms / 374 KB   75 ms / 439 KB    +17%
#:
#: Level 1 is a few ms faster but ~45% larger; level 4 is slower for no space
#: gain. Level 2 is the knee, and page latency is what the reader feels on every
#: scroll while disk is invisible.
PNG_COMPRESS_LEVEL = 2


def emit(payload: dict) -> None:
    """Write one JSON line and flush immediately (the Host reads line by line)."""
    sys.stdout.write(json.dumps(payload, ensure_ascii=False) + "\n")
    sys.stdout.flush()


def log(message: str) -> None:
    """Report a non-fatal event."""
    emit({"event": "log", "message": message})


def write_atomic(target: Path, data: bytes) -> int:
    """Write ``data`` to ``target`` through a temporary sibling.

    Returns the number of bytes written. The rename is atomic on both NTFS and
    POSIX, so a reader never observes a partial file.
    """
    target.parent.mkdir(parents=True, exist_ok=True)
    temporary = target.with_name(f".{target.name}.{os.getpid()}.tmp")
    try:
        with open(temporary, "wb") as handle:
            handle.write(data)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(temporary, target)
    finally:
        try:
            if temporary.exists():
                temporary.unlink()
        except OSError:
            pass
    return len(data)


def _import_fitz():
    try:
        import pymupdf as fitz  # newer wheels rename the module
    except ImportError:  # pragma: no cover
        import fitz  # type: ignore
    return fitz


def page_has_colour(doc, page_number: int, fitz) -> bool:
    """Cheaply decide whether one page needs an RGB render.

    A tiny pixmap is rendered and sampled on a stride. At 36 dpi a page is a few
    hundred KB of pixels and the whole check costs about a millisecond, against
    the ~30 ms the decision saves on a text page and the colour it preserves on a
    figure page.
    """
    try:
        probe = doc[page_number - 1].get_pixmap(dpi=36, alpha=False)
    except Exception:  # noqa: BLE001 - a probe failure must not fail the render
        return True
    samples = probe.samples
    if not samples:
        return True
    stride = 3 * 7  # every seventh pixel, keeps the scan cheap
    coloured = 0
    total = 0
    for offset in range(0, len(samples) - stride, stride):
        red = samples[offset]
        green = samples[offset + 1]
        blue = samples[offset + 2]
        total += 1
        if max(red, green, blue) - min(red, green, blue) > CHROMA_SPREAD:
            coloured += 1
    if total == 0:
        return True
    return (coloured / total) > CHROMA_RATIO


class OpenDocument:
    """One document held open, keyed by its cache directory."""

    def __init__(self, cache: Path, kind: str, doc, meta: dict, stamp) -> None:
        self.cache = cache
        self.kind = kind
        self.doc = doc
        self.meta = meta
        self.stamp = stamp
        self.pages = int(meta.get("pages") or 0)

    def close(self) -> None:
        if self.doc is not None:
            try:
                self.doc.close()
            except Exception:  # noqa: BLE001
                pass
            self.doc = None


class RenderServer:
    """The stateful part: documents stay open across requests."""

    def __init__(self) -> None:
        self.documents: dict[str, OpenDocument] = {}
        self.started = time.time()
        self.fitz = None

    # ---------------------------------------------------------------- documents

    def _stamp_of(self, cache: Path):
        info = (cache / "doc.json").stat()
        return (info.st_mtime_ns, info.st_size)

    def open_document(self, cache_dir: str) -> OpenDocument:
        """Return the cached document, reopening it when the model changed."""
        cache = Path(cache_dir)
        stamp = self._stamp_of(cache)
        existing = self.documents.get(cache_dir)
        if existing is not None and existing.stamp == stamp:
            return existing
        if existing is not None:
            existing.close()
            self.documents.pop(cache_dir, None)

        meta = json.loads((cache / "doc.json").read_text(encoding="utf-8"))
        extract = str(meta.get("extractVersion") or "")
        if extract.startswith("docxmodel"):
            document = OpenDocument(cache, "docx", None, meta, stamp)
        else:
            if self.fitz is None:
                self.fitz = _import_fitz()
            pdf_path = Path(str(meta["path"]))
            if not pdf_path.exists():
                raise FileNotFoundError(f"source PDF moved or deleted: {pdf_path}")
            handle = self.fitz.open(pdf_path)
            document = OpenDocument(cache, "pdf", handle, meta, stamp)
        self.documents[cache_dir] = document
        return document

    # ------------------------------------------------------------------ renders

    def _encode_pdf_page(self, document: OpenDocument, page: int, dpi: int) -> bytes:
        if page_has_colour(document.doc, page, self.fitz):
            return self._encode_rgb(document.doc[page - 1].get_pixmap(dpi=dpi))
        # A text page rendered in greyscale is visually identical (black on white)
        # and both half the encode time and half the file size. MuPDF's own writer
        # is already fast for a single channel, and produces the smallest file.
        grey = document.doc[page - 1].get_pixmap(dpi=dpi, colorspace=self.fitz.csGRAY)
        return grey.tobytes("png")

    def _encode_rgb(self, pixmap) -> bytes:
        """Encode an RGB pixmap, preferring Pillow's zlib when it is available."""
        try:
            from PIL import Image  # noqa: PLC0415 - only colour pages pay the import
        except ImportError:
            return pixmap.tobytes("png")
        image = Image.frombytes("RGB", (pixmap.width, pixmap.height), pixmap.samples)
        buffer = io.BytesIO()
        image.save(buffer, "PNG", compress_level=PNG_COMPRESS_LEVEL)
        return buffer.getvalue()

    def _encode_docx_page(self, document: OpenDocument, page: int, dpi: int) -> bytes:
        # Imported lazily: a PDF-only session should not pay for Pillow.
        sys.path.insert(0, str(Path(__file__).resolve().parent))
        import docxmodel  # noqa: PLC0415

        model = json.loads((document.cache / "pages" / f"p{page:04d}.json").read_text(encoding="utf-8"))
        image = docxmodel.render_page_image(model, dpi)
        buffer = io.BytesIO()
        image.save(buffer, "PNG", compress_level=3)
        return buffer.getvalue()

    def render_page(self, document: OpenDocument, page: int, dpi: int, target: Path) -> dict:
        """Render one page to ``target`` unless it is already cached."""
        if target.exists() and target.stat().st_size > 0:
            return {"page": page, "path": str(target), "dpi": dpi, "bytes": target.stat().st_size, "cached": 1, "ms": 0}
        started = time.perf_counter()
        if document.kind == "docx":
            data = self._encode_docx_page(document, page, dpi)
        else:
            data = self._encode_pdf_page(document, page, dpi)
        written = write_atomic(target, data)
        return {
            "page": page,
            "path": str(target),
            "dpi": dpi,
            "bytes": written,
            "cached": 0,
            "ms": round((time.perf_counter() - started) * 1000, 1),
        }

    # ---------------------------------------------------------------- dispatch

    def handle(self, request: dict) -> None:
        operation = request.get("op")
        request_id = request.get("id")

        if operation == "shutdown":
            for document in self.documents.values():
                document.close()
            emit({"event": "bye", "uptimeMs": round((time.time() - self.started) * 1000)})
            raise SystemExit(0)

        if operation == "ping":
            emit({"id": request_id, "event": "pong", "docs": len(self.documents), "uptimeMs": round((time.time() - self.started) * 1000)})
            return

        if operation == "forget":
            cache_dir = str(request.get("cache") or "")
            document = self.documents.pop(cache_dir, None)
            if document is not None:
                document.close()
            emit({"id": request_id, "event": "done", "forgot": 1, "docs": len(self.documents)})
            return

        if operation == "render":
            self._handle_render(request_id, request)
            return

        emit({"id": request_id, "event": "error", "message": f"unknown op: {operation}"})

    def _handle_render(self, request_id, request: dict) -> None:
        started = time.perf_counter()
        cache_dir = str(request.get("cache") or "")
        dpi = int(request.get("dpi") or 144)
        wanted = [int(page) for page in (request.get("pages") or [])]
        if not cache_dir:
            emit({"id": request_id, "event": "error", "message": "render needs a cache directory"})
            return
        try:
            document = self.open_document(cache_dir)
        except Exception as error:  # noqa: BLE001
            emit({"id": request_id, "event": "error", "message": str(error)})
            return

        produced = 0
        for page in wanted:
            if page < 1 or page > document.pages:
                emit({"id": request_id, "event": "warn", "message": f"page out of range 1..{document.pages}: {page}"})
                continue
            target = document.cache / "img" / f"p{page:04d}-{dpi}.png"
            try:
                result = self.render_page(document, page, dpi, target)
            except Exception as error:  # noqa: BLE001
                # One unreadable page is reported, the rest of the batch continues.
                emit({"id": request_id, "event": "warn", "page": page, "message": f"page {page}: {error}"})
                continue
            emit({"id": request_id, "event": "image", **result})
            produced += 1
        emit({"id": request_id, "event": "done", "count": produced, "ms": round((time.perf_counter() - started) * 1000, 1)})


def main() -> int:
    # One JSON object per line on both channels, regardless of the platform's
    # default code page (Windows defaults to GBK, which would corrupt titles).
    sys.stdin.reconfigure(encoding="utf-8", errors="replace")
    sys.stdout.reconfigure(encoding="utf-8")
    sys.stderr.reconfigure(encoding="utf-8", errors="replace")

    server = RenderServer()
    emit({"event": "ready", "pid": os.getpid(), "idleExitMs": int(IDLE_EXIT_S * 1000)})

    last_active = time.time()
    while True:
        line = sys.stdin.readline()
        if line == "":
            # The Host closed the pipe: nothing left to serve.
            break
        text = line.strip()
        if not text:
            continue
        last_active = time.time()
        try:
            request = json.loads(text)
        except json.JSONDecodeError as error:
            emit({"event": "error", "message": f"bad request json: {error}"})
            continue
        if not isinstance(request, dict):
            emit({"event": "error", "message": "bad request: expected a JSON object"})
            continue
        try:
            server.handle(request)
        except SystemExit:
            raise
        except Exception as error:  # noqa: BLE001 - a request must never kill the server
            emit({"id": request.get("id"), "event": "error", "message": repr(error)})

        if time.time() - last_active > IDLE_EXIT_S:
            log(f"idle for {IDLE_EXIT_S:.0f}s, exiting")
            break

    for document in server.documents.values():
        document.close()
    return 0


if __name__ == "__main__":
    sys.exit(main())
