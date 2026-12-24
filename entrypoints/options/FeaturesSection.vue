<script setup lang="ts">
// 设置页「视频体验」：页内 tab（过滤视频 / 功能增强）复用一个组件，可由父级 group-id 控制，
// 也可点内部 tab 切换（本地状态 + emit update:groupId）。按功能组渲染功能开关行——标题 /
// 描述 / 适用范围标签；参与统计的拦截器带「今日拦截 N」。开关走 setFeatureEnabled（串行链
// 持久化），保存失败必须可见（拨回真实状态 + 错误文案），绝不静默假装成功。
// 样式自足（父组件 style 是 scoped，子组件继承不到）：与设置页既有开关同款视觉。
import { computed, nextTick, onMounted, onUnmounted, reactive, ref, watch } from 'vue'
import {
  FEATURE_GROUPS,
  FEATURE_REGISTRY,
  FEATURE_STORAGE_KEY,
  readFeatureConfigs,
  readFeatureStats,
  setFeatureEnabled,
} from '../../modules/features/config'
import { browser } from '../../modules/shared/browser'
import type { FeatureEntry, FeatureGroupId, FeatureId } from '../../modules/features/config'
import FilterRulesPanel from './FilterRulesPanel.vue'
import FilterLogPanel from './FilterLogPanel.vue'

const props = defineProps<{ groupId: FeatureGroupId }>()
const emit = defineEmits<{ (event: 'update:groupId', value: FeatureGroupId): void }>()

/** 本地页签镜像：父级受控时跟随 prop，独立挂载时内部 tab 也能切。 */
const localGroup = ref<FeatureGroupId>(props.groupId)
watch(
  () => props.groupId,
  (value) => {
    localGroup.value = value
  },
)

function selectGroup(id: FeatureGroupId): void {
  localGroup.value = id
  emit('update:groupId', id)
}

const GROUP_KEYS = FEATURE_GROUPS.map((group) => group.id)

/** 页签键盘切换：←/→ 环绕、Home/End 到首尾；选中后焦点跟随（ARIA tabs 模式）。 */
function onTabKeydown(event: KeyboardEvent): void {
  const index = GROUP_KEYS.indexOf(localGroup.value)
  let nextIndex = index
  if (event.key === 'ArrowRight') nextIndex = (index + 1) % GROUP_KEYS.length
  else if (event.key === 'ArrowLeft') nextIndex = (index - 1 + GROUP_KEYS.length) % GROUP_KEYS.length
  else if (event.key === 'Home') nextIndex = 0
  else if (event.key === 'End') nextIndex = GROUP_KEYS.length - 1
  else return
  event.preventDefault()
  const next = GROUP_KEYS[nextIndex]
  if (next === undefined) return
  selectGroup(next)
  void nextTick(() => {
    const element = document.getElementById(`video-tab-${next}`)
    if (element instanceof HTMLElement) element.focus()
  })
}

const allFeatures = Object.values(FEATURE_REGISTRY)

/**
 * 组内分卡：把"一个组一张长卡"拆成语义清楚的分组（一行一决策、hairline 分隔）。
 *   过滤组：卡片拦截（DOM 移除类，带今日拦截计数）｜按规则筛选（八维规则 + 规则/明细面板）
 *   增强组：播放器与评论 ｜ 页面外观
 */
const BLOCKER_FEATURE_IDS: FeatureId[] = ['adVideoBlocker', 'promotedVideoBlocker', 'labelVideoBlocker']
const PAGE_FEATURE_IDS: FeatureId[] = ['steplessVideoRate', 'commentIpLocation']

interface CardSection {
  key: string
  title: string
  note: string
  features: typeof allFeatures
}

function sectionsFor(group: FeatureGroupId): CardSection[] {
  const features = allFeatures.filter((feature) => feature.group === group)
  if (group !== 'filter') {
    return [
      {
        key: 'enhance',
        title: '播放器与评论',
        note: '只作用于视频页；关掉后播放器与评论区恢复 B 站原样。',
        features: features.filter((feature) => PAGE_FEATURE_IDS.includes(feature.id)),
      },
      {
        key: 'pageDark',
        title: '页面外观',
        note: '作用于首页 / 热门 / 搜索 / 视频页；关掉后页面立即恢复 B 站原样。',
        features: features.filter((feature) => !PAGE_FEATURE_IDS.includes(feature.id)),
      },
    ]
  }
  return [
    {
      key: 'blockers',
      title: '推荐流卡片拦截',
      note: '按 B 站自带的标记整张移除：广告标识、小火箭推广、直播/番剧等非普通视频卡。计数进「今日拦截」。',
      features: features.filter((feature) => BLOCKER_FEATURE_IDS.includes(feature.id)),
    },
    {
      key: 'rules',
      title: '按规则筛选',
      note: '按标题关键词、UP 主、时长与互动数据等八维度判定，命中即隐藏且不留空槽；作用于首页推荐、热门与搜索结果。',
      features: features.filter((feature) => !BLOCKER_FEATURE_IDS.includes(feature.id)),
    },
  ]
}

