// 进度条标记原生一体化：把广告底段与章节刻度注入 B 站原生进度条内部（轻 DOM），
// 让标记长在进度条里而不是浮在它上面。
//
// 交互（ADR-0025，已真机复核）：视觉层 pointer-events:none 归原生；每个标记另挂一个
// 透明命中区（pointer-events:auto）覆盖章节刻度 ±6px / 广告段 ±6px，点击 = seek 到
// 该章节/广告段起点。命中区不拦截 mousedown/mousemove，原生拖拽照常工作——真机上从
// 命中区按下拖到别处时原生 mouseup 落在进度条上，click 目标是进度条而不是命中元素，
// 所以不会误触发跳转（不能用 capture 拦截，那会切断原生拖拽链）。
//
// 悬停提示（章节标题/商品名/「不是广告」）仍由 Shadow 浮层渲染，但显隐与原生控制层
// 同源：控制层不可见（opacity/visibility 淡出）时提示立即收起，不再靠 UI 层 250ms
// 轮询当门；控制层恢复可见由站点循环事件唤醒后重查。悬停 mousemove 按 rAF 合并
// （一帧最多一次布局读），进度条矩形按元素缓存、scroll/resize/全屏后失效。
//
// 注入生命周期：事件驱动（loadedmetadata/fullscreenchange/SPA 路由等）唤醒 + 8s 兜底
// （页面隐藏时停表），不再 1s 心跳；MutationObserver 盯住进度条子树，注入节点被 B 站
// 移除时在同一微任务重注入；渲染按 key 增量更新（left/width/class/暗色），不清空重建。
//
// 回退：原生条找不到（B 站改版）或注入异常时置 ui.nativeMarksActive=false，
// Shadow 层旧「几何镜像」渲染接管（MarksBoxTracker 口径）。
//
// 轻 DOM 拿不到 Shadow root 的 --bh-* token：注入样式用 NATIVE_MARK_COLORS 常量
// 生成（亮暗两套经容器 data-bhx-dark 切换），tests/theme-tokens.test.ts 把该常量
// 与 overlay.css 的 token 对账，防止两处漂移。

import { ui } from './ui-state'
import type { AdMarkState, ChapterMarkState } from './ui-state'
import type { TimerApi, MarksPlayerAdapter } from './marks-box'
import { createMutationBatch, type MutationBatch } from '../shared/mutation-batch'

/** 与 overlay.css token 同值（亮/暗成对）；theme-tokens 测试对账。 */
export const NATIVE_MARK_COLORS = {
  adFillLight: '#ff8fb1',
  adFillDark: '#ffa0bd',
  tickOfficialLight: '#7c5cfc',
  tickOfficialDark: '#9c85ff',
  tickAiLight: '#b47cf5',
  tickAiDark: '#c29bf8',
} as const

/** B 站原生进度条（点击/悬停宿主）。 */
const NATIVE_BAR_SELECTOR = '.bpx-player-progress'
/** 注入样式与容器的命名空间（stop() 后零残留）。 */
const STYLE_ID = 'bili-helper-native-marks-style'
const CONTAINER_CLASS = 'bhx-marks'
/** 命中区：章节刻度横向 ±px（ADR-0025 定 6px）。 */
const CHAPTER_HIT_PX = 6
/** 命中区：广告段左右各外扩 px。 */
const AD_HIT_PX = 6
/** 悬停提示命中章节刻度的横向容差（比点击命中区略宽，便于看清 tooltip）。 */
const CHAPTER_HOVER_PX = 8
/** 指针从进度条移向提示卡（跨过原生预览区）的保活时长。 */
const HOVER_GRACE_MS = 500
/** 兜底同步节拍：页面隐藏时停表，事件漏掉的极端情况由它自愈。 */
const SYNC_FALLBACK_MS = 8_000
/** 控制层显隐观察的最大上溯层数：播放器容器找不到时兜底，避免观察整棵 document。 */
const VISIBILITY_LAYER_LIMIT = 6

