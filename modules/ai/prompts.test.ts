import { describe, expect, it } from 'vitest'
import {
  buildChatMessages,
  buildSummaryMessages,
  extractJson,
  formatTimecode,
  parseDetectAdResponse,
  parseSummarizeResponse,
  renderAiContext,
  renderCachedSummaryContext,
  SUMMARY_CONTEXT_HEADING,
  SUMMARY_CONTEXT_LINE_MAX_CHARS,
  SUMMARY_CONTEXT_SEGMENTS_MAX,
  SUMMARY_CONTEXT_SUMMARY_MAX_CHARS,
  SUMMARY_CONTEXT_TOTAL_MAX_CHARS,
} from './prompts'
import type { AiContext, SummarySegment } from './port'

const CONTEXT: AiContext = {
  video: { bvid: 'BV1xx411c7mD', cid: 1, title: '降噪耳机横评', duration: 600 },
  subtitles: [
    { start: 5, end: 12, text: '大家好，今天横评八款耳机' },
    { start: 492, end: 580, text: '感谢某音乐 App 赞助本视频' },
  ],
  danmaku: [{ time: 30, text: '前排！' }],
  comments: [{ top: { text: '讲得很好' } }],
}

describe('formatTimecode', () => {
  it('秒转 mm:ss 时间码（时间单位秒是端口铁律，UI 层才做 HH:MM:SS）', () => {
    expect(formatTimecode(0)).toBe('00:00')
    expect(formatTimecode(7)).toBe('00:07')
    expect(formatTimecode(65)).toBe('01:05')
    expect(formatTimecode(3599)).toBe('59:59')
    expect(formatTimecode(-3)).toBe('00:00')
    // 坏时间戳（NaN/Infinity）不得产出「NaN:NaN」。
    expect(formatTimecode(Number.NaN)).toBe('00:00')
    expect(formatTimecode(Number.POSITIVE_INFINITY)).toBe('00:00')
  })
})

describe('总结提示词', () => {
  it('system 含「只依据给定资料/禁止编造/资料不足明说」红线与 JSON 输出协议', () => {
    const messages = buildSummaryMessages({ ...CONTEXT })
    const system = messages[0]?.content ?? ''
    expect(system).toContain('只依据给定资料')
    expect(system).toContain('严禁编造')
    expect(system).toContain('资料不足')
    expect(system).toContain('"summary"')
    expect(system).toContain('"segments"')
    expect(system).toContain('"points"')
    expect(system).toContain('「广告：」前缀')
    expect(system).toContain('非推广分段不要以「广告」开头')
  })

  it('user 携带视频标题、字幕文本与时间码', () => {
    const messages = buildSummaryMessages({ ...CONTEXT })
    const user = messages[1]?.content ?? ''
    expect(user).toContain('降噪耳机横评')
    expect(user).toContain('[00:05] 大家好，今天横评八款耳机')
    expect(user).toContain('[30s] 前排！')
  })

  it('输出协议要求 summary 与 segments 放在同一个 JSON 对象内', () => {
    const messages = buildSummaryMessages({ ...CONTEXT })
    const system = messages[0]?.content ?? ''
    expect(system).toContain(
      'summary 与 segments 必须放在同一个 JSON 对象内，不要拆成多个对象输出',
    )
  })
})

describe('提问提示词', () => {
  it('system 含「只依据资料/溯源标注/资料不足」要求', () => {
    const messages = buildChatMessages({ messages: [{ role: 'user', content: '精华片段在哪？' }], context: CONTEXT })
    const system = messages[0]?.content ?? ''
    expect(system).toContain('只依据下面提供的视频资料')
    expect(system).toContain('溯源标注')
    expect(system).toContain('〔字幕 mm:ss–mm:ss〕')
    expect(system).toContain('资料不足')
  })

  it('装配顺序：system → 上下文 user → 调用方会话轮次', () => {
    const messages = buildChatMessages({
      messages: [
        { role: 'user', content: '第一问' },
        { role: 'assistant', content: '第一答' },
        { role: 'user', content: '追问' },
      ],
      context: CONTEXT,
    })
    expect(messages.map((m) => m.role)).toEqual(['system', 'user', 'user', 'assistant', 'user'])
    const contextMessage = messages[1]?.content ?? ''
    expect(contextMessage).toContain('只能依据这些资料')
    expect(contextMessage).toContain('评论：')
    expect(messages[2]?.content).toBe('第一问')
    expect(messages[4]?.content).toBe('追问')
  })
})

