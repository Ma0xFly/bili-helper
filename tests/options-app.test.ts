// @vitest-environment happy-dom
// options 页 AI 助手组的组件级回归：字段回填、运行模式的开关化表达（开关关=local、
// 开=server、回退勾上=auto）、向量端点默认折叠、保存写 storage 完整表单值。
import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import App from '../entrypoints/options/App.vue'
import { AD_SIGNAL_CORPUS } from '../modules/ai/rag/corpus'
import { readUserCorpus } from '../modules/ai/rag/user-corpus'
import { AD_FEEDBACK_STORAGE_KEY } from '../modules/content/ad-feedback'
import { resetPlayerApiCache } from '../modules/video/collectors'
import { resetWbiKeyCache } from '../modules/video/wbi'
import { todayString } from '../modules/content/logic'
import type { AiSettings } from '../modules/settings'

afterEach(() => {
  vi.unstubAllGlobals()
})

/** 体检用 fetch 桩：记录被探测的地址，按路径回最小可用响应。 */
function stubProbeFetch(): string[] {
  const calls: string[] = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: RequestInfo | URL) => {
      const target = String(url)
      calls.push(target)
      if (target.includes('/embeddings')) {
        return new Response(JSON.stringify({ data: [{ index: 0, embedding: [0.1] }] }), { status: 200 })
      }
      if (target.includes('/ai/health')) {
        return new Response(JSON.stringify({ ok: true }), { status: 200 })
      }
      return new Response(JSON.stringify({ choices: [{ message: { content: 'pong' } }] }), {
        status: 200,
      })
    }),
  )
  return calls
}

function findButton(wrapper: ReturnType<typeof mount>, text: string) {
  const button = wrapper.findAll('button').find((item) => item.text().includes(text))
  if (!button) throw new Error(`找不到按钮：${text}`)
  return button
}

/**
 * 共用保存条（连接页与去广告识别页同一元素）：v-show 下八页都在 DOM 里，
 * 不再按页作用域定位。建方案模式下底栏主按钮会换成「存为方案」（同样带 .primary），
 * 所以还要按文案挑准。
 */
function saveSettingsButton(wrapper: ReturnType<typeof mount>) {
  const button = wrapper
    .findAll('.actions button.primary')
    .find((item) => item.text().includes('保存设置'))
  if (!button) throw new Error('找不到「保存设置」按钮')
  return button
}

/** 「保存设置」在不在（建方案模式下它被换成「存为方案」）。 */
function hasSaveSettingsButton(wrapper: ReturnType<typeof mount>): boolean {
  return wrapper
    .findAll('.actions button.primary')
    .some((item) => item.text().includes('保存设置'))
}

/** 点侧栏切到指定顶层页（v-show 切页不丢已填表单）。 */
async function openOptionsPage(wrapper: ReturnType<typeof mount>, label: string): Promise<void> {
  const nav = wrapper.findAll('button.sidebar-item').find((item) => item.text() === label)
  if (!nav) throw new Error(`找不到页面：${label}`)
  await nav.trigger('click')
  await flushPromises()
}

/** 点当前页内的页签（role=tab，按文案匹配）。 */
async function openTab(wrapper: ReturnType<typeof mount>, label: string): Promise<void> {
  const tab = wrapper.findAll('[role="tab"]').find((item) => item.text() === label)
  if (!tab) throw new Error(`找不到页签：${label}`)
  await tab.trigger('click')
  await flushPromises()
}

/**
 * v-show 靠内联 display:none 隐藏；happy-dom 的 isVisible() 不可靠，
 * 沿祖先链查有没有 display:none，判断元素是否真的不可见。
 */
function hiddenByDisplayNone(el: Element): boolean {
  for (let node: Element | null = el; node !== null; node = node.parentElement) {
    if ((node as HTMLElement).style?.display === 'none') return true
  }
  return false
}

/** 服务与方案页「对话端点」主工作表单的字段。 */
function chatField(wrapper: ReturnType<typeof mount>, selector: string) {
  return wrapper.find(`.page[aria-label="服务与方案"] .chat-endpoint-card ${selector}`)
}

/** 去广告识别页「向量端点」折叠区（#advanced-embed）内的字段。 */
function embedField(wrapper: ReturnType<typeof mount>, selector: string) {
  return wrapper.find(`#advanced-embed ${selector}`)
}

/** 去广告识别页「去广告专用端点」折叠区（#advanced-detect）内的字段。 */
function detectField(wrapper: ReturnType<typeof mount>, selector: string) {
  return wrapper.find(`#advanced-detect ${selector}`)
}

/** 去广告专用端点的模型输入框（模板里是没有 type 属性的普通输入框）。 */
function detectModelField(wrapper: ReturnType<typeof mount>) {
  const input = wrapper
    .findAll('#advanced-detect input')
    .find((item) => item.attributes('type') === undefined)
  if (!input) throw new Error('找不到去广告端点模型输入框')
  return input
}

async function storedSettings(): Promise<AiSettings> {
  const result = await chrome.storage.sync.get('aiAssistantSettings')
  return result.aiAssistantSettings as AiSettings
}

function inputValue(el: Element): string {
  return (el as HTMLInputElement).value
}

const SERVER_URL_PLACEHOLDER = 'https://your-service.example.com'

