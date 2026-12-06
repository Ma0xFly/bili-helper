<script setup lang="ts">
// 总结 tab：空态（声线文案「让 AI 给你总结一下？」）→ 生成中（gen-pill 呼吸光球 + 骨架流光 +
// 停止生成）→ Markdown 正文（marked + dompurify，v-html 前清洗）+ 分段时间线（与去广告区间合并
// 打「广告」标签、点击跳播、当前播放段高亮）。总结一律手动点击触发，运行模式不影响生成时机。
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { panel, panelActions, panelActivity } from '../../../../modules/content/panel-state'
import { ui } from '../../../../modules/content/ui-state'
import { readSummaryCache, writeSummaryCache } from '../../../../modules/content/summary-cache'
import { errorInfoFrom } from '../../../../modules/shared/error'
import type { AiErrorInfo } from '../../../../modules/shared/error'
import type { SummarizeResult, SummaryProgress } from '../../../../modules/ai/port'
import {
  adSegmentLabel,
  formatPanelTimestamp,
  mergeSegmentsWithAds,
  panelErrorCopy,
  splitSummaryLead,
} from '../../../../modules/ai/panel-logic'
import type { PanelSegment } from '../../../../modules/ai/panel-logic'
import { extractCorpusCandidates } from '../../../../modules/ai/corpus-candidates'
import {
  addUserCorpusEntries,
  addUserCorpusEntry,
} from '../../../../modules/ai/rag/user-corpus'
import {
  findPanelScrollContainer,
  nearestScrollTop,
  PANEL_LOCATE_PADDING_PX,
} from '../../../../modules/content/panel-scroll'
import { renderMarkdown } from './render-markdown'

const result = ref<SummarizeResult | null>(null)
const error = ref<AiErrorInfo | null>(null)
/** 渐进进度（ADR-0031）：生成中收到的「已完成总结正文 / 已完成分段」，先渲染再等最终结果。 */
const progressive = ref<SummaryProgress | null>(null)
/** 用户主动停止时保留已生成部分（不写缓存、不进进度条），只作展示。 */
const stopped = ref(false)
let controller: AbortController | null = null
/** 本次中止是否由用户点「停止生成」触发（区分换视频销毁/超时）。 */
let stopRequested = false
/** 本实例是否持有「生成中」状态：只允许自己收束，避免换视频销毁实例时踩掉新实例的标志。 */
let ownsGeneration = false

const generating = computed(() => panelActivity.summaryStatus === 'generating')

// ---------- 缓存回显：同一视频重开直接展示上次总结，不重复调用模型（ADR-0032） ----------
/** 顶部「已缓存过」提示只短暂出现（几秒后自动消失），不占常驻界面；「重新生成」另放底部。 */
const cacheBadgeVisible = ref(false)
/** 当前展示的是否为缓存回显：决定「重新生成」入口是否出现（生成成功后回到普通结果）。 */
const cachedView = ref(false)
let cacheBadgeTimer: ReturnType<typeof setTimeout> | null = null
let cacheLoadToken = 0

function clearCacheBadge(): void {
  if (cacheBadgeTimer !== null) {
    clearTimeout(cacheBadgeTimer)
    cacheBadgeTimer = null
  }
  cacheBadgeVisible.value = false
}

function flashCacheBadge(): void {
  clearCacheBadge()
  cacheBadgeVisible.value = true
  cacheBadgeTimer = setTimeout(() => {
    cacheBadgeVisible.value = false
    cacheBadgeTimer = null
  }, 3500)
}

async function restoreCachedSummary(): Promise<void> {
  const session = panel.session
  if (session === null) return
  const token = ++cacheLoadToken
  const cached = await readSummaryCache(session.bvid, session.context.video.cid)
  if (token !== cacheLoadToken) return
  // 读缓存期间用户已手动生成/已有结果：回显让位，避免覆盖新内容。
  if (cached === null || generating.value || result.value !== null) return
  result.value = { summary: cached.summary, segments: cached.segments }
  cachedView.value = true
  flashCacheBadge()
  // 进度条章节刻度复用同一次缓存（章节缓存与本缓存分开，ADR-0030）。
  ui.summarySegments = cached.segments
}

