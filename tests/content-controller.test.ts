// @vitest-environment happy-dom
// 广告跳过状态机执行级测试：假 video 元素推进到 ad.start−3 断言横幅出现，
// 归零自动 seek 到 ad.end，跳过按「实际节省秒数」写入统计；
// 总开关/页内开关 gate 全部跳转逻辑；SPA 换 bvid 整体复位并重跑管线。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AdSkipController } from '../modules/content/ad-skip-controller'
import type { AdSkipControllerDeps } from '../modules/content/ad-skip-controller'
import { ui } from '../modules/content/ui-state'
import { DEFAULT_SETTINGS } from '../modules/settings'
import type { AiSettings } from '../modules/settings'
import type { AdSegment, DetectAdsResult, SummarySegment } from '../modules/ai/port'
import type { AdFeedback } from '../modules/content/ad-feedback'
import { SUMMARY_AD_CONFIDENCE } from '../modules/content/summary-ads'

const AD: AdSegment = { start: 100, end: 130, product_name: '某降噪耳机', ad_content: '', confidence: 0.9 }

function makeVideo(): HTMLVideoElement {
  return document.createElement('video')
}

/** happy-dom 的 rect 全是 0：测试里按元素逐个打桩。 */
function stubRect(
  el: Element,
  r: { left: number; top: number; width: number; height: number },
): void {
  vi.spyOn(el, 'getBoundingClientRect').mockReturnValue({
    left: r.left,
    top: r.top,
    width: r.width,
    height: r.height,
    right: r.left + r.width,
    bottom: r.top + r.height,
    x: r.left,
    y: r.top,
    toJSON: () => ({}),
  } as DOMRect)
}

interface Harness {
  video: HTMLVideoElement
  container: HTMLElement
  recordSkipped: ReturnType<typeof vi.fn>
  detectAds: ReturnType<typeof vi.fn>
  writeFeedback: ReturnType<typeof vi.fn>
  controller: AdSkipController
  setHref: (href: string) => void
}

async function makeHarness(overrides: {
  settings?: Partial<AiSettings>
  ads?: AdSegment[]
  detectResult?: DetectAdsResult
  bar?: HTMLElement | null
  duration?: number
  /** 初始观看进度：默认 30s（跨过 15s 观看门槛，检测立即放行）。 */
  watchedSeconds?: number
  feedback?: AdFeedback | null
} = {}): Promise<Harness> {
  const video = makeVideo()
  video.currentTime = overrides.watchedSeconds ?? 30
  const container = document.createElement('div')
  container.appendChild(video)
  document.body.appendChild(container)

  const settings: AiSettings = {
    ...DEFAULT_SETTINGS,
    apiUrl: 'https://llm.example/v1',
    model: 'm-1',
    apiKey: 'k-1',
    adSkipEnabled: true,
    ...overrides.settings,
  }
  let href = 'https://www.bilibili.com/video/BV1xx411c7mD/'
  const recordSkipped = vi.fn(async () => 30)
  let storedFeedback: AdFeedback | null = overrides.feedback ?? null
  const writeFeedback = vi.fn(async (_bvid: string, feedback: AdFeedback) => {
    storedFeedback = feedback
  })
  const detectAds = vi.fn(
    async (): Promise<DetectAdsResult> =>
      overrides.detectResult ?? {
        ads: overrides.ads ?? [AD],
        source: 'rag',
      },
  )

  const deps: AdSkipControllerDeps = {
    timers: {
      setTimeout: (handler, ms) => setTimeout(handler, ms) as unknown as number,
      clearTimeout: (id) => clearTimeout(id),
      setInterval: (handler, ms) => setInterval(handler, ms) as unknown as number,
      clearInterval: (id) => clearInterval(id),
    },
    now: () => 0,
    player: {
      findVideo: () => video,
      waitForVideo: async () => video,
      findPlayerContainer: () => container,
      findProgressElement: () => overrides.bar ?? null,
    },
    pageHref: () => href,
    isDark: () => false,
    collectVideoMeta: async () => ({
      // 跟随 href：SPA 换视频时 bvid 变化，检测结果缓存按 bvid:cid 区分。
      bvid: href.includes('BV2xx411c7mE') ? 'BV2xx411c7mE' : 'BV1xx411c7mD',
      cid: 1,
      title: '横评',
      duration: overrides.duration ?? 600,
    }),
    collectSubtitles: async () => [],
    collectDanmaku: async () => [{ time: 500, text: '恰饭' }],
    readSettings: async () => settings,
    createBackend: (_s, _hooks) => ({ detectAds }),
    recordSkipped,
    openOptions: vi.fn(),
    readFeedback: async () => storedFeedback,
    writeFeedback,
  }
  const controller = new AdSkipController(deps)
  return {
    video,
    container,
    recordSkipped,
    detectAds,
    writeFeedback,
    controller,
    setHref: (next) => (href = next),
  }
}

