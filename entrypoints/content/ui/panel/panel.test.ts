// @vitest-environment jsdom
// AI 面板组件回归（jsdom mount；jsdom 的 HTML 解析与真实浏览器一致，dompurify 安全路径
// 才能在测试里如实生效——happy-dom 的解析器会让 script/onerror 穿透清洗）：tab 切换 / 折叠 /
// 显隐三 gate / 空态 / 生成中 / 完成态（Markdown 清洗 + 分段打标 + 点击跳播 + 当前段高亮）/
// 错误态 / 流式提问（打字光标 + 溯源 chip 点击跳播 / end.error）/ 上滚暂停自动滚底（纯函数判定）。
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import type { VueWrapper } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { nextTick } from 'vue'
import PanelApp from './PanelApp.vue'
import SummaryTab from './SummaryTab.vue'
import ChatTab from './ChatTab.vue'
import { panel, panelActions, panelActivity } from '../../../../modules/content/panel-state'
import type { PanelSession } from '../../../../modules/content/panel-state'
import { ui } from '../../../../modules/content/ui-state'
import { AiError } from '../../../../modules/shared/error'
import type { AiContext, ChatHandlers, ChatInput, SummarizeInput, SummarizeResult } from '../../../../modules/ai/port'
import { isNearBottom, SCROLL_STICK_TOLERANCE_PX } from '../../../../modules/ai/panel-logic'
import { SUMMARY_CONTEXT_HEADING } from '../../../../modules/ai/prompts'
import { readSummaryCache, writeSummaryCache } from '../../../../modules/content/summary-cache'
import { PANEL_RELOCATED_EVENT, PANEL_SCROLL_ATTR } from '../../../../modules/content/panel-scroll'

// 每个用例后自动卸载 wrapper：组件实例跨用例残留会让上一用例的实例继续响应 store
// 变化（v-show/生成态等断言互相污染）。
enableAutoUnmount(afterEach)

function makeSession(bvid = 'BV1test'): PanelSession {
  const context: AiContext = {
    video: { bvid, cid: 1, title: '测试视频', duration: 600 },
    subtitles: [{ start: 0, end: 10, text: '开场白' }],
    danmaku: [],
    comments: [],
  }
  return { bvid, title: '测试视频', context }
}

/** 面板两个 tabpanel 的 v-show 显示状态（inline display none 直查）。 */
function tabPanelStyles(wrapper: VueWrapper): string[] {
  return wrapper
    .findAll('.bh-panel-body [role="tabpanel"]')
    .map((panel) => panel.attributes('style') ?? '')
}

beforeEach(() => {
  panel.masterEnabled = true
  panel.pageEnabled = true
  panel.fullscreen = false
  panel.ready = true
  panel.session = null
  panel.collectError = false
  panel.mode = 'local'
  panelActivity.summaryStatus = 'idle'
  panelActivity.chatAnswering = false
  panel.sidebarOpen = false
  ui.ads = []
  ui.currentTime = 0
  ui.dark = false
  panelActions.seek = vi.fn()
  panelActions.openSettings = vi.fn()
  panelActions.summarize = vi.fn()
  panelActions.chat = vi.fn()
  panelActions.retryCollection = vi.fn()
})

