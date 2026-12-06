// 面板滚动（ADR-0029 修订）：总结「亮点」一键定位当前播放段 + 全屏往返保留面板滚动位置。
//
// 两件事都只做“用户能看见”的结果：
//   1) nearestScrollTop：纯几何，让当前段卡片完整可见且总滚动量最小；已完整可见返回原值
//      （按钮点了也不制造跳动）。坐标系是滚动容器的内容坐标（targetTop = 卡片相对内容顶部）。
//   2) 滚动记忆：全屏切换会搬宿主（panel-placement 的 wrapper 变身/钉位过渡），浏览器会在
//      搬动时把滚动容器重置为 0。壳在 panel.fullscreen 翻转的同一拍（Vue sync watcher，早于
//      落位层搬 DOM）捕获各容器的 scrollTop，过渡一帧后写回；换视频（bvid 变）清空回顶。
//
// 用稳定标记属性而不是 DOM 引用：宿主不重建时元素虽在，但收集/恢复按标记键更抗落位层结构变化；
// 容器缺失（如聊天列表还没出现）就是无操作，不把滚动位置当强契约。

import { isNearBottom } from '../ai/panel-logic'

/** 面板内滚动容器的稳定标记：值为记忆键（body=总结/面板主体，chat=提问消息列表）。 */
export const PANEL_SCROLL_ATTR = 'data-panel-scroll'

/** 滚动记忆键常量：标记属性值、组件模板与测试共用，避免 magic string 漂移。 */
export const PANEL_SCROLL_KEY_BODY = 'body'
export const PANEL_SCROLL_KEY_CHAT = 'chat'

/**
 * 落位层把面板宿主搬进新 wrapper 后的 window 事件：搬动会清零滚动容器，面板壳收到后再恢复一次。
 * 由 `entrypoints/content/index.ts` 接线到 panel-placement 的 `onHostRelocated`。
 */
export const PANEL_RELOCATED_EVENT = 'bh:panel-relocated'

/** 定位当前段时目标卡与视口上下沿留出的呼吸距离（px）。 */
export const PANEL_LOCATE_PADDING_PX = 12

/** 每个标记容器的滚动位置；键 = PANEL_SCROLL_ATTR 的值。 */
export type PanelScrollMemory = Record<string, number>

export interface PanelScrollSnapshot {
  /** 键 → scrollTop。 */
  positions: PanelScrollMemory
  /** 捕获时贴底的容器键：视口形状变化后按底端还原，保持「用户没上滚」的语义。 */
  stuckToBottom: string[]
}

export interface NearestScrollTopInput {
  /** 容器当前 scrollTop。 */
  currentTop: number
  /** 容器可视高度（clientHeight）。 */
  viewportHeight: number
  /** 目标卡上沿在容器内容坐标里的位置。 */
  targetTop: number
  /** 目标卡高度。 */
  targetHeight: number
  /** 视口上下沿留白（>0 才让目标四周留出空间）。 */
  padding: number
  /** 容器可滚动上限（scrollHeight - clientHeight）；缺省不夹上界。 */
  maxScroll?: number
}

/**
 * 让目标卡完整可见的最小 scrollTop：
 * - 已完整可见（含 padding 内沿）→ 返回当前值（无操作）；
 * - 目标在视口上方 → 上沿对齐并留白；
 * - 目标在视口下方 → 下沿对齐并留白；
 * - 目标比视口还高 → 对齐被越过的那条边（下方→下沿），语义与“最近边”一致；
 * - 结果夹到 [0, maxScroll]（未给 maxScroll 只夹 0）。
 * 零高度视口退回上对齐（不崩溃、不产生负值）。
 */
export function nearestScrollTop(input: NearestScrollTopInput): number {
  const currentTop = Number.isFinite(input.currentTop) ? input.currentTop : 0
  const viewportHeight = Math.max(0, input.viewportHeight || 0)
  const targetTop = Number.isFinite(input.targetTop) ? input.targetTop : 0
  const targetHeight = Math.max(0, input.targetHeight || 0)
  const padding = Math.max(0, input.padding || 0)

  const viewportTop = currentTop + padding
  const viewportBottom = currentTop + viewportHeight - padding
  const targetBottom = targetTop + targetHeight

  let next: number
  if (viewportHeight <= 0) {
    // 视口还不可测量（落位/布局过渡中）：对齐上沿比乱算下沿更稳。
    next = targetTop - padding
  } else if (targetTop >= viewportTop && targetBottom <= viewportBottom) {
    next = currentTop
  } else if (targetTop < viewportTop) {
    next = targetTop - padding
  } else {
    next = targetBottom - viewportHeight + padding
  }

  return clampScrollTop(next, input.maxScroll)
}

