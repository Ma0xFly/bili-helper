// 总结广告段补充来源（ADR-0033）：总结分段中 label 以「广告：」/「广告:」开头的段
// 转为低置信 AdSegment，只作进度条广告标记补充；与主来源（去广告检测 + 用户反馈）重叠时让位。

import type { AdSegment, SummarySegment } from '../ai/port'
import { sortedAds } from './logic'

/** 总结补充段置信度：固定低于自动跳过门槛（AUTO_SKIP_MIN_CONFIDENCE = 0.7），只上标记不跳。 */
export const SUMMARY_AD_CONFIDENCE = 0.5
/** 总结广告段 label 前缀（trim 后匹配；全角/半角冒号都认）。 */
const SUMMARY_AD_PREFIXES = ['广告：', '广告:'] as const
/** 前缀后没有品牌名时的兜底展示名。 */
export const SUMMARY_AD_FALLBACK_PRODUCT = '总结标记'

/** 总结段 → 低置信 AdSegment；非广告前缀或非法区间返回 null。 */
export function summarySegmentToAd(segment: SummarySegment): AdSegment | null {
  const label = segment.label.trim()
  const prefix = SUMMARY_AD_PREFIXES.find((item) => label.startsWith(item))
  if (prefix === undefined) return null
  const { start, end } = segment
  if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end <= start) return null
  const productName = label.slice(prefix.length).trim()
  return {
    start,
    end,
    product_name: productName === '' ? SUMMARY_AD_FALLBACK_PRODUCT : productName,
    ad_content: segment.digest ?? '',
    confidence: SUMMARY_AD_CONFIDENCE,
  }
}

/** 批量转换：非广告/非法段丢弃，按 start 排序。 */
export function summarySegmentsToAds(segments: SummarySegment[]): AdSegment[] {
  const ads: AdSegment[] = []
  for (const segment of segments) {
    const ad = summarySegmentToAd(segment)
    if (ad !== null) ads.push(ad)
  }
  return sortedAds(ads)
}

/**
 * 合并主来源与总结补充段（ADR-0033）：总结段与任一主来源段任意重叠即丢弃
 * （主来源边界更精确，范围原样保留）；无重叠的追加，结果按 start 排序。
 */
export function mergeSummaryAdsWithPrimary(
  primary: AdSegment[],
  summaryAds: AdSegment[],
): AdSegment[] {
  const kept = summaryAds.filter(
    (summary) => !primary.some((ad) => summary.start < ad.end && summary.end > ad.start),
  )
  return sortedAds([...primary, ...kept])
}
