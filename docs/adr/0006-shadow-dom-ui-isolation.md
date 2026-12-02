# 注入 UI 一律住在自有 Shadow DOM

所有注入 B 站页面的 UI（AI 面板、跳过提示条、悬停提示、进度条标记）都挂在自有 Shadow DOM 宿主里，
样式经 WXT `createShadowRootUi` 的 `cssInjectionMode:"ui"` 注入。目的是双向隔离：B 站改版与全局 CSS 不能破坏浮层，
浮层样式也不能泄漏污染宿主页。

**Status:** accepted —— 设计令牌的登记方式后来演化，见 ADR-0010。
