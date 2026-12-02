// 误判纠错只读统计：把本机已存的广告反馈（notAds / missedAds）聚合成
// 「按类型计数 + 最近记录」，供设置页诊断卡展示与一键清空。
//
// 为什么从既有 ad-feedback 存储派生而不是新开一个统计键：
//   - 纠错数据本来就已落在 storage.local，统计只是投影，另写一份会引入双写一致性问题；
//   - 本轮明确「不进检测写入侧」（源 issue #8 先只读），所以检测链路写反馈的代码一行不改，
//     本模块只读不写；
//   - 不新增存储键 = 不需要往配置备份里补字段，纠错统计天然不进备份。
import { AD_FEEDBACK_STORAGE_KEY, normalizeAdFeedback } from './ad-feedback'
import { browser } from '../shared/browser'

/** 最近记录展示条数上限（卡片空间有限，统计价值在计数趋势而不是逐条翻历史）。 */
export const FEEDBACK_STATS_RECENT_LIMIT = 20

export type AdFeedbackStatKind = 'notAds' | 'missedAds'

export interface AdFeedbackStatRecord {
  bvid: string
  cid: number | null
  kind: AdFeedbackStatKind
  start: number
  end: number
  /** 该视频反馈最近一次更新时间（毫秒时间戳）；用于「最近记录」排序。 */
  updatedAt: number
}

export interface AdFeedbackStats {
  /** 「不是广告」裁决的区间总数。 */
  notAdsCount: number
  /** 「漏检补标」的区间总数。 */
  missedAdsCount: number
  /** 有纠错记录的视频数。 */
  videoCount: number
  /** 最近记录：按视频更新时间倒序，同视频内按区间起点升序。 */
  recent: AdFeedbackStatRecord[]
}

export function emptyAdFeedbackStats(): AdFeedbackStats {
  return { notAdsCount: 0, missedAdsCount: 0, videoCount: 0, recent: [] }
}

/** 反馈存储键 `${bvid}:${cid}` → 展示用 {bvid,cid}；形状不可识别返回 null（脏数据丢弃）。 */
export function parseFeedbackKey(key: string): { bvid: string; cid: number | null } | null {
  const separator = key.indexOf(':')
  if (separator <= 0) return null
  const bvid = key.slice(0, separator).trim()
  if (bvid === '') return null
  const cidText = key.slice(separator + 1).trim()
  const cid = cidText === '' ? null : Number(cidText)
  return { bvid, cid: cid !== null && Number.isFinite(cid) ? cid : null }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

/**
 * 纯聚合：输入 storage 里的原始反馈 map，输出计数 + 最近记录。
 * 逐条走 ad-feedback 的读侧归一，坏形状一律忽略（统计卡不能因为一条脏数据空白）。
 */
export function aggregateAdFeedback(
  raw: unknown,
  recentLimit: number = FEEDBACK_STATS_RECENT_LIMIT,
): AdFeedbackStats {
  if (!isRecord(raw)) return emptyAdFeedbackStats()
  let notAdsCount = 0
  let missedAdsCount = 0
  let videoCount = 0
  const records: AdFeedbackStatRecord[] = []
  for (const [key, value] of Object.entries(raw)) {
    const feedback = normalizeAdFeedback(value)
    if (feedback === null) continue
    const parsedKey = parseFeedbackKey(key)
    if (parsedKey === null) continue
    videoCount += 1
    const push = (kind: AdFeedbackStatKind, intervals: readonly { start: number; end: number }[]): void => {
      for (const interval of intervals) {
        records.push({
          bvid: parsedKey.bvid,
          cid: parsedKey.cid ?? feedback.cid,
          kind,
          start: interval.start,
          end: interval.end,
          updatedAt: feedback.updatedAt,
        })
      }
    }
    notAdsCount += feedback.notAds.length
    missedAdsCount += feedback.missedAds.length
    push('notAds', feedback.notAds)
    push('missedAds', feedback.missedAds)
  }
  records.sort(
    (left, right) =>
      right.updatedAt - left.updatedAt ||
      left.bvid.localeCompare(right.bvid) ||
      left.start - right.start,
  )
  return {
    notAdsCount,
    missedAdsCount,
    videoCount,
    recent: records.slice(0, Math.max(0, recentLimit)),
  }
}

/** 只读取统计：读失败按空统计降级（与诊断卡其它数据源同口径），绝不写存储。 */
export async function readAdFeedbackStats(): Promise<AdFeedbackStats> {
  try {
    const result = (await browser.storage.local.get(AD_FEEDBACK_STORAGE_KEY)) as Record<
      string,
      unknown
    >
    return aggregateAdFeedback(result[AD_FEEDBACK_STORAGE_KEY])
  } catch {
    return emptyAdFeedbackStats()
  }
}

/**
 * 一键清空纠错记录：只删广告反馈这一个键（词库、配置、诊断等不受影响）。
 * 失败让调用方感知（设置页红字提示）——清空不成功却显示「已清空」会让用户误以为数据已删。
 */
export async function clearAdFeedbackStats(): Promise<void> {
  await browser.storage.local.remove(AD_FEEDBACK_STORAGE_KEY)
}
