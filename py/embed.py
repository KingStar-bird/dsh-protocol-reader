#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Semantic index and query embeddings for the knowledge base.

The knowledge base answers keyword queries through SQLite FTS5. FTS5 is exact:
it finds `NAK` when the document says `NAK`, not when it says "negative
acknowledgement". This module adds a **vector** channel over the same clause rows
so a question phrased in other words — or in another language — can still reach
the clause that answers it. The Host fuses both channels with Reciprocal Rank
Fusion (see `src/host/semantic.js`).

Design constraints:

* **Optional.** No model, no failure: the index is a separate artifact
  (`semantic.sqlite`), built on request with `protocol_kb op "embed"`. Everything
  else in the KB keeps working without it.
* **Local.** One small ONNX model (multilingual-e5-small, 384 dims, quantized
  ~113 MB) run through `onnxruntime` on CPU; no network at query time.
* **Generic.** It embeds the clauses the builder already extracted, whatever
  standard they come from; nothing here knows a protocol.

Model directory resolution: `--model` > `PROTOCOL_READER_EMBED_MODEL` >
`~/.dsh/protocol-reader/models/multilingual-e5-small`. It must contain
`tokenizer.json` and `onnx/model_quantized.onnx` (or `onnx/model.onnx`).

Usage:
    python embed.py build  <kbdir> [--model DIR] [--force]
    python embed.py encode [--model DIR]        # JSON {texts, prefix} on stdin
    python embed.py status <kbdir>
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import sqlite3
import struct
import sys
import time
from pathlib import Path

DEFAULT_MODEL = "multilingual-e5-small"
MODEL_SUBDIR = Path("models") / DEFAULT_MODEL
VERSION = 1
MAX_LENGTH = 512
# 32 was measurably faster than 64 on this machine: bigger batches pad every
# sequence to the longest one in the batch, and e5 clauses vary a lot in length.
BATCH_SIZE = 32
# onnxruntime defaults to intra-op threads = cores; 4 is the measured sweet spot
# here (8 was ~40% slower) and keeps the desktop responsive while building.
THREADS = int(os.environ.get("PROTOCOL_READER_EMBED_THREADS") or min(4, os.cpu_count() or 1))
# Table-of-contents lines ("1.2.1 The Problem ......... 12") are extracted as
# reference clauses with their dot leaders. They are navigation noise for a
# semantic query (they match everything a little), so they are not embedded.
DOT_LEADER = re.compile(r"\.{4,}")
# e5 models want these prefixes: "query: " for questions, "passage: " for content.
QUERY_PREFIX = "query: "
PASSAGE_PREFIX = "passage: "
ARTIFACT = "semantic.sqlite"

if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8")
if hasattr(sys.stderr, "reconfigure"):
    sys.stderr.reconfigure(encoding="utf-8")


def log(event: dict) -> None:
    sys.stdout.write(json.dumps(event, ensure_ascii=False) + "\n")
    sys.stdout.flush()


def die(message: str, code: str = "error") -> int:
    log({"event": "error", "code": code, "message": message})
    return 1


def default_model_dir() -> Path:
    env = os.environ.get("PROTOCOL_READER_EMBED_MODEL")
    if env:
        return Path(env)
    return Path.home() / ".dsh" / "protocol-reader" / MODEL_SUBDIR


def find_model_files(model_dir: Path) -> tuple[Path, Path] | None:
    """Return `(tokenizer.json, onnx model)` or None when incomplete."""
    tokenizer = model_dir / "tokenizer.json"
    for relative in ("onnx/model_quantized.onnx", "onnx/model.onnx", "model_quantized.onnx", "model.onnx"):
        candidate = model_dir / relative
        if tokenizer.is_file() and candidate.is_file():
            return tokenizer, candidate
    return None


