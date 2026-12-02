# 设计令牌：一处语义、两处登记、测试对账

设置页/弹窗与页内浮层处在不同渲染环境，无法共用一个 CSS 文件；因此令牌有两份登记处
`modules/shared/theme.css` 与 `entrypoints/content/ui/overlay.css`，同名同值，`uno.config.ts` 的主题色作第三处镜像，
由 `tests/theme-tokens.test.ts` 上锁。组件只写几何值、颜色一律 `var(--bh-*)`，否则「单点令牌」只是一句无法执行的口号。

**Status:** accepted —— 后来轻 DOM 的原生进度条标记拿不到 shadow token，改由 `NATIVE_MARK_COLORS` 常量生成；该常量与 `overlay.css` 手工同步，`tests/theme-tokens.test.ts` 并不覆盖它（只有 `native-marks.test.ts` 的字面量快照断言）。
