// @vitest-environment happy-dom
// 原生进度条标记注入测试：注入/重注入/dispose 零残留、渲染几何、回退标志、悬停提示。
// 覆盖：命中区（±6px 点击段起点，不吞原生拖拽）、按 key 增量渲染、事件驱动重注入、
// 悬停 rAF 合并 + bar rect 缓存（与原生控制层同源的显隐门）。
import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  resolveNativeBar,
  NativeMarksInjector,
  type NativeMarksInjectorDeps,
} from './native-marks'
import { ui } from './ui-state'
import type { AdMarkState, ChapterMarkState } from './ui-state'
import type { TimerApi } from './marks-box'

/** 手动驱动的水钟（悬停保活/兜底重注入用）；记录 interval 调用以断言不再有心跳。 */
function fakeTimers(): TimerApi & {
  flush(ms: number): void
  /** 未触发的 timeout 数（兜底定时器）。 */
  pending(): number
  intervals: number
  timeouts: number
  now: number
} {
  let now = 0
  const jobs: { at: number; run: () => void }[] = []
  const timers: TimerApi & {
    flush(ms: number): void
    pending(): number
    intervals: number
    timeouts: number
    now: number
  } = {
    intervals: 0,
    timeouts: 0,
    get now() {
      return now
    },
    setTimeout(handler, ms) {
      timers.timeouts += 1
      const id = jobs.length + 1
      jobs.push({ at: now + ms, run: handler })
      return id
    },
    clearTimeout(id) {
      const index = Number(id) - 1
      if (jobs[index]) jobs.splice(index, 1)
    },
    setInterval(handler) {
      timers.intervals += 1
      const id = 10_000 + jobs.length
      jobs.push({ at: Number.POSITIVE_INFINITY, run: handler })
      return id
    },
    clearInterval() {},
    flush(ms) {
      now += ms
      for (const job of [...jobs]) {
        if (job.at <= now) {
          job.run()
          jobs.splice(jobs.indexOf(job), 1)
        }
      }
    },
    pending() {
      return jobs.filter((job) => Number.isFinite(job.at)).length
    },
  }
  return timers
}

/** 手动 rAF：悬停 mousemove 合并到一帧一次（测试里显式 flushFrame）。 */
function manualFrames() {
  const callbacks: (() => void)[] = []
  return {
    pending: () => callbacks.length,
    requestFrame: (cb: () => void) => {
      callbacks.push(cb)
      return callbacks.length
    },
    cancelFrame: () => {
      callbacks.length = 0
    },
    flushFrame: () => {
      const pending = callbacks.splice(0)
      for (const cb of pending) cb()
    },
  }
}

const AD: AdMarkState = {
  key: 'ad:1',
  start: 180,
  leftPct: 20,
  widthPct: 10,
  productName: '某麦片',
  range: '03:00-04:00',
  done: false,
}
const CHAPTER: ChapterMarkState = {
  key: 'official:60',
  leftPct: 60,
  start: 60,
  label: '高潮',
  timeText: '01:00',
  source: 'official',
}

/** 原生条结构（探针实测：bar > schedule-wrap + point-wrap + thumb…）。 */
function nativeBar(): { bar: HTMLElement; wrap: HTMLElement; pointWrap: HTMLElement } {
  const bar = document.createElement('div')
  bar.className = 'bpx-player-progress'
  const wrap = document.createElement('div')
  wrap.className = 'bpx-player-progress-schedule-wrap'
  const pointWrap = document.createElement('div')
  pointWrap.className = 'bpx-player-progress-point-wrap'
  bar.append(wrap, pointWrap)
  return { bar, wrap, pointWrap }
}

const video = document.createElement('video')
let playerContainer: HTMLElement

interface MakeOptions {
  frames?: ReturnType<typeof manualFrames>
  seek?: ReturnType<typeof vi.fn<(seconds: number) => void>>
  isBarVisible?: () => boolean
  isDocumentHidden?: () => boolean
}

