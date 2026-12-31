<script setup lang="ts">
// AI 助手组真实表单：对话端点、服务器开关（含回退子开关）、功能开关，
// 向量端点折叠进「高级」（默认继承对话端点，绝大多数用户不需要展开）。
// 连通性测试内联在对应端点卡片里（测试按钮贴着字段，就地出结果），不设独立体检区。
// 运行模式不暴露 local/server/auto 术语：开关关=local，开关开=server，回退勾上=auto。
// auto 的真实行为（ADR-0003）：只在回答开始输出前失败时回退本地；回答一旦开始输出，
// 中途失败是终态，不重试也不换源——界面说明、面板错误提示与 backend/resolve.ts 注释三处同口径。
// 端点读写只经 modules/settings 助手。其余分组（服务器独立页签/过滤/净化/布局/增强）仍为占位。

import { computed, nextTick, onMounted, onUnmounted, reactive, ref, shallowRef, watch } from 'vue'
import { testChatEndpoint, testEmbeddingEndpoint } from '../../modules/ai/endpoint-test'
import type { EndpointTestResult } from '../../modules/ai/endpoint-test'
import {
  endpointOriginPatterns,
  missingEndpointOrigins,
  requestEndpointOrigins,
} from '../../modules/ai/host-permissions'
import type { EndpointPermissionResult } from '../../modules/ai/host-permissions'
import { listModels } from '../../modules/ai/llm/client'
import type { ListModelsParams } from '../../modules/ai/llm/client'
import { probeServerEndpoint } from '../../modules/ai/server-probe'
import { AD_SIGNAL_CORPUS } from '../../modules/ai/rag/corpus'
import {
  USER_CORPUS_CATEGORIES,
  addUserCorpusEntries,
  addUserCorpusEntry,
  clearUserCorpus,
  exportUserCorpusMarkdown,
  readUserCorpus,
  removeUserCorpusEntry,
} from '../../modules/ai/rag/user-corpus'
import type { UserCorpusEntry } from '../../modules/ai/rag/user-corpus'
import {
  STORAGE_KEY,
  readAiSettings,
  resolveDetectEndpoint,
  resolveEmbeddingEndpoint,
  writeAiSettings,
} from '../../modules/settings'
import type { AiMode, AiSettings } from '../../modules/settings'
import { browser } from '../../modules/shared/browser'
import { formatCorpusLookupFailure } from './lookup-messages'
import { AiError } from '../../modules/shared/error'
import {
  clearAiFailures,
  readAiFailures,
  readDetectCosts,
  recordAiFailure,
} from '../../modules/ai/diagnostics-log'
import type { AiFailureEntry, DetectCostEntry } from '../../modules/ai/diagnostics-log'
import {
  applyProfile,
  deleteProfile,
  profileSettingsOf,
  readAiProfiles,
  saveProfileFromCurrent,
} from '../../modules/settings/profiles'
import type { AiProfile } from '../../modules/settings/profiles'
import {
  applyBackup,
  exportBackupText,
  parseBackup,
} from '../../modules/settings/backup'
import {
  readFeatureConfig,
  readFeatureStats,
  setFeatureEnabled,
} from '../../modules/features/config'
import type { FeatureGroupId } from '../../modules/features/config'
import { readDailyStats } from '../../modules/content/stats'
import { todayString } from '../../modules/content/logic'
import {
  CORPUS_LOOKUP_WINDOW_SECONDS,
  lookupCorpusCandidates,
} from '../../modules/ai/corpus-lookup'
import type { CorpusLookupSourceTexts } from '../../modules/ai/corpus-lookup'
import { suggestCorpusCandidates } from '../../modules/ai/corpus-suggest'
import { formatPanelTimestamp } from '../../modules/ai/panel-logic'
import { formatClockTime, formatDateTimeMinute } from '../../modules/shared/time-format'
import {
  clearAdFeedbackStats,
  emptyAdFeedbackStats,
  readAdFeedbackStats,
} from '../../modules/content/feedback-stats'
import type { AdFeedbackStats } from '../../modules/content/feedback-stats'
import FeaturesSection from './FeaturesSection.vue'
import ModelCombo from './ModelCombo.vue'

// 侧栏 5 个顶层页（概览 / 服务与方案 / AI 功能 / 视频体验 / 备份与诊断），按用户目标分组；
// 原 8 个同级页吸收进页内 tab。页面切换与页内 tab 都是本地状态，不持久化。
type OptionsPageKey = 'overview' | 'service' | 'aifeature' | 'video' | 'maintain'
type AiFeatureTab = 'ad' | 'panel' | 'corpus'
type MaintainTab = 'backup' | 'diag' | 'feedback'

const NAV_GROUPS: { label?: string; items: { key: OptionsPageKey; label: string }[] }[] = [
  { items: [{ key: 'overview', label: '概览' }] },
  {
    label: 'AI 助手',
    items: [
      { key: 'service', label: '服务与方案' },
      { key: 'aifeature', label: 'AI 功能' },
    ],
  },
  { label: '播放与页面', items: [{ key: 'video', label: '视频体验' }] },
  { label: '维护', items: [{ key: 'maintain', label: '备份与诊断' }] },
]

const AI_TABS: { key: AiFeatureTab; label: string }[] = [
  { key: 'ad', label: '去广告' },
  { key: 'panel', label: '总结与提问' },
  { key: 'corpus', label: '广告词库' },
]

const MAINTAIN_TABS: { key: MaintainTab; label: string }[] = [
  { key: 'backup', label: '备份' },
  { key: 'diag', label: '诊断' },
  { key: 'feedback', label: '纠错统计' },
]

/** 当前顶层页（驱动侧栏高亮与页内 v-show）；默认首屏是概览。 */
const active = ref<OptionsPageKey>('overview')
const aiTab = ref<AiFeatureTab>('ad')
const videoTab = ref<FeatureGroupId>('filter')
const maintainTab = ref<MaintainTab>('backup')

function openPage(page: OptionsPageKey): void {
  active.value = page
}

interface FormModel {
  apiUrl: string
  apiKey: string
  model: string
  apiFormat: 'openai' | 'anthropic'
  embedBaseUrl: string
  embedKey: string
  embedModel: string
  detectApiUrl: string
  detectApiKey: string
  detectModel: string
  detectApiFormat: 'inherit' | 'openai' | 'anthropic'
  mode: AiMode
  serverBaseUrl: string
  serverToken: string
  adSkipEnabled: boolean
  panelEnabled: boolean
  chapterMarksEnabled: boolean
}

const form = reactive<FormModel>({
  apiUrl: '',
  apiKey: '',
  model: '',
  apiFormat: 'openai',
  embedBaseUrl: '',
  embedKey: '',
  embedModel: '',
  detectApiUrl: '',
  detectApiKey: '',
  detectModel: '',
  detectApiFormat: 'inherit',
  mode: 'local',
  serverBaseUrl: '',
  serverToken: '',
  adSkipEnabled: false,
  panelEnabled: true,
  chapterMarksEnabled: true,
})

const loadError = ref('')

/** 设置表单的字段清单（与 AiSettings 同名同集合）：保存时只写有差异的字段。 */
type SettingsField = keyof AiSettings & keyof FormModel
const FORM_FIELDS: readonly SettingsField[] = [
  'apiUrl',
  'apiKey',
  'model',
  'apiFormat',
  'embedBaseUrl',
  'embedKey',
  'embedModel',
  'detectApiUrl',
  'detectApiKey',
  'detectModel',
  'detectApiFormat',
  'mode',
  'serverBaseUrl',
  'serverToken',
  'adSkipEnabled',
  'panelEnabled',
  'chapterMarksEnabled',
]

/**
 * 最近一次确认落库的设置快照：保存时只写「表单与快照的差异」，
 * 避免整表单快照覆盖另一个标签页刚保存的字段（ADR-0004 的读-合并-写语义在 UI 侧的延伸）。
 */
const savedSettings = ref<AiSettings | null>(null)

/** 存储值 → 表单（挂载回填与应用方案共用同一份搬运，避免两处漂移）。 */
function applyStoredToForm(settings: AiSettings): void {
  form.apiUrl = settings.apiUrl
  form.apiKey = settings.apiKey
  form.model = settings.model
  form.apiFormat = settings.apiFormat
  form.embedBaseUrl = settings.embedBaseUrl
  form.embedKey = settings.embedKey
  form.embedModel = settings.embedModel
  form.detectApiUrl = settings.detectApiUrl
  form.detectApiKey = settings.detectApiKey
  form.detectModel = settings.detectModel
  form.detectApiFormat = settings.detectApiFormat
  form.mode = settings.mode
  fallbackWanted.value = settings.mode === 'auto'
  form.serverBaseUrl = settings.serverBaseUrl
  form.serverToken = settings.serverToken
  form.adSkipEnabled = settings.adSkipEnabled
  form.panelEnabled = settings.panelEnabled
  form.chapterMarksEnabled = settings.chapterMarksEnabled
  savedSettings.value = { ...settings }
}

onMounted(async () => {
  try {
    applyStoredToForm(await readAiSettings())
  } catch {
    // 读取失败要给可见提示，而不是静默留下空表单。
    loadError.value = '设置加载失败，请刷新重试'
  }
  await refreshMissingOrigins()
  // 另一个标签页/方案/备份导入改了设置：把远端字段合并进草稿，不静默丢、也不覆盖正在编辑的字段。
  startStorageWatch()
  void loadProfiles()
  void loadOverview()
})

watch(active, (page) => {
  // 切页时清掉上一页的即时开关回执，避免在另一页复现旧反馈。
  settingHint.value = null
  permissionHint.value = null
  if (page === 'overview') void loadOverview()
  if (page === 'maintain') void loadFailures()
  if (page === 'overview' || page === 'service') void refreshMissingOrigins()
})

/** 页签键盘切换：←/→ 环绕、Home/End 到首尾；选中后焦点跟随（ARIA tabs 模式）。 */
function cycleTab(
  event: KeyboardEvent,
  keys: readonly string[],
  current: string,
  apply: (next: string) => void,
  idPrefix: string,
): void {
  const index = keys.indexOf(current)
  let nextIndex = index
  if (event.key === 'ArrowRight') nextIndex = (index + 1) % keys.length
  else if (event.key === 'ArrowLeft') nextIndex = (index - 1 + keys.length) % keys.length
  else if (event.key === 'Home') nextIndex = 0
  else if (event.key === 'End') nextIndex = keys.length - 1
  else return
  event.preventDefault()
  const next = keys[nextIndex]
  if (next === undefined) return
  apply(next)
  void nextTick(() => {
    const element = document.getElementById(`${idPrefix}${next}`)
    if (element instanceof HTMLElement) element.focus()
  })
}

const AI_TAB_KEYS = AI_TABS.map((tab) => tab.key)
const MAINTAIN_TAB_KEYS = MAINTAIN_TABS.map((tab) => tab.key)

function onAiTabKeydown(event: KeyboardEvent): void {
  cycleTab(
    event,
    AI_TAB_KEYS,
    aiTab.value,
    (next) => {
      aiTab.value = next as AiFeatureTab
    },
    'aifeature-tab-',
  )
}

function onMaintainTabKeydown(event: KeyboardEvent): void {
  cycleTab(
    event,
    MAINTAIN_TAB_KEYS,
    maintainTab.value,
    (next) => {
      maintainTab.value = next as MaintainTab
    },
    'maintain-tab-',
  )
}

function formPatch(): Partial<AiSettings> {
  const saved = savedSettings.value
  const patch: Record<string, unknown> = {}
  for (const field of FORM_FIELDS) {
    const next = form[field]
    if (saved !== null && saved[field] === next) continue
    patch[field] = next
  }
  return patch as Partial<AiSettings>
}

/**
 * 远端设置合并：只回填「远端确实变了、且本地没有未保存草稿」的字段。
 * 本地改过但没保存的字段保持用户输入，下一次保存会把差异一起写回（本地优先不静默丢）。
 */
function applyRemoteSettings(remote: AiSettings): void {
  const previous = savedSettings.value
  savedSettings.value = { ...remote }
  if (previous === null) return
  let modeMerged = false
  for (const field of FORM_FIELDS) {
    if (remote[field] === previous[field]) continue
    if (form[field] !== previous[field]) continue
    ;(form as unknown as Record<SettingsField, unknown>)[field] = remote[field]
    if (field === 'mode') modeMerged = true
  }
  if (modeMerged) fallbackWanted.value = remote.mode === 'auto'
}

let stopStorageWatch: (() => void) | undefined

function startStorageWatch(): void {
  const listener = (changes: Record<string, unknown>, areaName: string): void => {
    if (areaName !== 'sync' || !(STORAGE_KEY in changes)) return
    // onChanged 的 newValue 形状不可信（可能被其它扩展/脚本写坏）：回读归一化后的设置再合并。
    void readAiSettings()
      .then(applyRemoteSettings)
      .catch(() => undefined)
  }
  try {
    browser.storage.onChanged.addListener(
      listener as Parameters<typeof browser.storage.onChanged.addListener>[0],
    )
    stopStorageWatch = () =>
      browser.storage.onChanged.removeListener(
        listener as Parameters<typeof browser.storage.onChanged.addListener>[0],
      )
  } catch {
    // 极端环境没有 onChanged：退化为只写差异，仍能避免整表单覆盖。
    stopStorageWatch = undefined
  }
}

// 运行模式的开关化表达：底层仍是 local/server/auto 三态，界面只问两个是非题。
// fallbackWanted 记住「要回退」的意愿，服务器开关来回切时不丢这个选择。
const fallbackWanted = ref(false)

const useServer = computed({
  get: () => form.mode !== 'local',
  set: (on: boolean) => {
    form.mode = on ? (fallbackWanted.value ? 'auto' : 'server') : 'local'
  },
})

const useFallback = computed({
  get: () => fallbackWanted.value,
  set: (on: boolean) => {
    fallbackWanted.value = on
    if (form.mode !== 'local') form.mode = on ? 'auto' : 'server'
  },
})

/** 本机直连端点在纯 server 模式下用不到，给一句说明而不是整块藏起来（切回即用）。 */
const localEndpointsInUse = computed(() => form.mode !== 'server')

/** 端点是否可用（页头摘要的琥珀色提醒依据）：地址与模型都填了才算。 */
const endpointReady = computed(() => form.apiUrl.trim() !== '' && form.model.trim() !== '')

/** 运行模式的用户语言（界面不暴露 local/server/auto 术语）。 */
const modeLabel = computed(() => {
  if (form.mode === 'local') return '浏览器直连'
  return form.mode === 'auto' ? '服务器转发 · 开始前失败回退' : '服务器转发'
})

const settingHint = ref<Feedback | null>(null)

/**
 * 三个总开关即时生效：勾选即写 storage（内容脚本按 storage.onChanged 立即响应），
 * 不再要求"改完记得去点保存"——开关是状态、端点是表单，写入时机本就不同。
 */
async function toggleSetting(
  key: 'adSkipEnabled' | 'panelEnabled' | 'chapterMarksEnabled',
  value: boolean,
): Promise<void> {
  form[key] = value
  settingHint.value = null
  try {
    savedSettings.value = await writeAiSettings({ [key]: value } as Partial<AiSettings>)
    settingHint.value = { kind: 'ok', text: '已生效' }
  } catch {
    form[key] = !value // 写失败回拨，不留"界面开着但没生效"的假象
    settingHint.value = { kind: 'fail', text: '写入失败，请重试' }
  }
}

// 向量端点默认折叠：留空即继承对话端点，展开才有输入框（高级用户才需要拆分）。
const advancedOpen = ref(false)

// 向量端点读侧解析：空字段继承对话端点（与 settings 模块同语义，仅展示、不回写）。
const resolvedEmbed = computed(() => resolveEmbeddingEndpoint(form))

const embedBaseInherits = computed(() => form.embedBaseUrl.trim() === '')
const embedKeyInherits = computed(() => form.embedKey.trim() === '')
const embedModelInherits = computed(() => form.embedModel.trim() === '')

const embedBaseHint = computed(() =>
  resolvedEmbed.value.baseUrl ? `继承：${resolvedEmbed.value.baseUrl}` : '继承：尚未配置对话端点',
)
const embedKeyHint = computed(() =>
  resolvedEmbed.value.apiKey ? '继承：对话端点的 API Key' : '继承：尚未配置对话端点',
)
const embedModelHint = computed(() =>
  resolvedEmbed.value.model ? `继承：${resolvedEmbed.value.model}` : '继承：尚未配置对话端点',
)

// 去广告专用端点（省 token）：默认折叠，留空继承对话端点。定界是约束很强的结构化任务，
// 便宜模型（flash 档）够用；这里只影响去广告，总结/提问仍走对话端点。
const detectOpen = ref(false)
// 服务器转发也在「高级」折叠里（开关未开时默认收起，标题行显示当前状态）。
const serverOpen = ref(false)
const resolvedDetect = computed(() => resolveDetectEndpoint(form))
const detectBaseInherits = computed(() => form.detectApiUrl.trim() === '')
const detectKeyInherits = computed(() => form.detectApiKey.trim() === '')
const detectModelInherits = computed(() => form.detectModel.trim() === '')
const detectBaseHint = computed(() =>
  resolvedDetect.value.baseUrl && detectBaseInherits.value
    ? `继承：${resolvedDetect.value.baseUrl}`
    : detectBaseInherits.value
      ? '继承：尚未配置对话端点'
      : '',
)
const detectModelHint = computed(() =>
  resolvedDetect.value.model && detectModelInherits.value
    ? `继承：${resolvedDetect.value.model}`
    : detectModelInherits.value
      ? '继承：尚未配置对话端点'
      : '',
)
const detectKeyHint = computed(() =>
  detectKeyInherits.value && resolvedDetect.value.apiKey ? '继承：对话端点的 API Key' : '',
)

const FETCH_MODELS_HINT =
  '拉不到模型列表：该端点可能不提供列表接口（如火山方舟 Coding 这类专用网关），直接手动输入模型名即可'

const chatModelOptions = ref<string[]>([])
const embedModelOptions = ref<string[]>([])
const chatModelsLoading = ref(false)
const embedModelsLoading = ref(false)
const chatModelsHint = ref('')
const embedModelsHint = ref('')

type ModelListFetchResult =
  | { ok: true; models: string[] }
  | { ok: false; hint: string; error?: unknown }

