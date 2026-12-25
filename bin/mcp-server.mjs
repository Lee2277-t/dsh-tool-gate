#!/usr/bin/env node
// Universal zero-dependency stdio MCP server for tool-gate (dsh-tool-gate).
// Works across Antigravity, Claude Code, Codex, Cursor, OpenCode, Windsurf, DSH, etc.
// State persistence: TOOL_GATE_HOME (or DSH_HOME/tool-gate), falls back to in-memory.

import { createGateEngine } from '../lib/gate-engine.js'

const PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05']
const SERVER_INFO = { name: 'tool-gate', version: '0.4.1' }
const MAX_FRAME_BYTES = 8 * 1024 * 1024

const engine = createGateEngine()

const TOOL_LIST = [
  {
    name: 'tool_gate_suggest',
    description: 'Match user intent text against gating rules and monotonically reveal matching tools for a session (add-only to protect prompt caches).',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: 'Logical session identifier.' },
        text: { type: 'string', description: 'User message / task intent text.' },
      },
      required: ['sessionId', 'text'],
    },
  },
  {
    name: 'tool_gate_reveal',
    description: 'Explicitly reveal one or more tools for a session (add-only).',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: 'Logical session identifier.' },
        tools: { type: 'array', items: { type: 'string' }, description: 'Tool names to reveal.' },
      },
      required: ['sessionId', 'tools'],
    },
  },
  {
    name: 'tool_gate_status',
    description: 'Return revealed and still-hidden tool lists for a session.',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: 'Logical session identifier.' },
      },
      required: ['sessionId'],
    },
  },
  {
    name: 'tool_gate_reset',
    description: 'Clear persisted revealed tools for a session.',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: 'Logical session identifier.' },
      },
      required: ['sessionId'],
    },
  },
  {
    name: 'tool_gate_export_policy',
    description: 'Export the portable gating policy JSON (neverGate, defaultGated, regex rules) for use in any agent harness.',
    inputSchema: {
      type: 'object',
      properties: {
        host: { type: 'string', description: 'Target harness label (e.g. antigravity, claude-code, codex, cursor, dsh).' },
      },
    },
  },
]

async function handle(msg) {
  if (!msg || typeof msg !== 'object') return null
  const { id, method, params } = msg
  if (method === 'notifications/initialized' || method === 'notifications/cancelled') return null
  if (method === 'initialize') {
    const pv = PROTOCOL_VERSIONS.includes(params?.protocolVersion) ? params.protocolVersion : PROTOCOL_VERSIONS[0]
    return { jsonrpc: '2.0', id, result: { protocolVersion: pv, capabilities: { tools: {} }, serverInfo: SERVER_INFO } }
  }
  if (method === 'ping') return { jsonrpc: '2.0', id, result: {} }
  if (method === 'tools/list') return { jsonrpc: '2.0', id, result: { tools: TOOL_LIST } }
  if (method === 'tools/call') {
    const name = params?.name
    const args = params?.arguments ?? {}
    try {
      let out
      if (name === 'tool_gate_suggest') out = engine.suggest(String(args.sessionId ?? 'default'), String(args.text ?? ''))
      else if (name === 'tool_gate_reveal') out = engine.reveal(String(args.sessionId ?? 'default'), Array.isArray(args.tools) ? args.tools : [])
      else if (name === 'tool_gate_status') out = engine.status(String(args.sessionId ?? 'default'))
      else if (name === 'tool_gate_reset') out = engine.reset(String(args.sessionId ?? 'default'))
      else if (name === 'tool_gate_export_policy') out = engine.exportPolicy(String(args.host ?? 'generic'))
      else return { jsonrpc: '2.0', id, error: { code: -32602, message: `Unknown tool: ${String(name ?? '')}` } }
      return { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: JSON.stringify(out, null, 2) }], isError: false } }
    } catch (err) {
      return { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: String(err?.message ?? err) }], isError: true } }
    }
  }
  if (id === undefined) return null
  return { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${String(method ?? '')}` } }
}

function writeFrame(obj, mode) {
  const payload = Buffer.from(JSON.stringify(obj), 'utf8')
  if (mode === 'content-length') {
    process.stdout.write(`Content-Length: ${payload.length}\r\n\r\n`)
    process.stdout.write(payload)
  } else {
    process.stdout.write(payload)
    process.stdout.write('\n')
  }
}

let buf = Buffer.alloc(0)
let mode = null
let queue = Promise.resolve()
const enqueue = (raw, m) => {
  queue = queue.then(async () => {
    let msg
    try { msg = JSON.parse(raw) } catch { writeFrame({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }, m); return }
    const resp = await handle(msg)
    if (resp) writeFrame(resp, m)
  }).catch(() => {})
}
function drain() {
  while (buf.length > 0) {
    if (buf.length > MAX_FRAME_BYTES) { buf = Buffer.alloc(0); return }
    if (/^Content-Length:/i.test(buf.subarray(0, Math.min(32, buf.length)).toString('ascii'))) {
      const sep = buf.indexOf('\r\n\r\n')
      const lf = sep < 0 ? buf.indexOf('\n\n') : -1
      const end = sep >= 0 ? sep : lf
      const dl = sep >= 0 ? 4 : 2
      if (end < 0) return
      const m = /Content-Length:\s*(\d+)/i.exec(buf.subarray(0, end).toString('ascii'))
      if (!m) { buf = buf.subarray(end + dl); continue }
      const len = Number(m[1])
      if (buf.length < end + dl + len) return
      const body = buf.subarray(end + dl, end + dl + len).toString('utf8')
      buf = buf.subarray(end + dl + len)
      mode = 'content-length'
      enqueue(body, mode)
      continue
    }
    const nl = buf.indexOf('\n')
    if (nl < 0) return
    const line = buf.subarray(0, nl).toString('utf8').trim()
    buf = buf.subarray(nl + 1)
    if (!line) continue
    mode = mode ?? 'ndjson'
    enqueue(line, mode)
  }
}
process.stdin.on('data', (c) => { buf = Buffer.concat([buf, c]); drain() })
process.stdin.on('end', () => { const rest = buf.toString('utf8').trim(); if (rest && !/^Content-Length:/i.test(rest)) enqueue(rest, mode ?? 'ndjson') })
