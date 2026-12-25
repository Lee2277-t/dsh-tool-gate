# tool-gate

**中文** · [English](README.en.md)

> 原名 `dsh-tool-gate`（npm 包名 `@lee2277/dsh-tool-gate` 保持兼容，旧 GitHub 地址自动 301 跳转）。现已提供跨宿主纯 JS 门控引擎（`lib/gate-engine.js`）+ 全宿主通用 stdio MCP 服务（`bin/mcp-server.mjs` + `server.json`）+ DSH 原生 bundle 插件。

## 全宿主 MCP 接入（Antigravity / Claude Code / Codex / Cursor / OpenCode / DSH）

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

暴露 5 个工具：`tool_gate_suggest`（意图匹配并单调放行）、`tool_gate_reveal`、`tool_gate_status`、`tool_gate_reset`、`tool_gate_export_policy`（导出可移植 JSON 策略）。状态保存在 `$TOOL_GATE_HOME/reveals.json`（兼容 `$DSH_HOME/tool-gate/reveals.json`），缺省退回内存。也可以在任意 Node 项目直接 `import { createGateEngine } from '@lee2277/dsh-tool-gate/engine'`。

## 安装（DSH 插件）

```yaml
# profile 的 cordis.patch.yml（或用市场「安装」页填本仓库 GitHub 地址）
- insert:
    - id: tool-gate
      name: '@lee2277/dsh-tool-gate'
```

本插件是标准 DSH bundle：`package.json` 里声明了 `dsh.bundle.patch`，安装后由宿主在每次启动时按 `cordis.patch.yml` 挂载。不需要构建步骤，没有运行时依赖。
会话级工具门控：会话开始时把某些工具从**这个 agent 的工具视图**里隐藏，等对话里出现对应意图、或模型真的用过之后再放出来。

## 解决什么

第三方插件经常一次注册一堆工具，每个工具的 schema 每轮都要随请求发一遍。以 `dsh-free-search` 为例，它的 9 个工具实测约 1847 tokens/轮——绝大多数会话根本用不到其中的 7 个。

## 怎么做的

- 用 Harness 原生的 `ctx.tools.restrict({ deny })`，挂在 `agent.ctx` 上：schema 呈现、查表、执行三者仍然对齐，**不碰插件自己的配置**，也不触发插件的重新加载。
- 判定在 `agent/inbox/inserted` 里做（消息进收件箱、开轮之前），关键词命中就把对应工具加回可见集。
- **会话内只加不减**。改工具表等于改请求前缀，prefix cache 会整段重建；因此只在集合真的变化时调用一次 restrict，典型会话 0–2 次。
- `agent/pre-step` 只在 step 1 兜底一次（应对会话恢复时消息先于 agent 到场的情况）。
- 工具被调用过就永久保留，不回收。

## 配置

```yaml
- id: tool-gate
  config:
    gated: [free_search_test, platform_search, video_search, weather, multi_search, research, cache_search, domain_search]
    alwaysVisible: [advanced_search]
    rules:
      - pattern: "股票|基金|净值"
        tools: [domain_search]
    debug: false
```

`NEVER_GATE` 里列的是核心工具（web_search / read / write / pwsh / skill / subagent 等），即使误写进 `gated` 也会被过滤掉。

## 同类项目对照（2026-12，读过源码）

DSH 生态里已经有人做了同类的事，三条路线互有取舍：

