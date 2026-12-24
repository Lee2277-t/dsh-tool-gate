# dsh-tool-gate

[中文说明](README.md) · **English**

Zero-dependency DeepSeek Harness (DSH) bundle plugin for **session-level tool gating**: hides rarely used plugin tools from an agent's tool view at session start to save per-turn schema tokens, revealing them monotonically when matching intent keywords appear or a tool is called.

## How It Works

- Uses native `ctx.tools.restrict({ deny })` on `agent.ctx` without modifying other plugins' configs or reloading them.
- **Add-only within a session** to avoid churning request prefixes and invalidating prompt/prefix caches.
- Once called, a tool stays visible for the remainder of the session; core tools in `NEVER_GATE` are never hidden.

## License

[MIT](LICENSE) © 2026 LeeConstantine
