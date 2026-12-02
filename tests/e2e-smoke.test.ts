// 打包扩展冒烟的**判定层**单测：真实浏览器断言在 `pnpm e2e:smoke`（B 接缝），
// 这里只锁「页面状态 → 通过/失败」的纯函数，避免整条冒烟只能靠真机跑一次才知道判定对不对。
// 判定口径（见 scripts/smoke-assertions.mjs 注释）：
// - 注入同时接受原生一体化（.bhx-marks）、回退浮层（.bh-marks/.bh-chapters）、影子宿主锚点
//   （bili-helper-anchor 自定义元素）三种形态——B 站改版/无广告视频时形态不同，不能只认一种；
// - 控制台只把**本扩展**的 error 判失败：B 站页面自身的网络/风控 error 记证据不判红，
//   否则门禁会被第三方噪声弄成 flaky；
// - 设置页开关读回 storage 真值；面板看影子 DOM 里骨架或「生成总结」按钮是否可见。
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import {
  classifyEnvironment,
  computeExtensionId,
  findMissingManifestFiles,
  judgeConsole,
  judgePanel,
  judgeStorageToggle,
  judgeVideoInjection,
  parseAgentJson,
} from '../scripts/smoke-assertions.mjs'

describe('findMissingManifestFiles：打包产物缺文件要按断言失败报，不冒充环境问题', () => {
  const manifest = {
    background: { service_worker: 'background.js' },
    action: { default_popup: 'popup.html' },
    options_ui: { page: 'options.html' },
    icons: { 16: 'icon/16.png' },
    content_scripts: [{ js: ['content-scripts/content.js'], css: ['content-scripts/content.css'] }],
    web_accessible_resources: [{ resources: ['content-scripts/content.css'], matches: [] }],
  }

  it('manifest 引用到的文件全部存在 → 无缺失', () => {
    expect(findMissingManifestFiles(manifest, () => true)).toEqual([])
  })

  it('缺 options.html：报告出来（冒烟先于浏览器启动就拦住坏产物）', () => {
    expect(findMissingManifestFiles(manifest, (file) => file !== 'options.html')).toEqual([
      'options.html',
    ])
  })

  it('缺背景脚本 / 图标 / 内容脚本：全部列出且去重', () => {
    const missing = findMissingManifestFiles(
      manifest,
      (file) => !['background.js', 'icon/16.png', 'content-scripts/content.css'].includes(file),
    )
    expect(missing).toEqual(['background.js', 'icon/16.png', 'content-scripts/content.css'])
  })

  it('字段缺失/类型异常时不炸（坏 manifest 是构建问题，不是脚本崩溃）', () => {
    expect(findMissingManifestFiles({}, () => false)).toEqual([])
    expect(findMissingManifestFiles({ content_scripts: [null, { js: 'not-an-array' }] }, () => false)).toEqual([])
  })
})

describe('computeExtensionId', () => {
  it('按 Chrome 未打包扩展规则：sha256(绝对路径) 前 32 位 hex，每位 0-f 映射到 a-p', () => {
    // 期望值由独立命令算出：printf %s /tmp/bili-helper-ext | sha256sum | cut -c1-32 | tr '0-9a-f' 'a-p'
    expect(computeExtensionId('/tmp/bili-helper-ext')).toBe('njophpknpmhefdiedmmohkhkcndofmhm')
  })

  it('32 位且全部落在 a-p（Chrome id 的字符集）', () => {
    const id = computeExtensionId('/home/user/Projects/bili-helper/.output/chrome-mv3')
    expect(id).toHaveLength(32)
    expect(id).toMatch(/^[a-p]{32}$/)
  })

  it('末尾斜杠归一化：路径相同则 id 相同（--extension 传目录时不该因写法不同而变）', () => {
    expect(computeExtensionId('/tmp/bili-helper-ext/')).toBe(computeExtensionId('/tmp/bili-helper-ext'))
  })

  it('相对路径拒绝：Chrome 用绝对路径算 id，硬猜会打开错误扩展页', () => {
    expect(() => computeExtensionId('.output/chrome-mv3')).toThrow(/绝对路径/)
  })
})

describe('parseAgentJson', () => {
  it('解析纯净 JSON 输出', () => {
    expect(parseAgentJson('{"success":true,"data":{"result":1}}')).toEqual({
      success: true,
      data: { result: 1 },
    })
  })

  it('容忍首尾空白与命令行 banner 行：取最后一个 JSON 对象', () => {
    const stdout = '⚠ Chrome is behind\n✓ 打开页面\n{"success":true,"data":{"result":"x"}}\n'
    expect(parseAgentJson(stdout)).toEqual({ success: true, data: { result: 'x' } })
  })

  it('没有 JSON 时抛出可读错误（而不是把 undefined 当结果继续断言）', () => {
    expect(() => parseAgentJson('command failed: 无输出')).toThrow(/JSON/)
  })
})

