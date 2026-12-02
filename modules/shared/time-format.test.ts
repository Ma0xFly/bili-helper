import { describe, expect, it } from 'vitest'
import { formatClockTime, formatDateTimeMinute } from './time-format'

describe('UI 时间格式化（数据层只存时间戳，展示层共用一份）', () => {
  it('HH:MM:SS 与 YYYY-MM-DD HH:MM 按本地时区补零', () => {
    const stamp = new Date(2026, 0, 2, 3, 4, 5).getTime()
    expect(formatClockTime(stamp)).toBe('03:04:05')
    expect(formatDateTimeMinute(stamp)).toBe('2026-01-02 03:04')
  })

  it('非法时间戳返回占位符，不把 NaN 漏进界面', () => {
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      expect(formatClockTime(bad)).toBe('--:--:--')
      expect(formatDateTimeMinute(bad)).toBe('---- --:--')
    }
  })
})