class Embedder:
    """Lazy model: nothing is loaded until the first `embed()` call."""

    def __init__(self, model_dir: Path):
        self.model_dir = model_dir
        # The label recorded in the index: the model is identified by its directory
        # name, so a non-default model (config `embedModelDir` / `--model`) is
        # reported honestly instead of being called multilingual-e5-small.
        self.model_name = model_dir.name or DEFAULT_MODEL
        self.dim = 0
        self._tokenizer = None
        self._session = None

    def _load(self) -> None:
        if self._session is not None:
            return
        files = find_model_files(self.model_dir)
        if files is None:
            raise FileNotFoundError(
                f"embedding model not found under {self.model_dir} (need tokenizer.json and onnx/model_quantized.onnx)")
        try:
            import numpy as np  # noqa: F401
            import onnxruntime as ort
            from tokenizers import Tokenizer
        except ImportError as error:  # pragma: no cover - environment dependent
            raise RuntimeError(f"semantic dependencies missing: {error} (pip install onnxruntime tokenizers numpy)")
        tokenizer_path, model_path = files
        try:
            import tokenizers as tokenizers_module
            tokenizer = Tokenizer.from_file(str(tokenizer_path))
            # tokenizers >= 1.0 exposes truncation/padding as attributes and needs
            # compile(); 0.x uses enable_* methods. Support both so a pinned older
            # install keeps working.
            if hasattr(tokenizer, "compile"):
                tokenizer.truncation = tokenizers_module.Truncation(MAX_LENGTH)
                # XLM-R's pad token is <pad> = 1; padded positions are masked out of
                # the mean pool anyway, but a wrong pad id would still be fed to the
                # attention layers.
                tokenizer.padding = tokenizers_module.Padding(pad_id=1, pad_token="<pad>")
                tokenizer = tokenizer.compile()
            else:  # pragma: no cover - old tokenizers
                tokenizer.enable_truncation(max_length=MAX_LENGTH)
                tokenizer.enable_padding(pad_id=1, pad_token="<pad>")
        except Exception as error:  # noqa: BLE001
            raise RuntimeError(f"cannot load tokenizer: {error}") from error
        self._tokenizer = tokenizer
        options = ort.SessionOptions()
        options.intra_op_num_threads = THREADS
        self._session = ort.InferenceSession(str(model_path), sess_options=options, providers=["CPUExecutionProvider"])
        self._input_names = {item.name for item in self._session.get_inputs()}
        self._output_names = [item.name for item in self._session.get_outputs()]
        self.dim = int(self._session.get_outputs()[0].shape[-1])
        self._np = __import__("numpy")

    def embed(self, texts: list[str], prefix: str = PASSAGE_PREFIX) -> list[list[float]]:
        """L2-normalized mean-pooled embeddings, one per text."""
        if not texts:
            return []
        self._load()
        np = self._np
        out: list[list[float]] = []
        for start in range(0, len(texts), BATCH_SIZE):
            batch = [prefix + str(text) for text in texts[start:start + BATCH_SIZE]]
            encoded = self._tokenizer.encode_batch(batch)
            ids = np.array([item.ids for item in encoded], dtype=np.int64)
            mask = np.array([item.attention_mask for item in encoded], dtype=np.int64)
            feeds = {"input_ids": ids, "attention_mask": mask}
            if "token_type_ids" in self._input_names:
                feeds["token_type_ids"] = np.array([item.type_ids for item in encoded], dtype=np.int64)
            hidden = self._session.run(None, feeds)[0]
            weights = mask[..., None].astype(np.float32)
            pooled = (hidden * weights).sum(axis=1) / np.clip(weights.sum(axis=1), 1e-9, None)
            norms = np.linalg.norm(pooled, axis=1, keepdims=True)
            pooled = pooled / np.clip(norms, 1e-12, None)
            out.extend(pooled.astype(np.float32).tolist())
        return out


def pack(vector: list[float]) -> bytes:
    return struct.pack(f"<{len(vector)}f", *vector)


def is_heading_clause(row: dict) -> bool:
    """A short title-like row ("9.9.2.1 REQUESTER SIDE ERROR DETECTION").

    Headings embed as "topics" and score high against almost any question in the
    same chapter, while a citation needs the sentence that answers. They stay in
    clauses.jsonl and the keyword index; the semantic index leaves them out.
    """
    quote = str(row.get("quote") or "").strip()
    if len(quote) >= 100:
        return False
    letters = [ch for ch in quote if ch.isalpha()]
    if not letters:
        return True
    return sum(1 for ch in letters if ch.isupper()) / len(letters) > 0.7


def is_index_noise(row: dict) -> bool:
    """Table/flow-diagram residue that would rank high and answer nothing.

    Deliberately narrow — each rule was checked against real requirement
    sentences and only fires on rows that are not prose:

    * `/* C9-37: */` — pseudo-code from state-machine / flow diagrams;
    * a short row like "Remote CM Response Timeout See section 12.7.4 15 5" — an
      attribute-table row (name, cross reference, offset, size);
    * a short title-case row mentioning a Table/Figure number — a table heading
      such as "A18.5.3.1 VIRTUALIZATIONINFORECORD Table 654 VirtualizationInfoRecord".
    """
    quote = str(row.get("quote") or "").strip()
    words = quote.split()
    if "/*" in quote or "*/" in quote:
        return True
    if len(words) <= 12 and re.search(r"\bSee section\s+\d", quote):
        return True
    if len(words) <= 10 and re.search(r"\b(Table|Figure)\s+\d+", quote):
        alpha = [word for word in words if any(ch.isalpha() for ch in word)]
        title = [word for word in alpha if word[0].isupper() or word.isupper()]
        if alpha and len(title) / len(alpha) >= 0.6:
            return True
    return False


