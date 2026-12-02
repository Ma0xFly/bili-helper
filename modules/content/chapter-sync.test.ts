// @vitest-environment happy-dom
// 章节刻度同步状态机：两条真机缺陷的回归测试。
//   - 章节数据先到 / duration 后到：metadata 就绪后必须按正确百分比重算；
//   - SPA 后退（popstate → 路由事件唤醒）：bvid 变化后刻度/总结镜像切到当前视频，
//     旧视频异步回调晚到时不得覆盖新视频。
// 依赖全部注入，用假采集/假缓存驱动时序，不碰网络与真实 DOM。
import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  CHAPTER_META_ATTEMPTS,
  CHAPTER_POINTS_ATTEMPTS,
  ChapterSync,
  chapterMarkStates,
  type ChapterSyncDeps,
} from './chapter-sync'
import type { ChapterMarkState } from './ui-state'
import type { VideoMeta } from '../video/types'
import type { SummarySegment } from '../ai/port'
import type { ChapterMark as SourceChapterMark } from './chapters'

const URL_A = 'https://www.bilibili.com/video/BV1aGyfzLEc8/'
const URL_B = 'https://www.bilibili.com/video/BV1wyx46EES8/'
const BVID_A = 'BV1aGyfzLEc8'
const BVID_B = 'BV1wyx46EES8'

/** A：9 个官方章节，总时长 1747s（真机样本）。 */
const A_STARTS = [0, 159, 220, 567, 822, 1069, 1221, 1666, 1712]
/** B：10 个官方章节，总时长 2433s（真机样本）。 */
const B_STARTS = [0, 222, 523, 805, 1221, 1418, 1620, 1841, 1993, 2108]

function pointsOf(starts: number[]): unknown[] {
  return starts.map((start) => ({ from: start, to: start + 60, content: `章节 ${start}` }))
}

function metaOf(bvid: string, cid: number, duration: number): VideoMeta {
  return { bvid, cid, title: `视频 ${bvid}`, duration }
}

interface Deferred<T> {
  promise: Promise<T>
  resolve: (value: T) => void
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((r) => {
    resolve = r
  })
  return { promise, resolve }
}

interface Harness {
  sync: ChapterSync
  deps: ChapterSyncDeps
  /** 每次 publish 的快照（按调用顺序）。 */
  published: ChapterMarkState[][]
  publishedKeys: string[][]
  setHref: (href: string) => void
  setDuration: (seconds: number) => void
  metaCalls: number
  pointsCalls: number
  clearSummaryCalls: number
  /** 设置后，collectVideoMeta / collectViewPoints 返回该延迟 Promise（模拟慢网络）。 */
  metaGate: Deferred<VideoMeta | null> | null
  pointsGate: Deferred<unknown[] | null> | null
  /** 已发布刻度里最新一份（无发布时为 null）。 */
  latest: () => ChapterMarkState[]
  /** 按 key 去重后的刻度数（「不重复标记」断言用）。 */
  uniqueKeyCount: () => number
}

function makeHarness(overrides: { cache?: Map<string, SummarySegment[]> } = {}): Harness {
  let href = URL_A
  let duration = 0
  const cache = overrides.cache ?? new Map<string, SummarySegment[]>()
  const harness: Harness = {
    sync: undefined as unknown as ChapterSync,
    deps: undefined as unknown as ChapterSyncDeps,
    published: [],
    publishedKeys: [],
    setHref: (next) => {
      href = next
    },
    setDuration: (seconds) => {
      duration = seconds
    },
    metaCalls: 0,
    pointsCalls: 0,
    clearSummaryCalls: 0,
    metaGate: null,
    pointsGate: null,
    latest: () => harness.published.at(-1) ?? [],
    uniqueKeyCount: () => new Set(harness.published.at(-1)?.map((mark) => mark.key) ?? []).size,
  }
  const deps: ChapterSyncDeps = {
    pageHref: () => href,
    totalSeconds: () => duration,
    collectVideoMeta: async () => {
      harness.metaCalls += 1
      if (harness.metaGate) return harness.metaGate.promise
      if (href.includes(BVID_A)) return metaOf(BVID_A, 111, 1747)
      if (href.includes(BVID_B)) return metaOf(BVID_B, 222, 2433)
      return null
    },
    collectViewPoints: async () => {
      harness.pointsCalls += 1
      if (harness.pointsGate) return harness.pointsGate.promise
      if (href.includes(BVID_A)) return pointsOf(A_STARTS)
      if (href.includes(BVID_B)) return pointsOf(B_STARTS)
      return null
    },
    readCache: async (bvid, cid) => {
      const segments = cache.get(`${bvid}:${cid}`)
      return segments ? { segments } : null
    },
    writeCache: async (bvid, cid, segments) => {
      cache.set(`${bvid}:${cid}`, segments)
    },
    publish: (marks) => {
      harness.published.push(marks)
      harness.publishedKeys.push(marks.map((mark) => mark.key))
    },
    clearSummary: () => {
      harness.clearSummaryCalls += 1
    },
  }
  harness.deps = deps
  harness.sync = new ChapterSync(deps)
  return harness
}