const NATIVE_MARKS_CSS = `
.${CONTAINER_CLASS} {
  position: absolute;
  inset: 0;
  pointer-events: none;
  overflow: visible;
}
.${CONTAINER_CLASS} .bhx-ad {
  position: absolute;
  top: 0;
  height: 100%;
  border-radius: 2px;
  background: ${NATIVE_MARK_COLORS.adFillLight};
  opacity: 0.85;
}
.${CONTAINER_CLASS} .bhx-ad.done { opacity: 0.55; }
.${CONTAINER_CLASS} .bhx-tick {
  position: absolute;
  top: 50%;
  width: 2px;
  height: 9px;
  border-radius: 1px;
  transform: translate(-50%, -50%);
  background: ${NATIVE_MARK_COLORS.tickOfficialLight};
  opacity: 0.55;
}
.${CONTAINER_CLASS} .bhx-tick.ai {
  background: ${NATIVE_MARK_COLORS.tickAiLight};
  opacity: 0.4;
}
.${CONTAINER_CLASS} .bhx-hit {
  position: absolute;
  top: -8px;
  height: 20px;
  margin: 0;
  padding: 0;
  pointer-events: auto;
  cursor: pointer;
}
.${CONTAINER_CLASS}[data-bhx-dark] .bhx-ad { background: ${NATIVE_MARK_COLORS.adFillDark}; }
.${CONTAINER_CLASS}[data-bhx-dark] .bhx-tick { background: ${NATIVE_MARK_COLORS.tickOfficialDark}; }
.${CONTAINER_CLASS}[data-bhx-dark] .bhx-tick.ai { background: ${NATIVE_MARK_COLORS.tickAiDark}; }
`

/** 从进度条候选元素解析注入宿主：优先整条；命中「已播/缓冲填充」时上溯，避免注进会生长的填充层。 */
export function resolveNativeBar(
  candidate: HTMLElement | null,
  container: HTMLElement | null,
): HTMLElement | null {
  const direct = container?.querySelector<HTMLElement>(NATIVE_BAR_SELECTOR)
  if (direct) return direct
  if (!candidate) return null
  if (candidate.matches(NATIVE_BAR_SELECTOR)) return candidate
  const ancestor = candidate.closest<HTMLElement>(NATIVE_BAR_SELECTOR)
  if (ancestor) return ancestor
  // 旧选择器族命中填充/轨道层：上溯到 wrap 或父级（保证是全宽、稳定的几何面）。
  if (/schedule-(inner|current|buffer)/.test(candidate.className)) {
    return candidate.parentElement
  }
  return null
}

export interface NativeMarksInjectorDeps {
  timers: TimerApi
  player: MarksPlayerAdapter
  getVideo: () => HTMLVideoElement | null
  /** 数据源（ui.marks / ui.chapterMarks 的镜像；注入层不直接 import ui，便于单测）。 */
  getMarks: () => AdMarkState[]
  getChapters: () => ChapterMarkState[]
  getDark: () => boolean
  /** 命中区点击：跳到该标记起点（秒）。 */
  seek?: (seconds: number) => void
  /** rAF 调度（悬停 mousemove 合并；测试注入手动帧）。 */
  requestFrame?: (callback: () => void) => number
  cancelFrame?: (id: number) => void
  /** 控制层是否可见（与原生控制层同源的提示显隐门）；默认按可见处理。 */
  isBarVisible?: () => boolean
  /** 页面是否隐藏（隐藏时兜底停表）。 */
  isDocumentHidden?: () => boolean
}

export class NativeMarksInjector {
  private container: HTMLElement | null = null
  private styleElement: HTMLStyleElement | null = null
  private fallbackTimer: number | null = null
  private running = false
  private signature = ''
  private barElement: HTMLElement | null = null
  private lastHoverEmit = ''
  private hideTimer: number | null = null
  /** 回退一次性日志哨兵：B 站改版注入失败只提醒一次，不刷屏。 */
  private fallbackLogged = false
  /** 增量渲染的节点表：`kind:key` → 元素（保留节点身份，只改属性）。 */
  private readonly nodes = new Map<string, HTMLElement>()
  private barRect: DOMRect | null = null
  private barRectElement: HTMLElement | null = null
  private frameId: number | null = null
  private pendingHoverX = 0
  private pendingHoverY = 0
  private barObserver: MutationBatch | null = null

  private readonly onBarMouseMove = (event: MouseEvent): void => this.queueHover(event)
  private readonly onBarMouseLeave = (): void => this.scheduleHide()
  private readonly invalidateBarRect = (): void => {
    this.barRect = null
    this.barRectElement = null
  }