/** 把挂起微任务全部结算（runPipeline 等 async 链不带定时器时足够）。 */
async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 20; i += 1) await Promise.resolve()
}

beforeEach(() => {
  vi.useFakeTimers()
  ui.banner.visible = false
  ui.chip.visible = false
  ui.vectorHint.visible = false
  ui.marks = []
  ui.marksBox = { visible: false, left: 0, top: 0, width: 0 }
  ui.ads = []
  ui.dark = false
  ui.marking = { active: false, start: 0, startText: '' }
  ui.summarySegments = []
  ui.chapterMarks = []
})

afterEach(() => {
  vi.useRealTimers()
  document.body.innerHTML = ''
})

describe('AdSkipController 状态机', () => {
  it('推进到 ad.start−3：横幅出现带倒计时；归零自动 seek 到 ad.end；统计按实际节省记账', async () => {
    const { video, controller, recordSkipped, detectAds } = await makeHarness()
    await controller.start()
    expect(detectAds).toHaveBeenCalledWith(
      expect.objectContaining({ strategy: 'smart', danmaku: [{ time: 500, text: '恰饭' }] }),
    )
    // 生产侧唯一写入点：检测结果镜像进 ui.ads（AI 面板合并打标的数据源）。
    expect(ui.ads).toEqual([AD])

    // 播放到 ad.start−3 秒：提示条出现，倒计时 3 起步。
    video.currentTime = 96.5
    controller.onTimeUpdate()
    expect(ui.banner.visible).toBe(false) // 还没进窗口
    video.currentTime = 97.2
    controller.onTimeUpdate()
    expect(ui.banner.visible).toBe(true)
    expect(ui.banner.copy).toBe('前方恰饭：某降噪耳机，3 秒后带你跳过～')
    expect(ui.banner.countdown).toBe(3)

    // 起跳瞬间：倒计时归零自动 seek 到段尾并记账（实际节省 = 130 − 100）。
    video.currentTime = 100
    await vi.advanceTimersByTimeAsync(150) // countdown tick → performSkip（seek + 250ms 验证 sleep）
    expect(video.currentTime).toBe(130)
    await vi.advanceTimersByTimeAsync(300) // seek 验证窗口
    await endpoint()
    expect(recordSkipped).toHaveBeenCalledWith('100:130', 30)
    expect(ui.chip.visible).toBe(true)
    expect(ui.chip.text).toBe('今天帮你省了 30 秒')
    expect(ui.banner.visible).toBe(false)
  })

  it('手动拖入段内（剩余 > 2s）：提示条出现并立即跳过，按剩余时长记账', async () => {
    const { video, controller, recordSkipped } = await makeHarness()
    await controller.start()

    video.currentTime = 110 // 段内，剩余 20s
    controller.onTimeUpdate()
    expect(ui.banner.visible).toBe(true)
    expect(ui.banner.countdown).toBeNull() // 手动态：静态环

    await vi.advanceTimersByTimeAsync(400) // MANUAL_BANNER_MS 后跳过
    expect(video.currentTime).toBe(130)
    await vi.advanceTimersByTimeAsync(300)
    await endpoint()
    expect(recordSkipped).toHaveBeenCalledWith('100:130', 20) // 中部拖入不按整段夸大
  })

  it('总开关关闭（storage 同步进来）gate 全部跳转逻辑；重开恢复', async () => {
    const { video, controller, recordSkipped } = await makeHarness()
    await controller.start()

    controller.syncMasterEnabled(false)
    expect(ui.marks).toEqual([])
    expect(ui.ads).toEqual([]) // 总开关关：广告镜像清空（不外露给 AI 面板）
    video.currentTime = 97.5
    controller.onTimeUpdate()
    expect(ui.banner.visible).toBe(false)
    video.currentTime = 110
    controller.onTimeUpdate()
    expect(ui.banner.visible).toBe(false)
    await vi.advanceTimersByTimeAsync(500)
    expect(recordSkipped).not.toHaveBeenCalled()

    controller.syncMasterEnabled(true)
    video.currentTime = 97.5
    controller.onTimeUpdate()
    expect(ui.banner.visible).toBe(true)
  })

  it('页内快开关：非布尔 enabled 回 ok:false；关闭后不弹不跳，重开恢复', async () => {
    const { video, controller, recordSkipped } = await makeHarness()
    await controller.start()

    expect(controller.handleToggleMessage('yes')).toMatchObject({ ok: false })
    expect(
      controller.handleToggleMessage(false),
    ).toMatchObject({ ok: true, state: { pageEnabled: false } })
    expect(ui.ads).toEqual([]) // 页内开关关：广告镜像清空
    video.currentTime = 97.5
    controller.onTimeUpdate()
    expect(ui.banner.visible).toBe(false)
    await vi.advanceTimersByTimeAsync(500)
    expect(recordSkipped).not.toHaveBeenCalled()

    expect(
      controller.handleToggleMessage(true),
    ).toMatchObject({ ok: true, state: { pageEnabled: true } })
    video.currentTime = 97.5
    controller.onTimeUpdate()
    expect(ui.banner.visible).toBe(true)
  })

  it('「这段想看」反悔出口：本段不再打扰', async () => {
    const { video, controller, recordSkipped } = await makeHarness()
    await controller.start()

    video.currentTime = 97.5
    controller.onTimeUpdate()
    expect(ui.banner.visible).toBe(true)
    ui.actions.onStay()
    expect(ui.banner.visible).toBe(false)

    video.currentTime = 101 // 越过起点后：不跳过
    controller.onTimeUpdate()
    await vi.advanceTimersByTimeAsync(500)
    expect(video.currentTime).toBe(101)
    expect(recordSkipped).not.toHaveBeenCalled()
  })

  it('SPA 换视频：bvid 变化复位（清标记/提示/页内反悔状态）并重跑管线', async () => {
    const { video, controller, detectAds, setHref } = await makeHarness()
    await controller.start()
    expect(detectAds).toHaveBeenCalledTimes(1)

    // 旧视频识别到恰饭段：横幅在播，且用户对旧段点了「这段想看」。
    video.currentTime = 97.5
    controller.onTimeUpdate()
    expect(ui.banner.visible).toBe(true)
    ui.actions.onStay()
    expect(ui.banner.visible).toBe(false)

    // SPA 换视频（pushState）：bvid 变化 → 复位并重跑。
    setHref('https://www.bilibili.com/video/BV2xx411c7mE/')
    controller.checkNavigation()
    expect(ui.banner.visible).toBe(false)
    expect(ui.marks).toEqual([])
    expect(ui.ads).toEqual([]) // SPA 复位：旧视频广告清空（不并入新视频时间线）
    await flushMicrotasks()
    expect(detectAds).toHaveBeenCalledTimes(2)
    expect(ui.ads).toEqual([AD]) // 新视频管线重跑后重新镜像

    // 新视频的同一时间点重新可弹（旧页内状态已复位）。
    video.currentTime = 97.5
    controller.onTimeUpdate()
    expect(ui.banner.visible).toBe(true)
  })
})