describe('PanelApp（面板壳）', () => {
  it('面板壳 + 两 tab 等宽胶囊：点击切换内容、互不干扰', async () => {
    panel.session = makeSession()
    const wrapper = mount(PanelApp)

    expect(wrapper.find('.bh-panel').exists()).toBe(true)
    expect(wrapper.findAll('.bh-tab')).toHaveLength(2)
    expect(wrapper.find('.bh-tab').text()).toBe('总结')

    // 默认总结 tab；提问内容在场但隐藏（v-show 保留各 tab 已生成内容）。
    const panels = tabPanelStyles(wrapper)
    expect(panels[0]).not.toContain('display: none')
    expect(panels[1]).toContain('display: none')

    const tabs = wrapper.findAll('.bh-tab')
    await tabs[1]!.trigger('click')
    await nextTick()
    const panelsChat = tabPanelStyles(wrapper)
    expect(panelsChat[0]).toContain('display: none')
    expect(panelsChat[1]).not.toContain('display: none')

    await tabs[0]!.trigger('click')
    await nextTick()
    const panelsBack = tabPanelStyles(wrapper)
    expect(panelsBack[0]).not.toContain('display: none')
    expect(panelsBack[1]).toContain('display: none')
  })

  it('显隐 gate：设置读回前 / 设置总开关关 / popup 快开关关 / 全屏 → 面板隐藏（v-show 不卸载内容）', async () => {
    panel.session = makeSession()
    const wrapper = mount(PanelApp)
    // 可见时 v-show 不写内联 style（面板已无定位样式），attributes('style') 会是 undefined。
    const rootStyle = (): string => wrapper.find('.bh-panel-root').attributes('style') ?? ''
    expect(rootStyle()).not.toContain('display: none')

    panel.ready = false // 设置读回前：不闪现
    await nextTick()
    expect(rootStyle()).toContain('display: none')
    panel.ready = true
    await nextTick()
    expect(rootStyle()).not.toContain('display: none')

    panel.masterEnabled = false
    await nextTick()
    expect(rootStyle()).toContain('display: none')
    panel.masterEnabled = true
    await nextTick()
    expect(rootStyle()).not.toContain('display: none')

    panel.pageEnabled = false
    await nextTick()
    expect(rootStyle()).toContain('display: none')
    panel.pageEnabled = true

    // 全屏不再隐藏面板（形态切到 fullscreenElement 内的侧栏，ADR-0029）。
    panel.fullscreen = true
    await nextTick()
    expect(rootStyle()).not.toContain('display: none')
    expect(wrapper.find('.bh-root').attributes('data-layout')).toBe('sidebar')
    panel.fullscreen = false
    await nextTick()
    expect(rootStyle()).not.toContain('display: none')

    // 隐藏全程 v-show：tab 内容节点始终在场（跨隐藏不卸载）。
    expect(wrapper.find('.bh-panel').exists()).toBe(true)
    expect(wrapper.find('.bh-panel-empty-title').exists()).toBe(true)
  })

  it('副标题：默认标题行 / 生成中 / 提问流式中（不再显示完成相对时间）', async () => {
    panel.session = makeSession()
    const wrapper = mount(PanelApp)
    expect(wrapper.find('.bh-panel-subtitle').text()).toBe('B站智能助手 · 测试视频')

    panelActivity.summaryStatus = 'generating'
    await nextTick()
    expect(wrapper.find('.bh-panel-subtitle').text()).toBe('正在阅读视频字幕…')

    panelActivity.summaryStatus = 'done'
    await nextTick()
    expect(wrapper.find('.bh-panel-subtitle').text()).toBe('B站智能助手 · 测试视频')

    panelActivity.chatAnswering = true
    await nextTick()
    expect(wrapper.find('.bh-panel-subtitle').text()).toBe('正在回答…')
  })

  it('内嵌形态常驻：无页签条、无收起按钮、无悬浮球', async () => {
    panel.session = makeSession()
    const wrapper = mount(PanelApp)
    expect(wrapper.find('.bh-root').attributes('data-layout')).toBe('inline')
    expect(wrapper.find('.bh-tab-strip').exists()).toBe(false)
    expect(wrapper.find('.bh-panel-collapse-btn').exists()).toBe(false)
    expect(wrapper.find('.bh-sidebar-orb').exists()).toBe(false)
    expect(wrapper.find('.bh-panel').attributes('style') ?? '').not.toContain('display: none')
  })

  it('全屏悬浮球：默认只显示 AI 球，点球展开侧栏、收起按钮回到球', async () => {
    panel.session = makeSession()
    const wrapper = mount(PanelApp)
    expect(wrapper.find('.bh-sidebar-orb').exists()).toBe(false)

    panel.fullscreen = true
    await nextTick()
    expect(wrapper.find('.bh-root').attributes('data-layout')).toBe('sidebar')
    expect(wrapper.find('.bh-sidebar-orb').exists()).toBe(true)
    expect(wrapper.find('.bh-panel').attributes('style') ?? '').toContain('display: none')

    await wrapper.find('.bh-sidebar-orb').trigger('click')
    expect(panel.sidebarOpen).toBe(true)
    expect(wrapper.find('.bh-panel').attributes('style') ?? '').not.toContain('display: none')
    expect(wrapper.find('.bh-sidebar-orb').exists()).toBe(false)

    await wrapper.find('.bh-panel-collapse-btn').trigger('click')
    expect(panel.sidebarOpen).toBe(false)
    expect(wrapper.find('.bh-sidebar-orb').exists()).toBe(true)
    expect(wrapper.find('.bh-panel').attributes('style') ?? '').toContain('display: none')
  })

it('SPA 换视频：session.bvid 变化 → 子 tab 键控重建回空态', async () => {
    panel.session = makeSession('BV1old')
    panelActions.summarize = vi.fn(async () => ({
      summary: '旧视频的总结',
      segments: [],
    }))
    const wrapper = mount(PanelApp)
    await wrapper.find('.bh-btn-primary').trigger('click')
    await flushPromises()
    expect(wrapper.find('.bh-markdown').text()).toContain('旧视频的总结')

    // 换视频：新 session → bvid 键变化 → SummaryTab 重建（总结态清零，回空态）。
    panel.session = makeSession('BV1new')
    await nextTick()
    expect(wrapper.find('.bh-markdown').exists()).toBe(false)
    expect(wrapper.find('.bh-panel-empty-title').text()).toBe('让 AI 给你总结一下？')
    expect(wrapper.find('.bh-panel-subtitle').text()).toBe('B站智能助手 · 测试视频')
    expect(panelActivity.summaryStatus).toBe('idle')
  })

  it('采集硬失败（collectError + 无会话）：错误态 + 重试按钮走 retryCollection 动作', async () => {
    panel.session = null
    panel.collectError = true
    const wrapper = mount(PanelApp)

    expect(wrapper.find('.bh-feedback.error').text()).toContain('视频资料拉取失败')
    expect(wrapper.find('.bh-feedback .bh-link').text()).toBe('重试')
    // 错误态占位时 tab 内容不展示（会话为 null）。
    expect(wrapper.find('.bh-panel-empty-title').exists()).toBe(false)

    await wrapper.find('.bh-feedback .bh-link').trigger('click')
    expect(panelActions.retryCollection).toHaveBeenCalledTimes(1)
  })
})

