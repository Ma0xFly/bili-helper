<script setup lang="ts">
// 面板壳（ADR-0029 修订）：AI 助手标题行 + 总结/提问两 tab。
//   非全屏 = 内嵌：插在右栏文档流，随页面滚动、把原生内容往下推；面板常驻（无页签条、无收起）。
//   真全屏 = 侧栏：默认收起为右边缘 AI 小悬浮球；点球展开右侧侧栏（占满全屏高度、
//   挂进 fullscreenElement，视频让出右侧一列）；侧栏右上「收起」回悬浮球。
// 显隐 gate：设置读回 + 总开关 + popup 页内快开关，由接线层 drive；主标题行为态副标题
// （正在阅读视频字幕… / 正在回答… / B站智能助手 · ⟨标题⟩）。
// SPA 换视频按 session.bvid 键控子 tab 自复位（Vue 重建，状态回空态）。
// 隐藏走 v-show：不卸载 tab 子树，跨全屏开合/隐藏保留各 tab 已生成内容与生成态。
// 视觉 token 全部来自 overlay.css 变量（零裸 hex），亮暗随 [data-dark]（沿用现有两套主题）。
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import SummaryTab from './SummaryTab.vue'
import ChatTab from './ChatTab.vue'
import { panel, panelActivity, panelActions } from '../../../../modules/content/panel-state'
import { ui } from '../../../../modules/content/ui-state'
import {
  capturePanelScroll,
  PANEL_RELOCATED_EVENT,
  PANEL_SCROLL_KEY_BODY,
  resetPanelScroll,
  restorePanelScroll,
  runAfterPanelScrollFrame,
} from '../../../../modules/content/panel-scroll'
import type { PanelScrollMemory, PanelScrollSnapshot } from '../../../../modules/content/panel-scroll'
import { browser } from '../../../../modules/shared/browser'
import './panel.css'

/** 面板身份标记统一用项目 logo（扩展图标）：manifest 已声明 web_accessible_resources。 */
function panelLogoUrl(): string {
  try {
    // WXT 的 browser 类型未声明 runtime.getURL，与内容脚本其它调用点一样显式补类型。
    return (browser.runtime as unknown as { getURL: (path: string) => string }).getURL('icon/128.png')
  } catch {
    // 测试环境等没有扩展 API 时退回纯文字「AI」标记。
    return ''
  }
}

const logoUrl = panelLogoUrl()

type PanelTab = 'summary' | 'chat'

const TABS: { key: PanelTab; label: string }[] = [
  { key: 'summary', label: '总结' },
  { key: 'chat', label: '提问' },
]

/** 面板显隐 gate：设置读回 + 总开关 + popup 快开关；读回前保持隐藏不闪现。 */
const visible = computed(() => panel.ready && panel.masterEnabled && panel.pageEnabled)

/** 面板本体是否显示：非全屏常驻；全屏仅侧栏展开时显示（否则只剩悬浮球）。 */
const showPanel = computed(() => !panel.fullscreen || panel.sidebarOpen)

/** 全屏悬浮球：全屏且侧栏收起时出现。 */
const showOrb = computed(() => panel.fullscreen && !panel.sidebarOpen)

const activeTab = ref<PanelTab>('summary')

/** 面板壳根：滚动记忆按标记属性收集 .bh-panel-body / .bh-chat-scroll。 */
const shellEl = ref<HTMLElement | null>(null)
/** 全屏翻转时捕获、过渡后写回的滚动位置；null = 没有待恢复内容。 */
let scrollMemory: PanelScrollSnapshot | null = null
let scrollMemoryExpiry: ReturnType<typeof setTimeout> | null = null
/**
 * 壳从 scroll 事件追踪的最后已知位置。退出全屏时浏览器会在派发 fullscreenchange 之前
 * 先把滚动容器清零（真机实测），翻转拍直接读 DOM 只能读到 0——用这里的值给 0 兜底。
 */
const lastKnownScroll: PanelScrollMemory = {}
let shellScrollBound: HTMLElement | null = null

/**
 * 记忆的兜底有效期（ms）：全屏切换窗口内，落位层可能晚于一帧才搬完宿主；
 * 每次收到落位事件会续期。窗口过后丢弃，避免窗口外的无关重排把用户拉回旧位置。
 */
const SCROLL_MEMORY_SETTLE_MS = 2_500

/** 全屏且侧栏收起：面板是悬浮球（display:none），真实浏览器里写 scrollTop 不生效。 */
function panelHiddenNow(): boolean {
  return panel.fullscreen && !panel.sidebarOpen
}

function clearScrollMemory(): void {
  scrollMemory = null
  if (scrollMemoryExpiry !== null) {
    clearTimeout(scrollMemoryExpiry)
    scrollMemoryExpiry = null
  }
  // 追踪值同样丢弃：换视频后不能把上一支视频的最后位置当兜底，否则清零后的翻转拍会被它拉回旧位置。
  for (const key of Object.keys(lastKnownScroll)) delete lastKnownScroll[key]
}