function makeInjector(overrides: MakeOptions = {}) {
  const timers = fakeTimers()
  const frames = overrides.frames ?? manualFrames()
  const seek = overrides.seek ?? vi.fn<(seconds: number) => void>()
  const injector = new NativeMarksInjector({
    timers,
    player: {
      findPlayerContainer: () => playerContainer,
      findProgressElement: () => null,
    },
    getVideo: () => video,
    getMarks: () => ui.marks,
    getChapters: () => ui.chapterMarks,
    getDark: () => ui.dark,
    seek,
    requestFrame: frames.requestFrame,
    cancelFrame: frames.cancelFrame,
    isBarVisible: () => true,
    isDocumentHidden: () => false,
    ...overrides,
  })
  return { injector, timers, frames, seek }
}

beforeEach(() => {
  document.body.innerHTML = ''
  document.head.innerHTML = ''
  ui.marks = []
  ui.chapterMarks = []
  ui.nativeMarksActive = false
  ui.barHover = { active: false, left: 0, bottom: 0, chapter: null, ad: null }
  playerContainer = document.createElement('div')
  playerContainer.className = 'bpx-player-container'
  document.body.append(playerContainer)
})

describe('resolveNativeBar', () => {
  it('容器里直接命中整条；条内候选一律归一到整条；孤儿填充上溯到父层', () => {
    const { bar } = nativeBar()
    const wrapper = document.createElement('div')
    wrapper.append(bar)
    expect(resolveNativeBar(null, wrapper)).toBe(bar)
    const schedule = document.createElement('div')
    schedule.className = 'bpx-player-progress-schedule'
    const current = document.createElement('div')
    current.className = 'bpx-player-progress-schedule-current'
    schedule.append(current)
    bar.append(schedule)
    // 条内的轨道/填充候选：注入宿主都是整条（geometry 稳定、不随播放生长）。
    expect(resolveNativeBar(current, null)).toBe(bar)
    expect(resolveNativeBar(schedule, null)).toBe(bar)
    expect(resolveNativeBar(bar, null)).toBe(bar)
    // 不在整条内的孤儿填充（异常 DOM）：退而求其次用父层承载。
    const orphan = document.createElement('div')
    const orphanFill = document.createElement('div')
    orphanFill.className = 'bpx-player-progress-schedule-current'
    orphan.append(orphanFill)
    expect(resolveNativeBar(orphanFill, null)).toBe(orphan)
    // 无关元素：不猜，返回 null 走回退形态。
    expect(resolveNativeBar(document.createElement('div'), null)).toBeNull()
  })
})