describe('options AI 助手表单', () => {
  it('字段回填 + 服务器开关态；关掉开关即 local 且服务器字段消失', async () => {
    await chrome.storage.sync.set({
      aiAssistantSettings: {
        apiUrl: 'https://chat.example/v1',
        model: 'gpt-4o-mini',
        apiKey: 'sk-chat',
        mode: 'server',
        serverBaseUrl: 'https://srv.example',
        serverToken: 'tok',
      },
    })

    const wrapper = mount(App)
    await flushPromises() // 等 onMounted 异步回填完成

    // 字段回填：对话 Base URL 与模型取到存储值。
    expect(inputValue(wrapper.find('input[type="url"]').element)).toBe('https://chat.example/v1')
    expect(inputValue(wrapper.find('input[aria-label="对话模型"]').element)).toBe('gpt-4o-mini')

    // mode=server → 服务器开关为开，字段可见且回填，回退子开关为关。
    const serverSwitch = wrapper.find('input[aria-label="使用自己的服务器"]')
    expect((serverSwitch.element as HTMLInputElement).checked).toBe(true)
    const serverUrlInput = wrapper.find(`input[placeholder="${SERVER_URL_PLACEHOLDER}"]`)
    expect(serverUrlInput.exists()).toBe(true)
    expect(inputValue(serverUrlInput.element)).toBe('https://srv.example')
    expect(
      (wrapper.find('input[aria-label="服务器失败时回退直连"]').element as HTMLInputElement).checked,
    ).toBe(false)

    // 关掉服务器开关 → 服务器字段整块消失（v-if），模式落回 local。
    await serverSwitch.setValue(false)
    expect(wrapper.find(`input[placeholder="${SERVER_URL_PLACEHOLDER}"]`).exists()).toBe(false)

    // 点保存：storage 写入完整表单值（含改动后的 mode、默认关的 adSkipEnabled、
    // 默认开的 panelEnabled 与 chapterMarksEnabled；服务器地址保留，便于再开回来）。
    await saveSettingsButton(wrapper).trigger('click')
    await flushPromises()
    expect(await storedSettings()).toEqual({
      apiUrl: 'https://chat.example/v1',
      model: 'gpt-4o-mini',
      apiKey: 'sk-chat',
      apiFormat: 'openai',
      embedBaseUrl: '',
      embedModel: '',
      embedKey: '',
      detectApiUrl: '',
      detectModel: '',
      detectApiKey: '',
      detectApiFormat: 'inherit',
      mode: 'local',
      serverBaseUrl: 'https://srv.example',
      serverToken: 'tok',
      adSkipEnabled: false,
      panelEnabled: true,
      chapterMarksEnabled: true,
    })
  })

  it('mode=auto 回填为「开关开 + 回退勾上」；取消回退保存即 server', async () => {
    await chrome.storage.sync.set({
      aiAssistantSettings: { mode: 'auto', serverBaseUrl: 'https://srv.example' },
    })

    const wrapper = mount(App)
    await flushPromises()

    expect(
      (wrapper.find('input[aria-label="使用自己的服务器"]').element as HTMLInputElement).checked,
    ).toBe(true)
    const fallback = wrapper.find('input[aria-label="服务器失败时回退直连"]')
    expect((fallback.element as HTMLInputElement).checked).toBe(true)

    await fallback.setValue(false)
    await saveSettingsButton(wrapper).trigger('click')
    await flushPromises()
    expect((await storedSettings()).mode).toBe('server')
  })

  it('开启服务器开关默认落 server；再勾回退落 auto（无需认识模式术语）', async () => {
    const wrapper = mount(App)
    await flushPromises()

    // 默认 local：服务器字段不渲染，回退开关也无处可点。
    expect(wrapper.find(`input[placeholder="${SERVER_URL_PLACEHOLDER}"]`).exists()).toBe(false)

    await wrapper.find('input[aria-label="使用自己的服务器"]').setValue(true)
    await saveSettingsButton(wrapper).trigger('click')
    await flushPromises()
    expect((await storedSettings()).mode).toBe('server')

    await wrapper.find('input[aria-label="服务器失败时回退直连"]').setValue(true)
    await saveSettingsButton(wrapper).trigger('click')
    await flushPromises()
    expect((await storedSettings()).mode).toBe('auto')
  })

  it('关掉服务器开关后重开，回退意愿不丢（仍为 auto）', async () => {
    await chrome.storage.sync.set({ aiAssistantSettings: { mode: 'auto' } })

    const wrapper = mount(App)
    await flushPromises()

    const serverSwitch = wrapper.find('input[aria-label="使用自己的服务器"]')
    await serverSwitch.setValue(false)
    await serverSwitch.setValue(true)
    expect(
      (wrapper.find('input[aria-label="服务器失败时回退直连"]').element as HTMLInputElement).checked,
    ).toBe(true)

    await saveSettingsButton(wrapper).trigger('click')
    await flushPromises()
    expect((await storedSettings()).mode).toBe('auto')
  })

  it('向量端点默认折叠（继承对话端点），展开后字段可编辑并随保存写回', async () => {
    const wrapper = mount(App)
    await flushPromises()

    // happy-dom 下 isVisible() 不可靠，直接断言 v-show 写入的内联 display。
    const advanced = wrapper.find('#advanced-embed')
    expect((advanced.element as HTMLElement).style.display).toBe('none')
    expect(wrapper.find('input[aria-label="嵌入模型"]').exists()).toBe(true)

    const toggle = wrapper.find('button[aria-controls="advanced-embed"]')
    expect(toggle.text()).toContain('向量端点')
    await toggle.trigger('click')
    expect((advanced.element as HTMLElement).style.display).not.toBe('none')
    expect(toggle.text()).toContain('收起')

    const embedModel = wrapper.find('input[aria-label="嵌入模型"]')
    await embedModel.setValue('bge-m3')
    await saveSettingsButton(wrapper).trigger('click')
    await flushPromises()
    expect((await storedSettings()).embedModel).toBe('bge-m3')
  })

  it('广告词库：补录 → 列表出现 → 重复红灯 → 删除消失', async () => {
    const wrapper = mount(App)
    await flushPromises()

    expect(wrapper.text()).toContain(`内置 ${AD_SIGNAL_CORPUS.length} 条`)
    expect(wrapper.text()).toContain('你还没有补录词条')

    await wrapper.find('input[aria-label="补录词条"]').setValue('某新品牌')
    await wrapper.find('select[aria-label="词条品类"]').setValue('brands-digital')
    await wrapper.find('input[aria-label="词条来源备注"]').setValue('BV1xx 03:20 漏检')
    await findButton(wrapper, '补录').trigger('click')
    await flushPromises()

    expect(wrapper.find('.corpus-word').text()).toBe('某新品牌')
    expect(wrapper.find('.corpus-tag').text()).toBe('brands-digital')
    expect(wrapper.find('.corpus-note').text()).toContain('BV1xx')
    expect(wrapper.text()).toContain('已补录「某新品牌」')

    // 同词重复补录：红灯说明原因，不产生第二条。
    await wrapper.find('input[aria-label="补录词条"]').setValue('某新品牌')
    await findButton(wrapper, '补录').trigger('click')
    await flushPromises()
    expect(wrapper.text()).toContain('已经在你的词库里')
    expect(wrapper.findAll('.corpus-item')).toHaveLength(1)

    // 内置词库已有的词同样拦下。
    await wrapper.find('input[aria-label="补录词条"]').setValue('恰饭')
    await findButton(wrapper, '补录').trigger('click')
    await flushPromises()
    expect(wrapper.text()).toContain('内置词库已经有这个词')

    await wrapper.find('button[aria-label="删除 某新品牌"]').trigger('click')
    await flushPromises()
    expect(wrapper.find('.corpus-word').exists()).toBe(false)
    expect(await readUserCorpus()).toEqual([])
  })

  it('广告词库：清空补录', async () => {
    await chrome.storage.local.set({
      biliHelperUserCorpus: [
        { text: '词A', category: 'scripts', kind: 'script', weight: 2, note: '', createdAt: 'x' },
        { text: '词B', category: 'deals', kind: 'deal', weight: 2, note: '', createdAt: 'x' },
      ],
    })

    const wrapper = mount(App)
    await flushPromises()
    expect(wrapper.findAll('.corpus-item')).toHaveLength(2)

    await findButton(wrapper, '清空补录').trigger('click')
    await flushPromises()
    expect(wrapper.findAll('.corpus-item')).toHaveLength(0)
    expect(await readUserCorpus()).toEqual([])
  })

  it('广告词库：导出入库 patch（格式与 corpus/*.md 同构，可复制走审核入库）', async () => {
    await chrome.storage.local.set({
      biliHelperUserCorpus: [
        {
          text: '某新品牌',
          category: 'brands-digital',
          kind: 'brand',
          weight: 1,
          note: 'BV1xx 03:20 漏检',
          createdAt: 'x',
        },
      ],
    })
    // 剪贴板不可用是常态（无焦点/权限），必须降级到文本框手动复制而不是报错。
    Object.defineProperty(globalThis.navigator, 'clipboard', {
      value: { writeText: vi.fn(async () => Promise.reject(new Error('denied'))) },
      configurable: true,
    })

    const wrapper = mount(App)
    await flushPromises()
    expect(wrapper.find('textarea[aria-label="导出的词库 patch"]').exists()).toBe(false)

    await findButton(wrapper, '导出入库 patch').trigger('click')
    await flushPromises()

    const patch = wrapper.find('textarea[aria-label="导出的词库 patch"]')
    expect(patch.exists()).toBe(true)
    const value = (patch.element as HTMLTextAreaElement).value
    expect(value).toContain('# —— brands-digital.md ——')
    expect(value).toContain('# 来源：BV1xx 03:20 漏检')
    expect(value).toContain('某新品牌')
    expect(wrapper.findAll('.feedback.warn')).toHaveLength(1)
  })

  it('服务商预设：选中即填地址、模型占位随预设切换；手改地址回落「自定义」', async () => {
    const wrapper = mount(App)
    await flushPromises()

    const select = wrapper.find('select[aria-label="服务商预设"]')
    await select.setValue('DeepSeek')
    const baseUrl = wrapper.find('input[type="url"]')
    expect(inputValue(baseUrl.element)).toBe('https://api.deepseek.com/v1')
    // 模型输入的占位符换成该服务商的推荐名（只是提示，不写入表单值）。
    expect(wrapper.find('input[aria-label="对话模型"]').attributes('placeholder')).toBe(
      'deepseek-chat',
    )
    // 下拉反显当前命中的预设（computed 从地址反推）。
    expect((select.element as HTMLSelectElement).value).toBe('DeepSeek')

    // 手动改地址：预设回落「自定义」，占位符回到通用默认。
    await baseUrl.setValue('https://my-proxy.example/v1')
    const after = wrapper.find('select[aria-label="服务商预设"]')
    expect((after.element as HTMLSelectElement).value).toBe('custom')
    expect(wrapper.find('input[aria-label="对话模型"]').attributes('placeholder')).toBe(
      'gpt-4o-mini',
    )
    // 保存后表单值保持手动填的地址，不被预设覆盖。
    await saveSettingsButton(wrapper).trigger('click')
    await flushPromises()
    expect((await storedSettings()).apiUrl).toBe('https://my-proxy.example/v1')
  })

  it('内联对话测试：只发对话请求，就地报绿；不碰服务器与向量', async () => {
    await chrome.storage.sync.set({
      aiAssistantSettings: {
        mode: 'local',
        apiUrl: 'https://chat.example/v1',
        model: 'm-1',
        apiKey: 'k-1',
      },
    })
    const calls = stubProbeFetch()

    const wrapper = mount(App)
    await flushPromises()
    await wrapper.find('button[aria-label="测试对话端点"]').trigger('click')
    await flushPromises()

    expect(calls).toContain('https://chat.example/v1/chat/completions')
    expect(calls.some((url) => url.includes('/embeddings') || url.includes('/ai/health'))).toBe(false)
    const feedback = wrapper.findAll('.feedback')
    expect(feedback).toHaveLength(1)
    expect(feedback[0]?.classes()).toContain('ok')
    expect(feedback[0]?.text()).toContain('连接成功')
    expect(feedback[0]?.text()).toContain('m-1')
  })

  it('内联服务器测试：探 /ai/health，开关没开时按钮不存在', async () => {
    await chrome.storage.sync.set({
      aiAssistantSettings: { mode: 'local', serverBaseUrl: 'https://srv.example', serverToken: 'tok' },
    })
    const calls = stubProbeFetch()

    const wrapper = mount(App)
    await flushPromises()
    expect(wrapper.find('button[aria-label="测试服务器连接"]').exists()).toBe(false)

    await wrapper.find('input[aria-label="使用自己的服务器"]').setValue(true)
    await wrapper.find('button[aria-label="测试服务器连接"]').trigger('click')
    await flushPromises()

    expect(calls).toEqual(['https://srv.example/ai/health'])
    expect(wrapper.find('.feedback.ok')?.text()).toContain('连接成功')
  })

  it('内联服务器测试：未提供体检接口报黄灯，不当成失败', async () => {
    await chrome.storage.sync.set({
      aiAssistantSettings: { mode: 'server', serverBaseUrl: 'https://srv.example' },
    })
    vi.stubGlobal('fetch', vi.fn(async () => new Response('', { status: 404 })))

    const wrapper = mount(App)
    await flushPromises()
    await wrapper.find('button[aria-label="测试服务器连接"]').trigger('click')
    await flushPromises()

    const feedback = wrapper.find('.feedback')
    expect(feedback.classes()).toContain('warn')
    expect(feedback.text()).toContain('未提供体检接口')
  })

  it('内联测试运行中按钮禁用；结果只反映最新一轮，不累积', async () => {
    await chrome.storage.sync.set({
      aiAssistantSettings: {
        mode: 'local',
        apiUrl: 'https://chat.example/v1',
        model: 'm-1',
        apiKey: 'k',
      },
    })
    let releaseFirst: ((response: Response) => void) | undefined
    let invocation = 0
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        invocation += 1
        // 第一轮挂住，验证按钮进入禁用态（防重入，也就防住了迟到结果覆盖新一轮）。
        if (invocation === 1) return new Promise<Response>((resolve) => { releaseFirst = resolve })
        return new Response('{"error":"nope"}', { status: 401 })
      }),
    )

    const wrapper = mount(App)
    await flushPromises()
    const button = wrapper.find('button[aria-label="测试对话端点"]')
    await button.trigger('click')
    expect(button.text()).toContain('测试中')
    expect((button.element as HTMLButtonElement).disabled).toBe(true)

    releaseFirst?.(new Response(JSON.stringify({ choices: [{ message: { content: 'pong' } }] }), { status: 200 }))
    await flushPromises()
    expect(wrapper.findAll('.feedback')).toHaveLength(1)
    expect(wrapper.find('.feedback.ok')?.text()).toContain('连接成功')
    expect((wrapper.find('button[aria-label="测试对话端点"]').element as HTMLButtonElement).disabled).toBe(false)

    // 第二轮（401）：旧绿灯必须被替换，而不是两条并排堆着。
    await wrapper.find('button[aria-label="测试对话端点"]').trigger('click')
    await flushPromises()
    const feedback = wrapper.findAll('.feedback')
    expect(feedback).toHaveLength(1)
    expect(feedback[0]?.classes()).toContain('fail')
  })

  it('内联对话测试：红灯给出可执行原因，按钮从「测试中…」恢复', async () => {
    await chrome.storage.sync.set({
      aiAssistantSettings: { mode: 'local', apiUrl: 'https://chat.example/v1', model: 'm-1', apiKey: 'bad' },
    })
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{"error":"nope"}', { status: 401 })))

    const wrapper = mount(App)
    await flushPromises()
    await wrapper.find('button[aria-label="测试对话端点"]').trigger('click')
    await flushPromises()

    const feedback = wrapper.find('.feedback')
    expect(feedback.classes()).toContain('fail')
    expect(feedback.text()).toContain('未授权')
    const button = wrapper.find('button[aria-label="测试对话端点"]')
    expect(button.text()).toBe('测试连接')
    expect((button.element as HTMLButtonElement).disabled).toBe(false)
  })

  it('内联对话测试：没填 Base URL / 模型时直接提示，不发网络请求', async () => {
    const calls = stubProbeFetch()
    const wrapper = mount(App)
    await flushPromises()
    await wrapper.find('button[aria-label="测试对话端点"]').trigger('click')
    await flushPromises()

    expect(calls).toHaveLength(0)
    expect(wrapper.find('.feedback.fail')?.text()).toContain('请先填写 Base URL 和模型')
  })

  it('内联向量测试：继承对话端点配置就地探测，通过报绿', async () => {
    await chrome.storage.sync.set({
      aiAssistantSettings: {
        mode: 'local',
        apiUrl: 'https://chat.example/v1',
        model: 'm-1',
        apiKey: 'k',
        embedBaseUrl: 'https://emb.example',
        embedModel: 'bge-m3',
      },
    })
    const calls = stubProbeFetch()

    const wrapper = mount(App)
    await flushPromises()
    await wrapper.find('button[aria-controls="advanced-embed"]').trigger('click')
    await wrapper.find('button[aria-label="测试向量端点"]').trigger('click')
    await flushPromises()

    expect(calls).toContain('https://emb.example/embeddings')
    expect(wrapper.find('.feedback.ok')?.text()).toContain('bge-m3')
  })

  it('内联向量测试：失败报红并给出原因', async () => {
    await chrome.storage.sync.set({
      aiAssistantSettings: {
        mode: 'local',
        apiUrl: 'https://chat.example/v1',
        model: 'm-1',
        apiKey: 'k',
      },
    })
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('{"error":"boom"}', { status: 500 })),
    )

    const wrapper = mount(App)
    await flushPromises()
    await wrapper.find('button[aria-controls="advanced-embed"]').trigger('click')
    await wrapper.find('button[aria-label="测试向量端点"]').trigger('click')
    await flushPromises()

    const feedback = wrapper.find('.feedback')
    expect(feedback.classes()).toContain('fail')
    expect(feedback.text()).toContain('连接失败')
  })

  it('内联服务器测试：红灯给出可执行原因', async () => {
    await chrome.storage.sync.set({
      aiAssistantSettings: { mode: 'server', serverBaseUrl: 'https://srv.example', serverToken: 'bad' },
    })
    vi.stubGlobal('fetch', vi.fn(async () => new Response('', { status: 401 })))

    const wrapper = mount(App)
    await flushPromises()
    await wrapper.find('button[aria-label="测试服务器连接"]').trigger('click')
    await flushPromises()

    const feedback = wrapper.find('.feedback')
    expect(feedback.classes()).toContain('fail')
    expect(feedback.text()).toContain('连接失败')
    expect(feedback.text()).toContain('Server Token')
  })

  it('内联测试用表单当前值：改了地址没保存也测新地址', async () => {
    await chrome.storage.sync.set({
      aiAssistantSettings: { mode: 'local', apiUrl: 'https://old.example/v1', model: 'm-1', apiKey: 'k' },
    })
    const calls = stubProbeFetch()

    const wrapper = mount(App)
    await flushPromises()
    await wrapper.find('input[type="url"]').setValue('https://new.example/v1')
    await wrapper.find('button[aria-label="测试对话端点"]').trigger('click')
    await flushPromises()

    expect(calls).toContain('https://new.example/v1/chat/completions')
    expect(calls.some((url) => url.includes('old.example'))).toBe(false)
  })

  it('AI 去广告总开关回填并写回 schema', async () => {
    await chrome.storage.sync.set({
      aiAssistantSettings: { adSkipEnabled: true },
    })

    const wrapper = mount(App)
    await flushPromises()

    const checkbox = wrapper.find('input[aria-label="AI 去广告总开关"]')
    expect((checkbox.element as HTMLInputElement).checked).toBe(true)

    await checkbox.setValue(false)
    await saveSettingsButton(wrapper).trigger('click')
    await flushPromises()
    expect((await storedSettings()).adSkipEnabled).toBe(false)
  })

  it('AI 面板显示开关默认开、回填并写回 schema', async () => {
    const wrapper = mount(App)
    await flushPromises()

    const checkbox = wrapper.find('input[aria-label="AI 面板显示总开关"]')
    expect((checkbox.element as HTMLInputElement).checked).toBe(true)

    await checkbox.setValue(false)
    await saveSettingsButton(wrapper).trigger('click')
    await flushPromises()
    expect((await storedSettings()).panelEnabled).toBe(false)
  })

  it('存储的 panelEnabled=false 回填为关', async () => {
    await chrome.storage.sync.set({
      aiAssistantSettings: { panelEnabled: false },
    })

    const wrapper = mount(App)
    await flushPromises()

    const checkbox = wrapper.find('input[aria-label="AI 面板显示总开关"]')
    expect((checkbox.element as HTMLInputElement).checked).toBe(false)
  })

  it('章节标记开关默认开、回填并写回 schema', async () => {
    await chrome.storage.sync.set({
      aiAssistantSettings: { chapterMarksEnabled: false },
    })

    const wrapper = mount(App)
    await flushPromises()

    const checkbox = wrapper.find('input[aria-label="进度条章节标记总开关"]')
    expect((checkbox.element as HTMLInputElement).checked).toBe(false)

    await checkbox.setValue(true)
    await saveSettingsButton(wrapper).trigger('click')
    await flushPromises()
    expect((await storedSettings()).chapterMarksEnabled).toBe(true)
  })

  it('导出成功路径：写入剪贴板并报绿灯', async () => {
    await chrome.storage.local.set({
      biliHelperUserCorpus: [
        { text: '某新品牌', category: 'brands-digital', kind: 'brand', weight: 1, note: '', createdAt: 'x' },
      ],
    })
    const writeText = vi.fn(async (_text: string) => undefined)
    Object.defineProperty(globalThis.navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    })

    const wrapper = mount(App)
    await flushPromises()
    await findButton(wrapper, '导出入库 patch').trigger('click')
    await flushPromises()

    expect(writeText).toHaveBeenCalledTimes(1)
    expect(String(writeText.mock.calls[0]?.[0])).toContain('某新品牌')
    expect(wrapper.find('.feedback.ok')?.text()).toContain('已复制到剪贴板')
    expect(wrapper.find('textarea[aria-label="导出的词库 patch"]').exists()).toBe(true)
  })

  it('补录成功后已生成的 patch 立即失效（不能让用户复制走旧内容）', async () => {
    Object.defineProperty(globalThis.navigator, 'clipboard', {
      value: { writeText: vi.fn(async () => undefined) },
      configurable: true,
    })
    const wrapper = mount(App)
    await flushPromises()

    await wrapper.find('input[aria-label="补录词条"]').setValue('词A')
    await findButton(wrapper, '补录').trigger('click')
    await flushPromises()
    await findButton(wrapper, '导出入库 patch').trigger('click')
    await flushPromises()
    expect(wrapper.find('textarea[aria-label="导出的词库 patch"]').exists()).toBe(true)

    await wrapper.find('input[aria-label="补录词条"]').setValue('词B')
    await findButton(wrapper, '补录').trigger('click')
    await flushPromises()
    expect(wrapper.find('textarea[aria-label="导出的词库 patch"]').exists()).toBe(false)
  })

  it('删除/清空写失败：红灯报错且列表不假装变了', async () => {
    await chrome.storage.local.set({
      biliHelperUserCorpus: [
        { text: '词A', category: 'scripts', kind: 'script', weight: 2, note: '', createdAt: 'x' },
      ],
    })
    const wrapper = mount(App)
    await flushPromises()

    const setMock = chrome.storage.local.set as unknown as ReturnType<typeof vi.fn>
    setMock.mockRejectedValueOnce(new Error('quota exceeded'))
    await wrapper.find('button[aria-label="删除 词A"]').trigger('click')
    await flushPromises()
    expect(wrapper.find('.feedback.fail')?.text()).toContain('删除失败')
    expect(wrapper.findAll('.corpus-item')).toHaveLength(1)

    setMock.mockRejectedValueOnce(new Error('quota exceeded'))
    await findButton(wrapper, '清空补录').trigger('click')
    await flushPromises()
    expect(wrapper.find('.feedback.fail')?.text()).toContain('清空失败')
    expect(wrapper.findAll('.corpus-item')).toHaveLength(1)
  })

  it('server 模式：词库卡明说补录不参与服务器识别，补录成功只给黄灯', async () => {
    await chrome.storage.sync.set({
      aiAssistantSettings: { mode: 'server', serverBaseUrl: 'https://srv.example' },
    })

    const wrapper = mount(App)
    await flushPromises()
    expect(wrapper.text()).toContain('当前识别在服务器上做')

    await wrapper.find('input[aria-label="补录词条"]').setValue('某新品牌')
    await findButton(wrapper, '补录').trigger('click')
    await flushPromises()

    const hint = wrapper.find('.feedback.warn')
    expect(hint.exists()).toBe(true)
    expect(hint.text()).toContain('只在浏览器直连时生效')
    expect(hint.text()).toContain('导出入库 patch')
    // 词确实存下了（回退直连时要用），只是不承诺服务器侧生效。
    expect(await readUserCorpus()).toHaveLength(1)
  })

  it('诊断记录卡：展示存储中的失败（含原始响应摘录）并可清空', async () => {
    await chrome.storage.local.set({
      aiFailureLog: [
        {
          time: Date.UTC(2026, 0, 1, 12, 34, 56),
          feature: '总结',
          kind: 'parse',
          message: '响应不是合法 JSON，请确认端点是否 OpenAI 兼容',
          rawExcerpt: 'The model replied in plain text',
          endpoint: 'https://ark.example/api/coding',
          model: 'm-1',
        },
      ],
    })

    const wrapper = mount(App)
    await flushPromises()
    await openOptionsPage(wrapper, '备份与诊断')
    await openTab(wrapper, '诊断')

    const item = wrapper.find('.diag-log-item')
    expect(item.exists()).toBe(true)
    expect(item.text()).toContain('总结')
    expect(item.text()).toContain('parse')
    expect(item.text()).toContain('响应不是合法 JSON')
    expect(wrapper.find('.diag-log-raw').text()).toContain('The model replied in plain text')
    expect(item.text()).toContain('https://ark.example/api/coding')
    expect(wrapper.text()).toContain('1/20 条')

    await findButton(wrapper, '清空失败记录').trigger('click')
    await flushPromises()
    expect(wrapper.find('.diag-log-item').exists()).toBe(false)
    expect(wrapper.text()).toContain('暂无失败记录')
    expect((await chrome.storage.local.get('aiFailureLog')).aiFailureLog).toEqual([])
  })

  it('拉取模型失败入档：诊断记录出现「模型列表」条目', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('no', { status: 404 })))
    const wrapper = mount(App)
    await flushPromises()

    await wrapper.find('input[type="url"]').setValue('https://ark.example/api/coding')
    await findButton(wrapper, '拉取模型').trigger('click')
    await flushPromises()

    const item = wrapper.find('.diag-log-item')
    expect(item.text()).toContain('模型列表')
    expect(item.text()).toContain('HTTP 404')
    expect(wrapper.text()).toContain('手动填写模型名')
  })


  it('批量粘贴补录：多行入库、重复跳过给原因、列表即时更新', async () => {
    await chrome.storage.local.set({
      biliHelperUserCorpus: [
        { text: '已有词', category: 'scripts', kind: 'script', weight: 2, note: '', createdAt: 'x', hitCount: 3, lastHitAt: '' },
      ],
    })
    const wrapper = mount(App)
    await flushPromises()

    // 命中次数徽标：存储里的 hitCount 直接展示
    expect(wrapper.find('.corpus-hits').text()).toBe('命中 3')

    await findButton(wrapper, '批量粘贴').trigger('click')
    await wrapper.find('textarea[aria-label="批量补录词条"]').setValue('词A\n词B\n已有词\n词A')
    await findButton(wrapper, '全部入库').trigger('click')
    await flushPromises()

    expect(wrapper.text()).toContain('已批量补录 2 条')
    expect(wrapper.text()).toContain('跳过 2 条')
    const words = wrapper.findAll('.corpus-word').map((item) => item.text())
    expect(words).toEqual(['已有词', '词A', '词B'])
    // 新词条命中数从 0 起
    expect(wrapper.findAll('.corpus-hits')[1]?.text()).toBe('命中 0')
  })

  it('批量粘贴：空文本拒绝并提示', async () => {
    const wrapper = mount(App)
    await flushPromises()
    await findButton(wrapper, '批量粘贴').trigger('click')
    await findButton(wrapper, '全部入库').trigger('click')
    await flushPromises()
    expect(wrapper.text()).toContain('先在文本框里贴词条')
  })

  it('API 协议选择：anthropic 回填与写回', async () => {
    await chrome.storage.sync.set({
      aiAssistantSettings: { apiFormat: 'anthropic' },
    })
    const wrapper = mount(App)
    await flushPromises()
    const select = wrapper.find('select[aria-label="API 协议"]')
    expect((select.element as HTMLSelectElement).value).toBe('anthropic')

    await select.setValue('openai')
    await saveSettingsButton(wrapper).trigger('click')
    await flushPromises()
    expect((await storedSettings()).apiFormat).toBe('openai')
  })

  it('配置方案：新建方案 → 切换端点 → 应用还原（表单即时更新，无需再点保存）', async () => {
    await chrome.storage.sync.set({
      aiAssistantSettings: { apiUrl: 'https://a.example/v1', model: 'm-a' },
    })
    const wrapper = mount(App)
    await flushPromises()

    // 点「新建方案」把主表清空，填一套新的并存档。
    await wrapper.find('button[aria-label="新建方案"]').trigger('click')
    await flushPromises()
    await wrapper.find('input[aria-label="方案名称"]').setValue('A 方案')
    await chatField(wrapper, 'input[type="url"]').setValue('https://a.example/v1')
    await wrapper.find('input[aria-label="对话模型"]').setValue('m-a')
    await wrapper.find('button[aria-label="存为方案"]').trigger('click')
    await flushPromises()
    const select = wrapper.find('select[aria-label="选择方案"]')
    expect((select.element as HTMLSelectElement).value).not.toBe('')
    expect(wrapper.find('.feedback.ok').text()).toContain('已保存')

    // 换一套连接（模拟用户手动改了端点）。
    await chatField(wrapper, 'input[type="url"]').setValue('https://b.example/v1')

    // 应用方案：连接字段整体还原，方案卡的提示说明已写入存储。
    await findButton(wrapper, '应用').trigger('click')
    await flushPromises()
    expect(inputValue(chatField(wrapper, 'input[type="url"]').element)).toBe('https://a.example/v1')
    expect(inputValue(wrapper.find('input[aria-label="对话模型"]').element)).toBe('m-a')
    expect((await storedSettings()).apiUrl).toBe('https://a.example/v1')

    // 删除方案：下拉回到空态。
    await findButton(wrapper, '删除').trigger('click')
    await flushPromises()
    const selectAfter = wrapper.find('select[aria-label="选择方案"]')
    expect((selectAfter.element as HTMLSelectElement).disabled).toBe(true)
  })

  it('模型选择器：输入即过滤（startsWith 优先），点选写回表单', async () => {
    await chrome.storage.sync.set({
      aiAssistantSettings: { apiUrl: 'https://a.example/v1' },
    })
    const wrapper = mount(App)
    await flushPromises()
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        new Response(
          JSON.stringify({
            data: [{ id: 'beta-model' }, { id: 'b-alpha-model' }, { id: 'gamma-model' }, { id: 'Alpha-model' }],
          }),
          { status: 200 },
        ),
      ),
    )
    await findButton(wrapper, '拉取模型').trigger('click')
    await flushPromises()

    // 列表 Teleport 到 body（脱离卡片的 backdrop-filter 堆叠上下文），所以按 document 查。
    const listItems = () =>
      Array.from(document.querySelectorAll('.model-list li')).map((item) => item.textContent ?? '')

    const input = wrapper.find('input[aria-label="对话模型"]')
    // 聚焦展开全量（按字母序）：Alpha-model 排最前。
    await input.trigger('focus')
    await flushPromises()
    expect(listItems()).toEqual([
      'Alpha-model',
      'b-alpha-model',
      'beta-model',
      'gamma-model',
    ])

    // 输入 b：两条都以 b 开头（startsWith 组内按字母序），gamma 被过滤；
    // contains 组会排在 startsWith 组之后（见下一步用例：alpha 命中但不以输入开头）。
    await input.setValue('b')
    await flushPromises()
    expect(listItems()).toEqual(['b-alpha-model', 'beta-model'])

    // 输入 a：'Alpha-model' 是 startsWith（大小写不敏感）排最前；其余三条只是 contains，
    // 组内按字母序——startsWith 组优先于 contains 组的规则得到验证。
    await input.setValue('a')
    await flushPromises()
    expect(listItems()).toEqual([
      'Alpha-model',
      'b-alpha-model',
      'beta-model',
      'gamma-model',
    ])

    // 点选写回表单并收起列表（当前列表首项即上一步过滤后的 Alpha-model）。
    const first = document.querySelector('.model-list li') as HTMLElement
    first.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))
    await flushPromises()
    expect(inputValue(input.element)).toBe('Alpha-model')
    // v-show 收起 = display:none（DOM 保留，断言样式而不是节点数）。
    const list = document.querySelector('.model-list') as HTMLElement
    expect(list.style.display).toBe('none')
  })

  it('模型下拉浮层在 body 下（不被卡片的 backdrop-filter 关住层级）', async () => {
    await chrome.storage.sync.set({
      aiAssistantSettings: { apiUrl: 'https://a.example/v1' },
    })
    const wrapper = mount(App)
    await flushPromises()
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ data: [{ id: 'm-1' }] }), { status: 200 })),
    )
    await findButton(wrapper, '拉取模型').trigger('click')
    await flushPromises()

    const input = wrapper.find('input[aria-label="对话模型"]')
    await input.trigger('focus')
    await flushPromises()

    // 浮层挂在 body（不是设置页卡片的子树）：层级由 body 裁决，吸底保存条盖不住它。
    const list = document.querySelector('.model-list')
    expect(list).not.toBeNull()
    expect(list!.parentElement).toBe(document.body)
    // 输入框与浮层用 aria-controls 关联（combobox 模式）。
    const listId = list!.getAttribute('id')
    expect(listId).toBeTruthy()
    expect(input.attributes('aria-controls')).toBe(listId)
  })
})