const filterSections = computed(() => sectionsFor('filter'))
const enhanceSections = computed(() => sectionsFor('enhance'))

const entries = reactive<Partial<Record<FeatureId, FeatureEntry>>>({})
const blockedToday = reactive<Partial<Record<FeatureId, number>>>({})
const hint = ref<{ kind: 'ok' | 'fail'; text: string } | null>(null)
const busyId = ref<FeatureId | null>(null)

async function reload(): Promise<void> {
  try {
    const map = await readFeatureConfigs()
    for (const feature of allFeatures) entries[feature.id] = map[feature.id]
    const stats = await readFeatureStats()
    for (const feature of allFeatures) {
      blockedToday[feature.id] = stats[feature.id]?.totalBlocked ?? 0
    }
  } catch {
    hint.value = { kind: 'fail', text: '功能配置读取失败，请刷新重试' }
  }
}

let stopFeatureWatch: (() => void) | undefined

onMounted(() => {
  void reload()
  // 概览里的「页面深色跟随浏览器」与这里共用存储：另一处改了要即时回显。
  const listener = (changes: Record<string, unknown>, areaName: string): void => {
    if (areaName !== 'local' || !(FEATURE_STORAGE_KEY in changes)) return
    void reload()
  }
  try {
    browser.storage.onChanged.addListener(
      listener as Parameters<typeof browser.storage.onChanged.addListener>[0],
    )
    stopFeatureWatch = () =>
      browser.storage.onChanged.removeListener(
        listener as Parameters<typeof browser.storage.onChanged.removeListener>[0],
      )
  } catch {
    stopFeatureWatch = undefined
  }
})

onUnmounted(() => {
  stopFeatureWatch?.()
  stopFeatureWatch = undefined
})

watch(localGroup, () => {
  hint.value = null
})

async function onToggle(id: FeatureId, event: Event): Promise<void> {
  const input = event.target as HTMLInputElement
  const enabled = input.checked
  busyId.value = id
  hint.value = null
  try {
    entries[id] = await setFeatureEnabled(id, enabled)
    hint.value = {
      kind: 'ok',
      text: `已${enabled ? '开启' : '关闭'}${FEATURE_REGISTRY[id].title}`,
    }
  } catch (error) {
    // 失败可见：开关拨回真实状态，错误文案直说原因。
    input.checked = !enabled
    hint.value = {
      kind: 'fail',
      text: `保存失败：${error instanceof Error ? error.message : String(error)}`,
    }
  } finally {
    busyId.value = null
  }
}
</script>

<template>
  <div class="feature-sections">
    <div class="tabs" role="tablist" aria-label="视频体验分组">
      <button
        v-for="group in FEATURE_GROUPS"
        :key="group.id"
        type="button"
        class="tab"
        :class="{ active: localGroup === group.id }"
        role="tab"
        :id="`video-tab-${group.id}`"
        :aria-selected="localGroup === group.id ? 'true' : 'false'"
        :aria-controls="`video-panel-${group.id}`"
        :tabindex="localGroup === group.id ? 0 : -1"
        @click="selectGroup(group.id)"
        @keydown="onTabKeydown"
      >
        {{ group.title }}
      </button>
    </div>

    <div
      v-for="group in FEATURE_GROUPS"
      :key="group.id"
      class="tab-page"
      role="tabpanel"
      :id="`video-panel-${group.id}`"
      :aria-labelledby="`video-tab-${group.id}`"
      v-show="localGroup === group.id"
    >
      <template v-for="section in group.id === 'filter' ? filterSections : enhanceSections" :key="section.key">
        <h2 :id="`features-${section.key}-title`" class="section-label">
          {{ section.title }}
          <span>{{ section.note }}</span>
        </h2>
        <section class="panel feature-card" :aria-labelledby="`features-${section.key}-title`">
          <label
            v-for="feature in section.features"
            :key="feature.id"
            class="row switch-row"
            :for="`feature-${feature.id}`"
          >
            <span class="row-main switch-info">
              <span class="row-title switch-name">
                {{ feature.title }}
                <span class="applies-tag">{{ feature.appliesTo.join(' / ') }}</span>
                <span
                  v-if="feature.counted && (blockedToday[feature.id] ?? 0) > 0"
                  class="stat-badge"
                >今日拦截 {{ blockedToday[feature.id] }}</span>
              </span>
              <span class="row-desc switch-desc">{{ feature.description }}</span>
            </span>
            <span class="row-side">
              <span class="switch">
                <input
                  :id="`feature-${feature.id}`"
                  type="checkbox"
                  :checked="entries[feature.id]?.enabled ?? false"
                  :disabled="busyId === feature.id"
                  :aria-label="`${feature.title}开关`"
                  @change="onToggle(feature.id, $event)"
                />
                <span class="switch-track" aria-hidden="true" />
                <span class="switch-knob" aria-hidden="true" />
              </span>
            </span>
          </label>
          <!-- 视频筛选开启后展开规则面板（关闭时收起，开关与规则一体）；
               拦截明细面板常驻（有明细才知道规则拦了什么、为什么）。 -->
          <div v-if="section.key === 'rules'" class="rules-extra">
            <FilterRulesPanel v-if="entries.videoFilter?.enabled" />
            <FilterLogPanel />
          </div>
        </section>
      </template>
    </div>
    <p v-if="hint" class="section-hint" :class="hint.kind" aria-live="polite">{{ hint.text }}</p>
  </div>