watch(
  () => panel.session?.bvid ?? null,
  () => {
    cacheLoadToken += 1
    clearCacheBadge()
    cachedView.value = false
    if (generating.value) return
    result.value = null
    void restoreCachedSummary()
  },
  { immediate: true },
)

/** 会话未采集完成：展示骨架占位，生成按钮不可点。 */
const contextReady = computed(() => panel.session !== null)

/**
 * 显示源：最终结果优先；生成中显示已渐进到达的内容（一句话总结可能先到、分段逐段出现）。
 * 没有任何渐进内容前返回 null（模板继续显示骨架）。
 */
const displayed = computed<SummarizeResult | null>(() => {
  if (result.value !== null) return result.value
  if (!generating.value || progressive.value === null) return null
  const { summary = '', segments: partialSegments } = progressive.value
  if (summary.trim() === '' && partialSegments.length === 0) return null
  return { summary, segments: partialSegments }
})

/** 生成中已完成的段数（gen-pill 文案用）。 */
const generatedCount = computed(() => displayed.value?.segments.length ?? 0)

/** 分段时间线 = 总结 segments × 去广告 ads 合并（ui.ads 由去广告链路维护，空 = 纯分段）。 */
const segments = computed<PanelSegment[]>(() =>
  displayed.value ? mergeSegmentsWithAds(displayed.value.segments, ui.ads) : [],
)

// 非流式能力没有「流已开始」阶段：auto 下看到错误卡 = 服务器失败已回退本地、本地也失败。
const errorCopy = computed(() =>
  error.value ? panelErrorCopy(error.value, { mode: panel.mode }) : null,
)

const cleanedSummary = computed(() => (displayed.value ? renderMarkdown(displayed.value.summary) : ''))
/** 有总结正文才渲染摘要卡：渐进早期可能只收到了分段。 */
const hasSummaryText = computed(() => (displayed.value?.summary.trim() ?? '') !== '')

// ---------- 摘要折叠：默认只显示首段（一句话总结），其余走「展开全文」 ----------
const summaryParts = computed(() => splitSummaryLead(displayed.value?.summary ?? ''))
const summaryExpanded = ref(false)
const summaryHasMore = computed(() => summaryParts.value.rest !== '')
const cleanedSummaryLead = computed(() =>
  displayed.value ? renderMarkdown(summaryParts.value.lead) : '',
)

// ---------- 亮点：分组默认全展开，箭头只折叠组内要点 ----------
const collapsedGroups = ref<Set<number>>(new Set())
/** 组件根：定位按钮据此找当前段卡片（.bh-hl 与 segments 同序）。 */
const rootEl = ref<HTMLElement | null>(null)

function toggleGroup(index: number): void {
  const next = new Set(collapsedGroups.value)
  if (next.has(index)) next.delete(index)
  else next.add(index)
  collapsedGroups.value = next
}

function isGroupCollapsed(index: number): boolean {
  return collapsedGroups.value.has(index)
}

/** 要点时间码用 mm:ss（仅超长视频保留小时位），和分段标题的完整时间码区分。 */
function pointTime(seconds: number): string {
  const formatted = formatPanelTimestamp(seconds)
  return formatted.startsWith('00:') ? formatted.slice(3) : formatted
}

function seekPoint(seconds: number): void {
  panelActions.seek(seconds)
}

function isCurrent(segment: PanelSegment): boolean {
  return ui.currentTime >= segment.start && ui.currentTime < segment.end
}

/** 当前播放段下标；-1 = 没有（播放位置在所有分段之外）。 */
const currentIndex = computed(() => segments.value.findIndex((segment) => isCurrent(segment)))

/** 定位按钮只在“有亮点 + 有当前段”时出现：否则是个点了没反应的死控件。 */
const canLocate = computed(() => segments.value.length > 0 && currentIndex.value >= 0)

