// 站点循环：把原来 1.5s 全量周期检查改成「事件驱动 + 低频兜底」。
// 唤醒来源：媒体事件（loadedmetadata/durationchange/play/pause）、全屏/可见性变化、
// 主世界广播的 SPA 路由事件（modules/shared/route-events）；兜底 8s 只负责观察器/
// 事件都漏掉的极端情况（B 站改版、节点被静默替换）。
//
// 省电门：页面隐藏或视频暂停时兜底停表（事件到达再恢复）；页面刚进入、面板还没落位、
// 章节还没采集完这类「有未完成工作」的阶段用 1.5s 紧凑节拍，工作完成自动退回 8s。
// 唤醒计数供诊断/前后对比（entrypoints/content/index.ts 定期打印）。

import type { TimerApi } from './marks-box'
import { subscribeRouteEvents } from '../shared/route-events'

/** 有未完成工作时的紧凑节拍：面板落位/章节采集等启动期工作。 */
export const SITE_SETTLE_MS = 1_500
/** 空闲兜底节拍：事件都漏掉时的最后保险（要求 5–10s，取 8s）。 */
export const SITE_FALLBACK_MS = 8_000

export type SiteWakeReason =
  | 'start'
  | 'settle'
  | 'fallback'
  | 'loadedmetadata'
  | 'durationchange'
  | 'play'
  | 'pause'
  | 'visibilitychange'
  | 'fullscreenchange'
  | 'route'

export interface SiteLoopDeps {
  timers: TimerApi
  doc: Document
  win: Window
  /** 当前视频（null = 尚未挂载；未挂载不触发暂停停表）。 */
  video: () => { paused: boolean } | null
  onWake: (reason: SiteWakeReason) => void
  /** 是否还有未完成的站点工作（决定紧凑节拍 vs 空闲兜底）。 */
  pending?: () => boolean
}

export interface SiteLoopStats {
  total: number
  byReason: Record<SiteWakeReason, number>
  /** 当前是否处于停表状态（页面隐藏/视频暂停）。 */
  paused: boolean
}

/** 启动诊断文案（纯函数，便于单测锁定口径）：从内容脚本加载到初始化完成的总耗时。 */
export function formatStartupDiagnostic(elapsedMs: number): string {
  const elapsed = Math.max(0, Math.round(elapsedMs))
  return `[bili-helper] 内容脚本启动耗时：${elapsed}ms（模块加载 → 站点循环首拍，事件驱动 + 8s 兜底）`
}

/** 周期唤醒诊断文案（纯函数，便于单测锁定口径）：60s 打印一次，真机前后对比空闲功耗。 */
export function formatWakeDiagnostic(stats: SiteLoopStats): string {
  return `[bili-helper] 站点循环唤醒计数（近 60s 累计）：${JSON.stringify(stats)}`
}

/** 会即时唤醒的 DOM 事件（media 事件不冒泡，用 capture 在 document 上接住）。 */
const WAKE_EVENTS: { type: string; reason: SiteWakeReason }[] = [
  { type: 'loadedmetadata', reason: 'loadedmetadata' },
  { type: 'durationchange', reason: 'durationchange' },
  { type: 'play', reason: 'play' },
  { type: 'pause', reason: 'pause' },
  { type: 'visibilitychange', reason: 'visibilitychange' },
  { type: 'fullscreenchange', reason: 'fullscreenchange' },
]

export class SiteLoop {
  private running = false
  private timer: number | null = null
  private paused = false
  private readonly counts: Record<SiteWakeReason, number> = {
    start: 0,
    settle: 0,
    fallback: 0,
    loadedmetadata: 0,
    durationchange: 0,
    play: 0,
    pause: 0,
    visibilitychange: 0,
    fullscreenchange: 0,
    route: 0,
  }
  private total = 0
  private readonly onDomEvent = (event: Event): void => {
    const matched = WAKE_EVENTS.find((item) => item.type === event.type)
    if (matched) this.wake(matched.reason)
  }
  private unsubscribeRoute: (() => void) | null = null

  constructor(private readonly deps: SiteLoopDeps) {}

  get active(): boolean {
    return this.running
  }

  start(): void {
    if (this.running) return
    this.running = true
    for (const { type } of WAKE_EVENTS) {
      try {
        this.deps.doc.addEventListener(type, this.onDomEvent, true)
      } catch {
        // 监听失败：兜底节拍仍能覆盖（极端环境）。
      }
    }
    try {
      this.unsubscribeRoute = subscribeRouteEvents(this.deps.win, () => this.wake('route'))
    } catch {
      this.unsubscribeRoute = null
    }
    this.wake('start')
  }

  stop(): void {
    if (!this.running) return
    this.running = false
    for (const { type } of WAKE_EVENTS) {
      try {
        this.deps.doc.removeEventListener(type, this.onDomEvent, true)
      } catch {
        // 已失效的文档：忽略。
      }
    }
    this.unsubscribeRoute?.()
    this.unsubscribeRoute = null
    this.clearTimer()
    this.paused = false
  }

  /** 事件驱动唤醒入口：立即做一次站点检查，然后重排兜底定时器。 */
  wake(reason: SiteWakeReason): void {
    if (!this.running) return
    this.total += 1
    this.counts[reason] += 1
    try {
      this.deps.onWake(reason)
    } catch (error) {
      // 站点检查异常不打断循环（B 站 DOM 异常时仍能靠后续事件恢复）。
      console.error('[bili-helper] 站点检查失败:', String(error))
    }
    this.schedule()
  }

  stats(): SiteLoopStats {
    return { total: this.total, byReason: { ...this.counts }, paused: this.paused }
  }

  // ---------- 内部 ----------

  private clearTimer(): void {
    if (this.timer !== null) {
      this.deps.timers.clearTimeout(this.timer)
      this.timer = null
    }
  }

  /** 停表判定：页面隐藏优先；视频暂停且没有未完成工作才停表。 */
  private shouldPause(): boolean {
    try {
      if (this.deps.doc.hidden) return true
    } catch {
      // 隐藏状态读不到：按可见处理，不影响功能。
    }
    const video = this.deps.video()
    if (!video || !video.paused) return false
    return !this.isPending()
  }

  private isPending(): boolean {
    try {
      return this.deps.pending?.() === true
    } catch {
      return false
    }
  }

  private schedule(): void {
    this.clearTimer()
    if (!this.running) return
    if (this.shouldPause()) {
      this.paused = true
      return
    }
    this.paused = false
    const delay = this.isPending() ? SITE_SETTLE_MS : SITE_FALLBACK_MS
    this.timer = this.deps.timers.setTimeout(() => {
      this.timer = null
      this.wake(this.isPending() ? 'settle' : 'fallback')
    }, delay)
  }
}
