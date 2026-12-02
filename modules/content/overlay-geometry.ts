// 浮层几何同步：ui.overlay 是 Shadow 浮层（悬停提示/横幅/chip）的定位基准。
// 从「广告控制器测量」解耦：章节悬停提示在没有广告的视频上也要能显示，
// 几何必须与「有没有广告」无关——事件驱动地跟随播放器容器矩形。
//
// 为什么由 scroll/resize 事件 + rAF 节流驱动而不是定时轮询：
//   - 几何只在视口变化/播放器重排后才会过期（滚动、窗口缩放、B 站剧场模式布局切换）；
//   - 用户滚动时同一帧内会连续触发多次 scroll，合并到下一帧只测量一次；
//   - 浮层不可见时没有定位需求，跳过布局读取（getBoundingClientRect 会触发排版计算）。
import { ui } from './ui-state'
import type { MarksPlayerAdapter } from './marks-box'

export interface OverlayGeometryDeps {
  player: MarksPlayerAdapter
  getVideo: () => HTMLVideoElement | null
}

/**
 * 把播放器容器（缺容器时退 video）的视口矩形写进 ui.overlay；返回是否可见。
 * 容器/视频几何为零（未挂载、隐藏）时置不可见，调用方无需再判空。
 */
export function syncOverlayGeometry(deps: OverlayGeometryDeps): boolean {
  let rect: DOMRect | null = null
  try {
    const video = deps.getVideo()
    const container = video ? deps.player.findPlayerContainer(video) : null
    rect = container?.getBoundingClientRect() ?? video?.getBoundingClientRect() ?? null
  } catch {
    // 极端页面状态下几何读失败：视为不可见，不冒泡打断站点循环。
    rect = null
  }
  if (!rect || rect.width <= 0 || rect.height <= 0) {
    ui.overlay.visible = false
    return false
  }
  ui.overlay.visible = true
  ui.overlay.left = rect.left
  ui.overlay.top = rect.top
  ui.overlay.width = rect.width
  ui.overlay.height = rect.height
  return true
}

export interface OverlayGeometryTrackerDeps extends OverlayGeometryDeps {
  /** rAF 调度（测试注入手动帧；缺省用 window.requestAnimationFrame）。 */
  requestFrame?: (callback: () => void) => number
  cancelFrame?: (id: number) => void
  /** 取窗口对象（测试注入 EventTarget；缺省 window）。 */
  getWindow?: () => Window
}

/**
 * 视口变化驱动：滚动/缩放时在下一帧重测一次几何。
 * 事件是唯一驱动源（不建定时器）；同一帧内多次事件只测量一次；浮层不可见时跳过测量。
 */
export class OverlayGeometryTracker {
  private running = false
  private frameId: number | null = null

  private readonly onViewportChange = (): void => this.schedule()

  constructor(private readonly deps: OverlayGeometryTrackerDeps) {}

  start(): void {
    if (this.running) return
    this.running = true
    const win = this.window()
    try {
      win.addEventListener('scroll', this.onViewportChange, true)
      win.addEventListener('resize', this.onViewportChange)
    } catch {
      // 极端环境（已失效窗口）：几何由站点循环唤醒兜住。
    }
  }

  stop(): void {
    if (!this.running) {
      this.cancelPendingFrame()
      return
    }
    this.running = false
    const win = this.window()
    try {
      win.removeEventListener('scroll', this.onViewportChange, true)
      win.removeEventListener('resize', this.onViewportChange)
    } catch {
      // 已失效窗口：忽略。
    }
    this.cancelPendingFrame()
  }

  /** 立即重测（站点唤醒/全屏等事件用；仍受「浮层可见才测量」约束）。 */
  syncNow(): void {
    this.measure()
  }

  private window(): Window {
    return this.deps.getWindow?.() ?? window
  }

  private schedule(): void {
    if (!this.running || this.frameId !== null) return
    const schedule = this.deps.requestFrame
    if (schedule) {
      this.frameId = schedule(() => {
        this.frameId = null
        this.measure()
      })
      return
    }
    try {
      this.frameId = window.requestAnimationFrame(() => {
        this.frameId = null
        this.measure()
      })
    } catch {
      // rAF 不可用（极端环境）：退化为同步测量，仍只由事件驱动。
      this.frameId = null
      this.measure()
    }
  }

  /** 浮层不可见时没有定位需求：跳过布局读取，等下次站点唤醒来判断可见性。 */
  private measure(): void {
    if (!ui.overlay.visible) return
    syncOverlayGeometry({ player: this.deps.player, getVideo: this.deps.getVideo })
  }

  private cancelPendingFrame(): void {
    if (this.frameId === null) return
    if (this.deps.cancelFrame) this.deps.cancelFrame(this.frameId)
    else {
      try {
        window.cancelAnimationFrame(this.frameId)
      } catch {
        // 取消失败：帧回调里 running 已为 false，不会再测量。
      }
    }
    this.frameId = null
  }
}
