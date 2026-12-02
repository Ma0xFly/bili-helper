// 误判纠错只读统计：从既有 ad-feedback 存储派生计数与最近记录；只读，不新增存储键。
// 覆盖：空/脏数据、两类计数、最近记录排序与截断、清空只删反馈键且不动其它数据。
import { describe, expect, it, vi } from 'vitest'
import {
  AD_FEEDBACK_STORAGE_KEY,
  type AdFeedback,
} from './ad-feedback'
import {
  FEEDBACK_STATS_RECENT_LIMIT,
  aggregateAdFeedback,
  clearAdFeedbackStats,
  emptyAdFeedbackStats,
  parseFeedbackKey,
  readAdFeedbackStats,
} from './feedback-stats'

function feedback(patch: Partial<AdFeedback> = {}): AdFeedback {
  return { cid: 111, notAds: [], missedAds: [], updatedAt: 1000, ...patch }
}

describe('aggregateAdFeedback（只读聚合）', () => {
  it('空/非对象输入：返回全零空统计', () => {
    expect(aggregateAdFeedback(undefined)).toEqual(emptyAdFeedbackStats())
    expect(aggregateAdFeedback(null)).toEqual(emptyAdFeedbackStats())
    expect(aggregateAdFeedback([])).toEqual(emptyAdFeedbackStats())
    expect(aggregateAdFeedback({})).toEqual(emptyAdFeedbackStats())
  })

  it('按「不是广告 / 漏检补标」聚合计数，并给出视频数', () => {
    const stats = aggregateAdFeedback({
      'BV1xx411c7mD:111': feedback({
        notAds: [{ start: 10, end: 20 }, { start: 30, end: 40 }],
        missedAds: [{ start: 100, end: 120 }],
        updatedAt: 3000,
      }),
      'BV2xx411c7mE:222': feedback({
        cid: 222,
        missedAds: [{ start: 5, end: 9 }],
        updatedAt: 2000,
      }),
      'BV3xx411c7mF:333': feedback({
        cid: 333,
        notAds: [{ start: 50, end: 60 }],
        updatedAt: 1000,
      }),
    })
    expect(stats.notAdsCount).toBe(3)
    expect(stats.missedAdsCount).toBe(2)
    expect(stats.videoCount).toBe(3)
    expect(stats.recent).toHaveLength(5)
  })

  it('最近记录：视频按更新时间倒序，记录带 bvid/cid/区间/类型', () => {
    const stats = aggregateAdFeedback({
      'BV1xx411c7mD:111': feedback({
        notAds: [{ start: 10, end: 20 }],
        missedAds: [{ start: 100, end: 120 }],
        updatedAt: 3000,
      }),
      'BV2xx411c7mE:222': feedback({
        cid: 222,
        notAds: [{ start: 50, end: 60 }],
        updatedAt: 1000,
      }),
    })
    expect(stats.recent.slice(0, 2).map((item) => item.bvid)).toEqual([
      'BV1xx411c7mD',
      'BV1xx411c7mD',
    ])
    expect(stats.recent[0]).toEqual({
      bvid: 'BV1xx411c7mD',
      cid: 111,
      kind: 'notAds',
      start: 10,
      end: 20,
      updatedAt: 3000,
    })
    expect(stats.recent[2]).toEqual({
      bvid: 'BV2xx411c7mE',
      cid: 222,
      kind: 'notAds',
      start: 50,
      end: 60,
      updatedAt: 1000,
    })
  })

  it('最近记录按上限截断', () => {
    const notAds = Array.from({ length: FEEDBACK_STATS_RECENT_LIMIT + 5 }, (_item, index) => ({
      start: index,
      end: index + 1,
    }))
    const stats = aggregateAdFeedback({ 'BV1xx411c7mD:111': feedback({ notAds }) })
    expect(stats.notAdsCount).toBe(FEEDBACK_STATS_RECENT_LIMIT + 5)
    expect(stats.recent).toHaveLength(FEEDBACK_STATS_RECENT_LIMIT)
  })

  it('脏数据：坏条目/坏键/空区间被忽略，不影响其余记录', () => {
    const stats = aggregateAdFeedback({
      'BV1xx411c7mD:111': feedback({ notAds: [{ start: 10, end: 20 }] }),
      '没有冒号的键': feedback(),
      ':111': feedback(),
      'BVbad:abc': feedback(),
      'BVempty:': '不是对象',
      'BVbadintervals:222': { cid: 222, notAds: [{ start: 20, end: 20 }], missedAds: [], updatedAt: 0 },
    })
    expect(stats.notAdsCount).toBe(1)
    expect(stats.videoCount).toBe(1)
    expect(stats.recent).toHaveLength(1)
  })
})

describe('parseFeedbackKey', () => {
  it('解析 bvid:cid；空 cid 归 null；坏键返回 null', () => {
    expect(parseFeedbackKey('BV1xx411c7mD:111')).toEqual({ bvid: 'BV1xx411c7mD', cid: 111 })
    expect(parseFeedbackKey('BV1xx411c7mD:')).toEqual({ bvid: 'BV1xx411c7mD', cid: null })
    expect(parseFeedbackKey('BV1xx411c7mD:abc')).toEqual({ bvid: 'BV1xx411c7mD', cid: null })
    expect(parseFeedbackKey(':111')).toBeNull()
    expect(parseFeedbackKey('没有冒号')).toBeNull()
  })
})

describe('readAdFeedbackStats（只读 storage.local）', () => {
  it('从本机存储读出并聚合；只 get 反馈键，不写任何东西', async () => {
    await chrome.storage.local.set({
      [AD_FEEDBACK_STORAGE_KEY]: {
        'BV1xx411c7mD:111': feedback({
          notAds: [{ start: 10, end: 20 }],
          missedAds: [{ start: 100, end: 120 }],
        }),
      },
    })
    const setSpy = chrome.storage.local.set as unknown as ReturnType<typeof vi.fn>
    setSpy.mockClear()

    const stats = await readAdFeedbackStats()
    expect(stats.notAdsCount).toBe(1)
    expect(stats.missedAdsCount).toBe(1)
    expect(setSpy).not.toHaveBeenCalled()
  })

  it('读失败按空统计降级（统计卡不因此报错）', async () => {
    const getSpy = chrome.storage.local.get as unknown as ReturnType<typeof vi.fn>
    getSpy.mockRejectedValueOnce(new Error('storage unavailable'))
    expect(await readAdFeedbackStats()).toEqual(emptyAdFeedbackStats())
  })
})

describe('clearAdFeedbackStats（一键清空）', () => {
  it('只删广告反馈键，其它本机数据（如词库）不受影响', async () => {
    await chrome.storage.local.set({
      [AD_FEEDBACK_STORAGE_KEY]: { 'BV1xx411c7mD:111': feedback() },
      biliHelperUserCorpus: [{ text: '某品牌', category: 'scripts' }],
    })
    await clearAdFeedbackStats()
    const raw = (await chrome.storage.local.get(null)) as Record<string, unknown>
    expect(raw[AD_FEEDBACK_STORAGE_KEY]).toBeUndefined()
    expect(raw.biliHelperUserCorpus).toEqual([{ text: '某品牌', category: 'scripts' }])
    expect(aggregateAdFeedback({})).toEqual(emptyAdFeedbackStats())
  })

  it('清空失败向上抛出，由设置页给红字提示', async () => {
    const removeSpy = chrome.storage.local.remove as unknown as ReturnType<typeof vi.fn>
    removeSpy.mockRejectedValueOnce(new Error('quota'))
    await expect(clearAdFeedbackStats()).rejects.toThrow('quota')
  })
})