describe('功能分组（Epic1-S1.4）', () => {
  async function openGroup(wrapper: ReturnType<typeof mount>, title: string): Promise<void> {
    await openOptionsPage(wrapper, '视频体验')
    await openTab(wrapper, title)
  }

  it('视频体验页内两 tab；功能行带标题/描述/适用范围', async () => {
    const wrapper = mount(App)
    await flushPromises()

    await openGroup(wrapper, '过滤视频')
    const filterPanel = wrapper.find('#video-panel-filter')
    const names = filterPanel.findAll('.switch-name').map((item) => item.text())
    expect(names.some((t) => t.includes('视频筛选'))).toBe(true)
    expect(names.some((t) => t.includes('广告视频'))).toBe(true)
    expect(names.some((t) => t.includes('推广视频'))).toBe(true)
    expect(names.some((t) => t.includes('标签视频'))).toBe(true)
    // 适用范围标签在场；默认全部关闭。
    expect(filterPanel.findAll('.applies-tag').length).toBe(4)
    for (const box of filterPanel.findAll('input[type="checkbox"]')) {
      expect((box.element as HTMLInputElement).checked).toBe(false)
    }
  })

  it('切换开关即时持久化到 biliHelperFeatures 并回显成功反馈', async () => {
    const wrapper = mount(App)
    await flushPromises()
    await openGroup(wrapper, '功能增强')
    const rateSwitch = wrapper.find('input[aria-label="无级倍速开关"]')
    expect(rateSwitch.exists()).toBe(true)
    await rateSwitch.setValue(true)
    await flushPromises()
    const stored = (await chrome.storage.local.get('biliHelperFeatures')) as {
      biliHelperFeatures: Record<string, { enabled: boolean } | undefined>
    }
    expect(stored.biliHelperFeatures.steplessVideoRate?.enabled).toBe(true)
    expect(wrapper.text()).toContain('已开启无级倍速')
  })

  it('今日拦截徽标：统计 >0 才显示，未计数的功能不显示', async () => {
    const now = new Date()
    const pad = (value: number): string => String(value).padStart(2, '0')
    const today = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`
    await chrome.storage.local.set({
      biliHelperFeatureStats: {
        adVideoBlocker: { statsDate: today, totalBlocked: 5 },
        promotedVideoBlocker: { statsDate: today, totalBlocked: 2 },
      },
    })
    const wrapper = mount(App)
    await flushPromises()
    await openGroup(wrapper, '过滤视频')
    expect(wrapper.text()).toContain('今日拦截 5')
    expect(wrapper.text()).toContain('今日拦截 2')
    // 视频筛选不参与统计：无徽标（其行文本不含「今日拦截」）。
    const filterRow = wrapper.findAll('.switch-row').find((row) => row.text().includes('视频筛选'))
    expect(filterRow?.text()).not.toContain('今日拦截')
  })

  it('拦截明细面板：存储中的明细按规则聚合展示，可清空', async () => {
    await chrome.storage.local.set({
      biliHelperFilterLog: [
        { time: Date.now() - 1000, bvid: 'BV18vY969EHJ', title: '带货一号', reason: '标题关键词:带货', surface: '首页' },
        { time: Date.now() - 2000, bvid: 'BV2xx411c7mE', title: '广告卡', reason: '广告标识', surface: '首页' },
        { time: Date.now() - 3000, bvid: 'BV3xx411c7mF', title: '旧带货', reason: '标题关键词:带货', surface: '热门' },
      ],
    })
    const wrapper = mount(App)
    await flushPromises()
    await openGroup(wrapper, '过滤视频')

    // 折叠态给出条数提示；展开后按规则聚合 + 明细行（标题/BV 链接/注入面）。
    const toggle = wrapper.findAll('button').find((item) => item.text().includes('拦截明细'))
    expect(toggle?.text()).toContain('3/100')
    await toggle!.trigger('click')
    await flushPromises()
    expect(wrapper.text()).toContain('标题关键词:带货 × 2')
    expect(wrapper.text()).toContain('广告标识 × 1')
    const items = wrapper.findAll('.log-item')
    expect(items.length).toBe(3)
    const link = wrapper.find('a.log-title')
    expect(link.attributes('href')).toBe('https://www.bilibili.com/video/BV18vY969EHJ')

    // 清空后回到空态提示。
    await wrapper.find('.log-actions button').trigger('click')
    await flushPromises()
    expect(wrapper.text()).toContain('还没有拦截记录')
    const raw = (await chrome.storage.local.get('biliHelperFilterLog')) as Record<string, unknown>
    expect(raw.biliHelperFilterLog).toBeUndefined()
  })
})

describe('筛选规则面板（Epic2-S2.6）', () => {
  async function openFilterGroupWithPanel(wrapper: ReturnType<typeof mount>): Promise<void> {
    await openOptionsPage(wrapper, '视频体验')
    await openTab(wrapper, '过滤视频')
    // 开启「视频筛选」让面板展开。
    const toggle = wrapper.find('input[aria-label="视频筛选开关"]')
    await toggle.setValue(true)
    await flushPromises()
  }

  it('视频筛选开启后展开面板；关键字编辑→保存→配置持久化（分钟↔秒换算）', async () => {
    const wrapper = mount(App)
    await flushPromises()
    await openFilterGroupWithPanel(wrapper)
    expect(wrapper.find('[aria-label="筛选规则"]').exists()).toBe(true)

    const keywords = wrapper.find('textarea[aria-label="标题关键字黑名单"]')
    await keywords.setValue('带货\n恰饭, 广告')
    const durationMin = wrapper.find('input[aria-label="视频时长最小值"]')
    await durationMin.setValue('2') // 分钟 → 存储为秒
    // 按页内定位：v-show 让所有页面都挂载，全局 button.primary 会命中连接页的「保存设置」。
    await wrapper.find('.video-filter-editor button.primary').trigger('click')
    await flushPromises()

    const stored = (await chrome.storage.local.get('biliHelperFeatures')) as {
      biliHelperFeatures: { videoFilter?: { config?: { titleKeywords?: string[]; durationMinSeconds?: number | null } } }
    }
    const config = stored.biliHelperFeatures.videoFilter?.config
    expect(config?.titleKeywords).toEqual(['带货', '恰饭', '广告'])
    expect(config?.durationMinSeconds).toBe(120)
    expect(wrapper.text()).toContain('已保存并应用')
  })

  it('非法值阻止保存：负数/非整数天数/min>max 按字段报错', async () => {
    const wrapper = mount(App)
    await flushPromises()
    await openFilterGroupWithPanel(wrapper)

    await wrapper.find('input[aria-label="浏览量最小值"]').setValue('-5')
    await flushPromises()
    expect(wrapper.text()).toContain('请输入大于或等于 0 的数字')
    const save = wrapper.findAll('button').find((b) => b.text().includes('保存并应用'))!
    expect((save.element as HTMLButtonElement).disabled).toBe(true)

    await wrapper.find('input[aria-label="浏览量最小值"]').setValue('100')
    await wrapper.find('input[aria-label="浏览量最大值"]').setValue('50')
    await flushPromises()
    expect(wrapper.text()).toContain('浏览量最小值不能大于最大值')
    expect((save.element as HTMLButtonElement).disabled).toBe(true)
  })

  it('导入账号黑名单：分页拉取并合入（去重）', async () => {
    const calls: string[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: RequestInfo | URL) => {
        const target = String(url)
        calls.push(target)
        const page = target.includes('pn=2') ? 2 : 1
        return new Response(
          JSON.stringify({
            data: {
              list:
                page === 1
                  ? [{ mid: 1001, uname: '黑名单甲' }, { mid: 1002, uname: '黑名单乙' }]
                  : [], // 第二页空 → 停止
            },
          }),
          { status: 200 },
        )
      }),
    )
    const wrapper = mount(App)
    await flushPromises()
    await openFilterGroupWithPanel(wrapper)

    const importBtn = wrapper.findAll('button').find((b) => b.text().includes('导入账号黑名单'))!
    await importBtn.trigger('click')
    await flushPromises()
    expect(calls[0]).toContain('/x/relation/blacks')
    expect(calls).toHaveLength(1) // 不足一页即停，不多拉
    const textarea = wrapper.find('textarea[aria-label="UP主黑名单"]')
    expect((textarea.element as HTMLTextAreaElement).value).toContain('1001')
    expect((textarea.element as HTMLTextAreaElement).value).toContain('黑名单甲')
    expect(wrapper.text()).toContain('已导入 4 个账号黑名单')
    vi.unstubAllGlobals()
  })
})

describe('配置备份（导出 / 导入）', () => {
  it('导出：默认不含密钥（文件里不出现 Key 明文），可选择包含密钥', async () => {
    await chrome.storage.sync.set({
      aiAssistantSettings: {
        apiUrl: 'https://chat.example/v1',
        model: 'm-1',
        apiKey: 'sk-top-secret',
        serverToken: 'tok-top-secret',
      },
    })
    const written: string[] = []
    Object.defineProperty(globalThis.navigator, 'clipboard', {
      value: { writeText: vi.fn(async (text: string) => written.push(text)) },
      configurable: true,
    })

    const wrapper = mount(App)
    await flushPromises()
    await findButton(wrapper, '导出备份').trigger('click')
    await flushPromises()

    const textarea = wrapper.find('textarea[aria-label="备份内容"]')
    const text = (textarea.element as HTMLTextAreaElement).value
    expect(text).toContain('bili-helper-backup')
    expect(text).toContain('https://chat.example/v1')
    expect(text).not.toContain('sk-top-secret')
    expect(text).not.toContain('tok-top-secret')
    expect(written[0]).toBe(text) // 同时写入剪贴板

    // 勾选「包含密钥」再导出：明文出现 + 黄灯警示。
    await wrapper.find('input[aria-label="导出时包含密钥"]').setValue(true)
    await findButton(wrapper, '导出备份').trigger('click')
    await flushPromises()
    const withSecrets = (wrapper.find('textarea[aria-label="备份内容"]').element as HTMLTextAreaElement).value
    expect(withSecrets).toContain('sk-top-secret')
    expect(wrapper.findAll('.feedback.warn').length).toBeGreaterThan(0)
  })

  it('导入：坏 JSON 红灯；合法备份落库并回填表单、同步词库列表', async () => {
    const wrapper = mount(App)
    await flushPromises()
    const textarea = wrapper.find('textarea[aria-label="备份内容"]')

    await textarea.setValue('{ not json')
    await findButton(wrapper, '导入备份').trigger('click')
    await flushPromises()
    expect(wrapper.text()).toContain('不是合法的 JSON 文本')

    const payload = {
      format: 'bili-helper-backup',
      version: 1,
      exportedAt: new Date().toISOString(),
      withSecrets: false,
      ai: { apiUrl: 'https://imported.example/v1', model: 'm-imported', apiKey: '' },
      features: {
        videoFilter: {
          enabled: true,
          config: { titleKeywords: ['带货'], authorBlacklist: [], durationMinSeconds: 300 },
        },
      },
      corpus: [{ text: '限时国补', category: 'deals', kind: 'deal', weight: 2, note: '', createdAt: 'x', hitCount: 0, lastHitAt: '' }],
      adFeedback: {},
    }
    await textarea.setValue(JSON.stringify(payload))
    await findButton(wrapper, '导入备份').trigger('click')
    await flushPromises()

    // 表单回填导入后的端点；词库列表出现导入词条；存储落库。
    expect(inputValue(wrapper.find('input[type="url"]').element)).toBe('https://imported.example/v1')
    expect(inputValue(wrapper.find('input[aria-label="对话模型"]').element)).toBe('m-imported')
    expect(wrapper.text()).toContain('限时国补')
    const features = (await chrome.storage.local.get('biliHelperFeatures')) as {
      biliHelperFeatures: { videoFilter?: { enabled: boolean; config: { titleKeywords: string[] } } }
    }
    expect(features.biliHelperFeatures.videoFilter?.enabled).toBe(true)
    expect(features.biliHelperFeatures.videoFilter?.config.titleKeywords).toEqual(['带货'])
    expect(wrapper.text()).toContain('已导入')
  })
})

describe('配置方案（新建方案 / 应用）', () => {
  /** 「新建方案」入口按钮。 */
  function startDraftButton(wrapper: ReturnType<typeof mount>) {
    return wrapper.find('button[aria-label="新建方案"]')
  }

  /** 建方案模式下的「存为方案」按钮（底栏主按钮）。 */
  function saveDraftButton(wrapper: ReturnType<typeof mount>) {
    return wrapper.find('button[aria-label="存为方案"]')
  }

  /** 方案名输入框（只在建方案模式出现）。 */
  function profileNameField(wrapper: ReturnType<typeof mount>) {
    return wrapper.find('input[aria-label="方案名称"]')
  }

  /** 进入新建方案模式并填一套连接配置。 */
  async function fillDraft(
    wrapper: ReturnType<typeof mount>,
    values: { name: string; apiUrl: string; model: string; apiKey?: string },
  ): Promise<void> {
    await startDraftButton(wrapper).trigger('click')
    await flushPromises()
    await profileNameField(wrapper).setValue(values.name)
    await chatField(wrapper, 'input[type="url"]').setValue(values.apiUrl)
    await wrapper.find('input[aria-label="对话模型"]').setValue(values.model)
    if (values.apiKey !== undefined) {
      await chatField(wrapper, 'input[type="password"]').setValue(values.apiKey)
    }
  }

  it('点「新建方案」把主表清空，正在用的配置一个字节不动', async () => {
    await chrome.storage.sync.set({
      aiAssistantSettings: { apiUrl: 'https://old.example/v1', model: 'm-old', apiKey: 'k-old' },
    })
    const wrapper = mount(App)
    await flushPromises()

    expect(inputValue(chatField(wrapper, 'input[type="url"]').element)).toBe('https://old.example/v1')
    expect(inputValue(wrapper.find('input[aria-label="对话模型"]').element)).toBe('m-old')

    await startDraftButton(wrapper).trigger('click')
    await flushPromises()

    // 表被清空，等着一份新配置。
    expect(inputValue(chatField(wrapper, 'input[type="url"]').element)).toBe('')
    expect(inputValue(wrapper.find('input[aria-label="对话模型"]').element)).toBe('')
    expect(inputValue(chatField(wrapper, 'input[type="password"]').element)).toBe('')
    // 存储里的正在用的配置没被动过。
    expect((await storedSettings()).apiUrl).toBe('https://old.example/v1')
    // 底栏主按钮换成「存为方案」。
    expect(saveDraftButton(wrapper).exists()).toBe(true)
    expect(hasSaveSettingsButton(wrapper)).toBe(false)
  })

  it('取消新建：表格原样恢复（正在用的配置一点不丢）', async () => {
    await chrome.storage.sync.set({
      aiAssistantSettings: { apiUrl: 'https://old.example/v1', model: 'm-old' },
    })
    const wrapper = mount(App)
    await flushPromises()

    await startDraftButton(wrapper).trigger('click')
    await flushPromises()
    await chatField(wrapper, 'input[type="url"]').setValue('https://scratch.example/v1')

    await wrapper.find('button[aria-label="取消新建方案"]').trigger('click')
    await flushPromises()

    expect(inputValue(chatField(wrapper, 'input[type="url"]').element)).toBe('https://old.example/v1')
    expect(inputValue(wrapper.find('input[aria-label="对话模型"]').element)).toBe('m-old')
    expect(hasSaveSettingsButton(wrapper)).toBe(true)
    expect(wrapper.find('.feedback.warn').text()).toContain('已取消新建')
  })

  it('填的值存成方案；主工作表单与存储都不受影响（不需先点保存设置）', async () => {
    await chrome.storage.sync.set({
      aiAssistantSettings: { apiUrl: 'https://old.example/v1', model: 'm-old', apiKey: 'k-old' },
    })
    const wrapper = mount(App)
    await flushPromises()

    await fillDraft(wrapper, {
      name: '新方案',
      apiUrl: 'https://new.example/v1',
      model: 'm-new',
      apiKey: 'k-new',
    })
    await saveDraftButton(wrapper).trigger('click')
    await flushPromises()

    const stored = await chrome.storage.sync.get('aiAssistantProfiles')
    const list = stored.aiAssistantProfiles as { name: string; settings: { apiUrl: string; apiKey: string } }[]
    expect(list).toHaveLength(1)
    expect(list[0]!.name).toBe('新方案')
    expect(list[0]!.settings.apiUrl).toBe('https://new.example/v1')
    expect(list[0]!.settings.apiKey).toBe('k-new')

    // 主工作表单恢复成正在用的旧值（建方案不污染当前配置）。
    expect(inputValue(chatField(wrapper, 'input[type="url"]').element)).toBe('https://old.example/v1')
    expect(inputValue(wrapper.find('input[aria-label="对话模型"]').element)).toBe('m-old')
    expect((await storedSettings()).apiUrl).toBe('https://old.example/v1')
  })

  it('存完后回到普通模式：主按钮变回「保存设置」，方案名输入框消失', async () => {
    const wrapper = mount(App)
    await flushPromises()

    await fillDraft(wrapper, {
      name: '一次性方案',
      apiUrl: 'https://once.example/v1',
      model: 'm-once',
    })
    await saveDraftButton(wrapper).trigger('click')
    await flushPromises()

    expect(saveSettingsButton(wrapper).exists()).toBe(true)
    expect(saveDraftButton(wrapper).exists()).toBe(false)
    expect(profileNameField(wrapper).exists()).toBe(false)
  })

  it('必填校验：缺方案名 / 缺端点 / 缺模型都不存（空方案应用后会清掉正在用的连接）', async () => {
    const wrapper = mount(App)
    await flushPromises()

    await startDraftButton(wrapper).trigger('click')
    await flushPromises()

    // 什么都没填 → 不存。
    await saveDraftButton(wrapper).trigger('click')
    await flushPromises()
    expect(await chrome.storage.sync.get('aiAssistantProfiles')).toEqual({})
    expect(wrapper.find('.feedback.fail').text()).toContain('先给方案起个名字')

    // 有名字缺端点 → 不存。
    await profileNameField(wrapper).setValue('缺端点')
    await saveDraftButton(wrapper).trigger('click')
    await flushPromises()
    expect(await chrome.storage.sync.get('aiAssistantProfiles')).toEqual({})
    expect(wrapper.find('.feedback.fail').text()).toContain('Base URL')

    // 有端点缺模型 → 仍不存。
    await chatField(wrapper, 'input[type="url"]').setValue('https://x.example/v1')
    await saveDraftButton(wrapper).trigger('click')
    await flushPromises()
    expect(await chrome.storage.sync.get('aiAssistantProfiles')).toEqual({})
    expect(wrapper.find('.feedback.fail').text()).toContain('模型名')
  })

  it('同名方案覆盖旧快照（内容取这次填的值），并提示会覆盖', async () => {
    const wrapper = mount(App)
    await flushPromises()

    await fillDraft(wrapper, { name: 'A', apiUrl: 'https://a1.example/v1', model: 'm-1' })
    await saveDraftButton(wrapper).trigger('click')
    await flushPromises()

    await fillDraft(wrapper, { name: 'A', apiUrl: 'https://a2.example/v1', model: 'm-2' })
    // 还没存之前就提示「会覆盖」，别让用户以为存成了两个。
    expect(wrapper.text()).toContain('覆盖')
    await saveDraftButton(wrapper).trigger('click')
    await flushPromises()

    const stored = await chrome.storage.sync.get('aiAssistantProfiles')
    const list = stored.aiAssistantProfiles as { name: string; settings: { apiUrl: string; model: string } }[]
    expect(list).toHaveLength(1)
    expect(list[0]!.settings.apiUrl).toBe('https://a2.example/v1')
    expect(list[0]!.settings.model).toBe('m-2')
  })

  it('「应用」把方案快照写回表单与存储（快照里的新值生效）', async () => {
    await chrome.storage.sync.set({
      aiAssistantSettings: { apiUrl: 'https://old.example/v1', model: 'm-old' },
    })
    const wrapper = mount(App)
    await flushPromises()

    await fillDraft(wrapper, { name: 'P', apiUrl: 'https://new.example/v1', model: 'm-new' })
    await saveDraftButton(wrapper).trigger('click')
    await flushPromises()

    // 改回旧值并应用方案——表单应回到方案里的新值。
    await chatField(wrapper, 'input[type="url"]').setValue('https://old.example/v1')
    await findButton(wrapper, '应用').trigger('click')
    await flushPromises()

    expect(inputValue(chatField(wrapper, 'input[type="url"]').element)).toBe('https://new.example/v1')
    const settings = await storedSettings()
    expect(settings.apiUrl).toBe('https://new.example/v1')
  })

  it('新建方案中途点「应用」：先退出新建模式，别让草稿备份把应用的方案盖回去', async () => {
    await chrome.storage.sync.set({
      aiAssistantSettings: { apiUrl: 'https://old.example/v1', model: 'm-old' },
    })
    const wrapper = mount(App)
    await flushPromises()

    await fillDraft(wrapper, { name: 'P', apiUrl: 'https://new.example/v1', model: 'm-new' })
    await saveDraftButton(wrapper).trigger('click')
    await flushPromises()

    // 又点了一次「新建方案」（表被清空成草稿），此时直接点「应用」。
    await startDraftButton(wrapper).trigger('click')
    await flushPromises()
    expect(saveDraftButton(wrapper).exists()).toBe(true)

    await findButton(wrapper, '应用').trigger('click')
    await flushPromises()

    // 应用后应是方案里的值，且已退出新建模式（草稿备份不能把旧值写回来）。
    expect(inputValue(chatField(wrapper, 'input[type="url"]').element)).toBe('https://new.example/v1')
    expect(saveDraftButton(wrapper).exists()).toBe(false)
    expect(saveSettingsButton(wrapper).exists()).toBe(true)
    expect((await storedSettings()).apiUrl).toBe('https://new.example/v1')
  })

  it('去广告识别页新建方案：底栏显示「存为方案」，存完方案含向量端点且主表单与存储恢复草稿前值', async () => {
    await chrome.storage.sync.set({
      aiAssistantSettings: {
        apiUrl: 'https://old.example/v1',
        apiKey: 'k-old',
        model: 'm-old',
        apiFormat: 'openai',
        embedBaseUrl: 'https://emb-old.example/v1',
        embedKey: 'k-emb-old',
        embedModel: 'm-emb-old',
        detectApiUrl: 'https://det-old.example/v1',
        detectApiKey: 'k-det-old',
        detectModel: 'm-det-old',
        detectApiFormat: 'openai',
        mode: 'server',
        serverBaseUrl: 'https://srv-old.example',
        serverToken: 'tok-old',
        adSkipEnabled: true,
        panelEnabled: false,
        chapterMarksEnabled: true,
      },
    })
    const beforeStorage = await storedSettings()
    const wrapper = mount(App)
    await flushPromises()

    await fillDraft(wrapper, {
      name: '带向量方案',
      apiUrl: 'https://new.example/v1',
      model: 'm-new',
      apiKey: 'k-new',
    })

    await openOptionsPage(wrapper, '服务与方案')
    expect(hiddenByDisplayNone(wrapper.find('.actions').element)).toBe(false)
    expect(saveDraftButton(wrapper).exists()).toBe(true)
    expect(hasSaveSettingsButton(wrapper)).toBe(false)

    await wrapper.find('button[aria-controls="advanced-embed"]').trigger('click')
    await embedField(wrapper, 'input[type="url"]').setValue('https://emb-new.example/v1')
    await embedField(wrapper, 'input[type="password"]').setValue('k-emb-new')
    await wrapper.find('input[aria-label="嵌入模型"]').setValue('m-emb-new')

    await saveDraftButton(wrapper).trigger('click')
    await flushPromises()

    const storedProfiles = await chrome.storage.sync.get('aiAssistantProfiles')
    const list = storedProfiles.aiAssistantProfiles as {
      name: string
      settings: Record<string, unknown>
    }[]
    expect(list).toHaveLength(1)
    expect(list[0]!.name).toBe('带向量方案')
    expect(list[0]!.settings).toMatchObject({
      apiUrl: 'https://new.example/v1',
      apiKey: 'k-new',
      model: 'm-new',
      embedBaseUrl: 'https://emb-new.example/v1',
      embedKey: 'k-emb-new',
      embedModel: 'm-emb-new',
    })
    expect(list[0]!.settings).not.toHaveProperty('detectApiUrl')

    // 服务与方案页底栏给出可见的成功反馈。
    const feedback = wrapper.find('.actions .feedback.ok')
    expect(feedback.exists()).toBe(true)
    expect(hiddenByDisplayNone(feedback.element)).toBe(false)
    expect(feedback.text()).toContain('方案「带向量方案」已保存')

    // 主表单恢复草稿前值；主设置存储全字段一个字节不动。
    expect(inputValue(chatField(wrapper, 'input[type="url"]').element)).toBe('https://old.example/v1')
    expect(inputValue(chatField(wrapper, 'input[type="password"]').element)).toBe('k-old')
    expect(inputValue(wrapper.find('input[aria-label="对话模型"]').element)).toBe('m-old')
    expect(inputValue(embedField(wrapper, 'input[type="url"]').element)).toBe('https://emb-old.example/v1')
    expect(inputValue(embedField(wrapper, 'input[type="password"]').element)).toBe('k-emb-old')
    expect(inputValue(wrapper.find('input[aria-label="嵌入模型"]').element)).toBe('m-emb-old')
    expect(await storedSettings()).toEqual(beforeStorage)
  })

  it('服务与方案页新建方案：校验失败在底栏单处可见，不重复渲染', async () => {
    const wrapper = mount(App)
    await flushPromises()
    await openOptionsPage(wrapper, '服务与方案')

    await startDraftButton(wrapper).trigger('click')
    await flushPromises()
    await saveDraftButton(wrapper).trigger('click')
    await flushPromises()

    expect(wrapper.findAll('.feedback.fail')).toHaveLength(1)
    const feedback = wrapper.find('.actions .feedback.fail')
    expect(feedback.exists()).toBe(true)
    expect(hiddenByDisplayNone(feedback.element)).toBe(false)
    expect(feedback.text()).toContain('先给方案起个名字')
    expect(await chrome.storage.sync.get('aiAssistantProfiles')).toEqual({})
  })

  it('新建方案期间改向量端点、去广告端点、运行模式与服务器，取消后全部恢复且存储不变', async () => {
    await chrome.storage.sync.set({
      aiAssistantSettings: {
        apiUrl: 'https://old.example/v1',
        apiKey: 'k-old',
        model: 'm-old',
        apiFormat: 'openai',
        embedBaseUrl: 'https://emb-old.example/v1',
        embedKey: 'k-emb-old',
        embedModel: 'm-emb-old',
        detectApiUrl: 'https://det-old.example/v1',
        detectApiKey: 'k-det-old',
        detectModel: 'm-det-old',
        detectApiFormat: 'openai',
        mode: 'auto',
        serverBaseUrl: 'https://srv-old.example',
        serverToken: 'tok-old',
      },
    })
    const wrapper = mount(App)
    await flushPromises()

    await fillDraft(wrapper, {
      name: '取消方案',
      apiUrl: 'https://new.example/v1',
      model: 'm-new',
      apiKey: 'k-new',
    })

    await openOptionsPage(wrapper, '服务与方案')
    await wrapper.find('button[aria-controls="advanced-embed"]').trigger('click')
    await embedField(wrapper, 'input[type="url"]').setValue('https://emb-new.example/v1')
    await embedField(wrapper, 'input[type="password"]').setValue('k-emb-new')
    await wrapper.find('input[aria-label="嵌入模型"]').setValue('m-emb-new')

    await wrapper.find('button[aria-controls="advanced-detect"]').trigger('click')
    await detectField(wrapper, 'input[type="url"]').setValue('https://det-new.example/v1')
    await detectField(wrapper, 'input[type="password"]').setValue('k-det-new')
    await detectModelField(wrapper).setValue('m-det-new')
    await detectField(wrapper, 'select').setValue('anthropic')

    // 运行模式与服务器字段也在草稿期间改掉：先换地址/令牌，再关回退、关服务器。
    await openOptionsPage(wrapper, '服务与方案')
    await wrapper.find(`input[placeholder="${SERVER_URL_PLACEHOLDER}"]`).setValue('https://srv-new.example')
    await wrapper.find('input[placeholder="可留空"]').setValue('tok-new')
    await wrapper.find('input[aria-label="服务器失败时回退直连"]').setValue(false)
    await wrapper.find('input[aria-label="使用自己的服务器"]').setValue(false)

    await wrapper.find('button[aria-label="取消新建方案"]').trigger('click')
    await flushPromises()

    // 对话 / 向量 / 去广告 / 模式 / 服务器全部回到草稿前。
    expect(inputValue(chatField(wrapper, 'input[type="url"]').element)).toBe('https://old.example/v1')
    expect(inputValue(chatField(wrapper, 'input[type="password"]').element)).toBe('k-old')
    expect(inputValue(wrapper.find('input[aria-label="对话模型"]').element)).toBe('m-old')
    expect(inputValue(embedField(wrapper, 'input[type="url"]').element)).toBe('https://emb-old.example/v1')
    expect(inputValue(embedField(wrapper, 'input[type="password"]').element)).toBe('k-emb-old')
    expect(inputValue(wrapper.find('input[aria-label="嵌入模型"]').element)).toBe('m-emb-old')
    expect(inputValue(detectField(wrapper, 'input[type="url"]').element)).toBe('https://det-old.example/v1')
    expect(inputValue(detectField(wrapper, 'input[type="password"]').element)).toBe('k-det-old')
    expect(inputValue(detectModelField(wrapper).element)).toBe('m-det-old')
    expect(inputValue(detectField(wrapper, 'select').element)).toBe('openai')
    // mode=auto 与回退意愿都恢复：服务器开关与回退勾都回来。
    expect(
      (wrapper.find('input[aria-label="使用自己的服务器"]').element as HTMLInputElement).checked,
    ).toBe(true)
    expect(
      (wrapper.find('input[aria-label="服务器失败时回退直连"]').element as HTMLInputElement).checked,
    ).toBe(true)
    expect(
      inputValue(wrapper.find(`input[placeholder="${SERVER_URL_PLACEHOLDER}"]`).element),
    ).toBe('https://srv-old.example')
    expect(inputValue(wrapper.find('input[placeholder="可留空"]').element)).toBe('tok-old')

    const stored = await storedSettings()
    expect(stored).toMatchObject({
      apiUrl: 'https://old.example/v1',
      embedBaseUrl: 'https://emb-old.example/v1',
      detectApiUrl: 'https://det-old.example/v1',
      mode: 'auto',
      serverBaseUrl: 'https://srv-old.example',
    })
  })

  it('存为方案：快照收录向量端点与运行模式/服务器新值，去广告端点不入快照且存完全部复原', async () => {
    await chrome.storage.sync.set({
      aiAssistantSettings: {
        apiUrl: 'https://old.example/v1',
        apiKey: 'k-old',
        model: 'm-old',
        apiFormat: 'openai',
        embedBaseUrl: 'https://emb-old.example/v1',
        embedKey: 'k-emb-old',
        embedModel: 'm-emb-old',
        detectApiUrl: 'https://det-old.example/v1',
        detectApiKey: 'k-det-old',
        detectModel: 'm-det-old',
        detectApiFormat: 'openai',
        mode: 'server',
        serverBaseUrl: 'https://srv-old.example',
        serverToken: 'tok-old',
      },
    })
    const wrapper = mount(App)
    await flushPromises()

    await fillDraft(wrapper, {
      name: '全字段方案',
      apiUrl: 'https://new.example/v1',
      model: 'm-new',
      apiKey: 'k-new',
    })

    // 草稿期间改服务器地址/令牌并打开回退 → mode 变 auto。
    await wrapper.find(`input[placeholder="${SERVER_URL_PLACEHOLDER}"]`).setValue('https://srv-new.example')
    await wrapper.find('input[placeholder="可留空"]').setValue('tok-new')
    await wrapper.find('input[aria-label="服务器失败时回退直连"]').setValue(true)

    await openOptionsPage(wrapper, '服务与方案')
    await wrapper.find('button[aria-controls="advanced-embed"]').trigger('click')
    await embedField(wrapper, 'input[type="url"]').setValue('https://emb-new.example/v1')
    await embedField(wrapper, 'input[type="password"]').setValue('k-emb-new')
    await wrapper.find('input[aria-label="嵌入模型"]').setValue('m-emb-new')

    await wrapper.find('button[aria-controls="advanced-detect"]').trigger('click')
    await detectField(wrapper, 'input[type="url"]').setValue('https://det-new.example/v1')
    await detectField(wrapper, 'input[type="password"]').setValue('k-det-new')
    await detectModelField(wrapper).setValue('m-det-new')
    await detectField(wrapper, 'select').setValue('anthropic')

    await saveDraftButton(wrapper).trigger('click')
    await flushPromises()

    const storedProfiles = await chrome.storage.sync.get('aiAssistantProfiles')
    const list = storedProfiles.aiAssistantProfiles as {
      name: string
      settings: Record<string, unknown>
    }[]
    expect(list).toHaveLength(1)
    // 快照只含 10 个方案字段：去广告专用端点 4 项不入方案。
    expect(Object.keys(list[0]!.settings).sort()).toEqual([
      'apiFormat',
      'apiKey',
      'apiUrl',
      'embedBaseUrl',
      'embedKey',
      'embedModel',
      'mode',
      'model',
      'serverBaseUrl',
      'serverToken',
    ])
    expect(list[0]!.settings).toMatchObject({
      apiUrl: 'https://new.example/v1',
      apiKey: 'k-new',
      model: 'm-new',
      apiFormat: 'openai',
      embedBaseUrl: 'https://emb-new.example/v1',
      embedKey: 'k-emb-new',
      embedModel: 'm-emb-new',
      mode: 'auto',
      serverBaseUrl: 'https://srv-new.example',
      serverToken: 'tok-new',
    })

    // 主表单全部恢复草稿前（含不入方案的去广告端点），主设置存储不变。
    expect(inputValue(chatField(wrapper, 'input[type="url"]').element)).toBe('https://old.example/v1')
    expect(inputValue(embedField(wrapper, 'input[type="url"]').element)).toBe('https://emb-old.example/v1')
    expect(inputValue(detectField(wrapper, 'input[type="url"]').element)).toBe('https://det-old.example/v1')
    expect(inputValue(detectField(wrapper, 'input[type="password"]').element)).toBe('k-det-old')
    expect(inputValue(detectModelField(wrapper).element)).toBe('m-det-old')
    expect(inputValue(detectField(wrapper, 'select').element)).toBe('openai')
    expect(
      (wrapper.find('input[aria-label="使用自己的服务器"]').element as HTMLInputElement).checked,
    ).toBe(true)
    expect(
      (wrapper.find('input[aria-label="服务器失败时回退直连"]').element as HTMLInputElement).checked,
    ).toBe(false)
    expect(
      inputValue(wrapper.find(`input[placeholder="${SERVER_URL_PLACEHOLDER}"]`).element),
    ).toBe('https://srv-old.example')
    expect(inputValue(wrapper.find('input[placeholder="可留空"]').element)).toBe('tok-old')

    const stored = await storedSettings()
    expect(stored.embedBaseUrl).toBe('https://emb-old.example/v1')
    expect(stored.mode).toBe('server')
    expect(stored.detectApiUrl).toBe('https://det-old.example/v1')
  })
})

describe('服务与方案页共用保存条', () => {
  it('服务与方案页显示「保存设置」，改向量端点后直接保存写回 storage；其它页保持隐藏', async () => {
    await chrome.storage.sync.set({
      aiAssistantSettings: {
        apiUrl: 'https://chat.example/v1',
        model: 'm-chat',
        apiKey: 'k-chat',
        embedBaseUrl: 'https://emb-old.example/v1',
        embedKey: 'k-emb-old',
        embedModel: 'm-emb-old',
      },
    })
    const wrapper = mount(App)
    await flushPromises()

    // 单个共用保存条：默认首屏是概览，保存条隐藏；切到服务与方案即出现。
    expect(wrapper.findAll('.actions')).toHaveLength(1)
    expect(hiddenByDisplayNone(wrapper.find('.actions').element)).toBe(true)

    await openOptionsPage(wrapper, '服务与方案')
    expect(hiddenByDisplayNone(wrapper.find('.actions').element)).toBe(false)
    expect(saveSettingsButton(wrapper).text()).toContain('保存设置')

    // 其它页没有未保存表单：共用保存条隐藏。
    await openOptionsPage(wrapper, 'AI 功能')
    expect(hiddenByDisplayNone(wrapper.find('.actions').element)).toBe(true)

    await openOptionsPage(wrapper, '服务与方案')
    await wrapper.find('button[aria-controls="advanced-embed"]').trigger('click')
    await embedField(wrapper, 'input[type="url"]').setValue('https://emb-new.example/v1')
    await embedField(wrapper, 'input[type="password"]').setValue('k-emb-new')
    await wrapper.find('input[aria-label="嵌入模型"]').setValue('m-emb-new')

    await saveSettingsButton(wrapper).trigger('click')
    await flushPromises()

    const stored = await storedSettings()
    expect(stored.embedBaseUrl).toBe('https://emb-new.example/v1')
    expect(stored.embedKey).toBe('k-emb-new')
    expect(stored.embedModel).toBe('m-emb-new')
    expect(wrapper.find('.actions .field-hint').text()).toBe('已保存')

    // 没有新改动再点保存：共用保存条给出「没有需要保存的修改」。
    await saveSettingsButton(wrapper).trigger('click')
    await flushPromises()
    expect(wrapper.find('.actions .field-hint').text()).toBe('没有需要保存的修改')
  })
})

describe('auto 回退说明与 ADR-0003 真实行为一致', () => {
  it('只在回答开始输出前回退；开始输出后失败是终态、不会自动重试', async () => {
    await chrome.storage.sync.set({
      aiAssistantSettings: { mode: 'auto', serverBaseUrl: 'https://srv.example' },
    })
    const wrapper = mount(App)
    await flushPromises()

    const text = wrapper.find('.page[aria-label="服务与方案"]').text()
    expect(text).toContain('只在回答开始输出前回退')
    expect(text).toContain('不会自动重试')
  })
})

// ---------- 词库补录与纠错统计 ----------

/** B 站采集链路的 fetch 桩：view → nav → player/wbi/v2 → 字幕 JSON → 弹幕 XML。 */
function stubBiliLookupFetch(
  options: {
    viewStatus?: number
    subtitleBody?: unknown
    danmakuXml?: string
  } = {},
): string[] {
  const calls: string[] = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      calls.push(url)
      if (url.includes('/x/web-interface/view')) {
        if (options.viewStatus !== undefined && options.viewStatus >= 400) {
          return new Response('', { status: options.viewStatus })
        }
        return new Response(
          JSON.stringify({
            data: { bvid: 'BV1xx411c7mD', cid: 42, title: '横评：某品牌', duration: 600 },
          }),
          { status: 200 },
        )
      }
      if (url.includes('/x/web-interface/nav')) {
        return new Response(
          JSON.stringify({
            data: {
              wbi_img: {
                img_url: 'https://i0.hdslb.com/bfs/wbi/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.png',
                sub_url: 'https://i0.hdslb.com/bfs/wbi/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb.png',
              },
            },
          }),
          { status: 200 },
        )
      }
      if (url.includes('/x/player/wbi/v2')) {
        return new Response(
          JSON.stringify({
            code: 0,
            data: {
              subtitle: {
                subtitles: [{ lan: 'zh-CN', subtitle_url: '//aisubtitle.hdslb.com/bfs/subtitle/x.json' }],
              },
            },
          }),
          { status: 200 },
        )
      }
      if (url.includes('aisubtitle.hdslb.com')) {
        return new Response(
          JSON.stringify(options.subtitleBody ?? { body: [{ from: 171, to: 175, content: '某某品牌限时折扣' }] }),
          { status: 200 },
        )
      }
      if (url.includes('comment.bilibili.com')) {
        return new Response(options.danmakuXml ?? '<i></i>', { status: 200 })
      }
      return new Response('', { status: 404 })
    }),
  )
  return calls
}

describe('广告词库：BV 号 + 时间点提取候选词', () => {
  beforeEach(() => {
    // 采集器有页面生命周期缓存（player 接口/ wbi 密钥）：用例间清掉，避免串数据。
    resetPlayerApiCache()
    resetWbiKeyCache()
  })

  async function runLookup(wrapper: ReturnType<typeof mount>, bvid: string, time: string): Promise<void> {
    const toggle = wrapper.findAll('button').find((item) => item.text().includes('按 BV 号 + 时间点'))
    await toggle?.trigger('click')
    await flushPromises()
    await wrapper.find('input[aria-label="补录视频 BV 号"]').setValue(bvid)
    await wrapper.find('input[aria-label="补录时间点"]').setValue(time)
    await findButton(wrapper, '提取候选词').trigger('click')
    await flushPromises()
    await flushPromises()
  }

  it('合法输入 → 显示窗口候选词 → 逐条勾选确认后写入用户层', async () => {
    const calls = stubBiliLookupFetch()
    const wrapper = mount(App)
    await flushPromises()

    await runLookup(wrapper, 'BV1xx411c7mD', '03:20')
    expect(calls.some((url) => url.includes('/x/web-interface/view?bvid=BV1xx411c7mD'))).toBe(true)

    const chips = wrapper.findAll('.corpus-lookup .corpus-chip')
    expect(chips.map((chip) => chip.text())).toEqual(['某某品牌限时折扣'])
    // 人工确认前词库不变。
    expect(await readUserCorpus()).toEqual([])

    // 品类来自词库卡上的选择器：显式选 scripts，确认写进用户层的品类正确。
    await wrapper.find('select[aria-label="词条品类"]').setValue('scripts')
    await chips[0]?.trigger('click')
    await findButton(wrapper, '确认入库（1）').trigger('click')
    await flushPromises()

    const entries = await readUserCorpus()
    expect(entries).toHaveLength(1)
    expect(entries[0]?.text).toBe('某某品牌限时折扣')
    expect(entries[0]?.category).toBe('scripts')
    expect(entries[0]?.note).toContain('BV1xx411c7mD')
    expect(wrapper.text()).toContain('已补录 1 条')
    // 列表同步出现新词条。
    expect(wrapper.findAll('.corpus-word').map((item) => item.text())).toContain('某某品牌限时折扣')
  })

  it('全部取消（收起工具）时词库不变', async () => {
    stubBiliLookupFetch()
    const wrapper = mount(App)
    await flushPromises()

    await runLookup(wrapper, 'BV1xx411c7mD', '03:20')
    expect(wrapper.findAll('.corpus-lookup .corpus-chip')).toHaveLength(1)

    await findButton(wrapper, '收起按 BV 号').trigger('click')
    await flushPromises()

    expect(await readUserCorpus()).toEqual([])
  })

  it('BV 号非法：明确提示且不发任何采集请求', async () => {
    const calls = stubBiliLookupFetch()
    const wrapper = mount(App)
    await flushPromises()

    await runLookup(wrapper, 'not-a-bv', '03:20')
    expect(calls).toHaveLength(0)
    expect(wrapper.text()).toContain('BV 号格式不对')
  })

  it('时间点非法：明确提示', async () => {
    stubBiliLookupFetch()
    const wrapper = mount(App)
    await flushPromises()

    await runLookup(wrapper, 'BV1xx411c7mD', '99:99')
    expect(wrapper.text()).toContain('时间点格式不对')
  })

  it('采集失败（view 接口 404）：明确提示没拿到视频信息', async () => {
    stubBiliLookupFetch({ viewStatus: 404 })
    const wrapper = mount(App)
    await flushPromises()

    await runLookup(wrapper, 'BV1xx411c7mD', '03:20')
    expect(wrapper.text()).toContain('没拿到视频信息')
  })

  it('窗口内词表提不出候选：不静默，给出「用模型提取」入口', async () => {
    stubBiliLookupFetch({ subtitleBody: { body: [{ from: 171, to: 175, content: '我们' }] } })
    const wrapper = mount(App)
    await flushPromises()

    await runLookup(wrapper, 'BV1xx411c7mD', '03:20')
    expect(wrapper.findAll('.corpus-lookup .corpus-chip')).toHaveLength(0)
    expect(wrapper.text()).toContain('没有提取到候选词')
    expect(wrapper.find('[aria-label="用模型提取候选词"]').exists()).toBe(true)
  })

  it('词库已满：逐条原因透出（明确提示超限），不写坏数据', async () => {
    const fullCorpus = Array.from({ length: 500 }, (_item, index) => ({
      text: `补录词${index}`,
      category: 'scripts',
      kind: 'script',
      weight: 2,
      note: '',
      createdAt: 'x',
      hitCount: 0,
      lastHitAt: '',
    }))
    await chrome.storage.local.set({ biliHelperUserCorpus: fullCorpus })
    stubBiliLookupFetch()
    const wrapper = mount(App)
    await flushPromises()

    await runLookup(wrapper, 'BV1xx411c7mD', '03:20')
    await wrapper.findAll('.corpus-lookup .corpus-chip')[0]?.trigger('click')
    await findButton(wrapper, '确认入库（1）').trigger('click')
    await flushPromises()

    expect(wrapper.text()).toContain('词库已满')
    expect(await readUserCorpus()).toHaveLength(500)
  })
})

describe('误判纠错只读统计卡', () => {
  it('展示「不是广告 / 漏检补标」计数与最近记录，一键清空后回空态', async () => {
    await chrome.storage.local.set({
      [AD_FEEDBACK_STORAGE_KEY]: {
        'BV1xx411c7mD:111': {
          cid: 111,
          notAds: [{ start: 10, end: 20 }],
          missedAds: [{ start: 100, end: 120 }],
          updatedAt: 3000,
        },
        'BV2xx411c7mE:222': {
          cid: 222,
          notAds: [],
          missedAds: [{ start: 5, end: 9 }],
          updatedAt: 2000,
        },
      },
    })
    const wrapper = mount(App)
    await flushPromises()
    await openOptionsPage(wrapper, '备份与诊断')
    await openTab(wrapper, '纠错统计')

    const page = wrapper.find('#maintain-panel-feedback')
    expect(page.text()).toContain('不是广告 1 段')
    expect(page.text()).toContain('漏检补标 2 段')
    expect(page.text()).toContain('涉及 2 个视频')
    expect(page.findAll('.feedback-stat-item')).toHaveLength(3)
    expect(page.find('.feedback-stat-item').text()).toContain('BV1xx411c7mD')

    await wrapper.find('[aria-label="清空纠错记录"]').trigger('click')
    await flushPromises()
    expect(page.text()).toContain('还没有误判纠错记录')
    expect(page.findAll('.feedback-stat-item')).toHaveLength(0)
    const raw = (await chrome.storage.local.get(AD_FEEDBACK_STORAGE_KEY)) as Record<string, unknown>
    expect(raw[AD_FEEDBACK_STORAGE_KEY]).toBeUndefined()
    expect(wrapper.text()).toContain('已清空本机纠错记录')
  })

  it('没有记录时是空态且清空按钮禁用；只读卡不产生写入', async () => {
    const wrapper = mount(App)
    await flushPromises()
    await openOptionsPage(wrapper, '备份与诊断')
    await openTab(wrapper, '纠错统计')
    const page = wrapper.find('#maintain-panel-feedback')
    expect(page.text()).toContain('还没有误判纠错记录')
    const clear = wrapper.find('[aria-label="清空纠错记录"]')
    expect((clear.element as HTMLButtonElement).disabled).toBe(true)
  })

  it('清空失败：红灯提示，不假装已清空', async () => {
    await chrome.storage.local.set({
      [AD_FEEDBACK_STORAGE_KEY]: {
        'BV1xx411c7mD:111': { cid: 111, notAds: [{ start: 10, end: 20 }], missedAds: [], updatedAt: 1 },
      },
    })
    const wrapper = mount(App)
    await flushPromises()
    await openOptionsPage(wrapper, '备份与诊断')
    await openTab(wrapper, '纠错统计')

    const removeSpy = chrome.storage.local.remove as unknown as ReturnType<typeof vi.fn>
    removeSpy.mockRejectedValueOnce(new Error('quota'))
    await wrapper.find('[aria-label="清空纠错记录"]').trigger('click')
    await flushPromises()

    expect(wrapper.text()).toContain('清空失败')
    expect(wrapper.findAll('.feedback-stat-item')).toHaveLength(1)
  })
})

describe('多标签页并发保存（ADR-0004：读-合并-写语义）', () => {
  it('两个写者各改不同字段：分别保存后两字段都在，不互相整表覆盖', async () => {
    await chrome.storage.sync.set({
      aiAssistantSettings: { apiUrl: 'https://a.example/v1', model: 'm-a' },
    })
    const tabA = mount(App)
    const tabB = mount(App)
    await flushPromises()

    // A 改对话端点，B 同时改模型：两边都只保存自己改过的字段。
    await chatField(tabA, 'input[type="url"]').setValue('https://a2.example/v1')
    await tabB.find('input[aria-label="对话模型"]').setValue('m-b')
    await saveSettingsButton(tabA).trigger('click')
    await flushPromises()
    await saveSettingsButton(tabB).trigger('click')
    await flushPromises()

    const stored = await storedSettings()
    expect(stored.apiUrl).toBe('https://a2.example/v1')
    expect(stored.model).toBe('m-b')
    // B 未编辑的 apiUrl 被远端变更回填进草稿（onChanged 合并，不静默丢）。
    expect(inputValue(chatField(tabB, 'input[type="url"]').element)).toBe('https://a2.example/v1')
  })

  it('本地有未保存草稿时，远端改动只回填未编辑字段，不覆盖正在编辑的字段', async () => {
    await chrome.storage.sync.set({
      aiAssistantSettings: {
        apiUrl: 'https://a.example/v1',
        model: 'm-a',
        serverBaseUrl: 'https://srv.example',
      },
    })
    const tabA = mount(App)
    const tabB = mount(App)
    await flushPromises()

    // B 正在编辑模型但没保存；A 保存了另一个字段（apiUrl）。
    await tabB.find('input[aria-label="对话模型"]').setValue('m-b-draft')
    await chatField(tabA, 'input[type="url"]').setValue('https://a2.example/v1')
    await saveSettingsButton(tabA).trigger('click')
    await flushPromises()

    // B 的草稿保留，未编辑的 apiUrl 合入；随后保存把两处改动都写回。
    expect(inputValue(tabB.find('input[aria-label="对话模型"]').element)).toBe('m-b-draft')
    expect(inputValue(chatField(tabB, 'input[type="url"]').element)).toBe('https://a2.example/v1')
    await saveSettingsButton(tabB).trigger('click')
    await flushPromises()

    const stored = await storedSettings()
    expect(stored.model).toBe('m-b-draft')
    expect(stored.apiUrl).toBe('https://a2.example/v1')
  })

  it('没有改动时点保存：不写整表快照，给出「没有需要保存的修改」', async () => {
    await chrome.storage.sync.set({ aiAssistantSettings: { apiUrl: 'https://a.example/v1' } })
    const wrapper = mount(App)
    await flushPromises()

    const setSpy = chrome.storage.sync.set as unknown as ReturnType<typeof vi.fn>
    const callsBefore = setSpy.mock.calls.length
    await saveSettingsButton(wrapper).trigger('click')
    await flushPromises()

    // 空差异不落库（否则会无谓触发其它标签页的 onChanged 合并）。
    expect(setSpy.mock.calls.length).toBe(callsBefore)
    expect(wrapper.text()).toContain('没有需要保存的修改')
  })
})

// ---------- #29 设置页重组：5 顶层页 + 页内 tab ----------

describe('设置页信息架构（#29）', () => {
  function visiblePageLabels(wrapper: ReturnType<typeof mount>): (string | undefined)[] {
    return wrapper
      .findAll('.page')
      .filter((page) => !hiddenByDisplayNone(page.element))
      .map((page) => page.attributes('aria-label'))
  }

  function normalizeText(node: { text(): string }): string {
    return node.text().replace(/\s+/g, ' ')
  }

  it('默认渲染概览；侧栏 5 个顶层入口与分组顺序正确；切页与页内 tab 均渲染对应内容', async () => {
    const wrapper = mount(App)
    await flushPromises()

    expect(wrapper.findAll('button.sidebar-item').map((item) => item.text())).toEqual([
      '概览',
      '服务与方案',
      'AI 功能',
      '视频体验',
      '备份与诊断',
    ])
    expect(wrapper.findAll('.sidebar-section').map((item) => item.text())).toEqual([
      'AI 助手',
      '播放与页面',
      '维护',
    ])
    expect(visiblePageLabels(wrapper)).toEqual(['概览'])
    expect(wrapper.find('.page[aria-label="概览"] .head-badge').text()).toContain('端点未配置')

    await openOptionsPage(wrapper, '服务与方案')
    expect(visiblePageLabels(wrapper)).toEqual(['服务与方案'])
    expect(wrapper.find('.page[aria-label="服务与方案"] h1').text()).toBe('服务与方案')
    expect(wrapper.find('.chat-endpoint-card').exists()).toBe(true)
    expect(wrapper.find('#advanced-embed').exists()).toBe(true)
    expect(wrapper.find('#advanced-detect').exists()).toBe(true)

    await openOptionsPage(wrapper, 'AI 功能')
    expect(visiblePageLabels(wrapper)).toEqual(['AI 功能'])
    expect(wrapper.find('#aifeature-tab-ad').attributes('aria-selected')).toBe('true')
    expect(hiddenByDisplayNone(wrapper.find('#aifeature-panel-ad').element)).toBe(false)
    expect(hiddenByDisplayNone(wrapper.find('#aifeature-panel-panel').element)).toBe(true)
    await openTab(wrapper, '总结与提问')
    expect(wrapper.find('#aifeature-tab-panel').attributes('aria-selected')).toBe('true')
    expect(hiddenByDisplayNone(wrapper.find('#aifeature-panel-panel').element)).toBe(false)
    await openTab(wrapper, '广告词库')
    expect(hiddenByDisplayNone(wrapper.find('#aifeature-panel-corpus').element)).toBe(false)
    expect(wrapper.find('input[aria-label="补录词条"]').exists()).toBe(true)

    await openOptionsPage(wrapper, '视频体验')
    expect(visiblePageLabels(wrapper)).toEqual(['视频体验'])
    expect(wrapper.find('#video-tab-filter').attributes('aria-selected')).toBe('true')
    expect(hiddenByDisplayNone(wrapper.find('#video-panel-filter').element)).toBe(false)
    expect(hiddenByDisplayNone(wrapper.find('#video-panel-enhance').element)).toBe(true)
    await openTab(wrapper, '功能增强')
    expect(wrapper.find('#video-tab-enhance').attributes('aria-selected')).toBe('true')
    expect(hiddenByDisplayNone(wrapper.find('#video-panel-enhance').element)).toBe(false)
    expect(hiddenByDisplayNone(wrapper.find('#video-panel-filter').element)).toBe(true)

    await openOptionsPage(wrapper, '备份与诊断')
    expect(visiblePageLabels(wrapper)).toEqual(['备份与诊断'])
    expect(wrapper.find('#maintain-tab-backup').attributes('aria-selected')).toBe('true')
    expect(hiddenByDisplayNone(wrapper.find('#maintain-panel-backup').element)).toBe(false)
    await openTab(wrapper, '诊断')
    expect(hiddenByDisplayNone(wrapper.find('#maintain-panel-diag').element)).toBe(false)
    await openTab(wrapper, '纠错统计')
    expect(hiddenByDisplayNone(wrapper.find('#maintain-panel-feedback').element)).toBe(false)
  })

  it('概览空数据优雅显示 0/—，不造数据；最近运行情况给出空态', async () => {
    const wrapper = mount(App)
    await flushPromises()

    const text = normalizeText(wrapper.find('.page[aria-label="概览"]'))
    expect(text).toMatch(/0\s*段/)
    expect(text).toContain('—')
    expect(text).toMatch(/0\s*条/)
    expect(text).toContain('还没有检测记录')
    expect(text).toContain('查看诊断')
  })

  it('概览状态 hero 读取设置、今日跳过/省下时间/今日拦截与最近运行情况', async () => {
    const today = todayString()
    await chrome.storage.sync.set({
      aiAssistantSettings: {
        adSkipEnabled: true,
        apiUrl: 'https://chat.example/v1',
        model: 'm-1',
        mode: 'local',
      },
    })
    await chrome.storage.local.set({
      biliHelperAdSkipStats: { date: today, savedSeconds: 115, skippedKeys: ['a', 'b', 'c'] },
      biliHelperFeatureStats: {
        adVideoBlocker: { statsDate: today, totalBlocked: 5 },
        promotedVideoBlocker: { statsDate: today, totalBlocked: 7 },
      },
      aiDetectCostLog: [
        { time: 5, bvid: 'BV5', path: 'none', llmCalls: 0, elapsedMs: 0, ads: 0, skippable: 0 },
        { time: 4, bvid: 'BV4', path: 'cache', llmCalls: 0, elapsedMs: 10, ads: 2, skippable: 2 },
        { time: 3, bvid: 'BV3', path: 'llm', llmCalls: 1, inputTokens: 100, outputTokens: 20, elapsedMs: 1000, ads: 0, skippable: 0 },
        { time: 2, bvid: 'BV2', path: 'llm', llmCalls: 1, inputTokens: 100, outputTokens: 20, elapsedMs: 1000, ads: 0, skippable: 0 },
        { time: 1, bvid: 'BV1', path: 'llm', llmCalls: 1, inputTokens: 100, outputTokens: 20, elapsedMs: 1000, ads: 1, skippable: 1 },
      ],
    })

    const wrapper = mount(App)
    await flushPromises()

    const page = wrapper.find('.page[aria-label="概览"]')
    const hero = normalizeText(page.find('.hero'))
    expect(hero).toContain('已开启，正在后台识别恰饭段')
    expect(hero).toContain('对话端点已配置')
    expect(hero).toContain('浏览器直连')
    expect(hero).toContain('向量端点继承对话端点')
    expect(hero).toContain('自动跳过置信度 ≥ 0.7')
    expect(hero).toMatch(/3\s*段/)
    expect(hero).toMatch(/1\s*分\s*55\s*秒/)
    expect(hero).toMatch(/12\s*条/)

    const text = normalizeText(page)
    expect(text).toContain('去广告检测：最近 5 次')
    expect(text).toContain('3 次调用模型')
    expect(text).toContain('1 次命中缓存')
    expect(text).toContain('1 次无字幕/无信号跳过')
    expect(text).toContain('2 次模型调用确认无广告')

    // 存储里没有向量端点覆盖项 → hero 明说继承关系。
    await chrome.storage.sync.set({
      aiAssistantSettings: { embedBaseUrl: 'https://emb.example/v1', embedModel: 'bge-m3' },
    })
    const wrapper2 = mount(App)
    await flushPromises()
    expect(normalizeText(wrapper2.find('.hero'))).toContain('向量端点已单独配置')
  })

  it('概览快捷入口与「查看诊断」跳到对应页面与 tab', async () => {
    const wrapper = mount(App)
    await flushPromises()

    await scanShortcut(wrapper, '查看诊断')
    expect(visiblePageLabels(wrapper)).toEqual(['备份与诊断'])
    expect(hiddenByDisplayNone(wrapper.find('#maintain-panel-diag').element)).toBe(false)

    await openOptionsPage(wrapper, '概览')
    await scanShortcut(wrapper, '广告词库')
    expect(visiblePageLabels(wrapper)).toEqual(['AI 功能'])
    expect(hiddenByDisplayNone(wrapper.find('#aifeature-panel-corpus').element)).toBe(false)

    await openOptionsPage(wrapper, '概览')
    await scanShortcut(wrapper, '端点与配置方案')
    expect(visiblePageLabels(wrapper)).toEqual(['服务与方案'])

    await openOptionsPage(wrapper, '概览')
    await scanShortcut(wrapper, '视频过滤规则')
    expect(visiblePageLabels(wrapper)).toEqual(['视频体验'])
    expect(hiddenByDisplayNone(wrapper.find('#video-panel-filter').element)).toBe(false)
  })

  async function scanShortcut(wrapper: ReturnType<typeof mount>, label: string): Promise<void> {
    const overview = wrapper.find('.page[aria-label="概览"]')
    const button = overview.findAll('button').find((item) => item.text().includes(label))
    if (!button) throw new Error(`找不到概览入口：${label}`)
    await button.trigger('click')
    await flushPromises()
  }

  it('概览核心四开关即时写入；AI 功能页内开关写同一份 AiSettings', async () => {
    const wrapper = mount(App)
    await flushPromises()

    const adSkip = wrapper.find('input[aria-label="AI 去广告总开关"]')
    const panel = wrapper.find('input[aria-label="AI 面板显示总开关"]')
    const chapter = wrapper.find('input[aria-label="进度条章节标记总开关"]')
    const pageDark = wrapper.find('input[aria-label="页面深色跟随浏览器总开关"]')
    expect((adSkip.element as HTMLInputElement).checked).toBe(false)
    expect((panel.element as HTMLInputElement).checked).toBe(true)
    expect((chapter.element as HTMLInputElement).checked).toBe(true)
    expect((pageDark.element as HTMLInputElement).checked).toBe(false)

    await adSkip.setValue(true)
    await flushPromises()
    expect((await storedSettings()).adSkipEnabled).toBe(true)
    expect(normalizeText(wrapper.find('.page[aria-label="概览"]'))).toContain('已生效')

    await panel.setValue(false)
    await flushPromises()
    expect((await storedSettings()).panelEnabled).toBe(false)

    await chapter.setValue(false)
    await flushPromises()
    expect((await storedSettings()).chapterMarksEnabled).toBe(false)

    await pageDark.setValue(true)
    await flushPromises()
    const stored = (await chrome.storage.local.get('biliHelperFeatures')) as {
      biliHelperFeatures?: { pageDarkFollow?: { enabled?: boolean } }
    }
    expect(stored.biliHelperFeatures?.pageDarkFollow?.enabled).toBe(true)

    // 概览改的功能开关，视频体验-功能增强里的同一开关即时同步。
    await openOptionsPage(wrapper, '视频体验')
    await openTab(wrapper, '功能增强')
    expect(
      (wrapper.find('input[aria-label="页面深色跟随浏览器开关"]').element as HTMLInputElement)
        .checked,
    ).toBe(true)

    // AI 功能页内的同类开关与概览共用表单状态，改一处即时写回同一存储。
    await openOptionsPage(wrapper, 'AI 功能')
    const adSkip2 = wrapper.find('input[aria-label="AI 去广告开关"]')
    await adSkip2.setValue(false)
    await flushPromises()
    expect((await storedSettings()).adSkipEnabled).toBe(false)

    await openTab(wrapper, '总结与提问')
    const panel2 = wrapper.find('input[aria-label="AI 面板显示开关"]')
    await panel2.setValue(true)
    await flushPromises()
    expect((await storedSettings()).panelEnabled).toBe(true)
  })

  it('开关写失败可见并回滚：AiSettings 与 pageDarkFollow 都不留假象', async () => {
    await chrome.storage.sync.set({ aiAssistantSettings: { adSkipEnabled: true } })
    const wrapper = mount(App)
    await flushPromises()

    const syncSet = chrome.storage.sync.set as unknown as ReturnType<typeof vi.fn>
    syncSet.mockRejectedValueOnce(new Error('quota exceeded'))
    const adSkip = wrapper.find('input[aria-label="AI 去广告总开关"]')
    await adSkip.setValue(false)
    await flushPromises()

    expect((adSkip.element as HTMLInputElement).checked).toBe(true)
    expect((await storedSettings()).adSkipEnabled).toBe(true)
    const fail = wrapper.find('.page[aria-label="概览"] .feedback.fail')
    expect(fail.exists()).toBe(true)
    expect(fail.text()).toContain('写入失败')

    const localSet = chrome.storage.local.set as unknown as ReturnType<typeof vi.fn>
    localSet.mockRejectedValueOnce(new Error('quota exceeded'))
    const pageDark = wrapper.find('input[aria-label="页面深色跟随浏览器总开关"]')
    await pageDark.setValue(true)
    await flushPromises()

    expect((pageDark.element as HTMLInputElement).checked).toBe(false)
    const features = (await chrome.storage.local.get('biliHelperFeatures')) as Record<string, unknown>
    expect(features.biliHelperFeatures).toBeUndefined()
    expect(wrapper.find('.page[aria-label="概览"] .feedback.fail').text()).toContain('保存失败')
  })

  it('AI 功能去广告 tab「管理端点」跳到服务与方案并展开高级区；面板 tab 可回服务页', async () => {
    const wrapper = mount(App)
    await flushPromises()
    await openOptionsPage(wrapper, 'AI 功能')

    const manage = wrapper
      .find('#aifeature-panel-ad')
      .findAll('button')
      .find((item) => item.text() === '管理端点')
    expect(manage?.exists()).toBe(true)
    await manage!.trigger('click')
    await flushPromises()

    expect(visiblePageLabels(wrapper)).toEqual(['服务与方案'])
    expect(wrapper.find('button[aria-controls="advanced-embed"]').attributes('aria-expanded')).toBe('true')
    expect(wrapper.find('button[aria-controls="advanced-detect"]').attributes('aria-expanded')).toBe('true')
    expect((wrapper.find('#advanced-embed').element as HTMLElement).style.display).not.toBe('none')
    expect((wrapper.find('#advanced-detect').element as HTMLElement).style.display).not.toBe('none')

    await openOptionsPage(wrapper, 'AI 功能')
    await openTab(wrapper, '总结与提问')
    await wrapper
      .find('#aifeature-panel-panel')
      .findAll('button')
      .find((item) => item.text() === '去服务与方案')!
      .trigger('click')
    await flushPromises()
    expect(visiblePageLabels(wrapper)).toEqual(['服务与方案'])
  })

  it('视频体验两 tab 与备份与诊断三 tab 的控件全部可达', async () => {
    const wrapper = mount(App)
    await flushPromises()

    await openOptionsPage(wrapper, '视频体验')
    expect(wrapper.findAll('#video-panel-filter [role="tab"]').length).toBe(0)
    expect(hiddenByDisplayNone(wrapper.find('input[aria-label="视频筛选开关"]').element)).toBe(false)
    expect(hiddenByDisplayNone(wrapper.find('input[aria-label="广告视频开关"]').element)).toBe(false)
    expect(
      wrapper
        .find('#video-panel-filter')
        .findAll('button')
        .some((item) => item.text().includes('拦截明细')),
    ).toBe(true)
    expect(hiddenByDisplayNone(wrapper.find('input[aria-label="无级倍速开关"]').element)).toBe(true)

    await openTab(wrapper, '功能增强')
    expect(hiddenByDisplayNone(wrapper.find('input[aria-label="无级倍速开关"]').element)).toBe(false)
    expect(hiddenByDisplayNone(wrapper.find('input[aria-label="评论 IP 归属开关"]').element)).toBe(false)
    expect(
      hiddenByDisplayNone(wrapper.find('input[aria-label="页面深色跟随浏览器开关"]').element),
    ).toBe(false)

    // 页签切走后从快捷入口回来仍应落在过滤视频 tab（受控 group-id 与内部 tab 同步）。
    await openOptionsPage(wrapper, '概览')
    await scanShortcut(wrapper, '视频过滤规则')
    expect(hiddenByDisplayNone(wrapper.find('#video-panel-filter').element)).toBe(false)

    await openOptionsPage(wrapper, '备份与诊断')
    const backup = wrapper.find('#maintain-panel-backup')
    expect(hiddenByDisplayNone(backup.element)).toBe(false)
    expect(
      backup.findAll('button').some((item) => item.text().includes('导出备份')),
    ).toBe(true)
    expect(
      backup.findAll('button').some((item) => item.text().includes('导入备份')),
    ).toBe(true)
    expect(wrapper.find('textarea[aria-label="备份内容"]').exists()).toBe(true)

    await openTab(wrapper, '诊断')
    const diag = wrapper.find('#maintain-panel-diag')
    expect(hiddenByDisplayNone(diag.element)).toBe(false)
    expect(diag.findAll('button').some((item) => item.text().includes('打开控制台'))).toBe(true)
    expect(diag.findAll('button').some((item) => item.text().includes('清空失败记录'))).toBe(true)

    await openTab(wrapper, '纠错统计')
    const feedback = wrapper.find('#maintain-panel-feedback')
    expect(hiddenByDisplayNone(feedback.element)).toBe(false)
    expect(feedback.find('[aria-label="清空纠错记录"]').exists()).toBe(true)
  })

  it('不再出现旧的重复 status-chips：页头只留相关单个状态，概览 hero 承接总览', async () => {
    await chrome.storage.sync.set({
      aiAssistantSettings: { apiUrl: 'https://chat.example/v1', model: 'm-1' },
    })
    const wrapper = mount(App)
    await flushPromises()

    expect(wrapper.findAll('.status-chips')).toHaveLength(0)
    expect(wrapper.findAll('.status-chip')).toHaveLength(0)
    for (const page of wrapper.findAll('.page')) {
      expect(page.findAll('.page-head .head-badge').length).toBeLessThanOrEqual(1)
    }
    expect(wrapper.find('.page[aria-label="概览"] .head-badge').exists()).toBe(true)
    expect(wrapper.find('.page[aria-label="服务与方案"] .head-badge').text()).toContain('端点已配置')
    expect(wrapper.find('.page[aria-label="AI 功能"] .head-badge').exists()).toBe(false)
    expect(wrapper.find('.page[aria-label="视频体验"] .head-badge').exists()).toBe(false)
    expect(wrapper.find('.page[aria-label="备份与诊断"] .head-badge').exists()).toBe(false)
    expect(wrapper.findAll('.hero .hero-meta .pill').length).toBeGreaterThan(1)
  })

  it('页签支持方向键切换（ARIA tabs 键盘可达）', async () => {
    const wrapper = mount(App)
    await flushPromises()
    await openOptionsPage(wrapper, 'AI 功能')

    await wrapper.find('#aifeature-tab-ad').trigger('keydown', { key: 'ArrowRight' })
    await flushPromises()
    expect(wrapper.find('#aifeature-tab-panel').attributes('aria-selected')).toBe('true')
    expect(hiddenByDisplayNone(wrapper.find('#aifeature-panel-panel').element)).toBe(false)

    await wrapper.find('#aifeature-tab-panel').trigger('keydown', { key: 'End' })
    await flushPromises()
    expect(wrapper.find('#aifeature-tab-corpus').attributes('aria-selected')).toBe('true')

    await openOptionsPage(wrapper, '视频体验')
    await wrapper.find('#video-tab-filter').trigger('keydown', { key: 'ArrowRight' })
    await flushPromises()
    expect(wrapper.find('#video-tab-enhance').attributes('aria-selected')).toBe('true')
    expect(hiddenByDisplayNone(wrapper.find('#video-panel-enhance').element)).toBe(false)

    await openOptionsPage(wrapper, '备份与诊断')
    await wrapper.find('#maintain-tab-backup').trigger('keydown', { key: 'ArrowLeft' })
    await flushPromises()
    expect(wrapper.find('#maintain-tab-feedback').attributes('aria-selected')).toBe('true')
    expect(hiddenByDisplayNone(wrapper.find('#maintain-panel-feedback').element)).toBe(false)
  })

  it('应用方案后再新建并取消：底栏显示取消反馈，不被旧方案提示盖住', async () => {
    await chrome.storage.sync.set({
      aiAssistantSettings: { apiUrl: 'https://old.example/v1', model: 'm-old' },
    })
    const wrapper = mount(App)
    await flushPromises()
    await openOptionsPage(wrapper, '服务与方案')

    await wrapper.find('button[aria-label="新建方案"]').trigger('click')
    await flushPromises()
    await wrapper.find('input[aria-label="方案名称"]').setValue('方案甲')
    await chatField(wrapper, 'input[type="url"]').setValue('https://p.example/v1')
    await wrapper.find('input[aria-label="对话模型"]').setValue('m-p')
    await wrapper.find('button[aria-label="存为方案"]').trigger('click')
    await flushPromises()
    await findButton(wrapper, '应用').trigger('click')
    await flushPromises()
    expect(wrapper.find('.actions .feedback.ok').text()).toContain('方案已应用并保存')

    await wrapper.find('button[aria-label="新建方案"]').trigger('click')
    await flushPromises()
    await wrapper.find('button[aria-label="取消新建方案"]').trigger('click')
    await flushPromises()
    expect(wrapper.find('.actions .feedback.warn').text()).toContain('已取消新建')
  })
})

describe('站点访问权限检测与恢复（#30）', () => {
  type PermissionFn = (permissions: chrome.permissions.Permissions) => Promise<boolean>

  function permissionsMocks() {
    return {
      contains: vi.mocked(chrome.permissions.contains as PermissionFn),
      request: vi.mocked(chrome.permissions.request as PermissionFn),
    }
  }

  function stubFlowFetch(events: string[] = []): string[] {
    const calls: string[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: RequestInfo | URL) => {
        const target = String(url)
        calls.push(target)
        events.push(`fetch:${target}`)
        if (target.includes('/models')) {
          return new Response(JSON.stringify({ data: [{ id: 'm-1' }] }), { status: 200 })
        }
        if (target.includes('/embeddings')) {
          return new Response(JSON.stringify({ data: [{ index: 0, embedding: [0.1] }] }), {
            status: 200,
          })
        }
        if (target.includes('/ai/health')) {
          return new Response(JSON.stringify({ ok: true }), { status: 200 })
        }
        return new Response(JSON.stringify({ choices: [{ message: { content: 'pong' } }] }), {
          status: 200,
        })
      }),
    )
    return calls
  }

  function inlineFailureText(wrapper: ReturnType<typeof mount>): string {
    const feedback = wrapper.find('.inline-feedback.fail')
    return feedback.exists() ? feedback.text() : ''
  }

  function modelsFailureHint(container: string) {
    return (wrapper: ReturnType<typeof mount>): string =>
      wrapper
        .findAll(`${container} .field-hint`)
        .map((node) => node.text())
        .find((text) => text.includes('拉取失败')) ?? ''
  }

  function chatFetchModelsButton(wrapper: ReturnType<typeof mount>) {
    const button = wrapper
      .find('.chat-endpoint-card')
      .findAll('button')
      .find((item) => item.text().includes('拉取模型'))
    if (!button) throw new Error('找不到对话端点「拉取模型」按钮')
    return button
  }

  function embedFetchModelsButton(wrapper: ReturnType<typeof mount>) {
    const button = wrapper
      .find('#advanced-embed')
      .findAll('button')
      .find((item) => item.text().includes('拉取模型'))
    if (!button) throw new Error('找不到向量端点「拉取模型」按钮')
    return button
  }

  interface PermissionFlow {
    name: string
    settings: Record<string, unknown>
    missingPattern: string
    expectedFetch: string
    run: (wrapper: ReturnType<typeof mount>) => Promise<void>
    feedbackText: (wrapper: ReturnType<typeof mount>) => string
  }

  const permissionFlows: PermissionFlow[] = [
    {
      name: '测试对话端点',
      settings: {
        mode: 'local',
        apiUrl: 'http://chat.local:3425/v1',
        model: 'm-1',
        apiKey: 'k',
      },
      missingPattern: 'http://chat.local/*',
      expectedFetch: 'http://chat.local:3425/v1/chat/completions',
      run: async (wrapper) => {
        await wrapper.find('button[aria-label="测试对话端点"]').trigger('click')
      },
      feedbackText: inlineFailureText,
    },
    {
      name: '测试向量端点（继承对话端点）',
      settings: {
        mode: 'local',
        apiUrl: 'http://chat.local:3425/v1',
        model: 'm-1',
        apiKey: 'k',
      },
      missingPattern: 'http://chat.local/*',
      expectedFetch: 'http://chat.local:3425/v1/embeddings',
      run: async (wrapper) => {
        await wrapper.find('button[aria-label="测试向量端点"]').trigger('click')
      },
      feedbackText: inlineFailureText,
    },
    {
      name: '测试去广告端点',
      settings: {
        mode: 'local',
        apiUrl: 'https://chat.example/v1',
        model: 'm-1',
        apiKey: 'k',
        detectApiUrl: 'http://detect.local:3425/v1',
        detectModel: 'd-1',
      },
      missingPattern: 'http://detect.local/*',
      expectedFetch: 'http://detect.local:3425/v1/chat/completions',
      run: async (wrapper) => {
        await wrapper.find('button[aria-label="测试去广告端点"]').trigger('click')
      },
      feedbackText: inlineFailureText,
    },
    {
      name: '测试服务器连接',
      settings: {
        mode: 'server',
        serverBaseUrl: 'http://srv.local:8080',
        serverToken: 'tok',
      },
      missingPattern: 'http://srv.local/*',
      expectedFetch: 'http://srv.local:8080/ai/health',
      run: async (wrapper) => {
        await wrapper.find('button[aria-label="测试服务器连接"]').trigger('click')
      },
      feedbackText: inlineFailureText,
    },
    {
      name: '拉取对话模型',
      settings: { apiUrl: 'http://chat.local:3425/v1' },
      missingPattern: 'http://chat.local/*',
      expectedFetch: 'http://chat.local:3425/v1/models',
      run: async (wrapper) => {
        await chatFetchModelsButton(wrapper).trigger('click')
      },
      feedbackText: modelsFailureHint('.chat-endpoint-card'),
    },
    {
      name: '拉取嵌入模型',
      settings: {
        apiUrl: 'https://chat.example/v1',
        embedBaseUrl: 'http://embed.local:3425/v1',
      },
      missingPattern: 'http://embed.local/*',
      expectedFetch: 'http://embed.local:3425/v1/models',
      run: async (wrapper) => {
        await embedFetchModelsButton(wrapper).trigger('click')
      },
      feedbackText: modelsFailureHint('#advanced-embed'),
    },
  ]

  it('默认权限齐全：不显示恢复 banner，也不主动请求权限', async () => {
    await chrome.storage.sync.set({
      aiAssistantSettings: { apiUrl: 'http://127.0.0.1:3425/v1', model: 'm-1' },
    })
    const { request } = permissionsMocks()

    const wrapper = mount(App)
    await flushPromises()

    expect(wrapper.find('[role="alert"]').exists()).toBe(false)
    expect(wrapper.text()).not.toContain('恢复访问权限')
    expect(request).not.toHaveBeenCalled()
  })

  it('缺失端点 host 权限：内容区顶部显示 banner、列出 pattern 并给出手动兜底', async () => {
    const { contains } = permissionsMocks()
    contains.mockResolvedValue(false)
    await chrome.storage.sync.set({
      aiAssistantSettings: { apiUrl: 'http://127.0.0.1:3425/v1', model: 'm-1' },
    })

    const wrapper = mount(App)
    await flushPromises()

    const content = wrapper.find('.content')
    expect(content.element.firstElementChild?.getAttribute('role')).toBe('alert')
    const banner = wrapper.find('[role="alert"]')
    expect(banner.text()).toContain('浏览器收回了本扩展的站点访问权限')
    expect(banner.text()).toContain('http://127.0.0.1/*')
    expect(banner.text()).toContain('chrome://extensions')
    expect(banner.text()).toContain('在所有网站上')
    expect(banner.text()).toContain('恢复访问权限')
  })

  it('点「恢复访问权限」：同步请求缺失 origins，授予后 banner 消失并保留成功提示', async () => {
    const { contains, request } = permissionsMocks()
    const missingPattern = 'http://127.0.0.1/*'
    let granted = false
    contains.mockImplementation(async (details: { origins?: string[] }) => {
      const origins = details.origins ?? []
      return origins.every((origin) => origin !== missingPattern) || granted
    })
    request.mockImplementation(async (details: { origins?: string[] }) => {
      const origins = details.origins ?? []
      if (origins.includes(missingPattern)) granted = true
      return true
    })
    await chrome.storage.sync.set({
      aiAssistantSettings: { apiUrl: 'http://127.0.0.1:3425/v1', model: 'm-1' },
    })

    const wrapper = mount(App)
    await flushPromises()
    expect(wrapper.find('[role="alert"]').exists()).toBe(true)

    const restore = wrapper
      .findAll('button')
      .find((item) => item.text().includes('恢复访问权限'))
    if (!restore) throw new Error('找不到「恢复访问权限」按钮')
    await restore.trigger('click')
    expect(request).toHaveBeenCalledWith({ origins: [missingPattern] })

    await flushPromises()
    expect(wrapper.find('[role="alert"]').exists()).toBe(false)
    expect(wrapper.text()).toContain('已恢复访问权限')
    await flushPromises()
    expect(wrapper.text()).toContain('已恢复访问权限')
  })

  it('恢复权限被拒绝：banner 保留并显示失败说明与手动恢复去向', async () => {
    const { contains, request } = permissionsMocks()
    contains.mockResolvedValue(false)
    request.mockResolvedValue(false)
    await chrome.storage.sync.set({
      aiAssistantSettings: { apiUrl: 'http://127.0.0.1:3425/v1', model: 'm-1' },
    })

    const wrapper = mount(App)
    await flushPromises()
    const restore = wrapper
      .findAll('button')
      .find((item) => item.text().includes('恢复访问权限'))
    if (!restore) throw new Error('找不到「恢复访问权限」按钮')
    await restore.trigger('click')
    await flushPromises()

    const banner = wrapper.find('[role="alert"]')
    expect(banner.exists()).toBe(true)
    expect(banner.text()).toContain('http://127.0.0.1/*')
    const fail = wrapper.findAll('.feedback.fail').map((node) => node.text()).join('\n')
    expect(fail).toContain('站点访问权限')
    expect(fail).toContain('chrome://extensions')
    expect(fail).toContain('在所有网站上')
    expect(wrapper.text()).not.toContain('已恢复访问权限')
  })

  it('恢复权限请求异常：banner 保留并显示失败说明', async () => {
    const { contains, request } = permissionsMocks()
    contains.mockResolvedValue(false)
    request.mockImplementation(async () => {
      throw new Error('permission prompt failed')
    })
    await chrome.storage.sync.set({
      aiAssistantSettings: { apiUrl: 'http://127.0.0.1:3425/v1', model: 'm-1' },
    })

    const wrapper = mount(App)
    await flushPromises()
    const restore = wrapper
      .findAll('button')
      .find((item) => item.text().includes('恢复访问权限'))
    if (!restore) throw new Error('找不到「恢复访问权限」按钮')
    await restore.trigger('click')
    await flushPromises()

    expect(wrapper.find('[role="alert"]').exists()).toBe(true)
    const fail = wrapper.findAll('.feedback.fail').map((node) => node.text()).join('\n')
    expect(fail).toContain('站点访问权限')
    expect(fail).toContain('chrome://extensions')
  })

  for (const flow of permissionFlows) {
    it(`缺权限时${flow.name}：先请求权限，授予后继续原流程`, async () => {
      await chrome.storage.sync.set({ aiAssistantSettings: flow.settings })
      const { contains, request } = permissionsMocks()
      const events: string[] = []
      let granted = false
      contains.mockImplementation(async (details: { origins?: string[] }) => {
        const origins = details.origins ?? []
        return origins.every((origin) => origin !== flow.missingPattern) || granted
      })
      request.mockImplementation(async (details: { origins?: string[] }) => {
        const origins = details.origins ?? []
        events.push(`request:${origins.join(',')}`)
        if (origins.includes(flow.missingPattern)) granted = true
        return true
      })
      const calls = stubFlowFetch(events)

      const wrapper = mount(App)
      await flushPromises()
      expect(wrapper.find('[role="alert"]').exists()).toBe(true)

      // 缺失权限已在挂载时刷新：点击处理必须同步进入 request，不能先 await contains 丢失手势。
      const pending = flow.run(wrapper)
      expect(request).toHaveBeenCalledWith({ origins: [flow.missingPattern] })
      await pending
      await flushPromises()

      expect(calls).toContain(flow.expectedFetch)
      const requestIndex = events.findIndex((event) => event.startsWith('request:'))
      const fetchIndex = events.findIndex((event) => event.startsWith('fetch:'))
      expect(requestIndex).toBeGreaterThanOrEqual(0)
      expect(fetchIndex).toBeGreaterThan(requestIndex)
      expect(flow.feedbackText(wrapper)).not.toContain('站点访问权限')
    })

    it(`缺权限且被拒时${flow.name}：不发网络请求，给出权限修复提示且不报代理错误`, async () => {
      await chrome.storage.sync.set({ aiAssistantSettings: flow.settings })
      const { contains, request } = permissionsMocks()
      contains.mockImplementation(async (details: { origins?: string[] }) => {
        const origins = details.origins ?? []
        return origins.every((origin) => origin !== flow.missingPattern)
      })
      request.mockResolvedValue(false)
      const calls = stubFlowFetch()

      const wrapper = mount(App)
      await flushPromises()
      await flow.run(wrapper)
      await flushPromises()

      expect(request).toHaveBeenCalledWith({ origins: [flow.missingPattern] })
      expect(calls).toHaveLength(0)
      expect(wrapper.find('[role="alert"]').exists()).toBe(true)
      const text = flow.feedbackText(wrapper)
      expect(text).toContain('站点访问权限')
      expect(text).toContain('恢复访问权限')
      expect(text).toContain('chrome://extensions')
      expect(text).not.toContain('系统代理')
      expect(text).not.toContain('请求没发出去')
    })
  }

  it('网络失败且实际缺少权限时：失败文案改为权限修复提示，不报代理错误', async () => {
    await chrome.storage.sync.set({
      aiAssistantSettings: { apiUrl: 'http://127.0.0.1:3425/v1', model: 'm-1' },
    })
    const { contains } = permissionsMocks()
    // 挂载检查与点击前检查都认为有权限；失败后复查发现权限已被收回。
    contains.mockResolvedValueOnce(true).mockResolvedValueOnce(true).mockResolvedValueOnce(false)
    vi.stubGlobal('fetch', vi.fn(async () => Promise.reject(new TypeError('Failed to fetch'))))

    const wrapper = mount(App)
    await flushPromises()
    await wrapper.find('button[aria-label="测试对话端点"]').trigger('click')
    await flushPromises()

    const feedback = wrapper.find('.inline-feedback.fail')
    expect(feedback.exists()).toBe(true)
    expect(feedback.text()).toContain('站点访问权限')
    expect(feedback.text()).toContain('恢复访问权限')
    expect(feedback.text()).toContain('chrome://extensions')
    expect(feedback.text()).not.toContain('系统代理')
    expect(feedback.text()).not.toContain('请求没发出去')

    // 复查发现缺失后要同步更新 missingOrigins，顶部恢复入口必须随之出现。
    const banner = wrapper.find('[role="alert"]')
    expect(banner.exists()).toBe(true)
    expect(banner.text()).toContain('http://127.0.0.1/*')
  })

  it('挂载后权限被收回：点击测试时实时复查并请求权限', async () => {
    await chrome.storage.sync.set({
      aiAssistantSettings: { apiUrl: 'http://127.0.0.1:3425/v1', model: 'm-1' },
    })
    const { contains, request } = permissionsMocks()
    const missingPattern = 'http://127.0.0.1/*'
    contains.mockResolvedValue(true)
    const calls = stubFlowFetch()

    const wrapper = mount(App)
    await flushPromises()
    expect(wrapper.find('[role="alert"]').exists()).toBe(false)

    let granted = false
    contains.mockImplementation(async (details: { origins?: string[] }) => {
      const origins = details.origins ?? []
      return origins.every((origin) => origin !== missingPattern) || granted
    })
    request.mockImplementation(async (details: { origins?: string[] }) => {
      const origins = details.origins ?? []
      if (origins.includes(missingPattern)) granted = true
      return true
    })
    await wrapper.find('button[aria-label="测试对话端点"]').trigger('click')
    await flushPromises()

    expect(request).toHaveBeenCalledWith({ origins: [missingPattern] })
    expect(calls).toContain('http://127.0.0.1:3425/v1/chat/completions')
  })

  it('点击测试时端点刚被改过：仍会检查并请求新端点的权限', async () => {
    await chrome.storage.sync.set({
      aiAssistantSettings: { apiUrl: 'http://old.local:3425/v1', model: 'm-1' },
    })
    const { contains, request } = permissionsMocks()
    const editedPattern = 'http://edited.local/*'
    let granted = false
    contains.mockImplementation(async (details: { origins?: string[] }) => {
      const origins = details.origins ?? []
      return origins.every((origin) => origin !== editedPattern) || granted
    })
    request.mockImplementation(async (details: { origins?: string[] }) => {
      const origins = details.origins ?? []
      if (origins.includes(editedPattern)) granted = true
      return true
    })
    const calls = stubFlowFetch()

    const wrapper = mount(App)
    await flushPromises()
    expect(wrapper.find('[role="alert"]').exists()).toBe(false)
    await openOptionsPage(wrapper, '服务与方案')
    await chatField(wrapper, 'input[type="url"]').setValue('http://edited.local:3425/v1')
    await wrapper.find('button[aria-label="测试对话端点"]').trigger('click')
    await flushPromises()

    expect(request).toHaveBeenCalledWith({ origins: [editedPattern] })
    expect(calls).toContain('http://edited.local:3425/v1/chat/completions')
  })

  it('保存设置后刷新缺失权限：新端点缺权限时立即出现 banner', async () => {
    const { contains } = permissionsMocks()
    const missingPattern = 'http://127.0.0.1/*'
    contains.mockImplementation(async (details: { origins?: string[] }) => {
      const origins = details.origins ?? []
      return !origins.includes(missingPattern)
    })

    const wrapper = mount(App)
    await flushPromises()
    expect(wrapper.find('[role="alert"]').exists()).toBe(false)
    await openOptionsPage(wrapper, '服务与方案')
    await chatField(wrapper, 'input[type="url"]').setValue('http://127.0.0.1:3425/v1')
    await saveSettingsButton(wrapper).trigger('click')
    await flushPromises()

    const banner = wrapper.find('[role="alert"]')
    expect(banner.exists()).toBe(true)
    expect(banner.text()).toContain(missingPattern)
  })

  it('切到概览 / 服务与方案页时刷新缺失权限', async () => {
    await chrome.storage.sync.set({
      aiAssistantSettings: { apiUrl: 'http://127.0.0.1:3425/v1', model: 'm-1' },
    })
    const { contains } = permissionsMocks()
    contains.mockResolvedValue(true)
    const wrapper = mount(App)
    await flushPromises()
    expect(wrapper.find('[role="alert"]').exists()).toBe(false)

    contains.mockResolvedValue(false)
    await openOptionsPage(wrapper, '服务与方案')
    expect(wrapper.find('[role="alert"]').exists()).toBe(true)

    contains.mockResolvedValue(true)
    await openOptionsPage(wrapper, '概览')
    expect(wrapper.find('[role="alert"]').exists()).toBe(false)
  })
})