/** 从渲染态反推百分比断言（保留 3 位小数，避免浮点尾差）。 */
function pcts(marks: ChapterMarkState[]): number[] {
  return marks.map((mark) => Math.round(mark.leftPct * 1000) / 1000)
}

function expectedPcts(starts: number[], total: number): number[] {
  return starts.map((start) => Math.round(Math.min((start / total) * 100, 100) * 1000) / 1000)
}

/** 等所有挂起的微任务结算（同步链里没有真实定时器）。 */
async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 20; i += 1) await Promise.resolve()
}

beforeEach(() => {
  vi.restoreAllMocks()
})

describe('chapterMarkStates（几何口径纯函数）', () => {
  it('按总时长换算百分比，超过时长的起点截断到 100%', () => {
    const chapters: SourceChapterMark[] = [
      { start: 0, end: 10, label: '0', source: 'official' },
      { start: 873.5, end: 900, label: 'mid', source: 'official' },
      { start: 2000, end: 2010, label: 'over', source: 'ai' },
    ]
    const marks = chapterMarkStates(chapters, 1747)
    expect(pcts(marks)).toEqual([0, 50, 100])
    // 时间文案与 key 口径不变（tooltip/去重依赖）。
    expect(marks[1]!.timeText).toBe('14:33')
    expect(marks.map((mark) => mark.key)).toEqual(['official:0', 'official:873.5', 'ai:2000'])
  })

  it('总时长未就绪（0/NaN/负）时全部落在 0%，不抛错', () => {
    const chapters: SourceChapterMark[] = [
      { start: 100, end: 160, label: 'x', source: 'official' },
    ]
    for (const total of [0, Number.NaN, Number.POSITIVE_INFINITY, -1]) {
      expect(chapterMarkStates(chapters, total)[0]!.leftPct).toBe(0)
    }
  })
})

describe('章节刻度几何：duration 迟到（回归）', () => {
  it('章节先到、duration 后到：refreshGeometry 按正确百分比重算，且不重新采集', async () => {
    const harness = makeHarness()
    await harness.sync.sync()
    // 第一拍：metadata 未就绪 → 9 条刻度全 0%（与真机现象一致）。
    expect(harness.latest()).toHaveLength(9)
    expect(pcts(harness.latest())).toEqual(A_STARTS.map(() => 0))
    expect(harness.metaCalls).toBe(1)
    expect(harness.pointsCalls).toBe(1)

    // durationchange/loadedmetadata/首次 play 任一到达：只重算几何，不再请求。
    harness.setDuration(1747)
    harness.sync.refreshGeometry()
    expect(pcts(harness.latest())).toEqual(expectedPcts(A_STARTS, 1747))
    expect(harness.metaCalls).toBe(1)
    expect(harness.pointsCalls).toBe(1)
  })

  it('duration 先到：首次落位即正确；时长不变时 refreshGeometry 不重复发布', async () => {
    const harness = makeHarness()
    harness.setDuration(1747)
    await harness.sync.sync()
    expect(harness.published).toHaveLength(2) // 清空旧态 + 落位
    expect(pcts(harness.latest())).toEqual(expectedPcts(A_STARTS, 1747))

    const publishCount = harness.published.length
    harness.sync.refreshGeometry()
    expect(harness.published).toHaveLength(publishCount) // 幂等：同值不重渲染
  })

  it('durationchange 多次（如站点 loadedmetadata:1 durationchange:2）：按最新时长重算，只重算几何', async () => {
    const harness = makeHarness()
    await harness.sync.sync()
    expect(pcts(harness.latest())).toEqual(A_STARTS.map(() => 0))

    harness.setDuration(1700)
    harness.sync.refreshGeometry()
    expect(pcts(harness.latest())).toEqual(expectedPcts(A_STARTS, 1700))

    harness.setDuration(1747)
    harness.sync.refreshGeometry()
    expect(pcts(harness.latest())).toEqual(expectedPcts(A_STARTS, 1747))
    expect(harness.pointsCalls).toBe(1)
  })

  it('时长暂时不可用（SPA 切换瞬间回 0）时不清空/不打回 0%', async () => {
    const harness = makeHarness()
    harness.setDuration(1747)
    await harness.sync.sync()
    const publishCount = harness.published.length

    harness.setDuration(0)
    harness.sync.refreshGeometry()
    expect(harness.published).toHaveLength(publishCount) // 保留上次几何
    expect(pcts(harness.latest())).toEqual(expectedPcts(A_STARTS, 1747))
  })

  it('无章节数据时 refreshGeometry 不发布空态（不打扰渲染层）', async () => {
    const harness = makeHarness()
    // 当前视频无官方章节、无 AI 时间线。
    harness.setHref('https://www.bilibili.com/video/BV1zz411c7mD/')
    await harness.sync.sync()
    const publishCount = harness.published.length
    harness.setDuration(1747)
    harness.sync.refreshGeometry()
    expect(harness.published).toHaveLength(publishCount)
  })
})

