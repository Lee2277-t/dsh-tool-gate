/**
 * dsh-tool-gate — 会话级工具门控。
 * 思路：会话开始时把「这一轮大概率用不上」的第三方工具从该 agent 的工具视图里
 * 隐藏（ctx.tools.restrict），消息里出现对应意图时再放出来。
 *
 * 三条硬约束（来自对 lazy-mcp / mcp-lazy-proxy / kimi-code select_tools 等项目的研究）：
 *   1. 只在「可见集合真的变了」的时候改一次；相等就 return。改工具表 = 改请求
 *      前缀 = prefix cache 整段重建，抖一次就白省一轮。
 *   2. 会话内只加不减（单调加宽）。回收要等强条件，代价不值得。
 *   3. 常驻核心不动：核心工具、以及本插件的判断一旦错了也能靠常驻工具兜底。
 *
 * 机制说明：restrict 必须挂在 agent 作用域上，所以每个 agent 用 agent.ctx.effect
 * 包一层，agent 释放时自动解除。工具名在 restrict 里必须已存在，否则会抛错，
 * 因此每次刷新前都按当前已知工具名过滤一遍。
 */

import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"

/**
 * 默认门控清单，分两段：
 *   - free-search 的 8 个（advanced_search 常驻），是 web_search/web_fetch 的便捷层；
 *   - 核心大件里的低频项。实测这 37 个合起来约 3 万字符 ≈ 8600 tokens，占工具面的 58%。
 * 常驻的 29 个是每次都要用的（pwsh/读写/编辑/搜索/子代理/待办/交付等）。
 */
const DEFAULT_GATED = [
  // free-search 便捷层
  "free_search_test",
  "platform_search",
  "video_search",
  "weather",
  "multi_search",
  "research",
  "cache_search",
  "domain_search",
  // 核心大件：低频、但 schema 很贵
  "workflow",
  "plugin_manager",
  "schedule_create",
  "schedule_edit",
  "schedule_list",
  "schedule_view",
  "cordis_inspect",
  "subagent_fork",
  "list_subagent_models",
  "codex_dispatch",
  "claude_dispatch",
  "video_probe",
  "video_analyze",
  "video_ask",
  "font_subset",
  "font_coverage",
  "zip_list",
  "zip_verify",
  "aigc_label_check",
  "aigc_label_write",
  "miniapp_asset_audit",
  "miniapp_privacy_scan",
  "miniapp_release_check",
  "repo_audit",
  "secret_scan",
  "load_workspace_dependencies",
]

/** 无论配置怎么写都不许藏的工具：藏了会直接让会话失去基本能力或自主性。 */
const NEVER_GATE = new Set([
  "web_search",
  "web_fetch",
  "read",
  "write",
  "edit",
  "pwsh",
  "bash",
  "ask_user_question",
  "todo_write",
  "present",
  "skill",
  "skill_read",
  "skill_search",
  "subagent",
  "send_message",
  "list_agents",
  "interrupt_agent",
  "update_goal",
  "create_goal",
  "get_goal",
])