/** recordSkipped 矢量化结算：微任务 + 一次零延迟 timer。 */
async function endpoint(): Promise<void> {
  await flushMicrotasks()
  await vi.advanceTimersByTimeAsync(0)
}

describe('进度条广告标记数据（几何由站点层负责）', () => {
  const PLAYER = { left: 100, top: 200, width: 800, height: 450 }
  const BAR = { left: 120, top: 600, width: 760, height: 6 }

  async function marksHarness(bar: HTMLElement | null) {
    const harness = await makeHarness({ bar })
    if (bar) harness.container.appendChild(bar)
    stubRect(harness.container, PLAYER)
    if (bar) stubRect(bar, BAR)
    await harness.controller.start()
    return harness
  }

  it('广告标记落位数据：百分比 + 段起点（命中区点击/提示跳转依赖 start 秒）', async () => {
    await marksHarness(document.createElement('div'))
    expect(ui.marks).toHaveLength(1)
    expect(ui.marks[0]).toMatchObject({
      leftPct: (100 / 600) * 100,
      widthPct: (30 / 600) * 100,
      start: 100,
    })
    // 控制器不再写标记盒几何（ui.marksBox 归 Shadow 回退形态的跟踪器）。
    expect(ui.marksBox.visible).toBe(false)
  })

  it('找不到进度条本体：标记数据保留，几何由回退形态跟踪器决定', async () => {
    await marksHarness(null)
    expect(ui.marks).toHaveLength(1)
    expect(ui.marksBox.visible).toBe(false)
  })

  it('低置信段（极速匹配兜底 ≤0.6）：只上进度条标记，不弹横幅不自动跳', async () => {
    const LOW_CONF: AdSegment = { ...AD, confidence: 0.5 }
    const harness = await makeHarness({ ads: [LOW_CONF] })
    await harness.controller.start()

    expect(ui.ads).toEqual([LOW_CONF]) // 面板镜像保留全量（含低置信段）
    harness.video.currentTime = 97.5
    harness.controller.onTimeUpdate()
    expect(ui.banner.visible).toBe(false) // 不弹「带你跳过」横幅
    harness.video.currentTime = 110
    harness.controller.onTimeUpdate()
    expect(ui.banner.visible).toBe(false) // 拖入段内也不接管播放器
    await vi.advanceTimersByTimeAsync(1000)
    expect(harness.video.currentTime).toBe(110) // 没有自动 seek
  })

  it('高置信段（LLM 定界 ≥0.7）照常弹横幅并自动跳过', async () => {
    const harness = await makeHarness() // AD confidence 0.9
    await harness.controller.start()
    harness.video.currentTime = 97.5
    harness.controller.onTimeUpdate()
    expect(ui.banner.visible).toBe(true)
  })

  it('观看门槛：看不够 15 秒不花检测 token；继续观看后周期重试放行', async () => {
    const { video, controller, detectAds } = await makeHarness({ watchedSeconds: 0 })
    await controller.start()
    expect(detectAds).not.toHaveBeenCalled() // 秒退/划走的视频零 token

    video.currentTime = 16
    controller.retryIfNeeded()
    await flushMicrotasks()
    expect(detectAds).toHaveBeenCalledTimes(1)
  })

  it('结果缓存：同视频再次进入命中缓存（0 token），负缓存同样生效', async () => {
    const { controller, detectAds, setHref } = await makeHarness()
    await controller.start()
    await flushMicrotasks()
    expect(detectAds).toHaveBeenCalledTimes(1)
    expect(ui.ads).toEqual([AD])

    // SPA 换到新视频：照常检测（第二次调用）。
    setHref('https://www.bilibili.com/video/BV2xx411c7mE/')
    controller.checkNavigation()
    await flushMicrotasks()
    expect(detectAds).toHaveBeenCalledTimes(2)

    // 再回到旧视频：命中缓存，零检测调用，结果照常镜像。
    setHref('https://www.bilibili.com/video/BV1xx411c7mD/')
    controller.checkNavigation()
    await flushMicrotasks()
    expect(detectAds).toHaveBeenCalledTimes(2)
    expect(ui.ads).toEqual([AD])
    // 开销记录里能看到「缓存命中」这次零成本检测。
    const stored = (await chrome.storage.local.get(null)) as Record<string, unknown>
    const costs = stored.aiDetectCostLog as { path: string }[] | undefined
    expect(costs?.some((entry) => entry.path === 'cache')).toBe(true)
  })

  it('无广告结果也入负缓存：第二次进入同样零检测调用', async () => {
    const { controller, detectAds, setHref } = await makeHarness({ ads: [] })
    await controller.start()
    await flushMicrotasks()
    expect(detectAds).toHaveBeenCalledTimes(1)
    expect(ui.ads).toEqual([])

    setHref('https://www.bilibili.com/video/BV2xx411c7mE/')
    controller.checkNavigation()
    await flushMicrotasks()
    setHref('https://www.bilibili.com/video/BV1xx411c7mD/')
    controller.checkNavigation()
    await flushMicrotasks()
    expect(detectAds).toHaveBeenCalledTimes(2) // 第二次是 BV2 的检测；回到 BV1 走负缓存
    expect(ui.ads).toEqual([])
  })
})

