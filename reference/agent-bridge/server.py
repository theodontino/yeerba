#!/usr/bin/env python3
"""Loopback-only, operation-limited bridge for a personally operated remote agent.

Only this bridge may be forwarded over SSH. Never forward the ST or WCG service
ports themselves. Secrets stay on this Mac and are never included in responses.
"""

from __future__ import annotations

import hmac
import json
import os
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
import subprocess
import urllib.error
import urllib.request


ST_OPERATIONS = frozenset({
    "list_semesters", "get_semester", "list_classes", "get_class",
    "list_students", "get_student", "get_student_metric_history",
    "list_sessions", "get_session", "list_session_facts", "list_work", "get_intake",
    "get_plan", "get_plan_item", "list_teacher_tasks", "get_teacher_task",
    "list_observations", "get_observation", "get_transcript_workspace",
    "get_script_library", "get_teaching_summary", "generate_teaching_summary",
    "list_session_recordings", "get_session_recording", "process_session_recording",
    "preview_student_roster_import", "commit_student_roster_import",
    "create_student", "update_student", "transfer_student",
    "set_student_roster_status", "create_session", "update_session_configuration",
    "submit_quick_scores", "set_attendance", "parse_classroom_text", "get_draft",
    "review_draft", "analyze_transcript", "save_transcript_edits",
    "review_transcript_draft",
    "prepare_intake", "confirm_intake", "create_plan", "edit_plan_item",
    "start_generation", "pause_generation", "continue_generation",
    "retry_generation", "get_wcg_draft_package",
})
WCG_COMMANDS = frozenset({"capabilities", "status", "search", "messages", "packet", "draft-package-preview"})
MAX_REQUEST_BYTES = 512_000
MAX_RESPONSE_BYTES = 12_000_000


def _secret(path_var: str, *, allow_missing: bool = False) -> str:
    path = os.environ.get(path_var, "")
    if not path:
        return ""
    secret_file = Path(path).expanduser()
    if not secret_file.exists() and allow_missing:
        return ""
    if not secret_file.is_file() or secret_file.stat().st_mode & 0o077:
        raise ValueError(f"{path_var} must point to a private file")
    return secret_file.read_text(encoding="utf-8").strip()