describe('judgeVideoInjection：接受原生 / 回退 / 锚点三种注入形态', () => {
  it('原生一体化：出现 .bhx-marks 即通过（首选形态）', () => {
    const verdict = judgeVideoInjection({ anchor: true, nativeMarks: true, fallbackMarks: false })
    expect(verdict).toMatchObject({ ok: true, mode: 'native' })
  })

  it('回退浮层：原生不可用但 .bh-marks/.bh-chapters 出现也算注入成功', () => {
    const verdict = judgeVideoInjection({ anchor: true, nativeMarks: false, fallbackMarks: true })
    expect(verdict).toMatchObject({ ok: true, mode: 'fallback' })
  })

  it('仅影子宿主锚点（如无广告/无章节的视频）：内容脚本确实跑起来了就通过', () => {
    const verdict = judgeVideoInjection({ anchor: true, nativeMarks: false, fallbackMarks: false })
    expect(verdict).toMatchObject({ ok: true, mode: 'anchor' })
  })

  it('三种形态都没有：判失败并说明缺什么（区分「扩展没加载」与「功能没生效」）', () => {
    const verdict = judgeVideoInjection({ anchor: false, nativeMarks: false, fallbackMarks: false })
    expect(verdict.ok).toBe(false)
    expect(verdict.mode).toBeNull()
    expect(verdict.failures.join('\n')).toContain('.bhx-marks')
    expect(verdict.failures.join('\n')).toContain('bili-helper-anchor')
  })

  it('原生与回退同时存在时报告原生形态（正常态不应误报回退）', () => {
    expect(
      judgeVideoInjection({ anchor: true, nativeMarks: true, fallbackMarks: true }).mode,
    ).toBe('native')
  })
})

describe('judgeConsole：只把本扩展的 error 判失败', () => {
  const id = 'dlghepfmfcpeochgaedenbeophfjjkln'

  it('干净控制台通过（warning/info/log 不算 error）', () => {
    const verdict = judgeConsole(
      [
        { type: 'info', text: '[bili-helper] 章节标记：官方=0 AI=0 上条=0' },
        { type: 'log', text: '白屏检测是否正常' },
        { type: 'warning', text: '[Vue warn]: 第三方组件 warning' },
      ],
      [],
      id,
    )
    expect(verdict.ok).toBe(true)
    expect(verdict.extensionErrors).toEqual([])
  })

  it('本扩展前缀的 error 判失败', () => {
    const verdict = judgeConsole(
      [{ type: 'error', text: '[bili-helper] 去广告定界调用失败: network 超时' }],
      [],
      id,
    )
    expect(verdict.ok).toBe(false)
    expect(verdict.extensionErrors).toHaveLength(1)
  })

  it('扩展页/脚本 URL 的 error 判失败（无前缀但确实来自扩展）', () => {
    const verdict = judgeConsole(
      [{ type: 'error', text: `Uncaught TypeError at chrome-extension://${id}/content-scripts/content.js:1` }],
      [],
      id,
    )
    expect(verdict.ok).toBe(false)
  })

  it('B 站页面自身的 error 只记证据不判红（网络/风控噪声不该让门禁 flaky）', () => {
    const verdict = judgeConsole(
      [
        { type: 'error', text: 'Failed to load resource: net::ERR_BLOCKED_BY_CLIENT' },
        { type: 'error', text: 'Uncaught (in promise) Error: 风控' },
      ],
      [],
      id,
    )
    expect(verdict.ok).toBe(true)
    expect(verdict.extensionErrors).toEqual([])
    expect(verdict.toleratedConsoleErrors).toHaveLength(2)
  })

  it('未捕获页面错误里涉及扩展 id 的判失败；无关页面异常放行', () => {
    const ours = judgeConsole([], [`Error at chrome-extension://${id}/background.js:3`], id)
    expect(ours.ok).toBe(false)

    const theirs = judgeConsole([], ['Error: 第三方脚本崩溃'], id)
    expect(theirs.ok).toBe(true)
    expect(theirs.pageErrors).toEqual([])
  })
})

describe('judgeStorageToggle：设置页开关写入后从 storage 读回', () => {
  it('关闭 → 打开：storage 真值翻转即通过', () => {
    const verdict = judgeStorageToggle({ adSkipEnabled: false }, { adSkipEnabled: true }, 'adSkipEnabled')
    expect(verdict).toMatchObject({ ok: true, expected: true })
  })

  it('打开 → 关闭同样通过（不假设初始状态）', () => {
    const verdict = judgeStorageToggle({ adSkipEnabled: true }, { adSkipEnabled: false }, 'adSkipEnabled')
    expect(verdict).toMatchObject({ ok: true, expected: false })
  })

  it('全新安装没有键：点为开并写入 storage 即通过', () => {
    expect(judgeStorageToggle(undefined, { adSkipEnabled: true }, 'adSkipEnabled').ok).toBe(true)
  })

  it('storage 值没变：判失败（界面点了但没写进去）', () => {
    const verdict = judgeStorageToggle(
      { adSkipEnabled: false },
      { adSkipEnabled: false },
      'adSkipEnabled',
    )
    expect(verdict.ok).toBe(false)
    expect(verdict.failures.join('\n')).toContain('adSkipEnabled')
  })

  it('storage 写入后缺键：判失败（写链异常）', () => {
    expect(judgeStorageToggle({ adSkipEnabled: false }, {}, 'adSkipEnabled').ok).toBe(false)
  })

  it('写到别的值：判失败（并非只有存在性）', () => {
    expect(
      judgeStorageToggle({ adSkipEnabled: false }, { adSkipEnabled: false }, 'adSkipEnabled').ok,
    ).toBe(false)
  })
})

