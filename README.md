# B站智能助手

<img src="docs/logo.png" width="88" align="right" alt="B站智能助手 logo">

**把 B 站变得清爽、顺手一点的浏览器扩展：AI 跳过恰饭广告、总结长视频、就视频内容提问；顺手过滤不想看的视频、增强播放器体验。**

它常驻在 bilibili.com：内容脚本读取当前视频的字幕、弹幕与评论，按你配置的 OpenAI 兼容或 Anthropic Messages 端点调用模型——去广告用「混合检索 + LLM 定界」定位恰饭段并自动跳过，总结把长视频整理成可跳转的亮点时间线，提问基于视频资料给出带时间码溯源的回答。除此之外还有一整套零 token 的本地能力：过滤推荐流卡片与规则筛选、官方章节刻度、无级倍速、评论 IP 属地、页面深色跟随浏览器。

**它不是什么：** 不是独立播放器，也不替代 B 站客户端；不做视频下载或离线缓存；没有遥测、不经过第三方中转（AI 请求只发往你配置的端点或你自己的转发服务器）；不依赖托管数据库（配置、缓存、统计、日志都放在浏览器 `chrome.storage` 里）。

---

## 特性

### AI 去广告

- 识别出「恰饭 / 带货」片段后，播放器顶部弹出提示条，**3 秒倒计时后自动跳过**；也可「马上跳」或「这段想看」。
- 广告段以粉色底段、章节以紫色刻度**长在 B 站原生进度条里**，随控制条一起显隐；点章节刻度/广告段跳到该段起点（±6px 命中区），其余位置仍是原生「点哪跳哪」，拖拽不受影响。
- **误判一键纠正**：提示条与广告段悬停提示上的「不是广告」会永久记住，之后不再跳它。
- **漏检两拍补标**：在总结面板点「标记整段为广告」，起点、终点各点一下即可并入可跳列表。
- **按「每次几厘钱」设计**：结果缓存、观看 15 秒才检测、双源强一致免 LLM、可单独配便宜的去广告模型；每次检测的路径与 token 在诊断页可查。
- **无字幕也能兜底**：字幕是检测硬前提，没有字幕时检测直接跳过；若你手动生成过总结且总结把某段标成「广告：…」，该段会在无重叠时作为低置信补充上进度条（只显示标记，不自动跳过）。

### AI 总结与提问

- 一键总结（手动触发）：基于字幕、弹幕生成摘要 + 「亮点」分组——组头是时间码、主题与 1–2 句小结，组内是带时间码的一句话要点。
- 摘要默认只露一句话总结，点「展开全文」看完整内容；点组头或要点时间码直接跳播，广告组带专属标签。
- 生成过程流式渲染，先出现已完成的摘要与分段（胶囊显示「已出 N 段」）；中途可停止并保留已出内容。
- 总结结果按视频缓存，刷新或重进直接回显上次总结与亮点，不自动调用模型；底部有「重新生成」。
- 提问是围绕当前视频的对话：预置常见问题，也可自由提问；字幕、弹幕、评论以及已有总结一起作为上下文，流式回答并标出可跳转的时间点，支持多轮追问。
- 亮点标题行有「定位当前段」：长总结里一键滚到当前播放段，不打断播放；内嵌与全屏侧栏两种形态都保留生成内容与滚动位置。

### 视频过滤

- 四个开关（默认全关）：广告视频、推广视频、标签视频、按规则筛选。
- 八维度规则：标题关键词、UP 主黑名单、时长、弹幕/点赞/浏览量、点赞率、发布距今天数；命中即隐藏且不留空槽。
- 拦截明细：最近 100 条「视频 + 原因 + 注入面」，方便回头调规则；连续 3 批推荐全被筛空时自动熔断，避免误伤推荐流。

### 播放器增强

- **章节标记**：官方看点零 token 自动上条，AI 分段时间线只补空缺（去重窗 20 秒、片头 5 秒跳过、最多 80 条）。
- **无级倍速**：0.1x–5.0x 滑杆 + 常用预设，一次设置持续生效。
- **评论 IP 属地**：用户名旁显示属地标签。
- **页面深色跟随浏览器**：只写 B 站官方主题开关（`theme_style` cookie），不自绘配色。