describe('SPA 路由失效：A→B→history.back() 回 A（回归）', () => {
  it('后退后立即清空旧视频刻度，再按当前 URL 重新采集 A', async () => {
    const harness = makeHarness()
    harness.setDuration(1747)
    await harness.sync.sync()
    expect(harness.latest()).toHaveLength(9)

    // 前进到 B：路由事件唤醒 → 重采 B 的 10 条刻度。
    harness.setHref(URL_B)
    harness.setDuration(2433)
    await harness.sync.sync()
    expect(harness.latest()).toHaveLength(10)
    expect(harness.latest().every((mark) => mark.key.startsWith('official:'))).toBe(true)

    // 浏览器后退：popstate → 路由事件唤醒（视频元素时长可能还是 B 的）。
    harness.setHref(URL_A)
    const pending = harness.sync.sync()
    // 同步开头就把旧视频刻度清掉：不残留 B 的 10 条。
    expect(harness.published.at(-1)).toEqual([])
    await pending
    // 采集完成：切回 A 的 9 条，且没有重复标记。
    expect(harness.latest()).toHaveLength(9)
    expect(harness.uniqueKeyCount()).toBe(9)

    // 视频元素时长随后切回 A（durationchange 唤醒）：重算为正确百分比。
    harness.setDuration(1747)
    harness.sync.refreshGeometry()
    expect(pcts(harness.latest())).toEqual(expectedPcts(A_STARTS, 1747))
    expect(harness.pointsCalls).toBe(3) // A 首次 + B + 后退 A（无重复网络请求）
  })

  it('后退在旧视频异步采集返回前发生：晚到的旧回调不得覆盖新视频', async () => {
    const harness = makeHarness()
    harness.setDuration(1747)
    await harness.sync.sync()

    // 前进到 B，B 的元数据慢（挂起）。
    harness.setHref(URL_B)
    harness.setDuration(2433)
    const gate = deferred<VideoMeta | null>()
    harness.metaGate = gate
    const bSync = harness.sync.sync()
    await flushMicrotasks()
    expect(harness.latest()).toEqual([]) // B 开始同步时已清空 A 的刻度

    // 后退回 A（popstate 唤醒）：A 正常采集并落位 9 条。
    harness.setHref(URL_A)
    harness.setDuration(1747)
    harness.metaGate = null
    await harness.sync.sync()
    expect(harness.latest()).toHaveLength(9)
    const aMarks = harness.latest()

    // B 的迟到回调此刻才返回：必须被丢弃（bvid 已不是 B）。
    gate.resolve(metaOf(BVID_B, 222, 2433))
    await bSync
    await flushMicrotasks()
    expect(harness.latest()).toEqual(aMarks)
    expect(harness.latest()).toHaveLength(9)
  })

  it('事件连发（wake 风暴）同一视频只采集一次、只落位一次，不重复标记', async () => {
    const harness = makeHarness()
    harness.setDuration(1747)
    const first = harness.sync.sync()
    const second = harness.sync.sync()
    const third = harness.sync.sync()
    await Promise.all([first, second, third])
    expect(harness.metaCalls).toBe(1)
    expect(harness.pointsCalls).toBe(1)
    // 清空旧态 1 次 + 落位 1 次。
    expect(harness.published).toHaveLength(2)
    expect(harness.latest()).toHaveLength(9)
    expect(harness.uniqueKeyCount()).toBe(9)
  })

  it('退出视频页：清空刻度与总结镜像，且幂等不重复发布', async () => {
    const harness = makeHarness()
    harness.setDuration(1747)
    await harness.sync.sync()
    expect(harness.latest()).toHaveLength(9)

    harness.setHref('https://www.bilibili.com/')
    await harness.sync.sync()
    expect(harness.latest()).toEqual([])
    // 进入视频时清一次 + 离开视频页再清一次（总结镜像不跨视频残留）。
    expect(harness.clearSummaryCalls).toBe(2)

    const publishCount = harness.published.length
    await harness.sync.sync()
    await harness.sync.sync()
    expect(harness.published).toHaveLength(publishCount) // 幂等
  })

  it('采集重试上限：元数据始终未就绪时按「本视频无章节」收口（不再无限请求）', async () => {
    const harness = makeHarness()
    harness.setHref('https://www.bilibili.com/video/BV1zz411c7mD/')
    // 当前 URL 无对应元数据 → collectVideoMeta 返回 null。
    for (let i = 0; i < CHAPTER_META_ATTEMPTS + 2; i += 1) await harness.sync.sync()
    expect(harness.metaCalls).toBe(CHAPTER_META_ATTEMPTS)
    expect(harness.sync.pending()).toBe(false)
  })

  it('看点请求连续失败：重试上限后按「无官方章节」降级，不无限重打', async () => {
    const harness = makeHarness()
    harness.setDuration(1747)
    harness.pointsGate = deferred<unknown[] | null>()
    const attempts: Promise<void>[] = []
    for (let i = 0; i < CHAPTER_POINTS_ATTEMPTS; i += 1) {
      attempts.push(harness.sync.sync())
      await Promise.resolve()
      harness.pointsGate.resolve(null)
      await Promise.all(attempts)
      harness.pointsGate = deferred<unknown[] | null>()
    }
    expect(harness.pointsCalls).toBe(CHAPTER_POINTS_ATTEMPTS)
    expect(harness.latest()).toEqual([]) // 降级为无章节刻度
    expect(harness.sync.pending()).toBe(false)
  })
})