describe('NativeMarksInjector 注入与生命周期', () => {
  it('有标记时注入容器与样式：广告底段 + 章节刻度按百分比落位，插在 B 站标记层之前', () => {
    const { bar, pointWrap } = nativeBar()
    playerContainer.append(bar)
    ui.marks = [AD]
    ui.chapterMarks = [CHAPTER]
    const { injector } = makeInjector()
    injector.sync()

    const container = bar.querySelector('.bhx-marks')
    expect(container).not.toBeNull()
    // 紧贴在 B 站官方标记层（point-wrap）之前：官方标记绘制在本扩展标记之上。
    expect(container!.nextElementSibling).toBe(pointWrap)
    const ad = container!.querySelector('.bhx-ad') as HTMLElement
    expect(ad.style.left).toBe('20%')
    expect(ad.style.width).toBe('10%')
    const tick = container!.querySelector('.bhx-tick') as HTMLElement
    expect(tick.style.left).toBe('60%')
    expect(ui.nativeMarksActive).toBe(true)
    expect(document.getElementById('bili-helper-native-marks-style')).not.toBeNull()
    injector.dispose()
  })

  it('亮暗属性随 ui.dark 切换（data-bhx-dark）', () => {
    const { bar } = nativeBar()
    playerContainer.append(bar)
    ui.marks = [AD]
    const { injector } = makeInjector()
    ui.dark = false
    injector.sync()
    expect(bar.querySelector('.bhx-marks')?.hasAttribute('data-bhx-dark')).toBe(false)
    ui.dark = true
    injector.sync()
    expect(bar.querySelector('.bhx-marks')?.hasAttribute('data-bhx-dark')).toBe(true)
    injector.dispose()
  })

  it('标记清空 → 摘除注入，零残留，回退标志复位', () => {
    const { bar } = nativeBar()
    playerContainer.append(bar)
    ui.marks = [AD]
    const { injector } = makeInjector()
    injector.sync()
    expect(bar.querySelector('.bhx-marks')).not.toBeNull()
    ui.marks = []
    ui.chapterMarks = []
    injector.sync()
    expect(bar.querySelector('.bhx-marks')).toBeNull()
    expect(document.getElementById('bili-helper-native-marks-style')).toBeNull()
    expect(ui.nativeMarksActive).toBe(false)
    injector.dispose()
  })

  it('B 站重建进度条（旧条被移除）→ 事件唤醒即时重注入（无需等兜底）', () => {
    const { bar } = nativeBar()
    playerContainer.append(bar)
    ui.marks = [AD]
    const { injector } = makeInjector()
    injector.start()
    expect(bar.querySelector('.bhx-marks')).not.toBeNull()

    const replacement = nativeBar()
    playerContainer.append(replacement.bar)
    bar.remove()
    injector.wake() // 主世界路由事件/loadedmetadata 等事件拍
    expect(replacement.bar.querySelector('.bhx-marks')).not.toBeNull()
    expect(ui.nativeMarksActive).toBe(true)
    injector.dispose()
  })

  it('不是 1s 心跳：start 只安排一个 8s 兜底定时器，且不建 interval', () => {
    ui.marks = [AD]
    const { injector, timers } = makeInjector()
    injector.start()
    expect(timers.intervals).toBe(0)
    expect(timers.pending()).toBe(1)
    injector.dispose()
  })

  it('B 站慢挂载：兜底定时器到点后发现进度条出现 → 注入成功（保留一次性回退日志语义）', () => {
    ui.marks = [AD]
    const { injector, timers } = makeInjector()
    injector.start() // 此刻没有进度条
    expect(ui.nativeMarksActive).toBe(false)
    const { bar } = nativeBar()
    playerContainer.append(bar)
    timers.flush(8_000)
    expect(bar.querySelector('.bhx-marks')).not.toBeNull()
    expect(ui.nativeMarksActive).toBe(true)
    injector.dispose()
  })

  it('找不到原生条 → 不注入、nativeMarksActive=false（Shadow 层回退接管），且只打一次回退日志', () => {
    ui.marks = [AD]
    const infoSpy = vi.spyOn(console, 'info').mockImplementation(() => {})
    try {
      const { injector } = makeInjector()
      injector.sync()
      injector.sync() // 重复失败：日志只此一次。
      expect(document.querySelector('.bhx-marks')).toBeNull()
      expect(ui.nativeMarksActive).toBe(false)
      const fallbackLogs = infoSpy.mock.calls
        .map((args) => args.join(' '))
        .filter((text) => text.includes('回退浮层标记形态'))
      expect(fallbackLogs).toHaveLength(1)
      injector.dispose()
    } finally {
      infoSpy.mockRestore()
    }
  })

  it('注入节点被 B 站移除：MutationObserver 在同一微任务内重注入', async () => {
    const { bar } = nativeBar()
    playerContainer.append(bar)
    ui.marks = [AD]
    const { injector } = makeInjector()
    injector.sync()
    const container = bar.querySelector('.bhx-marks') as HTMLElement
    container.remove() // 模拟 B 站清理未知子节点
    await Promise.resolve()
    await Promise.resolve()
    expect(bar.querySelector('.bhx-marks')).not.toBeNull()
    expect(bar.querySelector('.bhx-marks')).not.toBe(container)
    injector.dispose()
  })

  it('页面隐藏时兜底停表；可见唤醒后恢复', () => {
    let hidden = true
    ui.marks = [AD]
    const { injector, timers } = makeInjector({ isDocumentHidden: () => hidden })
    injector.start()
    expect(timers.pending()).toBe(0) // 隐藏：不排兜底
    hidden = false
    injector.wake()
    expect(timers.pending()).toBe(1)
    injector.dispose()
  })

  it('dispose 后无任何注入残留（含观察器/监听/定时器）', () => {
    const { bar } = nativeBar()
    playerContainer.append(bar)
    ui.marks = [AD]
    ui.chapterMarks = [CHAPTER]
    const { injector, timers } = makeInjector()
    injector.start()
    injector.dispose()
    expect(bar.querySelector('.bhx-marks')).toBeNull()
    expect(document.getElementById('bili-helper-native-marks-style')).toBeNull()
    expect(ui.nativeMarksActive).toBe(false)
    expect(timers.pending()).toBe(0)
  })
})