const DEFAULT_RULES = [
  {
    tools: ["weather"],
    re: /(天气|气温|温度|下雨|降雨|降雪|下雪|风力|紫外线|雾霾|天气预报|(?<![\w-])weather(?![\w-])|(?<![\w-])forecast(?![\w-])|temperature)/i,
  },
  {
    tools: ["video_search"],
    re: /(找.{0,6}视频|看.{0,6}视频|短视频|影片|视频推荐|bilibili|哔哩哔哩|b站|youtube|vimeo|抖音|快手|(?<![\w-])video(?![\w-]))/i,
  },
  {
    tools: ["domain_search"],
    re: /(arxiv|论文|文献|\bdoi\b|pypi|pip install|crates\.io|npm 包|软件包|版本号|\bcve\b|漏洞|\bnvd\b|\bosv\b|股价|汇率|财报|基金净值|sec edgar|world ?bank|imf|huggingface|end.?of.?life|数据集|专利|国家标准|法规条文)/i,
  },
  {
    tools: ["platform_search"],
    re: /(github|gitlab|v2ex|reddit|hacker ?news|ycombinator|stack ?overflow|维基百科|wikipedia|掘金|豆瓣|知乎|qiita|论坛|帖子|微博|小红书|贴吧)/i,
  },
  {
    tools: ["multi_search"],
    re: /(多源|多个来源|交叉验证|多方消息|不同引擎|几个引擎|对比.{0,4}(来源|报道|说法))/i,
  },
  {
    tools: ["research"],
    re: /(调研|研究一下|深入研究|综述|全面了解|系统性.{0,4}(了解|调查)|资料收集|写.{0,4}报告|(?<![\w-])research(?![\w-]))/i,
  },
  {
    tools: ["cache_search"],
    re: /(之前(查|搜|抓|读)过|缓存的|刚才那篇|上次那篇|重新翻|earlier (search|page|result))/i,
  },
  {
    tools: ["free_search_test"],
    re: /(测试.{0,6}(引擎|搜索)|测.{0,4}(一下|试).{0,8}(引擎|搜索|哪个)|哪个(引擎|搜索)|引擎.{0,4}(测试|可用|能用)|搜索.{0,4}(失败|不可用|能用)|搜不到东西)/i,
  },
  // ---- 核心大件：每组一句话，宁可多放不可少放（这些是能力型工具，藏错了模型会答"我没有这个能力"）----
  {
    tools: ["plugin_manager", "cordis_inspect"],
    re: /(插件|plugin|bundle|扩展包|装个.{0,4}(东西|工具)|服务清单|事件清单|工具清单|inspect)/i,
  },
  {
    tools: ["schedule_create", "schedule_edit", "schedule_list", "schedule_view"],
    re: /(定时|每天|每周|每月|提醒我|日程|排期|\bcron\b|(?<![\w-])schedule(?![\w-])|(?:定|设)个.{0,4}任务)/i,
  },
  {
    tools: ["workflow", "subagent_fork"],
    re: /(工作流|编排|多步骤流程|批量跑|并行.{0,6}(做|处理|跑|子任务)|同时.{0,4}(做|处理|跑)|拆成.{0,6}子任务|派个.{0,4}(子代理|人|agent)|(?<![\w-])(workflow|fork)(?![\w-])|subagent)/i,
  },
  {
    tools: ["codex_dispatch", "claude_dispatch"],
    re: /((交给|让|用|call).{0,6}(codex|claude)|(?<![\w-])(codex|claude)(?![\w-])|claude code)/i,
  },
  {
    tools: ["video_probe", "video_analyze", "video_ask"],
    re: /(视频分析|(这段|这条|这个).{0,4}视频|镜头|录屏|逐帧|转场|\.(mp4|mov|mkv|webm)\b)/i,
  },
  {
    tools: ["font_subset", "font_coverage"],
    re: /(字体|(?<![\w-])font(?![\w-])|woff2?|ttf|otf|子集化|缺字|字形)/i,
  },
  {
    tools: ["zip_list", "zip_verify"],
    re: /(压缩包|(?<![\w-])zip(?![\w-])|解压|打包.{0,6}(发|交付|给)|归档)/i,
  },
  {
    tools: ["aigc_label_check", "aigc_label_write"],
    re: /(aigc|隐式标识|生成内容标识|内容标识)/i,
  },
  {
    tools: ["miniapp_asset_audit", "miniapp_privacy_scan", "miniapp_release_check"],
    re: /(小程序|miniapp|微信开发者工具|隐私指引)/i,
  },
  {
    tools: ["repo_audit", "secret_scan"],
    re: /(发布前.{0,8}(检查|审计|扫)|密钥泄露|敏感信息|凭证泄露|开源前|脱敏|有没有把.{0,6}(密钥|密码)).{0,6}/i,
  },
  {
    tools: ["load_workspace_dependencies"],
    re: /(依赖路径|内置依赖|python.{0,4}路径|node.{0,4}(路径|在哪)|dependencies 路径)/i,
  },
]

const DEFAULTS = {
  enabled: true,
  gated: DEFAULT_GATED,
  alwaysVisible: ["advanced_search"],
  rules: [],
  debug: false,
  /** 记住每个会话放行过哪些工具，重启后接着用；关掉就是纯进程内状态。 */
  remember: true,
}

