/**
 * 端到端测试：真跑一遍 apply(ctx)，用假宿主记录它对工具表做了什么。
 *
 * 本插件不注册任何工具，它是一道门：agent 出现时对 agent 自己的作用域调用
 * `ctx.tools.restrict({ deny })`，真人消息命中意图或模型真的调用过某个工具后，
 * 把 deny 单调收窄。这条契约在源码里读不出来——restrict 的调用次数和每次的
 * deny 集合才是行为本身，所以这里在独立 node 进程里 import 真入口，配一个记录
 * 每次调用的假宿主。
 *
 * 为什么只有一个文件：Node 24 的 `node --test` 会把 test/ 下每个 .mjs 都当成
 * 测试文件跑（包括子目录），所以 helper 放到别的文件里会被当成一个必然失败的
 * 用例。这里改成同一个文件带一个探针模式：带了 DSH_TOOL_GATE_PROBE 就是子进程
 * （只跑一个场景、打印一行 JSON），否则注册 node:test 用例。
 *
 * 不写真实 DSH_HOME：探针会把 DSH_HOME 清空（纯内存态）；只有跨重启那条用例
 * 申请一个 os.tmpdir() 下的临时目录，跑完即删。
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

// fileURLToPath：URL.pathname 会把非 ASCII 路径转义，本机检出目录含中文名。
const SELF = fileURLToPath(import.meta.url)
const ROOT = fileURLToPath(new URL('..', import.meta.url))
const ENTRY = new URL('../index.js', import.meta.url).href
const NEXT = 'NEXT'

// 门控名单里必须有、但任何情况下都不许藏的核心工具。
const CORE = ['read', 'write', 'edit', 'pwsh', 'web_search', 'web_fetch', 'advanced_search', 'todo_write']
// 可以被门控的低频工具。
const OPTIONAL = ['weather', 'video_search', 'domain_search', 'workflow', 'zip_list']

// ---------------------------------------------------------------------------
// 假宿主
// ---------------------------------------------------------------------------

/**
 * 造一个假宿主。它只实现插件真正用到的几个面：
 *   ctx.inject / ctx.effect / ctx.on / ctx.get / ctx.tool / sctx.tools / sctx.logger
 * restrict 的语义按宿主文档实现：被 deny 的工具从该 agent 的视图里消失，返回
 * 的 disposer 可以撤销（插件就是靠这个做单调加宽的）。
 *
 * `flags` 用来把某个宿主调用改成抛错，验证插件降级而不是炸穿。
 */