/**
 * 拉取模型列表的共同流程：权限门禁 → 请求 → 失败后复查权限。
 * 权限被拒时不发请求；返回结果供调用方更新选项/提示并按需记诊断日志。
 */
async function fetchModelListWithPermissions(
  params: ListModelsParams,
): Promise<ModelListFetchResult> {
  const permissionError = permissionErrorText(await ensureEndpointPermissions([params.baseUrl]))
  if (permissionError !== null) {
    return { ok: false, hint: `拉取失败 · ${permissionError}` }
  }
  try {
    return { ok: true, models: await listModels(params) }
  } catch (error) {
    // 拉取失败不阻塞：退回手动输入（组合框保持可输入）。
    const missingText = await permissionFailureFor([params.baseUrl])
    return {
      ok: false,
      hint: missingText === null ? FETCH_MODELS_HINT : `拉取失败 · ${missingText}`,
      error,
    }
  }
}

async function fetchChatModels(): Promise<void> {
  chatModelsLoading.value = true
  chatModelsHint.value = ''
  try {
    const result = await fetchModelListWithPermissions({
      baseUrl: form.apiUrl,
      apiKey: form.apiKey,
      format: form.apiFormat,
    })
    if (result.ok) {
      chatModelOptions.value = result.models
    } else {
      chatModelsHint.value = result.hint
      recordFetchFailure('模型列表', result.error)
    }
  } finally {
    chatModelsLoading.value = false
  }
}

async function fetchEmbedModels(): Promise<void> {
  embedModelsLoading.value = true
  embedModelsHint.value = ''
  const endpoint = resolveEmbeddingEndpoint(form)
  try {
    const result = await fetchModelListWithPermissions({
      baseUrl: endpoint.baseUrl,
      apiKey: endpoint.apiKey,
    })
    if (result.ok) {
      embedModelOptions.value = result.models
    } else {
      embedModelsHint.value = result.hint
      recordFetchFailure('模型列表', result.error)
    }
  } finally {
    embedModelsLoading.value = false
  }
}

/** 拉取类失败落诊断日志（含原始响应摘录），设置页「诊断记录」直接可看。 */
function recordFetchFailure(feature: '模型列表', error: unknown): void {
  if (!(error instanceof AiError)) return
  void recordAiFailure({
    time: Date.now(),
    feature,
    kind: error.kind,
    message: error.message,
    ...(error.rawResponse === undefined ? {} : { rawExcerpt: error.rawResponse }),
    ...(form.apiUrl.trim() === '' ? {} : { endpoint: form.apiUrl }),
  }).then(loadFailures)
}

// ---------- 诊断控制台（终端形式） ----------
// 总结/提问/去广告/连通测试失败自动落档；这里以终端样式展示。
// 展开（或点击终端本体）即刷新，展开期间每 5 秒自动刷新——失败发生时打开就能看到。
const failures = ref<AiFailureEntry[]>([])
const costs = ref<DetectCostEntry[]>([])
const consoleOpen = ref(false)
let consoleTimer: number | undefined

async function loadFailures(): Promise<void> {
  try {
    failures.value = await readAiFailures()
  } catch {
    failures.value = []
  }
  try {
    costs.value = await readDetectCosts()
  } catch {
    costs.value = []
  }
}

function toggleConsole(): void {
  consoleOpen.value = !consoleOpen.value
  if (consoleTimer !== undefined) {
    window.clearInterval(consoleTimer)
    consoleTimer = undefined
  }
  if (consoleOpen.value) {
    void loadFailures()
    consoleTimer = window.setInterval(() => void loadFailures(), 5000)
  }
}

onUnmounted(() => {
  if (consoleTimer !== undefined) window.clearInterval(consoleTimer)
  stopStorageWatch?.()
  stopStorageWatch = undefined
})

async function onClearFailures(): Promise<void> {
  await clearAiFailures()
  failures.value = []
}

function failureTimeText(entry: AiFailureEntry): string {
  return formatClockTime(entry.time)
}

/** 开销行的路径译名：终端里看代码词比看中文标签更快对上日志。 */
function costPathText(path: string): string {
  const known: Record<string, string> = {
    cache: '缓存命中(0 token)',
    consensus: '双源强一致(免LLM)',
    llm: 'LLM定界',
    fulltext: '全文兜底',
    retrieval: '极速匹配',
    none: '无命中',
  }
  return known[path] ?? path
}

function costTimeText(entry: DetectCostEntry): string {
  return formatClockTime(entry.time)
}

/** 开销合计：最近 N 次检测的 token 总量与零成本占比（缓存/双源/无命中）。 */
const costSummary = computed(() => {
  const total = costs.value.length
  if (total === 0) return null
  const input = costs.value.reduce((sum, item) => sum + (item.inputTokens ?? 0), 0)
  const output = costs.value.reduce((sum, item) => sum + (item.outputTokens ?? 0), 0)
  const free = costs.value.filter((item) => item.llmCalls === 0).length
  return `最近 ${total} 次：输入 ${input.toLocaleString()} / 输出 ${output.toLocaleString()} token，${free} 次零成本（${Math.round((free / total) * 100)}%）`
})

type Feedback = { kind: 'ok' | 'warn' | 'fail'; text: string }

// ---------- 站点访问权限检测与恢复 ----------
// Chrome 会收回扩展的 host permissions，此后所有 AI fetch 被浏览器拦截；
// 在内容区顶部提示并提供一键恢复（request 必须在点击手势里同步发起）。
const missingOrigins = ref<string[]>([])
const restoringPermissions = ref(false)
// 只取 ok/fail 两态：权限提示没有「黄灯」语义，别为不存在的状态留分支。
type PermissionHint = { kind: 'ok' | 'fail'; text: string }
const permissionHint = ref<PermissionHint | null>(null)

const HOST_PERMISSION_GUIDE =
  'chrome://extensions → 本扩展 → 详情 → 站点访问权限选「在所有网站上」'

/**
 * 缺站点访问权限的唯一文案入口：点击时被拒与网络失败后复查都走这里，
 * 保证两处都给出同一个恢复入口（顶部 banner 按钮 + chrome://extensions 手动兜底）。
 */
function sitePermissionRequiredText(error?: string): string {
  const detail = error === undefined || error === '' ? '' : `（${error}）`
  return `站点访问权限未授予${detail}：请点页面顶部「恢复访问权限」重试，或在 ${HOST_PERMISSION_GUIDE} 手动开启`
}

async function refreshMissingOrigins(): Promise<void> {
  missingOrigins.value = await missingEndpointOrigins([
    form.apiUrl,
    form.embedBaseUrl,
    form.detectApiUrl,
    form.serverBaseUrl,
  ])
}

function restorePermissions(): void {
  if (missingOrigins.value.length === 0 || restoringPermissions.value) return
  const origins = [...missingOrigins.value]
  permissionHint.value = null
  restoringPermissions.value = true
  // 必须在点击手势内同步发起 permissions.request：先拿到 Promise，再做任何 await。
  const pending = requestEndpointOrigins(origins)
  void (async () => {
    try {
      const result = await pending
      permissionHint.value = result.granted
        ? { kind: 'ok', text: '已恢复访问权限' }
        : { kind: 'fail', text: sitePermissionRequiredText(result.error) }
      await refreshMissingOrigins()
    } catch {
      permissionHint.value = { kind: 'fail', text: sitePermissionRequiredText() }
    } finally {
      restoringPermissions.value = false
    }
  })()
}

/**
 * 端点操作前的权限门禁（点击测试连接/拉取模型前调用）。
 * 已刷新的 missingOrigins 命中时同步进入 requestEndpointOrigins，保住用户点击手势；
 * 其余情况（包括挂载后才被收回、或刚改过的端点）实时查 contains 兜底。
 */
async function ensureEndpointPermissions(
  urls: string[],
): Promise<EndpointPermissionResult> {
  const patterns = endpointOriginPatterns(urls)
  const knownMissing = patterns.filter((pattern) => missingOrigins.value.includes(pattern))
  if (knownMissing.length > 0) {
    // 必须先同步调用 requestEndpointOrigins（内部同步调 permissions.request），再做任何 await。
    const pending = requestEndpointOrigins(knownMissing)
    const result = await pending
    await refreshMissingOrigins()
    return result
  }
  // 权限可能在挂载检查之后才被收回（或端点是刚改的）：实时查一次 contains 兜底，
  // 缺权限时仍会请求（此时可能已离开点击手势，被拒绝时由 result.error 给出恢复指引）。
  const missing = await missingEndpointOrigins(urls)
  if (missing.length === 0) return { granted: true }
  const result = await requestEndpointOrigins(missing)
  await refreshMissingOrigins()
  return result
}

/** 门禁结果的文案形态：未授予时返回权限修复文案，已授予返回 null。 */
function permissionErrorText(permission: EndpointPermissionResult): string | null {
  return permission.granted ? null : sitePermissionRequiredText(permission.error)
}

/** 网络类失败后复查：权限缺失时返回修复文案，并把缺失项补进顶部 banner。 */
async function permissionFailureFor(urls: string[]): Promise<string | null> {
  const missing = await missingEndpointOrigins(urls)
  if (missing.length === 0) return null
  // 权限可能在挂载检查之后才被收回：不更新 missingOrigins 的话，文案指向的 banner 不会出现。
  missingOrigins.value = [...new Set([...missingOrigins.value, ...missing])]
  return sitePermissionRequiredText()
}

/** 探测失败后复查权限：缺权限时返回权限修复文案，否则沿用原失败原因。 */
async function permissionRecheckedReason(urls: string[], reason: string): Promise<string> {
  return (await permissionFailureFor(urls)) ?? reason
}

// ---------- 服务商预设（开源客户端惯例）：一键填地址，模型输入给推荐占位 ----------
// 模型名只作 placeholder 提示（迭代快，不自动写入表单）；拉取模型按钮随时拿真实列表。
const CHAT_PRESETS: { name: string; url: string; model?: string }[] = [
  { name: 'DeepSeek', url: 'https://api.deepseek.com/v1', model: 'deepseek-chat' },
  { name: '硅基流动 SiliconFlow', url: 'https://api.siliconflow.cn/v1', model: 'deepseek-ai/DeepSeek-V3' },
  { name: 'Kimi（月之暗面）', url: 'https://api.moonshot.cn/v1', model: 'kimi-k2-0711-preview' },
  { name: '通义千问（兼容模式）', url: 'https://dashscope.aliyuncs.com/compatible-mode/v1', model: 'qwen-plus' },
  { name: '智谱 GLM', url: 'https://open.bigmodel.cn/api/paas/v4', model: 'glm-4.5-air' },
  { name: '火山方舟（豆包）', url: 'https://ark.cn-beijing.volces.com/api/v3', model: 'doubao-seed-1-6-flash' },
  { name: 'Ollama（本机）', url: 'http://localhost:11434/v1', model: 'qwen3:8b' },
  { name: 'LM Studio（本机）', url: 'http://localhost:1234/v1' },
]

const chatPresetName = computed(
  () => CHAT_PRESETS.find((preset) => preset.url === form.apiUrl)?.name ?? 'custom',
)
const chatModelPlaceholder = computed(
  () => CHAT_PRESETS.find((preset) => preset.url === form.apiUrl)?.model ?? 'gpt-4o-mini',
)

function applyChatPreset(event: Event): void {
  const name = (event.target as HTMLSelectElement).value
  const preset = CHAT_PRESETS.find((item) => item.name === name)
  if (preset) form.apiUrl = preset.url
}

/** 自增运行号：内联测试共用一个计数器，迟到的旧结果不得覆盖新状态。 */
let diagnosticsRunId = 0

// ---------- 内联连通性测试（贴着对应端点配置，测的就是眼前这套表单值） ----------
// 每个目标一份独立状态：按钮就在字段后面，结果就地显示；测试用表单当前值而非已存值
// （改了地址没保存也测新地址）。运行号守卫：迟到结果不得覆盖新一轮的状态。
interface InlineTestState {
  running: boolean
  result: Feedback | null
}
function newTestState(): InlineTestState {
  return { running: false, result: null }
}
const chatTest = reactive(newTestState())
const embedTest = reactive(newTestState())
const detectTest = reactive(newTestState())
const serverTest = reactive(newTestState())

function asFeedback(result: EndpointTestResult): Feedback {
  if (result.ok) return { kind: 'ok', text: `连接成功 · ${result.model} 响应 ${result.ms}ms` }
  return { kind: 'fail', text: `连接失败 · ${result.reason}` }
}

/**
 * 端点连通测试共同流程：权限门禁 → 探测 → 网络类失败后复查权限（可能挂载后才被收回）。
 * 权限被拒时返回不带 failure 的失败结果，调用方不会把它记入诊断日志。
 */
async function runEndpointProbe(
  urls: string[],
  probe: () => Promise<EndpointTestResult>,
): Promise<EndpointTestResult> {
  const permissionError = permissionErrorText(await ensureEndpointPermissions(urls))
  if (permissionError !== null) return { ok: false, reason: permissionError }
  const result = await probe()
  if (result.ok || result.failure?.kind !== 'network') return result
  return { ...result, reason: await permissionRecheckedReason(urls, result.reason) }
}

async function runInlineTest(
  state: InlineTestState,
  probe: () => Promise<Feedback>,
): Promise<void> {
  const runId = (diagnosticsRunId += 1)
  state.running = true
  state.result = null
  try {
    const feedback = await probe()
    if (runId === diagnosticsRunId) state.result = feedback
  } finally {
    if (runId === diagnosticsRunId) state.running = false
  }
}

async function testChatInline(): Promise<void> {
  if (form.apiUrl.trim() === '' || form.model.trim() === '') {
    chatTest.result = { kind: 'fail', text: '请先填写 Base URL 和模型，再测试连接' }
    return
  }
  await runInlineTest(chatTest, async () => {
    const result = await runEndpointProbe([form.apiUrl], () =>
      testChatEndpoint({
        baseUrl: form.apiUrl,
        model: form.model,
        apiKey: form.apiKey,
        format: form.apiFormat,
      }),
    )
    recordTestFailure(result, form.apiUrl, form.model)
    return asFeedback(result)
  })
}

/** 连通测试失败落诊断日志（终端控制台直接可看）；成功不记，避免噪音。 */
function recordTestFailure(
  result: EndpointTestResult,
  endpoint: string,
  model: string,
): void {
  if (result.ok || result.failure === undefined) return
  void recordAiFailure({
    time: Date.now(),
    feature: '连通测试',
    kind: result.failure.kind,
    message: result.failure.message,
    ...(result.failure.rawResponse === undefined ? {} : { rawExcerpt: result.failure.rawResponse }),
    ...(endpoint.trim() === '' ? {} : { endpoint }),
    ...(model.trim() === '' ? {} : { model }),
  }).then(loadFailures)
}

async function testEmbedInline(): Promise<void> {
  const endpoint = resolveEmbeddingEndpoint(form)
  if (endpoint.baseUrl.trim() === '' || endpoint.model.trim() === '') {
    embedTest.result = { kind: 'fail', text: '请先填写（或继承对话端点的）Base URL 与嵌入模型' }
    return
  }
  await runInlineTest(embedTest, async () => {
    const result = await runEndpointProbe([endpoint.baseUrl], () =>
      testEmbeddingEndpoint({
        baseUrl: endpoint.baseUrl,
        model: endpoint.model,
        apiKey: endpoint.apiKey,
      }),
    )
    recordTestFailure(result, endpoint.baseUrl, endpoint.model)
    return asFeedback(result)
  })
}

async function testDetectInline(): Promise<void> {
  const endpoint = resolveDetectEndpoint(form)
  if (endpoint.baseUrl.trim() === '' || endpoint.model.trim() === '') {
    detectTest.result = { kind: 'fail', text: '请先填写（或继承对话端点的）Base URL 与模型' }
    return
  }
  await runInlineTest(detectTest, async () => {
    const result = await runEndpointProbe([endpoint.baseUrl], () => testChatEndpoint(endpoint))
    recordTestFailure(result, endpoint.baseUrl, endpoint.model)
    return asFeedback(result)
  })
}

async function testServerInline(): Promise<void> {
  if (form.serverBaseUrl.trim() === '') {
    serverTest.result = { kind: 'fail', text: '请先填写 Server Base URL' }
    return
  }
  await runInlineTest(serverTest, async () => {
    const permissionError = permissionErrorText(await ensureEndpointPermissions([form.serverBaseUrl]))
    if (permissionError !== null) {
      return { kind: 'fail', text: `连接失败 · ${permissionError}` }
    }
    const probe = await probeServerEndpoint({ baseUrl: form.serverBaseUrl, token: form.serverToken })
    if (probe.ok && probe.healthSupported) {
      return { kind: 'ok', text: `连接成功 · 响应 ${probe.ms}ms` }
    }
    if (probe.ok) return { kind: 'warn', text: '服务器可达，但未提供体检接口（不影响转发）' }
    return {
      kind: 'fail',
      text: `连接失败 · ${await permissionRecheckedReason([form.serverBaseUrl], probe.reason)}`,
    }
  })
}

let saveTimer: number | undefined
const saveHint = ref('')

async function save(): Promise<void> {
  const patch = formPatch()
  let savedOk = false
  try {
    if (Object.keys(patch).length === 0) {
      saveHint.value = '没有需要保存的修改'
    } else {
      // 只写差异：另一个标签页同时改其它字段时，各自的部分写不会互相覆盖。
      savedSettings.value = await writeAiSettings(patch)
      saveHint.value = '已保存'
    }
    savedOk = true
  } catch {
    // 写入失败要有明确提示而不是静默吞掉。
    saveHint.value = '保存失败，请重试'
  }
  if (savedOk) await refreshMissingOrigins()
  if (saveTimer !== undefined) window.clearTimeout(saveTimer)
  saveTimer = window.setTimeout(() => {
    saveHint.value = ''
    saveTimer = undefined
  }, 2000)
}