  constructor(private readonly deps: NativeMarksInjectorDeps) {}

  start(): void {
    if (this.running) return
    this.running = true
    this.sync()
    this.scheduleFallback()
  }

  stop(): void {
    if (!this.running && !this.container) {
      this.clearFallbackTimer()
      this.teardown()
      return
    }
    this.running = false
    this.clearFallbackTimer()
    this.teardown()
  }

  /** 事件唤醒（媒体事件/全屏/可见性/SPA 路由）：立即重找条并重排兜底。 */
  wake(): void {
    if (!this.running) return
    this.invalidateBarRect()
    this.sync()
    this.scheduleFallback()
  }

  /** 全屏切换等场景：立即重找进度条并重注入（不等兜底）。 */
  recheck(): void {
    this.invalidateBarRect()
    this.sync()
    this.scheduleFallback()
  }

  dispose(): void {
    this.stop()
  }

  /** 悬停提示卡被指针进入：取消挂起的隐藏（广告提示里的「不是广告」按钮需要可达）。 */
  keepHover(): void {
    if (this.hideTimer !== null) {
      this.deps.timers.clearTimeout(this.hideTimer)
      this.hideTimer = null
    }
  }

  /** 悬停提示卡被指针离开：立即收起。 */
  endHover(): void {
    this.clearHideTimer()
    this.emitHover(null)
  }

  /** 控制层显隐同步：控制层不可见 → 提示立即收起。事件唤醒与 DOM 观察（class/style 切换）都走这里。 */
  syncHoverVisibility(): void {
    if (!this.isBarVisible()) {
      this.clearHideTimer()
      this.emitHover(null)
    }
  }

  /** 单拍同步：确保注入活着、按数据签名重渲染、亮暗属性跟上。 */
  sync(): void {
    const marks = this.deps.getMarks()
    const chapters = this.deps.getChapters()
    const dark = this.deps.getDark()
    const nextSignature = JSON.stringify([marks, chapters, dark])
    if (nextSignature === this.signature && this.container?.isConnected) return
    // 数据/亮暗变化：旧提示立即作废（换视频后不得残留上一支视频的提示）。
    this.signature = nextSignature
    this.emitHover(null)

    if (marks.length === 0 && chapters.length === 0) {
      this.teardown()
      return
    }
    const bar = this.ensureInjected()
    if (!bar) {
      // 原生条不可用：回退形态（Shadow 层几何镜像接管），提示态一并清空。
      if (!this.fallbackLogged) {
        this.fallbackLogged = true
        console.info('[bili-helper] 进度条标记：未找到原生进度条（B 站改版？），回退浮层标记形态')
      }
      this.emitHover(null)
      return
    }
    this.fallbackLogged = false
    this.render(marks, chapters, dark)
  }

  // ---------- 注入生命周期 ----------

  private ensureInjected(): HTMLElement | null {
    if (this.container?.isConnected && this.barElement?.isConnected) return this.barElement
    const video = this.deps.getVideo()
    if (!video) return null
    const playerContainer = this.deps.player.findPlayerContainer(video)
    const candidate = this.deps.player.findProgressElement(playerContainer)
    const bar = resolveNativeBar(candidate, playerContainer)
    if (!bar) {
      this.teardown()
      return null
    }
    try {
      this.injectStyleOnce()
      const container = window.document.createElement('div')
      container.className = CONTAINER_CLASS
      // 插在 B 站自己的标记层（point-wrap）之前：官方标记在上，本扩展标记补充在下。
      const pointWrap = bar.querySelector<HTMLElement>('.bpx-player-progress-point-wrap')
      if (pointWrap) {
        bar.insertBefore(container, pointWrap)
      } else {
        bar.appendChild(container)
      }
      this.container = container
      this.barElement = bar
      bar.addEventListener('mousemove', this.onBarMouseMove)
      bar.addEventListener('mouseleave', this.onBarMouseLeave)
      this.watchBar(bar)
      this.injectGeometryListeners()
      ui.nativeMarksActive = true
      return bar
    } catch {
      // 注入被页面策略拒绝等（罕见）：回退形态。
      this.teardown()
      return null
    }
  }

  private injectStyleOnce(): void {
    if (this.styleElement?.isConnected) return
    const style = window.document.createElement('style')
    style.id = STYLE_ID
    style.textContent = NATIVE_MARKS_CSS
    ;(window.document.head ?? window.document.documentElement).appendChild(style)
    this.styleElement = style
  }

