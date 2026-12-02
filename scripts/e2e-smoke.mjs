#!/usr/bin/env node
// 打包扩展冒烟：一条命令在真实浏览器里加载 `.output/chrome-mv3`，跑 3 条断言——
//   ① 视频页内容脚本注入（原生一体化 .bhx-marks / 回退浮层 / 影子宿主锚点任一出现，且本扩展控制台无 error）
//   ② 视频页 AI 面板可见（面板壳 + 骨架或「生成总结」按钮；不触发 AI 请求，零 token）
//   ③ 设置页切换「AI 去广告」总开关后，从 chrome.storage 读回真值
//
// 为什么是独立命令而不是 vitest：这三条只在真实浏览器 + 已装载的打包产物上成立（spec 的 B 接缝），
// 判定逻辑已抽到 smoke-assertions.mjs 由 `pnpm test` 回归。冒烟依赖 B 站页面与网络，不进默认 CI。
//
// 失败：截图 + console/errors 原始 JSON + report.json 写到 `.output/smoke/`，退出码非 0。
// 环境不可用（风控/登录页/错误页/网络不通）：明确报「环境不可用」，退出码 2，不冒充通过。
// 退出码：0 通过 / 1 断言失败（产品回归）/ 2 环境不可用。
//
// 可用环境变量：
//   SMOKE_VIDEO_URL  覆盖默认视频页（B 站改版/视频失效时换一支）
//   AGENT_BROWSER_*  agent-browser 自身的配置（如 AGENT_BROWSER_DEFAULT_TIMEOUT）

import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  classifyEnvironment,
  computeExtensionId,
  findMissingManifestFiles,
  judgeConsole,
  judgePanel,
  judgeStorageToggle,
  judgeVideoInjection,
  parseAgentJson,
} from './smoke-assertions.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const EXTENSION_DIR = path.join(ROOT, '.output', 'chrome-mv3')
const ARTIFACT_DIR = path.join(ROOT, '.output', 'smoke')
const VIDEO_URL = process.env.SMOKE_VIDEO_URL || 'https://www.bilibili.com/video/BV1GJ411x7h7'
/** 设置页唯一读写键与冒烟要切的总开关（见 modules/settings 与设置页「总开关」）。 */
const SETTINGS_KEY = 'aiAssistantSettings'
const TOGGLE_KEY = 'adSkipEnabled'
const TOGGLE_ARIA_LABEL = 'AI 去广告总开关'

const EXIT_OK = 0
const EXIT_ASSERT = 1
const EXIT_ENVIRONMENT = 2

/** 唯一 session：避免抢占本机其他 agent 的页面；结束时 close。 */
const SESSION = `bhx-smoke-${process.pid}-${Date.now().toString(36)}`

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function nowIso() {
  return new Date().toISOString()
}

function writeArtifact(name, content) {
  try {
    mkdirSync(ARTIFACT_DIR, { recursive: true })
    writeFileSync(path.join(ARTIFACT_DIR, name), content)
  } catch (error) {
    console.error(`[冒烟] 写证据失败 ${name}:`, error instanceof Error ? error.message : error)
  }
}

/** 调 agent-browser 并返回 stdout；非 0 退出码或超时直接抛。 */
function runBrowser(args, { input, timeout = 120_000, withExtension = false } = {}) {
  const fullArgs = ['--session', SESSION]
  if (withExtension) fullArgs.push('--extension', EXTENSION_DIR)
  fullArgs.push(...args)
  return execFileSync('agent-browser', fullArgs, {
    encoding: 'utf8',
    input,
    timeout,
    stdio: ['pipe', 'pipe', 'pipe'],
    env: {
      ...process.env,
      AGENT_BROWSER_DEFAULT_TIMEOUT: process.env.AGENT_BROWSER_DEFAULT_TIMEOUT || '45000',
    },
  })
}

