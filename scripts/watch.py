#!/usr/bin/env python3
"""Daily official-source watcher. Never edits rules; never exits non-zero on fetch errors."""

from __future__ import annotations

import argparse
import difflib
import hashlib
import json
import os
import re
import sys
import urllib.error
import urllib.request
from datetime import datetime, timezone
from html.parser import HTMLParser
from pathlib import Path
from typing import Any, Dict, List, Optional, Sequence, Tuple

USER_AGENT = "govpass-source-watch/1.0 (+human-reviewed-updates)"


class _TextExtractor(HTMLParser):
    """Minimal HTML-to-plain-text stripper using the Python standard library."""

    _SKIP_TAGS = {"script", "style", "noscript"}

    def __init__(self) -> None:
        super().__init__()
        self._skip_depth = 0
        self._chunks: List[str] = []

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        if tag.lower() in self._SKIP_TAGS:
            self._skip_depth += 1
        elif tag.lower() in {"p", "div", "li", "br", "tr", "h1", "h2", "h3", "h4"}:
            self._chunks.append("\n")

    def handle_endtag(self, tag: str) -> None:
        if tag.lower() in self._SKIP_TAGS and self._skip_depth > 0:
            self._skip_depth -= 1

    def handle_data(self, data: str) -> None:
        if self._skip_depth == 0:
            self._chunks.append(data)

    def get_text(self) -> str:
        raw = "".join(self._chunks)
        lines = [re.sub(r"[ \t\r]+", " ", line).strip() for line in raw.splitlines()]
        return "\n".join(line for line in lines if line)


def strip_html(raw: str) -> str:
    """Strip markup/scripts/styles and normalize whitespace to stable lines."""
    parser = _TextExtractor()
    parser.feed(raw or "")
    parser.close()
    return parser.get_text()


def hash_text(text: str) -> str:
    """Return lowercase hex SHA-256 hash of normalized text."""
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def diff_lines(old_text: str, new_text: str, limit: int = 40) -> List[str]:
    """Compute concise unified diff lines (up to `limit` lines)."""
    old_lines = old_text.splitlines() if old_text else []
    new_lines = new_text.splitlines() if new_text else []
    lines = [
        line
        for line in difflib.unified_diff(old_lines, new_lines, lineterm="", n=1)
        if not line.startswith(("---", "+++", "@@"))
    ]
    return lines[:limit]


def _fetch_source(source: Dict[str, Any], fixtures_dir: Optional[Path], timeout: float) -> Tuple[Optional[str], Optional[str]]:
    source_id = str(source["id"])
    url = str(source["source_url"])
    if fixtures_dir is not None:
        candidate = fixtures_dir / f"{source_id}.html"
        if not candidate.is_file():
            candidate = fixtures_dir / f"{source_id}.txt"
        if not candidate.is_file():
            return None, f"fixture not found for {source_id}"
        try:
            return candidate.read_text(encoding="utf-8"), None
        except OSError as exc:
            return None, f"fixture read error for {source_id}: {exc}"

    req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            raw = resp.read().decode("utf-8", errors="replace")
            return raw, None
    except (urllib.error.URLError, TimeoutError, OSError, ValueError) as exc:
        return None, f"fetch failed for {source_id} ({url}): {exc}"


def _load_json(path: Path, default: Dict[str, Any]) -> Dict[str, Any]:
    if not path.is_file():
        return default
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else default
    except (json.JSONDecodeError, OSError):
        return default