// ---------- 配置方案（同一张表两种用途：编辑当前配置 / 新建方案）----------
// 「新建方案」不另开一张表：点一下把「对话端点」这张表清空，填完直接存成命名方案。
// 建方案期间这张表是草稿——底部主按钮变成「存为方案」，只写方案不写主设置；
// 取消或存完就把表格原样恢复，正在用的配置一个字节都不动。
const profiles = ref<AiProfile[]>([])
const selectedProfileId = ref('')
/** 方案列表卡的反馈（应用 / 删除的结果）。 */
const profileHint = ref<Feedback | null>(null)
/** 是否处于「新建方案」模式：这张表此刻是草稿，不是正在用的配置。 */
const creatingProfile = ref(false)
/** 方案名（只在新建模式下出现）。 */
const profileName = ref('')
/** 新建方案区的反馈（校验失败 / 存好 / 取消）。 */
const draftHint = ref<Feedback | null>(null)
/** 服务页共用保存条的反馈：草稿校验/存好、方案应用/删除结果都在这里可见（不重复渲染）。 */
const actionsFeedback = computed<Feedback | null>(() => {
  if (creatingProfile.value) return draftHint.value
  return profileHint.value ?? draftHint.value
})
/** 方案名与已有方案重名：提示会覆盖，避免以为存成了两个。 */
const overwritesExisting = computed(
  () => profiles.value.some((profile) => profile.name === profileName.value.trim()),
)
type ProfileDraftField =
  | 'apiUrl'
  | 'apiKey'
  | 'model'
  | 'apiFormat'
  | 'embedBaseUrl'
  | 'embedKey'
  | 'embedModel'
  | 'detectApiUrl'
  | 'detectApiKey'
  | 'detectModel'
  | 'detectApiFormat'
  | 'mode'
  | 'serverBaseUrl'
  | 'serverToken'

/** 草稿前快照：14 个连接相关字段 + 回退意愿（运行模式的 auto/server 由它参与决定）。 */
type ProfileDraftBackup = Pick<FormModel, ProfileDraftField> & { fallbackWanted: boolean }

/**
 * 进入新建模式前的表格内容：取消/存完后原样写回，不丢用户正在改的配置。
 * 草稿期间向量端点、运行模式、服务器与去广告端点仍可编辑（前面清空的只有对话端点表），
 * 这些字段也要备份，否则草稿改动会在取消/存完后残留回主表单。
 * 总开关等其它页的即时开关直接写存储，不受建方案影响，不在备份内。
 */
const profileDraftBackup = ref<ProfileDraftBackup | null>(null)

async function loadProfiles(): Promise<void> {
  profiles.value = await readAiProfiles()
}

/** 备份当前表格并清空「对话端点」这几项，进入新建方案模式。 */
function startProfileDraft(): void {
  if (creatingProfile.value) return
  // 新草稿开始：清掉旧的方案操作反馈，避免取消草稿时被旧提示盖住。
  profileHint.value = null
  profileDraftBackup.value = {
    apiUrl: form.apiUrl,
    apiKey: form.apiKey,
    model: form.model,
    apiFormat: form.apiFormat,
    embedBaseUrl: form.embedBaseUrl,
    embedKey: form.embedKey,
    embedModel: form.embedModel,
    detectApiUrl: form.detectApiUrl,
    detectApiKey: form.detectApiKey,
    detectModel: form.detectModel,
    detectApiFormat: form.detectApiFormat,
    mode: form.mode,
    serverBaseUrl: form.serverBaseUrl,
    serverToken: form.serverToken,
    fallbackWanted: fallbackWanted.value,
  }
  form.apiUrl = ''
  form.apiKey = ''
  form.model = ''
  form.apiFormat = 'openai'
  // 旧端点拉到的模型列表对新端点无意义，一并清掉免得照着旧名单选。
  chatModelOptions.value = []
  chatModelsHint.value = ''
  chatTest.result = null
  profileName.value = ''
  creatingProfile.value = true
  draftHint.value = null
}

/** 退出新建模式：把备份原样写回表格（取消与存完都走这里）。 */
function restoreProfileDraft(): void {
  const backup = profileDraftBackup.value
  if (backup) {
    form.apiUrl = backup.apiUrl
    form.apiKey = backup.apiKey
    form.model = backup.model
    form.apiFormat = backup.apiFormat
    form.embedBaseUrl = backup.embedBaseUrl
    form.embedKey = backup.embedKey
    form.embedModel = backup.embedModel
    form.detectApiUrl = backup.detectApiUrl
    form.detectApiKey = backup.detectApiKey
    form.detectModel = backup.detectModel
    form.detectApiFormat = backup.detectApiFormat
    form.mode = backup.mode
    form.serverBaseUrl = backup.serverBaseUrl
    form.serverToken = backup.serverToken
    fallbackWanted.value = backup.fallbackWanted
  }
  profileDraftBackup.value = null
  creatingProfile.value = false
  profileName.value = ''
}

function cancelProfileDraft(): void {
  restoreProfileDraft()
  draftHint.value = { kind: 'warn', text: '已取消新建，正在用的配置原样保留' }
}

// ---------- 概览（状态 hero / 今日数字 / 最近运行情况 / 快捷入口） ----------
interface OverviewStats {
  skippedSegments: number
  savedSeconds: number
  blockedToday: number
}

const overviewStats = reactive<OverviewStats>({
  skippedSegments: 0,
  savedSeconds: 0,
  blockedToday: 0,
})
const pageDarkEnabled = ref(false)
const pageDarkBusy = ref(false)

const savedMinutes = computed(() => Math.floor(overviewStats.savedSeconds / 60))
const savedSecondsRemainder = computed(() => Math.floor(overviewStats.savedSeconds % 60))

/** 向量端点是否单独配过（否则继承对话端点）。 */
const embedUsesOwn = computed(
  () =>
    form.embedBaseUrl.trim() !== '' ||
    form.embedKey.trim() !== '' ||
    form.embedModel.trim() !== '',
)

/** 概览页头的唯一状态 badge（服务页另有端点状态 badge，其它页不重复放 chips）。 */
const overviewBadge = computed<{ kind: 'ok' | 'warn'; text: string }>(() => {
  if (!endpointReady.value) return { kind: 'warn', text: '端点未配置' }
  if (form.adSkipEnabled) return { kind: 'ok', text: '运行正常' }
  return { kind: 'ok', text: '端点已配置' }
})

const heroTitle = computed(() => {
  if (form.adSkipEnabled && endpointReady.value) return '已开启，正在后台识别恰饭段'
  if (form.adSkipEnabled) return '已开启，但还没配置对话端点'
  if (endpointReady.value) return '已关闭，打开开关即可自动跳过恰饭段'
  return '未开启，先在「服务与方案」配置端点'
})

/**
 * 最近一次检测开销聚合（最近 N 次模型 / 缓存 / 无字幕或无信号跳过 / 零广告调用）。
 * path='none' 同时覆盖「无字幕」「未配置端点」「无弱信号未做全文兜底」，不能笼统写成无字幕。
 */
const recentRunSummary = computed(() => {
  const list = costs.value
  if (list.length === 0) return null
  const modelCalls = list.filter((item) => item.llmCalls > 0).length
  const cacheHits = list.filter((item) => item.path === 'cache').length
  const skipped = list.filter((item) => item.path === 'none').length
  const zeroAdModelCalls = list.filter((item) => item.llmCalls > 0 && item.ads === 0).length
  return { total: list.length, modelCalls, cacheHits, skipped, zeroAdModelCalls }
})

async function loadOverview(): Promise<void> {
  try {
    const daily = await readDailyStats()
    if (daily !== null && daily.date === todayString()) {
      overviewStats.skippedSegments = daily.skippedKeys.length
      overviewStats.savedSeconds = daily.savedSeconds
    } else {
      overviewStats.skippedSegments = 0
      overviewStats.savedSeconds = 0
    }
  } catch {
    overviewStats.skippedSegments = 0
    overviewStats.savedSeconds = 0
  }
  try {
    const stats = await readFeatureStats()
    overviewStats.blockedToday = Object.values(stats).reduce(
      (sum, entry) => sum + (entry?.totalBlocked ?? 0),
      0,
    )
  } catch {
    overviewStats.blockedToday = 0
  }
  try {
    pageDarkEnabled.value = (await readFeatureConfig('pageDarkFollow')).enabled
  } catch {
    // 读失败保留上一次已知状态；开关操作会再给可见错误。
  }
}

/** 概览「页面深色跟随浏览器」走功能存储（与视频体验-功能增强里同一个开关）。 */
async function onTogglePageDark(event: Event): Promise<void> {
  const input = event.target as HTMLInputElement
  const enabled = input.checked
  pageDarkBusy.value = true
  settingHint.value = null
  try {
    const entry = await setFeatureEnabled('pageDarkFollow', enabled)
    pageDarkEnabled.value = entry.enabled
    settingHint.value = {
      kind: 'ok',
      text: `已${entry.enabled ? '开启' : '关闭'}页面深色跟随浏览器`,
    }
  } catch (error) {
    input.checked = !enabled
    pageDarkEnabled.value = !enabled
    settingHint.value = {
      kind: 'fail',
      text: `保存失败：${error instanceof Error ? error.message : String(error)}`,
    }
  } finally {
    pageDarkBusy.value = false
  }
}

function openDetectEndpoints(): void {
  advancedOpen.value = true
  detectOpen.value = true
  active.value = 'service'
}

function openDiagnostics(): void {
  maintainTab.value = 'diag'
  active.value = 'maintain'
}

function openCorpus(): void {
  aiTab.value = 'corpus'
  active.value = 'aifeature'
}

function openFilterTab(): void {
  videoTab.value = 'filter'
  active.value = 'video'
}

/**
 * 存为方案：快照取当前表单的 10 个方案字段（含草稿期间在「服务与方案-高级」改的
 * 向量端点与运行模式/服务器）；去广告专用端点不属于方案，随后与其他字段一起恢复草稿前值。
 */
async function saveProfileAsDraft(): Promise<void> {
  const name = profileName.value.trim()
  if (name === '') {
    draftHint.value = { kind: 'fail', text: '先给方案起个名字' }
    return
  }
  if (form.apiUrl.trim() === '') {
    draftHint.value = { kind: 'fail', text: '填一个 Base URL：方案应用后就是拿它去请求' }
    return
  }
  if (form.model.trim() === '') {
    draftHint.value = { kind: 'fail', text: '填一个模型名：端点有了还得指明用哪个模型' }
    return
  }
  try {
    profiles.value = await saveProfileFromCurrent(name, profileSettingsOf({ ...form }))
    const saved = profiles.value.find((profile) => profile.name === name)
    if (saved) selectedProfileId.value = saved.id
    restoreProfileDraft()
    profileHint.value = { kind: 'ok', text: `方案「${name}」已保存` }
  } catch (error) {
    draftHint.value = {
      kind: 'fail',
      text: error instanceof Error ? error.message : '保存失败，请重试',
    }
  }
}

async function onApplyProfile(): Promise<void> {
  if (selectedProfileId.value === '') return
  try {
    // 正在新建方案时先退回普通模式：这张表的草稿内容让位给要应用的方案，
    // 否则草稿备份还攥着旧值，之后一按「取消」就会把应用的方案覆盖回去。
    if (creatingProfile.value) restoreProfileDraft()
    // 应用即写入存储（主设置已更新），表单同步搬运，无需再点保存。
    applyStoredToForm(await applyProfile(selectedProfileId.value))
    await refreshMissingOrigins()
    profileHint.value = { kind: 'ok', text: '方案已应用并保存' }
  } catch (error) {
    profileHint.value = {
      kind: 'fail',
      text: error instanceof Error ? error.message : '应用失败，请重试',
    }
  }
}

async function onDeleteProfile(): Promise<void> {
  if (selectedProfileId.value === '') return
  try {
    profiles.value = await deleteProfile(selectedProfileId.value)
    selectedProfileId.value = profiles.value[0]?.id ?? ''
    profileHint.value = { kind: 'ok', text: '方案已删除' }
  } catch {
    profileHint.value = { kind: 'fail', text: '删除失败，请重试' }
  }
}

// ---------- 广告词库（用户层补录）----------
// 低频功能，收在设置页而不是播放器：漏检时用户自己最清楚关键词是什么，手动补一条即可。
// 补录即时生效——词条进入生效语料 → 语料哈希变 → 向量缓存自动重算，无需手动清缓存。
const builtinCorpusCount = AD_SIGNAL_CORPUS.length
const userEntries = ref<UserCorpusEntry[]>([])
const corpusText = ref('')
const corpusCategory = ref<string>(USER_CORPUS_CATEGORIES[0] ?? 'scripts')
const corpusNote = ref('')
const corpusAdding = ref(false)
const corpusHint = ref<Feedback | null>(null)
const corpusPatch = ref('')
const corpusCategories = USER_CORPUS_CATEGORIES

async function loadUserCorpus(): Promise<void> {
  userEntries.value = await readUserCorpus()
}

/**
 * 补录词条是否真的会参与识别：识别跑在端上（local）才生效。
 * server/auto 模式下检索发生在服务端，用的是服务端自己的词库——这时候不能承诺「即生效」，
 * 得说清楚补录只在浏览器直连时管用，并指向「导出 patch 交服务端合入」这条路。
 */
const corpusTakesEffect = computed(() => form.mode === 'local')

async function addCorpusEntry(): Promise<void> {
  // Enter 连按不受按钮 disabled 约束：这里再挡一道，避免同一 tick 触发两次写入。
  if (corpusAdding.value) return
  const text = corpusText.value.trim()
  corpusAdding.value = true
  corpusHint.value = null
  try {
    const result = await addUserCorpusEntry({
      text,
      category: corpusCategory.value,
      note: corpusNote.value,
    })
    if (!result.ok) {
      corpusHint.value = { kind: 'fail', text: result.reason }
      return
    }
    // 回读真实存储态而不是用返回值渲染：并发写入下返回值可能只是当次快照。
    await loadUserCorpus()
    corpusText.value = ''
    corpusNote.value = ''
    // 词条变了，已生成的导出 patch 立即过期（避免用户复制走旧内容）。
    corpusPatch.value = ''
    corpusHint.value = {
      kind: corpusTakesEffect.value ? 'ok' : 'warn',
      text: corpusTakesEffect.value
        ? `已补录「${text}」，下次识别即生效`
        : `已补录「${text}」，但当前识别走服务器：只在浏览器直连时生效，要交给服务器请用「导出入库 patch」`,
    }
  } finally {
    corpusAdding.value = false
  }
}

// ---------- 批量粘贴补录 ----------
const corpusBatchOpen = ref(false)
const corpusBatchText = ref('')
const corpusBatchBusy = ref(false)

async function addCorpusBatch(): Promise<void> {
  if (corpusBatchBusy.value) return
  const texts = corpusBatchText.value
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '')
  if (texts.length === 0) {
    corpusHint.value = { kind: 'fail', text: '先在文本框里贴词条（一行一个）' }
    return
  }
  corpusBatchBusy.value = true
  corpusHint.value = null
  try {
    const result = await addUserCorpusEntries({
      texts,
      category: corpusCategory.value,
      note: corpusNote.value,
    })
    if (!result.ok) {
      corpusHint.value = { kind: 'fail', text: result.reason ?? '批量补录失败' }
      return
    }
    await loadUserCorpus()
    const skippedNote =
      result.skipped.length > 0
        ? `，跳过 ${result.skipped.length} 条（${result.skipped.slice(0, 2).map((item) => `${item.text}：${item.reason}`).join('；')}${result.skipped.length > 2 ? ' 等' : ''}）`
        : ''
    corpusHint.value = {
      kind: corpusTakesEffect.value ? 'ok' : 'warn',
      text: `已批量补录 ${result.added} 条${skippedNote}`,
    }
    corpusBatchText.value = ''
    corpusPatch.value = ''
  } finally {
    corpusBatchBusy.value = false
  }
}

// ---------- 按 BV 号 + 时间点提取候选词 ----------
// 手动补录的辅助入口：没记住词、只想起来「某个视频某分钟在恰饭」时，
// 抓该时间点前后 30 秒的字幕/弹幕切候选词；勾选确认才写用户层，取消/失败词库不变。
// 采集与候选口径全部复用面板漏检补录的既有模块（modules/ai/corpus-lookup）。
const lookupOpen = ref(false)
const lookupBvid = ref('')
const lookupTime = ref('')
const lookupBusy = ref(false)
const lookupModelBusy = ref(false)
const lookupCandidates = ref<string[]>([])
const lookupSelected = ref<string[]>([])
const lookupHint = ref<Feedback | null>(null)
/** 最近一次成功提取的窗口上下文；模型兜底与「逐条勾选入库」都复用它。 */
const lookupContext = shallowRef<{
  bvid: string
  title: string
  start: number
  end: number
  sourceTexts: CorpusLookupSourceTexts
} | null>(null)

const lookupHasSourceTexts = computed(() => {
  const context = lookupContext.value
  return (
    context !== null &&
    (context.sourceTexts.subtitles.length > 0 || context.sourceTexts.danmaku.length > 0)
  )
})

function resetLookupTool(): void {
  lookupCandidates.value = []
  lookupSelected.value = []
  lookupHint.value = null
  lookupContext.value = null
  lookupModelBusy.value = false
}

function toggleLookupTool(): void {
  lookupOpen.value = !lookupOpen.value
  if (!lookupOpen.value) resetLookupTool()
}

function toggleLookupCandidate(text: string): void {
  const index = lookupSelected.value.indexOf(text)
  if (index >= 0) lookupSelected.value = lookupSelected.value.filter((item) => item !== text)
  else lookupSelected.value = [...lookupSelected.value, text]
}

async function runLookup(): Promise<void> {
  if (lookupBusy.value) return
  lookupBusy.value = true
  lookupHint.value = null
  lookupCandidates.value = []
  lookupSelected.value = []
  lookupContext.value = null
  try {
    const result = await lookupCorpusCandidates({
      bvid: lookupBvid.value,
      timePoint: lookupTime.value,
    })
    if (!result.ok) {
      lookupHint.value = { kind: 'fail', text: formatCorpusLookupFailure(result) }
      return
    }
    lookupContext.value = {
      bvid: result.bvid,
      title: result.title,
      start: result.start,
      end: result.end,
      sourceTexts: result.sourceTexts,
    }
    lookupCandidates.value = result.candidates
    lookupHint.value =
      result.candidates.length > 0
        ? {
            kind: 'ok',
            text: `窗口 ${formatPanelTimestamp(result.start)}–${formatPanelTimestamp(result.end)} 提取到 ${result.candidates.length} 个候选词，逐条勾选后才入库`,
          }
        : {
            kind: 'warn',
            text: `窗口 ${formatPanelTimestamp(result.start)}–${formatPanelTimestamp(result.end)} 里有字幕/弹幕，但词表口径没有提取到候选词；可点「用模型提取」再试一次（一次模型调用），或换个时间点。`,
          }
  } finally {
    lookupBusy.value = false
  }
}