describe('renderAiContext', () => {
  it('标题/字幕/弹幕/评论分区渲染，字幕带 mm:ss 时间码', () => {
    const text = renderAiContext(CONTEXT)
    expect(text).toContain('降噪耳机横评')
    expect(text).toContain('[00:05] 大家好')
    expect(text).toContain('[30s] 前排！')
    expect(text).toContain('- 讲得很好')
  })
})

describe('extractJson', () => {
  it('整段合法 JSON 直接解析', () => {
    expect(extractJson('{"a":1}')).toEqual({ a: 1 })
  })

  it('剥 ```json 围栏后解析', () => {
    expect(extractJson('```json\n{"a":1}\n```')).toEqual({ a: 1 })
  })

  it('夹杂前后口水的 JSON 取首尾花括号截取', () => {
    expect(extractJson('好的，如下：{"summary":"s","segments":[]} 希望有帮助')).toEqual({
      summary: 's',
      segments: [],
    })
  })

  it('无法解析返回 null', () => {
    expect(extractJson('完全不是 JSON')).toBeNull()
    expect(extractJson('')).toBeNull()
  })

  it('多个连续顶层对象按顶层字段合并', () => {
    const text =
      '{"summary":"s"}\n' +
      '{"segments":[{"start":0,"end":10,"label":"开场"}]}'
    expect(extractJson(text)).toEqual({
      summary: 's',
      segments: [{ start: 0, end: 10, label: '开场' }],
    })
  })

  it('围栏、空白与对象间少量口水不影响多对象合并', () => {
    const text =
      '好的，如下：\n```json\n' +
      '{"summary":"s"}\n\n' +
      '下面是分段：\n' +
      '{"segments":[{"start":0,"end":10,"label":"开场"}]}\n' +
      '```\n希望有帮助'
    expect(extractJson(text)).toEqual({
      summary: 's',
      segments: [{ start: 0, end: 10, label: '开场' }],
    })
  })

  it('围栏对象后还有额外顶层对象时合并全部', () => {
    const text =
      '```json\n{"summary":"s"}\n```\n' +
      '{"segments":[{"start":0,"end":10,"label":"开场"}]}'
    expect(extractJson(text)).toEqual({
      summary: 's',
      segments: [{ start: 0, end: 10, label: '开场' }],
    })
  })

  it('分别围栏的两个顶层对象同样合并', () => {
    const text =
      '```json\n{"summary":"s"}\n```\n' +
      '```json\n{"segments":[{"start":0,"end":10,"label":"开场"}]}\n```'
    expect(extractJson(text)).toEqual({
      summary: 's',
      segments: [{ start: 0, end: 10, label: '开场' }],
    })
  })

  it('围栏内的数组或标量保持原样返回', () => {
    expect(extractJson('```json\n[{"a":1},{"b":2}]\n```')).toEqual([{ a: 1 }, { b: 2 }])
    expect(extractJson('```json\n42\n```')).toBe(42)
  })

  it('不把 JSON 数组或非法外层对象里的嵌套对象当顶层合并', () => {
    expect(extractJson('前言 [{"a":1},{"b":2}] 后记')).toBeNull()
    expect(extractJson('{broken: {"a":1}, other: {"b":2}}')).toBeNull()
  })

  it('多个对象的同名数组字段按顺序累计（与流式解析一致）', () => {
    const text =
      JSON.stringify({ summary: 's', segments: [{ start: 0, end: 10, label: '开场' }] }) +
      '\n' +
      JSON.stringify({ segments: [{ start: 10, end: 20, label: '正片' }] })
    expect(extractJson(text)).toEqual({
      summary: 's',
      segments: [
        { start: 0, end: 10, label: '开场' },
        { start: 10, end: 20, label: '正片' },
      ],
    })
  })
})