  /**
   * 盯住进度条子树与控制层显隐：注入节点被 B 站移除时在同一微任务内重注入；
   * 控制层切 class/style 淡出时（指针可能静止不动）也立即同步悬停提示收起。
   */
  private watchBar(bar: HTMLElement): void {
    this.barObserver?.disconnect()
    const observer = createMutationBatch(() => {
      // 悬停提示与原生控制层同源：显隐变化事件驱动之外，DOM 属性变化也要即时跟上。
      this.syncHoverVisibility()
      if (this.container?.isConnected) return
      this.invalidateBarRect()
      this.sync()
    })
    observer.observe(bar, { childList: true })
    for (const layer of this.visibilitySources(bar)) {
      observer.observe(layer, {
        attributes: true,
        attributeFilter: ['class', 'style', 'hidden', 'aria-hidden'],
      })
    }
    this.barObserver = observer
  }

  /** 控制层显隐来源：进度条向上到播放器容器（之间任一层切显隐都会影响条可见性）。 */
  private visibilitySources(bar: HTMLElement): HTMLElement[] {
    const layers: HTMLElement[] = [bar]
    const video = this.deps.getVideo()
    const boundary = video ? this.deps.player.findPlayerContainer(video) : null
    let node = bar.parentElement
    // 播放器容器找不到时（页面结构异常）上溯层数设上限，避免把整个 document 都挂上观察器。
    while (node && layers.length <= VISIBILITY_LAYER_LIMIT) {
      layers.push(node)
      if (node === boundary) break
      node = node.parentElement
    }
    return layers
  }

  private injectGeometryListeners(): void {
    try {
      window.addEventListener('scroll', this.invalidateBarRect, true)
      window.addEventListener('resize', this.invalidateBarRect, true)
      window.document.addEventListener('fullscreenchange', this.invalidateBarRect)
    } catch {
      // 极端环境：缓存失效退化为每帧重读，功能不受影响。
    }
  }

  private removeGeometryListeners(): void {
    try {
      window.removeEventListener('scroll', this.invalidateBarRect, true)
      window.removeEventListener('resize', this.invalidateBarRect, true)
      window.document.removeEventListener('fullscreenchange', this.invalidateBarRect)
    } catch {
      // 已失效的文档：忽略。
    }
  }

  // ---------- 增量渲染 ----------

  private render(marks: AdMarkState[], chapters: ChapterMarkState[], dark: boolean): void {
    const container = this.container
    if (!container) return
    if (dark) container.dataset.bhxDark = 'true'
    else delete container.dataset.bhxDark
    const seen = new Set<string>()
    // 1) 视觉层先按序更新（节点身份保留，只改 left/width/class）。
    for (const mark of marks) {
      const id = `ad:${mark.key}`
      seen.add(id)
      const el = this.upsert(container, id, mark.done ? 'bhx-ad done' : 'bhx-ad')
      el.style.left = `${mark.leftPct}%`
      el.style.width = `${Math.max(mark.widthPct, 0.2)}%`
      el.dataset.key = mark.key
    }
    for (const chapter of chapters) {
      const id = `tick:${chapter.key}`
      seen.add(id)
      const el = this.upsert(container, id, chapter.source === 'ai' ? 'bhx-tick ai' : 'bhx-tick')
      el.style.left = `${chapter.leftPct}%`
      el.dataset.key = chapter.key
    }
    // 2) 命中区压在最上层（透明、pointer-events:auto），点击 = seek 段起点。
    for (const mark of marks) {
      const id = `hit-ad:${mark.key}`
      seen.add(id)
      const el = this.upsertHit(container, id, 'bhx-hit bhx-hit-ad')
      el.style.left = `calc(${mark.leftPct}% - ${AD_HIT_PX}px)`
      el.style.width = `calc(${Math.max(mark.widthPct, 0.2)}% + ${AD_HIT_PX * 2}px)`
      el.dataset.start = String(mark.start)
    }
    for (const chapter of chapters) {
      const id = `hit-chapter:${chapter.key}`
      seen.add(id)
      const el = this.upsertHit(container, id, 'bhx-hit bhx-hit-chapter')
      el.style.left = `calc(${chapter.leftPct}% - ${CHAPTER_HIT_PX}px)`
      el.style.width = `${CHAPTER_HIT_PX * 2}px`
      el.dataset.start = String(chapter.start)
    }
    // 3) 数据里已不存在的节点摘除。
    for (const [id, el] of this.nodes) {
      if (seen.has(id)) continue
      el.remove()
      this.nodes.delete(id)
    }
  }