describe('命中区（点击段起点，不吞原生拖拽）', () => {
  function hitTestSetup() {
    const { bar } = nativeBar()
    playerContainer.append(bar)
    ui.marks = [AD]
    ui.chapterMarks = [CHAPTER]
    const harness = makeInjector()
    harness.injector.start()
    const container = bar.querySelector('.bhx-marks') as HTMLElement
    return { bar, container, ...harness }
  }

  it('章节刻度 ±6px 命中区：落位/宽度符合，点击 seek 到章节起点且不冒泡给原生条二次 seek', () => {
    const { bar, container, seek, injector } = hitTestSetup()
    const hit = container.querySelector('.bhx-hit-chapter') as HTMLElement
    expect(hit).not.toBeNull()
    expect(hit.style.left).toBe('calc(60% - 6px)')
    expect(hit.style.width).toBe('12px')
    // 命中区在原生条内部：阻止 click 冒泡，避免 B 站自己的 handler 按指针位置再 seek 一次。
    const nativeClick = vi.fn()
    bar.addEventListener('click', nativeClick)
    hit.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    expect(seek).toHaveBeenCalledWith(60)
    expect(nativeClick).not.toHaveBeenCalled()
    injector.dispose()
  })

  it('广告段命中区：段范围 ±6px，点击 seek 到段起点', () => {
    const { container, seek, injector } = hitTestSetup()
    const hit = container.querySelector('.bhx-hit-ad') as HTMLElement
    expect(hit.style.left).toBe('calc(20% - 6px)')
    expect(hit.style.width).toBe('calc(10% + 12px)')
    hit.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    expect(seek).toHaveBeenCalledWith(180)
    injector.dispose()
  })

  it('从命中区按下拖拽（mouseup/click 落在别处）不触发跳转——原生拖拽不被吞', () => {
    const { bar, container, seek, injector } = hitTestSetup()
    const hit = container.querySelector('.bhx-hit-chapter') as HTMLElement
    hit.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, clientX: 540 }))
    // 拖拽结束点不在命中区：click 目标是进度条而不是命中元素（原生拖拽语义）。
    bar.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, clientX: 700 }))
    bar.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 700 }))
    expect(seek).not.toHaveBeenCalled()
    injector.dispose()
  })

  it('命中区视觉不变：透明、不占视觉层（无背景/边框）', () => {
    const { container, injector } = hitTestSetup()
    const hit = container.querySelector('.bhx-hit-chapter') as HTMLElement
    expect(hit.style.background).toBe('transparent')
    expect(hit.style.border).toContain('none')
    injector.dispose()
  })

  it('命中区随增量渲染更新（段起点/几何变化不重建节点）', () => {
    const { container, seek, injector } = hitTestSetup()
    const hit = container.querySelector('.bhx-hit-ad') as HTMLElement
    ui.marks = [{ ...AD, start: 200, leftPct: 25, widthPct: 5 }]
    injector.sync()
    const next = container.querySelector('.bhx-hit-ad') as HTMLElement
    expect(next).toBe(hit)
    expect(hit.style.left).toBe('calc(25% - 6px)')
    hit.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    expect(seek).toHaveBeenCalledWith(200)
    injector.dispose()
  })
})