/** 词表提不出候选时才调模型：一次显式点击 = 一次 token 花费，失败不影响词库。 */
async function runModelLookup(): Promise<void> {
  if (lookupModelBusy.value || lookupContext.value === null) return
  lookupModelBusy.value = true
  lookupHint.value = null
  const context = lookupContext.value
  if (context === null) return
  try {
    const result = await suggestCorpusCandidates({
      bvid: context.bvid,
      title: context.title,
      start: context.start,
      end: context.end,
      subtitles: context.sourceTexts.subtitles,
      danmaku: context.sourceTexts.danmaku,
    })
    if (!result.ok) {
      lookupHint.value = { kind: 'fail', text: result.reason }
      return
    }
    lookupCandidates.value = result.candidates
    lookupSelected.value = []
    lookupHint.value = {
      kind: 'ok',
      text: `模型给出 ${result.candidates.length} 个候选词，逐条勾选后才入库`,
    }
  } finally {
    lookupModelBusy.value = false
  }
}

/** 只有勾选过的候选词才写入用户层：确认动作是「逐条」的，不做全量一键入库。 */
async function confirmLookupEntries(): Promise<void> {
  const context = lookupContext.value
  if (lookupBusy.value || context === null || lookupSelected.value.length === 0) return
  lookupBusy.value = true
  lookupHint.value = null
  const selected = [...lookupSelected.value]
  try {
    const result = await addUserCorpusEntries({
      texts: selected,
      category: corpusCategory.value,
      note: `BV 号补录 ${context.bvid} ${formatPanelTimestamp(context.start)}–${formatPanelTimestamp(context.end)}`,
    })
    if (!result.ok) {
      // 逐条原因必须透出（如词库已满/超长/内置重复），否则「确认后没反应」最伤信任。
      const skipped = result.skipped[0]
      lookupHint.value = {
        kind: 'fail',
        text: `${result.reason ?? '补录失败'}${skipped === undefined ? '' : `（${skipped.text}：${skipped.reason}）`}`,
      }
      return
    }
    // 回读真实存储态，而不是用返回值渲染列表。
    await loadUserCorpus()
    corpusPatch.value = ''
    lookupCandidates.value = lookupCandidates.value.filter((text) => !selected.includes(text))
    lookupSelected.value = []
    const skippedNote =
      result.skipped.length > 0 ? `，跳过 ${result.skipped.length} 条（${result.skipped[0]?.reason ?? ''}）` : ''
    lookupHint.value = { kind: 'ok', text: `已补录 ${result.added} 条${skippedNote}` }
  } finally {
    lookupBusy.value = false
  }
}

async function removeCorpusEntry(text: string): Promise<void> {
  corpusHint.value = null
  try {
    userEntries.value = await removeUserCorpusEntry(text)
    corpusPatch.value = ''
    corpusHint.value = { kind: 'ok', text: `已删除「${text}」` }
  } catch {
    // 写失败必须露出来：列表没变却说「已删除」会让用户以为生效了。
    corpusHint.value = { kind: 'fail', text: '删除失败，请重试' }
  }
}

async function clearCorpusEntries(): Promise<void> {
  corpusHint.value = null
  try {
    userEntries.value = await clearUserCorpus()
    corpusPatch.value = ''
    corpusHint.value = { kind: 'ok', text: '已清空你补录的词条' }
  } catch {
    corpusHint.value = { kind: 'fail', text: '清空失败，请重试' }
  }
}

async function exportCorpus(): Promise<void> {
  corpusHint.value = null
  const patch = exportUserCorpusMarkdown(userEntries.value)
  if (patch === '') {
    corpusHint.value = { kind: 'fail', text: '还没有补录的词条可导出' }
    return
  }
  corpusPatch.value = patch
  try {
    await navigator.clipboard.writeText(patch)
    corpusHint.value = { kind: 'ok', text: '已复制到剪贴板（也可在下方文本框手动全选复制）' }
  } catch {
    // 剪贴板不可用不是错误：文本框已经摆在那里，手动复制同样能完成入库。
    corpusHint.value = { kind: 'warn', text: '已生成 patch，请在下方文本框手动全选复制' }
  }
}

// ---------- 配置备份（导出 / 导入）----------
// 一键带走：AI 端点与方案、功能开关与八维规则、补录词库（误判反馈只读统计，不随备份迁移）。
// 密钥默认打码（空串 = 导入时保留本机现有 Key），勾选后才随文件明文导出。
const backupIncludeSecrets = ref(false)
const backupText = ref('')
const backupBusy = ref(false)
const backupHint = ref<Feedback | null>(null)

async function onExportBackup(): Promise<void> {
  backupBusy.value = true
  backupHint.value = null
  try {
    const text = await exportBackupText({ withSecrets: backupIncludeSecrets.value })
    backupText.value = text
    try {
      await navigator.clipboard.writeText(text)
      backupHint.value = {
        kind: backupIncludeSecrets.value ? 'warn' : 'ok',
        text: backupIncludeSecrets.value
          ? '已导出并复制：文件含明文密钥，请妥善保管'
          : '已导出并复制到剪贴板（密钥已打码，可放心共享）',
      }
    } catch {
      backupHint.value = { kind: 'warn', text: '已生成备份，请在下方文本框手动复制保存' }
    }
  } catch (error) {
    backupHint.value = {
      kind: 'fail',
      text: `导出失败：${error instanceof Error ? error.message : String(error)}`,
    }
  } finally {
    backupBusy.value = false
  }
}

async function onImportBackup(): Promise<void> {
  const text = backupText.value.trim()
  if (text === '') {
    backupHint.value = { kind: 'fail', text: '先把备份内容粘贴到文本框（或选择一个备份文件）' }
    return
  }
  backupBusy.value = true
  backupHint.value = null
  try {
    const summary = await applyBackup(parseBackup(text))
    applyStoredToForm(await readAiSettings())
    await Promise.all([loadUserCorpus(), loadProfiles(), refreshMissingOrigins()])
    const skippedNote =
      summary.skipped.length > 0 ? `；跳过 ${summary.skipped.length} 项（${summary.skipped.join('；')}）` : ''
    backupHint.value =
      summary.applied.length > 0
        ? { kind: 'ok', text: `已导入：${summary.applied.join('、')}${skippedNote}` }
        : { kind: 'warn', text: `备份里没有可导入的内容${skippedNote}` }
  } catch (error) {
    backupHint.value = {
      kind: 'fail',
      text: `导入失败：${error instanceof Error ? error.message : String(error)}`,
    }
  } finally {
    backupBusy.value = false
  }
}

/** 选择备份文件 → 读进文本框（同一文件可重复选择：读完即清 input 值）。 */
function onBackupFile(event: Event): void {
  const input = event.target as HTMLInputElement
  const file = input.files?.[0]
  if (!file) return
  const reader = new FileReader()
  reader.onload = () => {
    backupText.value = String(reader.result ?? '')
    backupHint.value = { kind: 'ok', text: `已读取「${file.name}」，点「导入」应用` }
  }
  reader.onerror = () => {
    backupHint.value = { kind: 'fail', text: '文件读取失败' }
  }
  reader.readAsText(file)
  input.value = ''
}

// ---------- 误判纠错只读统计 ----------
// 只读投影本机 ad-feedback 存储：不改检测写入侧、不新增 storage key（因此天然不进配置备份）。
// 清空只删反馈键；失败必须红字提示，不能假装已清空。
const feedbackStats = ref<AdFeedbackStats>(emptyAdFeedbackStats())
const feedbackHint = ref<Feedback | null>(null)
const feedbackClearBusy = ref(false)

async function loadFeedbackStats(): Promise<void> {
  feedbackStats.value = await readAdFeedbackStats()
}

function feedbackKindLabel(item: AdFeedbackStats['recent'][number]): string {
  return item.kind === 'notAds' ? '不是广告' : '漏检补标'
}

function feedbackTimeText(updatedAt: number): string {
  return formatDateTimeMinute(updatedAt)
}

async function onClearFeedbackStats(): Promise<void> {
  if (feedbackClearBusy.value) return
  feedbackClearBusy.value = true
  feedbackHint.value = null
  try {
    await clearAdFeedbackStats()
    await loadFeedbackStats()
    feedbackHint.value = { kind: 'ok', text: '已清空本机纠错记录' }
  } catch {
    feedbackHint.value = { kind: 'fail', text: '清空失败，请重试' }
  } finally {
    feedbackClearBusy.value = false
  }
}

onMounted(loadUserCorpus)
onMounted(loadFailures)
onMounted(loadFeedbackStats)
</script>