function createHost({ tools = [], agentTools = {}, flags = {} } = {}) {
  const log = { info: [], warn: [], debug: [], error: [] }
  const logger = {
    info: (message) => log.info.push(String(message)),
    warn: (message) => log.warn.push(String(message)),
    debug: (message) => log.debug.push(String(message)),
    error: (message) => log.error.push(String(message)),
  }

  const globalTools = [...tools]
  const hidden = new Map() // agentId -> Set(name)
  const restrictCalls = [] // { agent, deny }
  const restrictions = [] // { agent, deny, active, lifts }
  const registered = []
  const online = []

  /** 某个 agent 此刻可见的工具名。 */
  const visible = (agent) => {
    const names = new Set(globalTools)
    if (agent !== undefined) {
      for (const name of agentTools[agent.id] ?? []) names.add(name)
    }
    const hiddenNames = agent !== undefined ? hidden.get(agent.id) : undefined
    return [...names].filter((name) => !hiddenNames?.has(name))
  }

  const toolService = {
    definitions(agent) {
      if (flags.definitionsGlobalThrow === true && agent === undefined) throw new Error('definitions exploded')
      if (flags.definitionsAgentThrow === true && agent !== undefined) throw new Error('agent definitions exploded')
      return visible(agent).map((name) => ({ name, description: `tool ${name}`, parameters: { type: 'object' } }))
    },
    schemas(agent) {
      if (flags.schemasThrow === true) throw new Error('schemas exploded')
      return toolService.definitions(agent)
    },
    register(name) {
      registered.push(name)
    },
  }

  const makeAgent = (id) => {
    const agent = { id, handlers: new Map(), effects: [] }
    agent.ctx = {
      effect(callback) {
        const disposer = callback()
        const record = { calls: 0 }
        const wrapped = () => {
          record.calls += 1
          // 重复 dispose 不该再触发一次清理：宿主偶尔会重入。
          if (record.calls === 1 && typeof disposer === 'function') disposer()
        }
        agent.effects.push({ wrapped, record })
        return wrapped
      },
      on(event, handler) {
        if (flags.agentOnThrow === true) throw new Error('agent.on exploded')
        const list = agent.handlers.get(event) ?? []
        list.push(handler)
        agent.handlers.set(event, list)
        return () => {
          const index = list.indexOf(handler)
          if (index >= 0) list.splice(index, 1)
        }
      },
      tools: {
        restrict(options) {
          if (flags.restrictThrow === true) throw new Error('restrict exploded')
          const deny = Array.isArray(options?.deny) ? [...options.deny] : []
          restrictCalls.push({ agent: id, deny })
          const record = { agent: id, deny, active: true, lifts: 0 }
          restrictions.push(record)
          const set = new Set(hidden.get(id) ?? [])
          for (const name of deny) set.add(name)
          hidden.set(id, set)
          return () => {
            record.lifts += 1
            record.active = false
            const current = hidden.get(id)
            if (current === undefined) return
            for (const name of deny) current.delete(name)
          }
        },
      },
    }
    return agent
  }

  const handlers = new Map()
  const effects = []
  const injections = []

  const resolveService = (name) => {
    if (name !== 'agents') return undefined
    if (flags.agentsThrow === true) throw new Error('agents service exploded')
    return { list: () => online.slice() }
  }

  // 注入回调拿到的 sctx：只有 tools / logger / get 会被用到。
  const scope = {
    logger,
    tools: toolService,
    get: (name) => resolveService(name),
  }

  const ctx = {
    inject(deps, callback) {
      injections.push(deps)
      callback(scope)
      return () => {}
    },
    effect(callback) {
      const disposer = callback()
      effects.push(disposer)
      return () => {
        if (typeof disposer === 'function') disposer()
      }
    },
    on(event, handler) {
      const list = handlers.get(event) ?? []
      list.push(handler)
      handlers.set(event, list)
      return () => {
        const index = list.indexOf(handler)
        if (index >= 0) list.splice(index, 1)
      }
    },
    get: (name) => resolveService(name),
    tool(name) {
      registered.push(name)
    },
  }

  // 事件分发：第二个参数 next 让 waterfall 监听器能继续（返回值记下来断言）。
  const emit = async (event, payload) => {
    const results = []
    for (const handler of [...(handlers.get(event) ?? [])]) results.push(await handler(payload, () => NEXT))
    return results
  }
  const emitAgent = async (agent, event, payload) => {
    const results = []
    for (const handler of [...(agent.handlers.get(event) ?? [])]) results.push(await handler(payload, () => NEXT))
    return results
  }

  return {
    ctx,
    scope,
    log,
    injections,
    registered,
    restrictCalls,
    restrictions,
    makeAgent,
    addOnline: (agent) => online.push(agent),
    visible,
    emit,
    emitAgent,
    liftsFor: (id) => restrictions.filter((record) => record.agent === id).map((record) => record.lifts),
    get listeners() {
      return [...handlers.keys()]
    },
    // 模拟插件卸载：cordis 会执行 apply 作用域里注册的 effect disposer。
    unload() {
      for (const disposer of [...effects]) {
        if (typeof disposer === 'function') disposer()
      }
    },
  }
}

/** 一条真人消息，content 里只有一段文本。 */
const humanMessage = (text, kind) => ({
  ...(kind === undefined ? {} : { source: { kind } }),
  content: [{ type: 'text', text }],
})

const preStep = (text) => ({
  step: 1,
  messages: [{ role: 'user', content: [{ type: 'text', text }] }],
})

// ---------------------------------------------------------------------------
// 场景：每个场景是一个独立的子进程
// ---------------------------------------------------------------------------