/** 跑 --json 命令并取 `data`（agent-browser 统一信封 {success,data,error}）。 */
function runJson(args, options) {
  const parsed = parseAgentJson(runBrowser(args, options))
  if (parsed && typeof parsed === 'object' && parsed.success === false) {
    throw new Error(`agent-browser 返回失败：${JSON.stringify(parsed.error).slice(0, 300)}`)
  }
  return parsed?.data ?? parsed
}

/** 在当前页执行脚本并返回结果（agent-browser eval 会 await 顶层 Promise）。 */
function evaluate(script, options) {
  return runJson(['eval', '--json', '--stdin'], { ...options, input: script }).result
}

/** 轮询当前页脚本，直到 predicate 成立或超时；返回最后一次的值与错误。 */
async function pollEval(script, predicate, { timeoutMs, intervalMs = 500 } = {}) {
  const deadline = Date.now() + timeoutMs
  let value = null
  let lastError = null
  for (;;) {
    try {
      value = await evaluate(script)
      lastError = null
      if (predicate(value)) return { ok: true, value, error: null }
    } catch (error) {
      lastError = error
    }
    if (Date.now() + intervalMs > deadline) return { ok: false, value, error: lastError }
    await sleep(intervalMs)
  }
}

/** 失败时把「看得见的现场」落盘：截图 + console + page errors。 */
function captureArtifacts(step, { timeout = 30_000 } = {}) {
  try {
    mkdirSync(ARTIFACT_DIR, { recursive: true })
    runBrowser(['screenshot', path.join(ARTIFACT_DIR, `${step}.png`)], { timeout })
  } catch (error) {
    console.error('[冒烟] 截图失败:', error instanceof Error ? error.message : error)
  }
  for (const [name, args] of [
    ['console', ['console', '--json']],
    ['errors', ['errors', '--json']],
  ]) {
    try {
      writeArtifact(`${step}-${name}.json`, runBrowser(args, { timeout }))
    } catch (error) {
      console.error(`[冒烟] 采集 ${name} 失败:`, error instanceof Error ? error.message : error)
    }
  }
}

/** 打开页面：导航偶发超时/浏览器启动竞争时重试一次；仍失败才按环境不可用上报。 */
function openPage(url, { withExtension = false } = {}) {
  const attempts = 2
  let lastError = null
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      runBrowser(['open', url], { withExtension, timeout: 90_000 })
      return
    } catch (error) {
      lastError = error
      // 卡死的浏览器会拖垮重试：先关掉 session（close 自身也可能超时，忽略）。
      try {
        runBrowser(['close'], { timeout: 15_000 })
      } catch {
        // 忽略：重试本身会重新拉起浏览器。
      }
      if (attempt < attempts) {
        const message = error instanceof Error ? error.message.split('\n')[0] : String(error)
        console.error(color.yellow(`[冒烟] 打开失败（第 ${attempt}/${attempts} 次），重试：${message}`))
      }
    }
  }
  throw lastError ?? new Error(`打开失败：${url}`)
}

