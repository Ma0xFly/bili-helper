// 章节刻度同步状态机：官方看点 + AI 时间线 → 进度条刻度（可注入依赖、可单测）。
// 从内容脚本接线层抽出，因为两条真机缺陷都出在它的失效条件上：
//   - 章节数据可能先于 video metadata 到达：此时拿不到总时长，刻度百分比只能是 0%；
//     采集完成后如果只按 bvid 失效，durationchange/loadedmetadata 到达也不会重算（旧实现）。
//   - SPA 后退（popstate）不经过 history.pushState/replaceState 的 patch：没有路由广播时
//     bvid 失效条件永远等不到，旧视频的章节数据会一直留着（旧实现）。
// 修复口径：采集完成（done）只对「采集」生效，刻度几何另由 video 时长驱动重算
// （refreshGeometry，仍按 key 增量渲染，见 ADR-0025）；bvid 变化时立即清空旧刻度和旧总结镜像，
// 异步回调返回后先核对 bvid 再落位，杜绝把上一支视频的数据写进当前视频（含后退时序）。
//
// 本模块不做网络/存储/DOM 本身：采集、缓存、发布都由接线层注入，测试里用假实现驱动时序。

import { formatCompactTime } from './logic'
import { mergeChapterSources, parseViewPoints, type ChapterMark } from './chapters'
import type { ChapterMarkState } from './ui-state'
import type { SummarySegment } from '../ai/port'
import type { VideoMeta } from '../video/types'
import { extractBvidFromUrl } from '../video/collectors'

/** 页面元数据未就绪时的重试上限（站点循环拍数）：超过即认为本视频没有章节标记。 */
export const CHAPTER_META_ATTEMPTS = 10
/** 看点请求失败的重试上限：网络瞬时失败留待下一拍，超过则按「无官方章节」降级。 */
export const CHAPTER_POINTS_ATTEMPTS = 5

export interface ChapterSyncDeps {
  /** 当前页面 URL（bvid 的来源；popstate 后立即是新 URL）。 */
  pageHref: () => string
  /** 当前视频总时长（秒）；metadata 未就绪返回 0。 */
  totalSeconds: () => number
  collectVideoMeta: () => Promise<VideoMeta | null>
  collectViewPoints: (meta: VideoMeta) => Promise<unknown[] | null>
  readCache: (bvid: string, cid: number) => Promise<{ segments: SummarySegment[] } | null>
  writeCache: (bvid: string, cid: number, segments: SummarySegment[]) => Promise<void>
  /** 发布渲染态（接线层写 ui.chapterMarks 并触发原生/回退标记重同步）。 */
  publish: (marks: ChapterMarkState[]) => void
  /** 换视频/关闭章节时清空总结时间线镜像（接线层写 ui.summarySegments）。 */
  clearSummary: () => void
  /** 诊断日志（接线层注入 console.info；测试默认静默）。 */
  log?: (message: string) => void
}

/** 章节标记渲染态的几何口径（纯函数，便于单测锁定百分比与截断）。 */
export function chapterMarkStates(
  chapters: ChapterMark[],
  totalSeconds: number,
): ChapterMarkState[] {
  const total =
    typeof totalSeconds === 'number' && Number.isFinite(totalSeconds) && totalSeconds > 0
      ? totalSeconds
      : 0
  return chapters.map((chapter) => ({
    key: `${chapter.source}:${Math.round(chapter.start * 10) / 10}`,
    leftPct: total > 0 ? Math.min((chapter.start / total) * 100, 100) : 0,
    start: chapter.start,
    label: chapter.label,
    timeText: formatCompactTime(chapter.start),
    source: chapter.source,
  }))
}

export class ChapterSync {
  private enabled = true
  private bvid: string | null = null
  private cid: number | undefined
  /** 采集是否已出结论（成功或无章节/重试耗尽）；只管采集，不再代表几何已是最新。 */
  private done = false
  private attempts = 0
  private official: ChapterMark[] = []
  private ai: SummarySegment[] = []
  /** 上次发布时使用的总时长（0 = metadata 未就绪）；用于时长变化时重算几何。 */
  private appliedTotal = 0
  /** 上次发布的刻度数：没有刻度就没有几何要重算。 */
  private appliedCount = 0
  private inFlight: Promise<void> | null = null
  private inFlightBvid: string | null = null
  /** 视频身份代际：startVideo/reset 递增，异步采集返回后比对，丢弃上一视频的迟到结果。 */
  private generation = 0

  constructor(private readonly deps: ChapterSyncDeps) {}

  /** 是否有未完成/待重算的工作（站点循环据此在启动期用紧凑节拍推进）。 */
  pending(): boolean {
    if (!this.enabled || this.bvid === null) return false
    if (!this.done) return true
    const total = this.currentTotal()
    // 采集完成但刻度还没按就绪后的时长落位：等下一拍（≤ 紧凑节拍）重算。
    return this.appliedCount > 0 && this.appliedTotal > 0 && total > 0 && total !== this.appliedTotal
  }

  /** 章节开关（设置同步）：关闭清空全部；重新打开重跑采集（缓存请求免网络重复）。 */
  setEnabled(enabled: boolean): void {
    if (enabled === this.enabled) return
    this.enabled = enabled
    if (!enabled) {
      this.reset()
      return
    }
    this.done = false
    void this.sync()
  }