describe('采集失败与重试口径', () => {
  it('采集异常不冒泡成 unhandled rejection：下一拍重试，恢复后正常落位', async () => {
    const harness = makeHarness()
    harness.setDuration(1747)
    let failures = 1
    harness.deps.collectVideoMeta = async () => {
      if (failures > 0) {
        failures -= 1
        throw new Error('network down')
      }
      return metaOf(BVID_A, 111, 1747)
    }
    // 站点循环的调用是 void sync()：异常必须被内部消化，pending 保持 true 让下一拍重试。
    await expect(harness.sync.sync()).resolves.toBeUndefined()
    expect(harness.sync.pending()).toBe(true)
    expect(harness.latest()).toEqual([])
    await harness.sync.sync()
    expect(harness.latest()).toHaveLength(9)
    expect(harness.sync.pending()).toBe(false)
  })
})

describe('章节开关与总结时间线', () => {
  it('关闭章节：清空刻度与总结镜像；重新开启重跑采集（缓存命中，不重复请求看点）', async () => {
    const cache = new Map<string, SummarySegment[]>()
    const aiSegments: SummarySegment[] = [{ start: 300, end: 400, label: 'AI 段' }]
    cache.set(`${BVID_A}:111`, aiSegments)
    const harness = makeHarness({ cache })
    harness.setDuration(1747)
    await harness.sync.sync()
    expect(harness.latest().some((mark) => mark.source === 'ai')).toBe(true)

    harness.sync.setEnabled(false)
    expect(harness.latest()).toEqual([])
    expect(harness.clearSummaryCalls).toBe(2) // 进入视频 1 次 + 关闭 1 次

    const pointsBefore = harness.pointsCalls
    harness.sync.setEnabled(true)
    await flushMicrotasks()
    await harness.sync.sync()
    expect(harness.latest()).toHaveLength(10) // 9 官方 + 1 AI
    expect(harness.pointsCalls).toBe(pointsBefore + 1)
  })

  it('总结生成成功：合并 AI 时间线并写入缓存（同一 bvid 只保留当前视频的数据）', async () => {
    const harness = makeHarness()
    harness.setDuration(1747)
    await harness.sync.sync()
    harness.sync.onSummaryChanged([{ start: 300, end: 400, label: 'AI 段' }])
    const ai = harness.latest().filter((mark) => mark.source === 'ai')
    expect(ai).toHaveLength(1)
    expect(ai[0]!.label).toBe('AI 段')
    expect(pcts(ai)).toEqual([Math.round((300 / 1747) * 100 * 1000) / 1000])
  })

  it('旧的总结回调（bvid 已变）不写入当前视频的章节条', async () => {
    const harness = makeHarness()
    harness.setDuration(1747)
    await harness.sync.sync()
    harness.setHref(URL_B)
    harness.setDuration(2433)
    await harness.sync.sync()
    const before = harness.latest()
    harness.setHref(URL_A) // 迟到回调：页面已经回到 A
    harness.sync.onSummaryChanged([{ start: 300, end: 400, label: '旧视频 AI 段' }])
    expect(harness.latest()).toEqual(before)
  })
})