/** 视频页断言 ① / ② 的现场探针（一次 eval 拿全，减少布局读取）。 */
const VIDEO_PROBE = `(() => {
  const hosts = Array.from(document.querySelectorAll('bili-helper-anchor, bili-helper-panel-anchor'))
  let fallbackMarks = false
  for (const host of hosts) {
    const root = host.shadowRoot
    if (!root) continue
    if (root.querySelector('.bh-marks') || root.querySelector('.bh-chapters')) fallbackMarks = true
  }
  const panelHost = document.querySelector('.bili-helper-ai-panel-host')
  const panelShadow = panelHost && panelHost.firstElementChild ? panelHost.firstElementChild.shadowRoot : null
  const panelRoot = panelShadow ? panelShadow.querySelector('.bh-panel-root') : null
  const panelRect = panelRoot ? panelRoot.getBoundingClientRect() : null
  const summaryTab = panelShadow ? panelShadow.querySelector('#bh-tab-summary') : null
  const buttons = panelShadow ? Array.from(panelShadow.querySelectorAll('button')) : []
  const generateButton = buttons.find((button) => button.textContent.trim() === '生成总结') || null
  const generateRect = generateButton ? generateButton.getBoundingClientRect() : null
  const skeletonVisible = panelShadow
    ? Array.from(panelShadow.querySelectorAll('.bh-skeleton')).some((el) => el.getBoundingClientRect().width > 0)
    : false
  return {
    videoPresent: !!document.querySelector('video'),
    title: document.title,
    url: location.href,
    bodyText: (document.body && document.body.innerText ? document.body.innerText : '').slice(0, 2000),
    injection: {
      anchor: hosts.length > 0,
      nativeMarks: !!document.querySelector('.bhx-marks'),
      fallbackMarks,
    },
    panel: {
      hostPresent: !!panelHost,
      shadowOpen: !!panelShadow,
      rootVisible:
        !!panelRoot &&
        getComputedStyle(panelRoot).display !== 'none' &&
        !!panelRect &&
        panelRect.width > 0 &&
        panelRect.height > 0,
      summaryTab: summaryTab ? summaryTab.textContent.trim() : null,
      generateVisible:
        !!generateButton &&
        getComputedStyle(generateButton).display !== 'none' &&
        !!generateRect &&
        generateRect.width > 0 &&
        generateRect.height > 0,
      skeletonVisible,
    },
  }
})()`

/** 设置页：读 storage 里的开关真值 + 当前勾选状态。 */
const OPTIONS_STORAGE_PROBE = `(async () => {
  const stored = await chrome.storage.sync.get(${JSON.stringify(SETTINGS_KEY)})
  const settings = stored[${JSON.stringify(SETTINGS_KEY)}] || null
  const input = document.querySelector('input[aria-label=${JSON.stringify(TOGGLE_ARIA_LABEL)}]')
  return { settings, checked: input ? input.checked : null }
})()`

/** 设置页：切到「总开关」页并点目标开关（真实 DOM click 会触发 Vue 的 change 写链）。 */
const OPTIONS_CLICK_SCRIPT = `(() => {
  const nav = Array.from(document.querySelectorAll('.sidebar-item')).find((item) => item.textContent.trim() === '总开关')
  if (nav) nav.click()
  const input = document.querySelector('input[aria-label=${JSON.stringify(TOGGLE_ARIA_LABEL)}]')
  if (!input) return { clicked: false, reason: '找不到「AI 去广告总开关」输入框（设置页结构变化？）' }
  input.click()
  return { clicked: true, checked: input.checked }
})()`

const color = {
  bold: (text) => `\u001b[1m${text}\u001b[0m`,
  green: (text) => `\u001b[32m${text}\u001b[0m`,
  red: (text) => `\u001b[31m${text}\u001b[0m`,
  yellow: (text) => `\u001b[33m${text}\u001b[0m`,
  dim: (text) => `\u001b[2m${text}\u001b[0m`,
}

/** 打印并登记一条断言（步骤序号为 3 条验收口径，证据可拆多条）。 */
function recordStep(steps, label, verdict, evidence) {
  steps.push({ label, ok: !!verdict?.ok, evidence, at: nowIso() })
  const mark = verdict?.ok ? color.green('✓') : color.red('✗')
  console.log(`  ${mark} ${label}`)
  for (const failure of verdict?.failures ?? []) console.log(`    ${color.red('- ' + failure)}`)
}

function finishReport(report, startedAt) {
  report.finishedAt = nowIso()
  report.elapsedSeconds = Number(((Date.now() - startedAt) / 1000).toFixed(1))
  report.passed = report.steps.filter((step) => step.ok).length
  report.failed = report.steps.length - report.passed
  writeArtifact('report.json', JSON.stringify(report, null, 2))
}