describe('误判纠错闭环', () => {
  const PLAYER = { left: 100, top: 200, width: 800, height: 450 }
  const BAR = { left: 120, top: 600, width: 760, height: 6 }

  it('「这段不是广告」：横幅收起、段从列表剔除并持久化；时间推进不再跳', async () => {
    const writeFeedback = vi.fn(async () => undefined)
    const video = makeVideo()
    video.currentTime = 30
    const container = document.createElement('div')
    container.appendChild(video)
    const bar = document.createElement('div')
    container.appendChild(bar)
    document.body.appendChild(container)
    stubRect(container, PLAYER)
    stubRect(bar, BAR)
    const deps: AdSkipControllerDeps = {
      timers: {
        setTimeout: (h, ms) => setTimeout(h, ms) as unknown as number,
        clearTimeout: (id) => clearTimeout(id),
        setInterval: (h, ms) => setInterval(h, ms) as unknown as number,
        clearInterval: (id) => clearInterval(id),
      },
      now: () => 0,
      player: {
        findVideo: () => video,
        waitForVideo: async () => video,
        findPlayerContainer: () => container,
        findProgressElement: () => bar,
      },
      pageHref: () => 'https://www.bilibili.com/video/BV1xx411c7mD/',
      isDark: () => false,
      collectVideoMeta: async () => ({ bvid: 'BV1xx411c7mD', cid: 1, title: '横评', duration: 600 }),
      collectSubtitles: async () => [],
      collectDanmaku: async () => [],
      readSettings: async () => ({
        ...DEFAULT_SETTINGS,
        apiUrl: 'https://llm.example/v1',
        model: 'm-1',
        apiKey: 'k-1',
        adSkipEnabled: true,
      }),
      createBackend: () => ({
        detectAds: async () => ({ ads: [AD], source: 'rag' }),
      }),
      recordSkipped: vi.fn(async () => 30),
      openOptions: vi.fn(),
      readFeedback: async () => null,
      writeFeedback,
    }
    const controller2 = new AdSkipController(deps)
    await controller2.start()
    expect(ui.ads).toEqual([AD])

    // 横幅出现后点「不是广告」。
    video.currentTime = 97.5
    controller2.onTimeUpdate()
    expect(ui.banner.visible).toBe(true)
    expect(ui.banner.key).toBe('100:130')
    ui.actions.onMarkNotAd(ui.banner.key)
    await flushMicrotasks()
    expect(ui.banner.visible).toBe(false)
    expect(ui.ads).toEqual([]) // 本页立即剔除
    expect(writeFeedback).toHaveBeenCalledWith(
      'BV1xx411c7mD',
      expect.objectContaining({ cid: 1, notAds: [{ start: 100, end: 130 }] }),
    )

    // 时间推进：不再有横幅/跳过。
    video.currentTime = 110
    controller2.onTimeUpdate()
    await vi.advanceTimersByTimeAsync(1000)
    expect(ui.banner.visible).toBe(false)
    expect(video.currentTime).toBe(110)
  })

  it('已存反馈在检测加载时叠加：误报剔除 + 漏报并入（缓存命中路径同样生效）', async () => {
    const video = makeVideo()
    video.currentTime = 30
    const container = document.createElement('div')
    container.appendChild(video)
    document.body.appendChild(container)
    const deps: AdSkipControllerDeps = {
      timers: {
        setTimeout: (h, ms) => setTimeout(h, ms) as unknown as number,
        clearTimeout: (id) => clearTimeout(id),
        setInterval: (h, ms) => setInterval(h, ms) as unknown as number,
        clearInterval: (id) => clearInterval(id),
      },
      now: () => 0,
      player: {
        findVideo: () => video,
        waitForVideo: async () => video,
        findPlayerContainer: () => container,
        findProgressElement: () => null,
      },
      pageHref: () => 'https://www.bilibili.com/video/BV1xx411c7mD/',
      isDark: () => false,
      collectVideoMeta: async () => ({ bvid: 'BV1xx411c7mD', cid: 1, title: '横评', duration: 600 }),
      collectSubtitles: async () => [],
      collectDanmaku: async () => [],
      readSettings: async () => ({
        ...DEFAULT_SETTINGS,
        apiUrl: 'https://llm.example/v1',
        model: 'm-1',
        apiKey: 'k-1',
        adSkipEnabled: true,
      }),
      createBackend: () => ({
        detectAds: async () => ({ ads: [AD], source: 'rag' }),
      }),
      recordSkipped: vi.fn(async () => 30),
      openOptions: vi.fn(),
      readFeedback: async (_bvid, cid) =>
        cid === 1
          ? {
              cid: 1,
              notAds: [{ start: 100, end: 130 }],
              missedAds: [{ start: 400, end: 430 }],
              updatedAt: 1,
            }
          : null,
      writeFeedback: vi.fn(async () => undefined),
    }
    const controller = new AdSkipController(deps)
    await controller.start()
    // 误报段被剔除、漏报段并入（confidence 1），镜像只含手动段。
    expect(ui.ads).toEqual([
      { start: 400, end: 430, product_name: '手动标记', ad_content: '', confidence: 1 },
    ])
  })

  it('漏报两拍流：开始（浮 chip）→ 结束（并入可跳列表并持久化）；取消不落库', async () => {
    const writeFeedback = vi.fn(async () => undefined)
    const video = makeVideo()
    video.currentTime = 30
    const container = document.createElement('div')
    container.appendChild(video)
    document.body.appendChild(container)
    const deps: AdSkipControllerDeps = {
      timers: {
        setTimeout: (h, ms) => setTimeout(h, ms) as unknown as number,
        clearTimeout: (id) => clearTimeout(id),
        setInterval: (h, ms) => setInterval(h, ms) as unknown as number,
        clearInterval: (id) => clearInterval(id),
      },
      now: () => 0,
      player: {
        findVideo: () => video,
        waitForVideo: async () => video,
        findPlayerContainer: () => container,
        findProgressElement: () => null,
      },
      pageHref: () => 'https://www.bilibili.com/video/BV1xx411c7mD/',
      isDark: () => false,
      collectVideoMeta: async () => ({ bvid: 'BV1xx411c7mD', cid: 1, title: '横评', duration: 600 }),
      collectSubtitles: async () => [],
      collectDanmaku: async () => [],
      readSettings: async () => ({
        ...DEFAULT_SETTINGS,
        apiUrl: 'https://llm.example/v1',
        model: 'm-1',
        apiKey: 'k-1',
        adSkipEnabled: true,
      }),
      createBackend: () => ({
        detectAds: async () => ({ ads: [], source: 'none' }),
      }),
      recordSkipped: vi.fn(async () => 30),
      openOptions: vi.fn(),
      readFeedback: async () => null,
      writeFeedback,
    }
    const controller = new AdSkipController(deps)
    await controller.start()
    expect(ui.ads).toEqual([])

    // 第一拍：记录起点，chip 浮出。
    video.currentTime = 200
    ui.actions.onStartMarkAd()
    expect(ui.marking).toEqual({ active: true, start: 200, startText: '03:20' })

    // 第二拍：播到广告结束，收终点。
    video.currentTime = 245
    ui.actions.onFinishMarkAd()
    expect(ui.marking.active).toBe(false)
    expect(ui.ads).toEqual([
      { start: 200, end: 245, product_name: '手动标记', ad_content: '', confidence: 1 },
    ])
    await flushMicrotasks()
    expect(writeFeedback).toHaveBeenCalledWith(
      'BV1xx411c7mD',
      expect.objectContaining({ missedAds: [{ start: 200, end: 245 }] }),
    )

    // 取消路径：不落库。
    video.currentTime = 500
    ui.actions.onStartMarkAd()
    expect(ui.marking.active).toBe(true)
    ui.actions.onCancelMarkAd()
    expect(ui.marking.active).toBe(false)
    await flushMicrotasks()
    expect(writeFeedback).toHaveBeenCalledTimes(1)
  })
})