describe('parseSummarizeResponse（先解析后退化）', () => {
  it('形状完整时返回结构', () => {
    const result = parseSummarizeResponse(
      JSON.stringify({
        summary: '一句话总结',
        segments: [
          { start: 0, end: 10, label: '开场' },
          { start: 492, end: 580, label: '广告：音乐 App 推广' },
        ],
      }),
    )
    expect(result).toEqual({
      summary: '一句话总结',
      segments: [
        { start: 0, end: 10, label: '开场' },
        { start: 492, end: 580, label: '广告：音乐 App 推广' },
      ],
    })
  })

  it('非法 segment 条目被丢弃，合法条目保留', () => {
    const result = parseSummarizeResponse(
      JSON.stringify({
        summary: 's',
        segments: [{ start: 'x', end: 10, label: '坏' }, { start: 4, end: 9, label: '好' }],
      }),
    )
    expect(result.segments).toEqual([{ start: 4, end: 9, label: '好' }])
  })

  it('合法 JSON 缺 segments 或 segments 非数组时保留正文，不把 raw JSON 当 summary', () => {
    const missing = parseSummarizeResponse(JSON.stringify({ summary: '只有正文，没有分段' }))
    expect(missing).toEqual({ summary: '只有正文，没有分段', segments: [] })

    const wrongType = parseSummarizeResponse(
      JSON.stringify({ summary: '正文还在', segments: 'oops' }),
    )
    expect(wrongType).toEqual({ summary: '正文还在', segments: [] })
  })

  it('脏 JSON 错位大括号：字段级恢复 summary 与 segments，正文中的键名/括号/转义引号不误判', () => {
    const summary = '正文提到 "segments" 键、转义引号 \\" 以及 } ] 花括号。'
    const segmentsRaw = JSON.stringify([
      {
        start: 0,
        end: 10,
        label: ' 开场 ',
        digest: ' 摘要 ',
        points: [{ start: 5, text: ' 要点 ' }],
      },
      { start: 10, end: 20, label: '正片' },
      { start: 'x', end: 20, label: '坏段' },
    ])
    // 模型真实脏输出：summary 后多一个 '}'，再接 ', "segments": [...]}'。
    const raw = `{"summary": ${JSON.stringify(summary)}}, "segments": ${segmentsRaw}}`
    const expected = {
      summary,
      segments: [
        { start: 0, end: 10, label: '开场', digest: '摘要', points: [{ start: 5, text: '要点' }] },
        { start: 10, end: 20, label: '正片' },
      ],
    }
    expect(parseSummarizeResponse(raw)).toEqual(expected)
    expect(parseSummarizeResponse(`\`\`\`json\n${raw}\n\`\`\``)).toEqual(expected)
  })

  it('前导说明 + 围栏脏 JSON 也能字段级恢复 summary 与 segments', () => {
    const summary = '带前导说明的围栏脏正文，提到 "segments" 与 } 括号。'
    const segmentsRaw = JSON.stringify([
      { start: 0, end: 30, label: ' 开场 ' },
      { start: 30, end: 60, label: '正文' },
    ])
    const dirty = `{"summary": ${JSON.stringify(summary)}}, "segments": ${segmentsRaw}}`
    const raw = `以下是总结：\n\`\`\`json\n${dirty}\n\`\`\``
    expect(parseSummarizeResponse(raw)).toEqual({
      summary,
      segments: [
        { start: 0, end: 30, label: '开场' },
        { start: 30, end: 60, label: '正文' },
      ],
    })
  })

  it('脏 JSON 的 segments 截断/损坏时仍恢复 summary，不退化原始 JSON', () => {
    const summary = '正文提到 "segments" 与 } ] 但分段被截断。'
    const raw = `{"summary": ${JSON.stringify(summary)}}, "segments": [{"start": 0, "end": 10, "label": "开场"}`
    expect(parseSummarizeResponse(raw)).toEqual({ summary, segments: [] })
  })

  it('纯文本里出现 "summary" 字样不被误当 JSON 字段截走', () => {
    const plain = '模型直接输出的纯文本总结，里面提到 "summary" 和 "segments" 字段名。'
    expect(parseSummarizeResponse(plain)).toEqual({ summary: plain, segments: [] })
  })

  it('JSON 不可解析/形状不对时退化为原文 summary、segments 空', () => {
    const degraded = parseSummarizeResponse('模型直接输出的一段文字总结。')
    expect(degraded).toEqual({ summary: '模型直接输出的一段文字总结。', segments: [] })

    const wrongShape = parseSummarizeResponse(JSON.stringify({ nope: true }))
    expect(wrongShape).toEqual({ summary: JSON.stringify({ nope: true }), segments: [] })
  })

  it('两个连续对象（summary 对象 + segments 对象）合并为正常结构', () => {
    const raw =
      JSON.stringify({ summary: '一句话总结' }) +
      '\n' +
      JSON.stringify({
        segments: [
          { start: 0, end: 57, label: '记忆问题引入', digest: '介绍记忆局限。', points: [{ start: 17, text: '要点' }] },
        ],
      })
    expect(parseSummarizeResponse(raw)).toEqual({
      summary: '一句话总结',
      segments: [
        { start: 0, end: 57, label: '记忆问题引入', digest: '介绍记忆局限。', points: [{ start: 17, text: '要点' }] },
      ],
    })
  })

  it('带围栏与空白的多对象同样解析；非 JSON 仍退化原文', () => {
    const raw =
      '```json\n' +
      JSON.stringify({ summary: '围栏总结' }) +
      '\n\n' +
      JSON.stringify({ segments: [{ start: 0, end: 10, label: '开场' }] }) +
      '\n```'
    expect(parseSummarizeResponse(raw)).toEqual({
      summary: '围栏总结',
      segments: [{ start: 0, end: 10, label: '开场' }],
    })
    expect(parseSummarizeResponse('模型直接输出的一段文字总结。')).toEqual({
      summary: '模型直接输出的一段文字总结。',
      segments: [],
    })
  })

  it('围栏对象 + 后续顶层对象解析为正常结构，不退化原文', () => {
    const raw =
      '```json\n' +
      JSON.stringify({ summary: '围栏总结' }) +
      '\n```\n' +
      JSON.stringify({ segments: [{ start: 0, end: 10, label: '开场' }] })
    expect(parseSummarizeResponse(raw)).toEqual({
      summary: '围栏总结',
      segments: [{ start: 0, end: 10, label: '开场' }],
    })
  })

  it('跨对象 segments 按顺序累计而非后者覆盖', () => {
    const raw =
      JSON.stringify({ summary: '一句话总结', segments: [{ start: 0, end: 10, label: '开场' }] }) +
      '\n' +
      JSON.stringify({ segments: [{ start: 10, end: 20, label: '正片' }] })
    expect(parseSummarizeResponse(raw)).toEqual({
      summary: '一句话总结',
      segments: [
        { start: 0, end: 10, label: '开场' },
        { start: 10, end: 20, label: '正片' },
      ],
    })
  })

  it('空输出退化为空 summary 空 segments，不抛错', () => {
    expect(parseSummarizeResponse('')).toEqual({ summary: '', segments: [] })
  })

  it('每段 digest：字符串取 trim，非字符串/空串不给字段，超长截到 200', () => {
    const result = parseSummarizeResponse(
      JSON.stringify({
        summary: 's',
        segments: [
          { start: 0, end: 10, label: '开场', digest: '  介绍测评背景与机型。 ' },
          { start: 10, end: 20, label: '无小结', digest: '   ' },
          { start: 20, end: 30, label: '坏类型', digest: 123 },
          { start: 30, end: 40, label: '超长', digest: '长'.repeat(260) },
        ],
      }),
    )
    expect(result.segments[0]).toEqual({ start: 0, end: 10, label: '开场', digest: '介绍测评背景与机型。' })
    expect(result.segments[1]).toEqual({ start: 10, end: 20, label: '无小结' })
    expect(result.segments[2]).toEqual({ start: 20, end: 30, label: '坏类型' })
    expect(result.segments[3]?.digest).toHaveLength(200)
  })

  it('分段规则进提示词：按知识点分段、段长指引、覆盖衔接、digest 与 points 要求', () => {
    const messages = buildSummaryMessages({ ...CONTEXT })
    const system = messages[0]?.content ?? ''
    expect(system).toContain('知识点/话题')
    expect(system).toContain('1–8 分钟')
    expect(system).toContain('60 秒')
    expect(system).toContain('digest')
    expect(system).toContain('20–80 字')
    expect(system).toContain('points')
    expect(system).toContain('2–6 条')
  })

  it('段内要点 points：越界/坏类型丢弃，按时间升序、文本截 60 字；缺字段不给', () => {
    const result = parseSummarizeResponse(
      JSON.stringify({
        summary: 's',
        segments: [
          {
            start: 100,
            end: 300,
            label: '长段',
            points: [
              { start: 220, text: '第二条' },
              { start: 120, text: '第一条' },
              { start: 40, text: '段外丢弃' },
              { start: 130, text: '   ' },
              { start: 'x', text: '坏时间' },
              { start: 140, text: '长'.repeat(80) },
            ],
          },
          { start: 300, end: 360, label: '短段' },
        ],
      }),
    )
    const points = result.segments[0]?.points ?? []
    expect(points.map((point) => point.start)).toEqual([120, 140, 220])
    expect(points.map((point) => point.text)).toEqual(['第一条', '长'.repeat(60), '第二条'])
    expect(result.segments[1]).toEqual({ start: 300, end: 360, label: '短段' })
  })

  it('段内要点上限 6 条，同时间同文本去重', () => {
    const result = parseSummarizeResponse(
      JSON.stringify({
        summary: 's',
        segments: [
          {
            start: 0,
            end: 600,
            label: '长段',
            points: [
              { start: 10, text: '重复' },
              { start: 10, text: '重复' },
              { start: 20, text: 'p2' },
              { start: 30, text: 'p3' },
              { start: 40, text: 'p4' },
              { start: 50, text: 'p5' },
              { start: 60, text: 'p6' },
              { start: 70, text: 'p7' },
            ],
          },
        ],
      }),
    )
    expect(result.segments[0]?.points).toHaveLength(6)
  })
})