<template>
  <div class="options-shell">
    <aside class="sidebar">
      <div class="brand">
        <div class="logo" aria-hidden="true">b</div>
        <div>
          <div class="brand-name">B站智能助手</div>
          <div class="brand-sub">设置</div>
        </div>
      </div>
      <nav class="nav-list" aria-label="设置导航">
        <div v-for="(group, groupIndex) in NAV_GROUPS" :key="groupIndex" class="nav-group">
          <span v-if="group.label" class="sidebar-section">{{ group.label }}</span>
          <button
            v-for="item in group.items"
            :key="item.key"
            type="button"
            class="sidebar-item"
            :class="{ active: active === item.key }"
            :aria-current="active === item.key ? 'page' : undefined"
            @click="openPage(item.key)"
          >
            <svg
              v-if="item.key === 'overview'"
              aria-hidden="true"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="1.8"
              stroke-linecap="round"
            >
              <rect x="3" y="3" width="7" height="7" rx="1.6" />
              <rect x="14" y="3" width="7" height="7" rx="1.6" />
              <rect x="3" y="14" width="7" height="7" rx="1.6" />
              <rect x="14" y="14" width="7" height="7" rx="1.6" />
            </svg>
            <svg
              v-else-if="item.key === 'service'"
              aria-hidden="true"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="1.8"
              stroke-linecap="round"
            >
              <path d="M12 3v4M12 17v4M3 12h4M17 12h4M5.6 5.6l2.8 2.8M15.6 15.6l2.8 2.8M18.4 5.6l-2.8 2.8M8.4 15.6l-2.8 2.8" />
              <circle cx="12" cy="12" r="3" />
            </svg>
            <svg
              v-else-if="item.key === 'aifeature'"
              aria-hidden="true"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="1.8"
              stroke-linecap="round"
            >
              <path d="M12 3l1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8L12 3z" />
              <path d="M19 16l.7 2.3L22 19l-2.3.7L19 22l-.7-2.3L16 19l2.3-.7L19 16z" />
            </svg>
            <svg
              v-else-if="item.key === 'video'"
              aria-hidden="true"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="1.8"
              stroke-linecap="round"
            >
              <rect x="3" y="4" width="18" height="14" rx="2.5" />
              <path d="M8 21h8M12 18v3M10 8.5l4 2.5-4 2.5z" />
            </svg>
            <svg
              v-else
              aria-hidden="true"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="1.8"
              stroke-linecap="round"
            >
              <path d="M12 3l7 3v5c0 4.2-2.8 7.4-7 9-4.2-1.6-7-4.8-7-9V6l7-3z" />
              <path d="M9 12l2 2 4-4" />
            </svg>
            {{ item.label }}
          </button>
        </div>
      </nav>
      <div class="sidebar-foot">配置只保存在本机浏览器</div>
    </aside>

    <main class="content">
      <section
        v-if="missingOrigins.length > 0"
        class="permission-banner"
        role="alert"
        aria-labelledby="permission-banner-title"
      >
        <div class="permission-banner-main">
          <h2 id="permission-banner-title" class="permission-banner-title">
            浏览器收回了本扩展的站点访问权限，AI 请求会被拦截
          </h2>
          <p class="permission-banner-desc">
            当前端点的站点访问权限未授予。点「恢复访问权限」一键恢复；也可在 chrome://extensions → 本扩展 → 详情 → 站点访问权限选「在所有网站上」手动恢复。
          </p>
          <div class="permission-patterns" aria-label="缺失的站点访问权限">
            <code v-for="pattern in missingOrigins" :key="pattern" class="permission-pattern">{{ pattern }}</code>
          </div>
        </div>
        <button
          type="button"
          class="primary permission-restore"
          :disabled="restoringPermissions"
          @click="restorePermissions"
        >
          {{ restoringPermissions ? '恢复中…' : '恢复访问权限' }}
        </button>
      </section>
      <div
        v-if="permissionHint"
        class="feedback permission-feedback"
        :class="permissionHint.kind"
        aria-live="polite"
      >
        <span class="badge" aria-hidden="true">
          {{ permissionHint.kind === 'ok' ? '✓' : '✕' }}
        </span>
        <span>{{ permissionHint.text }}</span>
      </div>
      <!-- ================= 概览 ================= -->
      <section v-show="active === 'overview'" class="page" aria-label="概览">
        <header class="page-head">
          <div>
            <h1>概览</h1>
            <p class="page-sub">管理 AI 服务、功能开关与页面体验。改动分为「即时生效」与「保存生效」两类，下面会标清楚。</p>
          </div>
          <span class="head-badge" :class="overviewBadge.kind">
            <span class="dot" aria-hidden="true"></span>{{ overviewBadge.text }}
          </span>
        </header>
        <p v-if="loadError" class="load-error" role="alert">{{ loadError }}</p>

        <div class="hero">
          <div class="hero-main">
            <div class="hero-kicker">AI 去广告</div>
            <h2>{{ heroTitle }}</h2>
            <p>检测在观看约 15 秒后自动开始，识别到广告段前 3 秒弹出提示条，倒计时结束自动跳过。</p>
            <div class="hero-meta">
              <span class="pill" :class="endpointReady ? 'ok' : 'warn'">
                {{ endpointReady ? '对话端点已配置' : '对话端点未配置' }}
              </span>
              <span class="pill">{{ modeLabel }}</span>
              <span class="pill">{{ embedUsesOwn ? '向量端点已单独配置' : '向量端点继承对话端点' }}</span>
              <span class="pill">自动跳过置信度 ≥ 0.7</span>
            </div>
          </div>
          <div class="hero-stats">
            <div class="stat">
              <div class="stat-num">{{ overviewStats.skippedSegments }}<small> 段</small></div>
              <div class="stat-label">今日跳过</div>
            </div>
            <div class="stat">
              <div v-if="overviewStats.savedSeconds > 0" class="stat-num">
                <template v-if="savedMinutes > 0">{{ savedMinutes }}<small> 分 </small></template>{{ savedSecondsRemainder }}<small> 秒</small>
              </div>
              <div v-else class="stat-num">—</div>
              <div class="stat-label">省下时间</div>
            </div>
            <div class="stat">
              <div class="stat-num">{{ overviewStats.blockedToday }}<small> 条</small></div>
              <div class="stat-label">今日拦截</div>
            </div>
          </div>
        </div>

        <h2 class="section-label">核心开关 <span>即时生效，无需保存</span></h2>
        <div class="panel">
          <label class="row switch-row" for="overview-ad-skip">
            <span class="row-main switch-info">
              <span class="row-title switch-name">AI 去广告</span>
              <span class="row-desc switch-desc">识别视频里的恰饭 / 带货片段并自动跳过；popup 里的快开关只对当前页临时生效。</span>
            </span>
            <span class="row-side">
              <span class="switch">
                <input
                  id="overview-ad-skip"
                  :checked="form.adSkipEnabled"
                  type="checkbox"
                  aria-label="AI 去广告总开关"
                  @change="toggleSetting('adSkipEnabled', ($event.target as HTMLInputElement).checked)"
                />
                <span class="switch-track" aria-hidden="true" />
                <span class="switch-knob" aria-hidden="true" />
              </span>
            </span>
          </label>
          <label class="row switch-row" for="overview-panel">
            <span class="row-main switch-info">
              <span class="row-title switch-name">AI 总结与提问面板</span>
              <span class="row-desc switch-desc">在视频页右侧显示「总结 / 提问」面板。关闭后不再显示，视频页其余功能不受影响。</span>
            </span>
            <span class="row-side">
              <span class="switch">
                <input
                  id="overview-panel"
                  :checked="form.panelEnabled"
                  type="checkbox"
                  aria-label="AI 面板显示总开关"
                  @change="toggleSetting('panelEnabled', ($event.target as HTMLInputElement).checked)"
                />
                <span class="switch-track" aria-hidden="true" />
                <span class="switch-knob" aria-hidden="true" />
              </span>
            </span>
          </label>
          <label class="row switch-row" for="overview-chapter">
            <span class="row-main switch-info">
              <span class="row-title switch-name">进度条章节标记</span>
              <span class="row-desc switch-desc">官方看点免费上条；生成过总结的视频叠加 AI 分段时间线。零 token 开销。</span>
            </span>
            <span class="row-side">
              <span class="switch">
                <input
                  id="overview-chapter"
                  :checked="form.chapterMarksEnabled"
                  type="checkbox"
                  aria-label="进度条章节标记总开关"
                  @change="toggleSetting('chapterMarksEnabled', ($event.target as HTMLInputElement).checked)"
                />
                <span class="switch-track" aria-hidden="true" />
                <span class="switch-knob" aria-hidden="true" />
              </span>
            </span>
          </label>
          <label class="row switch-row" for="overview-page-dark">
            <span class="row-main switch-info">
              <span class="row-title switch-name">页面深色跟随浏览器</span>
              <span class="row-desc switch-desc">浏览器切深色时打开 B 站官方深色主题；只写官方开关位，不自绘配色。</span>
            </span>
            <span class="row-side">
              <span class="switch">
                <input
                  id="overview-page-dark"
                  :checked="pageDarkEnabled"
                  type="checkbox"
                  :disabled="pageDarkBusy"
                  aria-label="页面深色跟随浏览器总开关"
                  @change="onTogglePageDark"
                />
                <span class="switch-track" aria-hidden="true" />
                <span class="switch-knob" aria-hidden="true" />
              </span>
            </span>
          </label>
        </div>
        <div v-if="active === 'overview' && settingHint" class="feedback" :class="settingHint.kind" aria-live="polite">
          <span class="badge" aria-hidden="true">{{ settingHint.kind === 'ok' ? '✓' : '✕' }}</span>
          <span>{{ settingHint.text }}</span>
        </div>

        <div class="grid-2 overview-grid">
          <div>
            <h2 class="section-label">最近运行情况</h2>
            <div class="panel pad">
              <template v-if="recentRunSummary">
                <div class="panel-title">去广告检测：最近 {{ recentRunSummary.total }} 次</div>
                <p class="row-desc overview-run-desc">
                  {{ recentRunSummary.modelCalls }} 次调用模型 · {{ recentRunSummary.cacheHits }} 次命中缓存 · {{ recentRunSummary.skipped }} 次无字幕/无信号跳过；{{ recentRunSummary.zeroAdModelCalls }} 次模型调用确认无广告。
                </p>
              </template>
              <template v-else>
                <div class="panel-title">还没有检测记录</div>
                <p class="row-desc overview-run-desc">看完约 15 秒后会自动开始检测；无字幕或未配置端点时会跳过。失败与开销会出现在诊断里。</p>
              </template>
              <button type="button" class="ghost small" @click="openDiagnostics">查看诊断</button>
            </div>
          </div>
          <div>
            <h2 class="section-label">快捷入口</h2>
            <div class="panel">
              <button type="button" class="shortcut" @click="openPage('service')">
                <span>
                  <span class="shortcut-title">端点与配置方案</span>
                  <span class="shortcut-desc">换模型、切换多套连接配置</span>
                </span>
                <span class="arrow" aria-hidden="true">›</span>
              </button>
              <button type="button" class="shortcut" @click="openCorpus">
                <span>
                  <span class="shortcut-title">广告词库</span>
                  <span class="shortcut-desc">共收录 {{ builtinCorpusCount + userEntries.length }} 条 · 支持导出 Markdown</span>
                </span>
                <span class="arrow" aria-hidden="true">›</span>
              </button>
              <button type="button" class="shortcut" @click="openFilterTab">
                <span>
                  <span class="shortcut-title">视频过滤规则</span>
                  <span class="shortcut-desc">今日拦截 {{ overviewStats.blockedToday }} 条 · 八维度规则</span>
                </span>
                <span class="arrow" aria-hidden="true">›</span>
              </button>
            </div>
          </div>
        </div>
      </section>

      <!-- ================= 服务与方案 ================= -->
      <section v-show="active === 'service'" class="page" aria-label="服务与方案">
        <header class="page-head">
          <div>
            <h1>服务与方案</h1>
            <p class="page-sub">配置 AI 端点与转发方式，或把多套连接存成命名方案一键切换。方案只含连接字段，不含功能开关。</p>
          </div>
          <span class="head-badge" :class="endpointReady ? 'ok' : 'warn'">
            <span class="dot" aria-hidden="true"></span>{{ endpointReady ? '端点已配置' : '端点未配置' }}
          </span>
        </header>
        <p v-if="loadError" class="load-error" role="alert">{{ loadError }}</p>

        <h2 class="section-label">
          当前连接
          <span>{{ creatingProfile ? '正在新建方案（草稿）' : '本页改动需点保存' }}</span>
        </h2>
        <section
          class="panel pad chat-endpoint-card"
          :class="{ 'is-draft': creatingProfile }"
          aria-labelledby="chat-endpoint-title"
        >
          <h2 id="chat-endpoint-title" class="panel-title">对话端点（总结 / 提问）</h2>
          <p class="panel-note">
            总结 / 提问必须有对话端点；只配向量端点时去广告自动走「极速匹配」（纯检索定界，精度略低、零对话开销）。
          </p>
          <p v-if="!localEndpointsInUse" class="panel-note">
            当前全部请求走服务器转发，这里的端点不会被使用；开启「服务器失败时回退」或关掉服务器开关即恢复直连。
          </p>
          <div class="form-grid">
            <div class="field">
              <label for="chat-preset">服务商预设</label>
              <select id="chat-preset" :value="chatPresetName" aria-label="服务商预设" @change="applyChatPreset">
                <option value="custom">自定义（手动填写）</option>
                <option v-for="preset in CHAT_PRESETS" :key="preset.name" :value="preset.name">
                  {{ preset.name }}
                </option>
              </select>
              <span class="field-hint">
                选中即填入对应地址，模型可点「拉取模型」取真实列表。请求经扩展后台发起，
                不受页面跨域（CORS）限制；但会走系统代理——本地代理工具（如 Clash）
                需放行端点域名，被拦时可在代理里配直连规则或改走「服务器转发」。
              </span>
            </div>
            <div class="field">
              <label for="chat-format">API 协议</label>
              <select id="chat-format" v-model="form.apiFormat" aria-label="API 协议">
                <option value="openai">OpenAI 兼容（chat/completions）</option>
                <option value="anthropic">Anthropic Messages（messages）</option>
              </select>
              <span class="field-hint">
                Claude 官方 API 与部分中转/网关（如火山方舟 Coding 端点
                https://ark.cn-beijing.volces.com/api/coding）走 Anthropic 协议。地址带不带 /v1
                都可以，两种拼法会自动尝试。只影响浏览器直连；服务器转发由服务端自身配置决定。
              </span>
            </div>
            <label class="field wide">
              <span class="field-label">Base URL</span>
              <input v-model.trim="form.apiUrl" type="url" placeholder="https://api.openai.com/v1" />
            </label>
            <label class="field">
              <span class="field-label">API Key</span>
              <input v-model="form.apiKey" type="password" placeholder="sk-…" autocomplete="off" />
            </label>
            <div class="field">
              <span class="field-label">模型</span>
              <div class="combo-row">
                <ModelCombo
                  v-model="form.model"
                  :options="chatModelOptions"
                  :loading="chatModelsLoading"
                  :placeholder="chatModelPlaceholder"
                  label="对话模型"
                />
                <button
                  type="button"
                  class="ghost"
                  :disabled="chatModelsLoading"
                  @click="fetchChatModels"
                >
                  {{ chatModelsLoading ? '拉取中…' : '拉取模型' }}
                </button>
              </div>
              <span v-if="chatModelsHint" class="field-hint">{{ chatModelsHint }}</span>
            </div>
            <div class="field">
              <span class="field-label">连通性</span>
              <div class="input-row">
                <button
                  type="button"
                  class="ghost"
                  :disabled="chatTest.running"
                  aria-label="测试对话端点"
                  @click="testChatInline"
                >
                  {{ chatTest.running ? '测试中…' : '测试连接' }}
                </button>
                <div
                  v-if="chatTest.result"
                  class="feedback inline-feedback"
                  :class="chatTest.result.kind"
                  aria-live="polite"
                >
                  <span class="badge" aria-hidden="true">
                    {{ chatTest.result.kind === 'ok' ? '✓' : chatTest.result.kind === 'warn' ? '!' : '✕' }}
                  </span>
                  <span>{{ chatTest.result.text }}</span>
                </div>
              </div>
            </div>
          </div>
        </section>

        <h2 id="profiles-title" class="section-label">配置方案 <span>一键换一套端点</span></h2>
        <section class="panel pad" aria-labelledby="profiles-title">
          <p class="panel-note">
            每套连接配置（端点 / Key / 模型 / 协议 / 服务器）存成一个命名方案，一键换家；功能开关不属于方案。
            点「新建方案」清空上方对话端点表，填好后点底部「存为方案」；取消或保存后当前配置原样恢复。
          </p>
          <div class="profile-draft">
            <div v-if="!creatingProfile" class="profile-draft-row">
              <button type="button" class="ghost dashed" aria-label="新建方案" @click="startProfileDraft">
                ＋ 新建方案
              </button>
              <span class="field-hint profile-draft-hint">
                新建方案复用上方对话端点表：先进入草稿，填好后点「存为方案」；正在用的配置不受影响。
              </span>
            </div>
            <div v-else class="profile-draft-row">
              <label class="field profile-name-field">
                <span class="field-label">方案名称</span>
                <input v-model="profileName" type="text" aria-label="方案名称" placeholder="例如：公司网关" />
              </label>
              <button type="button" class="ghost" aria-label="取消新建方案" @click="cancelProfileDraft">
                取消
              </button>
            </div>
            <p v-if="creatingProfile" class="field-hint">
              正在新建方案：上方对话端点表已清空，填完点下方「存为方案」。向量端点 / 运行模式 / 服务器可在「高级」里修改（属于本方案草稿）；去广告专用端点不属于方案。
            </p>
            <p v-if="creatingProfile && overwritesExisting" class="field-hint profile-warn">
              已有同名方案，存下来会覆盖它。
            </p>
          </div>
          <div class="profile-row">
            <select v-model="selectedProfileId" aria-label="选择方案" :disabled="profiles.length === 0">
              <option value="" disabled>暂无方案，先点「新建方案」存一个</option>
              <option v-for="profile in profiles" :key="profile.id" :value="profile.id">
                {{ profile.name }}
              </option>
            </select>
            <button type="button" class="ghost" :disabled="selectedProfileId === ''" @click="onApplyProfile">
              应用
            </button>
            <button type="button" class="ghost danger" :disabled="selectedProfileId === ''" @click="onDeleteProfile">
              删除
            </button>
          </div>
        </section>

        <h2 class="section-label">高级 <span>默认继承，通常不用展开</span></h2>
        <section class="panel" aria-label="高级端点与转发">
          <div class="acc">
            <button
              type="button"
              class="acc-head"
              :aria-expanded="advancedOpen ? 'true' : 'false'"
              aria-controls="advanced-embed"
              @click="advancedOpen = !advancedOpen"
            >
              <span class="acc-main">
                <span class="acc-title">{{ advancedOpen ? '收起向量端点' : '向量端点' }}</span>
                <span class="acc-desc">语义分段检索用的 /embeddings 服务；留空继承对话端点</span>
              </span>
              <span class="chev" aria-hidden="true">›</span>
            </button>
            <div v-show="advancedOpen" id="advanced-embed" class="acc-body">
              <p class="panel-note">
                三项全留空即继承上方对话端点——多数人不需要展开。只有对话与向量走不同服务商时才拆。
                向量端点只需要 embed（/embeddings）；rerank 用不上，无需配置。
                <template v-if="form.apiFormat === 'anthropic'">
                  注意：Anthropic 协议没有向量接口——对话走 Anthropic 时，这里必须单独配一个 OpenAI
                  兼容的向量服务（如硅基流动的 bge-m3），否则去广告识别退化为纯词表检索。
                </template>
              </p>
              <div class="form-grid">
                <label class="field">
                  <span class="field-label">Base URL</span>
                  <input
                    v-model.trim="form.embedBaseUrl"
                    type="url"
                    placeholder="留空则继承对话端点"
                    :class="{ inheriting: embedBaseInherits }"
                  />
                  <span v-if="embedBaseInherits" class="field-hint">{{ embedBaseHint }}</span>
                </label>
                <label class="field">
                  <span class="field-label">API Key</span>
                  <input
                    v-model="form.embedKey"
                    type="password"
                    placeholder="留空则继承对话端点"
                    :class="{ inheriting: embedKeyInherits }"
                    autocomplete="off"
                  />
                  <span v-if="embedKeyInherits" class="field-hint">{{ embedKeyHint }}</span>
                </label>
                <div class="field">
                  <span class="field-label">嵌入模型</span>
                  <div class="combo-row">
                    <ModelCombo
                      v-model="form.embedModel"
                      :options="embedModelOptions"
                      :loading="embedModelsLoading"
                      placeholder="留空则继承对话端点"
                      label="嵌入模型"
                    />
                    <button
                      type="button"
                      class="ghost"
                      :disabled="embedModelsLoading"
                      @click="fetchEmbedModels"
                    >
                      {{ embedModelsLoading ? '拉取中…' : '拉取模型' }}
                    </button>
                  </div>
                  <span v-if="embedModelInherits && !embedModelsHint" class="field-hint">
                    {{ embedModelHint }}
                  </span>
                  <span v-if="embedModelsHint" class="field-hint">{{ embedModelsHint }}</span>
                </div>
                <div class="field">
                  <span class="field-label">连通性</span>
                  <div class="input-row">
                    <button
                      type="button"
                      class="ghost"
                      :disabled="embedTest.running"
                      aria-label="测试向量端点"
                      @click="testEmbedInline"
                    >
                      {{ embedTest.running ? '测试中…' : '测试连接' }}
                    </button>
                    <div
                      v-if="embedTest.result"
                      class="feedback inline-feedback"
                      :class="embedTest.result.kind"
                      aria-live="polite"
                    >
                      <span class="badge" aria-hidden="true">
                        {{ embedTest.result.kind === 'ok' ? '✓' : embedTest.result.kind === 'warn' ? '!' : '✕' }}
                      </span>
                      <span>{{ embedTest.result.text }}</span>
                    </div>
                  </div>
                </div>
              </div>
            </div>
          </div>

          <div class="acc">
            <button
              type="button"
              class="acc-head"
              :aria-expanded="detectOpen ? 'true' : 'false'"
              aria-controls="advanced-detect"
              @click="detectOpen = !detectOpen"
            >
              <span class="acc-main">
                <span class="acc-title">{{ detectOpen ? '收起去广告端点' : '去广告专用端点' }}</span>
                <span class="acc-desc">给高频去广告任务指定更便宜的模型；留空继承对话端点</span>
              </span>
              <span class="chev" aria-hidden="true">›</span>
            </button>
            <div v-show="detectOpen" id="advanced-detect" class="acc-body">
              <p class="panel-note">
                留空即继承对话端点。广告定界是约束很强的结构化任务，flash 档的便宜模型就够用——
                高频的去广告走这里，总结/提问仍走对话端点，token 成本能降一个量级。
                另有免 token 通道：词表与弹幕双源强一致时直接出结果，不调模型。
              </p>
              <div class="form-grid">
                <label class="field">
                  <span class="field-label">Base URL</span>
                  <input
                    v-model.trim="form.detectApiUrl"
                    type="url"
                    placeholder="留空则继承对话端点"
                    :class="{ inheriting: detectBaseInherits }"
                  />
                  <span v-if="detectBaseInherits" class="field-hint">{{ detectBaseHint }}</span>
                </label>
                <label class="field">
                  <span class="field-label">API Key</span>
                  <input
                    v-model="form.detectApiKey"
                    type="password"
                    placeholder="留空则继承对话端点"
                    :class="{ inheriting: detectKeyInherits }"
                    autocomplete="off"
                  />
                  <span v-if="detectKeyInherits" class="field-hint">{{ detectKeyHint }}</span>
                </label>
                <label class="field">
                  <span class="field-label">模型</span>
                  <input
                    v-model.trim="form.detectModel"
                    placeholder="留空则继承对话端点"
                    :class="{ inheriting: detectModelInherits }"
                  />
                  <span v-if="detectModelInherits" class="field-hint">{{ detectModelHint }}</span>
                </label>
                <label class="field">
                  <span class="field-label">协议</span>
                  <select v-model="form.detectApiFormat">
                    <option value="inherit">继承对话端点的协议</option>
                    <option value="openai">OpenAI 兼容</option>
                    <option value="anthropic">Anthropic Messages</option>
                  </select>
                </label>
                <div class="field">
                  <span class="field-label">连通性</span>
                  <div class="input-row">
                    <button
                      type="button"
                      class="ghost"
                      :disabled="detectTest.running"
                      aria-label="测试去广告端点"
                      @click="testDetectInline"
                    >
                      {{ detectTest.running ? '测试中…' : '测试连接' }}
                    </button>
                    <div
                      v-if="detectTest.result"
                      class="feedback inline-feedback"
                      :class="detectTest.result.kind"
                      aria-live="polite"
                    >
                      <span class="badge" aria-hidden="true">
                        {{ detectTest.result.kind === 'ok' ? '✓' : detectTest.result.kind === 'warn' ? '!' : '✕' }}
                      </span>
                      <span>{{ detectTest.result.text }}</span>
                    </div>
                  </div>
                </div>
              </div>
            </div>
          </div>

          <div class="acc">
            <button
              type="button"
              class="acc-head"
              :aria-expanded="serverOpen ? 'true' : 'false'"
              aria-controls="advanced-server"
              @click="serverOpen = !serverOpen"
            >
              <span class="acc-main">
                <span class="acc-title">{{ serverOpen ? '收起服务器转发' : '服务器转发' }}</span>
                <span class="acc-desc">
                  {{ useServer ? `当前开启（${modeLabel}）` : '当前关闭（浏览器直连）；开启后可由自建服务端代取模型请求' }}
                </span>
              </span>
              <span class="chev" aria-hidden="true">›</span>
            </button>
            <div v-show="serverOpen" id="advanced-server" class="acc-body">
              <p class="panel-note">
                开启后，AI 请求统一发到你的服务器，由服务端做检索与模型调用；关闭则由浏览器直连上方端点。
              </p>
              <label class="switch-row row switch-row-plain">
                <span class="row-main switch-info">
                  <span class="row-title switch-name">我有自己的服务器</span>
                  <span class="row-desc switch-desc">
                    开启后，AI 请求统一发到你的服务器，由服务端做检索与模型调用；关闭则由浏览器直连上方端点。
                  </span>
                </span>
                <span class="row-side">
                  <span class="switch">
                    <input v-model="useServer" type="checkbox" aria-label="使用自己的服务器" />
                    <span class="switch-track" aria-hidden="true" />
                    <span class="switch-knob" aria-hidden="true" />
                  </span>
                </span>
              </label>
              <div v-if="useServer" class="form-grid acc-form">
                <label class="field">
                  <span class="field-label">Server Base URL</span>
                  <input
                    v-model.trim="form.serverBaseUrl"
                    type="url"
                    placeholder="https://your-service.example.com"
                  />
                </label>
                <label class="field">
                  <span class="field-label">Server Token</span>
                  <input
                    v-model="form.serverToken"
                    type="password"
                    placeholder="可留空"
                    autocomplete="off"
                  />
                  <span class="field-hint">非空时所有转发请求统一携带 Authorization: Bearer ⟨token⟩。</span>
                </label>
                <label class="switch-row row switch-row-plain wide">
                  <span class="row-main switch-info">
                    <span class="row-title switch-name">服务器失败时回退浏览器直连</span>
                    <span class="row-desc switch-desc">
                      服务器不可用时自动改用上方端点继续工作（需要上方端点也配好）。
                      只在回答开始输出前回退：服务器连不上、鉴权或 HTTP 失败时会自动切到上方端点；
                      回答一旦开始输出，中途失败就是终态——不会自动重试，也不会换源。
                    </span>
                  </span>
                  <span class="row-side">
                    <span class="switch">
                      <input v-model="useFallback" type="checkbox" aria-label="服务器失败时回退直连" />
                      <span class="switch-track" aria-hidden="true" />
                      <span class="switch-knob" aria-hidden="true" />
                    </span>
                  </span>
                </label>
                <div class="field wide">
                  <span class="field-label">连通性</span>
                  <div class="input-row">
                    <button
                      type="button"
                      class="ghost"
                      :disabled="serverTest.running"
                      aria-label="测试服务器连接"
                      @click="testServerInline"
                    >
                      {{ serverTest.running ? '测试中…' : '测试连接' }}
                    </button>
                    <div
                      v-if="serverTest.result"
                      class="feedback inline-feedback"
                      :class="serverTest.result.kind"
                      aria-live="polite"
                    >
                      <span class="badge" aria-hidden="true">
                        {{ serverTest.result.kind === 'ok' ? '✓' : serverTest.result.kind === 'warn' ? '!' : '✕' }}
                      </span>
                      <span>{{ serverTest.result.text }}</span>
                    </div>
                  </div>
                </div>
              </div>
            </div>
          </div>
        </section>

        <div class="actions">
          <button v-if="!creatingProfile" type="button" class="primary" @click="save">保存设置</button>
          <button v-else type="button" class="primary" aria-label="存为方案" @click="saveProfileAsDraft">
            存为方案
          </button>
          <span v-if="saveHint" class="field-hint" aria-live="polite">{{ saveHint }}</span>
          <div
            v-if="actionsFeedback"
            class="feedback"
            :class="actionsFeedback.kind"
            aria-live="polite"
          >
            <span class="badge" aria-hidden="true">
              {{ actionsFeedback.kind === 'ok' ? '✓' : actionsFeedback.kind === 'warn' ? '!' : '✕' }}
            </span>
            <span>{{ actionsFeedback.text }}</span>
          </div>
          <span class="actions-note">
            {{ creatingProfile ? '新建方案模式：点「存为方案」只存方案，不改正在用的配置' : '本页改动需点「保存设置」；其它页的开关都是即时生效的' }}
          </span>
        </div>
      </section>

      <!-- ================= AI 功能 ================= -->
      <section v-show="active === 'aifeature'" class="page" aria-label="AI 功能">
        <header class="page-head">
          <div>
            <h1>AI 功能</h1>
            <p class="page-sub">控制 AI 去广告、总结与提问面板的行为；端点配置在「服务与方案」。</p>
          </div>
        </header>
        <div class="tabs" role="tablist" aria-label="AI 功能分组">
          <button
            v-for="tab in AI_TABS"
            :key="tab.key"
            type="button"
            class="tab"
            :class="{ active: aiTab === tab.key }"
            role="tab"
            :id="`aifeature-tab-${tab.key}`"
            :aria-selected="aiTab === tab.key ? 'true' : 'false'"
            :aria-controls="`aifeature-panel-${tab.key}`"
            :tabindex="aiTab === tab.key ? 0 : -1"
            @click="aiTab = tab.key"
            @keydown="onAiTabKeydown"
          >
            {{ tab.label }}
          </button>
        </div>

        <div
          role="tabpanel"
          id="aifeature-panel-ad"
          aria-labelledby="aifeature-tab-ad"
          v-show="aiTab === 'ad'"
        >
          <div class="panel">
            <label class="row switch-row" for="aifeature-ad-skip">
              <span class="row-main switch-info">
                <span class="row-title switch-name">AI 去广告</span>
                <span class="row-desc switch-desc">
                  进入恰饭段前 3 秒弹出提示条，倒计时结束自动跳过；识别为误判可一键纠正并永久记住。
                </span>
              </span>
              <span class="row-side">
                <span class="switch">
                  <input
                    id="aifeature-ad-skip"
                    :checked="form.adSkipEnabled"
                    type="checkbox"
                    aria-label="AI 去广告开关"
                    @change="toggleSetting('adSkipEnabled', ($event.target as HTMLInputElement).checked)"
                  />
                  <span class="switch-track" aria-hidden="true" />
                  <span class="switch-knob" aria-hidden="true" />
                </span>
              </span>
            </label>
            <div class="row">
              <div class="row-main">
                <div class="row-title">检测链路</div>
                <div class="row-desc">
                  字幕切 30 秒窗口，词表 / 向量 / 弹幕三路召回后交给模型定界；置信度 ≥ 0.7 才自动跳过。
                  无字幕视频静默跳过，不显示未定界结果。
                </div>
                <div class="chips">
                  <span class="pill">模型：{{ form.detectModel.trim() === '' ? '继承对话端点' : form.detectModel.trim() }}</span>
                  <span class="pill">向量：{{ form.embedModel.trim() === '' ? '继承对话端点' : form.embedModel.trim() }}</span>
                  <span class="pill">双源一致免调用</span>
                </div>
              </div>
              <div class="row-side">
                <button type="button" class="ghost small" @click="openDetectEndpoints">管理端点</button>
              </div>
            </div>
          </div>
        </div>

        <div
          role="tabpanel"
          id="aifeature-panel-panel"
          aria-labelledby="aifeature-tab-panel"
          v-show="aiTab === 'panel'"
        >
          <div class="panel">
            <label class="row switch-row" for="aifeature-panel-switch">
              <span class="row-main switch-info">
                <span class="row-title switch-name">AI 总结与提问面板</span>
                <span class="row-desc switch-desc">
                  视频页右侧常驻；总结结果按视频缓存 100 条，提问会复用已有总结与视频资料，带时间码溯源。
                </span>
              </span>
              <span class="row-side">
                <span class="switch">
                  <input
                    id="aifeature-panel-switch"
                    :checked="form.panelEnabled"
                    type="checkbox"
                    aria-label="AI 面板显示开关"
                    @change="toggleSetting('panelEnabled', ($event.target as HTMLInputElement).checked)"
                  />
                  <span class="switch-track" aria-hidden="true" />
                  <span class="switch-knob" aria-hidden="true" />
                </span>
              </span>
            </label>
            <div class="row">
              <div class="row-main">
                <div class="row-title">模型与协议</div>
                <div class="row-desc">
                  总结与提问走对话端点。当前：{{ form.apiFormat === 'anthropic' ? 'Anthropic Messages' : 'OpenAI 兼容' }} · {{ form.model || '未配置' }}。
                </div>
              </div>
              <div class="row-side">
                <button type="button" class="ghost small" @click="openPage('service')">去服务与方案</button>
              </div>
            </div>
          </div>
        </div>

        <div
          role="tabpanel"
          id="aifeature-panel-corpus"
          aria-labelledby="aifeature-tab-corpus"
          v-show="aiTab === 'corpus'"
        >
          <div class="panel pad corpus-card">
            <h2 id="corpus-title" class="panel-title">广告词库</h2>
            <p class="panel-note">
              内置 {{ builtinCorpusCount }} 条（随版本更新，不可改）+ 你补录的
              {{ userEntries.length }} 条。
              <template v-if="corpusTakesEffect">
                遇到没识别出来的广告，把它的关键词补在这里：保存即生效，下次识别自动重算语料向量。
              </template>
              <template v-else>
                当前识别在服务器上做，补录的词条只在浏览器直连时生效（关掉服务器开关，或服务器在回答开始前失败回退时）；
                要让服务器也认识它，请用下面的「导出入库 patch」交给服务端词库合入。
              </template>
            </p>

            <div class="corpus-add">
              <input
                v-model.trim="corpusText"
                class="grow"
                placeholder="漏掉的广告关键词，如「某某品牌」"
                aria-label="补录词条"
                @keydown.enter.prevent="addCorpusEntry"
              />
              <select v-model="corpusCategory" aria-label="词条品类">
                <option v-for="category in corpusCategories" :key="category" :value="category">
                  {{ category }}
                </option>
              </select>
              <button type="button" class="ghost" :disabled="corpusAdding" @click="addCorpusEntry">
                {{ corpusAdding ? '添加中…' : '补录' }}
              </button>
            </div>
            <input
              v-model.trim="corpusNote"
              class="corpus-note-input"
              placeholder="来源备注（可选），如 BV1xx 03:20 漏检"
              aria-label="词条来源备注"
            />

            <div class="corpus-actions">
              <button
                type="button"
                class="ghost"
                :aria-expanded="corpusBatchOpen ? 'true' : 'false'"
                @click="corpusBatchOpen = !corpusBatchOpen"
              >
                {{ corpusBatchOpen ? '收起批量粘贴' : '批量粘贴' }}
              </button>
            </div>
            <div v-show="corpusBatchOpen" class="corpus-batch">
              <textarea
                v-model="corpusBatchText"
                class="corpus-batch-input"
                rows="4"
                placeholder="一行一个词条，如：&#10;某某品牌&#10;限时国补&#10;以换代修"
                aria-label="批量补录词条"
              />
              <button
                type="button"
                class="ghost"
                :disabled="corpusBatchBusy"
                @click="addCorpusBatch"
              >
                {{ corpusBatchBusy ? '入库中…' : '全部入库（用上方品类与备注）' }}
              </button>
            </div>

            <div class="corpus-lookup">
              <div class="corpus-actions">
                <button
                  type="button"
                  class="ghost"
                  :aria-expanded="lookupOpen ? 'true' : 'false'"
                  @click="toggleLookupTool"
                >
                  {{ lookupOpen ? '收起按 BV 号补录' : '按 BV 号 + 时间点提取候选词' }}
                </button>
              </div>
              <div v-show="lookupOpen" class="corpus-lookup-body">
                <p class="field-hint">
                  粘贴视频 BV 号与广告出现的大致时间点，从该窗口（±{{ CORPUS_LOOKUP_WINDOW_SECONDS }} 秒）的字幕/弹幕里提取候选词；
                  勾选并确认后才写入用户层词库，直接收起不会改动任何词条。
                </p>
                <div class="corpus-add">
                  <input
                    v-model.trim="lookupBvid"
                    class="grow"
                    placeholder="BV 号，如 BV1xx411c7mD"
                    aria-label="补录视频 BV 号"
                    @keydown.enter.prevent="runLookup"
                  />
                  <input
                    v-model.trim="lookupTime"
                    class="lookup-time"
                    placeholder="时间点，如 03:20"
                    aria-label="补录时间点"
                    @keydown.enter.prevent="runLookup"
                  />
                  <button type="button" class="ghost" :disabled="lookupBusy" @click="runLookup">
                    {{ lookupBusy ? '提取中…' : '提取候选词' }}
                  </button>
                </div>
                <div v-if="lookupHint" class="feedback" :class="lookupHint.kind" aria-live="polite">
                  <span class="badge" aria-hidden="true">
                    {{ lookupHint.kind === 'ok' ? '✓' : lookupHint.kind === 'warn' ? '!' : '✕' }}
                  </span>
                  <span>{{ lookupHint.text }}</span>
                </div>
                <div
                  v-if="lookupCandidates.length > 0"
                  class="corpus-chips"
                  role="group"
                  aria-label="候选补录词"
                >
                  <button
                    v-for="candidate in lookupCandidates"
                    :key="candidate"
                    type="button"
                    class="corpus-chip"
                    :class="{ on: lookupSelected.includes(candidate) }"
                    :aria-pressed="lookupSelected.includes(candidate) ? 'true' : 'false'"
                    @click="toggleLookupCandidate(candidate)"
                  >
                    {{ candidate }}
                  </button>
                </div>
                <div v-if="lookupCandidates.length > 0" class="corpus-actions">
                  <button
                    type="button"
                    class="ghost"
                    :disabled="lookupBusy || lookupSelected.length === 0"
                    @click="confirmLookupEntries"
                  >
                    {{ lookupBusy ? '入库中…' : `确认入库（${lookupSelected.length}）` }}
                  </button>
                </div>
                <!-- 模型提取只在词表口径提不出候选时给入口（ticket 口径：一次调用、只产候选）。 -->
                <div v-else-if="lookupHasSourceTexts" class="corpus-actions">
                  <button
                    type="button"
                    class="ghost"
                    aria-label="用模型提取候选词"
                    :disabled="lookupModelBusy"
                    @click="runModelLookup"
                  >
                    {{ lookupModelBusy ? '模型提取中…' : '用模型提取候选词（一次调用）' }}
                  </button>
                </div>
              </div>
            </div>

            <ul v-if="userEntries.length > 0" class="corpus-list">
              <li v-for="entry in userEntries" :key="entry.text" class="corpus-item">
                <span class="corpus-word">{{ entry.text }}</span>
                <span class="corpus-tag">{{ entry.category }}</span>
                <span
                  class="corpus-hits"
                  :class="{ zero: entry.hitCount === 0 }"
                  :title="entry.lastHitAt ? `最近命中：${entry.lastHitAt}` : '尚未在检测中命中过'"
                >
                  命中 {{ entry.hitCount }}
                </span>
                <span v-if="entry.note !== ''" class="corpus-note">{{ entry.note }}</span>
                <button
                  type="button"
                  class="corpus-del"
                  :aria-label="`删除 ${entry.text}`"
                  @click="removeCorpusEntry(entry.text)"
                >
                  删除
                </button>
              </li>
            </ul>
            <p v-else class="field-hint">你还没有补录词条。</p>

            <div class="corpus-actions">
              <button type="button" class="ghost" @click="exportCorpus">导出入库 patch</button>
              <button
                v-if="userEntries.length > 0"
                type="button"
                class="ghost danger"
                @click="clearCorpusEntries"
              >
                清空补录
              </button>
            </div>
            <textarea
              v-if="corpusPatch !== ''"
              v-model="corpusPatch"
              class="corpus-patch"
              rows="8"
              readonly
              aria-label="导出的词库 patch"
            />

            <div v-if="corpusHint" class="feedback" :class="corpusHint.kind" aria-live="polite">
              <span class="badge" aria-hidden="true">
                {{ corpusHint.kind === 'ok' ? '✓' : corpusHint.kind === 'warn' ? '!' : '✕' }}
              </span>
              <span>{{ corpusHint.text }}</span>
            </div>
          </div>
        </div>
        <div v-if="active === 'aifeature' && settingHint" class="feedback" :class="settingHint.kind" aria-live="polite">
          <span class="badge" aria-hidden="true">{{ settingHint.kind === 'ok' ? '✓' : '✕' }}</span>
          <span>{{ settingHint.text }}</span>
        </div>
      </section>

      <!-- ================= 视频体验 ================= -->
      <section v-show="active === 'video'" class="page" aria-label="视频体验">
        <header class="page-head">
          <div>
            <h1>视频体验</h1>
            <p class="page-sub">整理推荐流与视频页的本地增强；这些功能全部零 token、开关即时生效。</p>
          </div>
        </header>
        <FeaturesSection :group-id="videoTab" @update:groupId="videoTab = $event" />
      </section>

      <!-- ================= 备份与诊断 ================= -->
      <section v-show="active === 'maintain'" class="page" aria-label="备份与诊断">
        <header class="page-head">
          <div>
            <h1>备份与诊断</h1>
            <p class="page-sub">带走整套配置，或查看最近的失败记录与检测开销。诊断日志不含任何密钥。</p>
          </div>
        </header>
        <div class="tabs" role="tablist" aria-label="维护分组">
          <button
            v-for="tab in MAINTAIN_TABS"
            :key="tab.key"
            type="button"
            class="tab"
            :class="{ active: maintainTab === tab.key }"
            role="tab"
            :id="`maintain-tab-${tab.key}`"
            :aria-selected="maintainTab === tab.key ? 'true' : 'false'"
            :aria-controls="`maintain-panel-${tab.key}`"
            :tabindex="maintainTab === tab.key ? 0 : -1"
            @click="maintainTab = tab.key"
            @keydown="onMaintainTabKeydown"
          >
            {{ tab.label }}
          </button>
        </div>

        <div
          role="tabpanel"
          id="maintain-panel-backup"
          aria-labelledby="maintain-tab-backup"
          v-show="maintainTab === 'backup'"
        >
          <div class="panel pad">
            <h2 id="backup-title" class="panel-title">配置备份（导出 / 导入）</h2>
            <p class="panel-note">
              一键带走：AI 端点与配置方案、功能开关与筛选规则、补录的广告词库。广告误判反馈只存本机、不随备份迁移。
              换浏览器、重装、多设备同步都用得上。默认<b>不含密钥</b>（导入时保留本机已有的
              Key），可放心共享；要连密钥一起搬再勾选下方选项。
            </p>
            <label class="row switch-row backup-secret-row" for="backup-include-secrets">
              <span class="row-main switch-info">
                <span class="row-title switch-name">导出时包含密钥</span>
                <span class="row-desc switch-desc">
                  勾选后 API Key / Server Token 会以<b>明文</b>写入备份文件，请只在自己的设备间传递。
                </span>
              </span>
              <span class="row-side">
                <span class="switch">
                  <input
                    id="backup-include-secrets"
                    v-model="backupIncludeSecrets"
                    type="checkbox"
                    aria-label="导出时包含密钥"
                  />
                  <span class="switch-track" aria-hidden="true" />
                  <span class="switch-knob" aria-hidden="true" />
                </span>
              </span>
            </label>
            <div class="corpus-actions backup-actions">
              <button type="button" class="primary" :disabled="backupBusy" @click="onExportBackup">
                {{ backupBusy ? '处理中…' : '导出备份' }}
              </button>
              <button type="button" class="ghost" :disabled="backupBusy" @click="onImportBackup">
                导入备份
              </button>
              <label class="ghost backup-file">
                选择备份文件
                <input
                  type="file"
                  accept="application/json,.json"
                  aria-label="选择备份文件"
                  @change="onBackupFile"
                />
              </label>
            </div>
            <textarea
              v-model="backupText"
              class="corpus-patch backup-text"
              rows="6"
              placeholder="导出后在此显示备份内容（可直接复制保存）；导入时把备份粘贴到这里再点「导入备份」"
              aria-label="备份内容"
            />
            <div v-if="backupHint" class="feedback" :class="backupHint.kind" aria-live="polite">
              <span class="badge" aria-hidden="true">
                {{ backupHint.kind === 'ok' ? '✓' : backupHint.kind === 'warn' ? '!' : '✕' }}
              </span>
              <span>{{ backupHint.text }}</span>
            </div>
          </div>
        </div>

        <div
          role="tabpanel"
          id="maintain-panel-diag"
          aria-labelledby="maintain-tab-diag"
          v-show="maintainTab === 'diag'"
        >
          <div v-if="recentRunSummary || failures.length > 0" class="mini-stats">
            <span v-if="recentRunSummary" class="pill">
              最近 {{ recentRunSummary.total }} 次检测：{{ recentRunSummary.modelCalls }} 次模型 / {{ recentRunSummary.cacheHits }} 次缓存 / {{ recentRunSummary.skipped }} 次无字幕/无信号
            </span>
            <span v-if="recentRunSummary && recentRunSummary.zeroAdModelCalls > 0" class="pill">
              {{ recentRunSummary.zeroAdModelCalls }} 次模型调用确认无广告
            </span>
            <span class="pill" :class="{ warn: failures.length > 0 }">失败记录 {{ failures.length }}/20 条</span>
          </div>
          <div class="panel pad">
            <h2 id="diag-log-title" class="panel-title">诊断控制台</h2>
            <p class="panel-note">
              AI 失败的终端视图（最近 {{ failures.length }}/20 条：总结 / 提问 / 去广告 / 连通测试 / 模型列表），
              含模型原始响应摘录；下方「去广告开销」逐次记录检测走了哪条路、花了多少 token。
              点开即刷新、展开期间每 5 秒自动刷新；点击终端本体也可手动刷新。不含任何密钥。
            </p>
            <div class="diag-log-actions">
              <button
                type="button"
                class="ghost"
                :aria-expanded="consoleOpen ? 'true' : 'false'"
                @click="toggleConsole"
              >
                {{ consoleOpen ? '收起控制台' : '打开控制台' }}
              </button>
              <button
                type="button"
                class="ghost danger"
                :disabled="failures.length === 0"
                @click="onClearFailures"
              >
                清空失败记录
              </button>
            </div>
            <div v-show="consoleOpen" class="bh-terminal" role="log" @click="loadFailures">
              <div class="terminal-head" aria-hidden="true">
                <span class="terminal-dot"></span><span class="terminal-dot"></span><span class="terminal-dot"></span>
                <span class="terminal-title">ai-diagnostics</span>
                <span class="terminal-count">{{ failures.length }}/20</span>
              </div>
              <div class="terminal-body">
                <template v-if="failures.length > 0">
                  <div v-for="(entry, index) in failures" :key="index" class="diag-log-item">
                    <div class="diag-log-line">
                      <span class="terminal-prompt">[{{ failureTimeText(entry) }}]</span>
                      <span class="diag-log-feature">{{ entry.feature }}</span>
                      <span class="diag-log-kind" :class="entry.kind">{{ entry.kind }}</span>
                      <span class="diag-log-msg">{{ entry.message }}</span>
                    </div>
                    <pre v-if="entry.rawExcerpt" class="diag-log-raw">  ↳ {{ entry.rawExcerpt }}</pre>
                    <div v-if="entry.endpoint || entry.model" class="diag-log-meta">
                      ↳ {{ entry.endpoint }}{{ entry.endpoint && entry.model ? ' · ' : '' }}{{ entry.model }}
                    </div>
                  </div>
                </template>
                <div v-else class="terminal-empty">$ 暂无失败记录<span class="terminal-cursor">▊</span></div>
                <template v-if="costs.length > 0">
                  <div class="terminal-divider">$ 去广告开销 {{ costSummary }}</div>
                  <div v-for="(entry, index) in costs" :key="`cost-${index}`" class="diag-log-item">
                    <div class="diag-log-line">
                      <span class="terminal-prompt">[{{ costTimeText(entry) }}]</span>
                      <span class="diag-log-feature">{{ costPathText(entry.path) }}</span>
                      <span class="diag-log-msg">
                        {{ entry.bvid || '未知视频' }} · 广告段 {{ entry.ads }}（可跳 {{ entry.skippable }}） ·
                        {{ entry.elapsedMs >= 1000 ? `${(entry.elapsedMs / 1000).toFixed(1)}s` : `${entry.elapsedMs}ms` }} ·
                        {{ entry.llmCalls === 0 ? '0 token' : `入${(entry.inputTokens ?? 0).toLocaleString()}/出${(entry.outputTokens ?? 0).toLocaleString()}` }}
                      </span>
                    </div>
                  </div>
                </template>
              </div>
            </div>
          </div>
        </div>

        <div
          role="tabpanel"
          id="maintain-panel-feedback"
          aria-labelledby="maintain-tab-feedback"
          v-show="maintainTab === 'feedback'"
        >
          <!-- 误判纠错统计：只读投影本机 ad-feedback，清空只删反馈键；不进配置备份。 -->
          <div class="panel pad feedback-stats-card">
            <h2 id="feedback-stats-title" class="panel-title">误判纠错统计（只读）</h2>
            <p class="panel-note">
              本机「不是广告 / 漏检补标」裁决的聚合视图：只读展示，不上传、不自动调整检测阈值或词库，也不进配置备份。
              清空只删这些纠错记录，词库与其它设置不受影响。
            </p>
            <p class="corpus-stats-summary">
              不是广告 {{ feedbackStats.notAdsCount }} 段 · 漏检补标
              {{ feedbackStats.missedAdsCount }} 段 · 涉及 {{ feedbackStats.videoCount }} 个视频
            </p>
            <div class="corpus-actions">
              <button
                type="button"
                class="ghost danger"
                aria-label="清空纠错记录"
                :disabled="feedbackStats.videoCount === 0 || feedbackClearBusy"
                @click="onClearFeedbackStats"
              >
                {{ feedbackClearBusy ? '清空中…' : '一键清空纠错记录' }}
              </button>
            </div>
            <ul v-if="feedbackStats.recent.length > 0" class="corpus-list feedback-stat-list">
              <li
                v-for="(item, index) in feedbackStats.recent"
                :key="`${item.bvid}-${item.kind}-${item.start}-${index}`"
                class="corpus-item feedback-stat-item"
              >
                <span class="feedback-stat-kind" :class="item.kind">{{ feedbackKindLabel(item) }}</span>
                <a
                  class="feedback-stat-link"
                  :href="`https://www.bilibili.com/video/${item.bvid}`"
                  target="_blank"
                  rel="noreferrer"
                >
                  {{ item.bvid }}
                </a>
                <span class="feedback-stat-range">
                  {{ formatPanelTimestamp(item.start) }}–{{ formatPanelTimestamp(item.end) }}
                </span>
                <span class="feedback-stat-time">{{ feedbackTimeText(item.updatedAt) }}</span>
              </li>
            </ul>
            <p v-else class="field-hint">还没有误判纠错记录。</p>
            <div v-if="feedbackHint" class="feedback" :class="feedbackHint.kind" aria-live="polite">
              <span class="badge" aria-hidden="true">
                {{ feedbackHint.kind === 'ok' ? '✓' : feedbackHint.kind === 'warn' ? '!' : '✕' }}
              </span>
              <span>{{ feedbackHint.text }}</span>
            </div>
          </div>
        </div>
      </section>
    </main>
  </div>
