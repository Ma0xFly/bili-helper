// 面板形态（ADR-0029 修订）：非全屏 = 内嵌（右栏文档流）；真全屏 = 右侧侧栏。
// 全屏默认不占画面，只显示右边缘 AI 小悬浮球；点球才展开侧栏（占满全屏高度、视频让位）。
// 本模块只放纯规则（类型 / 宽度 / 生效形态）；落位与 DOM 宿主操作在 panel-placement。

/** 面板形态：内嵌（右栏文档流）｜侧栏（全屏右侧固定浮层）。 */
export type PanelForm = 'inline' | 'sidebar'

/** 侧栏宽度基准：400px 上限，小视口按 26% 收缩，最低 320px。 */
export const PANEL_SIDEBAR_WIDTH_PX = 400
export const PANEL_SIDEBAR_MIN_WIDTH_PX = 320
export const PANEL_SIDEBAR_WIDTH_RATIO = 0.26

/** 侧栏宽度：浮层与全屏让位共用同一算法，保证两侧几何一致。 */
export function panelSidebarWidth(viewportWidth: number): number {
  if (!Number.isFinite(viewportWidth) || viewportWidth <= 0) return PANEL_SIDEBAR_WIDTH_PX
  const scaled = Math.round(viewportWidth * PANEL_SIDEBAR_WIDTH_RATIO)
  return Math.max(PANEL_SIDEBAR_MIN_WIDTH_PX, Math.min(PANEL_SIDEBAR_WIDTH_PX, scaled))
}

/** 生效形态：真全屏一律侧栏（内嵌宿主在 fullscreenElement 之外不渲染）；非全屏内嵌。 */
export function resolvePanelForm(fullscreen: boolean): PanelForm {
  return fullscreen ? 'sidebar' : 'inline'
}
