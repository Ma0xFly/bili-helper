// 发布门禁对账测试（#16）：CI 工作流是「读磁盘事实源」的配置，不跑 GitHub Actions 也能在
// 本地锁住关键契约——触发面、Node/pnpm 版本、依赖缓存、四步命令及顺序、超时。
// 不逐行快照 YAML（格式会变），只断言这些出事才会红的事实；真实红/绿由推送集成分支验证。
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

const ROOT = new URL('..', import.meta.url).pathname

function read(relPath: string): string {
  return readFileSync(`${ROOT}${relPath}`, 'utf8')
}

/** 取某个顶层键（或列表项）下、缩进更深的块；找不到返回空串。 */
function block(text: string, startLine: string): string {
  const lines = text.split('\n')
  const index = lines.findIndex((line) => line.trim() === startLine)
  if (index < 0) return ''
  const indent = (lines[index]?.match(/^\s*/) ?? [''])[0].length
  const out: string[] = [lines[index] ?? '']
  for (let cursor = index + 1; cursor < lines.length; cursor += 1) {
    const line = lines[cursor] ?? ''
    if (line.trim() === '') {
      out.push(line)
      continue
    }
    const lineIndent = (line.match(/^\s*/) ?? [''])[0].length
    if (lineIndent <= indent) break
    out.push(line)
  }
  return out.join('\n')
}

/** 抽取 `run:` 步骤命令（按出现顺序）；带 `- ` 列表项的写法也覆盖。 */
function runSteps(yml: string): string[] {
  return [...yml.matchAll(/^\s*(?:-\s+)?run:\s*(.+?)\s*$/gm)].map((match) => match[1] ?? '')
}

describe('CI 工作流：触发面', () => {
  const yml = read('.github/workflows/ci.yml')
  const on = block(yml, 'on:')

  it('文件存在且是 jobs 工作流（不是空壳/纯注释）', () => {
    expect(yml).toContain('jobs:')
    expect(block(yml, 'jobs:')).not.toBe('')
  })

  it('YAML 不用 tab 缩进（GitHub Actions 会直接解析失败）', () => {
    expect(yml).not.toContain('\t')
  })

  it('push 覆盖 main 与 release/**，并有 pull_request（PR 门禁）', () => {
    expect(on).not.toBe('')
    expect(on).toMatch(/pull_request:/)
    const push = block(on, 'push:')
    const branches = block(push, 'branches:')
    expect(branches).toMatch(/-\s*main\b/)
    expect(branches).toMatch(/-\s*['"]?release\/\*\*['"]?/)
  })

  it('支持手动触发（workflow_dispatch），便于修门禁时手动重跑', () => {
    expect(on).toMatch(/workflow_dispatch:/)
  })
})

describe('CI 工作流：环境与速度', () => {
  const yml = read('.github/workflows/ci.yml')

  it('Node 22（与本地 v22 / WXT 要求一致）', () => {
    expect(yml).toMatch(/node-version:\s*['"]?22['"]?/)
  })

  it('pnpm 固定在 11.25.0（与 lockfile v9、本地实际版本对齐）', () => {
    expect(yml).toMatch(/uses:\s*pnpm\/action-setup@v\d+/)
    expect(yml).toMatch(
      /uses:\s*pnpm\/action-setup@v\d+[\s\S]{0,200}?version:\s*['"]?11\.25\.0['"]?/,
    )
  })

  it('缓存 pnpm store（setup-node cache: pnpm），且 pnpm 先于 setup-node 装好', () => {
    expect(yml).toMatch(/cache:\s*['"]?pnpm['"]?/)
    expect(yml.indexOf('pnpm/action-setup')).toBeGreaterThan(-1)
    expect(yml.indexOf('actions/setup-node')).toBeGreaterThan(yml.indexOf('pnpm/action-setup'))
  })

  it('checkout 在前；job 有超时上限，避免卡死占 runner', () => {
    expect(yml).toMatch(/uses:\s*actions\/checkout@v\d+/)
    expect(yml.indexOf('actions/checkout')).toBeLessThan(yml.indexOf('pnpm/action-setup'))
    const timeout = Number(yml.match(/timeout-minutes:\s*(\d+)/)?.[1] ?? Number.NaN)
    expect(Number.isFinite(timeout)).toBe(true)
    expect(timeout).toBeGreaterThanOrEqual(3)
    expect(timeout).toBeLessThanOrEqual(15)
  })
})

describe('CI 工作流：门禁命令', () => {
  const yml = read('.github/workflows/ci.yml')
  const steps = runSteps(yml)

  it('安装用 --frozen-lockfile（CI 不更新 lockfile）', () => {
    expect(steps.join('\n')).toContain('pnpm install --frozen-lockfile')
  })

  it('依次跑 typecheck → test → build（失败即红，不跳步）', () => {
    const indexOf = (command: string): number => steps.findIndex((step) => step.includes(command))
    expect(indexOf('pnpm install')).toBeGreaterThan(-1)
    expect(indexOf('pnpm typecheck')).toBeGreaterThan(indexOf('pnpm install'))
    expect(indexOf('pnpm test')).toBeGreaterThan(indexOf('pnpm typecheck'))
    expect(indexOf('pnpm build')).toBeGreaterThan(indexOf('pnpm test'))
  })

  it('只有 install/typecheck/test/build 四条命令，冒烟不进默认 CI', () => {
    expect(steps).toHaveLength(4)
    expect(steps.join('\n')).not.toContain('e2e:smoke')
  })
})

describe('e2e:smoke 命令契约：一条命令前置构建并跑冒烟', () => {
  const pkg = JSON.parse(read('package.json')) as { scripts: Record<string, string> }

  it('package.json 暴露 e2e:smoke（文档与 CI 口径都用这个名字）', () => {
    expect(pkg.scripts['e2e:smoke']).toBeTruthy()
  })

  it('命令前置 pnpm build，再跑 scripts/e2e-smoke.mjs', () => {
    const script = pkg.scripts['e2e:smoke'] ?? ''
    expect(script).toContain('build')
    expect(script).toContain('scripts/e2e-smoke.mjs')
    expect(script.indexOf('build')).toBeLessThan(script.indexOf('scripts/e2e-smoke.mjs'))
  })
})