</template>

<style scoped>
.options-shell {
  display: flex;
  min-height: 100vh;
  max-width: 1420px;
  margin: 0 auto;
  padding: 18px;
  color: var(--bh-text-primary);
  box-sizing: border-box;
}

.options-shell *,
.options-shell *::before,
.options-shell *::after {
  box-sizing: border-box;
}

/* ---------- 侧栏：228px 悬浮玻璃 + 品牌块 + 分组标签 + 线性图标 ---------- */
.sidebar {
  width: 228px;
  flex: 0 0 228px;
  position: sticky;
  top: 18px;
  align-self: flex-start;
  height: calc(100vh - 36px);
  display: flex;
  flex-direction: column;
  padding: 18px 14px 14px;
  background: var(--bh-surface-glass);
  border: 1px solid var(--bh-glass-border);
  border-radius: 22px;
  backdrop-filter: blur(22px);
  box-shadow: 0 12px 36px var(--bh-shadow-card);
  overflow-y: auto;
}

.brand {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 2px 8px 18px;
}

.logo {
  width: 34px;
  height: 34px;
  flex: 0 0 34px;
  border-radius: 11px;
  background: linear-gradient(135deg, var(--bh-primary), var(--bh-accent-pink));
  display: grid;
  place-items: center;
  color: var(--bh-text-on-accent);
  font-weight: 800;
  font-size: 15px;
  box-shadow: 0 6px 16px var(--bh-shadow-accent);
}

