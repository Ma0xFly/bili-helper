// 运行时 API 统一防回归（ticket #19 / 源 #9）：modules/ 与 entrypoints/ 的非测试源码
// 不得直接调用 chrome.*，只能经 modules/shared/browser（扩展端等价 wxt/browser）或
// entrypoints 里既有的 wxt/browser 入口。扫描先剥注释再断言：注释/文档里提到 chrome 不算违规；
// 唯一白名单是 shared/browser.ts 自己——它负责 Node（转发服务端）场景的 globalThis.chrome 回退。
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const ROOT = fileURLToPath(new URL('..', import.meta.url))

/** 源码扫描目录：模块层 + 入口层（组件 .vue 也扫，脚本块可能直接摸 API）。 */
const SCAN_DIRS = ['modules', 'entrypoints']

/** 允许直接触碰 chrome 全局的文件（相对于仓库根）。 */
const WHITELIST = new Set(['modules/shared/browser.ts'])

/** 递归收集 .ts/.vue 源码，跳过测试文件与生成产物目录。 */
function collectSources(dir: string): string[] {
  const out: string[] = []
  for (const entry of readdirSync(join(ROOT, dir), { withFileTypes: true })) {
    const rel = `${dir}/${entry.name}`
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules') continue
      out.push(...collectSources(rel))
    } else if (
      (entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts') && !entry.name.endsWith('.d.ts')) ||
      entry.name.endsWith('.vue')
    ) {
      out.push(rel)
    }
  }
  return out
}

/** 去掉行注释 / 块注释 / Vue 模板注释，只留可执行代码（注释里提 chrome 是合法的）。 */
function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .split('\n')
    .map((line) => line.replace(/(^|[^:])\/\/.*$/, '$1'))
    .join('\n')
}

/** 返回命中 `chrome.` / `chrome[` 的行（1-based 行号 + 原文），供断言定位。 */
function chromeCallLines(source: string): string[] {
  return stripComments(source)
    .split('\n')
    .map((line, index) => ({ line, index }))
    .filter(({ line }) => /\bchrome\s*[.[]/.test(line))
    .map(({ line, index }) => `${index + 1}: ${line.trim()}`)
}

const sources = SCAN_DIRS.flatMap(collectSources)

describe('运行时 API 统一（非测试源码不直接调用 chrome.*）', () => {
  it('扫描面足够大（防止目录/后缀过滤写错后测试静默空转）', () => {
    expect(sources.length).toBeGreaterThan(60)
    expect(sources).toContain('modules/settings/index.ts')
    expect(sources).toContain('modules/shared/browser.ts')
    expect(sources).toContain('entrypoints/content/index.ts')
  })

  it('没有直接 chrome.* 调用（注释与白名单除外）', () => {
    const offenders = sources
      .filter((rel) => !WHITELIST.has(rel))
      .map((rel) => ({ rel, hits: chromeCallLines(readFileSync(join(ROOT, rel), 'utf8')) }))
      .filter(({ hits }) => hits.length > 0)
      .map(({ rel, hits }) => `${rel}:\n  ${hits.join('\n  ')}`)
    expect(offenders, `以下文件仍直接调用 chrome.*，请改经 modules/shared/browser：\n${offenders.join('\n')}`).toEqual([])
  })

  it('白名单只有 shared/browser.ts：它承载 Node 场景的 chrome 全局回退', () => {
    expect([...WHITELIST]).toEqual(['modules/shared/browser.ts'])
    const source = readFileSync(join(ROOT, 'modules/shared/browser.ts'), 'utf8')
    expect(source).toContain('(globalThis as { chrome?: BrowserApi }).chrome')
  })

  it('扫描器自检：注释里的 chrome 不算违规，真实调用必须命中', () => {
    expect(chromeCallLines('// 主世界没有 chrome.storage\nconst ok = 1')).toEqual([])
    expect(chromeCallLines('const raw = await chrome.storage.local.get(key)')).toHaveLength(1)
    expect(chromeCallLines('chrome["storage"].sync.set(dict)')).toHaveLength(1)
  })
})