const SCENARIOS = {
  async 'gate-on-agent-created'(plugin) {
    const host = createHost({ tools: [...CORE, ...OPTIONAL], agentTools: { a1: ['plugin_manager'] } })
    // 先造 agent 但不上线：这样只有 agent/created 这一条路能把它纳入门控。
    const agent = host.makeAgent('a1')
    const visibleBefore = host.visible(agent)
    plugin.apply(host.ctx, {
      gated: ['weather', 'video_search', 'domain_search', 'workflow', 'zip_list', 'plugin_manager', 'read', 'web_search'],
    })
    const beforeCreate = host.restrictCalls.length
    await host.emit('agent/created', { agent })
    return {
      injections: host.injections,
      registered: host.registered,
      beforeCreate,
      deny: host.restrictCalls.map((call) => call.deny),
      visibleBefore,
      visible: host.visible(agent),
      warnings: host.log.warn,
      infoCount: host.log.info.length,
    }
  },

  async 'live-sessions'(plugin) {
    const host = createHost({ tools: [...CORE, 'weather', 'zip_list'] })
    const agent = host.makeAgent('live-1')
    host.addOnline(agent)
    plugin.apply(host.ctx, { gated: ['weather', 'zip_list'] })
    return {
      injections: host.injections.length,
      deny: host.restrictCalls.map((call) => call.deny),
      visible: host.visible(agent),
    }
  },

  async 'no-change-guard'(plugin) {
    const host = createHost({ tools: [...CORE, 'weather'] })
    plugin.apply(host.ctx, { gated: ['weather'] })
    const agent = host.makeAgent('quiet-1')
    await host.emit('agent/created', { agent })
    const afterAttach = host.restrictCalls.length
    // 同一段没有意图的消息连续走两轮：拒绝集合没变，就不该再动工具表。
    const first = await host.emitAgent(agent, 'agent/pre-step', preStep('把 utils.js 里的 parseDate 改成返回 ISO 字符串'))
    const second = await host.emitAgent(agent, 'agent/pre-step', preStep('把 utils.js 里的 parseDate 改成返回 ISO 字符串'))
    // step 2 不重新判定：判定只在每轮第一步做一次。
    const third = await host.emitAgent(agent, 'agent/pre-step', { step: 2, messages: [{ role: 'user', content: [{ type: 'text', text: '明天天气怎么样' }] }] })
    return {
      afterAttach,
      afterRepeats: host.restrictCalls.length,
      nextValues: [...first, ...second, ...third],
    }
  },

  async 'reveal-on-intent'(plugin) {
    const host = createHost({ tools: [...CORE, 'weather', 'video_search', 'domain_search'] })
    plugin.apply(host.ctx, { gated: ['weather', 'video_search', 'domain_search'] })
    const agent = host.makeAgent('intent-1')
    await host.emit('agent/created', { agent })
    const pre = await host.emitAgent(agent, 'agent/pre-step', preStep('明天北京天气怎么样，要带伞吗'))
    await host.emit('agent/inbox/inserted', {
      agent,
      message: humanMessage('帮我找几个 B 站视频', 'user'),
    })
    return {
      deny: host.restrictCalls.map((call) => call.deny),
      active: host.restrictions.map((record) => record.active),
      lifts: host.restrictions.map((record) => record.lifts),
      nextValues: pre,
      visible: host.visible(agent),
    }
  },

  async 'non-human-source'(plugin) {
    const host = createHost({ tools: [...CORE, 'weather', 'domain_search'] })
    plugin.apply(host.ctx, { gated: ['weather', 'domain_search'] })
    const agent = host.makeAgent('source-1')
    await host.emit('agent/created', { agent })
    const callsByStep = [host.restrictCalls.length]
    // 子代理回执：正文里有「气温」「npm 包」，但不是用户在问。
    await host.emit('agent/inbox/inserted', { agent, message: humanMessage('北京明天气温 -4.7~-0.2°C，npm 包版本也查一下', 'agent-message') })
    callsByStep.push(host.restrictCalls.length)
    // 每轮注入的时间快照。
    await host.emit('agent/inbox/inserted', { agent, message: humanMessage('明天天气', 'time-context') })
    callsByStep.push(host.restrictCalls.length)
    // 真人消息（没有 source 的旧事件也按真人处理）。
    await host.emit('agent/inbox/inserted', { agent, message: humanMessage('明天天气怎么样') })
    callsByStep.push(host.restrictCalls.length)
    // 缺 agent / 缺 message 的畸形事件不该抛。
    await host.emit('agent/inbox/inserted', { message: humanMessage('明天天气怎么样') })
    callsByStep.push(host.restrictCalls.length)
    await host.emit('agent/inbox/inserted', { agent, message: undefined })
    callsByStep.push(host.restrictCalls.length)
    return {
      callsByStep,
      deny: host.restrictCalls.map((call) => call.deny),
      visible: host.visible(agent),
    }
  },

  async 'direct-naming'(plugin) {
    const host = createHost({ tools: [...CORE, 'multi_search'] })
    plugin.apply(host.ctx, { gated: ['multi_search'] })
    const agent = host.makeAgent('named-1')
    await host.emit('agent/created', { agent })
    await host.emit('agent/inbox/inserted', {
      agent,
      message: humanMessage('用 multi_search 这个工具重新查一遍', 'user'),
    })
    return {
      deny: host.restrictCalls.map((call) => call.deny),
      lifts: host.liftsFor('named-1'),
      visible: host.visible(agent),
    }
  },

  async 'always-visible'(plugin) {
    const host = createHost({ tools: [...CORE, 'weather', 'zip_list'] })
    plugin.apply(host.ctx, { gated: ['weather', 'zip_list'], alwaysVisible: ['weather'] })
    const agent = host.makeAgent('always-1')
    await host.emit('agent/created', { agent })
    await host.emit('agent/inbox/inserted', {
      agent,
      message: humanMessage('天气怎么样，顺便验证一下这个压缩包', 'user'),
    })
    return {
      deny: host.restrictCalls.map((call) => call.deny),
      lifts: host.liftsFor('always-1'),
      visible: host.visible(agent),
    }
  },

  async 'execution-reveals'(plugin) {
    const host = createHost({ tools: [...CORE, 'weather', 'zip_list'] })
    plugin.apply(host.ctx, { gated: ['weather', 'zip_list'] })
    const agent = host.makeAgent('exec-1')
    await host.emit('agent/created', { agent })
    const nextValues = []
    const afterCreate = host.restrictCalls.length
    nextValues.push(...(await host.emit('tools/pre-execute', { agent, name: 'zip_list' })))
    const afterZip = host.restrictCalls.length
    // 已经放行过的工具：再执行一次不该再改工具表。
    nextValues.push(...(await host.emit('tools/pre-execute', { agent, name: 'zip_list' })))
    const afterRepeat = host.restrictCalls.length
    // 不在门控名单里、甚至没有 agent 的执行事件都只是透传。
    nextValues.push(...(await host.emit('tools/pre-execute', { agent, name: 'read' })))
    nextValues.push(...(await host.emit('tools/pre-execute', { name: 'unknown' })))
    const afterUnknown = host.restrictCalls.length
    // 最后一个被门控的工具也用掉了：拒绝集合变空，撤掉限制而不是再 restrict 一次。
    nextValues.push(...(await host.emit('tools/pre-execute', { agent, name: 'weather' })))
    return {
      afterCreate,
      afterZip,
      afterRepeat,
      afterUnknown,
      afterWeather: host.restrictCalls.length,
      deny: host.restrictCalls.map((call) => call.deny),
      nextValues,
      visible: host.visible(agent),
    }
  },

  async 'disabled-configs'(plugin) {
    const probe = (config) => {
      const host = createHost({ tools: [...CORE, 'weather'] })
      if (config === undefined) plugin.apply(host.ctx)
      else plugin.apply(host.ctx, config)
      return { injections: host.injections.length, listeners: host.listeners }
    }
    return {
      defaults: probe(undefined),
      disabled: probe({ enabled: false }),
      emptyGate: probe({ gated: [] }),
      allNeverGate: probe({ gated: ['read', 'web_search', 'todo_write'] }),
      alwaysVisible: probe({ gated: ['weather'], alwaysVisible: ['weather'] }),
    }
  },

  async 'bad-config'(plugin) {
    const host = createHost({ tools: [...CORE, 'weather', 'zip_list'] })
    plugin.apply(host.ctx, {
      gated: ['weather', 'zip_list'],
      alwaysVisible: 42, // 类型不对
      rules: [
        null, // 空规则
        { pattern: '([', tools: ['weather'] }, // 坏正则
        { pattern: 'hello', tools: 'not-a-list' }, // tools 不是数组
        { pattern: 'hello', tools: ['weather', 'zip_list'] }, // 唯一一条有效自定义规则
      ],
      debug: 'yes', // 不是布尔值
      remember: false,
    })
    const agent = host.makeAgent('bad-1')
    await host.emit('agent/created', { agent })
    await host.emit('agent/inbox/inserted', { agent, message: humanMessage('hello there', 'user') })

    // 配置类型完全写错时：不许抛。
    const invalidHost = createHost({ tools: [...CORE, 'weather'] })
    let invalid = { threw: false, message: '' }
    try {
      plugin.apply(invalidHost.ctx, { gated: 'weather' })
    } catch (error) {
      invalid = { threw: true, message: String(error?.message ?? error) }
    }
    return {
      deny: host.restrictCalls.map((call) => call.deny),
      lifts: host.liftsFor('bad-1'),
      visible: host.visible(agent),
      invalidGated: { ...invalid, injected: invalidHost.injections.length },
    }
  },

  async 'host-failures'(plugin) {
    const cases = {}
    const tools = [...CORE, 'weather']
    const config = { gated: ['weather'] }

    // 1. 刷新时全局工具表读不出来：记一条警告，不要继续算 deny。
    {
      const host = createHost({ tools, flags: { definitionsGlobalThrow: true } })
      const agent = host.makeAgent('f1')
      try {
        plugin.apply(host.ctx, config)
        await host.emit('agent/created', { agent })
        cases.globalDefinitions = { threw: false, restrictCalls: host.restrictCalls.length, warnings: host.log.warn.length }
      } catch (error) {
        cases.globalDefinitions = { threw: true, message: String(error?.message ?? error) }
      }
    }

    // 2. restrict 被宿主拒绝：警告一次，视图保持原样。
    {
      const host = createHost({ tools, flags: { restrictThrow: true } })
      const agent = host.makeAgent('f2')
      try {
        plugin.apply(host.ctx, config)
        await host.emit('agent/created', { agent })
        cases.restrictThrows = { threw: false, restrictCalls: host.restrictCalls.length, warnings: host.log.warn.length, visible: host.visible(agent).length }
      } catch (error) {
        cases.restrictThrows = { threw: true, message: String(error?.message ?? error) }
      }
    }

    // 3. schema 投影读不到：只是算不出省了多少 tokens，门控照旧。
    {
      const host = createHost({ tools, flags: { schemasThrow: true } })
      const agent = host.makeAgent('f3')
      plugin.apply(host.ctx, config)
      await host.emit('agent/created', { agent })
      cases.schemasThrow = { restrictCalls: host.restrictCalls.length, warnings: host.log.warn.length, visible: host.visible(agent).length }
    }

    // 4. agent 作用域拒绝挂 pre-step：门控仍要生效，只是少了兜底判定。
    {
      const host = createHost({ tools, flags: { agentOnThrow: true } })
      const agent = host.makeAgent('f4')
      plugin.apply(host.ctx, config)
      await host.emit('agent/created', { agent })
      cases.agentHookThrows = { threw: false, restrictCalls: host.restrictCalls.length, warnings: host.log.warn.length }
    }

    // 5. agents 服务读不出来：插件加载不该失败。
    {
      const host = createHost({ tools, flags: { agentsThrow: true } })
      try {
        plugin.apply(host.ctx, config)
        cases.agentsService = { threw: false, injections: host.injections.length, warnings: host.log.warn.length }
      } catch (error) {
        cases.agentsService = { threw: true, message: String(error?.message ?? error) }
      }
    }

    return { cases }
  },

  async 'disposal'(plugin) {
    const host = createHost({ tools: [...CORE, 'weather', 'zip_list'] })
    const config = { gated: ['weather', 'zip_list'] }
    const d1 = host.makeAgent('d1')
    const d2 = host.makeAgent('d2')
    plugin.apply(host.ctx, config)
    await host.emit('agent/created', { agent: d1 })
    await host.emit('agent/created', { agent: d2 })
    const d2Before = host.visible(d2).length
    // 会话结束：限制要撤掉，另一个会话不受影响。
    await host.emit('agent/disposed', { agent: d1 })
    const d1Visible = host.visible(d1).length
    // 宿主随后会拆掉 agent 作用域：清理函数重入不该再撤一次。
    for (const effect of d1.effects) effect.wrapped()
    const d1LiftsAfterTeardown = host.liftsFor('d1')
    // 插件卸载：所有还挂着的限制都要拆干净。
    host.unload()
    return {
      calls: host.restrictCalls.length,
      d1Lifts: host.liftsFor('d1'),
      d1LiftsAfterTeardown,
      d1Visible,
      d2Before,
      d2After: host.visible(d2).length,
      d2Lifts: host.liftsFor('d2'),
      d2PreStepHandlers: (d2.handlers.get('agent/pre-step') ?? []).length,
    }
  },

  async 'late-attach'(plugin) {
    // agent/created 早于插件注册监听：第一条收件箱消息必须把它补挂进来。
    const host = createHost({ tools: [...CORE, 'weather'] })
    plugin.apply(host.ctx, { gated: ['weather'], debug: true })
    const agent = host.makeAgent('late-1')
    await host.emit('agent/inbox/inserted', { agent, message: humanMessage('明天天气怎么样', 'user') })
    return {
      deny: host.restrictCalls.map((call) => call.deny),
      lifts: host.liftsFor('late-1'),
      visible: host.visible(agent),
      infoCount: host.log.info.length,
      warnings: host.log.warn,
    }
  },

  async 'persistence'(plugin) {
    const stateHome = process.env.DSH_TOOL_GATE_STATE
    if (!stateHome) throw new Error('persistence 场景需要 DSH_TOOL_GATE_STATE')
    const host = createHost({ tools: [...CORE, 'weather', 'zip_list'] })
    plugin.apply(host.ctx, { gated: ['weather', 'zip_list'] })
    const agent = host.makeAgent('persist-1')
    await host.emit('agent/created', { agent })
    await host.emit('agent/inbox/inserted', { agent, message: humanMessage('明天天气怎么样', 'user') })
    return {
      firstDeny: host.restrictCalls.map((call) => call.deny),
      firstVisible: host.visible(agent),
      saved: JSON.parse(readFileSync(join(stateHome, 'tool-gate', 'reveals.json'), 'utf8')),
      warnings: host.log.warn,
    }
  },

  async 'persistence-restart'(plugin) {
    const stateHome = process.env.DSH_TOOL_GATE_STATE
    if (!stateHome) throw new Error('persistence-restart 场景需要 DSH_TOOL_GATE_STATE')
    const tools = [...CORE, 'weather', 'zip_list']
    const config = { gated: ['weather', 'zip_list'] }

    // 「重启」：新宿主、同一个会话 id，已经放行过的工具不该再被藏起来。
    const second = createHost({ tools })
    plugin.apply(second.ctx, config)
    const agent = second.makeAgent('persist-1')
    await second.emit('agent/created', { agent })

    // 缓存文件坏了：退化成纯内存，门控照常，不许抛。
    writeFileSync(join(stateHome, 'tool-gate', 'reveals.json'), '{ not json at all', 'utf8')
    const third = createHost({ tools })
    plugin.apply(third.ctx, config)
    const fresh = third.makeAgent('persist-2')
    await third.emit('agent/created', { agent: fresh })

    // 读得出来但不能全信：过期条目要清掉，非对象条目要跳过，非字符串工具名要过滤。
    writeFileSync(
      join(stateHome, 'tool-gate', 'reveals.json'),
      JSON.stringify({
        'persist-3': { at: 1, tools: ['weather'] }, // 30 天以前
        'persist-4': 'garbage', // 不是对象
        'persist-5': { at: Date.now(), tools: [42, 'zip_list'] }, // 混了非字符串
      }),
      'utf8',
    )
    const stale = createHost({ tools })
    plugin.apply(stale.ctx, config)
    const expired = stale.makeAgent('persist-3')
    await stale.emit('agent/created', { agent: expired })
    const filtered = stale.makeAgent('persist-5')
    await stale.emit('agent/created', { agent: filtered })

    return {
      secondDeny: second.restrictCalls.map((call) => call.deny),
      secondVisible: second.visible(agent),
      corruptedDeny: third.restrictCalls.map((call) => call.deny),
      corruptedVisible: third.visible(fresh),
      expiredDeny: stale.restrictCalls.filter((call) => call.agent === 'persist-3').map((call) => call.deny),
      filteredDeny: stale.restrictCalls.filter((call) => call.agent === 'persist-5').map((call) => call.deny),
      warnings: [...second.log.warn, ...third.log.warn, ...stale.log.warn],
    }
  },
}