.brand-name {
  font-size: 14px;
  font-weight: 650;
  letter-spacing: 0.01em;
  line-height: 1.2;
}

.brand-sub {
  font-size: 11px;
  color: var(--bh-text-muted);
  margin-top: 1px;
}

.nav-list {
  display: flex;
  flex-direction: column;
  min-width: 0;
}

.nav-group {
  display: flex;
  flex-direction: column;
  min-width: 0;
  margin-top: 8px;
}

.nav-group:first-child {
  margin-top: 0;
}

.sidebar-section {
  padding: 8px 10px 5px;
  font-size: 11px;
  color: var(--bh-text-faint);
  font-weight: 600;
}

.sidebar-item {
  width: 100%;
  display: flex;
  align-items: center;
  gap: 10px;
  border: 0;
  background: transparent;
  text-align: left;
  padding: 9px 11px;
  border-radius: 11px;
  color: var(--bh-text-secondary);
  font-size: 13.5px;
  font-weight: 500;
  cursor: pointer;
  font-family: inherit;
  transition: background 0.15s, color 0.15s;
}

.sidebar-item svg {
  width: 17px;
  height: 17px;
  flex: 0 0 17px;
  opacity: 0.75;
}

.sidebar-item:hover {
  background: var(--bh-surface-inherit);
  color: var(--bh-text-primary);
}

.sidebar-item.active {
  background: var(--bh-purple-soft);
  color: var(--bh-primary-deep);
  font-weight: 650;
}

.sidebar-item.active svg {
  opacity: 1;
}

.sidebar-foot {
  margin-top: auto;
  padding: 12px 10px 2px;
  border-top: 1px solid var(--bh-border-hairline);
  font-size: 11px;
  color: var(--bh-text-faint);
}

/* ---------- 内容区与页头 ---------- */
.content {
  flex: 1;
  min-width: 0;
  padding: 22px 38px 60px 42px;
  max-width: 1060px;
}

.page {
  display: block;
}

.page-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 20px;
  margin-bottom: 24px;
  flex-wrap: wrap;
}

.page-head h1 {
  margin: 0 0 6px;
  font-size: 25px;
  line-height: 1.25;
  letter-spacing: -0.02em;
  font-weight: 650;
  color: var(--bh-text-primary);
}

.page-sub {
  margin: 0;
  color: var(--bh-text-secondary);
  font-size: 13.5px;
  max-width: 620px;
  line-height: 1.6;
}

.head-badge {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  white-space: nowrap;
  padding: 5px 10px;
  border-radius: 999px;
  font-size: 11.5px;
  font-weight: 600;
  color: var(--bh-success-deep);
  background: var(--bh-success-soft);
  border: 1px solid var(--bh-border-success);
}

.head-badge.warn {
  color: var(--bh-warn-deep);
  background: var(--bh-warn-soft);
  border-color: var(--bh-border-warn);
}

.head-badge .dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: currentColor;
}

.load-error {
  color: var(--bh-danger-deep);
  font-size: 13px;
  margin: 0 0 16px;
}

/* ---------- 站点访问权限恢复 banner（所有页面共用内容区顶部） ---------- */
.permission-banner {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 16px;
  flex-wrap: wrap;
  min-width: 0;
  margin-bottom: 16px;
  padding: 16px 18px;
  border-radius: 16px;
  background: var(--bh-warn-soft);
  border: 1px solid var(--bh-border-warn);
  box-shadow: 0 10px 28px var(--bh-shadow-card);
}

.permission-banner-main {
  flex: 1 1 320px;
  min-width: 0;
}

.permission-banner-title {
  margin: 0 0 4px;
  font-size: 14px;
  font-weight: 650;
  line-height: 1.4;
  color: var(--bh-warn-deep);
}

.permission-banner-desc {
  margin: 0;
  font-size: 12.5px;
  line-height: 1.65;
  color: var(--bh-text-secondary);
  overflow-wrap: anywhere;
}

.permission-patterns {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  min-width: 0;
  margin-top: 9px;
}

.permission-pattern {
  font-family: ui-monospace, 'SFMono-Regular', Menlo, monospace;
  font-size: 11.5px;
  line-height: 1.5;
  padding: 2px 7px;
  border-radius: 6px;
  background: var(--bh-surface-input);
  border: 1px solid var(--bh-border-warn);
  color: var(--bh-warn-deep);
  max-width: 100%;
  overflow-wrap: anywhere;
  word-break: break-all;
}

.permission-restore {
  flex: 0 0 auto;
}

.permission-feedback {
  margin-top: 0;
  margin-bottom: 16px;
}

/* ---------- 分组标题 + 单面板行列表 ---------- */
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
  color: var(--bh-text-muted);
  font-size: 11.5px;
  text-align: right;
}

.panel {
  background: var(--bh-surface-glass);
  border: 1px solid var(--bh-glass-border);
  border-radius: 18px;
  backdrop-filter: blur(20px);
  box-shadow: 0 10px 28px var(--bh-shadow-card);
  overflow: hidden;
}

.panel.pad {
  padding: 20px 22px;
}

.panel-title {
  font-size: 13.5px;
  font-weight: 650;
  color: var(--bh-text-primary);
  margin: 0 0 4px;
}

.panel-note {
  font-size: 12.5px;
  color: var(--bh-text-muted);
  line-height: 1.7;
  margin: 0 0 14px;
  max-width: 660px;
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
  margin-top: 3px;
  max-width: 660px;
  line-height: 1.55;
  text-wrap: pretty;
}

.row-side {
  flex: 0 0 auto;
  display: flex;
  align-items: center;
  gap: 8px;
  padding-top: 1px;
}

