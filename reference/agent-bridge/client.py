#!/usr/bin/env python3
"""Small CLI for a remote agent to use the ST/WCG operation bridge."""

from __future__ import annotations

import json
import os
from pathlib import Path
import sys
import urllib.error
import urllib.request
from urllib.parse import urlsplit


def main() -> int:
    if len(sys.argv) != 2 or sys.argv[1] not in {"catalog", "st", "wcg"}:
        print("usage: bridge-client catalog | st < request.json | wcg < request.json", file=sys.stderr)
        return 2
    url = os.environ.get("ST_WCG_BRIDGE_URL", "http://172.17.0.1:18066/v1/operation")
    parsed = urlsplit(url)
    if parsed.scheme != "http" or parsed.hostname not in {"172.17.0.1", "127.0.0.1"} or parsed.path != "/v1/operation" or parsed.username or parsed.password or parsed.query or parsed.fragment:
        print("bridge URL must use the configured private loopback endpoint", file=sys.stderr)
        return 2
    token_path = Path(os.environ.get("ST_WCG_BRIDGE_TOKEN_FILE", ""))
    if not token_path.is_file() or token_path.stat().st_mode & 0o077:
        print("private bridge token file is unavailable", file=sys.stderr)
        return 2
    token = token_path.read_text(encoding="utf-8").strip()
    if len(token) < 32:
        print("bridge token is invalid", file=sys.stderr)
        return 2
    if sys.argv[1] == "catalog":
        body = {"kind": "st_catalog"}
    else:
        try:
            value = json.load(sys.stdin)
        except ValueError:
            print("stdin must contain one JSON object", file=sys.stderr)
            return 2
        if not isinstance(value, dict):
            print("stdin must contain one JSON object", file=sys.stderr)
            return 2
        body = {"kind": "st_call", "request": value} if sys.argv[1] == "st" else {**value, "kind": "wcg"}
    request = urllib.request.Request(url, data=json.dumps(body, ensure_ascii=False).encode("utf-8"), headers={
        "Authorization": f"Bearer {token}", "Content-Type": "application/json"
    }, method="POST")
    try:
        with urllib.request.urlopen(request, timeout=90) as response:
            raw, status = response.read(), response.status
    except urllib.error.HTTPError as error:
        raw, status = error.read(), error.code
    except (urllib.error.URLError, TimeoutError):
        print(json.dumps({"error": {"code": "bridge_unavailable", "message": "Mac 中转当前不可用"}}, ensure_ascii=False))
        return 1
    try:
        print(json.dumps(json.loads(raw), ensure_ascii=False))
    except ValueError:
        print(json.dumps({"error": {"code": "bridge_invalid_response"}}, ensure_ascii=False))
        return 1
    return 0 if 200 <= status < 300 else 1


if __name__ == "__main__":
    raise SystemExit(main())