describe('增量渲染', () => {
  it('数据变化只更新既有节点（left/width/class），不清空重建', () => {
    const { bar } = nativeBar()
    playerContainer.append(bar)
    ui.marks = [AD]
    ui.chapterMarks = [CHAPTER]
    const { injector } = makeInjector()
    injector.sync()
    const container = bar.querySelector('.bhx-marks') as HTMLElement
    const ad = container.querySelector('.bhx-ad') as HTMLElement
    const tick = container.querySelector('.bhx-tick') as HTMLElement
    const childCount = container.children.length

    ui.marks = [{ ...AD, leftPct: 30, widthPct: 12, done: true }]
    injector.sync()
    expect(container).toBe(bar.querySelector('.bhx-marks'))
    expect(container.querySelector('.bhx-ad')).toBe(ad)
    expect(container.querySelector('.bhx-tick')).toBe(tick)
    expect(ad.style.left).toBe('30%')
    expect(ad.style.width).toBe('12%')
    expect(ad.className).toBe('bhx-ad done')
    expect(container.children.length).toBe(childCount)
    injector.dispose()
  })

  it('新增/移除标记按 key 增删（保序容器内节点身份不变）', () => {
    const { bar } = nativeBar()
    playerContainer.append(bar)
    ui.marks = [AD]
    const { injector } = makeInjector()
    injector.sync()
    const container = bar.querySelector('.bhx-marks') as HTMLElement
    const first = container.querySelector('.bhx-ad') as HTMLElement
    const second: AdMarkState = { ...AD, key: 'ad:2', leftPct: 60, widthPct: 5 }
    ui.marks = [AD, second]
    injector.sync()
    expect(container.querySelectorAll('.bhx-ad')).toHaveLength(2)
    expect(container.querySelector('[data-key="ad:1"]')).toBe(first)
    ui.marks = [second]
    injector.sync()
    expect(container.querySelector('[data-key="ad:1"]')).toBeNull()
    expect(container.querySelectorAll('.bhx-ad')).toHaveLength(1)
    injector.dispose()
  })
})

