// @vitest-environment happy-dom
// 站点循环：事件驱动（媒体事件/全屏/可见性/SPA 路由）+ 低频兜底，替代 1.5s 全量轮询。
// 视频暂停/页面隐藏时兜底停表；有未完成的站点工作（落位/章节采集）时用紧凑节拍。
import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  SITE_FALLBACK_MS,
  SITE_SETTLE_MS,
  SiteLoop,
  formatStartupDiagnostic,
  formatWakeDiagnostic,
  type SiteWakeReason,
} from './site-loop'
import { ROUTE_EVENT_NAME } from '../shared/route-events'
import type { TimerApi } from './marks-box'

function fakeTimers(): TimerApi & {
  flushNext(): string
  pending(): { at: number; ms: number }[]
  now: number
} {
  let now = 0
  const jobs: { at: number; ms: number; run: () => void }[] = []
  return {
    get now() {
      return now
    },
    setTimeout(handler, ms) {
      const id = jobs.length + 1
      jobs.push({ at: now + ms, ms, run: handler })
      return id
    },
    clearTimeout(id) {
      const index = Number(id) - 1
      if (jobs[index]) jobs.splice(index, 1)
    },
    setInterval() {
      return 0
    },
    clearInterval() {},
    flushNext() {
      const next = jobs.shift()
      if (!next) return 'none'
      now = next.at
      next.run()
      return `${next.ms}`
    },
    pending() {
      return jobs.map((job) => ({ at: job.at, ms: job.ms }))
    },
  }
}

interface Harness {
  loop: SiteLoop
  timers: ReturnType<typeof fakeTimers>
  wake: ReturnType<typeof vi.fn>
  paused: { value: boolean }
  hidden: { value: boolean }
}

function makeHarness(overrides: {
  pending?: () => boolean
  paused?: boolean
  hidden?: boolean
} = {}): Harness {
  const timers = fakeTimers()
  const wake = vi.fn<(reason: SiteWakeReason) => void>()
  const paused = { value: overrides.paused ?? false }
  const hidden = { value: overrides.hidden ?? false }
  const loop = new SiteLoop({
    timers,
    doc: document,
    win: window,
    video: () => ({ paused: paused.value }),
    onWake: wake,
    pending: overrides.pending,
  })
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden.value })
  return { loop, timers, wake, paused, hidden }
}

beforeEach(() => {
  document.body.innerHTML = ''
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => false })
})