function describeExports(module) {
  return {
    apply: typeof module.apply,
    RULES: Array.isArray(module.RULES) ? module.RULES.length : null,
    classifyText: typeof module.classifyText,
    ruleHits: typeof module.ruleHits,
    uploadMotion: typeof module.uploadMotion,
    isHumanMessage: typeof module.isHumanMessage,
  }
}

/** 子进程入口：只跑一个场景，打印一行 JSON。 */
async function runProbe(name) {
  // 必须在 import 之前：index.js 在模块求值时就固化 STATE_DIR。
  process.env.DSH_HOME = process.env.DSH_TOOL_GATE_STATE ?? ''
  let plugin
  try {
    plugin = await import(ENTRY)
  } catch (error) {
    if (name !== 'entry') throw error
    return {
      importError: { code: error?.code ?? null, message: String(error?.message ?? error).slice(0, 500) },
      exports: null,
    }
  }
  if (name === 'entry') return { importError: null, exports: describeExports(plugin) }
  const scenario = SCENARIOS[name]
  if (scenario === undefined) throw new Error(`未知场景：${name}`)
  return scenario(plugin)
}

// ---------------------------------------------------------------------------
// 父进程：每个用例起一个独立 node 进程
// ---------------------------------------------------------------------------

function runScenario(name, extraEnv = {}) {
  const result = spawnSync(process.execPath, [SELF], {
    encoding: 'utf8',
    timeout: 60_000,
    windowsHide: true,
    env: { ...process.env, DSH_TOOL_GATE_PROBE: name, DSH_TOOL_GATE_STATE: '', ...extraEnv },
  })
  const stderr = String(result.stderr ?? '')
  if (result.error) throw result.error
  const stdout = String(result.stdout ?? '')
  const line = stdout
    .split(/\r?\n/u)
    .map((value) => value.trim())
    .filter((value) => value.startsWith('{'))
    .at(-1)
  if (line === undefined) {
    throw new Error(`探针(${name})没有输出 JSON（exit ${result.status}）\nstdout:\n${stdout}\nstderr:\n${stderr}`)
  }
  const payload = JSON.parse(line)
  if (payload.ok !== true) {
    throw new Error(`探针(${name})失败：${payload.error?.message ?? ''}\n${payload.error?.stack ?? ''}\nstderr:\n${stderr}`)
  }
  return payload.data
}