describe('parseDetectAdResponse（先 JSON 后宽松；解析失败即空）', () => {
  it('字符串数字字段（"start":"492"）强转为数字后正常解析', () => {
    const result = parseDetectAdResponse(
      JSON.stringify({
        ads: [{ start: '492', end: '580', product_name: '某产品', ad_content: '推广', confidence: '0.7' }],
      }),
      600,
    )
    expect(result).toEqual([
      { start: 492, end: 580, product_name: '某产品', ad_content: '推广', confidence: 0.7 },
    ])
  })

  it('宽松解析：mm:ss–mm:ss 文本挖出时间段', () => {
    const result = parseDetectAdResponse('广告段大概在 08:12–09:40 之间，别跳。', 600)
    expect(result).toEqual([
      { start: 492, end: 580, product_name: '', ad_content: '', confidence: 0.45 },
    ])
  })

  it('宽松解析：start/end 字段对挖出时间段', () => {
    const result = parseDetectAdResponse(
      '根据上下文我判断：start: 120，直到 end: 180 都是推广内容。',
      600,
    )
    expect(result).toEqual([
      { start: 120, end: 180, product_name: '', ad_content: '', confidence: 0.45 },
    ])
  })

  it('模型明确回答 {"ads":[]}：尊重判定', () => {
    expect(parseDetectAdResponse(JSON.stringify({ ads: [] }), 600)).toEqual([])
  })

  it('完全无法解析 → 空结果（不再退回召回窗口），回调带上摘录供日志', () => {
    const calls: string[] = []
    const result = parseDetectAdResponse('抱歉，我无法判断。', 600, (excerpt) => calls.push(excerpt))
    expect(result).toEqual([])
    expect(calls).toEqual(['抱歉，我无法判断。'])
  })
})