/**
 * 定位当前段：只滚面板、不 seek 视频（不打断播放）。
 * 目标卡与滚动容器（面板主体）都从 DOM 现取，内嵌/全屏侧栏同一套逻辑；
 * 已完整可见时 nearestScrollTop 返回原值 → 直接不动，避免无意义跳动。
 */
function locateCurrent(): void {
  const index = currentIndex.value
  const root = rootEl.value
  if (index < 0 || root === null) return
  const target = root.querySelectorAll<HTMLElement>('.bh-hl')[index]
  if (target === undefined) return
  const container = findPanelScrollContainer(target)
  if (container === null) return

  const containerRect = container.getBoundingClientRect()
  const targetRect = target.getBoundingClientRect()
  const next = nearestScrollTop({
    currentTop: container.scrollTop,
    viewportHeight: container.clientHeight,
    // 卡片内容坐标 = 相对容器可见区的 top + 当前已滚距离。
    targetTop: targetRect.top - containerRect.top + container.scrollTop,
    targetHeight: targetRect.height,
    padding: PANEL_LOCATE_PADDING_PX,
    maxScroll: container.scrollHeight - container.clientHeight,
  })
  if (next === container.scrollTop) return

  const reduceMotion =
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
  if (reduceMotion || typeof container.scrollTo !== 'function') {
    container.scrollTop = next
    return
  }
  container.scrollTo({ top: next, behavior: 'smooth' })
}

function seekSegment(segment: PanelSegment): void {
  panelActions.seek(segment.start)
}

async function generate(): Promise<void> {
  const session = panel.session
  if (!session || generating.value) return
  error.value = null
  result.value = null
  progressive.value = null
  stopped.value = false
  stopRequested = false
  cachedView.value = false
  clearCacheBadge()
  summaryExpanded.value = false
  collapsedGroups.value = new Set()
  ownsGeneration = true
  panelActivity.summaryStatus = 'generating'
  controller = new AbortController()
  const signal = controller.signal
  // 中止时要读的最后一份渐进进度：直接读 ref.value 会被 TS 控制流窄化成 never（赋值在回调里）。
  let latestProgress: SummaryProgress | null = null
  // 经函数读取，避免 TS 把「回调里赋值、外层仍按初始 null 窄化」推成 never。
  const readLatestProgress = (): SummaryProgress | null => latestProgress
  try {
    const { video, subtitles, danmaku } = session.context
    const generated = await panelActions.summarize({
      video,
      subtitles,
      danmaku,
      signal,
      // 渐进渲染：本地直连模式边收边解析回调；服务器模式不回调，仍等完整结果。
      onProgress: (progress) => {
        if (signal.aborted) return
        latestProgress = progress
        progressive.value = progress
      },
    })
    if (signal.aborted) return
    result.value = generated
    progressive.value = null
    stopRequested = false
    summaryExpanded.value = false
    collapsedGroups.value = new Set()
    // 提问复用：正文 + 分段（含要点）写进总结缓存（ADR-0030）；章节缓存只留时间线，不含正文。
    // 写失败静默——缓存是增强，缺了下次提问按无缓存处理，不影响本次展示。
    void writeSummaryCache(
      video.bvid,
      video.cid,
      generated.summary,
      generated.segments,
    ).catch(() => {})
    // 时间线镜像进共享状态：章节接线层监听它 → 持久化缓存 + 与官方看点合并上进度条。
    ui.summarySegments = generated.segments
    ownsGeneration = false
    panelActivity.summaryStatus = 'done'
  } catch (caught) {
    // 用户点停止：保留已渐进渲染出的部分作展示（不写缓存/时间线，不参与提问复用）。
    if (signal.aborted) {
      const partial = readLatestProgress()
      if (
        stopRequested &&
        partial !== null &&
        (partial.summary !== undefined || partial.segments.length > 0)
      ) {
        result.value = { summary: partial.summary ?? '', segments: partial.segments }
        stopped.value = true
      }
      stopRequested = false
      progressive.value = null
      ownsGeneration = false
      panelActivity.summaryStatus = 'idle'
      return
    }
    ownsGeneration = false
    progressive.value = null
    error.value = errorInfoFrom(caught)
    panelActivity.summaryStatus = 'idle'
  } finally {
    if (controller === null || controller.signal === signal) controller = null
  }
}