| 项目 | 机制 | 什么时候放行 | 代价 |
|---|---|---|---|
| [@chsw/dsh-lazy-tools](https://github.com/Chsw-CC/dsh-lazy-tools) | 长尾工具收进一个 toolbox 入口，`restrict({allow})` | 模型调 toolbox 自己翻 | 多一个常驻工具 + 一次往返 |
| [@everclear077/dsh-progressive-tools](https://github.com/everclear077/dsh-progressive-tools) | 目录（catalog）+ 分组，`restrict({allow})`，分组按轮过期，状态从会话事件恢复 | 模型按 catalog 点名加载 | 常驻 catalog 工具；动态模式会翻工具表 |
| [dsh-skill-gated-tools](https://github.com/NyxJae/dsh-skill-gated-tools) | 工具挂在技能后面，`restrict({deny})` | 技能被调用时确定性地解除 | 依赖技能体系，没技能就没触发点 |
| **本项目** | `restrict({deny})`，关键词判定 | 用户消息命中意图，只加不减 | 没有 catalog，模型不知道被藏了什么 |

从它们身上学到的三点：

1. **`restrict` 是共识**。三个项目都用它，没人去改插件配置——这条路的正确性已经交叉验证过。
2. **它们都多付一个常驻面**（toolbox/catalog 工具，或技能体系），因为它们的工具动辄几十上百个、且不可替代。本项目只藏 9 个、且**全部是 `web_search`/`web_fetch` 的便捷层**（天气能用 web_search 查、视频能用 web_search 找、包版本也能查），所以藏起来不会变成"没有这个能力"，最多是"绕一点"。这是本方案敢不挂 catalog 的前提。
3. **一旦要门控「不可替代」的工具**（比如某个只有它能做的写操作），就必须升级成它们那种 catalog/meta-tool，否则模型会静默失去能力。README 这一节就是升级判据。

另一个观察：`progressive` 有 `restoreFromEvents`，把放行状态从会话事件里恢复；本项目的放行状态是进程内的，重启后会被重置成"全隐藏"，等下一次消息再判断。代价很小（最多多藏几条消息），所以没做持久化。

## 两个只靠实测才能发现的坑

**1. 收件箱里不只有用户消息。**

`agent/inbox/inserted` 会收到各种来源：`time-context`（每轮注入的时间快照）、`agent-message`（子代理回执）、`subagent-settled`（结束通知）、`user-approval`（审批策略变更）……它们都是 user 角色，正文里出现关键词就会被当成意图。

实测撞到过：子代理回了句「北京明天气温 -4.7~-0.2°C」，父会话的 `weather` 就被放行了——用户的意图只是「看看子代理干完没」。现在只认 `source.kind ∈ {user, scheduled, task, client}`（没有 source 的旧事件也放行），其余一律不判定。`test/rules.test.mjs` 里有 7 条来源用例。

**2. 启动顺序会让插件整场失效。**

`agent/created` 可能在插件注册监听之前就发生（重启恢复会话），启动时的在线会话扫描也可能跑在会话恢复之前。首版只依赖这一个入口，结果重启后**一个会话都没接管**、也没有任何日志。现在任何事件带着没登记的 agent 都会补挂（`stateFor`）。

顺带一条不属于本插件的现象：日志里的 `agent "xxx": agent/disposed listener threw: TypeError: Cannot read properties of undefined (reading 'catch')` 从 2026-11-13 就在了，和本插件无关（子代理释放时某个监听器对 undefined 调了 `.catch`）。

## 跨重启记忆

放行记录写在 `$DSH_HOME/tool-gate/reveals.json`（30 天过期，读不到就退化成纯内存）。重启或插件重载后，已经放行过的工具不会重新被藏起来。实测：子代理会话放行 `weather` 后，文件里出现 `{"<sessionId>":{"at":...,"tools":["weather"]}}`，重载插件后该会话仍是「隐藏 7 个」。

## 实测（2026-12-06，本机）

按真实请求 header 量的（不是估的）：**66 个工具，schema 合计 52,409 字符 ≈ 14,974 tokens**，占 128k 窗口的 11.7%。

| 配置 | 可见工具 | 工具面 | 每轮省 |
|---|---:|---:|---:|
| 全开 | 66 | 14,974 | — |
| 只门控 free-search（0.2.x） | 58 | 13,427 | 1,547 |
| **门控 35 个（0.3）** | **31** | **≈6,323** | **≈8,651** |

第一期我把 9 个 free-search 工具当成了目标，账算错了：它们只占工具面的 13.8%。真正贵的是**低频核心大件**——`workflow`（968 tok）、`plugin_manager`（764）、`schedule_*`（1,348）、`subagent_fork`（362）、`codex/claude_dispatch`（430）、`cordis_inspect_*`（480）、以及字体/压缩包/小程序/AIGC/审计那一堆专用件（~2,000）。这 27 个加上 free-search 8 个共 35 个，合计 30,279 字符 ≈ 8,651 tokens；实测本会话（保留了运维用的 plugin_manager / cordis_inspect_*）可见 33 个、25,700 字符 ≈ 7,343 tokens。

- 主会话、另一个窗口的会话、以及一个子代理会话，三处都成功隐藏，**自检无告警**——说明限制确实改变了各自的工具视图，子代理那条路径也生效。
- 启动顺序有个坑：`agent/created` 可能在插件注册监听之前就发生过（重启恢复会话时），首版的在线会话扫描也会扑空，结果整场会话没人管。0.2.2 起任何事件带着未知 agent 都会补挂（`stateFor`），不再依赖单一入口。
- 分类规则离线用例 30 条全过：`node test/rules.test.mjs`。

### 真实消息回放（`node tools/mine-sessions.mjs`）

拿本机历史会话回放，只算真人会话（子代理会话的"用户消息"其实是上级 agent 写的工单，且那条路径本来就不受门控）：

```
（0.2.x 只门控 free-search）会话 129 个，24 个触发（18.6%）；消息 1191 条，触发 47 条（3.9%）；首次触发在第 10.6 条
（0.3   加了 28 个核心大件）会话 129 个，43 个触发（33.3%）；消息 1197 条，触发 179 条（15.0%）；首次触发在第 4.4 条
```

含义：**三分之二的交互会话全程不放行任何工具**，整场省 8,651/轮；放行的那三分之一平均在第 4–5 条消息就露出意图——**早放行是便宜的**，第 1 条消息的放行发生在首次组装之前（零重建），第 5 条消息的重建也只需要重读很短的上下文。

真正贵的是"放到一半才发现要放"：一次晚到的放行会永久丢掉那组工具的后续节省。所以规则宁可早放（`画面` 这类泛词已经剔掉，video 组从 153 次命中降到 63 次），也不赌模型能绕过。

误报来源主要是三类材料，都已处理：

1. **URL 和本地路径**——`https://bilibili.com/...` 贡献了 43 次 video 误判，`@C:\x\video-lens\a.js` 同理；分类前统一剥掉。video_search 触发从 75 降到 20。
2. **「传到平台」不是「去平台找」**——`上传 / push / 发到 / 推到 / 部署到` 出现在平台词（github、gitee、B站……）附近时跳过 `platform_search`。实测这类请求在历史消息里占 platform_search 命中的三分之一，触发从 30 降到 20。
3. **粘贴的代码/日志**——正文含代码块、`#` 标题或表格且足够长时整条跳过判定。

合计把触发消息占比从 12.8% 压到 3.9%。

## 已知边界

- **生效范围**：`standard` 这类按作用域解析工具的会话生效；子代理会话同样生效（0.2.2 起实测：新建子代理时工具视图从 9 个掉到 1 个，自检无告警）。早期版本曾观察到子代理不受影响，那次是启动顺序问题，已修。
- 只藏「全局注册的工具」；agent 作用域内注册的工具藏不了（restrict 的语义如此）。
- 不处理系统提示词段落——`systemPrompt.section()` 没有「移除」的缝，要减只能整段重写 assemble，代价大于收益。
- 判定是纯关键词，不是语义模型：宁可放过（多付 tokens）也不误藏（模型会答「我没有这个工具」）。
- 隐藏后模型看不到该工具；需要时它只能用常驻工具兜底，所以 `advanced_search` 刻意常驻。

## 机制依据

- `@deepseek-ai/dsh-tools` 的 `restrict()`：`{ allow?, deny? }`，必须挂在 agent 作用域，空过滤器和未知工具名会抛错，restrictions 之间取交集。
- `tools.resolve()` + `systemPrompt.assemble()` 发生在 `agent/pre-step` **之前**，所以判定必须早于开轮——这就是放在 `agent/inbox/inserted` 的原因。

## 实现坑：核心工具不在全局工具表里

`workflow` / `plugin_manager` / `schedule_*` / `cordis_inspect_*` / `subagent_fork` / `list_subagent_models` 是**跟随 agent 预设挂载**的，`ctx.tools.definitions()`（全局）里看不到它们，只有 `definitions(agent)` 才有。

第一版 0.3 就栽在这里：日志只藏了 25 个，还打了一条 `以下工具当前不存在，暂不参与门控`。改成"attach 时先拍一份未限制的 agent 视图快照 ∪ 全局表"才全。

注意顺序：快照必须**在施加第一次限制之前**拍。否则第二次 refresh 时，被藏的工具已经不在视图里，`deny` 会越算越小，然后陷入"藏 → 放开 → 再藏"的抖动。
## 坑二：`agent/pre-step` 的 payload 里没有 agent

源码里是 `dispatch.waterfall("agent/pre-step", { messages, turn, step, signal, modelSelection })`——**没有 agent 字段**。所以无论注册在插件 ctx 还是 agent ctx，都不能靠 `payload.agent` 认会话。

注册在插件 ctx 上：能收到事件，但认不出是谁，等于没写（第一版就这样，兜底分支静默失效）。
正确做法是注册在 `agent.ctx` 上，靠 cordis 的作用域把事件限定到那个会话：

```js
state.offPreStep = agent.ctx.on("agent/pre-step", onPreStep(state))
```

## 会话账本

`/tool-gate/stats.jsonl`，每个会话结束（或插件重载）追加一行：

```json
{"sessionId":"…","turns":12,"hidden":35,"savingsPerTurn":8651,"reveals":2,"firstRevealTurn":3,"shown":["research","weather"]}
```

`node tools/stats-report.mjs` 汇总：没放行的会话占比、首次放行轮次分布、平均隐藏数，以及晚放行（>10 轮）名单——那几个最值得单独看，因为重建发生在历史很长的时候。

## 包名

npm 上的包名是 `@lee2277/dsh-tool-gate`（未加作用域的 `dsh-tool-gate` 与本项目无关，请不要安装）。
安装走 DSH 插件目录、`git clone`，或 `dsh plugin --profile <profile> add github:Lee2277-t/dsh-tool-gate`。

