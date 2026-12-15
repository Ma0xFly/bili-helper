import { describe, expect, it } from 'vitest'
import {
  SUMMARY_AD_CONFIDENCE,
  SUMMARY_AD_FALLBACK_PRODUCT,
  mergeSummaryAdsWithPrimary,
  summarySegmentToAd,
  summarySegmentsToAds,
} from './summary-ads'
import { AUTO_SKIP_MIN_CONFIDENCE } from './ad-skip-controller'
import type { AdSegment, SummarySegment } from '../ai/port'

const PRIMARY: AdSegment = {
  start: 100,
  end: 130,
  product_name: '主来源品牌',
  ad_content: '检测结果',
  confidence: 0.9,
}

function summaryAd(start: number, end: number, product: string): AdSegment {
  return {
    start,
    end,
    product_name: product,
    ad_content: '',
    confidence: SUMMARY_AD_CONFIDENCE,
  }
}

describe('summarySegmentToAd', () => {
  it('「广告：」前缀段转为低置信 AdSegment（起止秒、品牌名、digest 兜底 ad_content）', () => {
    const segment: SummarySegment = {
      start: 1300,
      end: 1500,
      label: '广告：萌牙家推广',
      digest: '片尾为口腔护理品牌推广',
    }
    expect(summarySegmentToAd(segment)).toEqual({
      start: 1300,
      end: 1500,
      product_name: '萌牙家推广',
      ad_content: '片尾为口腔护理品牌推广',
      confidence: SUMMARY_AD_CONFIDENCE,
    })
    expect(SUMMARY_AD_CONFIDENCE).toBeLessThan(AUTO_SKIP_MIN_CONFIDENCE)
  })

  it('半角冒号「广告:」同样识别；label/product 两侧空白被 trim', () => {
    expect(
      summarySegmentToAd({ start: 0, end: 10, label: ' 广告:  某品牌  ', digest: '摘要' }),
    ).toEqual({
      start: 0,
      end: 10,
      product_name: '某品牌',
      ad_content: '摘要',
      confidence: SUMMARY_AD_CONFIDENCE,
    })
  })

  it('前缀后品牌名为空用「总结标记」兜底；缺 digest 时 ad_content 为空串', () => {
    expect(summarySegmentToAd({ start: 0, end: 10, label: '广告：' })).toEqual({
      start: 0,
      end: 10,
      product_name: SUMMARY_AD_FALLBACK_PRODUCT,
      ad_content: '',
      confidence: SUMMARY_AD_CONFIDENCE,
    })
    expect(summarySegmentToAd({ start: 0, end: 10, label: '广告:   ', digest: 'd' })?.ad_content).toBe('d')
  })

  it('仅前缀匹配：普通章节与含「广告」字样但非前缀的 label 不识别', () => {
    for (const label of ['广告行业分析', '普通章节', '广告', '推广广告：某品牌', '广告 : 某品牌', '']) {
      expect(summarySegmentToAd({ start: 0, end: 10, label })).toBeNull()
    }
  })

  it('非法区间（倒序/零长/非有限/负起点）丢弃', () => {
    const bad: SummarySegment[] = [
      { start: 10, end: 10, label: '广告：倒序' },
      { start: 20, end: 10, label: '广告：倒序' },
      { start: Number.NaN, end: 10, label: '广告：NaN' },
      { start: 0, end: Number.POSITIVE_INFINITY, label: '广告：Infinity' },
      { start: -1, end: 10, label: '广告：负数' },
    ]
    for (const segment of bad) expect(summarySegmentToAd(segment)).toBeNull()
  })

  it('批量转换只保留广告段并按 start 排序', () => {
    const segments: SummarySegment[] = [
      { start: 300, end: 330, label: '广告：后段' },
      { start: 0, end: 100, label: '普通章节' },
      { start: 100, end: 130, label: '广告: 前段', digest: '前段摘要' },
      { start: 200, end: 200, label: '广告：非法' },
    ]
    expect(summarySegmentsToAds(segments)).toEqual([
      {
        start: 100,
        end: 130,
        product_name: '前段',
        ad_content: '前段摘要',
        confidence: SUMMARY_AD_CONFIDENCE,
      },
      summaryAd(300, 330, '后段'),
    ])
  })
})

describe('mergeSummaryAdsWithPrimary', () => {
  it('总结段与主来源任意重叠（部分/包含/被包含）→ 丢弃总结段，只留主来源', () => {
    const overlapping = [
      summaryAd(120, 150, '尾叠'),
      summaryAd(110, 120, '内嵌'),
      summaryAd(100, 130, '完全重合'),
      summaryAd(90, 140, '包住主来源'),
    ]
    const merged = mergeSummaryAdsWithPrimary([PRIMARY], overlapping)
    expect(merged).toEqual([PRIMARY])
  })

  it('不重叠（含首尾相接）→ 主来源与总结段都保留并按 start 排序', () => {
    const merged = mergeSummaryAdsWithPrimary(
      [PRIMARY],
      [summaryAd(400, 430, '后段'), summaryAd(130, 150, '相接'), summaryAd(20, 50, '前段')],
    )
    expect(merged).toEqual([
      summaryAd(20, 50, '前段'),
      PRIMARY,
      summaryAd(130, 150, '相接'),
      summaryAd(400, 430, '后段'),
    ])
  })

  it('空主来源 + 总结段 → 总结段保留；主来源数组不被改写', () => {
    const primary: AdSegment[] = []
    const summary = [summaryAd(50, 80, '补充')]
    expect(mergeSummaryAdsWithPrimary(primary, summary)).toEqual(summary)
    expect(primary).toEqual([])

    const original = [PRIMARY]
    const before = [...original]
    mergeSummaryAdsWithPrimary(original, [summaryAd(200, 230, '补充')])
    expect(original).toEqual(before)
  })
})