def read_clauses(kb_dir: Path) -> list[dict]:
    """Clause rows worth embedding: prose, not table-cell fragments, headings or diagram residue."""
    path = kb_dir / "clauses.jsonl"
    rows: list[dict] = []
    if not path.is_file():
        return rows
    with path.open(encoding="utf-8") as handle:
        for line in handle:
            line = line.strip()
            if not line:
                continue
            try:
                row = json.loads(line)
            except json.JSONDecodeError:
                continue
            if row.get("table"):
                continue
            text = str(row.get("quote") or "").strip()
            if text and not DOT_LEADER.search(text) and not is_heading_clause(row) and not is_index_noise(row):
                rows.append(row)
    return rows


def source_hash(clauses: list[dict]) -> str:
    """Fingerprint of the embedded row set (ids AND full text); any edit invalidates.

    Hashing only `blockId:length` missed a same-length edit ("shall" -> "must") in a
    rebuilt KB, leaving vectors for the old wording marked as current.
    """
    digest = hashlib.sha1()
    for row in clauses:
        digest.update((str(row.get("blockId") or "") + "\0" + str(row.get("quote") or "").strip() + "\0").encode("utf-8"))
    return digest.hexdigest()[:16]


def model_stamp(model_dir: Path) -> str:
    """Identity of the embedding model files: name plus tokenizer/ONNX size and mtime.

    A different same-dimension model (or replaced model files) must not be dotted
    against vectors it did not produce; the index records this stamp and status
    reports `stale` when it no longer matches.
    """
    files = find_model_files(model_dir)
    if files is None:
        return ""
    parts = [model_dir.name]
    for path in files:
        try:
            info = path.stat()
            parts.append(f"{path.name}:{info.st_size}:{int(info.st_mtime * 1000)}")
        except OSError:
            return ""
    return hashlib.sha1("|".join(parts).encode("utf-8")).hexdigest()[:16]


