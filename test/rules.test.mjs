// 离线校验分类规则：不启动 Harness，只 import 规则表和文本预处理。
// 运行：node test/rules.test.mjs
import { RULES, classifyText, isHumanMessage, ruleHits } from "../index.js"

function hits(text) {
  return ruleHits(classifyText(text), RULES).map((hit) => hit.tool).sort()
}

const cases = [
  // [句子, 期望被放行的工具, 说明]
  ["明天北京天气怎么样", ["weather"], "天气"],
  ["帮我找几个 B 站视频", ["video_search"], "视频"],
  ["查一下 react 的 npm 包版本", ["domain_search"], "包/版本"],
  ["这个 github 仓库怎么用", ["platform_search"], "平台"],
  ["帮我调研一下国内的向量数据库", ["research"], "调研"],
  ["多个来源看看这件事的说法", ["multi_search"], "多源"],
  ["之前抓过的那篇还在吗", ["cache_search"], "缓存"],
  ["测一下哪个搜索能用了", ["free_search_test"], "引擎自检"],
  // 传到平台 ≠ 去平台搜：上传类请求不该放行 platform_search
  ["把我写好的脚本上传到 github", [], "上传到github"],
  ["帮我 push 到 github 上", [], "push到github"],
  ["项目做完传到 gitee 吧", [], "传到gitee"],
  ["在 github 上找找有没有现成的", ["platform_search"], "github检索"],
  ["github 上有没有这个库", ["platform_search"], "github有没有"],
  ["经常去github找东西，项目结束后会传到github", ["platform_search"], "混说-仍检索"],
  // 核心大件：能力型工具，宁可多放
  ["每天九点提醒我看一次构建", ["schedule_list", "schedule_view", "schedule_create", "schedule_edit"], "定时任务"],
  ["装个插件试试", ["cordis_inspect_list", "cordis_inspect_query", "plugin_manager"], "插件管理"],
  ["用 workflow 跑一遍再汇总", ["subagent_fork", "workflow"], "工作流"],
  ["这段视频是怎么剪的", ["video_analyze", "video_ask", "video_probe"], "视频分析"],
  ["这个压缩包验一下有没有坏", ["zip_list", "zip_verify"], "压缩包"],
  ["小程序要提交审核了，先自查", ["miniapp_release_check", "miniapp_privacy_scan", "miniapp_asset_audit"], "小程序"],
  ["发布前扫一下有没有密钥泄露", ["repo_audit", "secret_scan"], "发布前审计"],
  ["字体子集化一下，只留页面用到的字", ["font_coverage", "font_subset"], "字体"],
  ["交给 codex 实现这个模块", ["claude_dispatch", "codex_dispatch"], "外援"],
  // 反例：普通编码任务不应放行任何门控工具
  ["把 utils.js 里的 parseDate 改成返回 ISO 字符串", [], "普通改代码"],
  ["跑一下 pnpm test 看看失败用例", [], "跑测试"],
  ["这个 bug 的复现步骤是三步", [], "描述 bug"],
  ["把 parseDate 拆成两个小函数", [], "重构不派活"],
  ["这个包里为什么报错", [], "排查依赖"],
]

let failed = 0
for (const [text, expected, label] of cases) {
  const got = hits(text)
  const want = [...expected].sort()
  const ok = got.length === want.length && got.every((value, index) => value === want[index])
  if (!ok) failed += 1
  console.log(`${ok ? "ok  " : "FAIL"} ${label.padEnd(10)} → ${got.join(", ") || "(none)"}`)
}

// 粘贴的材料不是意图：长代码块里的关键词不应放行任何工具
const pasted =
  "帮我看下这段日志，为什么报错\n```js\nconst r = await fetch(\"weather api\")\n// github 天气 论文 调研\n```\n" +
  "错误堆栈：\n" +
  "at foo (bar.js:1:1)\n".repeat(30)
const pastedHits = hits(pasted)
const pastedOk = pastedHits.length === 0
if (!pastedOk) failed += 1
console.log(`${pastedOk ? "ok  " : "FAIL"} ${"粘贴材料".padEnd(10)} → ${pastedHits.join(", ") || "(none)"}`)

// 只有真人/调度器消息代表意图
const humanCases = [
  [{ source: { kind: "user" } }, true, "真人"],
  [{ source: { kind: "scheduled" } }, true, "调度任务"],
  [{}, true, "无 source（兼容旧事件）"],
  [{ source: { kind: "time-context" } }, false, "时间上下文"],
  [{ source: { kind: "agent-message" } }, false, "子代理回执"],
  [{ source: { kind: "subagent-settled" } }, false, "子代理结束通知"],
  [{ source: { kind: "user-approval" } }, false, "审批通知"],
]
for (const [message, expected, label] of humanCases) {
  const ok = isHumanMessage(message) === expected
  if (!ok) failed += 1
  console.log(`${ok ? "ok  " : "FAIL"} ${("来源:" + label).padEnd(18)} → ${isHumanMessage(message)}`)
}

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