### 顺手的小事

- **页内快开关**：popup 里临时开关当前页的去广告 / 总结面板，不改全局设置，刷新页面即复位。
- **今日战绩**：今天省了多少时间、拦截了多少推广。
- **设置页 5 个顶层页**：概览 / 服务与方案 / AI 功能 / 视频体验 / 备份与诊断；原 8 页功能收进页内 tab（AI 功能：去广告 / 总结与提问 / 广告词库；视频体验：过滤视频 / 功能增强；备份与诊断：备份 / 诊断 / 纠错统计）。
- **配置备份**：导出 / 导入整套配置，默认不含密钥，可跨设备迁移。
- **配置方案**：对话、向量、去广告端点可分开，方案一键切换。

支持视频页、首页、热门、搜索、列表页与稍后看。

---

## 截图

**视频页 · AI 总结**：摘要、可点击的亮点分组与段内要点；面板常驻右栏，全屏时收起为悬浮球、点开右侧侧栏。

<img src="docs/screenshots/video-summary.png" alt="视频页 AI 总结面板">

**视频页 · AI 去广告**：进入恰饭段前 3 秒弹出提示条，倒计时结束自动跳过；原生进度条上的粉色广告底段与紫色章节刻度；总结面板里广告段带「广告」标签。

<img src="docs/screenshots/video-ad-skip.png" alt="视频页 AI 去广告提示条与进度条广告标记">

**视频页 · AI 提问**：回答带可点击的时间码溯源 chip，点击即跳播。

<img src="docs/screenshots/video-chat.png" alt="视频页 AI 提问面板">

**设置 · 概览**：AI 去广告状态、今日跳过 / 省下时间 / 今日拦截、核心开关与最近运行情况。

<img src="docs/screenshots/options-overview.png" alt="设置页 概览">

**设置 · 视频体验（过滤视频 tab）**：八维度筛选规则、今日拦截计数与可审计的拦截明细。

<img src="docs/screenshots/options-filter-log.png" alt="设置页 过滤视频与拦截明细">

**设置 · 视频体验（功能增强 tab）**：无级倍速、评论 IP 属地、页面深色跟随浏览器。

<img src="docs/screenshots/options-enhance.png" alt="设置页 功能增强">

---

## 技术栈

| 层 | 选型 |
| --- | --- |
| 语言 | TypeScript 6 |
| 扩展 | WXT 0.21（Manifest V3）+ Vue 3.5，pnpm 11 |
| 样式与隔离 | UnoCSS 66 + CSS 变量 token；内容脚本 UI 全部 Shadow DOM，与 B 站页面样式隔离 |
| 渲染 | marked 18 + DOMPurify 3.4（`v-html` 前清洗） |
| 构建与类型 | Vite 7 + vue-tsc / TypeScript 6 |
| 测试 | Vitest 5（当前 82 文件 / 1128 用例）+ happy-dom / jsdom；真机冒烟 `pnpm e2e:smoke`（agent-browser + Chrome for Testing） |
| 存储 | `chrome.storage.sync` 存 AI 配置；`chrome.storage.local` 存缓存、词库、反馈、统计、诊断（全部本地） |
| 模型接入 | OpenAI 兼容（`chat/completions`）与 Anthropic Messages（`messages`）；浏览器直连或自建转发服务，auto 模式在流开始前失败会回退本地 |
| 转发服务（可选） | Node + Vite 打包为单文件、零运行时依赖（`server/`），复用 `modules/ai` 同一套 RAG / 提示词 / LLM 客户端 |
| CI | GitHub Actions：`pnpm typecheck` / `pnpm test` / `pnpm build` |

### 技术原理摘要

