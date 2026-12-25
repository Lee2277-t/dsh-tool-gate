# tool-gate

[中文说明](README.md) · **English**

> Formerly `dsh-tool-gate` (npm package name `@lee2277/dsh-tool-gate` is preserved for compatibility; GitHub redirects the old URL automatically).

Zero-dependency **session-level monotonic tool gating engine** usable across **all AI harnesses** via its universal stdio MCP server (`bin/mcp-server.mjs`), standalone JS library (`lib/gate-engine.js`), and DeepSeek Harness (DSH) bundle plugin: hides rarely used tools at session start to save per-turn schema tokens, revealing them monotonically when matching intent keywords appear or a tool is called.

## Universal MCP Server (Antigravity / Claude Code / Codex / Cursor / OpenCode / DSH)

```json
{
  "mcpServers": {
    "tool-gate": {
      "command": "node",
      "args": ["/path/to/tool-gate/bin/mcp-server.mjs"]
    }
  }
}
```

Exposes `tool_gate_suggest`, `tool_gate_reveal`, `tool_gate_status`, `tool_gate_reset`, and `tool_gate_export_policy`. Persists session reveals to `$TOOL_GATE_HOME/reveals.json` (or `$DSH_HOME/tool-gate/reveals.json`) with in-memory fallback.

## How It Works

- **Add-only within a session** to avoid churning request prefixes and invalidating prompt/prefix caches.
- Once revealed or called, a tool stays visible for the remainder of the session; core tools in `NEVER_GATE` are never hidden.
- Inside DSH, uses native `ctx.tools.restrict({ deny })` on `agent.ctx` without modifying other plugins' configs or reloading them.

## License

[MIT](LICENSE) © 2026 LeeConstantine
