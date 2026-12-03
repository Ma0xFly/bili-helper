import { describe, expect, it } from 'vitest'
import {
  CHAT_TURN_LIMIT,
  adSegmentLabel,
  buildContextUserMessage,
  cacheAgeLabel,
  mergeSegmentsWithAds,
  panelErrorCopy,
  parseCitation,
  splitCitations,
  splitSummaryLead,
  trimChatHistory,
} from './panel-logic'
import type { AdSegment, AiContext, SummarySegment } from './port'

const VIDEO: AiContext['video'] = { bvid: 'BV1xx', cid: 1, title: '测试视频', duration: 600 }

function segment(start: number, end: number, label: string): SummarySegment {
  return { start, end, label }
}

function ad(start: number, end: number): AdSegment {
  return { start, end, product_name: 'P', ad_content: '', confidence: 0.9 }
}

describe('mergeSegmentsWithAds', () => {
  it('无 ads：纯分段且按 start 排序', () => {
    const merged = mergeSegmentsWithAds(
      [segment(30, 60, '后'), segment(0, 30, '前')],
      [],
    )
    expect(merged.map((s) => s.label)).toEqual(['前', '后'])
    expect(merged.every((s) => !s.isAd)).toBe(true)
  })

  it('落入广告区间的分段打 isAd（重叠/包含/被包含均判定）', () => {
    const merged = mergeSegmentsWithAds(
      [
        segment(0, 20, '开场'),
        segment(20, 40, '恰饭段'), // 与广告完全重叠
        segment(100, 130, '含广告大段'), // 广告在其内部
        segment(180, 200, '后半程'),
      ],
      [ad(20, 40), ad(105, 120)],
    )
    expect(merged[0]).toMatchObject({ label: '开场', isAd: false })
    expect(merged[1]).toMatchObject({ label: '恰饭段', isAd: true })
    expect(merged[2]).toMatchObject({ label: '含广告大段', isAd: true })
    expect(merged[3]).toMatchObject({ label: '后半程', isAd: false })
  })

  it('首尾相接不算重叠（分段结束 = 广告开始）', () => {
    const merged = mergeSegmentsWithAds([segment(0, 20, '前')], [ad(20, 40)])
    expect(merged[0]?.isAd).toBe(false)
  })
})

describe('adSegmentLabel', () => {
  it('标区间提示（至 HH:MM:SS）', () => {
    expect(adSegmentLabel('恰饭段：某会员推广', 580)).toBe(
      '恰饭段：某会员推广（至 00:09:40）',
    )
  })

  it('已含「至」字不重复追加', () => {
    expect(adSegmentLabel('恰饭段（至 00:09:40）', 580)).toBe('恰饭段（至 00:09:40）')
  })
})

describe('splitSummaryLead', () => {
  it('首段与列表之间折叠：说话句留在导语，列表进 rest', () => {
    expect(splitSummaryLead('一句话总结：讲了三件事。\n\n- 要点一\n- 要点二')).toEqual({
      lead: '一句话总结：讲了三件事。',
      rest: '- 要点一\n- 要点二',
    })
  })

  it('列表前没有空行也能切（模型输出常见形态）', () => {
    expect(splitSummaryLead('先说结论。\n- 要点一')).toEqual({
      lead: '先说结论。',
      rest: '- 要点一',
    })
  })

  it('标题也算块级结构：标题前导语保留在 lead', () => {
    expect(splitSummaryLead('导语一句。\n\n## 核心要点\n\n正文')).toEqual({
      lead: '导语一句。',
      rest: '## 核心要点\n\n正文',
    })
  })

  it('纯列表/单段正文不折叠（rest 为空）', () => {
    expect(splitSummaryLead('- 只有要点\n- 没有导语')).toEqual({
      lead: '- 只有要点\n- 没有导语',
      rest: '',
    })
    expect(splitSummaryLead('只有一段话。')).toEqual({ lead: '只有一段话。', rest: '' })
    expect(splitSummaryLead('')).toEqual({ lead: '', rest: '' })
  })
})

