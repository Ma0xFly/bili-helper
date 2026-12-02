// 语料体检：md 词库单一事实源的格式/去重/迁移回归/泛词审计。
// 防止改词库时丢词、加脏词、跨文件重复，或构建期打包与磁盘源漂移；
// 所有失败都带「文件:行号」，审核 patch 时能直接定位。
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  AD_SIGNAL_CORPUS,
  CORPUS_TEXT_MAX_LENGTH,
  CORPUS_TEXT_MIN_LENGTH,
  corpusContentHash,
  corpusFileMeta,
  corpusWordShapeIssue,
  parseCorpusLine,
  parseCorpusSource,
  parseCorpusSourceLocated,
} from './corpus'
import type {
  CorpusFileMeta,
  CorpusLineIssue,
  CorpusOrigin,
  LocatedCorpusSignal,
} from './corpus'

/** 迁移回归基准：原 corpus.ts 内嵌的 77 条种子词，一条都不能丢。 */
const LEGACY_77 = [
  // script 29
  '恰饭', '恰饭时间', '恰个饭', '感谢赞助', '感谢金主', '金主爸爸', '本期视频由', '赞助播出',
  '赞助商', '商业推广', '广告时间', '广告来了', '广告植入', '带货', '带货时间', '种草',
  '安利一下', '推荐一下', '软广', '口播广告', '植入广告', '恰饭环节', '粉丝专属价', '粉丝优惠',
  '专属优惠', '内部价', '促销活动', '好物分享', '福利来了',
  // brand 26
  '华为', '小米', '苹果', 'iPhone', 'iPad', '三星', 'OPPO', 'vivo', '一加', '荣耀', '联想',
  '华硕', '戴尔', '惠普', '罗技', '机械键盘', '降噪耳机', '蓝牙耳机', '显示器', '扫地机器人',
  '充电宝', '投影仪', '游戏本', '智能手表', '会员', '联名款',
  // deal 22
  '优惠券', '优惠码', '领券', '满减', '折扣', '限时优惠', '评论区置顶', '下单链接', '购买链接',
  '链接在评论区', '橱窗', '小黄车', '团购', '拼团', '佣金', '返现', '双十一', '618', '大促',
  '秒杀', '预售', '定金',
]

const CORPUS_DIR = join(__dirname, 'corpus')

interface DiskCorpusAudit {
  /** 认可品类的词条（解析成功，保留来源 file:line）。 */
  located: LocatedCorpusSignal[]
  /** 既不是注释/空行、又解析不出词条的脏行。 */
  issues: CorpusLineIssue[]
  /** 文件名无法识别为品类的 md。 */
  unknownFiles: string[]
}

/** 语料体检用：从磁盘逐文件解析，保留来源 file:line 与脏行（不经过构建期打包）。 */
function auditAllFromDisk(): DiskCorpusAudit {
  const audit: DiskCorpusAudit = { located: [], issues: [], unknownFiles: [] }
  for (const file of readdirSync(CORPUS_DIR)
    .filter((name) => name.endsWith('.md'))
    .sort()) {
    const meta = corpusFileMeta(file)
    if (!meta) {
      audit.unknownFiles.push(file)
      continue
    }
    const parsed = parseCorpusSourceLocated(
      readFileSync(join(CORPUS_DIR, file), 'utf8'),
      meta,
      file,
    )
    audit.located.push(...parsed.signals)
    audit.issues.push(...parsed.issues)
  }
  return audit
}

/** 去掉体检用的来源定位，得到与运行时同形的词条（用于和打包产物交叉核对）。 */
function stripOrigin(signals: readonly LocatedCorpusSignal[]): ReturnType<typeof parseCorpusSource> {
  return signals.map(({ origin: _origin, ...signal }) => signal)
}

/** CORPUS.md 审核清单第 2 条明确举例的泛义词：非广告语境高频出现，一律不收（收全称/型号）。 */
const GENERIC_DENYLIST = ['美的', '石头', '理想', '小鹏', '网易', '腾讯']

/** CORPUS.md 审核清单第 3 条：已降权保留的歧义词，不能进泛词 denylist，但权重必须保持 1。 */
const DOWNWEIGHTED_AMBIGUOUS = ['花火', '联合投稿']

function metaForTest(): CorpusFileMeta {
  return { category: 't', kind: 'brand', defaultWeight: 1 }
}

