// Cross-harness, zero-dependency tool-gating engine for tool-gate (dsh-tool-gate).
// Works with any agent harness via stdio MCP (bin/mcp-server.mjs) or direct JS import.
//
// Preserves the core design invariants:
//   1. Monotonic add-only reveal per session (cache-friendly: never churns tool lists back and forth).
//   2. NEVER_GATE core tools cannot be hidden even if misconfigured.
//   3. Optional disk persistence via TOOL_GATE_HOME (or DSH_HOME/tool-gate fallback).

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export const DEFAULT_GATED = [
  'free_search_test', 'platform_search', 'video_search', 'weather',
  'multi_search', 'research', 'cache_search', 'domain_search',
  'workflow', 'plugin_manager', 'schedule_create', 'schedule_edit',
  'schedule_list', 'schedule_view', 'cordis_inspect_list', 'cordis_inspect_query',
  'subagent_fork', 'list_subagent_models', 'codex_dispatch', 'claude_dispatch',
  'video_probe', 'video_analyze', 'video_ask', 'font_subset', 'font_coverage',
  'zip_list', 'zip_verify', 'aigc_label_check', 'aigc_label_write',
  'miniapp_asset_audit', 'miniapp_privacy_scan', 'miniapp_release_check',
  'repo_audit', 'secret_scan', 'load_workspace_dependencies',
]

export const NEVER_GATE = new Set([
  'web_search', 'web_fetch', 'read', 'write', 'edit', 'pwsh', 'bash',
  'ask_user_question', 'todo_write', 'present', 'skill', 'skill_read',
  'skill_search', 'subagent', 'send_message', 'list_agents',
  'interrupt_agent', 'update_goal', 'create_goal', 'get_goal',
])

export const DEFAULT_RULES = [
  { tools: ['weather'], re: /(天气|气温|温度|下雨|降雨|降雪|下雪|风力|紫外线|雾霾|天气预报|(?<![\w-])weather(?![\w-])|(?<![\w-])forecast(?![\w-])|temperature)/i },
  { tools: ['video_search'], re: /(找.{0,6}视频|看.{0,6}视频|短视频|影片|视频推荐|bilibili|哔哩哔哩|b站|youtube|vimeo|抖音|快手|(?<![\w-])video(?![\w-]))/i },
  { tools: ['domain_search'], re: /(arxiv|论文|文献|\bdoi\b|pypi|pip install|crates\.io|npm 包|软件包|版本号|\bcve\b|漏洞|\bnvd\b|\bosv\b|股价|汇率|财报|基金净值|sec edgar|world ?bank|imf|huggingface|end.?of.?life|数据集|专利|国家标准|法规条文)/i },
  { tools: ['platform_search'], re: /(github|gitlab|v2ex|reddit|hacker ?news|ycombinator|stack ?overflow|维基百科|wikipedia|掘金|豆瓣|知乎|qiita|论坛|帖子|微博|小红书|贴吧)/i },
  { tools: ['multi_search'], re: /(多源|多个来源|交叉验证|多方消息|不同引擎|几个引擎|对比.{0,4}(来源|报道|说法))/i },
  { tools: ['research'], re: /(调研|研究一下|深入研究|综述|全面了解|系统性.{0,4}(了解|调查)|资料收集|写.{0,4}报告|(?<![\w-])research(?![\w-]))/i },
  { tools: ['cache_search'], re: /(之前(查|搜|抓|读)过|缓存的|刚才那篇|上次那篇|重新翻|earlier (search|page|result))/i },
  { tools: ['free_search_test'], re: /(测试.{0,6}(引擎|搜索)|测.{0,4}(一下|试).{0,8}(引擎|搜索|哪个)|哪个(引擎|搜索)|引擎.{0,4}(测试|可用|能用)|搜索.{0,4}(失败|不可用|能用)|搜不到东西)/i },
  { tools: ['plugin_manager', 'cordis_inspect_list', 'cordis_inspect_query'], re: /(插件|plugin|bundle|扩展包|装个.{0,4}(东西|工具)|服务清单|事件清单|工具清单|inspect)/i },
  { tools: ['schedule_create', 'schedule_edit', 'schedule_list', 'schedule_view'], re: /(定时|每天|每周|每月|提醒我|日程|排期|\bcron\b|(?<![\w-])schedule(?![\w-])|(?:定|设)个.{0,4}任务)/i },
  { tools: ['workflow', 'subagent_fork'], re: /(工作流|编排|多步骤流程|批量跑|并行.{0,6}(做|处理|跑|子任务)|同时.{0,4}(做|处理|跑)|拆成.{0,6}子任务|派个.{0,4}(子代理|人|agent)|(?<![\w-])(workflow|fork)(?![\w-])|subagent)/i },
  { tools: ['codex_dispatch', 'claude_dispatch'], re: /((交给|让|用|call).{0,6}(codex|claude)|(?<![\w-])(codex|claude)(?![\w-])|claude code)/i },
  { tools: ['video_probe', 'video_analyze', 'video_ask'], re: /(视频分析|(这段|这条|这个).{0,4}视频|镜头|录屏|逐帧|转场|\.(mp4|mov|mkv|webm)\b)/i },
  { tools: ['font_subset', 'font_coverage'], re: /(字体|(?<![\w-])font(?![\w-])|woff2?|ttf|otf|子集化|缺字|字形)/i },
  { tools: ['zip_list', 'zip_verify'], re: /(压缩包|(?<![\w-])zip(?![\w-])|解压|打包.{0,6}(发|交付|给)|归档)/i },
  { tools: ['aigc_label_check', 'aigc_label_write'], re: /(aigc|隐式标识|生成内容标识|内容标识)/i },
  { tools: ['miniapp_asset_audit', 'miniapp_privacy_scan', 'miniapp_release_check'], re: /(小程序|miniapp|微信开发者工具|隐私指引)/i },
  { tools: ['repo_audit', 'secret_scan'], re: /(发布前.{0,8}(检查|审计|扫)|密钥泄露|敏感信息|凭证泄露|开源前|脱敏|有没有把.{0,6}(密钥|密码))/i },
  { tools: ['load_workspace_dependencies'], re: /(依赖路径|内置依赖|python.{0,4}路径|node.{0,4}(路径|在哪)|dependencies 路径)/i },
]