describe('悬停提示', () => {
  function stubRects(bar: HTMLElement, width = 900): ReturnType<typeof vi.fn> {
    playerContainer.getBoundingClientRect = () =>
      ({ left: 0, top: 0, width, height: 600, right: width, bottom: 600 }) as DOMRect
    const rectSpy = vi.fn(
      () => ({ left: 0, top: 580, width, height: 4, right: width, bottom: 584 }) as DOMRect,
    )
    bar.getBoundingClientRect = rectSpy
    return rectSpy
  }

  it('mousemove 合并到一帧一次：同一帧内多次移动只处理最后一次', () => {
    const { bar } = nativeBar()
    playerContainer.append(bar)
    stubRects(bar)
    ui.marks = [AD]
    const { injector, frames } = makeInjector()
    injector.sync()
    bar.dispatchEvent(new MouseEvent('mousemove', { clientX: 900 * 0.1, clientY: 582 }))
    bar.dispatchEvent(new MouseEvent('mousemove', { clientX: 900 * 0.2, clientY: 582 }))
    bar.dispatchEvent(new MouseEvent('mousemove', { clientX: 900 * 0.25, clientY: 582 }))
    expect(ui.barHover.active).toBe(false) // 帧未到：不 emit
    frames.flushFrame()
    expect(ui.barHover.active).toBe(true)
    expect(ui.barHover.ad?.key).toBe('ad:1')
    expect(ui.barHover.left).toBe(Math.round(900 * 0.25))
    injector.dispose()
  })

  it('bar rect 缓存：连续帧只读一次；scroll/resize 失效后重读', () => {
    const { bar } = nativeBar()
    playerContainer.append(bar)
    const rectSpy = stubRects(bar)
    ui.marks = [AD]
    const { injector, frames } = makeInjector()
    injector.sync()
    bar.dispatchEvent(new MouseEvent('mousemove', { clientX: 900 * 0.25, clientY: 582 }))
    frames.flushFrame()
    expect(rectSpy).toHaveBeenCalledTimes(1)
    bar.dispatchEvent(new MouseEvent('mousemove', { clientX: 900 * 0.26, clientY: 582 }))
    frames.flushFrame()
    expect(rectSpy).toHaveBeenCalledTimes(1) // 缓存命中

    window.dispatchEvent(new Event('resize'))
    bar.dispatchEvent(new MouseEvent('mousemove', { clientX: 900 * 0.27, clientY: 582 }))
    frames.flushFrame()
    expect(rectSpy).toHaveBeenCalledTimes(2) // 失效后重读
    injector.dispose()
  })

  it('控制层不可见（isBarVisible=false）时不提示；可见后恢复', () => {
    const { bar } = nativeBar()
    playerContainer.append(bar)
    stubRects(bar)
    ui.marks = [AD]
    let visible = false
    const { injector, frames } = makeInjector({ isBarVisible: () => visible })
    injector.sync()
    bar.dispatchEvent(new MouseEvent('mousemove', { clientX: 900 * 0.25, clientY: 582 }))
    frames.flushFrame()
    expect(ui.barHover.active).toBe(false)
    visible = true
    bar.dispatchEvent(new MouseEvent('mousemove', { clientX: 900 * 0.25, clientY: 582 }))
    frames.flushFrame()
    expect(ui.barHover.active).toBe(true)
    injector.dispose()
  })

  it('控制层淡出（事件驱动同步）时立即收起提示', () => {
    const { bar } = nativeBar()
    playerContainer.append(bar)
    stubRects(bar)
    ui.marks = [AD]
    let visible = true
    const { injector, frames } = makeInjector({ isBarVisible: () => visible })
    injector.sync()
    bar.dispatchEvent(new MouseEvent('mousemove', { clientX: 900 * 0.25, clientY: 582 }))
    frames.flushFrame()
    expect(ui.barHover.active).toBe(true)
    visible = false
    injector.syncHoverVisibility()
    expect(ui.barHover.active).toBe(false)
    injector.dispose()
  })

  it('控制层淡出（class/style 变化触发，指针静止）时立即收起提示', async () => {
    const { bar } = nativeBar()
    playerContainer.append(bar)
    stubRects(bar)
    ui.marks = [AD]
    let visible = true
    const { injector, frames } = makeInjector({ isBarVisible: () => visible })
    injector.sync()
    bar.dispatchEvent(new MouseEvent('mousemove', { clientX: 900 * 0.25, clientY: 582 }))
    frames.flushFrame()
    expect(ui.barHover.active).toBe(true)
    // 指针不动、也没有任何站点事件：控制层只是被切了显隐 class（B 站原生行为）。
    visible = false
    playerContainer.classList.add('bpx-player-controls-hidden')
    await Promise.resolve()
    await Promise.resolve()
    expect(ui.barHover.active).toBe(false)
    injector.dispose()
  })

  it('原生预览可见时提示卡落在预览之上（按 computed display 判定，不信 hidden class）', () => {
    const { bar } = nativeBar()
    playerContainer.append(bar)
    stubRects(bar)
    ui.marks = [AD]
    const preview = document.createElement('div')
    preview.className = 'bpx-player-progress-preview hidden'
    preview.style.display = 'block'
    preview.getBoundingClientRect = () =>
      ({ left: 0, top: 400, width: 160, height: 90, right: 160, bottom: 490 }) as DOMRect
    const popup = document.createElement('div')
    popup.className = 'bpx-player-progress-popup'
    popup.style.display = 'none'
    popup.append(preview)
    bar.append(popup)
    const { injector, frames } = makeInjector()
    injector.sync()

    // popup display:none：预览不可见 → 提示贴着条上方（600-580+0+10）。
    bar.dispatchEvent(new MouseEvent('mousemove', { clientX: 900 * 0.25, clientY: 582 }))
    frames.flushFrame()
    expect(ui.barHover.bottom).toBe(30)

    // popup display:block：把 90px 预览高度让进 bottom（600-580+90+10）。
    popup.style.display = 'block'
    bar.dispatchEvent(new MouseEvent('mousemove', { clientX: 900 * 0.25, clientY: 582 }))
    frames.flushFrame()
    expect(ui.barHover.bottom).toBe(120)
    injector.dispose()
  })

  it('悬停广告段 → 提示带商品名与「不是广告」入口', () => {
    const { bar } = nativeBar()
    playerContainer.append(bar)
    stubRects(bar)
    ui.marks = [AD]
    const { injector, frames } = makeInjector()
    injector.sync()
    bar.dispatchEvent(new MouseEvent('mousemove', { clientX: 900 * 0.25, clientY: 582 }))
    frames.flushFrame()
    expect(ui.barHover.active).toBe(true)
    expect(ui.barHover.ad?.key).toBe('ad:1')
    expect(ui.barHover.chapter).toBeNull()
    expect(ui.barHover.left).toBe(Math.round(900 * 0.25))
    injector.endHover()
    expect(ui.barHover.active).toBe(false)
    injector.dispose()
  })

  it('悬停章节刻度附近 → 提示章节；远离两者不提示', () => {
    const { bar } = nativeBar()
    playerContainer.append(bar)
    stubRects(bar)
    ui.chapterMarks = [CHAPTER]
    const { injector, frames } = makeInjector()
    injector.sync()
    // 60% 处 ±8px 容差内。
    bar.dispatchEvent(new MouseEvent('mousemove', { clientX: 900 * 0.6 + 6, clientY: 582 }))
    frames.flushFrame()
    expect(ui.barHover.active).toBe(true)
    expect(ui.barHover.chapter?.key).toBe('official:60')
    // 远离章节与广告：提示收起。
    bar.dispatchEvent(new MouseEvent('mousemove', { clientX: 900 * 0.45, clientY: 582 }))
    frames.flushFrame()
    expect(ui.barHover.active).toBe(false)
    injector.dispose()
  })

  it('指针离开进度条 → 保活期内不闪没，到期收起', () => {
    const { bar } = nativeBar()
    playerContainer.append(bar)
    stubRects(bar)
    ui.marks = [AD]
    const { injector, frames, timers } = makeInjector()
    injector.sync()
    bar.dispatchEvent(new MouseEvent('mousemove', { clientX: 900 * 0.25, clientY: 582 }))
    frames.flushFrame()
    expect(ui.barHover.active).toBe(true)
    bar.dispatchEvent(new MouseEvent('mouseleave'))
    injector.keepHover() // 指针进入提示卡：取消隐藏。
    timers.flush(1_000)
    expect(ui.barHover.active).toBe(true)
    injector.endHover() // 指针离开提示卡：立即收起。
    expect(ui.barHover.active).toBe(false)
    injector.dispose()
  })

  it('同位置重复 mousemove 不重复写提示态（渲染节流）', () => {
    const { bar } = nativeBar()
    playerContainer.append(bar)
    stubRects(bar)
    ui.marks = [AD]
    const { injector, frames } = makeInjector()
    injector.sync()
    const event = () => new MouseEvent('mousemove', { clientX: 900 * 0.25, clientY: 582 })
    bar.dispatchEvent(event())
    frames.flushFrame()
    const first = { ...ui.barHover }
    bar.dispatchEvent(event())
    frames.flushFrame()
    frames.flushFrame()
    expect(ui.barHover).toEqual(first)
    injector.dispose()
  })
})
