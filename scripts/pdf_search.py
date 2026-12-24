#!/usr/bin/env python3
"""Search text extracted from a cached data-sheet PDF; report only original excerpts and 1-based pages."""
import argparse
import json
import sys
from pathlib import Path


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("pdf")
    parser.add_argument("query")
    parser.add_argument("--max-results", type=int, default=12)
    parser.add_argument("--context", type=int, default=160)
    ns = parser.parse_args()
    try:
        from pypdf import PdfReader
    except Exception as exc:
        print(json.dumps({"error": f"pypdf unavailable: {exc}"}, ensure_ascii=False))
        return 2
    path = Path(ns.pdf).resolve()
    if not str(path).lower().startswith(str(Path(ns.pdf).resolve().parent).lower()):
        print(json.dumps({"error": "invalid path"}, ensure_ascii=False))
        return 2
    reader = PdfReader(str(path))
    q = ns.query
    matches = []
    total = 0
    pages_without_text = []
    truncated = False
    for page_no, page in enumerate(reader.pages, start=1):
        try:
            text = page.extract_text() or ""
        except Exception as exc:
            pages_without_text.append({"page": page_no, "error": str(exc)[:200]})
            continue
        if not text.strip():
            pages_without_text.append({"page": page_no, "note": "no extractable text"})
            continue
        hay = text.lower()
        needle = q.lower()
        start = 0
        while True:
            idx = hay.find(needle, start)
            if idx < 0:
                break
            total += 1
            if len(matches) < ns.max_results:
                before = max(0, idx - ns.context)
                after = min(len(text), idx + len(q) + ns.context)
                matches.append({
                    "page": page_no,
                    "match": text[idx:idx + len(q)],
                    "excerpt": text[before:after].strip(),
                    "charOffset": idx,
                })
            else:
                truncated = True
            start = idx + max(1, len(needle))
    return_json = {
        "pdfPages": len(reader.pages),
        "totalMatches": total,
        "returnedMatches": len(matches),
        "truncated": truncated or total > len(matches),
        "matches": matches,
        "pagesWithoutText": pages_without_text[:10],
        "note": "Excerpts are raw pypdf text extraction from the downloaded PDF; PDF text order/ligatures may differ from visual typesetting. Verify against the cited page.",
    }
    print(json.dumps(return_json, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())