/** 可见时才起兜底过期；隐藏时保留记忆，等展开侧栏再恢复。 */
function armScrollMemoryExpiry(): void {
  if (scrollMemory === null || panelHiddenNow()) return
  if (scrollMemoryExpiry !== null) clearTimeout(scrollMemoryExpiry)
  scrollMemoryExpiry = setTimeout(() => {
    scrollMemoryExpiry = null
    scrollMemory = null
  }, SCROLL_MEMORY_SETTLE_MS)
}

/** 记录容器实时滚动位置（用户滚动 / 程序化恢复都会经过这里）。 */
function trackShellScroll(): void {
  const captured = capturePanelScroll(shellEl.value)
  for (const [key, value] of Object.entries(captured.positions)) lastKnownScroll[key] = value
}

function bindShellScrollTracking(): void {
  const el = shellEl.value
  if (el === shellScrollBound) return
  shellScrollBound?.removeEventListener('scroll', trackShellScroll, true)
  shellScrollBound = el
  // scroll 不冒泡，但捕获阶段能看到子容器的滚动。
  el?.addEventListener('scroll', trackShellScroll, true)
}

onMounted(bindShellScrollTracking)

/** 全屏切换会搬宿主，浏览器会把滚动容器清零：在 panel.fullscreen 翻转的同一拍先记下。 */
function captureScrollForFormChange(): void {
  const captured = capturePanelScroll(shellEl.value, { fallbackPositions: lastKnownScroll })
  scrollMemory = Object.keys(captured.positions).length > 0 ? captured : null
}

/**
 * 写回捕获值（一帧后）。
 * 隐藏时（全屏悬浮球态）先留着，等 sidebarOpen 变 true、面板现身再恢复；
 * 恢复后**不清空**记忆——落位层稍后若再搬一次宿主（quiet gate/锚点重建把
 * insertInlineWrapper 推后），`bh:panel-relocated` 会再恢复一次；由兜底有效期收尾。
 */
function restoreScrollOnce(): void {
  if (scrollMemory === null || panelHiddenNow()) return
  const snapshot = scrollMemory
  runAfterPanelScrollFrame(() => {
    if (scrollMemory !== snapshot) return // 期间又切换/换视频：本拍作废
    restorePanelScroll(shellEl.value, snapshot)
    // 写回后同步追踪值，避免下一次翻转把旧值当“最后已知”。
    for (const [key, value] of Object.entries(snapshot.positions)) lastKnownScroll[key] = value
  })
  armScrollMemoryExpiry()
}

// flush:'sync' 必须早于落位层搬 DOM（全屏事件里紧接着 placement.tick()），否则抓到的是已被清零的值。
watch(
  () => panel.fullscreen,
  (value, oldValue) => {
    // 进全屏时侧栏就收着（面板隐藏）→ 退出时不要用隐藏态的 0 覆盖进屏前记下的位置。
    const wasHidden = oldValue === true && !panel.sidebarOpen
    if (!(wasHidden && scrollMemory !== null)) captureScrollForFormChange()
    restoreScrollOnce()
  },
  { flush: 'sync' },
)

// 进全屏且侧栏处于收起态时面板是悬浮球（display:none）：滚动位置等到展开侧栏、
// 面板重新可见时再恢复（真实浏览器对无布局盒的元素写 scrollTop 不生效）。
watch(
  () => panel.sidebarOpen,
  (open) => {
    if (open) restoreScrollOnce()
  },
)

/**
 * 落位层搬动宿主（insertInlineWrapper / placeSidebar / rescueDetachedHost）后的事件：
 * 搬动会把滚动容器清零。首次落位通常同步发生在翻转拍，一帧恢复即可；但右栏重建/quiet gate
 * 会把搬动推到一帧之后，若只在翻转拍恢复一次，位置就会被这次搬动清零——多轮全屏往返失效。
 */
function onPanelHostRelocated(): void {
  if (scrollMemory === null || panelHiddenNow()) return
  restoreScrollOnce()
}

window.addEventListener(PANEL_RELOCATED_EVENT, onPanelHostRelocated)
onBeforeUnmount(() => {
  window.removeEventListener(PANEL_RELOCATED_EVENT, onPanelHostRelocated)
  shellScrollBound?.removeEventListener('scroll', trackShellScroll, true)
  shellScrollBound = null
  clearScrollMemory()
})

/** SPA 换视频键：bvid 变化 → 子 tab 重建（清空 tab 状态回空态）+ 面板头活动信号复位。 */
const sessionKey = computed(() => panel.session?.bvid ?? 'none')

watch(sessionKey, () => {
  // 换视频：面板头副标题活动信号复位（子 tab 组件按 key 重建自行清空自身状态）。
  panelActivity.summaryStatus = 'idle'
  panelActivity.chatAnswering = false
  // 上一支视频的阅读位置不带到下一支：清记忆 + 面板主体回顶（聊天列表随子 tab 重建自然归零）。
  clearScrollMemory()
  resetPanelScroll(shellEl.value)
})

