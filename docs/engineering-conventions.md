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

扩展 API 的取用边界：`modules/` 一律经 `modules/shared/browser`（延迟解析的 browser 代理，Node 服务端也能共用），不直接 `import { browser } from 'wxt/browser'`，更不碰 `chrome.*`；`entrypoints/` 是装配层，可以直接 `import` `wxt/browser`（content/background 现有写法），但不直接读 `chrome.*`。`tests/no-direct-chrome.test.ts` 扫描两层的 `chrome.*` 字面量，共享代理是唯一白名单；新增例外先改测试再改代码。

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
- **缓存失效**：向量缓存键必须含「embedding 模型 + 端点 + 语料内容哈希」；检测结果缓存键含「算法版本 + 端点/模型 + 生效语料哈希」，负结果也缓存。清理策略分部署形态：浏览器端窗口缓存按当前视频清理（本地配额保护）；转发服务端多用户按「模型 + 端点」维度清理（同作用域各视频保留），并由 `AI_SERVER_CACHE_MAX_ENTRIES` 的 LRU 条数上限兜底。

## 设计 token

- 组件只写几何（尺寸/间距/圆角/阴影偏移），颜色一律 `var(--bh-*)`，禁止裸 hex。注入 B 站轻 DOM 的样式（原生进度条标记、熔断提示、倍速菜单、评论属地标签）拿不到 Shadow root 的 token，是已知例外。
- 两份同键名、同取值的登记处（页面与页内浮层各一份）+ UnoCSS 主题镜像，由 `tests/theme-tokens.test.ts` 锁定：同名取值不一致、页面登记处亮色缺暗色对应、暗色覆盖刻意常暗的终端族都会直接红（浮层侧只校验与页面同名 token 的一致性）。
- 原生进度条标记的颜色常量 `NATIVE_MARK_COLORS`（DOM 不是 Shadow DOM，拿不到 `--bh-*`）也由 `tests/theme-tokens.test.ts` 锁定：读取真实常量与 `overlay.css` 的对应 token（广告段 → `--bh-accent-pink`、官方章节 → `--bh-primary`、AI 章节 → `--bh-primary-bright`，亮暗各一套）做跨文件对账；改常量或改 `overlay.css` 任一处测试必红，`native-marks.test.ts` 不再重复字面量快照。

## 质量门

- 每个改动至少跑：`pnpm test`、`pnpm typecheck`、`pnpm build`。
- push 与 PR 由 CI（`.github/workflows/ci.yml`）跑同样三条；打包扩展冒烟 `pnpm e2e:smoke` 在真实浏览器加载 `.output/chrome-mv3` 跑 3 条断言，依赖 B 站页面与网络，本地按需跑、不进 CI，失败证据写 `.output/smoke/`。
- CI 除 spec 要求的 `push main` + PR 外，还覆盖 `release/**` 与 `workflow_dispatch`：发布分支合并前要在 CI 上留一次绿，这是有意扩展（见 `ci.yml` 头注释），不是 spec 漂移。
- 纯逻辑（选择器、判定、归一化、prompt 装配）必须有单测；真实 DOM 行为（注入、SPA 切换、全屏重挂载）在浏览器里手测。
- **单测/E2E 全绿 ≠ 可用**：UI 与注入相关改动要在真实登录环境看截图、走一遍 README 的验收清单。

## 依赖与 peer 治理

- `@types/chrome` 保留（`devDependencies`，只提供类型、不进 bundle）：`tsconfig.json` 的 `compilerOptions.types` 显式包含 `chrome`，入口与大量单测用 `chrome.*` 全局类型（storage mock、扩展 API 类型）；去掉它会让这些文件退回 `any` 或需要自写声明。业务运行时依赖仍只有 `vue` / `marked` / `dompurify` 三个，类型包不改变这一点。
- 安装/升级统一用 pnpm 11；pnpm 的 settings 写在 `pnpm-workspace.yaml`（pnpm 11 的配置入口），不写 package.json 的 `pnpm` 字段。
- `autoInstallPeers: false`：peer 依赖必须显式声明。构建/测试所需 peer（vite、vue、@vitejs/plugin-vue 等）已在 `devDependencies`；关掉自动补装后依赖面完全由 package.json 决定，升级时不会悄悄多出未声明的包。新增工具若缺 peer，把它装进 `devDependencies`，不要打开自动安装。
- `unocss` 固定 `66.9.2`（最后一个没有 devframes 服务端链的版本）：66.10.0 起 `@unocss/vite` 依赖的 `@unocss/inspector` 硬依赖 `devframe` → `h3` → `srvx`，以及 `@modelcontextprotocol/server`、`@vitejs/devtools-kit` 等服务端/devtools 包，对浏览器扩展都是无关依赖。扩展不用 UnoCSS inspector，所以停在 66.9.2；inspector 自身的 `sirv` 等小型直依赖仍会安装，属构建链必需，不在清理范围。
- 升级 unocss 复检：① `pnpm view @unocss/inspector@<目标版本> dependencies`，看是否仍依赖 `devframe`/`@devframes/*`/`@vitejs/devtools-kit`；② 干净 clone 里 `pnpm install --frozen-lockfile` 后，`pnpm why srvx`、`pnpm why @modelcontextprotocol/server`、`pnpm why @vitejs/devtools-kit` 均应为空；③ 上游若把 inspector 拆成可选/懒加载依赖，可解除 pin 并升级；④ `pnpm test`、`pnpm typecheck`、`pnpm build` 全绿。

## 诊断

- 页面控制台统一用 `[bili-helper]` 前缀，关键链路打里程碑日志（字幕轨道/解析行数、检测路径/token/耗时、中继错误）；现存历史变体 `[BiliHelper:video-filter]` 待统一。
- 诊断控制台只记失败与用量、模型原始回复摘录；**绝不记录密钥或完整凭证**。
- 失败要能分辨是哪一层（采集 / 检索 / 模型 / 解析 / 网络），否则先补日志再修。

## 注释与文档

- 注释解释 **why**（为什么这样绕、为什么不能那样改），不复述代码。
- 注释里不写会消失的计划编号（epic/story/AD-x 等）；要引用就引用 `docs/adr/NNNN`。
- 产品/架构总览只维护在 README.md；不要把同一段说明复制到多个文档里，改为链接。
- ADR 只记「难以反悔、看代码会问为什么、有真实取舍」的决定；一条一件事，短文即可（标题 + 1–3 句上下文/决定/理由 + `Status`）。决策变化时新开一条并在旧条目标注 `superseded by`，不要改写旧条目。
