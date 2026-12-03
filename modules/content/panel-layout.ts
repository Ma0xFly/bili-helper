// 面板双形态（ADR-0029）：内嵌 = 右栏文档流内联；侧栏 = 窗口右侧固定浮层。
// 本模块只放纯规则（类型 / 宽度 / 生效形态），落位与 DOM 宿主操作在 panel-placement，
// 偏好存储由接线层（entrypoints/content/index.ts）经 browser.storage.local 负责。
// 全屏时内嵌宿主不可见（fullscreenElement 之外不渲染），生效形态强制切侧栏。

/** 面板形态：内嵌（右栏内联）｜侧栏（窗口右侧固定浮层）。 */
export type PanelLayout = 'inline' | 'sidebar'

/** 侧栏宽度基准：400px 上限（与实验口径一致），小视口按 26% 收缩，最低 320px。 */
export const PANEL_SIDEBAR_WIDTH_PX = 400
export const PANEL_SIDEBAR_MIN_WIDTH_PX = 320
export const PANEL_SIDEBAR_WIDTH_RATIO = 0.26

/** 偏好收敛：未知值一律回内嵌（旧版本/损坏存储不影响面板出现）。 */
export function normalizePanelLayout(value: unknown): PanelLayout {
  return value === 'sidebar' ? 'sidebar' : 'inline'
}

/** 侧栏宽度：浮层与全屏让位共用同一算法，保证两侧几何一致。 */
export function panelSidebarWidth(viewportWidth: number): number {
  if (!Number.isFinite(viewportWidth) || viewportWidth <= 0) return PANEL_SIDEBAR_WIDTH_PX
  const scaled = Math.round(viewportWidth * PANEL_SIDEBAR_WIDTH_RATIO)
  return Math.max(PANEL_SIDEBAR_MIN_WIDTH_PX, Math.min(PANEL_SIDEBAR_WIDTH_PX, scaled))
}

/** 当前生效形态：全屏强制侧栏；非全屏按用户偏好。 */
export function resolvePanelForm(layout: PanelLayout, fullscreen: boolean): PanelLayout {
  return fullscreen ? 'sidebar' : layout
}