  /**
   * 一次同步：bvid 变化先失效旧数据并立即清空旧刻度；采集未完成才请求数据。
   * 同一 bvid 的并发调用合并（站点循环一次事件可能连发多个 wake），避免重复请求/重复标记。
   */
  sync(): Promise<void> {
    const bvid = extractBvidFromUrl(this.deps.pageHref())
    if (!this.enabled || !bvid) {
      this.reset()
      return Promise.resolve()
    }
    if (bvid !== this.bvid) this.startVideo(bvid)
    if (this.done) return Promise.resolve()
    if (this.inFlight !== null && this.inFlightBvid === bvid) return this.inFlight
    const run = this.runCollection(bvid)
    this.inFlight = run
    this.inFlightBvid = bvid
    return run.finally(() => {
      if (this.inFlight === run) {
        this.inFlight = null
        this.inFlightBvid = null
      }
    })
  }

  /**
   * 时长就绪/变化后重算刻度百分比（事件驱动：durationchange/loadedmetadata/首次 play 等唤醒时调用）。
   * 只重算几何，不重新采集——章节数据与时长是两条独立到达的时序，缺哪条补哪条。
   */
  refreshGeometry(): void {
    if (!this.enabled || !this.done || this.appliedCount === 0) return
    const total = this.currentTotal()
    // 时长不可用/正被重置（SPA 切换瞬间）：保留上次几何，等 metadata 就绪再算，别把刻度打回 0%。
    if (total <= 0 || total === this.appliedTotal) return
    const previous = this.appliedTotal
    this.render()
    this.log(
      `[bili-helper] 章节标记：视频时长 ${previous > 0 ? `${previous}s → ` : '未就绪 → '}${this.appliedTotal}s，重算刻度`,
    )
  }

  /** 总结生成成功（ui.summarySegments 镜像变化）：缓存时间线并重上刻度。 */
  onSummaryChanged(segments: SummarySegment[]): void {
    if (!this.enabled || segments.length === 0) return
    const currentBvid = extractBvidFromUrl(this.deps.pageHref())
    const bvid = this.bvid ?? currentBvid
    if (bvid === null || currentBvid !== bvid || this.cid === undefined) return
    this.ai = segments
    void this.deps.writeCache(bvid, this.cid, segments).catch(() => {
      // 缓存写失败不影响本次渲染；下次总结成功会重写，读侧按无缓存降级。
    })
    this.render()
  }

  // ---------- 内部 ----------

  private currentTotal(): number {
    const total = this.deps.totalSeconds()
    return typeof total === 'number' && Number.isFinite(total) && total > 0 ? total : 0
  }

  /** 新视频（或首次进入）：旧的章节/总结数据立即作废，旧刻度不留在新视频进度条上。 */
  private startVideo(bvid: string): void {
    this.generation += 1
    this.bvid = bvid
    this.done = false
    this.attempts = 0
    this.official = []
    this.ai = []
    this.publish([])
    this.deps.clearSummary()
  }

  /** 没有视频页/章节关闭时的清空（幂等：重复唤醒不打重复的 publish/clear）。 */
  private reset(): void {
    this.generation += 1
    const hadState =
      this.bvid !== null || this.done || this.official.length > 0 || this.appliedCount > 0
    this.bvid = null
    this.cid = undefined
    this.done = false
    this.attempts = 0
    this.official = []
    this.ai = []
    this.appliedTotal = 0
    this.appliedCount = 0
    if (!hadState) return
    this.publish([])
    this.deps.clearSummary()
  }

  private async runCollection(bvid: string): Promise<void> {
    this.attempts += 1
    const generation = this.generation
    const stale = (): boolean =>
      this.generation !== generation ||
      this.bvid !== bvid ||
      extractBvidFromUrl(this.deps.pageHref()) !== bvid
    const meta = await this.deps.collectVideoMeta().catch(() => null)
    // 异步返回时导航可能已变（后退/快切）：不把过时结果写进当前视频，交给新 bvid 的同步。
    if (stale()) return
    if (!meta || meta.bvid !== bvid || meta.cid === undefined) {
      // 页面状态未就绪（罕见）：留待下一拍，超过上限放弃（本视频无章节标记）。
      if (this.attempts < CHAPTER_META_ATTEMPTS) return
      this.done = true
      return
    }
    const [rawPoints, cached] = await Promise.all([
      this.deps.collectViewPoints(meta).catch(() => null),
      this.deps.readCache(meta.bvid, meta.cid).catch(() => null),
    ])
    if (stale()) return
    if (rawPoints === null && this.attempts < CHAPTER_POINTS_ATTEMPTS) return // 网络瞬时失败：稍后重试
    this.cid = meta.cid
    this.official = parseViewPoints(rawPoints ?? [])
    this.ai = cached?.segments ?? []
    this.done = true
    this.render()
  }

  /** 落位刻度：几何按当前时长计算；渲染层仍按 key 增量更新（ADR-0025）。 */
  private render(): void {
    const total = this.currentTotal()
    const marks = chapterMarkStates(mergeChapterSources(this.official, this.ai), total)
    this.appliedTotal = total
    this.appliedCount = marks.length
    this.deps.publish(marks)
    this.log(
      `[bili-helper] 章节标记：官方=${this.official.length} AI=${this.ai.length} 上条=${marks.length}`,
    )
  }

  private publish(marks: ChapterMarkState[]): void {
    this.appliedCount = marks.length
    this.appliedTotal = this.currentTotal()
    this.deps.publish(marks)
  }

  private log(message: string): void {
    this.deps.log?.(message)
  }
}