1. **AI 去广告 = 召回 + 定界 + 置信度门槛**
   字幕是硬前提；字幕按约 30 秒窗口切块，词表/BM25、embedding 语义、弹幕信号三路召回后 RRF 融合，小窗口命中再回取父级大窗口补上下文（small-to-big）。只把候选窗口交给 LLM 定界，输出精确 `start/end`、商品名与 `confidence`；置信度 ≥ 0.7 才允许自动跳过/横幅，低置信只上进度条标记。另有免 LLM 的「双源强一致」（词表命中且多条不同弹幕指认时固定 0.75）、观看 15 秒门槛、结果缓存、全文兜底闸门与去广告专用端点六道省 token 闸门；检测失败或无字幕时静默跳过，不显示未经定界的窗口。
2. **AI 总结与提问 = 结构化 JSON + 流式解析 + 缓存复用**
   总结一次 LLM 调用输出 `{summary, segments[{start, end, label, digest, points[]}]}`；本地直连走 SSE 流式，增量解析已闭合的 summary/segments 先渲染（兼容多顶层 JSON 对象与代码围栏），最终以全文解析为准，结果写入按 `bvid:cid` 的总结缓存（LRU 100）。提问时把缓存总结拼进上下文；回答里的 `〔字幕 mm:ss–mm:ss〕` / `〔弹幕 Ns〕` 渲染成可点击跳播的溯源 chip。SSE 任何失败/中止都以 `end{error}` 收束，消费方不悬挂。
3. **视频筛选与播放器增强是零 token 的本地逻辑**
   规则筛选在主世界拦截推荐 / 搜索 feed 响应并按八维度本地判定，命中即隐藏不留空槽；拦截明细本地环形保存 100 条。官方看点（`view_points`）零成本优先，AI 分段时间线只补官方未覆盖的边界；广告底段与章节刻度注入 B 站原生进度条内部轻 DOM，点击命中区 ±6px，悬停提示由 Shadow 浮层渲染。
4. **隔离、隐私与成本**
   内容脚本 UI 活在 Shadow DOM 并做样式重置，不污染 B 站页面；所有模型 Key 只存在本机 `chrome.storage.sync`，诊断日志只记元信息与模型原始回复摘录，不记 Key；缓存、统计、误判反馈都只在本机。AI 成本在设置页「备份与诊断 → 诊断」逐次可见，去广告还可以单独配便宜模型端点。

### 数据流

```mermaid
flowchart LR
  B[Bilibili 页面<br/>字幕 / 弹幕 / 评论] --> C[内容脚本<br/>采集与面板]
  C -->|local：OpenAI / Anthropic 兼容| M[模型端点]
  C -->|server / auto| S[自建转发服务<br/>server/ 复用 modules/ai]
  S --> M
  C --> UI[Shadow DOM 面板 /<br/>原生进度条标记 / 提示条]
  C <--> ST[(chrome.storage<br/>sync 配置 / local 缓存·日志·统计)]
  C --> F[视频过滤 / 播放器增强<br/>零 token 本地逻辑]
```

### 界面与入口

| 入口 | 说明 |
| --- | --- |
| 视频页 / 首页 / 热门 / 搜索 / 稍后看 / 列表页 | 内容脚本按注入面工作：视频页 AI 面板与广告/章节标记；首页/热门/搜索做视频筛选；其它页面休眠 |
| 设置页（`options.html`） | 5 个顶层页：概览 / 服务与方案 / AI 功能 / 视频体验 / 备份与诊断（页内 tab 收纳原 8 页功能） |
| Popup | 当前页 AI 去广告、总结面板快开关；今日战绩 / 今日拦截；打开设置页 |
| 自建转发服务（可选） | `POST /ai/{ad-detection,summary,chat}` + `GET /ai/health`，Bearer token 鉴权；契约见 [server/README.md](server/README.md) |

---

## 快速开始

环境：Node.js + pnpm 11。

```bash
pnpm install
pnpm build        # 或 pnpm dev；产物在 .output/chrome-mv3
```

1. 浏览器扩展管理页（`chrome://extensions`）→ 开启「开发者模式」；
2. 「加载已解压的扩展程序」→ 选择 `.output/chrome-mv3`；
3. 打开 bilibili.com，点扩展图标进设置页，按需开启功能。

