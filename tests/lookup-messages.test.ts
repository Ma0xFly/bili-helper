// 设置页「BV 号 + 时间点提取」的失败文案表单测：数据层只给 code，这里锁用户可读话术。
import { describe, expect, it } from 'vitest'
import { formatCorpusLookupFailure } from '../entrypoints/options/lookup-messages'
import type { CorpusLookupFailure } from '../modules/ai/corpus-lookup'

describe('formatCorpusLookupFailure：结构化失败 → 用户可读文案', () => {
  it('输入类失败点名格式，不把 raw code 透给用户', () => {
    expect(formatCorpusLookupFailure({ ok: false, kind: 'invalid', code: 'bad-bvid' })).toContain(
      'BV 号格式不对',
    )
    expect(formatCorpusLookupFailure({ ok: false, kind: 'invalid', code: 'bad-time' })).toContain(
      '时间点格式不对',
    )
  })

  it('采集类失败区分没视频/没 cid/没语料/底层错误', () => {
    expect(formatCorpusLookupFailure({ ok: false, kind: 'collect', code: 'no-video' })).toContain(
      '没拿到视频信息',
    )
    expect(formatCorpusLookupFailure({ ok: false, kind: 'collect', code: 'no-cid' })).toContain('cid')
    expect(formatCorpusLookupFailure({ ok: false, kind: 'collect', code: 'no-sources' })).toContain(
      '字幕或弹幕',
    )
    expect(
      formatCorpusLookupFailure({
        ok: false,
        kind: 'collect',
        code: 'collect-failed',
        detail: { message: '网络断了' },
      }),
    ).toContain('网络断了')
  })

  it('时间类失败在 UI 层格式化：超出时长与空窗口都显示 HH:MM:SS', () => {
    expect(
      formatCorpusLookupFailure({
        ok: false,
        kind: 'invalid',
        code: 'out-of-range',
        detail: { duration: 600 },
      }),
    ).toContain('00:10:00')
    expect(
      formatCorpusLookupFailure({
        ok: false,
        kind: 'empty',
        code: 'empty-window',
        detail: { start: 170, end: 230 },
      }),
    ).toContain('00:02:50–00:03:50')
  })
})
