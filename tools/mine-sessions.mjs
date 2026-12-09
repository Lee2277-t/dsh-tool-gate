// 用本机历史会话里的真实用户消息，测门控分类规则的误报率。
// 运行：node tools/mine-sessions.mjs [会话目录]
// 默认读 $DSH_HOME/sessions（或 ~/.dsh/sessions），也可以用环境变量 DSH_SESSIONS 覆盖。
import { readdirSync, readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { zstdDecompressSync } from "node:zlib"
import { RULES, classifyText, ruleHits } from "../index.js"

const ROOT = process.argv[2] ?? process.env.DSH_SESSIONS ?? join(process.env.DSH_HOME ?? join(homedir(), ".dsh"), "sessions")
const MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])

function decompress(path) {
  const raw = readFileSync(path)
  const starts = []
  for (let i = 0; i + 4 <= raw.length; i++) if (raw.compare(MAGIC, 0, 4, i, i + 4) === 0) starts.push(i)
  let text = ""
  for (let k = 0; k < starts.length; k++) {
    const end = k + 1 < starts.length ? starts[k + 1] : raw.length
    try {
      text += zstdDecompressSync(raw.subarray(starts[k], end)).toString("utf8")
    } catch {
      // 跳过坏帧
    }
  }
  return text
}

function textOf(content) {
  const parts = []
  for (const block of content ?? []) if (block?.type === "text" && typeof block.text === "string") parts.push(block.text)
  return parts.join("\n").trim()
}

/** 返回 Map<tool, 命中的那段文本>；走的是插件里同一套 ruleHits（含上传动词排除）。 */
function hits(text) {
  const body = classifyText(text)
  const out = new Map()
  if (!body) return out
  for (const hit of ruleHits(body, RULES)) if (!out.has(hit.tool)) out.set(hit.tool, hit.token)
  return out
}

const files = []
for (const dir of readdirSync(ROOT)) {
  const sub = join(ROOT, dir)
  let names = []
  try {
    names = readdirSync(sub)
  } catch {
    continue
  }
  for (const name of names) {
    const p = join(sub, name, "session.v4.jsonl.zstd")
    try {
      readFileSync(p)
      files.push(p)
    } catch {
      // 不是会话目录
    }
  }
}

let total = 0
let triggered = 0
let sessionCount = 0
let sessionsTriggered = 0
let firstHitAt = 0
const perTool = new Map()
const tokens = new Map()
const samples = []

for (const file of files) {
  const text = decompress(file)
  // 只统计真人会话：子代理会话（delegationDepth > 0）的"用户消息"其实是上级 agent 写的工单
  let header
  try {
    header = JSON.parse(text.split("\n")[0])
  } catch {
    continue
  }
  if ((header?.delegationDepth ?? 0) > 0) continue
  let sessionMessages = 0
  let sessionHit = false
  sessionCount += 1
  for (const line of text.split("\n")) {
    if (!line.startsWith('{"type":"user/message"')) continue
    let event
    try {
      event = JSON.parse(line)
    } catch {
      continue
    }
    // 只算真人输入：user-approval / 系统注入的伪用户消息不算
    if (event?.data?.source?.kind !== "user") continue
    const message = textOf(event.data.content)
    if (!message) continue
    total += 1
    sessionMessages += 1
    const hit = hits(message)
    if (hit.size === 0) continue
    triggered += 1
    if (!sessionHit) {
      sessionHit = true
      firstHitAt += sessionMessages
    }
    for (const [tool, token] of hit) {
      perTool.set(tool, (perTool.get(tool) ?? 0) + 1)
      const key = tool + " :: " + token
      tokens.set(key, (tokens.get(key) ?? 0) + 1)
    }
    samples.push({ message: message.replace(/\s+/g, " ").slice(0, 60), hit: [...hit.keys()] })
  }
  if (sessionHit) sessionsTriggered += 1
}

console.log("会话 " + sessionCount + " 个，其中 " + sessionsTriggered + " 个至少触发一次（" + ((sessionsTriggered / Math.max(sessionCount,1)) * 100).toFixed(1) + "%）")
console.log("真人消息 " + total + " 条，触发 " + triggered + " 条（" + ((triggered / Math.max(total,1)) * 100).toFixed(1) + "%）；首次触发平均发生在第 " + (sessionsTriggered ? (firstHitAt / sessionsTriggered).toFixed(1) : "-") + " 条消息")
if (total > 0) console.log("触发率 " + ((triggered / total) * 100).toFixed(1) + "%")
console.log("")
for (const [tool, count] of [...perTool.entries()].sort((a, b) => b[1] - a[1])) {
  console.log("  " + tool.padEnd(18) + count)
}
console.log("")
console.log("命中词 Top 20：")
for (const [key, count] of [...tokens.entries()].sort((a, b) => b[1] - a[1]).slice(0, 20)) {
  console.log("  " + key.padEnd(42) + count)
}
console.log("")
const only = process.argv[2]
const shown = only ? samples.filter((s) => s.hit.some((t) => t.includes(only))) : samples
console.log("触发样例（前 12 条）：")
for (const sample of shown.slice(0, 12)) {
  console.log("  [" + sample.hit.join(",") + "] " + sample.message)
}