  private upsert(container: HTMLElement, id: string, className: string): HTMLElement {
    let el = this.nodes.get(id)
    if (!el) {
      el = window.document.createElement('div')
      container.appendChild(el)
      this.nodes.set(id, el)
    }
    if (el.className !== className) el.className = className
    return el
  }

  private upsertHit(container: HTMLElement, id: string, className: string): HTMLElement {
    let el = this.nodes.get(id)
    if (!el) {
      el = window.document.createElement('div')
      el.className = className
      el.style.background = 'transparent'
      el.style.border = 'none'
      el.addEventListener('click', (event) => this.handleHitClick(el as HTMLElement, event))
      container.appendChild(el)
      this.nodes.set(id, el)
    }
    if (el.className !== className) el.className = className
    return el
  }

  private handleHitClick(el: HTMLElement, event: MouseEvent): void {
    const start = Number(el.dataset.start)
    if (!Number.isFinite(start)) return
    // 命中区在原生条内部：不阻断冒泡会让 B 站自己的 click 处理按指针位置再 seek 一次，
    // 覆盖「跳段起点」的精确语义（拖拽走 mousedown/mousemove，不受 click 冒泡影响）。
    event.stopPropagation()
    this.deps.seek?.(start)
  }

  // ---------- 悬停提示 ----------

  private queueHover(event: MouseEvent): void {
    this.pendingHoverX = event.clientX
    this.pendingHoverY = event.clientY
    if (this.frameId !== null) return
    const schedule = this.deps.requestFrame
    this.frameId = schedule
      ? schedule(() => {
          this.frameId = null
          this.applyHover()
        })
      : this.nativeRequestFrame(() => {
          this.frameId = null
          this.applyHover()
        })
  }

  private nativeRequestFrame(callback: () => void): number {
    try {
      return window.requestAnimationFrame(callback)
    } catch {
      callback()
      return 0
    }
  }

  private cancelPendingFrame(): void {
    if (this.frameId === null) return
    if (this.deps.cancelFrame) this.deps.cancelFrame(this.frameId)
    else {
      try {
        window.cancelAnimationFrame(this.frameId)
      } catch {
        // 取消失败：帧回调里会再判一次 bar 是否还在。
      }
    }
    this.frameId = null
  }

  private applyHover(): void {
    const bar = this.barElement
    if (!bar || !this.container?.isConnected) return
    this.clearHideTimer()
    if (!this.isBarVisible()) {
      this.emitHover(null)
      return
    }
    const rect = this.readBarRect(bar)
    if (!rect || rect.width <= 0) return
    const fractionPct = ((this.pendingHoverX - rect.left) / rect.width) * 100
    const chapterHitPct = (CHAPTER_HOVER_PX / rect.width) * 100

    const chapter = this.deps
      .getChapters()
      .find((item) => Math.abs(item.leftPct - fractionPct) <= chapterHitPct)
    const ad =
      chapter === undefined
        ? this.deps
            .getMarks()
            .find((item) => fractionPct >= item.leftPct && fractionPct <= item.leftPct + item.widthPct)
        : undefined

    if (chapter === undefined && ad === undefined) {
      this.emitHover(null)
      return
    }
    // 提示锚点换算到播放器容器坐标（Shadow 浮层 .bh-overlay 与容器同矩形）。
    const video = this.deps.getVideo()
    const playerContainer = video ? this.deps.player.findPlayerContainer(video) : null
    const playerRect =
      playerContainer?.getBoundingClientRect() ?? video?.getBoundingClientRect() ?? null
    if (!playerRect) return
    const left = Math.min(Math.max(this.pendingHoverX - playerRect.left, 80), playerRect.width - 80)
    const previewHeight = this.nativePreviewHeight(bar)
    const bottom = playerRect.bottom - rect.top + previewHeight + 10
    this.emitHover({
      chapter: chapter ?? null,
      ad: ad ?? null,
      left: Math.round(left),
      bottom: Math.round(bottom),
    })
  }

