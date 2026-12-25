import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, test } from 'node:test'

const repoRoot = path.resolve(fileURLToPath(new URL('..', import.meta.url)))
const mcpScript = path.join(repoRoot, 'bin', 'mcp-server.mjs')

const created = []
function tmpHome() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tool-gate-mcp-'))
  created.push(dir)
  return dir
}
process.on('exit', () => {
  for (const dir of created) fs.rmSync(dir, { recursive: true, force: true })
})

function sendNdjson(messages, stateDir) {
  const input = messages.map((m) => JSON.stringify(m)).join('\n') + '\n'
  const env = { ...process.env, TOOL_GATE_HOME: stateDir }
  const res = spawnSync(process.execPath, [mcpScript], { input, encoding: 'utf8', env })
  assert.equal(res.status, 0, res.stderr)
  return res.stdout.trim().split('\n').filter(Boolean).map((line) => JSON.parse(line))
}

function frame(obj) {
  const body = Buffer.from(JSON.stringify(obj), 'utf8')
  return Buffer.concat([Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, 'ascii'), body])
}

function parseFramed(buf) {
  const out = []
  let off = 0
  while (off < buf.length) {
    const sep = buf.indexOf('\r\n\r\n', off)
    if (sep < 0) break
    const header = buf.subarray(off, sep).toString('ascii')
    const len = Number(/Content-Length:\s*(\d+)/i.exec(header)[1])
    out.push(JSON.parse(buf.subarray(sep + 4, sep + 4 + len).toString('utf8')))
    off = sep + 4 + len
  }
  return out
}

describe('universal stdio MCP server (bin/mcp-server.mjs)', () => {
  test('NDJSON: monotonic reveal, NEVER_GATE guard, persistence, reset, export_policy', () => {
    const stateDir = tmpHome()
    const replies = sendNdjson([
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } },
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { jsonrpc: '2.0', id: 2, method: 'tools/list' },
      { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'tool_gate_suggest', arguments: { sessionId: 's1', text: '今天天气怎么样' } } },
      { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'tool_gate_suggest', arguments: { sessionId: 's1', text: '随便聊聊' } } },
      { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'tool_gate_reveal', arguments: { sessionId: 's1', tools: ['zip_verify', 'read'] } } },
      { jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'tool_gate_status', arguments: { sessionId: 's1' } } },
      { jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'tool_gate_export_policy', arguments: { host: 'antigravity' } } },
      { jsonrpc: '2.0', id: 8, method: 'tools/call', params: { name: 'nope', arguments: {} } },
    ], stateDir)
    assert.equal(replies.length, 8)
    assert.equal(replies[0].result.serverInfo.name, 'tool-gate')
    assert.deepEqual(
      replies[1].result.tools.map((t) => t.name).sort(),
      ['tool_gate_export_policy', 'tool_gate_reset', 'tool_gate_reveal', 'tool_gate_status', 'tool_gate_suggest'],
    )
    const s1 = JSON.parse(replies[2].result.content[0].text)
    assert.deepEqual(s1.newlyRevealed, ['weather'])
    assert.equal(s1.changed, true)
    const s2 = JSON.parse(replies[3].result.content[0].text)
    assert.equal(s2.changed, false)
    assert.ok(s2.revealed.includes('weather'))
    const r = JSON.parse(replies[4].result.content[0].text)
    assert.deepEqual(r.newlyRevealed, ['zip_verify'])
    assert.ok(!r.revealed.includes('read'))
    const st = JSON.parse(replies[5].result.content[0].text)
    assert.deepEqual(st.revealed, ['weather', 'zip_verify'])
    const pol = JSON.parse(replies[6].result.content[0].text)
    assert.equal(pol.host, 'antigravity')
    assert.equal(pol.schema, 'tool-gate-policy-1')
    assert.ok(pol.neverGate.includes('read'))
    assert.equal(replies[7].error.code, -32602)

    const replies2 = sendNdjson([
      { jsonrpc: '2.0', id: 20, method: 'tools/call', params: { name: 'tool_gate_status', arguments: { sessionId: 's1' } } },
      { jsonrpc: '2.0', id: 21, method: 'tools/call', params: { name: 'tool_gate_reset', arguments: { sessionId: 's1' } } },
      { jsonrpc: '2.0', id: 22, method: 'tools/call', params: { name: 'tool_gate_status', arguments: { sessionId: 's1' } } },
    ], stateDir)
    assert.deepEqual(JSON.parse(replies2[0].result.content[0].text).revealed, ['weather', 'zip_verify'])
    assert.equal(JSON.parse(replies2[1].result.content[0].text).cleared, true)
    assert.deepEqual(JSON.parse(replies2[2].result.content[0].text).revealed, [])
  })

  test('Content-Length framing works identically', () => {
    const stateDir = tmpHome()
    const input = Buffer.concat([
      frame({ jsonrpc: '2.0', id: 10, method: 'initialize', params: { protocolVersion: '2024-11-05' } }),
      frame({ jsonrpc: '2.0', id: 11, method: 'ping' }),
    ])
    const res = spawnSync(process.execPath, [mcpScript], { input, env: { ...process.env, TOOL_GATE_HOME: stateDir } })
    assert.equal(res.status, 0)
    const replies = parseFramed(res.stdout)
    assert.equal(replies.length, 2)
    assert.equal(replies[0].id, 10)
    assert.equal(replies[0].result.protocolVersion, '2024-11-05')
    assert.equal(replies[1].id, 11)
  })
})