def build(kb_dir: Path, model_dir: Path, force: bool) -> int:
    started = time.time()
    clauses = read_clauses(kb_dir)
    if not clauses:
        return die(f"no clauses.jsonl rows under {kb_dir}; build the knowledge base first", "no-clauses")
    if not force and (kb_dir / ARTIFACT).is_file():
        existing = status(kb_dir, model_dir)
        if existing.get("available") and not existing.get("stale"):
            log({"event": "reused", **existing})
            return 0
    try:
        embedder = Embedder(model_dir)
        embedder._load()
    except Exception as error:  # noqa: BLE001
        return die(str(error), "model-unavailable")
    log({"event": "model", "dir": str(model_dir), "dim": embedder.dim, "clauses": len(clauses)})
    texts = [str(row.get("quote") or "").strip() for row in clauses]
    vectors: list[list[float]] = []
    t0 = time.time()
    for start in range(0, len(texts), BATCH_SIZE):
        batch = embedder.embed(texts[start:start + BATCH_SIZE], PASSAGE_PREFIX)
        vectors.extend(batch)
        if (start // BATCH_SIZE) % 8 == 0 or start + BATCH_SIZE >= len(texts):
            log({"event": "progress", "done": min(len(texts), start + BATCH_SIZE), "total": len(texts),
                 "ms": int((time.time() - t0) * 1000)})
    temporary = kb_dir / f"{ARTIFACT}.tmp-{os.getpid()}"
    if temporary.exists():
        temporary.unlink()
    connection = sqlite3.connect(str(temporary))
    try:
        connection.execute("CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT)")
        connection.execute(
            "CREATE TABLE clause_vectors (id INTEGER PRIMARY KEY, blockId TEXT, page INTEGER, section TEXT, kind TEXT, vec BLOB)")
        connection.executemany(
            "INSERT INTO clause_vectors VALUES (?,?,?,?,?,?)",
            [
                (index, str(row.get("blockId") or ""), int(row.get("page") or 0), str(row.get("section") or ""),
                 str(row.get("kind") or ""), pack(vector))
                for index, (row, vector) in enumerate(zip(clauses, vectors))
            ],
        )
        meta = {
            "version": str(VERSION),
            "model": embedder.model_name,
            "modelDir": str(model_dir),
            "dim": str(embedder.dim),
            "clauses": str(len(clauses)),
            "sourceHash": source_hash(clauses),
            "modelStamp": model_stamp(model_dir),
            "builtAt": time.strftime("%Y-%m-%dT%H:%M:%S%z"),
            "buildMs": str(int((time.time() - started) * 1000)),
        }
        connection.executemany("INSERT INTO meta VALUES (?,?)", list(meta.items()))
        connection.commit()
    finally:
        connection.close()
    os.replace(temporary, kb_dir / ARTIFACT)
    log({"event": "done", "clauses": len(clauses), "dim": embedder.dim, "ms": int((time.time() - started) * 1000),
         "bytes": (kb_dir / ARTIFACT).stat().st_size, "threads": THREADS})
    return 0


def status(kb_dir: Path, model_dir: Path | None = None) -> dict:
    path = kb_dir / ARTIFACT
    if not path.is_file():
        return {"available": False}
    try:
        connection = sqlite3.connect(str(path))
        try:
            meta = dict(connection.execute("SELECT key, value FROM meta").fetchall())
            count = connection.execute("SELECT count(*) FROM clause_vectors").fetchone()[0]
        finally:
            connection.close()
    except sqlite3.Error as error:
        return {"available": False, "error": str(error)}
    current = source_hash(read_clauses(kb_dir)) if (kb_dir / "clauses.jsonl").is_file() else ""
    stored = meta.get("sourceHash") or ""
    # An index written before fingerprints existed has no hash: count it stale so
    # it is rebuilt once with the current filtering rules.
    source_changed = bool(current and stored != current)
    current_model = model_stamp(model_dir) if model_dir is not None else ""
    stored_model = meta.get("modelStamp") or ""
    # Different model (or replaced model files) with the same output dimension:
    # vectors from the old model must not be queried with the new model's encoder.
    # An index without a model stamp predates this check and is rebuilt once.
    model_changed = bool(current_model and stored_model != current_model)
    return {
        "available": count > 0,
        "version": int(meta.get("version") or 0),
        "model": meta.get("model") or "",
        "dim": int(meta.get("dim") or 0),
        "clauses": count,
        "builtAt": meta.get("builtAt") or "",
        "buildMs": int(meta.get("buildMs") or 0),
        "bytes": path.stat().st_size,
        "stale": source_changed or model_changed,
        "sourceChanged": source_changed,
        "modelChanged": model_changed,
    }


def encode_command(model_dir: Path) -> int:
    """Read `{texts, prefix}` from stdin, print `{vectors, dim}` as one JSON line."""
    try:
        payload = json.loads(sys.stdin.read() or "{}")
        texts = [str(item) for item in payload.get("texts") or []]
        prefix = str(payload.get("prefix") or QUERY_PREFIX)
    except (ValueError, TypeError) as error:
        return die(f"bad request: {error}", "bad-request")
    try:
        embedder = Embedder(model_dir)
        vectors = embedder.embed(texts, prefix)
    except Exception as error:  # noqa: BLE001
        return die(str(error), "model-unavailable")
    sys.stdout.write(json.dumps({"vectors": vectors, "dim": embedder.dim, "model": embedder.model_name}, ensure_ascii=False) + "\n")
    return 0


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Semantic index for the protocol knowledge base")
    sub = parser.add_subparsers(dest="cmd", required=True)
    build_cmd = sub.add_parser("build")
    build_cmd.add_argument("kbdir")
    build_cmd.add_argument("--model", default=None)
    build_cmd.add_argument("--force", action="store_true")
    encode = sub.add_parser("encode")
    encode.add_argument("--model", default=None)
    status_cmd = sub.add_parser("status")
    status_cmd.add_argument("kbdir")
    status_cmd.add_argument("--model", default=None)
    args = parser.parse_args(argv)
    model_dir = Path(args.model) if getattr(args, "model", None) else default_model_dir()
    if args.cmd == "build":
        return build(Path(args.kbdir), model_dir, args.force)
    if args.cmd == "encode":
        return encode_command(model_dir)
    if args.cmd == "status":
        print(json.dumps(status(Path(args.kbdir), model_dir), ensure_ascii=False))
        return 0
    return 2


if __name__ == "__main__":
    sys.exit(main())
