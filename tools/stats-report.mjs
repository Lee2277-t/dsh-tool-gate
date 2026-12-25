// 汇总 tool-gate 的会话账本：$DSH_HOME/tool-gate/stats.jsonl
// 用法：node tools/stats-report.mjs
import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"

const file = join(process.env.DSH_HOME || ".", "tool-gate", "stats.jsonl")
if (!existsSync(file)) {
  console.log("还没有账本：", file)
  console.log("（会话结束/插件重载时才会追加，跑几天再来）")
  process.exit(0)
}

const rows = readFileSync(file, "utf8")
  .split("\n")
  .filter(Boolean)
  .map((line) => {
    try {
      return JSON.parse(line)
    } catch {
      return null
    }
  })
  .filter((row) => row && typeof row.turns === "number")

if (rows.length === 0) {
  console.log("账本为空")
  process.exit(0)
}

// 同一个会话会有多条滚动记录（首轮 + 每 5 轮 + 卸载时各一条），按 sessionId 取最新。
const bySession = new Map()
for (const row of rows) {
  const key = typeof row.sessionId === "string" ? row.sessionId : `anon-${rows.indexOf(row)}`
  const prev = bySession.get(key)
  if (!prev || (row.turns ?? 0) >= (prev.turns ?? 0)) bySession.set(key, row)
}
const sessions = [...bySession.values()]

const never = sessions.filter((row) => row.reveals === 0 && (row.shown?.length ?? 0) === 0)
const seeded = sessions.filter((row) => row.reveals === 0 && (row.shown?.length ?? 0) > 0)
const revealed = sessions.filter((row) => row.reveals > 0)
const totalTurns = sessions.reduce((sum, row) => sum + row.turns, 0)
const totalSaved = sessions.reduce((sum, row) => sum + row.savingsPerTurn * row.turns, 0)

const bucket = (turn) => (turn <= 1 ? "第1轮" : turn <= 5 ? "2-5轮" : turn <= 10 ? "6-10轮" : "10轮以后")
const buckets = new Map()
for (const row of revealed) {
  const key = bucket(row.firstRevealTurn ?? 99)
  buckets.set(key, (buckets.get(key) ?? 0) + 1)
}

console.log(`去重后 ${sessions.length} 个会话（原始 ${rows.length} 条记录），共 ${totalTurns} 轮`)
console.log(`全程没放行：${never.length} 个（${((100 * never.length) / sessions.length).toFixed(0)}%）`)
console.log(`之前放行过、记忆接上的：${seeded.length} 个`)
console.log(`本周期内放过行的：${revealed.length} 个`)
for (const key of ["第1轮", "2-5轮", "6-10轮", "10轮以后"]) {
  const count = buckets.get(key) ?? 0
  if (count > 0) console.log(`  首次放行在 ${key}：${count} 个`)
}
console.log(`平均隐藏 ${(sessions.reduce((sum, row) => sum + row.hidden, 0) / sessions.length).toFixed(1)} 个工具，` +
  `${Math.round(sessions.reduce((sum, row) => sum + row.savingsPerTurn, 0) / sessions.length)} tokens/轮`)

const late = revealed.filter((row) => (row.firstRevealTurn ?? 0) > 10)
if (late.length > 0) {
  console.log(`\n晚放行（>10 轮）${late.length} 个，这些会话前期省得最多，但重建发生在历史较长时，值得单独看：`)
  for (const row of late.slice(0, 10)) {
    console.log(`  ${row.sessionId.slice(0, 12)}… 第 ${row.firstRevealTurn} 轮首放，共 ${row.turns} 轮，放了 ${row.shown.join(",")}`)
  }
}

console.log(`\n理论总节省：${totalSaved.toLocaleString()} tokens（未扣前缀重建：每次工具表变化会重建一次）`)