describe('SiteLoop', () => {
  it('start 立即唤醒一次，并按兜底节拍（8s）安排下一次；触发后重复安排', () => {
    const harness = makeHarness()
    harness.loop.start()
    expect(harness.wake).toHaveBeenLastCalledWith('start')
    expect(harness.timers.pending()).toEqual([{ at: SITE_FALLBACK_MS, ms: SITE_FALLBACK_MS }])

    expect(harness.timers.flushNext()).toBe(String(SITE_FALLBACK_MS))
    expect(harness.wake).toHaveBeenLastCalledWith('fallback')
    expect(harness.timers.pending()).toHaveLength(1)
    harness.loop.stop()
  })

  it('媒体事件/全屏/可见性事件即时唤醒并重置兜底计时（不叠加定时器）', () => {
    const harness = makeHarness()
    harness.loop.start()
    document.dispatchEvent(new Event('loadedmetadata'))
    document.dispatchEvent(new Event('durationchange'))
    document.dispatchEvent(new Event('play'))
    document.dispatchEvent(new Event('fullscreenchange'))
    document.dispatchEvent(new Event('visibilitychange'))
    const reasons = harness.wake.mock.calls.map((call) => call[0])
    expect(reasons).toEqual([
      'start',
      'loadedmetadata',
      'durationchange',
      'play',
      'fullscreenchange',
      'visibilitychange',
    ])
    expect(harness.timers.pending()).toHaveLength(1) // 始终只有一个兜底定时器
    harness.loop.stop()
  })

  it('SPA 路由事件（主世界 history patch 广播）即时唤醒', () => {
    const harness = makeHarness()
    harness.loop.start()
    window.dispatchEvent(new Event(ROUTE_EVENT_NAME))
    expect(harness.wake).toHaveBeenLastCalledWith('route')
    harness.loop.stop()
  })

  it('视频暂停：兜底停表（不再安排定时器）；play 事件恢复', () => {
    const harness = makeHarness()
    harness.loop.start()
    harness.paused.value = true
    document.dispatchEvent(new Event('pause'))
    expect(harness.wake).toHaveBeenLastCalledWith('pause')
    expect(harness.timers.pending()).toHaveLength(0) // 暂停 = 停表

    harness.paused.value = false
    document.dispatchEvent(new Event('play'))
    expect(harness.timers.pending()).toHaveLength(1)
    harness.loop.stop()
  })

  it('页面隐藏：停表；回到前台（visible）立即唤醒并恢复兜底', () => {
    const harness = makeHarness()
    harness.loop.start()
    harness.hidden.value = true
    document.dispatchEvent(new Event('visibilitychange'))
    expect(harness.wake).toHaveBeenLastCalledWith('visibilitychange')
    expect(harness.timers.pending()).toHaveLength(0)

    harness.hidden.value = false
    document.dispatchEvent(new Event('visibilitychange'))
    expect(harness.timers.pending()).toHaveLength(1)
    harness.loop.stop()
  })

  it('有未完成工作时用紧凑节拍（settle 1.5s），工作完成后回到 8s 兜底', () => {
    let pending = true
    const harness = makeHarness({ pending: () => pending })
    harness.loop.start()
    expect(harness.timers.pending()).toEqual([{ at: SITE_SETTLE_MS, ms: SITE_SETTLE_MS }])

    expect(harness.timers.flushNext()).toBe(String(SITE_SETTLE_MS))
    expect(harness.wake).toHaveBeenLastCalledWith('settle')
    pending = false
    // 工作完成后的下一次唤醒（任意事件）把节拍退回空闲兜底。
    document.dispatchEvent(new Event('loadedmetadata'))
    expect(harness.timers.pending()).toEqual([{ at: SITE_SETTLE_MS + SITE_FALLBACK_MS, ms: SITE_FALLBACK_MS }])
    harness.loop.stop()
  })

  it('启动时视频已暂停但有未完成工作：仍按紧凑节拍推进（面板落位不能卡住）', () => {
    const harness = makeHarness({ paused: true, pending: () => true })
    harness.loop.start()
    expect(harness.timers.pending()).toHaveLength(1)
    harness.loop.stop()
  })

  it('stop 后事件不再唤醒、定时器清空（特性关闭/页面离开）', () => {
    const harness = makeHarness()
    harness.loop.start()
    harness.loop.stop()
    const before = harness.wake.mock.calls.length
    document.dispatchEvent(new Event('loadedmetadata'))
    expect(harness.wake.mock.calls.length).toBe(before)
    expect(harness.timers.pending()).toHaveLength(0)
  })

  it('统计唤醒次数与来源（诊断输出/前后对比用）', () => {
    const harness = makeHarness()
    harness.loop.start()
    document.dispatchEvent(new Event('loadedmetadata'))
    document.dispatchEvent(new Event('loadedmetadata'))
    const stats = harness.loop.stats()
    expect(stats.total).toBe(3)
    expect(stats.byReason.start).toBe(1)
    expect(stats.byReason.loadedmetadata).toBe(2)
    harness.loop.stop()
  })

  it('onWake 抛错不打断循环（站点检查异常隔离）', () => {
    const timers = fakeTimers()
    const loop = new SiteLoop({
      timers,
      doc: document,
      win: window,
      video: () => ({ paused: false }),
      onWake: () => {
        throw new Error('boom')
      },
    })
    expect(() => loop.start()).not.toThrow()
    expect(timers.pending()).toHaveLength(1)
    loop.stop()
  })
})

describe('诊断文案（启动耗时 / 周期唤醒计数）', () => {
  it('启动耗时文案含毫秒数且带统一前缀，取整不出现小数', () => {
    const text = formatStartupDiagnostic(123.6)
    expect(text).toContain('[bili-helper]')
    expect(text).toContain('124ms')
    expect(text).toContain('事件驱动 + 8s 兜底')
  })

  it('唤醒计数文案包含完整统计（总数/分因/停表态），便于真机前后对比', () => {
    const text = formatWakeDiagnostic({
      total: 7,
      byReason: {
        start: 1,
        settle: 0,
        fallback: 2,
        loadedmetadata: 1,
        durationchange: 0,
        play: 1,
        pause: 1,
        visibilitychange: 0,
        fullscreenchange: 0,
        route: 1,
      },
      paused: false,
    })
    expect(text).toContain('唤醒计数')
    expect(text).toContain('"total":7')
    expect(text).toContain('"fallback":2')
    expect(text).toContain('"paused":false')
  })

  it('负耗时（时钟回拨）按 0 处理，不打印负数', () => {
    expect(formatStartupDiagnostic(-5)).toContain('0ms')
  })
})