async function main() {
  const startedAt = Date.now()
  rmSync(ARTIFACT_DIR, { recursive: true, force: true })
  mkdirSync(ARTIFACT_DIR, { recursive: true })

  const report = {
    startedAt: nowIso(),
    videoUrl: VIDEO_URL,
    extensionDir: EXTENSION_DIR,
    extensionId: null,
    session: SESSION,
    steps: [],
    environmentUnavailable: null,
    artifactDir: path.relative(ROOT, ARTIFACT_DIR),
  }

  // ---------- 前置检查：工具与构建产物 ----------
  console.log(color.bold('[bili-helper] 打包扩展冒烟'))
  if (!existsSync(path.join(EXTENSION_DIR, 'manifest.json'))) {
    console.error(color.red('[冒烟] 找不到打包产物：.output/chrome-mv3/manifest.json'))
    console.error('       先跑 `pnpm build`（`pnpm e2e:smoke` 已内置前置构建）。')
    return EXIT_ASSERT
  }
  // 坏产物（构建中断丢文件）会让 Chrome 加载扩展失败，在浏览器侧只会表现为「打不开页面」，
  // 容易被误报成环境不可用；先按 manifest 核对文件，把构建问题直接报成断言失败。
  let manifest
  try {
    manifest = JSON.parse(readFileSync(path.join(EXTENSION_DIR, 'manifest.json'), 'utf8'))
  } catch (error) {
    console.error(color.red(`[冒烟] 打包出的 manifest.json 无法解析：${error instanceof Error ? error.message : error}`))
    return EXIT_ASSERT
  }
  const missingFiles = findMissingManifestFiles(manifest, (file) => existsSync(path.join(EXTENSION_DIR, file)))
  if (missingFiles.length > 0) {
    console.error(color.red(`[冒烟] 打包产物缺文件（manifest 引用但目录里没有）：${missingFiles.join('、')}`))
    console.error('       重新 `pnpm build` 后再跑冒烟，不要用不完整的产物。')
    return EXIT_ASSERT
  }
  try {
    execFileSync('agent-browser', ['--version'], { encoding: 'utf8', timeout: 30_000 })
  } catch {
    console.error(color.red('[环境不可用] 找不到 agent-browser CLI：请先安装（见 README 开发一节）。'))
    return EXIT_ENVIRONMENT
  }
  const extensionId = computeExtensionId(EXTENSION_DIR)
  report.extensionId = extensionId
  console.log(`  扩展 ${color.dim(EXTENSION_DIR)}`)
  console.log(`  id   ${color.dim(extensionId)} · session ${color.dim(SESSION)}`)

  // 清掉可能残留的同名 session（唯一名一般不会命中）。
  try {
    runBrowser(['close'], { timeout: 15_000 })
  } catch {
    // 没有可关的浏览器是正常情况。
  }

  try {
    // ---------- 断言 ① + ②：视频页内容脚本注入 / AI 面板 ----------
    console.log(color.bold('\n[1/3] 视频页内容脚本注入（含控制台）· [2/3] AI 面板'))
    try {
      openPage(VIDEO_URL, { withExtension: true })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      captureArtifacts('video-open-failed', { timeout: 10_000 })
      console.error(color.yellow(`\n[环境不可用] 打不开 ${VIDEO_URL}`))
      console.error(`       ${message.split('\n')[0]}`)
      return finishEnvironment(report, startedAt, `打开视频页失败：${message.split('\n')[0]}`)
    }

    // 视频元素出现 = 页面真的进了播放页（不是风控/登录/错误页）。
    const page = await pollEval(VIDEO_PROBE, (value) => value?.videoPresent === true, {
      timeoutMs: 30_000,
    })
    const pageEvidence = page.value ?? {}
    const environment = classifyEnvironment(pageEvidence)
    if (environment.unavailable) {
      captureArtifacts('video-page-unavailable')
      console.error(color.yellow(`\n[环境不可用] ${environment.reason}`))
      console.error(`       标题：${pageEvidence.title ?? '(空)'}`)
      console.error(`       URL：${pageEvidence.url ?? '(未知)'}`)
      return finishEnvironment(report, startedAt, environment.reason ?? '页面不可用')
    }
    // 页面本身正常、但等不到 video：更像播放页 DOM 回归（产品问题），不冒充环境不可用；
    // 记录下来继续跑后面的断言，把现场收集完整。
    if (!page.ok) {
      const detail = page.error ? `（最后一次错误：${page.error.message}）` : ''
      recordStep(
        report.steps,
        '视频页 video 元素出现',
        { ok: false, failures: [`等待 video 元素超时（30s）${detail}：播放页 DOM 可能改版，或页面未真正进入播放态。`] },
        pageEvidence,
      )
      captureArtifacts('video-no-video')
    }

    // ① 内容脚本注入：轮询到任一形态出现（锚点通常 1s 内；原生标记要等广告数据）。
    const injectionPoll = await pollEval(
      VIDEO_PROBE,
      (value) => judgeVideoInjection(value?.injection).ok,
      { timeoutMs: 15_000 },
    )
    const injection = judgeVideoInjection(injectionPoll.value?.injection)

    // ② AI 面板：上下文采集期间先出骨架，采集完空态出「生成总结」按钮；两者都算骨架可见。
    const panelPoll = await pollEval(VIDEO_PROBE, (value) => judgePanel(value?.panel).ok, {
      timeoutMs: 20_000,
    })
    const panel = judgePanel(panelPoll.value?.panel)

    // ① 的后半：控制台只把本扩展的 error 判失败（B 站自身网络/风控 error 记证据不判红）。
    let consoleVerdict = { ok: true, extensionErrors: [], toleratedConsoleErrors: [], pageErrors: [] }
    try {
      const messages = runJson(['console', '--json']).messages ?? []
      const pageErrors = runJson(['errors', '--json']).errors ?? []
      consoleVerdict = judgeConsole(messages, pageErrors, extensionId)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      consoleVerdict = { ...consoleVerdict, ok: false, failures: [`读取控制台/页面错误失败：${message}`] }
    }
    const injectionStep = {
      ok: injection.ok && consoleVerdict.ok,
      failures: [...(injection.failures ?? []), ...(consoleVerdict.failures ?? [])],
    }
    recordStep(
      report.steps,
      `视频页内容脚本注入（${injection.mode ?? '无注入标记'}）· 控制台无本扩展 error`,
      injectionStep,
      {
        injection: injectionPoll.value?.injection ?? null,
        console: {
          extensionErrors: consoleVerdict.extensionErrors ?? [],
          toleratedConsoleErrors: consoleVerdict.toleratedConsoleErrors ?? [],
          pageErrors: consoleVerdict.pageErrors ?? [],
        },
      },
    )
    if (!injectionStep.ok) captureArtifacts('video-injection')

    recordStep(report.steps, '视频页 AI 面板骨架/总结按钮可见', panel, {
      panel: panelPoll.value?.panel ?? null,
      waitedMs: 20_000,
    })
    if (!panel.ok) captureArtifacts('video-panel')

    // ---------- 断言 ③：设置页开关写回 storage ----------
    console.log(color.bold('\n[3/3] 设置页开关写回 storage'))
    const optionsUrl = `chrome-extension://${extensionId}/options.html`
    let optionsOpened = true
    try {
      openPage(optionsUrl)
    } catch (error) {
      optionsOpened = false
      recordStep(
        report.steps,
        '设置页开关写回 storage',
        {
          ok: false,
          failures: [`打开 ${optionsUrl} 失败：${error instanceof Error ? error.message : String(error)}`],
        },
        null,
      )
      captureArtifacts('options-open-failed', { timeout: 10_000 })
    }
    if (optionsOpened) {
      const optionsReady = await pollEval(
        `(() => ({ ready: (document.querySelector('#app') || {}).children.length > 0, title: document.title, url: location.href }))()`,
        (value) => value?.ready === true,
        { timeoutMs: 20_000 },
      )
      const optionsEvidence = optionsReady.value ?? {}
      if (!optionsReady.ok) {
        const isExtensionPage = String(optionsEvidence.url ?? '').startsWith('chrome-extension://')
        const title = String(optionsEvidence.title ?? '')
        recordStep(
          report.steps,
          '设置页开关写回 storage',
          {
            ok: false,
            failures: [
              isExtensionPage
                ? `设置页没有挂载 Vue（title=${title || '空'}）：打包产物损坏或扩展加载失败。`
                : `扩展页打不开（URL=${optionsEvidence.url ?? '未知'}）：扩展未加载或扩展 id 推算错误（期望 ${extensionId}）。`,
            ],
          },
          optionsEvidence,
        )
        captureArtifacts('options-not-ready')
      } else {
        const before = await evaluate(OPTIONS_STORAGE_PROBE)
        const clickResult = await evaluate(OPTIONS_CLICK_SCRIPT)
        if (!clickResult?.clicked) {
          recordStep(
            report.steps,
            '设置页开关写回 storage',
            { ok: false, failures: [clickResult?.reason ?? '找不到「AI 去广告总开关」输入框'] },
            { clickResult },
          )
          captureArtifacts('options-toggle-not-found')
        } else {
          const expected = !(before?.settings?.[TOGGLE_KEY] === true)
          const afterPoll = await pollEval(
            OPTIONS_STORAGE_PROBE,
            (value) => value?.settings?.[TOGGLE_KEY] === expected,
            { timeoutMs: 8_000 },
          )
          const after = afterPoll.value ?? {}
          const toggle = judgeStorageToggle(before?.settings, after?.settings, TOGGLE_KEY)
          recordStep(
            report.steps,
            `设置页开关写回 storage（${TOGGLE_KEY}: ${String(before?.settings?.[TOGGLE_KEY] ?? '未设置')} → ${String(after?.settings?.[TOGGLE_KEY] ?? '未设置')}）`,
            toggle,
            {
              before: before?.settings ?? null,
              after: after?.settings ?? null,
              checkedAfter: after?.checked ?? null,
              click: clickResult,
            },
          )
          if (!toggle.ok) captureArtifacts('options-storage')
        }
      }
    }
  } finally {
    try {
      runBrowser(['close'], { timeout: 20_000 })
    } catch {
      // 浏览器可能已退出；不影响判定。
    }
  }

  // ---------- 汇总 ----------
  finishReport(report, startedAt)
  if (report.failed > 0) {
    console.error(
      color.red(`\n[冒烟] ${report.passed}/${report.steps.length} 条通过，${report.failed} 条失败（${report.elapsedSeconds}s）`),
    )
    console.error(`       证据：${report.artifactDir}/（截图 + console/errors + report.json）`)
    return EXIT_ASSERT
  }
  console.log(color.green(`\n[冒烟] ${report.steps.length}/${report.steps.length} 条全部通过（${report.elapsedSeconds}s）`))
  console.log(`       证据：${report.artifactDir}/report.json`)
  return EXIT_OK
}

/** 环境不可用的收尾：先落 report 再返回退出码 2。 */
function finishEnvironment(report, startedAt, reason) {
  report.environmentUnavailable = reason
  finishReport(report, startedAt)
  console.error(`       证据：${report.artifactDir}/（截图 + console/errors + report.json）`)
  return EXIT_ENVIRONMENT
}

main()
  .then((exitCode) => {
    process.exitCode = exitCode
  })
  .catch((error) => {
    console.error('[冒烟] 未捕获异常：', error)
    process.exitCode = EXIT_ASSERT
  })