def _st_request(method: str, token: str, payload: dict | None = None) -> tuple[int, dict]:
    if not token:
        return 503, {"error": {"code": "st_unavailable", "message": "ST Agent 入口尚未配置"}}
    headers = {"Authorization": f"Bearer {token}"}
    data = None
    if method == "POST":
        headers.update({"Content-Type": "application/json", "X-ST-Agent-Data-Disclosure": "acknowledged"})
        data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
    request = urllib.request.Request("http://127.0.0.1:3000/api/agent/v1", data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(request, timeout=65) as response:
            raw, status = response.read(MAX_RESPONSE_BYTES + 1), response.status
    except urllib.error.HTTPError as error:
        raw, status = error.read(MAX_RESPONSE_BYTES + 1), error.code
    except (urllib.error.URLError, TimeoutError):
        return 503, {"error": {"code": "st_unavailable", "message": "ST 当前未运行或无法连接"}}
    if len(raw) > MAX_RESPONSE_BYTES:
        return 502, {"error": {"code": "upstream_too_large", "message": "ST 返回内容过大"}}
    try:
        return status, json.loads(raw)
    except (ValueError, UnicodeDecodeError):
        return 502, {"error": {"code": "upstream_invalid", "message": "ST 返回格式无效"}}


def _filtered_catalog(data: dict) -> dict:
    result = dict(data)
    result["operations"] = [entry for entry in data.get("operations", []) if entry.get("name") in ST_OPERATIONS]
    schema = data.get("requestSchema")
    if isinstance(schema, dict):
        result["requestSchema"] = dict(schema)
        result["requestSchema"]["oneOf"] = [
            item for item in schema.get("oneOf", [])
            if item.get("properties", {}).get("operation", {}).get("const") in ST_OPERATIONS
        ]
    result["bridgeBoundary"] = {"stOperations": sorted(ST_OPERATIONS), "wcgCommands": sorted(WCG_COMMANDS), "wcgSend": False}
    return result


def _wcg_request(body: dict) -> tuple[int, dict]:
    command = body.get("command")
    if not isinstance(command, str) or command not in WCG_COMMANDS:
        return 403, {"error": {"code": "operation_forbidden", "message": "WCG 操作不在白名单"}}
    cli = os.environ.get("WCG_AGENT_PATH", "")
    if not cli or not Path(cli).is_file():
        return 503, {"error": {"code": "wcg_unavailable", "message": "WCG CLI 尚未配置"}}
    args = [cli, "--port", "3210", "draft-package" if command == "draft-package-preview" else command]
    input_data = None
    if command == "draft-package-preview":
        package = body.get("package")
        if not isinstance(package, dict) or package.get("contractVersion") != "student-track.wecom-draft-package.v1":
            return 400, {"error": {"code": "invalid_request", "message": "需要 ST 已批准的草稿包"}}
        input_data = json.dumps(package, ensure_ascii=False).encode("utf-8")
    if command in {"messages", "packet"}:
        conversation_id = body.get("conversationId")
        if not isinstance(conversation_id, str) or not 1 <= len(conversation_id) <= 200 or conversation_id.startswith("-"):
            return 400, {"error": {"code": "invalid_request", "message": "需要有效的会话 ID"}}
        args.append(conversation_id)
    if command in {"search", "messages", "packet"}:
        for key, flag, maximum in (("query", "--query", 200), ("startDate", "--start-date", 10), ("endDate", "--end-date", 10)):
            value = body.get(key, "")
            if not isinstance(value, str) or len(value) > maximum:
                return 400, {"error": {"code": "invalid_request", "message": f"{key} 无效"}}
            if value:
                args.extend((flag, value))
    if command in {"search", "messages"}:
        for key, flag, maximum in (("limit", "--limit", 300), ("offset", "--offset", 1_000_000)):
            value = body.get(key)
            if value is not None:
                if not isinstance(value, int) or isinstance(value, bool) or not 0 <= value <= maximum:
                    return 400, {"error": {"code": "invalid_request", "message": f"{key} 无效"}}
                args.extend((flag, str(value)))
    try:
        completed = subprocess.run(args, input=input_data, capture_output=True, timeout=70, check=False)
    except (OSError, subprocess.TimeoutExpired):
        return 503, {"error": {"code": "wcg_unavailable", "message": "WCG 当前无法连接"}}
    if len(completed.stdout) > MAX_RESPONSE_BYTES:
        return 502, {"error": {"code": "upstream_too_large", "message": "WCG 返回内容过大"}}
    try:
        data = json.loads(completed.stdout)
    except (ValueError, UnicodeDecodeError):
        return 502, {"error": {"code": "upstream_invalid", "message": "WCG 返回格式无效"}}
    return (200 if completed.returncode == 0 else 502), data


class BridgeHandler(BaseHTTPRequestHandler):
    bridge_token: str = ""
    st_token: str = ""

    def log_message(self, _format: str, *_args: object) -> None:
        # Request paths and business content are deliberately absent from logs.
        return

    def _reply(self, status: int, payload: dict) -> None:
        data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_POST(self) -> None:
        if self.path != "/v1/operation":
            return self._reply(404, {"error": {"code": "not_found"}})
        supplied = self.headers.get("Authorization", "")
        if not hmac.compare_digest(supplied, f"Bearer {self.bridge_token}"):
            return self._reply(401, {"error": {"code": "unauthorized"}})
        try:
            size = int(self.headers.get("Content-Length", "0"))
        except ValueError:
            size = 0
        if not 1 <= size <= MAX_REQUEST_BYTES:
            return self._reply(413, {"error": {"code": "request_too_large"}})
        try:
            body = json.loads(self.rfile.read(size))
        except (ValueError, UnicodeDecodeError):
            return self._reply(400, {"error": {"code": "invalid_json"}})
        if not isinstance(body, dict):
            return self._reply(400, {"error": {"code": "invalid_request"}})
        kind = body.get("kind")
        if kind == "st_catalog":
            status, data = _st_request("GET", self.st_token)
            return self._reply(status, _filtered_catalog(data) if status == 200 else data)
        if kind == "st_call":
            request = body.get("request")
            if not isinstance(request, dict) or not isinstance(request.get("operation"), str) or request["operation"] not in ST_OPERATIONS:
                return self._reply(403, {"error": {"code": "operation_forbidden"}})
            status, data = _st_request("POST", self.st_token, request)
            return self._reply(status, data)
        if kind == "wcg":
            status, data = _wcg_request(body)
            return self._reply(status, data)
        return self._reply(403, {"error": {"code": "operation_forbidden"}})


def main() -> None:
    bridge_token = _secret("ST_WCG_BRIDGE_TOKEN_FILE")
    if len(bridge_token) < 32:
        raise SystemExit("ST_WCG_BRIDGE_TOKEN_FILE must contain at least 32 characters")
    BridgeHandler.bridge_token = bridge_token
    BridgeHandler.st_token = _secret("STUDENT_TRACK_AGENT_TOKEN_FILE", allow_missing=True)
    port = int(os.environ.get("ST_WCG_BRIDGE_PORT", "18065"))
    ThreadingHTTPServer(("127.0.0.1", port), BridgeHandler).serve_forever()


if __name__ == "__main__":
    main()
