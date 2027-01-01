## Connection & Permission Gates

Use `st-agent catalog` to discover operations, then `st-agent catalog <operation>` for its current input schema. Send one JSON operation through `st-agent call` on stdin (e.g. `node --env-file=.env bin/st-agent.mjs call`), or use the `student_track_catalog` and `student_track_call` MCP tools. Keep the Bearer Token in the process environment or gitignored `.env`, never in a prompt, command argument, task body, or log.

The local Agent API (`http://127.0.0.1:3000/api/agent/v1`) is disabled by default and has no GUI switch. Before the first call:
1. Check whether `STUDENT_TRACK_AGENT_ENABLED=1` and a 32+ char `STUDENT_TRACK_AGENT_TOKEN` exist in the environment or local `.env` **without printing the token value**.
2. If not configured, ask the teacher for permission before writing `STUDENT_TRACK_AGENT_ENABLED="1"` and a locally generated random token to the gitignored `.env` (`chmod 600`). In production or packaged builds, remind the teacher to restart 叶儿粑 so the new env takes effect.
3. Never bypass an unreachable or disabled Agent API by reading or writing `dev.db` directly.
4. Before the first business `POST`, explain to the teacher that returned student information and draft text may enter the agent's configured external model and leave this computer. Only after the teacher agrees, set `STUDENT_TRACK_AGENT_DATA_DISCLOSURE_ACKNOWLEDGED=1`.
5. For an explicitly requested operation, honor the current catalog and obtain only the authorization the API requires (`teacherAcknowledgedExternalProcessing: true`). A scheduled trigger does not supply this authorization by itself.

## Optional MCP Shortcut Setup

If the host already exposes the 叶儿粑 MCP tools (`student_track_catalog`, `student_track_call`, `student_track_get_feedback_items`, `student_track_submit_feedback_drafts`), prefer them over shell CLI calls. If MCP is not configured yet, fall back to the CLI (`node --env-file=.env bin/st-agent.mjs`) so the teacher is never blocked.

When the teacher wants to configure a local Stdio MCP server for future sessions:
1. Resolve paths dynamically for the teacher's machine — use the current 叶儿粑 directory (never hard-code another user's absolute path). If global `node` is unavailable (e.g., offline bundle installs) or not on the GUI app's `PATH`, point `command` to the actual `node` binary path (or the bundle's portable `node`).
2. Pass `["--env-file=<project-dir>/.env", "<project-dir>/bin/st-agent.mjs", "mcp"]` so the Bearer Token stays in `.env` and is **never** written in plaintext into `mcp_config.json` (e.g. `$HOME/.gemini/config/mcp_config.json` for Antigravity, or the host's equivalent MCP config).
3. Only add `"STUDENT_TRACK_AGENT_DATA_DISCLOSURE_ACKNOWLEDGED": "1"` to the MCP `env` block after the teacher explicitly agrees to persistent disclosure for that host, and remind them they can disable access anytime by setting `STUDENT_TRACK_AGENT_ENABLED="0"` in `.env` and restarting 叶儿粑.