/** 只读导出的默认规则，供 test/rules.test.mjs 离线校验。 */
export const RULES = DEFAULT_RULES

// ---------------------------------------------------------------------------
// 放行记录：进程内状态是权威，磁盘只是一份派生缓存，用来跨重启保留"这个会话
// 已经需要过哪些工具"。读写失败一律降级为纯内存，不影响门控。
// ---------------------------------------------------------------------------

const HOME = process.env.DSH_HOME || ""
const STATE_DIR = HOME ? join(HOME, "tool-gate") : ""
const STATE_FILE = STATE_DIR ? join(STATE_DIR, "reveals.json") : ""
const STATS_FILE = STATE_DIR ? join(STATE_DIR, "stats.jsonl") : ""
const RETENTION_MS = 30 * 24 * 60 * 60 * 1000

function loadReveals() {
  if (!STATE_FILE) return {}
  try {
    const data = JSON.parse(readFileSync(STATE_FILE, "utf8"))
    if (data === null || typeof data !== "object") return {}
    const now = Date.now()
    const out = {}
    for (const [id, entry] of Object.entries(data)) {
      if (entry === null || typeof entry !== "object") continue
      if (typeof entry.at === "number" && now - entry.at > RETENTION_MS) continue
      const tools = Array.isArray(entry.tools) ? entry.tools.filter((t) => typeof t === "string") : []
      if (tools.length > 0) out[id] = { at: entry.at ?? now, tools }
    }
    return out
  } catch {
    return {}
  }
}

function saveReveals(all) {
  if (!STATE_FILE) return
  try {
    const now = Date.now()
    const pruned = {}
    for (const [id, entry] of Object.entries(all)) {
      if (now - (entry?.at ?? 0) <= RETENTION_MS) pruned[id] = entry
    }
    mkdirSync(STATE_DIR, { recursive: true })
    writeFileSync(STATE_FILE, JSON.stringify(pruned), "utf8")
  } catch {
    // 写不进去就只保留内存态
  }
}

function toList(value) {
  if (value === undefined || value === null) return []
  return Array.isArray(value) ? value.filter((v) => typeof v === "string") : []
}

function messageText(message) {
  const parts = []
  for (const block of message?.content ?? []) {
    if (block?.type === "text" && typeof block.text === "string") parts.push(block.text)
  }
  return parts.join("\n").trim()
}

/**
 * 只有真人（或调度器）发来的消息才代表意图。收件箱里还混着时间上下文、子代理回执、
 * 审批策略通知、工具结果回灌等等——它们的正文里出现关键词不代表用户要查这件事。
 * 实测：子代理回执里的「气温」会把父会话的 weather 放出来。
 */
const HUMAN_SOURCES = new Set(["user", "scheduled", "task", "client"])

export function isHumanMessage(message) {
  const kind = message?.source?.kind
  return kind === undefined || HUMAN_SOURCES.has(kind)
}

function messagesText(messages) {
  return (messages ?? [])
    .filter(isHumanMessage)
    .map(messageText)
    .filter(Boolean)
    .join("\n")
    .trim()
}

/**
 * 粘贴的材料不是意图。带代码块/标题/表格的长文本只判定第一个代码块之前的部分，
 * 否则「贴一段日志里出现了 weather」就会把工具永久放出来（放行是单调的，误判代价是整场会话）。
 *
 * 另外先剥掉 URL 和本地路径：`https://bilibili.com/...`、`@C:\x\video-lens\a.js`
 * 里的关键词是「材料」，不代表要搜视频或要查包。实测这两个来源贡献了最多的误报。
 */
/**
 * 按规则表匹配一段已预处理的正文，返回 [{tool, token}]。
 * classify 与离线回放脚本共用这一份，避免"测的"和"跑的"不是同一套逻辑。
 */
export function ruleHits(body, rules = DEFAULT_RULES) {
  const out = []
  const seen = new Set()
  const platformSkip = uploadMotion(body)
  for (const rule of rules) {
    if (!rule.re.test(body)) continue
    if (platformSkip && rule.tools.includes("platform_search")) continue
    const match = body.match(rule.re)
    const token = match === null ? rule.tools[0] : match[0]
    for (const tool of rule.tools) {
      if (seen.has(tool)) continue
      seen.add(tool)
      out.push({ tool, token })
    }
  }
  return out
}