describe('语料体检', () => {
  it('构建期打包产物与磁盘词库一致（打包不漂移）', () => {
    expect(stripOrigin(auditAllFromDisk().located)).toEqual([...AD_SIGNAL_CORPUS])
  })

  it('词库文件名都是可识别的品类（未知 .md 直接报文件名）', () => {
    expect(auditAllFromDisk().unknownFiles).toEqual([])
  })

  it('逐行格式合法；脏行报出「文件:行号」', () => {
    const dirty = auditAllFromDisk().issues.map(
      (issue) => `${issue.origin.file}:${issue.origin.line} ${issue.text}（${issue.reason}）`,
    )
    expect(dirty).toEqual([])
  })

  it('全库跨文件无重复词条；重复时报出两处「文件:行号」', () => {
    const seen = new Map<string, CorpusOrigin>()
    const duplicates: string[] = []
    for (const signal of auditAllFromDisk().located) {
      const first = seen.get(signal.text)
      if (first) {
        duplicates.push(
          `${signal.text}: ${first.file}:${first.line} 与 ${signal.origin.file}:${signal.origin.line}`,
        )
      } else {
        seen.set(signal.text, signal.origin)
      }
    }
    expect(duplicates).toEqual([])
  })

  it('明显口语泛词不得入库（denylist 命中报「文件:行号」）', () => {
    const hits = auditAllFromDisk()
      .located.filter((signal) => GENERIC_DENYLIST.includes(signal.text))
      .map((signal) => `${signal.text}（${signal.origin.file}:${signal.origin.line}）`)
    expect(hits).toEqual([])
  })

  it('单字词条不得入库：单字（如 美|3）能解析但必须被形状规则拦下（改坏必红）', () => {
    // 体检层逐条过形状规则：谁把单字词条加进 md，这里就报「文件:行号」。
    const hits = auditAllFromDisk()
      .located.filter((signal) => corpusWordShapeIssue(signal.text) !== null)
      .map(
        (signal) =>
          `${signal.text}（${signal.origin.file}:${signal.origin.line}）：${corpusWordShapeIssue(signal.text)}`,
      )
    expect(hits).toEqual([])
    // 规则本身确实拦得住：解析器不拒绝单字，靠审核规则把「美|3」这种词条判红。
    const [parsed] = parseCorpusSource('美|3\n', metaForTest())
    expect(parsed?.text).toBe('美')
    expect(corpusWordShapeIssue(parsed?.text ?? '')).toContain('单字')
    // 边界：两字是合法下限，超长（与用户层同一个 40 字上限）被拒。
    expect(corpusWordShapeIssue('美的')).toBeNull()
    expect(corpusWordShapeIssue('词'.repeat(CORPUS_TEXT_MIN_LENGTH - 1))).toContain('单字')
    expect(corpusWordShapeIssue('词'.repeat(CORPUS_TEXT_MAX_LENGTH + 1))).toContain('太长')
  })

  it('内置层与用户层共用同一条形状规则：内置词条全部能进用户层（规则不重叠、不各维护一套）', () => {
    // 用户层校验（user-corpus.validateUserEntryText）与这里的体检都调 corpusWordShapeIssue：
    // 若内置词条过不了用户层形状校验，说明两层规则出现分叉（用户层能加、md 层拒收，或反之）。
    const offenders = AD_SIGNAL_CORPUS.filter((signal) => corpusWordShapeIssue(signal.text) !== null)
    expect(offenders.map((signal) => signal.text)).toEqual([])
  })

  it('已降权的歧义词保留为 |1，不按泛词失败', () => {
    const byText = new Map(auditAllFromDisk().located.map((signal) => [signal.text, signal]))
    for (const word of DOWNWEIGHTED_AMBIGUOUS) {
      const signal = byText.get(word)
      if (signal) {
        expect(
          signal.weight,
          `${word}（${signal.origin.file}:${signal.origin.line}）应保持降权 1`,
        ).toBe(1)
      }
    }
  })

  it('定位解析：脏行带 file:line 报出，注释/空行跳过，解析规则与运行时共用', () => {
    const meta: CorpusFileMeta = { category: 't', kind: 'brand', defaultWeight: 1 }
    const parsed = parseCorpusSourceLocated(
      '# 注释\n\n词A|3\n词|0\n词|abc\n|3\n词B\n',
      meta,
      'corpus-x.md',
    )
    expect(parsed.signals).toEqual([
      {
        text: '词A',
        weight: 3,
        kind: 'brand',
        category: 't',
        origin: { file: 'corpus-x.md', line: 3 },
      },
      {
        text: '词B',
        weight: 1,
        kind: 'brand',
        category: 't',
        origin: { file: 'corpus-x.md', line: 7 },
      },
    ])
    expect(
      parsed.issues.map((issue) => `${issue.origin.file}:${issue.origin.line} ${issue.text}`),
    ).toEqual(['corpus-x.md:4 词|0', 'corpus-x.md:5 词|abc', 'corpus-x.md:6 |3'])
  })

  it('全部词条非空、权重为正、品类归属合法', () => {
    for (const signal of AD_SIGNAL_CORPUS) {
      expect(signal.text.trim()).not.toBe('')
      expect(signal.weight).toBeGreaterThan(0)
      expect(signal.category).toMatch(/^(scripts|slang|deals|brands-)/)
    }
  })

  it('注释与空行不被当词，权重覆盖生效', () => {
    const meta: CorpusFileMeta = { category: 't', kind: 'brand', defaultWeight: 1 }
    expect(parseCorpusSource('# 注释\n\n词A|3\n词B\n', meta)).toEqual([
      { text: '词A', weight: 3, kind: 'brand', category: 't' },
      { text: '词B', weight: 1, kind: 'brand', category: 't' },
    ])
    expect(parseCorpusLine('   ', 1)).toBeNull()
    expect(parseCorpusLine('# 注释', 1)).toBeNull()
    expect(parseCorpusLine('|', 1)).toBeNull()
    expect(parseCorpusLine('|3', 1)).toBeNull()
    expect(parseCorpusLine('词|', 1)).toBeNull()
  })

  it('迁移回归：原 77 条种子词全部保留', () => {
    const texts = new Set(AD_SIGNAL_CORPUS.map((signal) => signal.text))
    for (const legacy of LEGACY_77) {
      expect(texts.has(legacy), `迁移丢失: ${legacy}`).toBe(true)
    }
  })

  it('哈希确定；语料内容变化哈希必变（缓存失效依据）', () => {
    expect(corpusContentHash()).toMatch(/^[0-9a-f]{8}$/)
    expect(corpusContentHash()).toBe(corpusContentHash())
    const meta: CorpusFileMeta = { category: 't', kind: 'script', defaultWeight: 2 }
    const a = parseCorpusSource('词A\n', meta)
    const b = parseCorpusSource('词A\n词B\n', meta)
    expect(corpusContentHash(a)).not.toBe(corpusContentHash(b))
  })
})