describe('总结广告段补充来源（ADR-0033）', () => {
  it('无字幕检测 + 总结广告段：出现于 ui.ads/ui.marks，只标记不弹横幅不自动跳过', async () => {
    const harness = await makeHarness({
      detectResult: { ads: [], source: 'none' },
      duration: 1800,
    })
    await harness.controller.start()
    expect(ui.ads).toEqual([])
    expect(ui.marks).toEqual([])

    harness.controller.setSummarySegments([
      { start: 0, end: 300, label: '普通章节' },
      { start: 400, end: 430, label: '广告行业分析' },
      { start: 1300, end: 1500, label: '广告：萌牙家推广', digest: '片尾为口腔护理品牌推广' },
    ])
    const expected: AdSegment = {
      start: 1300,
      end: 1500,
      product_name: '萌牙家推广',
      ad_content: '片尾为口腔护理品牌推广',
      confidence: SUMMARY_AD_CONFIDENCE,
    }
    expect(ui.ads).toEqual([expected])
    expect(ui.marks).toHaveLength(1)
    expect(ui.marks[0]).toMatchObject({
      key: '1300:1500',
      start: 1300,
      productName: '萌牙家推广',
      leftPct: (1300 / 1800) * 100,
      widthPct: (200 / 1800) * 100,
    })

    harness.video.currentTime = 1297.5
    harness.controller.onTimeUpdate()
    expect(ui.banner.visible).toBe(false)
    harness.video.currentTime = 1400
    harness.controller.onTimeUpdate()
    await vi.advanceTimersByTimeAsync(1000)
    expect(ui.banner.visible).toBe(false)
    expect(harness.video.currentTime).toBe(1400)
  })

  it('检测有广告：重叠总结段丢弃、不重叠段保留并按 start 排序；总结段不参与横幅/跳过', async () => {
    const harness = await makeHarness({ duration: 1800 })
    await harness.controller.start()

    harness.controller.setSummarySegments([
      { start: 110, end: 120, label: '广告：重叠段' },
      { start: 400, end: 430, label: '广告: 后段', digest: '后段摘要' },
      { start: 50, end: 70, label: '广告：前段' },
    ])
    expect(ui.ads).toEqual([
      { start: 50, end: 70, product_name: '前段', ad_content: '', confidence: SUMMARY_AD_CONFIDENCE },
      AD,
      {
        start: 400,
        end: 430,
        product_name: '后段',
        ad_content: '后段摘要',
        confidence: SUMMARY_AD_CONFIDENCE,
      },
    ])
    expect(ui.marks.map((mark) => mark.start)).toEqual([50, 100, 400])

    // 主来源存在时播放器已接上：播放到总结段仍不弹横幅、不自动跳过。
    harness.video.currentTime = 397.5
    harness.controller.onTimeUpdate()
    expect(ui.banner.visible).toBe(false)
    harness.video.currentTime = 410
    harness.controller.onTimeUpdate()
    await vi.advanceTimersByTimeAsync(1000)
    expect(ui.banner.visible).toBe(false)
    expect(harness.video.currentTime).toBe(410)
    expect(harness.recordSkipped).not.toHaveBeenCalled()
  })

  it('总结补充段点「不是广告」：立即消失并持久化，重设/重读 summary 不再出现', async () => {
    const harness = await makeHarness({
      detectResult: { ads: [], source: 'none' },
      duration: 1800,
    })
    await harness.controller.start()
    const segment: SummarySegment = {
      start: 1300,
      end: 1500,
      label: '广告：萌牙家推广',
      digest: '片尾为口腔护理品牌推广',
    }
    harness.controller.setSummarySegments([segment])
    expect(ui.ads).toHaveLength(1)
    expect(ui.marks).toHaveLength(1)

    ui.actions.onMarkNotAd('1300:1500')
    await flushMicrotasks()
    expect(ui.ads).toEqual([])
    expect(ui.marks).toEqual([])
    expect(harness.writeFeedback).toHaveBeenCalledWith(
      'BV1xx411c7mD',
      expect.objectContaining({ cid: 1, notAds: [{ start: 1300, end: 1500 }] }),
    )

    // 重设同一份 summary：已扣 notAds，不再出现。
    harness.controller.setSummarySegments([segment])
    expect(ui.ads).toEqual([])
    expect(ui.marks).toEqual([])

    // 新控制器重读持久化反馈：同样不出现。
    const persisted = harness.writeFeedback.mock.calls[0]?.[1] as AdFeedback
    const reloaded = await makeHarness({
      detectResult: { ads: [], source: 'none' },
      duration: 1800,
      feedback: persisted,
    })
    await reloaded.controller.start()
    reloaded.controller.setSummarySegments([segment])
    expect(ui.ads).toEqual([])
    expect(ui.marks).toEqual([])
  })

  it('清空 summary 与换视频：总结补充段消失且不残留到新视频', async () => {
    const harness = await makeHarness({
      detectResult: { ads: [], source: 'none' },
      duration: 1800,
    })
    await harness.controller.start()
    const segment: SummarySegment = { start: 1300, end: 1500, label: '广告：萌牙家推广' }
    harness.controller.setSummarySegments([segment])
    expect(ui.ads).toHaveLength(1)

    harness.controller.setSummarySegments([])
    expect(ui.ads).toEqual([])
    expect(ui.marks).toEqual([])

    harness.controller.setSummarySegments([segment])
    expect(ui.ads).toHaveLength(1)
    harness.setHref('https://www.bilibili.com/video/BV2xx411c7mE/')
    harness.controller.checkNavigation()
    expect(ui.ads).toEqual([])
    expect(ui.marks).toEqual([])
    await flushMicrotasks()
    expect(ui.ads).toEqual([])
    expect(ui.marks).toEqual([])
  })

  it('总开关/页内开关关闭时 summary watcher 不写回；重新开启恢复当前 summary', async () => {
    const harness = await makeHarness({
      detectResult: { ads: [], source: 'none' },
      duration: 1800,
    })
    await harness.controller.start()
    const first: SummarySegment = { start: 1300, end: 1500, label: '广告：萌牙家推广' }
    harness.controller.setSummarySegments([first])
    expect(ui.ads).toHaveLength(1)

    harness.controller.syncMasterEnabled(false)
    expect(ui.ads).toEqual([])
    expect(ui.marks).toEqual([])
    harness.controller.setSummarySegments([first])
    expect(ui.ads).toEqual([])
    expect(ui.marks).toEqual([])
    harness.controller.syncMasterEnabled(true)
    expect(ui.ads).toHaveLength(1)
    expect(ui.marks).toHaveLength(1)

    expect(harness.controller.handleToggleMessage(false)).toMatchObject({ ok: true })
    expect(ui.ads).toEqual([])
    expect(ui.marks).toEqual([])
    const second: SummarySegment = { start: 1600, end: 1650, label: '广告：新品牌' }
    harness.controller.setSummarySegments([second])
    expect(ui.ads).toEqual([])
    expect(ui.marks).toEqual([])
    expect(harness.controller.handleToggleMessage(true)).toMatchObject({ ok: true })
    expect(ui.ads).toEqual([
      {
        start: 1600,
        end: 1650,
        product_name: '新品牌',
        ad_content: '',
        confidence: SUMMARY_AD_CONFIDENCE,
      },
    ])
    expect(ui.marks).toHaveLength(1)
  })

  it('missedAds 手动补入 confidence 1 且优先于重叠总结段；重建不丢主来源/总结补充', async () => {
    const harness = await makeHarness({
      duration: 1800,
      feedback: {
        cid: 1,
        notAds: [],
        missedAds: [{ start: 500, end: 520 }],
        updatedAt: 1,
      },
    })
    await harness.controller.start()
    harness.controller.setSummarySegments([
      { start: 505, end: 515, label: '广告：重叠总结' },
      { start: 700, end: 730, label: '广告：另一品牌' },
    ])
    expect(ui.ads).toEqual([
      AD,
      { start: 500, end: 520, product_name: '手动标记', ad_content: '', confidence: 1 },
      {
        start: 700,
        end: 730,
        product_name: '另一品牌',
        ad_content: '',
        confidence: SUMMARY_AD_CONFIDENCE,
      },
    ])

    harness.controller.setSummarySegments([
      { start: 200, end: 230, label: '广告：将被覆盖' },
      { start: 700, end: 730, label: '广告：另一品牌' },
    ])
    harness.controller.markMissedAd(210, 220)
    await flushMicrotasks()
    expect(ui.ads).toEqual([
      AD,
      { start: 210, end: 220, product_name: '手动标记', ad_content: '', confidence: 1 },
      { start: 500, end: 520, product_name: '手动标记', ad_content: '', confidence: 1 },
      {
        start: 700,
        end: 730,
        product_name: '另一品牌',
        ad_content: '',
        confidence: SUMMARY_AD_CONFIDENCE,
      },
    ])
    expect(harness.writeFeedback).toHaveBeenCalledWith(
      'BV1xx411c7mD',
      expect.objectContaining({
        missedAds: [
          { start: 210, end: 220 },
          { start: 500, end: 520 },
        ],
      }),
    )
  })

  it('主来源点「不是广告」：主段剔除后不重叠的总结补充段保留', async () => {
    const harness = await makeHarness({ duration: 1800 })
    await harness.controller.start()
    harness.controller.setSummarySegments([{ start: 400, end: 430, label: '广告：补充' }])
    expect(ui.ads).toHaveLength(2)

    ui.actions.onMarkNotAd('100:130')
    await flushMicrotasks()
    expect(ui.ads).toEqual([
      {
        start: 400,
        end: 430,
        product_name: '补充',
        ad_content: '',
        confidence: SUMMARY_AD_CONFIDENCE,
      },
    ])
    expect(ui.marks.map((mark) => mark.start)).toEqual([400])
    expect(harness.writeFeedback).toHaveBeenCalledWith(
      'BV1xx411c7mD',
      expect.objectContaining({ cid: 1, notAds: [{ start: 100, end: 130 }] }),
    )
  })

  it('对手动补入的 missedAds 段点「不是广告」：立即剔除，重读持久化反馈不复活', async () => {
    const harness = await makeHarness({
      detectResult: { ads: [], source: 'none' },
      duration: 1800,
    })
    await harness.controller.start()
    harness.controller.markMissedAd(500, 520)
    await flushMicrotasks()
    const summary: SummarySegment = { start: 700, end: 730, label: '广告：补充' }
    harness.controller.setSummarySegments([summary])
    expect(ui.ads).toHaveLength(2)

    ui.actions.onMarkNotAd('500:520')
    await flushMicrotasks()
    expect(ui.ads).toEqual([
      {
        start: 700,
        end: 730,
        product_name: '补充',
        ad_content: '',
        confidence: SUMMARY_AD_CONFIDENCE,
      },
    ])
    expect(ui.marks.map((mark) => mark.start)).toEqual([700])
    const persisted = harness.writeFeedback.mock.calls.at(-1)?.[1] as AdFeedback
    expect(persisted).toMatchObject({ notAds: [{ start: 500, end: 520 }], missedAds: [] })

    const reloaded = await makeHarness({
      detectResult: { ads: [], source: 'none' },
      duration: 1800,
      feedback: persisted,
    })
    await reloaded.controller.start()
    reloaded.controller.setSummarySegments([summary])
    expect(ui.ads).toEqual([
      {
        start: 700,
        end: 730,
        product_name: '补充',
        ad_content: '',
        confidence: SUMMARY_AD_CONFIDENCE,
      },
    ])
  })

  it('总结补充段不足 2s 按碎片口径丢弃（有无反馈一致）', async () => {
    const harness = await makeHarness({
      detectResult: { ads: [], source: 'none' },
      duration: 1800,
    })
    await harness.controller.start()
    harness.controller.setSummarySegments([
      { start: 400, end: 401.5, label: '广告：短段' },
      { start: 500, end: 530, label: '广告：正常段' },
    ])
    expect(ui.ads.map((ad) => ad.start)).toEqual([500])

    // notAds 把正常段切得只剩 <2s 碎片时同样丢弃。
    const cut = await makeHarness({
      detectResult: { ads: [], source: 'none' },
      duration: 1800,
      feedback: {
        cid: 1,
        notAds: [{ start: 500, end: 529 }],
        missedAds: [],
        updatedAt: 1,
      },
    })
    await cut.controller.start()
    cut.controller.setSummarySegments([{ start: 500, end: 530, label: '广告：正常段' }])
    expect(ui.ads).toEqual([])
  })
})