describe('PanelApp（全屏往返滚动记忆）', () => {
  let frames: FrameRequestCallback[]

  beforeEach(() => {
    frames = []
    // 用可控的 rAF 队列：断言“一帧后恢复”，也模拟浏览器在搬宿主期间把 scrollTop 清零。
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
      frames.push(callback)
      return frames.length
    })
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  function runFrame(): void {
    for (const callback of frames.splice(0)) callback(0)
  }

  function bodyOf(wrapper: VueWrapper): HTMLElement {
    return wrapper.find('.bh-panel-body').element as HTMLElement
  }

  it('进入全屏：先捕获、一帧后恢复（搬宿主把 scrollTop 清零也不丢）', async () => {
    panel.session = makeSession()
    panel.sidebarOpen = true // 全屏侧栏展开 = 面板可见、真实可滚
    const wrapper = mount(PanelApp)
    const body = bodyOf(wrapper)
    body.scrollTop = 300

    panel.fullscreen = true
    await nextTick()
    body.scrollTop = 0 // 模拟浏览器在改布局/搬宿主时清零

    runFrame()
    expect(body.scrollTop).toBe(300)
  })

  it('退出全屏：同样一帧后恢复，内嵌面板接着刚才的位置读', async () => {
    panel.session = makeSession()
    panel.sidebarOpen = true
    panel.fullscreen = true
    const wrapper = mount(PanelApp)
    await nextTick()
    const body = bodyOf(wrapper)
    body.scrollTop = 220

    panel.fullscreen = false
    await nextTick()
    body.scrollTop = 0

    runFrame()
    expect(body.scrollTop).toBe(220)
  })

  it('进全屏时侧栏收起（面板隐藏）：先记下，展开侧栏后再恢复', async () => {
    panel.session = makeSession()
    const wrapper = mount(PanelApp)
    const body = bodyOf(wrapper)
    body.scrollTop = 260

    panel.fullscreen = true // sidebarOpen=false：面板先变悬浮球
    await nextTick()
    body.scrollTop = 0
    runFrame() // 隐藏时不该安排恢复（真实浏览器无布局盒，写了也无效）
    expect(body.scrollTop).toBe(0)

    panel.sidebarOpen = true
    await nextTick()
    runFrame()
    expect(body.scrollTop).toBe(260)
  })

  it('全屏中收起侧栏后直接退出：仍恢复进全屏前记下的位置', async () => {
    panel.session = makeSession()
    const wrapper = mount(PanelApp)
    const body = bodyOf(wrapper)
    body.scrollTop = 400

    panel.fullscreen = true // 进全屏时侧栏收起：先记下，隐藏期间不恢复
    await nextTick()
    panel.sidebarOpen = true // 展开侧栏：恢复进屏前的位置
    await nextTick()
    runFrame()
    expect(body.scrollTop).toBe(400)

    panel.sidebarOpen = false // 收起侧栏：面板回到悬浮球（无布局盒）
    await nextTick()
    body.scrollTop = 0
    panel.fullscreen = false // 不等展开，直接退出全屏
    await nextTick()
    runFrame()
    expect(body.scrollTop).toBe(400)
  })

  it('换视频（bvid 变化）：滚动记忆清空、面板回顶', async () => {
    panel.session = makeSession('BV1old')
    const wrapper = mount(PanelApp)
    const body = bodyOf(wrapper)
    body.scrollTop = 300

    panel.session = makeSession('BV1new')
    await nextTick()

    expect(body.scrollTop).toBe(0)
  })

  it('退出全屏后落位层晚于一帧搬宿主：收到落位事件再恢复一次', async () => {
    panel.session = makeSession()
    panel.sidebarOpen = true
    panel.fullscreen = true
    const wrapper = mount(PanelApp)
    await nextTick()
    const body = bodyOf(wrapper)
    body.scrollTop = 240

    panel.fullscreen = false
    await nextTick()
    runFrame() // 翻转拍的一帧恢复
    expect(body.scrollTop).toBe(240)

    // quiet gate/右栏重建把 insertInlineWrapper 推到一帧之后：搬进新 wrapper 又清零了。
    body.scrollTop = 0
    window.dispatchEvent(new Event(PANEL_RELOCATED_EVENT))
    runFrame()
    expect(body.scrollTop).toBe(240)
  })

  it('浏览器在 fullscreenchange 之前就清零：用最后追踪到的位置捕获', async () => {
    panel.session = makeSession()
    panel.sidebarOpen = true
    const wrapper = mount(PanelApp)
    const body = bodyOf(wrapper)
    body.scrollTop = 300
    body.dispatchEvent(new Event('scroll')) // 用户滚到中部（壳的滚动追踪）
    body.scrollTop = 0 // 真机实测：退出全屏时浏览器先清零，再派发 fullscreenchange

    panel.fullscreen = true
    await nextTick()
    runFrame()
    expect(body.scrollTop).toBe(300)
  })

  it('换视频清掉追踪值：新视频翻转拍不会被上一支视频的最后位置拉回', async () => {
    panel.session = makeSession('BV1old')
    panel.sidebarOpen = true
    const wrapper = mount(PanelApp)
    const body = bodyOf(wrapper)
    body.scrollTop = 350
    body.dispatchEvent(new Event('scroll')) // 上一支视频读到中部：壳的追踪值记下 350

    panel.session = makeSession('BV1new') // 换视频：待恢复目标与追踪值都要清空
    await nextTick()
    expect(body.scrollTop).toBe(0) // resetPanelScroll 回顶

    panel.fullscreen = true
    await nextTick()
    runFrame()
    expect(body.scrollTop).toBe(0)
  })

  it('多轮全屏往返：每次落位搬动清零后都恢复，不会在第二/三次回到顶部', async () => {
    panel.session = makeSession()
    panel.sidebarOpen = true
    const wrapper = mount(PanelApp)
    const body = bodyOf(wrapper)
    body.scrollTop = 300

    for (let round = 0; round < 3; round += 1) {
      panel.fullscreen = round % 2 === 0 // 进、出、再进
      await nextTick()
      body.scrollTop = 0 // 搬宿主 / 改布局把 scrollTop 清零
      runFrame()
      // 晚到的第二次搬动（首次同步落位的场景没有，这里每轮都模拟，确保记忆没被提前丢弃）
      body.scrollTop = 0
      window.dispatchEvent(new Event(PANEL_RELOCATED_EVENT))
      runFrame()
      expect(body.scrollTop).toBe(300)
    }
  })

  it('提问消息列表：全屏往返同样保留它自己的滚动位置', async () => {
    panel.session = makeSession()
    panel.sidebarOpen = true
    panelActions.chat = vi.fn(() => new Promise<void>(() => {}))
    const wrapper = mount(PanelApp)
    await wrapper.findAll('.bh-tab')[1]!.trigger('click')
    await wrapper.find('.bh-chip').trigger('click')
    await nextTick()

    const chat = wrapper.find('.bh-chat-scroll').element as HTMLElement
    chat.scrollTop = 80

    panel.fullscreen = true
    await nextTick()
    chat.scrollTop = 0

    runFrame()
    expect(chat.scrollTop).toBe(80)
  })
})