function stop(): void {
  // 停止 = abort 端口调用的 signal；已收到的渐进内容保留展示（已停止生成，不写缓存/时间线）。
  stopRequested = true
  ownsGeneration = false
  panelActivity.summaryStatus = 'idle'
  controller?.abort()
}

// ---------- 漏检补录（面板内直达词库） ----------
// 「这段是广告但没被认出来」：取当前播放位置 ±30 秒字幕切出候选信号词，
// 用户点选后批量入库（scripts 品类）——把「猜词」变成「选词」。
const corpusToolOpen = ref(false)
const corpusCandidates = ref<string[]>([])
const corpusSelected = ref<string[]>([])
const corpusBusy = ref(false)
const corpusHint = ref('')
/** 打开工具时的播放位置（入库备注用，避免确认后时间已漂走）。 */
let corpusCenterSeconds = 0

function openCorpusTool(): void {
  const session = panel.session
  if (!session) return
  corpusCenterSeconds = ui.currentTime
  const candidates = extractCorpusCandidates(
    session.context.subtitles,
    corpusCenterSeconds - 30,
    corpusCenterSeconds + 30,
  )
  corpusCandidates.value = candidates
  corpusSelected.value = []
  corpusHint.value = candidates.length === 0 ? '这一段没有可用字幕，无法提取候选词' : ''
  corpusToolOpen.value = true
}

function toggleCorpusCandidate(text: string): void {
  const index = corpusSelected.value.indexOf(text)
  if (index === -1) corpusSelected.value.push(text)
  else corpusSelected.value.splice(index, 1)
}

async function confirmCorpusEntries(): Promise<void> {
  if (corpusBusy.value || corpusSelected.value.length === 0) return
  corpusBusy.value = true
  try {
    const result = await addUserCorpusEntries({
      texts: corpusSelected.value,
      category: 'scripts',
      note: `面板漏检补录 ${panel.session?.bvid ?? ''} ${formatPanelTimestamp(corpusCenterSeconds)}`,
    })
    corpusHint.value = result.ok
      ? `已补录 ${result.added} 条，下次识别即生效${result.skipped.length > 0 ? `（跳过 ${result.skipped.length} 条）` : ''}`
      : result.reason ?? '补录失败'
    if (result.ok) corpusSelected.value = []
  } finally {
    corpusBusy.value = false
  }
}

/** 广告段对应的产品名（从去广告链路的 ui.ads 按时间重叠找）。 */
function brandWordFor(segment: PanelSegment): string {
  const ad = ui.ads.find((item) => item.start < segment.end && item.end > segment.start)
  return ad?.product_name.trim() || ''
}

async function saveBrandWord(segment: PanelSegment): Promise<void> {
  const text = brandWordFor(segment)
  if (text === '') return
  const result = await addUserCorpusEntry({
    text,
    category: 'brands-user',
    note: `面板广告段 ${panel.session?.bvid ?? ''} ${formatPanelTimestamp(segment.start)}`,
  })
  corpusHint.value = result.ok
    ? `品牌词「${text}」已入库，下次识别即生效`
    : `「${text}」入库失败：${result.reason}`
  corpusToolOpen.value = true
}

onBeforeUnmount(() => {
  // 组件因换视频被销毁：中止挂起请求、清掉缓存提示计时器；只收束自己持有的生成态，不踩新实例的标志。
  clearCacheBadge()
  controller?.abort()
  if (ownsGeneration) {
    ownsGeneration = false
    panelActivity.summaryStatus = 'idle'
  }
})
</script>