</template>

<style scoped>
.feature-sections {
  display: flex;
  flex-direction: column;
  min-width: 0;
}

.tabs {
  display: flex;
  gap: 4px;
  padding: 4px;
  margin-bottom: 20px;
  width: max-content;
  max-width: 100%;
  overflow-x: auto;
  background: var(--bh-surface-inherit);
  border: 1px solid var(--bh-border-hairline);
  border-radius: 14px;
}

.tab {
  border: 0;
  background: transparent;
  border-radius: 999px;
  padding: 7px 14px;
  font-size: 12.5px;
  font-weight: 600;
  color: var(--bh-text-secondary);
  white-space: nowrap;
  cursor: pointer;
}

.tab:hover {
  color: var(--bh-text-primary);
}

.tab.active {
  background: var(--bh-surface-input);
  color: var(--bh-primary-deep);
  box-shadow: 0 2px 8px var(--bh-shadow-card);
}

.section-label {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  margin: 22px 2px 9px;
  font-size: 12px;
  font-weight: 650;
  color: var(--bh-text-secondary);
}

.section-label span {
  font-weight: 400;
  font-size: 11.5px;
  color: var(--bh-text-muted);
  text-align: right;
}

.tab-page > .section-label:first-child {
  margin-top: 6px;
}

.panel {
  background: var(--bh-surface-glass);
  border: 1px solid var(--bh-glass-border);
  border-radius: 18px;
  box-shadow: 0 10px 28px var(--bh-shadow-card);
  backdrop-filter: blur(20px);
  overflow: hidden;
}

.row {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 22px;
  padding: 15px 20px;
  border-top: 1px solid var(--bh-border-hairline);
}

.row:first-child {
  border-top: 0;
}

.switch-row {
  cursor: pointer;
}

.row-main {
  min-width: 0;
}

.row-title {
  font-size: 13.5px;
  font-weight: 600;
  color: var(--bh-text-primary);
}

.row-desc {
  font-size: 12px;
  color: var(--bh-text-secondary);
  line-height: 1.55;
  margin-top: 3px;
  max-width: 660px;
  text-wrap: pretty;
}

.row-side {
  flex: 0 0 auto;
  display: flex;
  align-items: center;
  gap: 8px;
  padding-top: 1px;
}

.switch-info {
  display: flex;
  flex-direction: column;
  gap: 3px;
}

.switch-name {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.applies-tag {
  font-size: 11px;
  font-weight: 500;
  color: var(--bh-primary);
  background: var(--bh-purple-tint);
  border-radius: 6px;
  padding: 1px 6px;
}

.stat-badge {
  font-size: 11px;
  font-weight: 600;
  color: var(--bh-success-deep);
  background: var(--bh-success-tint);
  border-radius: 6px;
  padding: 1px 6px;
}

.switch {
  position: relative;
  display: inline-block;
  width: 38px;
  height: 22px;
  flex-shrink: 0;
}

.switch input {
  position: absolute;
  inset: 0;
  margin: 0;
  opacity: 0;
  cursor: pointer;
}

.switch-track {
  position: absolute;
  inset: 0;
  border-radius: 999px;
  background: var(--bh-border-strong);
  transition: background 180ms ease;
}

.switch-knob {
  position: absolute;
  top: 2px;
  left: 2px;
  width: 18px;
  height: 18px;
  border-radius: 50%;
  background: var(--bh-surface-knob);
  box-shadow: 0 1px 3px var(--bh-shadow-knob);
  transition: transform 180ms ease;
}

.switch input:checked ~ .switch-track {
  background: linear-gradient(135deg, var(--bh-primary), var(--bh-primary-bright));
}

.switch input:checked ~ .switch-knob {
  transform: translateX(16px);
}

.switch input:focus-visible ~ .switch-track {
  outline: 2px solid var(--bh-primary);
  outline-offset: 2px;
}

.rules-extra {
  padding: 0 20px 16px;
}

.section-hint {
  margin: 12px 2px 0;
  font-size: 12px;
}

.section-hint.ok {
  color: var(--bh-success-deep);
}

.section-hint.fail {
  color: var(--bh-danger-deep);
}

@media (max-width: 900px) {
  .section-label {
    flex-direction: column;
    align-items: flex-start;
    gap: 2px;
    margin: 18px 2px 8px;
  }

  .section-label span {
    text-align: left;
  }

  .row {
    padding: 13px 14px;
    gap: 12px;
  }

  .rules-extra {
    padding: 0 14px 14px;
  }
}
</style>