def run_watch(
    lock_path: Path,
    watch_dir: Path,
    *,
    fixtures_dir: Optional[Path] = None,
    date_str: Optional[str] = None,
    timeout: float = 15.0,
) -> Dict[str, Any]:
    """Check every source in `lock_path`; write dated JSON only when a hash changes."""
    today = date_str or datetime.now(timezone.utc).strftime("%Y-%m-%d")
    now_iso = f"{today}T00:00:00Z"

    if not lock_path.is_file():
        return {"date": today, "checked": 0, "changed": [], "errors": [f"lock file missing: {lock_path}"], "written_files": []}

    lock_data = _load_json(lock_path, {"schema_version": 1, "sources": []})
    sources = lock_data.get("sources") if isinstance(lock_data.get("sources"), list) else []

    latest_path = watch_dir / "latest.json"
    latest = _load_json(latest_path, {"schema_version": 1, "countries": {}})
    countries = latest.setdefault("countries", {})
    cache_dir = watch_dir / ".snapshots"

    changes_by_country: Dict[str, List[Dict[str, Any]]] = {}
    errors: List[str] = []
    changed_ids: List[str] = []
    checked = 0

    for src in sources:
        if not isinstance(src, dict) or not src.get("id") or not src.get("source_url"):
            errors.append(f"malformed source entry: {src!r}")
            continue
        checked += 1
        sid = str(src["id"])
        country = str(src.get("country", "US")).upper()
        topic = str(src.get("topic", sid))
        url = str(src["source_url"])

        raw_html, err = _fetch_source(src, fixtures_dir, timeout)
        if err is not None or raw_html is None:
            errors.append(err or f"empty response for {sid}")
            continue

        clean_text = strip_html(raw_html)
        new_hash = hash_text(clean_text)

        country_state = countries.get(country, {}) if isinstance(countries.get(country), dict) else {}
        src_state = (country_state.get("sources") or {}).get(sid, {}) if isinstance(country_state.get("sources"), dict) else {}
        old_hash = str(src_state.get("hash") or src.get("sha256") or "")

        if old_hash == new_hash:
            continue

        snap_file = cache_dir / f"{sid}.txt"
        old_text = snap_file.read_text(encoding="utf-8") if snap_file.is_file() else ""
        changed_lines = diff_lines(old_text, clean_text) if old_text else clean_text.splitlines()[:10]

        changes_by_country.setdefault(country, []).append(
            {
                "id": sid,
                "topic": topic,
                "url": url,
                "old_hash": old_hash,
                "new_hash": new_hash,
                "changed_lines": changed_lines,
            }
        )
        changed_ids.append(sid)

        # Update latest state and snapshot text (never edits sources.lock.json or rule files)
        c_entry = countries.setdefault(country, {"latest_change_at": now_iso, "sources": {}})
        c_entry["latest_change_at"] = now_iso
        c_sources = c_entry.setdefault("sources", {})
        c_sources[sid] = {"topic": topic, "url": url, "hash": new_hash, "changed_at": now_iso}
        cache_dir.mkdir(parents=True, exist_ok=True)
        snap_file.write_text(clean_text, encoding="utf-8")

    written_files: List[str] = []
    if changes_by_country:
        watch_dir.mkdir(parents=True, exist_ok=True)
        for country, changes in sorted(changes_by_country.items()):
            country_dir = watch_dir / country
            country_dir.mkdir(parents=True, exist_ok=True)
            out_file = country_dir / f"{today}.json"
            out_file.write_text(
                json.dumps({"country": country, "date": today, "changes": changes}, indent=2) + "\n",
                encoding="utf-8",
            )
            written_files.append(str(out_file))
        latest_path.write_text(json.dumps(latest, indent=2) + "\n", encoding="utf-8")

    return {
        "date": today,
        "checked": checked,
        "changed": changed_ids,
        "errors": errors,
        "written_files": written_files,
    }


def _write_step_summary(result: Dict[str, Any]) -> None:
    summary_path = os.environ.get("GITHUB_STEP_SUMMARY")
    if not summary_path:
        return
    lines = [
        "### Daily Source Watch",
        f"- Checked: {result['checked']}",
        f"- Changed: {len(result['changed'])} ({', '.join(result['changed']) or 'none'})",
        f"- Errors (retried tomorrow): {len(result['errors'])}",
    ]
    for err in result["errors"]:
        lines.append(f"  - {err}")
    with open(summary_path, "a", encoding="utf-8") as fh:
        fh.write("\n".join(lines) + "\n")


def main(argv: Optional[Sequence[str]] = None) -> int:
    parser = argparse.ArgumentParser(description="Check official source URLs for daily changes (always exits 0).")
    parser.add_argument("--lock", default="sources.lock.json", help="Path to sources.lock.json.")
    parser.add_argument("--watch-dir", default="watch", help="Directory for watch output files.")
    parser.add_argument("--fixtures-dir", default=None, help="Optional directory of offline <id>.html fixtures.")
    parser.add_argument("--date", default=None, help="Override YYYY-MM-DD date string for deterministic runs.")
    parser.add_argument("--timeout", type=float, default=15.0, help="HTTP request timeout in seconds.")
    args = parser.parse_args(argv)

    fixtures = Path(args.fixtures_dir) if args.fixtures_dir else None
    result = run_watch(Path(args.lock), Path(args.watch_dir), fixtures_dir=fixtures, date_str=args.date, timeout=args.timeout)
    _write_step_summary(result)
    print(json.dumps(result, indent=2))
    # Never turn the scheduled watch workflow red on transient upstream failures.
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