<template>
  <div ref="rootEl" class="bh-summary-tab">
    <!-- 生成中：gen-pill（呼吸光球 + 停止生成）+ 骨架流光 -->
    <div v-if="generating" class="bh-gen-pill">
      <span class="bh-gen-status">
        <span class="bh-orb-live" aria-hidden="true" />AI 生成中{{ generatedCount > 0 ? ` · 已出 ${generatedCount} 段` : '' }}
      </span>
      <button type="button" class="bh-btn-stop" @click="stop">停止生成</button>
    </div>
    <div v-if="generating && !displayed" class="bh-card" aria-hidden="true">
      <div class="bh-skeleton w92"></div>
      <div class="bh-skeleton w70"></div>
      <div class="bh-skeleton w82"></div>
      <div class="bh-skeleton w55"></div>
    </div>

    <!-- 上下文未就绪：骨架占位（资料准备中） -->
    <div v-else-if="!contextReady" class="bh-card" aria-hidden="true">
      <div class="bh-skeleton w88"></div>
      <div class="bh-skeleton w64"></div>
      <div class="bh-skeleton w72"></div>
    </div>

    <!-- 错误态：AiError kind 映射文案 + 设置入口 + 重新生成主 CTA -->
    <template v-else-if="error">
      <div class="bh-feedback error" role="alert">
        <div class="bh-feedback-body">
          <span class="bh-feedback-title">{{ errorCopy?.title }}</span>
          <span class="bh-feedback-hint">{{ errorCopy?.hint }}</span>
        </div>
        <button v-if="errorCopy?.withSettingsLink" type="button" class="bh-link" @click="panelActions.openSettings">
          去看看端点设置？
        </button>
      </div>
      <div class="bh-panel-empty">
        <button type="button" class="bh-btn-primary" @click="generate">重新生成</button>
      </div>
    </template>

    <!-- 完成/渐进态：摘要（默认只露一句话总结，展开看全文） + 亮点（分组可折叠、默认全展开）；
         生成中按已到达的分段逐条出现，完成时换成最终结果（同一套模板）。 -->
    <template v-else-if="displayed">
      <span v-if="cacheBadgeVisible" class="bh-cache-badge" role="status">已缓存过</span>
      <p v-if="stopped" class="bh-ask-hint">已停止生成，以下为已完成部分（未写入缓存和进度条）</p>
      <div v-if="hasSummaryText" class="bh-card">
        <div class="bh-summary-body">
          <!-- eslint-disable-next-line vue/no-v-html -- AI 输出经 marked + dompurify 清洗后注入 -->
          <div class="bh-markdown" v-html="summaryExpanded ? cleanedSummary : cleanedSummaryLead"></div>
        </div>
        <button
          v-if="summaryHasMore"
          type="button"
          class="bh-link bh-summary-toggle"
          :aria-expanded="summaryExpanded"
          @click="summaryExpanded = !summaryExpanded"
        >
          {{ summaryExpanded ? '收起全文' : '展开全文' }}
        </button>
      </div>
      <template v-if="segments.length > 0">
        <h3 class="bh-sum-h">
          <span>亮点</span>
          <button
            v-if="canLocate"
            type="button"
            class="bh-hl-locate"
            aria-label="定位当前段：滚动到正在播放的分段"
            @click="locateCurrent"
          >
            定位当前段
          </button>
        </h3>
        <div class="bh-hl-list">
          <section
            v-for="(segment, index) in segments"
            :key="`${segment.start}-${index}`"
            class="bh-hl"
            :class="{ current: isCurrent(segment) }"
            :style="{ animationDelay: `${Math.min(index * 40, 480)}ms` }"
          >
            <div class="bh-hl-head">
              <button
                type="button"
                class="bh-hl-time"
                :aria-label="`跳到 ${formatPanelTimestamp(segment.start)}：${segment.label}`"
                @click="seekSegment(segment)"
              >
                {{ formatPanelTimestamp(segment.start) }}
              </button>
              <span class="bh-hl-label">
                {{ segment.isAd ? adSegmentLabel(segment.label, segment.end) : segment.label }}
              </span>
              <span v-if="segment.isAd" class="bh-hl-ad">广告</span>
              <button
                v-if="(segment.points?.length ?? 0) > 0"
                type="button"
                class="bh-hl-toggle"
                :aria-expanded="!isGroupCollapsed(index)"
                :aria-label="`${isGroupCollapsed(index) ? '展开' : '收起'}「${segment.label}」的 ${segment.points?.length ?? 0} 条要点`"
                @click="toggleGroup(index)"
              >
                <span class="bh-chevron" :class="{ open: !isGroupCollapsed(index) }" aria-hidden="true" />
              </button>
            </div>
            <p v-if="segment.digest" class="bh-hl-digest">{{ segment.digest }}</p>
            <div v-if="segment.isAd && brandWordFor(segment) !== ''" class="bh-hl-actions">
              <button
                type="button"
                class="bh-hl-brand"
                :aria-label="`把 ${brandWordFor(segment)} 补录进广告词库`"
                @click="saveBrandWord(segment)"
              >
                品牌词入库
              </button>
            </div>
            <ul v-if="!isGroupCollapsed(index) && (segment.points?.length ?? 0) > 0" class="bh-hl-points">
              <li v-for="point in segment.points ?? []" :key="`${point.start}-${point.text}`">
                <button
                  type="button"
                  class="bh-point-time"
                  :aria-label="`跳到 ${formatPanelTimestamp(point.start)}`"
                  @click="seekPoint(point.start)"
                >
                  {{ pointTime(point.start) }}
                </button>
                <span class="bh-point-text">{{ point.text }}</span>
              </li>
            </ul>
          </section>
        </div>
      </template>
      <p v-if="cachedView && !generating" class="bh-regenerate-row">
        <button type="button" class="bh-link" @click="generate">重新生成</button>
      </p>
    </template>

    <!-- 空态：声线文案 + 生成按钮 -->
    <template v-else>
      <div class="bh-panel-empty">
        <span class="bh-panel-empty-glyph" aria-hidden="true" />
        <span class="bh-panel-empty-title">让 AI 给你总结一下？</span>
        <button type="button" class="bh-btn-primary" @click="generate">生成总结</button>
      </div>
    </template>

    <!-- 漏检补录工具：广告没被认出来时，从当前位置 ±30s 字幕里选词入库；
         或两拍式直接把整段标成广告（段级纠错，标记完立即生效并记住） -->
    <div v-if="contextReady && !generating" class="bh-corpus-tool">
      <div class="bh-corpus-links">
        <button type="button" class="bh-link" @click="corpusToolOpen ? (corpusToolOpen = false) : openCorpusTool()">
          {{ corpusToolOpen ? '收起漏检补录' : '有广告没被认出来？漏检补录' }}
        </button>
        <button
          v-if="!ui.marking.active"
          type="button"
          class="bh-link"
          title="点一下记起点，播到广告结束再点一下完成"
          @click="ui.actions.onStartMarkAd()"
        >
          标记整段为广告
        </button>
      </div>
      <template v-if="corpusToolOpen">
        <p v-if="corpusCandidates.length > 0" class="bh-corpus-tip">
          点选下方候选词（来自当前位置 ±30 秒字幕），选中后入库：
        </p>
        <div v-if="corpusCandidates.length > 0" class="bh-corpus-chips" role="group" aria-label="候选补录词">
          <button
            v-for="candidate in corpusCandidates"
            :key="candidate"
            type="button"
            class="bh-chip"
            :class="{ on: corpusSelected.includes(candidate) }"
            :aria-pressed="corpusSelected.includes(candidate) ? 'true' : 'false'"
            @click="toggleCorpusCandidate(candidate)"
          >
            {{ candidate }}
          </button>
        </div>
        <div v-if="corpusCandidates.length > 0" class="bh-corpus-actions">
          <button
            type="button"
            class="bh-btn-primary"
            :disabled="corpusSelected.length === 0 || corpusBusy"
            @click="confirmCorpusEntries"
          >
            {{ corpusBusy ? '入库中…' : `补录入库（${corpusSelected.length}）` }}
          </button>
        </div>
        <p v-if="corpusHint !== ''" class="bh-corpus-hint" role="status">{{ corpusHint }}</p>
      </template>
    </div>
  </div>
</template>