describe('parseCitation / splitCitations', () => {
  it('字幕记法：取引用点 mm:ss（含 ⧸ 行范围变体）', () => {
    expect(parseCitation('字幕', '12:30⧸12:30–13:05')).toEqual({
      kind: 'subtitle',
      seconds: 750,
      label: '字幕 12:30',
    })
    expect(parseCitation('字幕', '01:05–01:12')).toEqual({
      kind: 'subtitle',
      seconds: 65,
      label: '字幕 01:05',
    })
  })

  it('弹幕记法：123s 提取秒数（支持小数）', () => {
    expect(parseCitation('弹幕', '123s')).toEqual({ kind: 'danmaku', seconds: 123, label: '弹幕 123s' })
    expect(parseCitation('弹幕', '45.5s')).toEqual({ kind: 'danmaku', seconds: 45.5, label: '弹幕 45.5s' })
  })

  it('非法记法（无秒数/秒位超 59）回退 null', () => {
    expect(parseCitation('字幕', '不清楚')).toBeNull()
    expect(parseCitation('字幕', '12:99')).toBeNull()
    expect(parseCitation('弹幕', 'x')).toBeNull()
  })

  it('splitCitations 切成 markdown 与 citation 交替序列，无效记法保持原文', () => {
    const parts = splitCitations(
      '两处：〔字幕 12:30〕与〔弹幕 123s〕；〔字幕 到这里看不清〕留在文本里。',
    )
    expect(parts).toEqual([
      { type: 'markdown', markdown: '两处：' },
      { type: 'citation', citation: { kind: 'subtitle', seconds: 750, label: '字幕 12:30' } },
      { type: 'markdown', markdown: '与' },
      { type: 'citation', citation: { kind: 'danmaku', seconds: 123, label: '弹幕 123s' } },
      { type: 'markdown', markdown: '；〔字幕 到这里看不清〕留在文本里。' },
    ])
  })

  it('无记法的纯文本整体作为 markdown 段', () => {
    expect(splitCitations('普通回答。')).toEqual([{ type: 'markdown', markdown: '普通回答。' }])
  })
})

describe('trimChatHistory / buildContextUserMessage', () => {
  const context: AiContext = {
    video: VIDEO,
    subtitles: [{ start: 0, end: 2, text: '你好' }],
    danmaku: [],
    comments: [],
  }

  it('上下文首条经 buildChatMessages 装配（含字幕资料）', () => {
    const message = buildContextUserMessage(context)
    expect(message.role).toBe('user')
    expect(message.content).toContain('BV1xx')
    expect(message.content).toContain('[00:00] 你好')
  })

  it('未超上限原样返回副本', () => {
    const messages = Array.from({ length: 5 }, (_, i) => ({
      role: i % 2 === 0 ? ('user' as const) : ('assistant' as const),
      content: `m${i}`,
    }))
    const trimmed = trimChatHistory(messages)
    expect(trimmed).toEqual(messages)
    expect(trimmed).not.toBe(messages)
  })

  it('超上限裁剪最旧轮次、保留上下文首条', () => {
    const messages = [
      { role: 'user' as const, content: 'ctx' },
      ...Array.from({ length: 30 }, (_, i) => ({
        role: i % 2 === 0 ? ('user' as const) : ('assistant' as const),
        content: `t${i}`,
      })),
    ]
    const trimmed = trimChatHistory(messages, CHAT_TURN_LIMIT)
    expect(trimmed.length).toBe(CHAT_TURN_LIMIT)
    expect(trimmed[0]?.content).toBe('ctx')
    // 最旧轮次被裁掉，最新轮次保留。
    expect(trimmed.map((m) => m.content)).not.toContain('t0')
    expect(trimmed.at(-1)?.content).toBe('t29')
  })

  it('上限边界：恰好上限不裁', () => {
    const messages = Array.from({ length: CHAT_TURN_LIMIT }, (_, i) => ({
      role: 'user' as const,
      content: `m${i}`,
    }))
    expect(trimChatHistory(messages)).toHaveLength(CHAT_TURN_LIMIT)
  })

  it('limit===1：只保留上下文首条（索引 0 永不被裁）', () => {
    const messages = [
      { role: 'user' as const, content: 'ctx' },
      { role: 'user' as const, content: 't1' },
      { role: 'assistant' as const, content: 't2' },
    ]
    expect(trimChatHistory(messages, 1)).toEqual([{ role: 'user', content: 'ctx' }])
  })
})