// ---------- 提问复用已有总结（ADR-0030） ----------

const CACHED_SUMMARY = {
  summary: '# 一句话总结\n横评八款降噪耳机，推荐 A 款。\n\n- 核心结论：A 款降噪最深',
  segments: [
    {
      start: 0,
      end: 65,
      label: '开场',
      digest: '介绍横评背景。',
      points: [
        { start: 10, text: '封面结论' },
        { start: 30, text: '评测维度' },
      ],
    },
    { start: 65, end: 300, label: '正片' },
  ] satisfies SummarySegment[],
}

describe('renderCachedSummaryContext（提问复用总结缓存）', () => {
  it('标题 + 摘要正文 + 分段（mm:ss 时间码、label、digest、段内要点）', () => {
    const block = renderCachedSummaryContext(CACHED_SUMMARY)
    expect(block).toContain(SUMMARY_CONTEXT_HEADING)
    expect(block).toContain('横评八款降噪耳机')
    expect(block).toContain('- [00:00–01:05] 开场：介绍横评背景。')
    expect(block).toContain('  - [00:10] 封面结论')
    expect(block).toContain('  - [00:30] 评测维度')
    expect(block).toContain('- [01:05–05:00] 正片')
  })

  it('空/空白摘要返回空串（调用方视为无缓存）；分段空也不影响正文', () => {
    expect(renderCachedSummaryContext({ summary: '   ', segments: [] })).toBe('')
    expect(renderCachedSummaryContext({ summary: '', segments: CACHED_SUMMARY.segments })).toBe('')
  })

  it('摘要截断到 4000 字，整块 ≤5000 字符', () => {
    const block = renderCachedSummaryContext({
      summary: 'a'.repeat(SUMMARY_CONTEXT_SUMMARY_MAX_CHARS + 500),
      segments: [],
    })
    expect(block).toContain('a'.repeat(SUMMARY_CONTEXT_SUMMARY_MAX_CHARS))
    expect(block).not.toContain('a'.repeat(SUMMARY_CONTEXT_SUMMARY_MAX_CHARS + 1))
    expect(block.length).toBeLessThanOrEqual(SUMMARY_CONTEXT_TOTAL_MAX_CHARS)
  })

  it('分段最多 40 条、每段要点最多 6 条', () => {
    const segments: SummarySegment[] = Array.from({ length: SUMMARY_CONTEXT_SEGMENTS_MAX + 10 }, (_unused, index) => ({
      start: index * 60,
      end: index * 60 + 60,
      label: `段${index}`,
    }))
    segments[0]!.points = Array.from({ length: 10 }, (_unused, index) => ({
      start: index,
      text: `要点${index}`,
    }))
    const block = renderCachedSummaryContext({ summary: '短总结', segments })
    expect(block.match(/^- \[/gm)).toHaveLength(SUMMARY_CONTEXT_SEGMENTS_MAX)
    expect(block.match(/^ {2}- \[/gm)).toHaveLength(6)
    expect(block).not.toContain('段50')
  })

  it('单行文本（label/digest/要点）折行归一且每条 ≤40 字；超长补省略号', () => {
    const block = renderCachedSummaryContext({
      summary: '短总结',
      segments: [
        {
          start: 0,
          end: 60,
          label: '标题\n带换行',
          digest: 'd'.repeat(SUMMARY_CONTEXT_LINE_MAX_CHARS + 20),
          points: [{ start: 5, text: `p\n\t${'p'.repeat(SUMMARY_CONTEXT_LINE_MAX_CHARS + 20)}` }],
        },
      ],
    })
    expect(block).toContain('- [00:00–01:00] 标题 带换行：')
    expect(block).toContain(`${'d'.repeat(SUMMARY_CONTEXT_LINE_MAX_CHARS - 1)}…`)
    expect(block).not.toContain('d'.repeat(SUMMARY_CONTEXT_LINE_MAX_CHARS))
    expect(block).toContain(`  - [00:05] p ${'p'.repeat(SUMMARY_CONTEXT_LINE_MAX_CHARS - 3)}…`)
  })

  it('超大输入仍受整块 5000 字符上限约束（长摘要 + 40 段长要点）', () => {
    const segments: SummarySegment[] = Array.from({ length: 40 }, (_unused, index) => ({
      start: index * 60,
      end: index * 60 + 60,
      label: `段${index}`,
      digest: '摘'.repeat(200),
      points: Array.from({ length: 6 }, (_unused, pointIndex) => ({
        start: pointIndex,
        text: '点'.repeat(200),
      })),
    }))
    const block = renderCachedSummaryContext({ summary: '总'.repeat(4000), segments })
    expect(block.length).toBeLessThanOrEqual(SUMMARY_CONTEXT_TOTAL_MAX_CHARS)
  })
})

describe('提问装配复用总结缓存', () => {
  it('summaryContext 拼进上下文首条 user 消息（仍在字幕/弹幕/评论之后、轮次之前）', () => {
    const summaryContext = renderCachedSummaryContext(CACHED_SUMMARY)
    const messages = buildChatMessages({
      messages: [{ role: 'user', content: '总结里推荐的型号？' }],
      context: CONTEXT,
      summaryContext,
    })
    expect(messages.map((message) => message.role)).toEqual(['system', 'user', 'user'])
    // system 规则只在有缓存时追加（无缓存时提示词与升级前逐字节一致）。
    expect(messages[0]?.content).toContain('该视频已有总结')
    const contextMessage = messages[1]?.content ?? ''
    expect(contextMessage).toContain('以下是本期视频的资料')
    expect(contextMessage).toContain('评论：')
    expect(contextMessage).toContain(SUMMARY_CONTEXT_HEADING)
    expect(contextMessage.indexOf('评论：')).toBeLessThan(contextMessage.indexOf(SUMMARY_CONTEXT_HEADING))
    // 装配顺序不变：会话轮次在上下文消息之后，结论不被稀释。
    expect(messages[2]?.content).toBe('总结里推荐的型号？')
  })

  it('没有已有总结时上下文消息与原来一致（不含该块，system 也不追加引用规则）', () => {
    const messages = buildChatMessages({ messages: [], context: CONTEXT })
    expect(messages[0]?.content).not.toContain('该视频已有总结')
    expect(messages[1]?.content).not.toContain(SUMMARY_CONTEXT_HEADING)
    expect(messages[1]?.content).toContain('只能依据这些资料')
  })

  it('上下文资料为空但有总结缓存：不出现「没有可用资料」占位', () => {
    const emptyContext: AiContext = {
      video: { bvid: 'BV1xx411c7mD', cid: 1, title: '', duration: 0 },
      subtitles: [],
      danmaku: [],
      comments: [],
    }
    const messages = buildChatMessages({
      messages: [],
      context: emptyContext,
      summaryContext: renderCachedSummaryContext({ summary: '只有总结', segments: [] }),
    })
    const contextMessage = messages[1]?.content ?? ''
    expect(contextMessage).not.toContain('没有可用的字幕/弹幕/评论资料')
    expect(contextMessage).toContain('只有总结')
  })

  it('总结请求路径不读取总结缓存（SummarizeInput 无该字段）', () => {
    const messages = buildSummaryMessages({ ...CONTEXT })
    expect(messages[1]?.content ?? '').not.toContain(SUMMARY_CONTEXT_HEADING)
  })
})