describe('SummaryTab（总结交互）', () => {
  it('空态：声线文案「让 AI 给你总结一下？」+ 生成按钮', () => {
    panel.session = makeSession()
    const wrapper = mount(SummaryTab)
    expect(wrapper.find('.bh-panel-empty-title').text()).toBe('让 AI 给你总结一下？')
    expect(wrapper.find('.bh-btn-primary').text()).toBe('生成总结')
  })

  it('总结成功写总结缓存（正文 + 分段含要点），供「提问」复用（ADR-0030）', async () => {
    panel.session = makeSession()
    panelActions.summarize = vi.fn(async () => ({
      summary: '# 一句话总结\n横评结论',
      segments: [
        {
          start: 0,
          end: 60,
          label: '开场',
          digest: '背景介绍',
          points: [{ start: 10, text: '封面结论' }],
        },
      ],
    }))
    const wrapper = mount(SummaryTab)
    await wrapper.find('.bh-btn-primary').trigger('click')
    await flushPromises()

    // 缓存按 bvid:cid 落库；章节镜像语义不变（ui.summarySegments 仍只拿时间线）。
    const entry = await readSummaryCache('BV1test', 1)
    expect(entry?.summary).toBe('# 一句话总结\n横评结论')
    expect(entry?.segments).toEqual([
      { start: 0, end: 60, label: '开场', digest: '背景介绍', points: [{ start: 10, text: '封面结论' }] },
    ])
    expect(ui.summarySegments).toHaveLength(1)
  })

  it('真全屏：面板内滚轮不再冒泡到播放器（不触发 B 站音量）', async () => {
    panel.session = makeSession()
    const outer = document.createElement('div')
    document.body.appendChild(outer)
    let bubbled = 0
    outer.addEventListener('wheel', () => { bubbled += 1 })
    const wrapper = mount(PanelApp, { attachTo: outer })
    try {
      panel.fullscreen = false
      wrapper.find('.bh-root').element.dispatchEvent(new WheelEvent('wheel', { bubbles: true, cancelable: true }))
      expect(bubbled).toBe(1)

      // 全屏侧栏在播放器容器内：滚轮被面板拦下，不传到容器（B 站靠它调音量）。
      panel.fullscreen = true
      panel.sidebarOpen = true
      await nextTick()
      wrapper.find('.bh-root').element.dispatchEvent(new WheelEvent('wheel', { bubbles: true, cancelable: true }))
      expect(bubbled).toBe(1)
    } finally {
      wrapper.unmount()
      outer.remove()
    }
  })

  it('同一视频重开：回显缓存总结与亮点（不自动调模型），可点「重新生成」', async () => {
    panel.session = makeSession()
    ui.summarySegments = []
    await writeSummaryCache('BV1test', 1, '# 缓存总结\n\n缓存正文', [
      { start: 0, end: 60, label: '缓存段', digest: '旧小结', points: [{ start: 10, text: '缓存要点' }] },
    ])
    panelActions.summarize = vi.fn()
    const wrapper = mount(SummaryTab)
    await flushPromises()

    // 回显缓存：不调用模型、正文与亮点都在，并显示缓存年龄。
    expect(panelActions.summarize).not.toHaveBeenCalled()
    expect(wrapper.find('.bh-markdown').text()).toContain('缓存总结')
    expect(wrapper.findAll('.bh-hl')).toHaveLength(1)
    expect(wrapper.find('.bh-cache-badge').text()).toBe('已缓存过')
    expect(ui.summarySegments).toHaveLength(1)

    // 手动重新生成：清缓存提示、走模型、展示新结果。
    panelActions.summarize = vi.fn(async () => ({ summary: '# 新总结', segments: [] }))
    await wrapper.find('.bh-regenerate-row .bh-link').trigger('click')
    await flushPromises()
    expect(panelActions.summarize).toHaveBeenCalledTimes(1)
    expect(wrapper.find('.bh-markdown').text()).toContain('新总结')
    expect(wrapper.find('.bh-cache-badge').exists()).toBe(false)
    expect(wrapper.find('.bh-regenerate-row').exists()).toBe(false)
  })

  it('生成中：gen-pill（AI 生成中/停止生成）+ 骨架；停止 abort 回到空态', async () => {
    panel.session = makeSession()
    let receivedSignal: AbortSignal | null = null
    panelActions.summarize = vi.fn(async (input: SummarizeInput) => {
      receivedSignal = input.signal ?? null
      // 永不结算：保持生成中供断言；点停止走 abort。
      return new Promise<SummarizeResult>(() => {})
    })
    const wrapper = mount(SummaryTab)

    await wrapper.find('.bh-btn-primary').trigger('click')
    await nextTick()
    expect(wrapper.find('.bh-gen-pill').exists()).toBe(true)
    expect(wrapper.text()).toContain('AI 生成中')
    expect(wrapper.find('.bh-skeleton').exists()).toBe(true)

    await wrapper.find('.bh-btn-stop').trigger('click')
    await nextTick()
    expect((receivedSignal as AbortSignal | null)?.aborted).toBe(true)
    expect(panelActivity.summaryStatus).toBe('idle')
    expect(wrapper.find('.bh-gen-pill').exists()).toBe(false)
    expect(wrapper.find('.bh-panel-empty-title').text()).toBe('让 AI 给你总结一下？')
  })

  it('渐进渲染：onProgress 先显示总结与分段，完成后再换成最终结果', async () => {
    panel.session = makeSession()
    ui.summarySegments = []
    let resolve!: (value: SummarizeResult) => void
    panelActions.summarize = vi.fn(async (input: SummarizeInput) => {
      input.onProgress?.({
        summary: '一句话渐进总结',
        segments: [{ start: 0, end: 60, label: '第一段' }],
      })
      return new Promise<SummarizeResult>((next) => {
        resolve = next
      })
    })
    const wrapper = mount(SummaryTab)

    await wrapper.find('.bh-btn-primary').trigger('click')
    await nextTick()
    // 生成中即已渲染总结与 1 个分段，gen-pill 报告已出段数。
    expect(wrapper.find('.bh-gen-pill').text()).toContain('已出 1 段')
    expect(wrapper.find('.bh-markdown').text()).toContain('一句话渐进总结')
    expect(wrapper.findAll('.bh-hl')).toHaveLength(1)

    resolve({
      summary: '最终总结\n\n- 要点',
      segments: [
        { start: 0, end: 60, label: '第一段' },
        { start: 60, end: 120, label: '第二段' },
      ],
    })
    await flushPromises()
    expect(panelActivity.summaryStatus).toBe('done')
    expect(wrapper.find('.bh-gen-pill').exists()).toBe(false)
    expect(wrapper.findAll('.bh-hl')).toHaveLength(2)
    expect(wrapper.find('.bh-markdown').text()).toContain('最终总结')
  })

  it('渐进渲染中停止：保留已收到部分并标注，不写缓存/时间线', async () => {
    panel.session = makeSession()
    ui.summarySegments = []
    panelActions.summarize = vi.fn(async (input: SummarizeInput) => {
      input.onProgress?.({
        summary: '已生成的开头',
        segments: [{ start: 0, end: 30, label: '第一段' }],
      })
      // 模拟真实端口：abort 时以 AbortError 收束（组件 catch 里保留渐进部分）。
      return new Promise<SummarizeResult>((_resolve, reject) => {
        input.signal?.addEventListener(
          'abort',
          () => reject(new DOMException('The operation was aborted.', 'AbortError')),
          { once: true },
        )
      })
    })
    const wrapper = mount(SummaryTab)

    await wrapper.find('.bh-btn-primary').trigger('click')
    await nextTick()
    await wrapper.find('.bh-btn-stop').trigger('click')
    await nextTick()

    expect(panelActivity.summaryStatus).toBe('idle')
    expect(wrapper.find('.bh-ask-hint').text()).toContain('已停止生成')
    expect(wrapper.find('.bh-markdown').text()).toContain('已生成的开头')
    expect(wrapper.findAll('.bh-hl')).toHaveLength(1)
    expect(ui.summarySegments).toEqual([])
  })

  it('完成态：Markdown 正文 + 分段时间线（广告标签/区间提示/当前段高亮/点击跳播）', async () => {
    panel.session = makeSession()
    ui.ads = [{ start: 20, end: 40, product_name: '某会员', ad_content: '', confidence: 0.9 }]
    panelActions.summarize = vi.fn(async () => ({
      summary: '## 总结\n\n一段话总结。\n\n- 要点一：**加粗**',
      segments: [
        { start: 0, end: 20, label: '开场' },
        { start: 20, end: 40, label: '恰饭段：某会员推广' },
        { start: 40, end: 100, label: '后半程' },
      ],
    }))
    const wrapper = mount(SummaryTab)

    await wrapper.find('.bh-btn-primary').trigger('click')
    await flushPromises()

    expect(panelActivity.summaryStatus).toBe('done')
    expect(wrapper.find('.bh-markdown').text()).toContain('一段话总结')

    const items = wrapper.findAll('.bh-hl')
    expect(items).toHaveLength(3)
    // 广告段：粉色「广告」标签 + 区间提示。
    expect(items[1]!.text()).toContain('广告')
    expect(items[1]!.text()).toContain('恰饭段：某会员推广（至 00:00:40）')
    expect(items[0]!.find('.bh-hl-ad').exists()).toBe(false)

    // 当前播放段高亮：currentTime 落在第二段。
    ui.currentTime = 30
    await nextTick()
    expect(items[1]!.classes()).toContain('current')
    expect(items[0]!.classes()).not.toContain('current')

    // 点击组头时间码 → 跳到 start（箭头只管折叠，不占时间码）。
    await items[1]!.find('.bh-hl-time').trigger('click')
    expect(panelActions.seek).toHaveBeenCalledWith(20)
  })

  it('每段小结（digest）：有则渲染在组头下方，无则不渲染（旧输出兼容）', async () => {
    panel.session = makeSession()
    panelActions.summarize = vi.fn(async () => ({
      summary: 's',
      segments: [
        { start: 0, end: 20, label: '开场', digest: '介绍背景与评测方法。' },
        { start: 20, end: 100, label: '后半程' },
      ],
    }))
    const wrapper = mount(SummaryTab)
    await wrapper.find('.bh-btn-primary').trigger('click')
    await flushPromises()

    const digests = wrapper.findAll('.bh-hl-digest')
    expect(digests).toHaveLength(1)
    expect(digests[0]!.text()).toBe('介绍背景与评测方法。')
  })

  it('摘要默认只露首段（一句话总结）：「展开全文」看完整正文；单段短文不出现开关', async () => {
    panel.session = makeSession()
    panelActions.summarize = vi.fn(async () => ({
      summary: '一句话总结：本期讲了三件事。\n\n## 核心要点\n\n- 要点一\n- 要点二',
      segments: [],
    }))
    const wrapper = mount(SummaryTab)
    await wrapper.find('.bh-btn-primary').trigger('click')
    await flushPromises()

    expect(wrapper.find('.bh-markdown').text()).toContain('一句话总结：本期讲了三件事')
    expect(wrapper.find('.bh-markdown').text()).not.toContain('要点一')
    expect(wrapper.find('.bh-summary-toggle').text()).toBe('展开全文')
    await wrapper.find('.bh-summary-toggle').trigger('click')
    expect(wrapper.find('.bh-markdown').text()).toContain('要点一')
    expect(wrapper.find('.bh-summary-toggle').text()).toBe('收起全文')
    await wrapper.find('.bh-summary-toggle').trigger('click')
    expect(wrapper.find('.bh-markdown').text()).not.toContain('要点一')

    await wrapper.unmount()
    panelActions.summarize = vi.fn(async () => ({ summary: '短总结', segments: [] }))
    const short = mount(SummaryTab)
    await short.find('.bh-btn-primary').trigger('click')
    await flushPromises()
    expect(short.find('.bh-summary-toggle').exists()).toBe(false)
  })

  it('亮点：分组默认全展开，组头/条目时间码跳播；箭头折叠组内要点；无要点组无箭头', async () => {
    panel.session = makeSession()
    panelActions.summarize = vi.fn(async () => ({
      summary: 's',
      segments: [
        {
          start: 0,
          end: 600,
          label: '长段',
          digest: '本段讲了三件事。',
          points: [
            { start: 65, text: '第一个要点' },
            { start: 130, text: '第二个要点' },
          ],
        },
        { start: 600, end: 700, label: '短段' },
      ],
    }))
    const wrapper = mount(SummaryTab)
    await wrapper.find('.bh-btn-primary').trigger('click')
    await flushPromises()

    const groups = wrapper.findAll('.bh-hl')
    expect(groups).toHaveLength(2)
    // 默认全展开：要点直接可见；只有带要点的组有箭头。
    expect(wrapper.findAll('.bh-hl-points')).toHaveLength(1)
    expect(wrapper.findAll('.bh-hl-toggle')).toHaveLength(1)
    const points = wrapper.findAll('.bh-hl-points li')
    expect(points).toHaveLength(2)
    expect(points[0]!.text()).toContain('01:05')
    expect(points[0]!.text()).toContain('第一个要点')

    // 组头时间码与条目时间码都跳播。
    await groups[0]!.find('.bh-hl-time').trigger('click')
    expect(panelActions.seek).toHaveBeenCalledWith(0)
    await points[1]!.find('.bh-point-time').trigger('click')
    expect(panelActions.seek).toHaveBeenCalledWith(130)

    // 箭头只折叠组内要点。
    expect(wrapper.find('.bh-hl-toggle').attributes('aria-expanded')).toBe('true')
    await wrapper.find('.bh-hl-toggle').trigger('click')
    expect(wrapper.findAll('.bh-hl-points')).toHaveLength(0)
    expect(wrapper.find('.bh-hl-toggle').attributes('aria-expanded')).toBe('false')
  })

  it('AI 输出带危险 HTML：marked 渲染后经 dompurify 清洗', async () => {
    panel.session = makeSession()
    panelActions.summarize = vi.fn(async () => ({
      summary: '<img src=x onerror="alert(1)">危险内容 <script>alert(2)</script>正文',
      segments: [],
    }))
    const wrapper = mount(SummaryTab)

    await wrapper.find('.bh-btn-primary').trigger('click')
    await flushPromises()

    expect(wrapper.find('.bh-markdown img').exists()).toBe(false)
    expect(wrapper.find('.bh-markdown script').exists()).toBe(false)
    expect(wrapper.find('.bh-markdown').element.innerHTML).not.toContain('onerror')
    expect(wrapper.find('.bh-markdown').text()).toContain('正文')
  })

  it('错误态：AiError kind 文案 + 去看看端点设置？入口 + 重新生成', async () => {
    panel.session = makeSession()
    panelActions.summarize = vi.fn(async () => {
      throw new AiError('config', '还没配置端点')
    })
    const wrapper = mount(SummaryTab)

    await wrapper.find('.bh-btn-primary').trigger('click')
    await flushPromises()

    expect(wrapper.find('.bh-feedback.error').text()).toContain('还没配置端点，先去设置页填一下？')
    const link = wrapper.find('.bh-feedback .bh-link')
    expect(link.text()).toContain('去看看端点设置？')
    await link.trigger('click')
    expect(panelActions.openSettings).toHaveBeenCalled()

    expect(wrapper.find('.bh-btn-primary').text()).toBe('重新生成')
  })

  it('auto 模式总结失败：提示服务器失败后已自动回退到本地直连（本地也失败才见错误卡）', async () => {
    panel.session = makeSession()
    panel.mode = 'auto'
    panelActions.summarize = vi.fn(async () => {
      throw new AiError('network', '服务器连不上')
    })
    const wrapper = mount(SummaryTab)

    await wrapper.find('.bh-btn-primary').trigger('click')
    await flushPromises()

    expect(wrapper.find('.bh-feedback.error').text()).toContain('已自动回退到浏览器直连')
  })
})