  /** bar 矩形缓存：同一元素连续帧复用；scroll/resize/全屏/重注入后失效重读。 */
  private readBarRect(bar: HTMLElement): DOMRect | null {
    if (this.barRect && this.barRectElement === bar) return this.barRect
    const rect = bar.getBoundingClientRect()
    this.barRect = rect
    this.barRectElement = bar
    return rect
  }

  /**
   * 原生悬停预览的可见高度：提示卡要落在预览之上，别盖住缩略图。
   * 不能信 preview 的 `hidden` class——真机上预览可见时 class 仍带 hidden，
   * 显隐由 popup 的 computed display 控制（探针实测）。
   */
  private nativePreviewHeight(bar: HTMLElement): number {
    const preview = bar.querySelector<HTMLElement>('.bpx-player-progress-preview')
    if (!preview) return 0
    try {
      const popup = bar.querySelector<HTMLElement>('.bpx-player-progress-popup')
      if (popup && getComputedStyle(popup).display === 'none') return 0
      const style = getComputedStyle(preview)
      if (style.display === 'none' || style.visibility === 'hidden') return 0
      return preview.getBoundingClientRect().height
    } catch {
      return 0
    }
  }

  private isBarVisible(): boolean {
    try {
      return this.deps.isBarVisible ? this.deps.isBarVisible() : true
    } catch {
      return true
    }
  }

  private scheduleHide(): void {
    this.clearHideTimer()
    this.hideTimer = this.deps.timers.setTimeout(() => {
      this.hideTimer = null
      this.emitHover(null)
    }, HOVER_GRACE_MS)
  }

  private clearHideTimer(): void {
    if (this.hideTimer !== null) {
      this.deps.timers.clearTimeout(this.hideTimer)
      this.hideTimer = null
    }
  }

  /** 向 ui 写悬停提示；与上次完全一致时跳过（mousemove 高频，别打扰渲染）。 */
  private emitHover(
    info: { chapter: ChapterMarkState | null; ad: AdMarkState | null; left: number; bottom: number } | null,
  ): void {
    const fingerprint = info
      ? `${info.chapter?.key ?? ''}|${info.ad?.key ?? ''}|${info.left}|${info.bottom}`
      : ''
    if (fingerprint === this.lastHoverEmit) return
    this.lastHoverEmit = fingerprint
    if (info === null) {
      ui.barHover.active = false
      ui.barHover.chapter = null
      ui.barHover.ad = null
      return
    }
    ui.barHover.active = true
    ui.barHover.left = info.left
    ui.barHover.bottom = info.bottom
    ui.barHover.chapter = info.chapter
    ui.barHover.ad = info.ad
  }

  // ---------- 兜底同步节拍 ----------

  private scheduleFallback(): void {
    this.clearFallbackTimer()
    if (!this.running) return
    if (this.isDocumentHidden()) return
    this.fallbackTimer = this.deps.timers.setTimeout(() => {
      this.fallbackTimer = null
      if (!this.running) return
      this.sync()
      this.scheduleFallback()
    }, SYNC_FALLBACK_MS)
  }

  private clearFallbackTimer(): void {
    if (this.fallbackTimer !== null) {
      this.deps.timers.clearTimeout(this.fallbackTimer)
      this.fallbackTimer = null
    }
  }

  private isDocumentHidden(): boolean {
    try {
      return this.deps.isDocumentHidden?.() === true
    } catch {
      return false
    }
  }

  /** 摘除注入（回退/数据清空/dispose 共用）：节点、样式、监听、提示态全清。 */
  private teardown(): void {
    this.cancelPendingFrame()
    this.clearHideTimer()
    this.emitHover(null)
    this.removeGeometryListeners()
    this.barObserver?.disconnect()
    this.barObserver = null
    if (this.barElement) {
      this.barElement.removeEventListener('mousemove', this.onBarMouseMove)
      this.barElement.removeEventListener('mouseleave', this.onBarMouseLeave)
    }
    this.barElement = null
    this.nodes.clear()
    this.container?.remove()
    this.container = null
    this.styleElement?.remove()
    this.styleElement = null
    this.signature = ''
    this.barRect = null
    this.barRectElement = null
    ui.nativeMarksActive = false
  }
}