const PLATFORM_WORD =
  /(github|gitlab|gitee|b站|bilibili|youtube|reddit|v2ex|知乎|stack ?overflow|hacker ?news|npm|豆瓣|掘金|qiita|vimeo|twitter|推特)/i
const UPLOAD_WORD =
  /(上传|推送|推到|发到|传到|提交到|部署到|发布到|\bpush\b|\bcommit\b|\bpublish\b|\bdeploy\b)/i
const CLAUSE = /[，,。；;！!？?\n]/

/**
 * 消息是不是只在说「把东西传到某个平台」。
 * 「项目做完发到 GitHub」和「去 GitHub 找现成的」完全是两件事，前者不需要 platform_search。
 * 按标点切句逐段判断：只要有一句提到平台却不是说上传，就不算上传语境——
 * 「经常去 github 找东西，做完传到 github」这种混着说的，仍然按检索处理。
 */
export function uploadMotion(body) {
  let sawPlatform = false
  for (const clause of body.split(CLAUSE)) {
    if (!PLATFORM_WORD.test(clause)) continue
    sawPlatform = true
    if (!UPLOAD_WORD.test(clause)) return false
  }
  return sawPlatform
}

export function classifyText(text) {
  if (typeof text !== "string" || text.length === 0) return ""
  const fence = text.search(/```/)
  const pasteLike = fence >= 0 || /\n#{1,3}\s/.test(text) || /\n\|\s*-{3,}/.test(text)
  let body =
    pasteLike && text.length > 400 ? (fence < 0 ? text.slice(0, 400) : text.slice(0, fence)) : text
  body = body.replace(/https?:\/\/[^\s)）\]】]+/gi, " ")
  body = body.replace(/(?:^|\s)@?[A-Za-z]:[\\/][^\s]*/g, " ")
  return body.trim()
}

function compileRules(config) {
  const rules = [...DEFAULT_RULES]
  for (const rule of config.rules ?? []) {
    const tools = toList(rule?.tools)
    if (!tools.length || typeof rule?.pattern !== "string") continue
    try {
      rules.push({ tools, re: new RegExp(rule.pattern, "i") })
    } catch {
      // 坏正则忽略，不因为一条自定义规则让整个插件起不来
    }
  }
  return rules
}

export function apply(ctx, config) {
  const cfg = { ...DEFAULTS, ...(config ?? {}) }
  if (cfg.enabled === false) return

  const alwaysVisible = new Set(toList(cfg.alwaysVisible))
  const gated = [...new Set(toList(cfg.gated))].filter(
    (name) => name.length > 0 && !NEVER_GATE.has(name) && !alwaysVisible.has(name),
  )
  if (gated.length === 0) return

  const rules = compileRules(cfg)
  const states = new Map()

  ctx.inject(["tools"], (sctx) => {
    const logger = sctx.logger
    const tools = sctx.tools

    // 放行记录的跨重启缓存；remember: false 时完全退化成进程内状态。
    const rememberOn = cfg.remember !== false && STATE_FILE !== ""
    const memory = rememberOn ? loadReveals() : {}
    const remember = (state) => {
      if (!rememberOn || state.shown.size === 0) return
      memory[state.agent.id] = { at: Date.now(), tools: [...state.shown] }
      saveReveals(memory)
    }

    const lift = (state) => {
      try {
        state.restriction?.()
      } catch (error) {
        logger.warn(`[tool-gate] 解除旧限制失败：${error?.message ?? error}`)
      }
      state.restriction = null
    }

    /**
     * 读该 scope 可见的工具定义（agent 视角）。
     * DSH 0.3 起 tools 服务改版：definitions(scope) / schemas(scope) 取消，
     * 换成 getAll(scope)；旧版 (.definitions) 仍兼容。
     */
    const listAll = (agent) => {
      if (typeof tools.getAll === "function") return tools.getAll(agent)
      if (typeof tools.definitions === "function") return tools.definitions(agent)
      throw new Error("tools service: no getAll()/definitions()")
    }

    /** 该 agent 当前可见的工具数；拿不到就返回 null，自检据此跳过。 */
    const countVisible = (agent) => {
      try {
        return listAll(agent).length
      } catch {
        return null
      }
    }

    /**
     * 估算被隐藏工具每轮占的 tokens：用模型可见 schema（name/description/parameters），
     * 按 ASCII 3.5 字/token 折算。只为日志好看，拿不到就返回 0，不影响门控本身。
     */
    const estimateTokens = (agent, names) => {
      try {
        const wanted = new Set(names)
        let chars = 0
        for (const definition of listAll(agent)) {
          if (!wanted.has(definition.name)) continue
          chars += JSON.stringify({
            name: definition.name,
            description: definition.description,
            parameters: definition.parameters,
          }).length
        }
        return chars > 0 ? Math.round(chars / 3.5) : 0
      } catch {
        return 0
      }
    }

    // 配置里写了、但当前根本没有注册的工具：只提示一次，不参与门控。
    try {
      const knownGlobal = new Set(listAll().map((definition) => definition.name))
      for (const agent of sctx.get("agents")?.list?.() ?? []) {
        try {
          for (const definition of listAll(agent)) knownGlobal.add(definition.name)
        } catch {
          // 单个 agent 读不到就跳过
        }
      }
      const missing = gated.filter((name) => !knownGlobal.has(name))
      if (missing.length > 0) {
        logger.info(`[tool-gate] 这些工具此刻还没注册（启动顺序所致），稍后自动补刷：${missing.join(", ")}`)
      }
    } catch {
      // 读不到全局工具表就不提示，不影响主流程
    }

    const refresh = (state) => {
      // 已知工具名 = attach 快照 ∪ 当前 agent 视图 ∪ 全局表。
      // 不能直接用当前限制下的视图：被藏的工具已经不在里面，会越算越小（抖动）。
      // 0.3.0 的 deny 虽然接受任意名字（不报错），但把不存在的名字算进 deny 会夸大
      // 隐藏数量、并把自检计数弄错，所以仍然按 known 过滤。
      const known = new Set(state.knownBase ?? [])
      try {
        for (const definition of listAll(state.agent)) known.add(definition.name)
        for (const definition of listAll()) known.add(definition.name)
      } catch (error) {
        logger.warn(`[tool-gate] 读取工具表失败：${error?.message ?? error}`)
        return
      }
      const deny = gated.filter((name) => !state.shown.has(name) && known.has(name))
      const key = deny.join("\u0000")
      if (key === state.key) return
      state.key = key
      lift(state)
      if (deny.length === 0) {
        state.hidden = 0
        state.savings = 0
        return
      }
      const before = countVisible(state.agent)
      const saved = estimateTokens(state.agent, deny)
      state.hidden = deny.length
      state.savings = saved
      try {
        state.restriction = state.agent.ctx.tools.restrict({ deny })
        logger.info(
          `[tool-gate] 会话 ${state.agent.id} 隐藏 ${deny.length} 个工具${saved > 0 ? `（约 ${saved} tokens/轮）` : ""}：${deny.join(", ")}`,
        )
      } catch (error) {
        logger.warn(`[tool-gate] 隐藏工具失败：${error?.message ?? error}`)
        return
      }
      // 自检：限制必须真的改变这个 agent 的工具视图，否则说明它走的是另一条解析路径
      // （例如预设自带的 toolSet），此时记一条警告，而不是假装成功。
      const after = countVisible(state.agent)
      if (before !== null && after !== null && after > before - deny.length) {
        logger.warn(
          `[tool-gate] 限制未生效：会话 ${state.agent.id} 可见工具 ${before} → ${after}（预期减 ${deny.length}）`,
        )
      }
    }

    const reveal = (state, names, reason) => {
      const hit = []
      for (const name of names) {
        if (!gated.includes(name) || state.shown.has(name)) continue
        state.shown.add(name)
        hit.push(name)
      }
      if (hit.length === 0) return false
      state.reveals += hit.length
      if (state.firstRevealTurn === null) state.firstRevealTurn = state.turns > 0 ? state.turns : 1
      logger.info(`[tool-gate] 放行 ${hit.join(", ")}（${reason}）会话 ${state.agent.id}`)
      remember(state)
      return true
    }

    const classify = (state, text) => {
      const body = classifyText(text)
      if (!body) return false
      const tools = []
      for (const hit of ruleHits(body, rules)) {
        if (!tools.includes(hit.tool)) tools.push(hit.tool)
      }
      let changed = reveal(state, tools, "命中关键词")
      // 用户直接点名某个工具时也放行（大小写不敏感）
      const lower = body.toLowerCase()
      const named = gated.filter((name) => lower.includes(name.toLowerCase()))
      changed = reveal(state, named, "直接点名") || changed
      return changed
    }

    const attach = (agent) => {
      if (states.has(agent.id)) return
      // 重启前这个会话已经放行过哪些工具，接上；只保留仍然在本插件门控名单里的。
      const saved = rememberOn ? (memory[agent.id]?.tools ?? []) : []
      // 先记一份未施加任何限制时的工具视图：核心工具（workflow/plugin_manager/schedule_* 等）
      // 是跟随预设挂在 agent 上的，全局 definitions() 里看不到它们。
      let knownBase = []
      try {
        knownBase = listAll(agent).map((definition) => definition.name)
      } catch {
        knownBase = []
      }
      const state = {
        agent,
        shown: new Set(saved.filter((name) => gated.includes(name))),
        key: null,
        restriction: null,
        offAgent: null,
        offPreStep: null,
        offLate: null,
        knownBase,
        hidden: 0,
        savings: 0,
        turns: 0,
        reveals: 0,
        firstRevealTurn: null,
      }
      states.set(agent.id, state)
      // agent 释放时解除限制；同时把 disposer 留在 state 里，插件卸载时也能主动撤掉，
      // 否则重载后旧实例的限制会残留到会话结束（restrict 是叠加的，不会报错，但会泄漏）。
      state.offAgent = agent.ctx.effect(() => () => {
        lift(state)
        states.delete(agent.id)
      })
      // 挂在这个 agent 自己的 ctx 上，才会只收到它的 pre-step（见上面的说明）。
      try {
        state.offPreStep = agent.ctx.on("agent/pre-step", onPreStep(state))
      } catch (error) {
        logger.warn(`[tool-gate] 挂 pre-step 失败：${error?.message ?? error}`)
      }
      refresh(state)
      // 有些插件（free-search、miniapp-audit 等）的工具是在 agent 建好之后才注册的，
      // attach 那一刻的视图里没有它们，会让整场少藏一批（实测启动后只藏了 17/35）。
      // 启动窗口用一次延时刷新补上；之后每轮收件/开步也会再刷。
      state.offLate = setTimeout(() => {
        try {
          if (states.get(agent.id) === state) refresh(state)
        } catch (error) {
          logger.warn(`[tool-gate] 补刷失败：${error?.message ?? error}`)
        }
      }, 3000)
      if (typeof state.offLate?.unref === "function") state.offLate.unref()
    }

    /**
     * 一个会话的账本：隐藏了多少、省了多少、第几轮第一次放行。
     * 写到 stats.jsonl 供 tools/stats-report.mjs 汇总，用来回答"这套东西到底有没有用"。
     */
    const recordStats = (state, reason) => {
      if (!STATS_FILE || state.turns <= 0) return
      try {
        mkdirSync(STATE_DIR, { recursive: true })
        appendFileSync(
          STATS_FILE,
          JSON.stringify({
            at: Date.now(),
            sessionId: state.agent.id,
            reason,
            turns: state.turns,
            hidden: state.hidden,
            savingsPerTurn: state.savings,
            reveals: state.reveals,
            firstRevealTurn: state.firstRevealTurn,
            shown: [...state.shown],
          }) + "\n",
          "utf8",
        )
      } catch {
        // 记不上就算了，不影响门控
      }
    }

    /**
     * 解除某个会话的门控。
     * agent 释放时不要主动调用 agent.ctx 上的 effect disposer：那一刻 cordis 正在
     * 拆除该上下文，重入会抛 "Cannot read properties of undefined (reading 'catch')"。
     * 只有插件自己卸载时才需要显式拆。
     */
    const detach = (agentId, disposeScope = false) => {
      const state = states.get(agentId)
      if (!state) return
      recordStats(state, disposeScope ? "unload" : "disposed")
      if (state.offLate !== null) clearTimeout(state.offLate)
      if (disposeScope) {
        state.offPreStep?.()
        state.offAgent?.()
      }
      lift(state)
      states.delete(agentId)
    }

    /**
     * 按需补挂：agent/created 可能在本插件注册监听之前就已经发生（启动时恢复会话），
     * 启动时的在线会话扫描也可能发生在会话恢复之前。任何事件只要带着 agent，
     * 就顺手把状态补上，避免整场会话没人管。
     */
    const stateFor = (agent) => {
      if (agent?.id === undefined) return undefined
      let state = states.get(agent.id)
      if (state !== undefined) return state
      try {
        attach(agent)
      } catch (error) {
        logger.warn(`[tool-gate] 补挂会话失败：${error?.message ?? error}`)
        return undefined
      }
      state = states.get(agent.id)
      if (state !== undefined && cfg.debug === true) {
        logger.info(`[tool-gate] 补挂会话 ${agent.id}（agent/created 早于插件加载）`)
      }
      return state
    }

    // 插件卸载/重载时清掉所有仍然挂着的限制。
    ctx.effect(() => () => {
      for (const agentId of [...states.keys()]) detach(agentId, true)
    })

    ctx.on("agent/created", (payload) => {
      const agent = payload?.agent
      if (agent?.id === undefined) return
      try {
        attach(agent)
      } catch (error) {
        logger.warn(`[tool-gate] 初始化会话失败：${error?.message ?? error}`)
      }
    })

    ctx.on("agent/disposed", (payload) => {
      if (payload?.agent?.id !== undefined) detach(payload.agent.id)
    })

    ctx.on("agent/inbox/inserted", (payload) => {
      const state = stateFor(payload?.agent)
      if (!state) return
      if (!isHumanMessage(payload.message)) return
      try {
        // 先补齐这一轮才注册进来的工具，再判意图；两件事都会导致一次前缀重建，
        // 放在同一处做，最多只付一次。
        refresh(state)
        if (classify(state, messageText(payload.message))) refresh(state)
      } catch (error) {
        logger.warn(`[tool-gate] 判定失败：${error?.message ?? error}`)
      }
    })

    // 注意：agent/pre-step 的 payload 里没有 agent（只有 messages/turn/step/signal/
    // modelSelection），所以这个兜底必须注册在 agent.ctx 上，由 cordis 的作用域告诉
    // 我们是哪个会话；注册在插件 ctx 上会拿到事件但认不出 agent，等于没写。
    // 它同时是 turns 计数和"消息早于 agent 建立"时的补判入口。
    const onPreStep = (state) => async (payload, next) => {
      if (payload?.step === 1) {
        state.turns += 1
        try {
          refresh(state)
          if (classify(state, messagesText(payload.messages))) refresh(state)
        } catch (error) {
          logger.warn(`[tool-gate] 判定失败：${error?.message ?? error}`)
        }
        // 长会话可能几天都不 dispose，只在卸载时记账会让账本永远是空的。
        // 首轮 + 每 5 轮补一条滚动记录，报告按 sessionId 取最新一条去重。
        if (state.turns === 1 || state.turns % 5 === 0) {
          try {
            recordStats(state, "turn")
          } catch {
            // 记账失败不影响门控
          }
        }
      }
      return next()
    }

    // 用过的工具就一直留着，避免后续步骤把它收回去。
    ctx.on("tools/pre-execute", (exec, next) => {
      const state = stateFor(exec?.agent)
      if (state && gated.includes(exec?.name) && !state.shown.has(exec.name)) {
        state.shown.add(exec.name)
        remember(state)
        refresh(state)
      }
      return next()
    })

    // 插件加载时把已经活着的会话也纳入门控，避免要重启才有变化。
    try {
      for (const agent of sctx.get("agents")?.list?.() ?? []) {
        if (agent?.id !== undefined) attach(agent)
      }
    } catch (error) {
      logger.warn(`[tool-gate] 扫描在线会话失败：${error?.message ?? error}`)
    }
  })
}
