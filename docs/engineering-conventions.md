# 工程约定

本文件记录跨模块的、反复被违反就会出事的约定。产品/架构总览见 [README.md](../README.md)，领域词见 [GLOSSARY.md](../GLOSSARY.md)，关键取舍见 [docs/adr/](adr/)。

## 工作流

工程流程使用 Matt Pocock 的技能（grill → spec → tickets → implement → code-review）；BMAD 工作流已弃用。Issue 与 spec 放 GitHub Issues（见 [docs/agents/issue-tracker.md](agents/issue-tracker.md)），领域词与决策分别落到 `GLOSSARY.md` 与 `docs/adr/`。

## 模块布局

- `entrypoints/`：扩展入口（content / background / options / popup），只做接线与最小装配。
- `modules/ai/`：AI 能力端口、后端适配器、RAG 检索、LLM 客户端、提示词与诊断。
- `modules/content/`：视频页内容能力（面板、去广告、章节、落位、统计）。
- `modules/features/`：功能组基建与各功能（过滤 / 增强 / 主世界拦截）。
- `modules/settings/`：设置读写、配置方案、备份。
- `modules/video/`、`modules/shared/`：采集与共享工具。
- `server/`：可选转发服务端（复用 `modules/ai`，不另写一份实现）。
- `tests/`：跨模块测试；模块内测试与被测文件同目录。

依赖方向：入口 → 能力 → 共享工具；`modules/` 不得反向 import `entrypoints/`；AI 后端适配器只依赖端口契约与 settings。

## 数据与时间

- 广告段、字幕、总结片段时间一律用**秒（number）**；只有 UI 层才格式化为 `HH:MM:SS`。
- 采集层负责把原始字段归一到 `subtitles: {start,end,text}[]` / `danmaku: {time,text}[]`，消费方不得各自重新解析。
- 存储键与单一来源：
  - AI 连接配置：同步存储，经 `modules/settings` 的唯一读写助手访问；向量/去广告端点为空时**读时继承**对话端点，不回写。
  - 配置方案、功能配置、缓存、日志、统计各自独立键；功能配置读侧归一到默认值，写侧串行链避免互相覆盖。
  - 新增字段先改 schema/归一化，再改 UI 与适配器；禁止三层各自加键。

## 契约

- **SSE**：只允许 `start` / `message`（载荷含 chunk）/ `end` 三种事件；成功、报错、中止都必须以 `end` 收尾，错误放在 `end.error`，禁止让消费方悬挂。
- **错误**：能力层统一抛带 `kind` 的错误（network / http / auth / parse / config）；文案区分「没配好」与「key 不对」。
- **后端分派**：调用方永远经统一入口按运行模式取后端，不得按代码分支、URL 参数或环境变量旁路。
- **缓存失效**：向量缓存键必须含「embedding 模型 + 端点 + 语料内容哈希」；检测结果缓存键含「算法版本 + 端点/模型 + 生效语料哈希」，负结果也缓存。

## 设计 token

- 组件只写几何（尺寸/间距/圆角/阴影偏移），颜色一律 `var(--bh-*)`，禁止裸 hex。注入 B 站轻 DOM 的样式（原生进度条标记、熔断提示、倍速菜单、评论属地标签）拿不到 Shadow root 的 token，是已知例外。
- 两份同键名、同取值的登记处（页面与页内浮层各一份）+ UnoCSS 主题镜像，由 `tests/theme-tokens.test.ts` 锁定：同名取值不一致、页面登记处亮色缺暗色对应、暗色覆盖刻意常暗的终端族都会直接红（浮层侧只校验与页面同名 token 的一致性）。
- 原生进度条标记的颜色常量是已知例外（DOM 不是 Shadow DOM）：与 `overlay.css` 手工同步，token 测试不覆盖它，只有 `native-marks.test.ts` 的字面量快照断言。

## 质量门

- 每个改动至少跑：`pnpm test`、`pnpm typecheck`、`pnpm build`。
- push 与 PR 由 CI（`.github/workflows/ci.yml`）跑同样三条；打包扩展冒烟 `pnpm e2e:smoke` 在真实浏览器加载 `.output/chrome-mv3` 跑 3 条断言，依赖 B 站页面与网络，本地按需跑、不进 CI，失败证据写 `.output/smoke/`。
- 纯逻辑（选择器、判定、归一化、prompt 装配）必须有单测；真实 DOM 行为（注入、SPA 切换、全屏重挂载）在浏览器里手测。
- **单测/E2E 全绿 ≠ 可用**：UI 与注入相关改动要在真实登录环境看截图、走一遍 README 的验收清单。

## 诊断

- 页面控制台统一用 `[bili-helper]` 前缀，关键链路打里程碑日志（字幕轨道/解析行数、检测路径/token/耗时、中继错误）；现存历史变体 `[BiliHelper:video-filter]` 待统一。
- 诊断控制台只记失败与用量、模型原始回复摘录；**绝不记录密钥或完整凭证**。
- 失败要能分辨是哪一层（采集 / 检索 / 模型 / 解析 / 网络），否则先补日志再修。

## 注释与文档

- 注释解释 **why**（为什么这样绕、为什么不能那样改），不复述代码。
- 注释里不写会消失的计划编号（epic/story/AD-x 等）；要引用就引用 `docs/adr/NNNN`。
- 产品/架构总览只维护在 README.md；不要把同一段说明复制到多个文档里，改为链接。
- ADR 只记「难以反悔、看代码会问为什么、有真实取舍」的决定；一条一件事，短文即可（标题 + 1–3 句上下文/决定/理由 + `Status`）。决策变化时新开一条并在旧条目标注 `superseded by`，不要改写旧条目。