describe('panelErrorCopy（EXPERIENCE 文案表）', () => {
  it('network', () => {
    const copy = panelErrorCopy({ kind: 'network', message: 'x' })
    expect(copy.title).toBe('AI 掉线了，去看看端点设置？')
    expect(copy.hint).toContain('系统代理')
  })

  it('http 带状态码且 5xx 提示稍后重试', () => {
    expect(panelErrorCopy({ kind: 'http', status: 404, message: 'x' }).title).toBe(
      '端点返回了 404，去设置里看看？',
    )
    expect(panelErrorCopy({ kind: 'http', status: 502, message: 'x' }).hint).toContain('稍后重试')
  })

  it('auth / parse / config', () => {
    expect(panelErrorCopy({ kind: 'auth', message: 'x' }).title).toBe(
      'API Key 好像不对，去设置里核对一下？',
    )
    expect(panelErrorCopy({ kind: 'parse', message: 'x' }).title).toBe(
      'AI 的回答没看懂（格式不对），再试一次？',
    )
    const config = panelErrorCopy({ kind: 'config', message: 'x' })
    expect(config.title).toBe('还没配置端点，先去设置页填一下？')
    expect(config.withSettingsLink).toBe(true)
  })
})

describe('错误文案：http 无状态码与 parse 具体原因', () => {
  it('http 无状态码（HTTP 200 + 业务错误体）用通用文案，不再拼出「端点返回了 错误」', () => {
    const copy = panelErrorCopy({ kind: 'http', message: 'invalid token（code 401）' })
    expect(copy.title).toBe('端点返回了错误，去设置里看看？')
    expect(copy.title).not.toContain(' 错误')
  })

  it('parse 失败把具体原因带进提示（如推理模型只回思考过程）', () => {
    const copy = panelErrorCopy({
      kind: 'parse',
      message: '端点只返回了思考过程（reasoning_content），没有正式回答——这是推理模型的行为。',
    })
    expect(copy.hint).toContain('推理模型')
    expect(copy.title).toContain('没看懂')
  })

  it('parse 失败无具体原因时保持通用提示不变', () => {
    const copy = panelErrorCopy({ kind: 'parse', message: '' })
    expect(copy.hint).toContain('诊断记录')
  })
})

describe('panelErrorCopy：auto 运行模式失败口径（ADR-0003）', () => {
  it('流开始前失败：提示已自动回退到本地直连（本地也失败才会看到错误卡）', () => {
    const copy = panelErrorCopy(
      { kind: 'network', message: '服务器流式响应在传输中中断' },
      { mode: 'auto', streamStarted: false },
    )
    expect(copy.hint).toContain('已自动回退到浏览器直连')
    expect(copy.hint).not.toContain('不会自动重试')
  })

  it('流已开始失败：提示这是终态、不会自动重试或换源', () => {
    const copy = panelErrorCopy(
      { kind: 'network', message: '服务器流式响应在传输中中断' },
      { mode: 'auto', streamStarted: true },
    )
    expect(copy.hint).toContain('不会自动重试')
    expect(copy.hint).toContain('流已开始')
    expect(copy.hint).not.toContain('已自动回退')
  })

  it('local / server 模式与不传上下文时保持原文案（auto 口径不扩散）', () => {
    const info = { kind: 'network' as const, message: 'x' }
    const base = panelErrorCopy(info)
    expect(panelErrorCopy(info, { mode: 'local' })).toEqual(base)
    expect(panelErrorCopy(info, { mode: 'server' })).toEqual(base)
    expect(base.hint).not.toContain('自动回退')
    expect(base.hint).not.toContain('不会自动重试')
  })
})

describe('cacheAgeLabel（总结缓存回显文案）', () => {
  const NOW = Date.UTC(2026, 0, 2, 12, 0, 0)

  it('刚刚 / 分钟 / 小时 / 昨天 / 天', () => {
    expect(cacheAgeLabel(NOW - 10_000, NOW)).toBe('刚刚')
    expect(cacheAgeLabel(NOW - 5 * 60_000, NOW)).toBe('5 分钟前')
    expect(cacheAgeLabel(NOW - 3 * 3_600_000, NOW)).toBe('3 小时前')
    expect(cacheAgeLabel(NOW - 26 * 3_600_000, NOW)).toBe('昨天')
    expect(cacheAgeLabel(NOW - 3 * 24 * 3_600_000, NOW)).toBe('3 天前')
  })

  it('非法时间戳降级', () => {
    expect(cacheAgeLabel(Number.NaN, NOW)).toBe('未知时间')
    // 未来时间（时钟回拨）按刚刚处理。
    expect(cacheAgeLabel(NOW + 60_000, NOW)).toBe('刚刚')
  })
})