describe('SummaryTab（定位当前段）', () => {
  /** 真机里滚动容器是 .bh-panel-body（面板壳），组件测试把它垫在 SummaryTab 外层。 */
  const hosts: HTMLElement[] = []

  function mountInScrollHost(): { wrapper: VueWrapper; host: HTMLElement } {
    const host = document.createElement('div')
    host.setAttribute(PANEL_SCROLL_ATTR, 'body')
    document.body.appendChild(host)
    hosts.push(host)
    return { wrapper: mount(SummaryTab, { attachTo: host }), host }
  }

  afterEach(() => {
    for (const host of hosts.splice(0)) host.remove()
  })

  /** 模拟 jsdom 没有布局的几何：容器在视口原位，卡片给出内容坐标。 */
  function stubGeometry(
    host: HTMLElement,
    target: Element,
    options: { targetTop: number; targetHeight: number; viewport?: number; scrollHeight?: number },
  ): void {
    host.getBoundingClientRect = () => ({ top: 0 } as unknown as DOMRect)
    Object.defineProperty(host, 'clientHeight', {
      configurable: true,
      value: options.viewport ?? 300,
    })
    Object.defineProperty(host, 'scrollHeight', {
      configurable: true,
      value: options.scrollHeight ?? 1200,
    })
    target.getBoundingClientRect = () =>
      ({ top: options.targetTop, height: options.targetHeight } as unknown as DOMRect)
  }

  async function mountWithSegments(): Promise<{
    wrapper: VueWrapper
    host: HTMLElement
  }> {
    panel.session = makeSession()
    panelActions.summarize = vi.fn(async () => ({
      summary: 's',
      segments: [
        { start: 0, end: 20, label: '第一段' },
        { start: 20, end: 40, label: '第二段' },
        { start: 40, end: 100, label: '第三段' },
      ],
    }))
    const { wrapper, host } = mountInScrollHost()
    await wrapper.find('.bh-btn-primary').trigger('click')
    await flushPromises()
    return { wrapper, host }
  }

  it('无分段：不渲染定位按钮（不提供死控件）', async () => {
    panel.session = makeSession()
    panelActions.summarize = vi.fn(async () => ({ summary: 's', segments: [] }))
    const wrapper = mount(SummaryTab)
    await wrapper.find('.bh-btn-primary').trigger('click')
    await flushPromises()
    expect(wrapper.find('.bh-hl-locate').exists()).toBe(false)
  })

  it('有分段但没有当前播放段：不渲染定位按钮', async () => {
    const { wrapper } = await mountWithSegments()
    ui.currentTime = 1000 // 播放位置在所有分段之后：没有“当前段”
    await nextTick()
    expect(wrapper.find('.bh-hl-locate').exists()).toBe(false)
  })

  it('当前段存在：亮点标题行出现可访问的定位按钮', async () => {
    const { wrapper } = await mountWithSegments()
    ui.currentTime = 30 // 第二段
    await nextTick()

    const button = wrapper.find('.bh-sum-h .bh-hl-locate')
    expect(button.exists()).toBe(true)
    // 可访问名必须包含可见文字（label in name），不能只有一个更长的同义标签。
    expect(button.attributes('aria-label')).toContain('定位当前段')
    expect(button.element.tagName).toBe('BUTTON')
  })

  it('点击：把面板滚到“当前段完整可见”的最小位置（不 seek 视频）', async () => {
    const { wrapper, host } = await mountWithSegments()
    ui.currentTime = 50 // 第三段
    await nextTick()
    const groups = wrapper.findAll('.bh-hl')
    expect(groups).toHaveLength(3)
    // 容器视口 300、无内边距缝隙：目标 [500,560] 只在视口下方 → 560-300+12 = 272。
    stubGeometry(host, groups[2]!.element, { targetTop: 500, targetHeight: 60 })
    host.scrollTop = 0

    await wrapper.find('.bh-hl-locate').trigger('click')

    expect(host.scrollTop).toBe(272)
    expect(panelActions.seek).not.toHaveBeenCalled()
  })

  it('点击：当前段已完整可见时不动 scrollTop（不制造跳动）', async () => {
    const { wrapper, host } = await mountWithSegments()
    ui.currentTime = 50
    await nextTick()
    const groups = wrapper.findAll('.bh-hl')
    stubGeometry(host, groups[2]!.element, { targetTop: 100, targetHeight: 60 })
    host.scrollTop = 100 // 目标内容坐标 [200,260] 完整落在视口 [100,400] 内

    await wrapper.find('.bh-hl-locate').trigger('click')

    expect(host.scrollTop).toBe(100)
    expect(panelActions.seek).not.toHaveBeenCalled()
  })
})