describe('judgePanel：AI 面板骨架 / 总结按钮可见', () => {
  const base = {
    hostPresent: true,
    shadowOpen: true,
    rootVisible: true,
    summaryTab: '总结',
  }

  it('总结按钮可见通过（AI 请求跳过，不花 token）', () => {
    const verdict = judgePanel({ ...base, generateVisible: true, skeletonVisible: false })
    expect(verdict.ok).toBe(true)
  })

  it('上下文采集中的骨架可见也算骨架通过', () => {
    const verdict = judgePanel({ ...base, generateVisible: false, skeletonVisible: true })
    expect(verdict.ok).toBe(true)
  })

  it('面板宿主在但不可见：判失败并说明（落位失败/被全屏 gate 隐藏）', () => {
    const verdict = judgePanel({ ...base, rootVisible: false, generateVisible: true, skeletonVisible: false })
    expect(verdict.ok).toBe(false)
    expect(verdict.failures.join('\n')).toContain('可见')
  })

  it('找不到总结 tab：判失败（面板壳没渲染出来）', () => {
    const verdict = judgePanel({ ...base, summaryTab: null, generateVisible: true, skeletonVisible: false })
    expect(verdict.ok).toBe(false)
  })

  it('没有「生成总结」也没有骨架：判失败（空壳面板不算通过）', () => {
    const verdict = judgePanel({ ...base, generateVisible: false, skeletonVisible: false })
    expect(verdict.ok).toBe(false)
  })
})

describe('classifyEnvironment：页面/网络不可用要明确报环境不可用，不算通过', () => {
  it('视频页正常加载不报环境问题', () => {
    expect(
      classifyEnvironment({
        videoPresent: true,
        url: 'https://www.bilibili.com/video/BV1GJ411x7h7/',
        title: '【官方 MV】Never Gonna Give You Up',
        bodyText: '',
      }).unavailable,
    ).toBe(false)
  })

  it('被风控/登录页拦截：环境不可用', () => {
    const verdict = classifyEnvironment({
      videoPresent: false,
      url: 'https://passport.bilibili.com/login',
      title: '登录',
      bodyText: '',
    })
    expect(verdict.unavailable).toBe(true)
    expect(verdict.reason).toBeTruthy()
  })

  it('安全验证 / 404 错误页：环境不可用', () => {
    expect(
      classifyEnvironment({
        videoPresent: false,
        url: 'https://www.bilibili.com/video/BV1xx/',
        title: '安全验证',
        bodyText: '',
      }).unavailable,
    ).toBe(true)
    expect(
      classifyEnvironment({
        videoPresent: false,
        url: 'https://www.bilibili.com/404',
        title: '404 Not Found',
        bodyText: '页面不存在',
      }).unavailable,
    ).toBe(true)
  })

  it('chrome-error 页 / 空标题：网络层失败，环境不可用', () => {
    expect(
      classifyEnvironment({
        videoPresent: false,
        url: 'chrome-error://chromewebdata/',
        title: '网页无法打开',
        bodyText: '',
      }).unavailable,
    ).toBe(true)
    expect(
      classifyEnvironment({ videoPresent: false, url: 'https://www.bilibili.com/', title: '', bodyText: '' })
        .unavailable,
    ).toBe(true)
  })

  it('页面正常但找不到 video：是产品回归，不冒充环境问题', () => {
    const verdict = classifyEnvironment({
      videoPresent: false,
      url: 'https://www.bilibili.com/video/BV1GJ411x7h7/',
      title: '某个视频_哔哩哔哩_bilibili',
      bodyText: '页面正文',
    })
    expect(verdict.unavailable).toBe(false)
    expect(verdict.reason).toBeNull()
  })
})

describe('冒烟接线：探针键名与判定层必须同键（纯函数单测抓不到这类错位）', () => {
  const source = readFileSync(new URL('../scripts/e2e-smoke.mjs', import.meta.url), 'utf8')

  it('VIDEO_PROBE 返回 videoPresent；轮询条件与 classifyEnvironment 读同一键', () => {
    expect(source).toContain("videoPresent: !!document.querySelector('video')")
    expect(source).toContain('value?.videoPresent === true')
    expect(source).toContain('classifyEnvironment(pageEvidence)')
    // 防止退回旧键名：探针给 video、判定读 videoPresent 会让「环境不可用」短路永不生效。
    expect(source).not.toMatch(/value\?\.video\s*===/)
    expect(source).not.toContain("    video: !!document.querySelector('video')")
  })
})