const RETENTION_MS = 30 * 24 * 60 * 60 * 1000

export function createGateEngine(options = {}) {
  const gatedSet = new Set((options.gated ?? DEFAULT_GATED).filter((t) => !NEVER_GATE.has(t)))
  const rules = options.rules ?? DEFAULT_RULES
  const stateDir = options.stateDir ?? (process.env.TOOL_GATE_HOME || (process.env.DSH_HOME ? join(process.env.DSH_HOME, 'tool-gate') : ''))
  const stateFile = stateDir ? join(stateDir, 'reveals.json') : ''

  const load = () => {
    if (!stateFile) return {}
    try {
      const data = JSON.parse(readFileSync(stateFile, 'utf8'))
      if (!data || typeof data !== 'object') return {}
      const now = Date.now()
      const out = {}
      for (const [id, entry] of Object.entries(data)) {
        if (!entry || typeof entry !== 'object') continue
        if (typeof entry.at === 'number' && now - entry.at > RETENTION_MS) continue
        const tools = Array.isArray(entry.tools) ? entry.tools.filter((t) => typeof t === 'string') : []
        if (tools.length) out[id] = { at: entry.at ?? now, tools }
      }
      return out
    } catch { return {} }
  }

  const sessions = load()
  const persist = () => {
    if (!stateFile) return
    try {
      mkdirSync(stateDir, { recursive: true })
      writeFileSync(stateFile, JSON.stringify(sessions), 'utf8')
    } catch { /* fallback to memory */ }
  }

  const matchText = (text) => {
    const matched = new Set()
    const input = String(text ?? '')
    for (const rule of rules) {
      if (rule.re.test(input)) {
        for (const t of rule.tools) {
          if (gatedSet.has(t) && !NEVER_GATE.has(t)) matched.add(t)
        }
      }
    }
    return [...matched].sort()
  }

  return {
    suggest(sessionId, text) {
      const matched = matchText(text)
      const current = new Set(sessions[sessionId]?.tools ?? [])
      const newlyRevealed = []
      for (const t of matched) {
        if (!current.has(t)) {
          current.add(t)
          newlyRevealed.push(t)
        }
      }
      if (newlyRevealed.length) {
        sessions[sessionId] = { at: Date.now(), tools: [...current].sort() }
        persist()
      }
      const hidden = [...gatedSet].filter((t) => !current.has(t)).sort()
      return { sessionId, matched, newlyRevealed, revealed: [...current].sort(), hidden, changed: newlyRevealed.length > 0 }
    },
    reveal(sessionId, tools = []) {
      const current = new Set(sessions[sessionId]?.tools ?? [])
      const newlyRevealed = []
      for (const t of tools) {
        if (typeof t === 'string' && !NEVER_GATE.has(t) && !current.has(t)) {
          current.add(t)
          newlyRevealed.push(t)
        }
      }
      if (newlyRevealed.length) {
        sessions[sessionId] = { at: Date.now(), tools: [...current].sort() }
        persist()
      }
      return { sessionId, newlyRevealed, revealed: [...current].sort(), changed: newlyRevealed.length > 0 }
    },
    status(sessionId) {
      const revealed = [...(sessions[sessionId]?.tools ?? [])].sort()
      const revealedSet = new Set(revealed)
      const hidden = [...gatedSet].filter((t) => !revealedSet.has(t)).sort()
      return { sessionId, revealed, hidden, gatedCount: gatedSet.size, neverGateCount: NEVER_GATE.size }
    },
    reset(sessionId) {
      const existed = Boolean(sessions[sessionId])
      delete sessions[sessionId]
      if (existed) persist()
      return { sessionId, cleared: existed }
    },
    exportPolicy(host = 'generic') {
      return {
        host,
        schema: 'tool-gate-policy-1',
        neverGate: [...NEVER_GATE].sort(),
        defaultGated: [...gatedSet].sort(),
        rules: rules.map((r) => ({ tools: r.tools, pattern: r.re.source, flags: r.re.flags })),
      }
    },
  }
}