function defineTests() {
  test('entry imports in an isolated process and exports the gate API', (t) => {
    const data = runScenario('entry')
    if (data.importError !== null) {
      const { code, message } = data.importError
      // 宿主 peer 没装是 skip，不是失败：本机没有 DSH 安装是常态。
      if (code === 'ERR_MODULE_NOT_FOUND' && /@deepseek-ai\//u.test(message)) {
        const source = readFileSync(join(ROOT, 'index.js'), 'utf8')
        assert.match(source, /^export function apply\(/mu)
        assert.match(source, /^export const RULES =/mu)
        t.skip(`宿主 peer 未安装（${message.slice(0, 80)}）`)
        return
      }
      throw new Error(`插件入口 import 失败：${message}`)
    }
    assert.equal(data.exports.apply, 'function')
    assert.equal(data.exports.classifyText, 'function')
    assert.equal(data.exports.ruleHits, 'function')
    assert.equal(data.exports.uploadMotion, 'function')
    assert.equal(data.exports.isHumanMessage, 'function')
    assert.equal(typeof data.exports.RULES, 'number')
    assert.ok(data.exports.RULES > 0, 'RULES 不该是空表')
  })

  test('apply() injects the tools service, registers no tools, and denies gated ones', () => {
    const data = runScenario('gate-on-agent-created')
    assert.deepEqual(data.injections, [['tools']], 'apply 必须 inject 工具服务')
    assert.deepEqual(data.registered, [], '这是门控插件，不应注册任何工具')
    assert.equal(data.beforeCreate, 0, 'agent 建好之前不该调用 restrict')
    assert.equal(data.deny.length, 1, '建好一个 agent 只该改一次工具表')
    assert.deepEqual(data.deny[0], ['weather', 'video_search', 'domain_search', 'workflow', 'zip_list', 'plugin_manager'])
    assert.equal(data.visibleBefore.length, 14)
    assert.equal(data.visible.length, 8)
    for (const name of data.deny[0]) assert.ok(!data.visible.includes(name), `被门控的工具仍可见：${name}`)
    for (const name of ['read', 'write', 'pwsh', 'web_search', 'advanced_search', 'todo_write']) {
      assert.ok(data.visible.includes(name), `核心工具被藏了：${name}`)
    }
    assert.deepEqual(data.warnings, [], '正常宿主上不该有告警')
  })

  test('sessions already alive when the plugin loads are gated too', () => {
    const data = runScenario('live-sessions')
    assert.equal(data.injections, 1)
    assert.deepEqual(data.deny, [['weather', 'zip_list']])
    assert.equal(data.visible.length, 8)
  })

  test('a refresh with nothing new does not touch the tool table again', () => {
    const data = runScenario('no-change-guard')
    assert.equal(data.afterAttach, 1)
    assert.equal(data.afterRepeats, 1, '拒绝集合没变时不应再次 restrict，否则 prefix cache 整段重建')
    assert.deepEqual(data.nextValues, [NEXT, NEXT, NEXT], 'pre-step 是 waterfall，必须透传 next')
  })

  test('human intent in a pre-step widens the gate monotonically', () => {
    const data = runScenario('reveal-on-intent')
    assert.deepEqual(data.deny, [
      ['weather', 'video_search', 'domain_search'],
      ['video_search', 'domain_search'],
      ['domain_search'],
    ])
    assert.deepEqual(data.active, [false, false, true], '旧限制必须被撤掉，只剩最新的那条')
    assert.deepEqual(data.lifts, [1, 1, 0])
    assert.deepEqual(data.nextValues, [NEXT])
    assert.ok(data.visible.includes('weather'))
    assert.ok(data.visible.includes('video_search'))
    assert.ok(!data.visible.includes('domain_search'))
  })

  test('messages that are not human intent are not treated as intent', () => {
    const data = runScenario('non-human-source')
    assert.deepEqual(data.callsByStep, [1, 1, 1, 2, 2, 2], '只有真人消息能改变工具表')
    assert.deepEqual(data.deny, [['weather', 'domain_search'], ['domain_search']])
    assert.ok(data.visible.includes('weather'))
    assert.ok(!data.visible.includes('domain_search'))
  })

  test('directly naming a gated tool reveals it without any keyword rule', () => {
    const data = runScenario('direct-naming')
    assert.deepEqual(data.deny, [['multi_search']])
    assert.deepEqual(data.lifts, [1])
    assert.ok(data.visible.includes('multi_search'))
  })

  test('alwaysVisible tools are never denied, even when a rule wants them', () => {
    const data = runScenario('always-visible')
    assert.deepEqual(data.deny, [['zip_list']], 'alwaysVisible 里的工具不该进 deny')
    assert.deepEqual(data.lifts, [1])
    assert.ok(data.visible.includes('weather'))
    assert.ok(data.visible.includes('zip_list'))
    assert.equal(data.visible.length, 10)
  })

  test('executing a gated tool reveals it for the rest of the session', () => {
    const data = runScenario('execution-reveals')
    assert.equal(data.afterCreate, 1)
    assert.equal(data.afterZip, 2)
    assert.equal(data.afterRepeat, 2, '已放行的工具再执行一次不该重建工具表')
    assert.equal(data.afterUnknown, 2, '非门控工具 / 无 agent 的执行事件只是透传')
    assert.equal(data.afterWeather, 2, 'deny 变空时应该撤限制而不是再 restrict 一次')
    assert.deepEqual(data.deny, [['weather', 'zip_list'], ['weather']])
    assert.deepEqual(data.nextValues, [NEXT, NEXT, NEXT, NEXT, NEXT])
    assert.ok(data.visible.includes('zip_list'))
    assert.ok(data.visible.includes('weather'))
  })

  test('disabled or empty configuration leaves the tool table alone', () => {
    const data = runScenario('disabled-configs')
    assert.equal(data.defaults.injections, 1)
    assert.ok(data.defaults.listeners.includes('agent/created'))
    assert.ok(data.defaults.listeners.includes('tools/pre-execute'))
    for (const key of ['disabled', 'emptyGate', 'allNeverGate', 'alwaysVisible']) {
      assert.equal(data[key].injections, 0, `${key} 不该 inject`)
      assert.deepEqual(data[key].listeners, [], `${key} 不该注册事件`)
    }
  })

  test('malformed configuration is survived, and custom rules still apply', () => {
    const data = runScenario('bad-config')
    assert.deepEqual(data.deny, [['weather', 'zip_list']])
    assert.deepEqual(data.lifts, [1])
    assert.ok(data.visible.includes('weather'))
    assert.ok(data.visible.includes('zip_list'))
    assert.equal(data.invalidGated.threw, false, '配置类型写错也不该抛')
  })

  test('host failures degrade to warnings instead of escaping', () => {
    const data = runScenario('host-failures')
    assert.equal(data.cases.globalDefinitions.threw, false)
    assert.equal(data.cases.globalDefinitions.restrictCalls, 0)
    assert.ok(data.cases.globalDefinitions.warnings >= 1)

    assert.equal(data.cases.restrictThrows.threw, false)
    assert.equal(data.cases.restrictThrows.restrictCalls, 0)
    assert.ok(data.cases.restrictThrows.warnings >= 1)
    assert.equal(data.cases.restrictThrows.visible, 9, 'restrict 失败时视图应保持原样')

    assert.equal(data.cases.schemasThrow.restrictCalls, 1, '算不出 tokens 也要继续门控')
    assert.equal(data.cases.schemasThrow.warnings, 0)
    assert.equal(data.cases.schemasThrow.visible, 8)

    assert.equal(data.cases.agentHookThrows.threw, false)
    assert.equal(data.cases.agentHookThrows.restrictCalls, 1)
    assert.ok(data.cases.agentHookThrows.warnings >= 1)

    assert.equal(data.cases.agentsService.threw, false)
    assert.equal(data.cases.agentsService.injections, 1)
    assert.ok(data.cases.agentsService.warnings >= 1)
  })

  test('disposal and plugin unload lift every restriction', () => {
    const data = runScenario('disposal')
    assert.equal(data.calls, 2)
    assert.deepEqual(data.d1Lifts, [1], '会话释放时限制应撤销且只撤一次')
    assert.deepEqual(data.d1LiftsAfterTeardown, [1], '宿主拆作用域时不该再撤一次')
    assert.equal(data.d1Visible, 10, '撤掉限制后该会话应恢复完整视图')
    assert.equal(data.d2Before, 8)
    assert.equal(data.d2After, 10, '插件卸载后另一个会话也要恢复')
    assert.deepEqual(data.d2Lifts, [1])
    assert.equal(data.d2PreStepHandlers, 0, '卸载后不该再有 pre-step 监听器残留')
  })

  test('an inbox event attaches an agent whose created event was missed', () => {
    const data = runScenario('late-attach')
    assert.deepEqual(data.deny, [['weather']], '补挂时先藏，再按消息放行')
    assert.deepEqual(data.lifts, [1])
    assert.ok(data.visible.includes('weather'))
    assert.ok(data.infoCount >= 2)
    assert.deepEqual(data.warnings, [])
  })

  test('reveal history survives a restart, and a broken cache is not fatal', () => {
    const stateHome = mkdtempSync(join(tmpdir(), 'dsh-tool-gate-state-'))
    try {
      const first = runScenario('persistence', { DSH_TOOL_GATE_STATE: stateHome })
      // 放行 weather 之后 deny 只剩 zip_list，所以第一场会话一共改两次工具表。
      assert.deepEqual(first.firstDeny, [['weather', 'zip_list'], ['zip_list']])
      assert.deepEqual(first.saved['persist-1'].tools, ['weather'])
      assert.equal(typeof first.saved['persist-1'].at, 'number')

      const restart = runScenario('persistence-restart', { DSH_TOOL_GATE_STATE: stateHome })
      // 重启后同一会话已经放行过的工具不该再被藏。
      assert.deepEqual(restart.secondDeny, [['zip_list']])
      assert.ok(restart.secondVisible.includes('weather'))
      // 缓存文件坏了只是退化成纯内存，门控按默认全隐藏，不许抛。
      assert.deepEqual(restart.corruptedDeny, [['weather', 'zip_list']])
      // 30 天前的记录被清掉：weather 重新回到 deny 里。
      assert.deepEqual(restart.expiredDeny, [['weather', 'zip_list']])
      // 工具名不是字符串时被过滤：只剩 zip_list 算放行过。
      assert.deepEqual(restart.filteredDeny, [['weather']])
      assert.deepEqual(restart.warnings, [], '缓存异常不该刷告警噪音')
    } finally {
      rmSync(stateHome, { recursive: true, force: true, maxRetries: 3 })
    }
  })
}

if (process.env.DSH_TOOL_GATE_PROBE) {
  try {
    const data = await runProbe(process.env.DSH_TOOL_GATE_PROBE)
    process.stdout.write(JSON.stringify({ ok: true, data }))
  } catch (error) {
    process.stdout.write(
      JSON.stringify({ ok: false, error: { message: String(error?.message ?? error), stack: String(error?.stack ?? '').slice(0, 2000) } }),
    )
    process.exitCode = 1
  }
} else {
  defineTests()
}