/** 统一夹到 [0, maxScroll]；maxScroll 缺省表示不夹上界。 */
function clampScrollTop(value: number, maxScroll: number | undefined): number {
  const upper = maxScroll === undefined ? Infinity : Math.max(0, maxScroll)
  return Math.max(0, Math.min(value, upper))
}

/** 标记容器清单（root 内的后代；缺失/空 root 返回空数组）。 */
function markedScrollContainers(root: ParentNode | null): Array<[string, HTMLElement]> {
  if (root === null) return []
  const containers: Array<[string, HTMLElement]> = []
  root.querySelectorAll<HTMLElement>(`[${PANEL_SCROLL_ATTR}]`).forEach((el) => {
    const key = el.getAttribute(PANEL_SCROLL_ATTR) ?? ''
    if (key !== '') containers.push([key, el])
  })
  return containers
}

/** 从元素自身向上找最近的带标记滚动容器；找不到返回 null。 */
export function findPanelScrollContainer(start: Element | null): HTMLElement | null {
  let node: Element | null = start
  while (node !== null) {
    if (node.hasAttribute(PANEL_SCROLL_ATTR)) return node as HTMLElement
    node = node.parentElement
  }
  return null
}

/** 捕获面板内所有标记容器的 scrollTop（缺失容器不在结果里）。 */
export function capturePanelScroll(
  root: ParentNode | null,
  options?: {
    /**
     * 实时读数为 0 时的回退值（壳从 scroll 事件追踪的最后已知位置）。
     * 退出全屏时浏览器会先清掉滚动再派发 fullscreenchange——翻转拍读到的 0 是假值，
     * 用最后一次追踪到的位置兜底；用户真的滚到顶时追踪值同样是 0，不会被误恢复。
     */
    fallbackPositions?: PanelScrollMemory
  },
): PanelScrollSnapshot {
  const positions: PanelScrollMemory = {}
  const stuckToBottom: string[] = []
  for (const [key, el] of markedScrollContainers(root)) {
    const live = el.scrollTop
    const fallback = options?.fallbackPositions?.[key]
    const top = live === 0 && fallback !== undefined && fallback > 0 ? fallback : live
    positions[key] = top
    // 真实浏览器里 scrollHeight/clientHeight 可测量时才有“贴底”语义；jsdom/未布局元素两者都是 0，
    // 此时不标记——否则会把任意位置都当贴底，反而毁掉滚动位置本身。
    if (el.scrollHeight > 0 && isNearBottom(top, el.clientHeight, el.scrollHeight)) {
      stuckToBottom.push(key)
    }
  }
  return { positions, stuckToBottom }
}

/** 把捕获值写回标记容器；容器缺失/记忆缺失均跳过，内容变短时夹到新上限。 */
export function restorePanelScroll(root: ParentNode | null, snapshot: PanelScrollSnapshot): void {
  const stuck = new Set(snapshot.stuckToBottom)
  for (const [key, el] of markedScrollContainers(root)) {
    const maxScroll = el.scrollHeight - el.clientHeight
    if (stuck.has(key)) {
      // 捕获时用户贴着底（例如流式回答自动滚底中）：布局换高矮后按新底端还原，
      // 不能把旧绝对值搬过来——否则中间位置会被误判成“用户上滚”，自动滚底停摆。
      el.scrollTop = clampScrollTop(maxScroll, maxScroll)
      continue
    }
    const value = snapshot.positions[key]
    if (value === undefined) continue
    // jsdom / 未布局元素 scrollHeight、clientHeight 都是 0：不当成“内容短到只能滚 0”，
    // 只写回捕获值；真实浏览器对超界值会自行夹住，显式 maxScroll 只处理可测量的变短场景。
    el.scrollTop = clampScrollTop(value, maxScroll > 0 ? maxScroll : undefined)
  }
}

/** 换视频等“该回顶”的场景：所有标记容器 scrollTop 归零。 */
export function resetPanelScroll(root: ParentNode | null): void {
  for (const [, el] of markedScrollContainers(root)) el.scrollTop = 0
}

/** 过渡后一帧再恢复：给落位层搬完宿主、浏览器完成 clamp 的机会。 */
export function runAfterPanelScrollFrame(callback: () => void): void {
  if (typeof requestAnimationFrame === 'function') {
    requestAnimationFrame(() => callback())
    return
  }
  // 非浏览器/测试环境没有 rAF：退化成宏任务，语义仍是“下一拍”。
  setTimeout(callback, 0)
}