const subtitle = computed(() => {
  if (panelActivity.summaryStatus === 'generating') return '正在阅读视频字幕…'
  if (panelActivity.chatAnswering) return '正在回答…'
  const title = panel.session?.title.trim()
  return title ? `B站智能助手 · ${title}` : 'B站智能助手'
})

const tabButtons: Array<HTMLButtonElement | null> = []

function setTabButton(el: unknown, index: number): void {
  tabButtons[index] = el instanceof HTMLButtonElement ? el : null
}

function selectTab(tab: PanelTab): void {
  activeTab.value = tab
}

/** 真全屏时面板挂在播放器容器内：滚轮冒泡到 B 站会调音量，面板内滚动不得影响视频。 */
function onWheel(event: WheelEvent): void {
  if (panel.fullscreen) event.stopPropagation()
}

// 键盘 ←/→ 在 tab 间循环（Tab 聚焦 + Enter/Space 切换由原生 button 承担）。
function onTabKeydown(event: KeyboardEvent): void {
  let next: PanelTab | null = null
  if (event.key === 'ArrowRight') next = 'chat'
  else if (event.key === 'ArrowLeft') next = 'summary'
  else return
  if (next === activeTab.value) return
  event.preventDefault()
  selectTab(next)
  const index = TABS.findIndex((tab) => tab.key === next)
  if (index >= 0) {
    void nextTick(() => tabButtons[index]?.focus())
  }
}
</script>

<template>
  <!-- 内嵌：文档流内联（右栏）；侧栏：落位层 fixed 挂在窗口右侧（全屏挂进 fullscreenElement）。
       .bh-root 承载 --bh-* token 与字体，data-dark 随 B 站夜间模式。 -->
  <div
    ref="shellEl"
    class="bh-root"
    :data-dark="ui.dark ? '' : undefined"
    :data-layout="panel.fullscreen ? 'sidebar' : 'inline'"
    :data-fullscreen="panel.fullscreen ? '' : undefined"
    @wheel="onWheel"
  >
    <div v-show="visible" class="bh-panel-root">
      <section
        v-show="showPanel"
        class="bh-panel"
        role="region"
        aria-label="AI 助手面板"
      >
        <header class="bh-panel-head">
          <div class="bh-panel-title-row">
            <img v-if="logoUrl !== ''" class="bh-logo" :src="logoUrl" alt="" aria-hidden="true" />
            <span v-else class="bh-ai-orb" aria-hidden="true">AI</span>
            <div class="bh-panel-title-wrap">
              <span class="bh-panel-title">AI 助手</span>
              <span class="bh-panel-subtitle">{{ subtitle }}</span>
            </div>
            <button
              v-if="panel.fullscreen"
              type="button"
              class="bh-panel-collapse-btn"
              aria-label="收起侧栏"
              @click="panel.sidebarOpen = false"
            >
              −
            </button>
          </div>
          <div class="bh-tab-bar" role="tablist" aria-label="面板功能" @keydown="onTabKeydown">
            <button
              v-for="(tab, index) in TABS"
              :key="tab.key"
              :ref="(el) => setTabButton(el, index)"
              :id="`bh-tab-${tab.key}`"
              type="button"
              role="tab"
              class="bh-tab"
              :class="{ active: activeTab === tab.key }"
              :aria-selected="activeTab === tab.key"
              :aria-controls="`bh-tabpanel-${tab.key}`"
              :tabindex="activeTab === tab.key ? 0 : -1"
              @click="selectTab(tab.key)"
            >
              {{ tab.label }}
            </button>
          </div>
        </header>
        <div class="bh-panel-body" :data-panel-scroll="PANEL_SCROLL_KEY_BODY">
          <!-- 采集硬失败（视频元数据取不到）：错误态 + 重试按钮（单源失败已拼部分上下文不算失败） -->
          <div v-if="panel.collectError && !panel.session" class="bh-feedback error" role="alert">
            <div class="bh-feedback-body">
              <span class="bh-feedback-title">视频资料拉取失败</span>
              <span class="bh-feedback-hint">网络或页面状态异常，稍后重试</span>
            </div>
            <button type="button" class="bh-link" @click="panelActions.retryCollection()">
              重试
            </button>
          </div>
          <template v-else>
            <div
              v-show="activeTab === 'summary'"
              id="bh-tabpanel-summary"
              role="tabpanel"
              aria-labelledby="bh-tab-summary"
            >
              <SummaryTab :key="sessionKey" />
            </div>
            <div
              v-show="activeTab === 'chat'"
              id="bh-tabpanel-chat"
              role="tabpanel"
              aria-labelledby="bh-tab-chat"
            >
              <ChatTab :key="sessionKey" />
            </div>
          </template>
        </div>
      </section>

      <button
        v-if="showOrb"
        type="button"
        class="bh-sidebar-orb"
        aria-label="打开 AI 助手侧栏"
        title="打开 AI 助手"
        @click="panel.sidebarOpen = true"
      >
        <img v-if="logoUrl !== ''" class="bh-logo" :src="logoUrl" alt="" aria-hidden="true" />
        <span v-else class="bh-ai-orb" aria-hidden="true">AI</span>
      </button>
    </div>
  </div>
</template>