**不配 AI 也能用**：视频过滤、播放器增强、官方章节标记都是零 token 的。AI 去广告 / 总结 / 提问需要在设置页填一个 OpenAI 兼容或 Anthropic Messages 端点（也可以用自己的转发服务器；设置页里点「测试连接」可验证）。端点、模式、诊断与排障的完整说明见 [docs/usage.md](docs/usage.md)。

转发服务端（可选）：

```bash
pnpm server:build                      # → server/dist/server.mjs（单文件、零运行时依赖）
AI_API_URL="https://your-endpoint/v1" AI_MODEL="gpt-4o-mini" \
AI_API_KEY="sk-…" AI_SERVER_TOKEN="随机长串" node server/dist/server.mjs
```

> 每次更新产物后，先在扩展管理页重载扩展、再刷新 B 站页面，否则可能「新内容脚本 + 旧后台」对不上。

## 常用命令

```bash
pnpm dev          # 开发构建，产物在 .output/chrome-mv3
pnpm test         # vitest 单测（当前 82 文件 / 1128 用例）
pnpm typecheck    # vue-tsc
pnpm build        # 生产构建
pnpm zip          # 打包 zip
pnpm e2e:smoke    # 打包扩展真机冒烟（前置 build，需 agent-browser + Chrome for Testing）
pnpm server:build && pnpm server:start   # 可选的转发服务端
```

`pnpm e2e:smoke` 用打包扩展在真实浏览器跑冒烟（内容脚本注入、AI 面板可见、设置页开关读写），不花 AI token；依赖 B 站页面与网络，不进 CI，失败证据写到 `.output/smoke/`。push 与 PR 由 [GitHub Actions](.github/workflows/ci.yml) 跑 `pnpm typecheck` / `pnpm test` / `pnpm build`。发版前过一遍 [真机验收清单](docs/manual-test.md)。

## 配置与环境变量

AI 端点、协议（OpenAI 兼容 / Anthropic Messages）、向量端点、去广告专用端点、运行方式（浏览器直连 / 自己的服务器 / 失败回退）都在设置页配置；Key 只写本机存储，备份默认不含密钥。

转发服务端环境变量（全部见 [server/README.md](server/README.md)）：

| 变量 | 必填 | 默认 | 说明 |
| --- | --- | --- | --- |
| `AI_API_URL` | ✅ | — | 对话端点 Base URL（OpenAI 兼容） |
| `AI_MODEL` | ✅ | — | 对话模型名 |
| `AI_API_KEY` | | 空 | 对话端点 Key |
| `AI_EMBED_BASE_URL` / `AI_EMBED_MODEL` / `AI_EMBED_API_KEY` | | 继承对话端点 | 向量端点（想拆分时才填） |
| `AI_SERVER_TOKEN` | | 空 | 扩展端要填同一个值；为空等于不鉴权，只建议本机/内网 |
| `AI_SERVER_HOST` / `PORT` | | `127.0.0.1` / `8787` | 监听地址与端口 |
| `AI_SERVER_STORAGE_FILE` | | 空=内存 | 向量缓存落盘路径，重启后复用 |
| `AI_SERVER_CACHE_MAX_ENTRIES` | | `200` | 向量缓存 LRU 条数上限 |

## 隐私与成本

- **没有遥测、没有第三方中转**：AI 请求只发到你配置的端点，或你自己的转发服务器。
- **密钥只在本地**：存浏览器存储；备份默认不含密钥。
- **成本可控**：去广告有结果缓存、观看门槛、免 LLM 快路径与专用端点；用量在诊断页逐次可见。

## 文档

- [使用与配置](docs/usage.md)：安装、端点、设置页地图、诊断排障
- [真机验收清单](docs/manual-test.md)：发版前逐项真机验收
- [领域词汇](GLOSSARY.md) · [UX 视觉契约](docs/ux/DESIGN.md) · [UX 体验契约](docs/ux/EXPERIENCE.md)
- [转发服务端](server/README.md)：契约、环境变量与部署注意事项

## 许可

待定。
