# 设计令牌：一处语义、两处登记、测试对账

设置页/弹窗与页内浮层处在不同渲染环境，无法共用一个 CSS 文件；因此令牌有两份登记处
`modules/shared/theme.css` 与 `entrypoints/content/ui/overlay.css`，同名同值，`uno.config.ts` 的主题色作第三处镜像，
由 `tests/theme-tokens.test.ts` 上锁。组件只写几何值、颜色一律 `var(--bh-*)`，否则「单点令牌」只是一句无法执行的口号。

**Status:** accepted —— 后来轻 DOM 的原生进度条标记拿不到 shadow token，改由 `NATIVE_MARK_COLORS` 常量生成；该常量与 `overlay.css` 的三组 token 同样由 `tests/theme-tokens.test.ts` 读真实常量对账（广告段 → `--bh-accent-pink`、官方章节 → `--bh-primary`、AI 章节 → `--bh-primary-bright`，亮暗各一套），改任一处测试即红。

**更正（2026-12）：** 本条曾写「该常量与 `overlay.css` 手工同步、`tests/theme-tokens.test.ts` 并不覆盖它」。这句话在写下时属实，后来补了上述跨文件对账，例外已不再依赖人工同步；原决策（两份登记 + 测试对账）不变。