.switch-row {
  cursor: pointer;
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

.overview-run-desc {
  margin: 0 0 12px;
}

/* ---------- 概览 hero ---------- */
.hero {
  display: grid;
  grid-template-columns: minmax(0, 1.35fr) minmax(280px, 0.9fr);
  background: var(--bh-surface-glass);
  border: 1px solid var(--bh-glass-border);
  border-radius: 22px;
  backdrop-filter: blur(22px);
  box-shadow: 0 16px 38px var(--bh-shadow-card);
  overflow: hidden;
}

.hero-main {
  padding: 24px 26px 22px;
  min-width: 0;
}

.hero-kicker {
  font-size: 12px;
  font-weight: 600;
  color: var(--bh-primary-deep);
  margin-bottom: 8px;
}

.hero h2 {
  margin: 0 0 8px;
  font-size: 22px;
  line-height: 1.3;
  letter-spacing: -0.015em;
  font-weight: 650;
  color: var(--bh-text-primary);
}

.hero p {
  margin: 0;
  color: var(--bh-text-secondary);
  font-size: 12.5px;
  max-width: 520px;
  line-height: 1.6;
}

.hero-meta {
  display: flex;
  flex-wrap: wrap;
  gap: 7px;
  margin-top: 16px;
}

.pill {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 4px 9px;
  border-radius: 999px;
  background: var(--bh-surface-inherit);
  border: 1px solid var(--bh-border-hairline);
  font-size: 11px;
  color: var(--bh-text-secondary);
  font-weight: 500;
}

.pill.ok {
  color: var(--bh-success-deep);
  background: var(--bh-success-soft);
  border-color: var(--bh-border-success);
}

.pill.warn {
  color: var(--bh-warn-deep);
  background: var(--bh-warn-soft);
  border-color: var(--bh-border-warn);
}

.hero-stats {
  display: grid;
  grid-template-columns: repeat(3, 1fr);
  border-left: 1px solid var(--bh-border-hairline);
  background: var(--bh-surface-inherit);
  min-width: 0;
}

.stat {
  padding: 22px 10px;
  text-align: center;
  display: flex;
  flex-direction: column;
  justify-content: center;
  gap: 4px;
  border-left: 1px solid var(--bh-border-hairline);
  min-width: 0;
}

.stat:first-child {
  border-left: 0;
}

.stat-num {
  font-size: 24px;
  font-weight: 700;
  letter-spacing: -0.02em;
  font-variant-numeric: tabular-nums;
  color: var(--bh-text-primary);
  line-height: 1.2;
}

.stat-num small {
  font-size: 12px;
  font-weight: 600;
  color: var(--bh-text-secondary);
  margin-left: 2px;
}

.stat-label {
  font-size: 11.5px;
  color: var(--bh-text-muted);
}

.grid-2 {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 16px;
}

.overview-grid {
  margin-top: 18px;
}

.shortcut {
  width: 100%;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 14px;
  padding: 13px 16px;
  border: 0;
  border-top: 1px solid var(--bh-border-hairline);
  background: transparent;
  text-align: left;
  color: inherit;
  cursor: pointer;
  font-family: inherit;
}

.shortcut:first-child {
  border-top: 0;
}

.shortcut:hover {
  background: var(--bh-surface-inherit);
}

.shortcut > span:first-child {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}

.shortcut-title {
  font-size: 13px;
  font-weight: 600;
  color: var(--bh-text-primary);
}

.shortcut-desc {
  font-size: 11.5px;
  color: var(--bh-text-muted);
  margin-top: 2px;
}

.arrow {
  color: var(--bh-text-faint);
  font-size: 15px;
}

/* ---------- tabs / chips ---------- */
.tabs {
  display: flex;
  gap: 4px;
  padding: 4px;
  background: var(--bh-surface-inherit);
  border: 1px solid var(--bh-border-hairline);
  border-radius: 14px;
  width: max-content;
  max-width: 100%;
  overflow-x: auto;
  margin-bottom: 20px;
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
  font-family: inherit;
}

.tab:hover {
  color: var(--bh-text-primary);
}

.tab.active {
  background: var(--bh-surface-input);
  color: var(--bh-primary-deep);
  box-shadow: 0 2px 8px var(--bh-shadow-card);
}

.tab-page {
  min-width: 0;
}

.chips {
  display: flex;
  flex-wrap: wrap;
  gap: 7px;
  margin-top: 9px;
}

/* ---------- 开关 ---------- */
.switch {
  position: relative;
  display: inline-flex;
  width: 38px;
  height: 22px;
  flex: 0 0 38px;
  cursor: pointer;
}

.switch input {
  position: absolute;
  inset: 0;
  opacity: 0;
  margin: 0;
  cursor: pointer;
}

.switch-track {
  width: 38px;
  height: 22px;
  border-radius: 999px;
  background: var(--bh-border-strong);
  transition: background 0.18s;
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
  transition: transform 0.18s;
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

.switch input:disabled {
  cursor: default;
  opacity: 0.6;
}

/* ---------- 表单 ---------- */
.form-grid {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 15px 16px;
  align-items: start;
}

.field {
  display: flex;
  flex-direction: column;
  gap: 6px;
  min-width: 0;
  margin: 0;
}

.field.wide {
  grid-column: 1 / -1;
}

.field-label,
.field > label,
.field > .flabel {
  font-size: 12px;
  font-weight: 600;
  color: var(--bh-text-secondary);
}

input,
select,
textarea {
  font: inherit;
}

input[type='text'],
input[type='url'],
input[type='password'],
input:not([type]),
select,
textarea {
  width: 100%;
  border: 1px solid var(--bh-border-strong);
  background: var(--bh-surface-input);
  border-radius: 10px;
  padding: 9px 11px;
  font-size: 13px;
  color: var(--bh-text-primary);
  outline: none;
  transition: border-color 0.15s, box-shadow 0.15s;
}

textarea {
  resize: vertical;
  line-height: 1.6;
}

input:focus,
select:focus,
textarea:focus {
  border-color: var(--bh-primary);
  box-shadow: 0 0 0 3px var(--bh-shadow-focus);
}

input.inheriting {
  border-style: dashed;
  background: var(--bh-surface-inherit);
  color: var(--bh-text-muted);
}

.field-hint {
  display: block;
  font-size: 11.5px;
  color: var(--bh-text-muted);
  line-height: 1.55;
  margin-top: 0;
}

.combo-row {
  display: flex;
  align-items: center;
  gap: 10px;
  min-width: 0;
}

.combo-row .grow {
  flex: 1;
  min-width: 0;
}

.input-row {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  min-width: 0;
}

.inline-feedback {
  margin-top: 0;
}

/* ---------- 按钮 ---------- */
button {
  font-family: inherit;
}

.ghost {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  border: 1px solid var(--bh-border-strong);
  background: var(--bh-surface-input);
  border-radius: 999px;
  padding: 8px 15px;
  font-size: 12.5px;
  font-weight: 600;
  color: var(--bh-text-secondary);
  cursor: pointer;
  white-space: nowrap;
  transition: box-shadow 0.15s, background 0.15s, color 0.15s;
}

.ghost:hover:not(:disabled) {
  box-shadow: 0 4px 12px var(--bh-shadow-card);
  color: var(--bh-text-primary);
}

.ghost:disabled {
  opacity: 0.55;
  cursor: default;
}

.ghost.danger {
  color: var(--bh-danger-deep);
  border-color: var(--bh-border-danger);
  background: transparent;
}

.ghost.danger:hover:not(:disabled) {
  background: var(--bh-danger-soft);
}

.ghost.dashed {
  border-style: dashed;
  background: transparent;
}

.ghost.small {
  padding: 6px 11px;
  font-size: 11.5px;
}

.primary {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  border: 0;
  background: linear-gradient(135deg, var(--bh-primary-deep), var(--bh-primary-bright));
  color: var(--bh-text-on-accent);
  border-radius: 999px;
  padding: 9px 18px;
  font-size: 12.5px;
  font-weight: 600;
  cursor: pointer;
  box-shadow: 0 6px 16px var(--bh-shadow-accent);
}

.primary:hover {
  filter: brightness(1.05);
}

.primary:disabled {
  opacity: 0.55;
  cursor: default;
  box-shadow: none;
}

/* ---------- 高级折叠 ---------- */
.acc {
  border-top: 1px solid var(--bh-border-hairline);
}

.acc:first-child {
  border-top: 0;
}

.acc-head {
  width: 100%;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  border: 0;
  background: transparent;
  padding: 14px 20px;
  text-align: left;
  cursor: pointer;
  font-family: inherit;
}

.acc-head:hover {
  background: var(--bh-surface-inherit);
}

.acc-main {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}

.acc-title {
  font-size: 13px;
  font-weight: 600;
  color: var(--bh-text-primary);
}

.acc-desc {
  font-size: 11.5px;
  color: var(--bh-text-muted);
  margin-top: 2px;
  line-height: 1.5;
}

.chev {
  color: var(--bh-text-faint);
  font-size: 13px;
  transition: transform 0.15s;
}

.acc-head[aria-expanded='true'] .chev {
  transform: rotate(90deg);
}

.acc-body {
  padding: 0 20px 18px;
}

.acc-form {
  margin-top: 4px;
}

.acc-body .row.switch-row-plain {
  padding: 12px 0;
  border-top: 1px solid var(--bh-border-hairline);
}

.acc-body > .row.switch-row-plain:first-of-type {
  padding-top: 4px;
  border-top: 0;
}

.acc-body .row.switch-row-plain.wide {
  grid-column: 1 / -1;
}

/* ---------- 配置方案 ---------- */
.chat-endpoint-card.is-draft {
  border-color: var(--bh-primary);
  box-shadow: 0 0 0 3px var(--bh-shadow-focus), 0 10px 28px var(--bh-shadow-card);
}

.profile-draft {
  margin-bottom: 16px;
  padding-bottom: 14px;
  border-bottom: 1px dashed var(--bh-border-hairline);
}

.profile-draft-row {
  display: flex;
  align-items: flex-end;
  gap: 10px;
  flex-wrap: wrap;
}

.profile-draft-hint {
  flex: 1;
  min-width: 200px;
  margin-top: 0;
}

.profile-name-field {
  flex: 1;
  min-width: 180px;
}

.profile-warn {
  color: var(--bh-warn-deep);
}

.profile-row {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  margin-top: 10px;
}

.profile-row select {
  flex: 1;
  min-width: 160px;
}

/* ---------- 广告词库 / 备份 / 纠错统计 ---------- */
.corpus-add {
  display: flex;
  align-items: center;
  gap: 10px;
  max-width: 660px;
  margin-bottom: 10px;
}

.corpus-add .grow {
  flex: 1;
  min-width: 0;
}

.corpus-note-input {
  max-width: 660px;
  margin-bottom: 4px;
  margin-top: 0;
}

.corpus-list {
  list-style: none;
  margin: 14px 0 0;
  padding: 0;
  max-height: 260px;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.corpus-item {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 8px 12px;
  border: 1px solid var(--bh-border-hairline);
  border-radius: 10px;
  background: var(--bh-surface-item);
  font-size: 13px;
  min-width: 0;
}

.corpus-word {
  font-weight: 600;
}

.corpus-tag {
  font-size: 11px;
  color: var(--bh-primary);
  background: var(--bh-purple-soft);
  border-radius: 999px;
  padding: 2px 8px;
  white-space: nowrap;
}

.corpus-note {
  font-size: 11.5px;
  color: var(--bh-text-faint);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  flex: 1;
}

.corpus-hits {
  font-size: 11px;
  color: var(--bh-success);
  background: var(--bh-success-soft);
  border-radius: 999px;
  padding: 2px 8px;
  white-space: nowrap;
}

.corpus-hits.zero {
  color: var(--bh-text-disabled);
  background: var(--bh-purple-soft);
}

.corpus-del {
  margin-left: auto;
  border: none;
  background: transparent;
  color: var(--bh-text-disabled);
  font-size: 12px;
  cursor: pointer;
  padding: 2px 6px;
  border-radius: 6px;
  flex-shrink: 0;
}

.corpus-del:hover {
  color: var(--bh-danger);
  background: var(--bh-danger-soft);
}

.corpus-actions {
  display: flex;
  gap: 10px;
  margin-top: 14px;
  flex-wrap: wrap;
}

.corpus-batch {
  display: flex;
  flex-direction: column;
  gap: 8px;
  margin-top: 10px;
  max-width: 660px;
}

.corpus-batch-input {
  width: 100%;
}

.corpus-batch .ghost {
  align-self: flex-start;
}

.corpus-lookup {
  margin-top: 4px;
}

.corpus-lookup-body {
  max-width: 660px;
}

.lookup-time {
  width: 120px;
  flex-shrink: 0;
}

.corpus-chips {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin-top: 12px;
}

.corpus-chip {
  border: 1px solid var(--bh-border-hairline);
  background: var(--bh-surface-ghost);
  color: var(--bh-text-secondary);
  border-radius: 999px;
  padding: 6px 12px;
  font-size: 12.5px;
  cursor: pointer;
}

.corpus-chip:hover {
  border-color: var(--bh-primary);
}

.corpus-chip.on {
  color: var(--bh-primary);
  border-color: var(--bh-primary);
  background: var(--bh-purple-soft);
}

.corpus-patch {
  width: 100%;
  max-width: 660px;
  margin-top: 12px;
  font-family: ui-monospace, 'SFMono-Regular', Menlo, monospace;
  font-size: 12px;
  line-height: 1.6;
  background: var(--bh-surface-subtle);
}

.backup-actions {
  margin-top: 0;
  margin-bottom: 12px;
}

.backup-secret-row {
  padding: 0 0 14px;
  border-top: 0;
}

.backup-text {
  margin-top: 0;
}

.backup-file {
  position: relative;
  overflow: hidden;
  display: inline-flex;
  align-items: center;
}

.backup-file input {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  opacity: 0;
  cursor: pointer;
}

.corpus-stats-summary {
  margin: 12px 0 0;
  font-size: 13px;
  color: var(--bh-text-secondary);
}

.feedback-stat-list {
  max-height: 260px;
}

.feedback-stat-kind {
  font-size: 11px;
  border-radius: 999px;
  padding: 2px 8px;
  white-space: nowrap;
}

.feedback-stat-kind.notAds {
  color: var(--bh-success-deep);
  background: var(--bh-success-soft);
}

.feedback-stat-kind.missedAds {
  color: var(--bh-warn-deep);
  background: var(--bh-warn-soft);
}

.feedback-stat-link {
  color: var(--bh-primary);
  text-decoration: none;
}

.feedback-stat-link:hover {
  text-decoration: underline;
}

.feedback-stat-range {
  font-family: ui-monospace, 'SFMono-Regular', Menlo, monospace;
  font-size: 12px;
  color: var(--bh-text-secondary);
}

.feedback-stat-time {
  margin-left: auto;
  font-size: 11.5px;
  color: var(--bh-text-faint);
}

/* ---------- 反馈行（内联测试 / 方案 / 词库共用：徽标 + 文案） ---------- */
.feedback {
  display: flex;
  align-items: center;
  gap: 10px;
  margin-top: 12px;
  padding: 10px 14px;
  border-radius: 10px;
  font-size: 13px;
  line-height: 1.6;
}

.feedback .badge {
  flex: none;
  width: 18px;
  height: 18px;
  border-radius: 999px;
  border: 1px solid currentColor;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  font-size: 11px;
  font-weight: 700;
  line-height: 1;
}

.feedback.ok {
  background: var(--bh-success-soft);
  color: var(--bh-success);
  border: 1px solid var(--bh-border-success);
}

.feedback.fail {
  background: var(--bh-danger-soft);
  color: var(--bh-danger);
  border: 1px solid var(--bh-border-danger);
}

.feedback.warn {
  background: var(--bh-warn-soft);
  color: var(--bh-warn);
  border: 1px solid var(--bh-border-warn);
}

/* ---------- 诊断控制台：终端样式（黑底等宽、绿提示符、点击刷新） ---------- */
.mini-stats {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin-bottom: 14px;
}

.diag-log-actions {
  display: flex;
  gap: 10px;
  margin-bottom: 12px;
  flex-wrap: wrap;
}

.bh-terminal {
  border-radius: 12px;
  border: 1px solid var(--bh-term-border);
  background: var(--bh-term-bg);
  overflow: hidden;
  cursor: pointer;
  box-shadow: 0 8px 24px var(--bh-term-shadow);
}

.terminal-head {
  display: flex;
  align-items: center;
  gap: 7px;
  padding: 8px 14px;
  background: var(--bh-term-head);
  border-bottom: 1px solid var(--bh-term-border);
}

.terminal-dot {
  width: 10px;
  height: 10px;
  border-radius: 50%;
  background: var(--bh-term-dot);
}

.terminal-dot:first-child {
  background: var(--bh-term-dot-red);
}

.terminal-dot:nth-child(2) {
  background: var(--bh-term-dot-yellow);
}

.terminal-dot:nth-child(3) {
  background: var(--bh-term-green);
}

.terminal-title {
  margin-left: 8px;
  font-size: 12px;
  color: var(--bh-term-title);
  font-family: ui-monospace, 'SFMono-Regular', Menlo, monospace;
}

.terminal-count {
  margin-left: auto;
  font-size: 11px;
  color: var(--bh-term-dim);
  font-family: ui-monospace, 'SFMono-Regular', Menlo, monospace;
}

.terminal-body {
  max-height: 360px;
  overflow-y: auto;
  padding: 12px 14px;
  font-family: ui-monospace, 'SFMono-Regular', Menlo, monospace;
  font-size: 12px;
  line-height: 1.7;
  color: var(--bh-term-text);
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.terminal-prompt {
  color: var(--bh-term-green);
  margin-right: 6px;
}

.terminal-empty {
  color: var(--bh-term-title);
}

.terminal-divider {
  margin-top: 10px;
  padding-top: 8px;
  border-top: 1px dashed var(--bh-term-divider);
  color: var(--bh-term-title);
  font-size: 11px;
}

.terminal-cursor {
  margin-left: 4px;
  color: var(--bh-term-green);
  animation: terminal-blink 1.1s step-end infinite;
}

@keyframes terminal-blink {
  50% {
    opacity: 0;
  }
}

.diag-log-item {
  word-break: break-all;
}

.diag-log-line {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  align-items: baseline;
}

.diag-log-feature {
  color: var(--bh-term-feature);
  font-weight: 700;
}

.diag-log-kind {
  font-size: 10.5px;
  border-radius: 4px;
  padding: 0 6px;
  background: var(--bh-term-error-bg);
  color: var(--bh-term-error);
}

.diag-log-kind.parse,
.diag-log-kind.config {
  background: var(--bh-term-warn-bg);
  color: var(--bh-term-warn);
}

.diag-log-msg {
  color: var(--bh-term-text);
}

.diag-log-raw {
  margin: 2px 0 0;
  padding: 6px 10px;
  border-radius: 6px;
  background: var(--bh-term-raw-bg);
  border-left: 2px solid var(--bh-term-raw-border);
  color: var(--bh-term-raw-text);
  font-family: inherit;
  font-size: 11.5px;
  white-space: pre-wrap;
  word-break: break-all;
  max-height: 140px;
  overflow-y: auto;
}

.diag-log-meta {
  color: var(--bh-term-dim);
  font-size: 11px;
}

/* ---------- 保存条：只在服务与方案页，贴底悬浮 ---------- */
.actions {
  position: sticky;
  bottom: 16px;
  z-index: 5;
  margin-top: 20px;
  display: flex;
  align-items: center;
  gap: 12px;
  flex-wrap: wrap;
  padding: 12px 16px;
  background: var(--bh-surface-glass);
  border: 1px solid var(--bh-glass-border);
  border-radius: 16px;
  backdrop-filter: blur(22px);
  box-shadow: 0 12px 32px var(--bh-shadow-card);
}

.actions .field-hint {
  margin-top: 0;
}

.actions .feedback {
  margin-top: 0;
}

.actions-note {
  margin-left: auto;
  font-size: 11.5px;
  color: var(--bh-text-muted);
  text-align: right;
}

/* ---------- 移动端 ≤900px：侧栏变顶部导航、两列变一列、统计保留三列 ---------- */
@media (max-width: 900px) {
  .options-shell {
    flex-direction: column;
    padding: 10px;
    max-width: none;
  }

  .sidebar {
    width: 100%;
    flex: none;
    height: auto;
    position: static;
    padding: 10px 10px 9px;
    border-radius: 16px;
    overflow: visible;
  }

  .brand {
    padding: 0 4px 10px;
  }

  .brand .logo {
    width: 30px;
    height: 30px;
    flex-basis: 30px;
    font-size: 13px;
  }

  .nav-list {
    flex-direction: row;
    flex-wrap: wrap;
    gap: 4px;
    padding-bottom: 2px;
    max-width: 100%;
    min-width: 0;
  }

  .nav-group {
    display: contents;
  }

  .sidebar-section,
  .sidebar-foot {
    display: none;
  }

  .sidebar-item {
    white-space: nowrap;
    padding: 8px 11px;
    font-size: 12.5px;
    width: auto;
  }

  .content {
    flex: none;
    width: 100%;
    max-width: none;
    padding: 12px 2px 40px;
  }

  .page-head {
    margin-bottom: 16px;
  }

  .page-head h1 {
    font-size: 22px;
  }

  .section-label {
    flex-direction: column;
    align-items: flex-start;
    gap: 2px;
  }

  .section-label span {
    text-align: left;
  }

  .hero {
    grid-template-columns: 1fr;
  }

  .hero-main {
    padding: 18px 16px 16px;
  }

  .hero-stats {
    border-left: 0;
    border-top: 1px solid var(--bh-border-hairline);
  }

  .stat {
    padding: 15px 8px;
  }

  .stat-num {
    font-size: 20px;
  }

  .grid-2,
  .form-grid {
    grid-template-columns: 1fr;
  }

  .field.wide {
    grid-column: auto;
  }

  .row {
    padding: 13px 14px;
    gap: 12px;
  }

  .panel.pad {
    padding: 16px;
  }

  .permission-banner {
    padding: 14px;
  }

  .permission-restore {
    width: 100%;
  }

  .acc-head {
    padding: 12px 14px;
  }

  .acc-body {
    padding: 0 14px 14px;
  }

  .actions {
    bottom: 8px;
    padding: 10px 12px;
  }

  .actions-note {
    display: none;
  }

  .corpus-add {
    flex-wrap: wrap;
  }

  .corpus-add .grow {
    flex: 1 1 100%;
  }

  .corpus-note {
    white-space: normal;
  }
}
</style>