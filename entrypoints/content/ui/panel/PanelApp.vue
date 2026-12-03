<script setup lang="ts">
// 面板壳（ADR-0029）：AI 助手标题行 + 总结/提问两 tab + 两种形态——
//   内嵌（inline）：右栏文档流内联的 tab 条 + 面板；
//   侧栏（sidebar）：窗口右侧固定浮层（全屏时挂进 fullscreenElement 并让视频让位）。
// 形态由 panel.layout 偏好决定，全屏强制侧栏；切换经 panelActions.setLayout（接线层落位+持久化）。
// 显隐 gate：设置读回 + 总开关 + popup 页内快开关，由接线层 drive；主标题行为态副标题
// （正在阅读视频字幕… / 正在回答… / B站智能助手 · ⟨标题⟩）。
// SPA 换视频按 session.bvid 键控子 tab 自复位（Vue 重建，状态回空态）。
// 折叠与隐藏都走 v-show：不卸载 tab 子树，跨折叠/隐藏保留各 tab 已生成内容与生成态。
// 视觉 token 全部来自 overlay.css 变量（零裸 hex），亮暗随 [data-dark]。
import { computed, nextTick, ref, watch } from 'vue'
import SummaryTab from './SummaryTab.vue'
import ChatTab from './ChatTab.vue'
import { panel, panelActivity, panelActions } from '../../../../modules/content/panel-state'
import { ui } from '../../../../modules/content/ui-state'
import { resolvePanelForm } from '../../../../modules/content/panel-layout'
import './panel.css'

type PanelTab = 'summary' | 'chat'

const TABS: { key: PanelTab; label: string }[] = [
  { key: 'summary', label: '总结' },
  { key: 'chat', label: '提问' },
]

/** 面板显隐 gate：设置读回 + 总开关 + popup 快开关；读回前保持隐藏不闪现。
 * 全屏不再隐藏面板（全屏形态 = 挂进 fullscreenElement 的侧栏，见 panel-placement）。 */
const visible = computed(() => panel.ready && panel.masterEnabled && panel.pageEnabled)

/** 生效形态：全屏强制侧栏（内嵌宿主在 fullscreenElement 之外不可见）。 */
const form = computed(() => resolvePanelForm(panel.layout, panel.fullscreen))

/** 侧栏收起态：只留右边缘 AI 浮标（内嵌收起仍是 tab 条）。 */
const sidebarFab = computed(() => form.value === 'sidebar' && panel.collapsed)

const activeTab = ref<PanelTab>('summary')

/** SPA 换视频键：bvid 变化 → 子 tab 重建（清空 tab 状态回空态）+ 面板头活动信号复位。 */
const sessionKey = computed(() => panel.session?.bvid ?? 'none')

watch(sessionKey, () => {
  // 换视频：面板头副标题活动信号复位（子 tab 组件按 key 重建自行清空自身状态）。
  panelActivity.summaryStatus = 'idle'
  panelActivity.chatAnswering = false
})

const subtitle = computed(() => {
  if (panelActivity.summaryStatus === 'generating') return '正在阅读视频字幕…'
  if (panelActivity.chatAnswering) return '正在回答…'
  const title = panel.session?.title.trim()
  return title ? `B站智能助手 · ${title}` : 'B站智能助手'
})

const layoutToggleLabel = computed(() => (panel.layout === 'inline' ? '侧栏' : '内嵌'))
const layoutToggleTitle = computed(() =>
  panel.layout === 'inline' ? '切到侧栏形态' : '切到内嵌形态',
)

function toggleLayout(): void {
  panelActions.setLayout(panel.layout === 'inline' ? 'sidebar' : 'inline')
}

const tabButtons: Array<HTMLButtonElement | null> = []

function setTabButton(el: unknown, index: number): void {
  tabButtons[index] = el instanceof HTMLButtonElement ? el : null
}

function selectTab(tab: PanelTab): void {
  activeTab.value = tab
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
  <!-- 内嵌形态：文档流内联（原版同款）——面板是右栏里的一个 tab，随页面滚动、把原生内容往下推。
       侧栏形态：由落位层 fixed 挂在窗口右侧（全屏挂进 fullscreenElement，并让视频让位）。
       .bh-root 承载 --bh-* token 与字体，data-dark 随 B 站夜间模式。 -->
  <div
    class="bh-root"
    :data-dark="ui.dark ? '' : undefined"
    :data-layout="form"
    :data-fullscreen="panel.fullscreen ? '' : undefined"
    :data-collapsed="panel.collapsed ? '' : undefined"
  >
    <div v-show="visible" class="bh-panel-root">
      <div
        v-show="!sidebarFab"
        class="bh-tab-strip"
        role="tablist"
        aria-label="AI 助手面板"
      >
        <button
          type="button"
          role="tab"
          class="bh-strip-tab"
          :class="{ active: !panel.collapsed }"
          :aria-selected="!panel.collapsed ? 'true' : 'false'"
          :aria-expanded="!panel.collapsed ? 'true' : 'false'"
          @click="panel.collapsed = false"
        >
          <span class="bh-ai-orb" aria-hidden="true">AI</span>
          <span>AI 助手</span>
        </button>
        <button
          v-if="!panel.fullscreen"
          type="button"
          class="bh-strip-layout"
          :aria-label="layoutToggleTitle"
          :title="layoutToggleTitle"
          @click="toggleLayout"
        >
          {{ layoutToggleLabel }}
        </button>
        <button
          type="button"
          class="bh-strip-toggle"
          :aria-label="panel.collapsed ? '展开 AI 面板' : '收起 AI 面板'"
          @click="panel.collapsed = !panel.collapsed"
        >
          {{ panel.collapsed ? '展开' : '收起' }}
        </button>
      </div>

      <section
        v-show="!panel.collapsed"
        class="bh-panel"
        role="region"
        aria-label="AI 助手面板"
      >
        <header class="bh-panel-head">
          <div class="bh-panel-title-row">
            <span class="bh-ai-orb" aria-hidden="true">AI</span>
            <div class="bh-panel-title-wrap">
              <span class="bh-panel-title">AI 助手</span>
              <span class="bh-panel-subtitle">{{ subtitle }}</span>
            </div>
            <button
              type="button"
              class="bh-panel-collapse-btn"
              aria-label="收起面板"
              @click="panel.collapsed = true"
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
        <div class="bh-panel-body">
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
        v-if="sidebarFab"
        type="button"
        class="bh-sidebar-fab"
        aria-label="展开 AI 助手"
        @click="panel.collapsed = false"
      >
        <span class="bh-ai-orb" aria-hidden="true">AI</span>
      </button>
    </div>
  </div>
</template>