describe('ChatTab（提问交互）', () => {
  function mountWithCapturedChat(): {
    wrapper: VueWrapper
    state: { captured: { input: ChatInput; handlers: ChatHandlers } | null }
  } {
    const state: { captured: { input: ChatInput; handlers: ChatHandlers } | null } = {
      captured: null,
    }
    panelActions.chat = vi.fn(
      async (input: ChatInput, handlers: ChatHandlers) => {
        state.captured = { input, handlers }
      },
    )
    const wrapper = mount(ChatTab)
    return { wrapper, state }
  }

  function mustCaptured(state: {
    captured: { input: ChatInput; handlers: ChatHandlers } | null
  }): { input: ChatInput; handlers: ChatHandlers } {
    if (!state.captured) throw new Error('chat 未被调用')
    return state.captured
  }

  it('空态：欢迎语 + 4 枚预置推荐 chips（EXPERIENCE 微文案）', () => {
    panel.session = makeSession()
    const wrapper = mount(ChatTab)
    expect(wrapper.text()).toContain('关于这期视频，想问点什么？')
    expect(wrapper.findAll('.bh-chip').map((chip) => chip.text())).toEqual([
      '内容是什么',
      '精华片段在哪',
      '重要结论',
      '怎么安利给朋友',
    ])
    expect(wrapper.find('.bh-ask-input').attributes('placeholder')).toBe('问问这期视频…')
  })

  it('有总结缓存：提问请求带上有界总结块（摘要 + 分段时间码 + 要点）', async () => {
    panel.session = makeSession()
    await writeSummaryCache('BV1test', 1, '# 一句话总结\n推荐 A 款降噪耳机', [
      {
        start: 65,
        end: 300,
        label: '正片',
        digest: '评测结论',
        points: [{ start: 120, text: 'A 款胜出' }],
      },
    ])
    const { wrapper, state } = mountWithCapturedChat()

    await wrapper.findAll('.bh-chip')[0]!.trigger('click')
    await flushPromises()
    const captured = mustCaptured(state)

    expect(captured.input.summaryContext).toContain(SUMMARY_CONTEXT_HEADING)
    expect(captured.input.summaryContext).toContain('推荐 A 款降噪耳机')
    expect(captured.input.summaryContext).toContain('- [01:05–05:00] 正片：评测结论')
    expect(captured.input.summaryContext).toContain('A 款胜出')
    // 原有上下文不变：后端仍按 context 自行装配字幕资料。
    expect(captured.input.context.video.bvid).toBe('BV1test')
  })

  it('无总结缓存：请求形状与原来一致（不带 summaryContext）', async () => {
    panel.session = makeSession()
    const { wrapper, state } = mountWithCapturedChat()

    await wrapper.findAll('.bh-chip')[0]!.trigger('click')
    await flushPromises()
    const captured = mustCaptured(state)

    expect('summaryContext' in (captured.input as object)).toBe(false)
    expect(captured.input.context.video.bvid).toBe('BV1test')
  })

  it('chip 点击发送 → start/message{chunk} 逐块渲染 + 打字光标 → end 收束并保留回答 + 溯源 chip 跳播', async () => {
    panel.session = makeSession()
    const { wrapper, state } = mountWithCapturedChat()

    await wrapper.findAll('.bh-chip')[1]!.trigger('click')
    await flushPromises()
    const captured = mustCaptured(state)

    expect(panelActions.chat).toHaveBeenCalledTimes(1)
    expect(captured.input.messages.map((m) => m.content)).toEqual(['精华片段在哪'])
    expect(captured.input.context.video.bvid).toBe('BV1test')
    // chips 发送后收起（回答态），用户气泡出现。
    expect(wrapper.find('.bh-chip').exists()).toBe(false)
    expect(wrapper.find('.bh-user-bubble').text()).toBe('精华片段在哪')

    captured.handlers.onEvent({ type: 'start' })
    await nextTick()
    expect(wrapper.find('.bh-cursor').exists()).toBe(true)

    captured.handlers.onEvent({ type: 'message', chunk: '值得看的是 ' })
    captured.handlers.onEvent({ type: 'message', chunk: '〔字幕 12:30〕 的投票揭晓。' })
    await nextTick()
    expect(wrapper.find('.bh-answer-card').text()).toContain('值得看的是')

    captured.handlers.onEvent({ type: 'end' })
    await nextTick()
    expect(wrapper.find('.bh-cursor').exists()).toBe(false)
    expect(panelActivity.chatAnswering).toBe(false)
    expect(wrapper.find('.bh-answer-card').text()).toContain('的投票揭晓')

    // 溯源 chip：〔字幕 12:30〕 → 点击跳 750 秒。
    const cite = wrapper.find('.bh-cite')
    expect(cite.exists()).toBe(true)
    expect(cite.text()).toContain('字幕 12:30')
    await cite.trigger('click')
    expect(panelActions.seek).toHaveBeenCalledWith(750)
  })

  it('end.error → 错误卡文案 + 设置入口；回答不被计入', async () => {
    panel.session = makeSession()
    const { wrapper, state } = mountWithCapturedChat()

    await wrapper.findAll('.bh-chip')[0]!.trigger('click')
    await flushPromises()
    const captured = mustCaptured(state)

    captured.handlers.onEvent({ type: 'start' })
    captured.handlers.onEvent({ type: 'message', chunk: '部分回答' })
    captured.handlers.onEvent({ type: 'end', error: { kind: 'network', message: 'x' } })
    await nextTick()

    expect(wrapper.find('.bh-feedback.error').text()).toContain('AI 掉线了，去看看端点设置？')
    await wrapper.find('.bh-feedback .bh-link').trigger('click')
    expect(panelActions.openSettings).toHaveBeenCalled()
    expect(panelActivity.chatAnswering).toBe(false)
  })

  it('停止生成：abort 且端口以 end 收束（保留已出内容，不报错）', async () => {
    panel.session = makeSession()
    const { wrapper, state } = mountWithCapturedChat()

    await wrapper.findAll('.bh-chip')[2]!.trigger('click')
    await flushPromises()
    const captured = mustCaptured(state)

    captured.handlers.onEvent({ type: 'start' })
    captured.handlers.onEvent({ type: 'message', chunk: '已生成的部分' })
    await nextTick()
    expect(wrapper.find('.bh-gen-pill').exists()).toBe(true)

    await wrapper.find('.bh-btn-stop').trigger('click')
    await nextTick()
    expect(captured.input.signal?.aborted).toBe(true)

    // 端口保证以 end 收尾（中止态 end{error}）：视为正常停止、保留部分内容。
    captured.handlers.onEvent({ type: 'end', error: { kind: 'network', message: '请求已中止' } })
    await nextTick()
    expect(wrapper.find('.bh-answer-card').text()).toContain('已生成的部分')
    expect(wrapper.find('.bh-feedback.error').exists()).toBe(false)
  })

  it('首个 SSE 事件前停止（server/auto 走 abort reject）：answering 立即解锁、可再次提问', async () => {
    panel.session = makeSession()
    // 流未开始即被 abort：模拟 server/auto 后端的 reject 路径（连 start 事件都没有）。
    panelActions.chat = vi.fn(
      (input: ChatInput) =>
        new Promise<void>((_, reject) => {
          input.signal?.addEventListener('abort', () => reject(new Error('请求已中止')))
        }),
    )
    const wrapper = mount(ChatTab)
    await wrapper.findAll('.bh-chip')[0]!.trigger('click')
    await flushPromises()
    expect(panelActivity.chatAnswering).toBe(true)

    // 无任何事件时点停止：不得锁死 answering。
    await wrapper.find('.bh-btn-stop').trigger('click')
    await nextTick()
    expect(panelActivity.chatAnswering).toBe(false)

    // reject 到账后依旧可输入、无错误卡（用户停止不当错误）。
    await flushPromises()
    expect(panelActivity.chatAnswering).toBe(false)
    expect(wrapper.find('.bh-feedback.error').exists()).toBe(false)
    expect((wrapper.find('.bh-ask-input').element as HTMLInputElement).disabled).toBe(false)
  })

  it('auto 模式 + 流已开始后 end.error：提示是终态、不会自动重试', async () => {
    panel.session = makeSession()
    panel.mode = 'auto'
    const { wrapper, state } = mountWithCapturedChat()

    await wrapper.findAll('.bh-chip')[0]!.trigger('click')
    await flushPromises()
    const captured = mustCaptured(state)
    captured.handlers.onEvent({ type: 'start' })
    captured.handlers.onEvent({ type: 'message', chunk: '部分回答' })
    captured.handlers.onEvent({ type: 'end', error: { kind: 'network', message: 'x' } })
    await nextTick()

    expect(wrapper.find('.bh-feedback.error').text()).toContain('不会自动重试')
  })

  it('auto 模式 + 流开始前失败（reject）：提示已自动回退到本地直连', async () => {
    panel.session = makeSession()
    panel.mode = 'auto'
    panelActions.chat = vi.fn(async () => {
      throw new AiError('network', '服务器连不上')
    })
    const wrapper = mount(ChatTab)

    await wrapper.findAll('.bh-chip')[0]!.trigger('click')
    await flushPromises()

    expect(wrapper.find('.bh-feedback.error').text()).toContain('已自动回退到浏览器直连')
  })
})

describe('流式自动滚底判定（上滚暂停 / 滚回底部恢复）', () => {
  it('距底 24px 内视为近底（自动滚底）；超出即用户上滚（暂停）', () => {
    expect(isNearBottom(0, 100, 124)).toBe(true)
    expect(isNearBottom(10, 100, 134)).toBe(true)
    expect(isNearBottom(100, 100, 180)).toBe(true)
    expect(isNearBottom(0, 100, 150)).toBe(false)
    expect(isNearBottom(0, 100, 300)).toBe(false)
  })

  it('容差常量与判定一致', () => {
    expect(SCROLL_STICK_TOLERANCE_PX).toBe(24)
  })
})