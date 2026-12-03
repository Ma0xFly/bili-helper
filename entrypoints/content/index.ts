import 'uno.css'
import './ui/overlay.css'
import { defineContentScript } from 'wxt/utils/define-content-script'
import { createShadowRootUi } from 'wxt/utils/content-script-ui/shadow-root'
import { createApp, watch } from 'vue'
import { browser } from 'wxt/browser'
import App from './ui/App.vue'
import PanelApp from './ui/panel/PanelApp.vue'
import { ui } from '../../modules/content/ui-state'
import { AdSkipController } from '../../modules/content/ad-skip-controller'
import type { PlayerAdapter, TimerApi } from '../../modules/content/ad-skip-controller'
import { barEffectivelyVisible, MarksBoxTracker } from '../../modules/content/marks-box'
import { NativeMarksInjector } from '../../modules/content/native-marks'
import {
  SiteLoop,
  formatStartupDiagnostic,
  formatWakeDiagnostic,
  type SiteWakeReason,
} from '../../modules/content/site-loop'
import {
  OverlayGeometryTracker,
  syncOverlayGeometry,
} from '../../modules/content/overlay-geometry'
import { createMutationBatch } from '../../modules/shared/mutation-batch'
import { readAdFeedback, writeAdFeedback } from '../../modules/content/ad-feedback'
import { readChapterCache, writeChapterCache } from '../../modules/content/chapters'
import { ChapterSync } from '../../modules/content/chapter-sync'
import { readAiSettings } from '../../modules/settings'
import type { AiSettings } from '../../modules/settings'
import { resolveBackend } from '../../modules/ai/backend/resolve'
import {
  collectComments,
  collectDanmaku,
  collectSubtitles,
  collectVideoMeta,
  collectViewPoints,
} from '../../modules/video'
import { recordSkipped } from '../../modules/content/stats'
import {
  createDefaultPanelPlacementDom,
  isWatchlaterSurfaceHref,
  PanelPlacementController,
} from '../../modules/content/panel-placement'
import {
  normalizePanelLayout,
  panelSidebarWidth,
  resolvePanelForm,
} from '../../modules/content/panel-layout'
import { panel, panelActions, panelBackoffMs, panelVisibleNow } from '../../modules/content/panel-state'
import {
  MSG_AD_SKIP_PAGE_STATE,
  MSG_AD_SKIP_PAGE_TOGGLE,
  MSG_OPEN_OPTIONS,
  MSG_PANEL_PAGE_STATE,
  MSG_PANEL_PAGE_TOGGLE,
  isKnownMessage,
  isPanelMessage,
} from '../../modules/content/protocol'
import type {
  AdSkipToggleRequest,
  PanelPageState,
  PanelToggleRequest,
  PanelToggleResponse,
} from '../../modules/content/protocol'
import { extractBvidFromUrl } from '../../modules/video/collectors'
import { NET_RELAY_PORT_NAME, setNetRelayConnect } from '../../modules/ai/llm/net-relay'

/** 内容脚本启动计时锚点：模块求值即取，覆盖面板挂载/设置读回/站点循环首拍的全过程。 */
const CONTENT_SCRIPT_STARTED_AT = performance.now()
/** 启动期「有未完成工作」的紧凑节拍窗口：面板落位/章节采集完成后自动退回 8s 兜底。 */
const SETTLE_WINDOW_MS = 20_000
/** 空闲诊断节拍：周期性打印唤醒计数，便于真机前后对比空闲功耗。 */
const WAKE_DIAGNOSTIC_INTERVAL_MS = 60_000

/**
 * 打开扩展设置页：内容脚本上下文没有 runtime.openOptionsPage（仅扩展页/后台可用），
 * 经后台代开；后台不可达或代开失败（极少见）时回退直接开设置页 URL。
 * runtime.getURL 运行时在内容脚本可用，只是 wxt 的类型把它从该上下文抠掉了，断言补回。
 */
function openOptionsViaBackground(): void {
  const optionsUrl = (browser.runtime as unknown as { getURL: (path: string) => string }).getURL(
    '/options.html',
  )
  void browser.runtime
    .sendMessage({ type: MSG_OPEN_OPTIONS })
    .then((response: unknown) => {
      if ((response as { ok?: unknown } | undefined)?.ok === true) return
      window.open(optionsUrl, '_blank')
    })
    .catch(() => {
      window.open(optionsUrl, '_blank')
    })
}

// 一切注入 UI 寄居 Shadow DOM。cssInjectionMode:"ui" 让引入的 overlay.css/uno.css
// 经 createShadowRootUi 注入 shadow root，与 B 站页面样式完全隔离。
// 本文件只做接线：状态机在 modules/content/ad-skip-controller 与 modules/content/panel-placement
// （可注入依赖、可单测）。
export default defineContentScript({
  // 稍后再看两入口与视频页同栈：列表播放页 /list/*、首页 WatchLater tab 深链与 SPA 入口。
  // Chrome match pattern 用 path+query 参与匹配（fragment 忽略）：裸 / 只匹配无 query 的
  // 首页（SPA pushState 入口——脚本必须先在页面里，稍后再看 tab 是首页上的站内切换），
  // 带 query 的深链必须显式列出；page 参数未必紧跟 ?（/?spm_id_from=x&page=WatchLater、
  // /index.html?page=WatchLater）——用 ?*page=WatchLater* 通配兜住任意参数序。
  // 注意通配按子串匹配，非参数精确命中；非稍后看面由运行时休眠门兜住。
  matches: [
    'https://www.bilibili.com/video/*',
    'https://www.bilibili.com/list/*',
    'https://www.bilibili.com/',
    'https://www.bilibili.com/index.html',
    'https://www.bilibili.com/?*page=WatchLater*',
    'https://www.bilibili.com/index.html?*page=WatchLater*',
  ],
  cssInjectionMode: 'ui',
  async main(ctx) {
    // AI 直连流量改走后台代取：内容脚本运行在页面源上，跨域 fetch 受页面 CORS 约束
    // （端点不放行 B 站源就永远连不上）；后台 SW 带 host_permissions 豁免 CORS。
    // 必须在任何 AI 调用发生前装配（import 期即可，main 开头做同样保险）。
    setNetRelayConnect(() => browser.runtime.connect({ name: NET_RELAY_PORT_NAME }))
    let uiMount: Awaited<ReturnType<typeof createShadowRootUi<HTMLElement>>> | null = null
    // 面板独立宿主：文档流内联（插进 B 站右栏），与覆盖层 host（fixed 铺满视口）分开。
    let panelMount: Awaited<ReturnType<typeof createShadowRootUi<HTMLElement>>> | null = null
    try {
      uiMount = await createShadowRootUi<HTMLElement>(ctx, {
        name: 'bili-helper-anchor',
        position: 'inline',
        anchor: 'body',
        append: 'last',
        onMount(container, _shadow, shadowHost) {
          // 宿主铺满视口但指针事件穿透；浮层内容（提示条/标记/chip）各自开启事件。
          Object.assign(shadowHost.style, {
            position: 'fixed',
            inset: '0',
            width: '100%',
            height: '100%',
            pointerEvents: 'none',
            zIndex: '2147483000',
          })
          Object.assign(container.style, { width: '100%', height: '100%' })
          createApp(App).mount(container)
          return shadowHost
        },
      })
      uiMount.mount()
    } catch {
      // 页面早导航等场景下宿主已不可用：静默放弃，不影响宿主页。
      return
    }

    // 面板宿主：WXT mount 只占位（body 末尾、隐藏），落位成功才挂载面板应用——
    // 原版同款生命周期：先落位、后挂应用；落位插入的是原版同款普通 div 宿主
    // （.bili-helper-ai-panel-host），WXT 的 shadow 宿主作为其子节点。
    // 「先落位后挂应用」的一次性挂载守卫在 panel-placement 状态机里（首次落位成功才调 mountPanelApp）。
    let panelContainer: HTMLElement | null = null
    try {
      panelMount = await createShadowRootUi<HTMLElement>(ctx, {
        name: 'bili-helper-panel-anchor',
        position: 'inline',
        anchor: 'body',
        append: 'last',
        onMount(container, _shadow, shadowHost) {
          // 落位前隐藏（WXT 把宿主暂挂在 body 末尾）；移进右栏 wrapper 时恢复。
          panelContainer = container
          Object.assign(shadowHost.style, { display: 'none' })
          return shadowHost
        },
      })
      panelMount.mount()
    } catch {
      // 面板挂不上不影响广告浮层族（提示条/标记/chip 照常工作）。
    }

    // ---------- 播放器定位器（真实 DOM） ----------
    const PLAYER_SELECTORS = ['.bpx-player-container', '#bilibili-player', '.bilibili-player']
    const VIDEO_SELECTORS = [
      '.bpx-player-container video',
      '#bilibili-player video',
      '.bilibili-player video',
    ]
    const PROGRESS_SELECTORS = [
      '.bpx-player-progress-schedule-inner',
      '.bpx-player-progress-schedule',
      '.bpx-player-progress',
    ]

    function findVideo(): HTMLVideoElement | null {
      for (const selector of VIDEO_SELECTORS) {
        const el = window.document.querySelector<HTMLVideoElement>(selector)
        if (el) return el
      }
      return null
    }

    /** 等播放器出现：loadedmetadata 事件驱动 + 一次超时兜底（不再 300ms 轮询）。 */
    async function waitForVideo(timeoutMs: number): Promise<HTMLVideoElement | null> {
      const found = findVideo()
      if (found) return found
      return new Promise((resolve) => {
        let settled = false
        const finish = (video: HTMLVideoElement | null): void => {
          if (settled) return
          settled = true
          window.document.removeEventListener('loadedmetadata', onMetadata, true)
          window.clearTimeout(timer)
          resolve(video)
        }
        const onMetadata = (): void => finish(findVideo())
        window.document.addEventListener('loadedmetadata', onMetadata, true)
        const timer = window.setTimeout(() => finish(findVideo()), timeoutMs)
      })
    }

    function findPlayerContainer(video: HTMLVideoElement): HTMLElement | null {
      return (video.closest(PLAYER_SELECTORS.join(',')) as HTMLElement | null) ?? null
    }

    function findProgressElement(container: HTMLElement | null): HTMLElement | null {
      return (
        container?.querySelector<HTMLElement>(PROGRESS_SELECTORS.join(',')) ??
        window.document.querySelector<HTMLElement>(PROGRESS_SELECTORS.join(',')) ??
        null
      )
    }

    /** 去广告控制器与章节标记共用的定位面。 */
    const playerAdapter: PlayerAdapter = {
      findVideo,
      waitForVideo,
      findPlayerContainer,
      findProgressElement,
    }

    const timers: TimerApi = {
      setTimeout: (handler, ms) => window.setTimeout(handler, ms),
      clearTimeout: (id) => window.clearTimeout(id),
      setInterval: (handler, ms) => window.setInterval(handler, ms),
      clearInterval: (id) => window.clearInterval(id),
    }

    // B 站夜间模式：class 标记优先，无标记时以 body 背景亮度判定；
    // 透明（alpha=0）背景视为不可判定，沿用当前状态，不做暗色误判。
    function isDarkMode(): boolean {
      const root = window.document.documentElement
      const className = typeof root?.className === 'string' ? root.className : ''
      if (/(dark|night|__night|theme-dark)/i.test(className)) return true
      try {
        const background = window.getComputedStyle(window.document.body).backgroundColor
        const match = background.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?\)/)
        if (match) {
          if (match[4] !== undefined && Number(match[4]) === 0) return ui.dark
          const luminance =
            0.2126 * Number(match[1]) + 0.7152 * Number(match[2]) + 0.0722 * Number(match[3])
          return luminance < 90
        }
      } catch {
        // 样式读取失败：沿用当前状态。
      }
      return ui.dark
    }

    // ---------- 控制器 ----------
    const controller = new AdSkipController({
      timers,
      now: () => Date.now(),
      player: playerAdapter,
      pageHref: () => window.location.href,
      isDark: isDarkMode,
      collectVideoMeta,
      collectSubtitles,
      collectDanmaku,
      readSettings: readAiSettings,
      createBackend: (settings, hooks) => resolveBackend(settings, hooks),
      recordSkipped,
      openOptions: openOptionsViaBackground,
      readFeedback: (bvid, cid) => readAdFeedback(bvid, cid),
      writeFeedback: (bvid, feedback) => writeAdFeedback(bvid, feedback),
    })

    // ---------- 章节标记（官方看点 + AI 总结时间线 → 进度条刻度，点击跳转） ----------
    // 官方看点零 token（player 接口）；AI 时间线只在用户手动点总结后出现，并按 bvid:cid
    // 缓存——总结花过 token，时间线不能随刷新蒸发。
    //
    // ADR-0025 实现：广告/章节两套 MarksBoxTracker 合并为一套，且只在「原生注入不可用」的
    // 回退形态下启动轮询；原生标记正常时标记长在进度条里，不需要任何几何轮询。
    /** 回退标记是否相关：原生注入不可用且确实有标记数据（两处共用同一谓词）。 */
    function fallbackMarksRelevant(): boolean {
      return !ui.nativeMarksActive && (ui.marks.length > 0 || ui.chapterMarks.length > 0)
    }

    const fallbackMarksBox = new MarksBoxTracker({
      timers,
      player: playerAdapter,
      getVideo: findVideo,
      isRelevant: fallbackMarksRelevant,
    })

    function syncFallbackMarksBox(): void {
      if (!fallbackMarksRelevant()) {
        fallbackMarksBox.stop()
        return
      }
      fallbackMarksBox.start()
      fallbackMarksBox.syncNow()
    }

    /** 浮层几何（悬停提示/提示条/chip 的定位基准）：与「有没有广告」无关。 */
    function syncOverlay(): void {
      syncOverlayGeometry({ player: playerAdapter, getVideo: findVideo })
    }

    // 滚动/缩放时浮层几何必须跟上：事件驱动 + rAF 节流（只在浮层可见时测量）。
    const overlayGeometry = new OverlayGeometryTracker({
      player: playerAdapter,
      getVideo: findVideo,
      requestFrame: (callback) => window.requestAnimationFrame(callback),
      cancelFrame: (id) => window.cancelAnimationFrame(id),
    })

    // ---------- 标记原生一体化：注入 B 站进度条本体 ----------
    // 广告底段与章节刻度长在原生条里（视觉层 pointer-events:none；命中区 ±6px 承接点击并
    // stopPropagation，拖拽/悬停预览仍归原生条），悬停提示仍由 Shadow 浮层渲染、注入层驱动。
    // 注入失败（B 站改版）自动回退旧几何镜像形态。
    const nativeMarks = new NativeMarksInjector({
      timers,
      player: playerAdapter,
      getVideo: findVideo,
      getMarks: () => ui.marks,
      getChapters: () => ui.chapterMarks,
      getDark: () => ui.dark,
      seek: (seconds) => {
        const video = findVideo()
        if (!video) return
        try {
          video.currentTime = seconds
        } catch {
          // 播放器拒绝 seek：静默忽略。
        }
      },
      requestFrame: (callback) => window.requestAnimationFrame(callback),
      cancelFrame: (id) => window.cancelAnimationFrame(id),
      // 悬停提示与原生控制层同源：控制层淡出（opacity/visibility）即不可见。
      isBarVisible: () => {
        const video = findVideo()
        const container = video ? findPlayerContainer(video) : null
        const bar = findProgressElement(container)
        return !bar || barEffectivelyVisible(bar, container)
      },
      isDocumentHidden: () => window.document.hidden,
    })
    // 数据/亮暗变化即时重渲染（deep：mark.done 原位翻转也要跟上）；兜底由注入层定时同步承担。
    watch(
      () => [ui.marks, ui.chapterMarks, ui.dark],
      () => {
        nativeMarks.sync()
        syncFallbackMarksBox()
      },
      { deep: true },
    )
    // 提示卡跨过原生预览区时的保活（指针离开进度条、进入提示卡的间隙防闪没）。
    ui.actions.keepBarHover = () => nativeMarks.keepHover()
    ui.actions.endBarHover = () => nativeMarks.endHover()

    function chapterTotalSeconds(): number {
      const video = findVideo()
      const duration = video?.duration
      return typeof duration === 'number' && Number.isFinite(duration) && duration > 0
        ? duration
        : 0
    }

    // 采集/失效/几何重算的状态机在 modules/content/chapter-sync（可单测）：
    //   - bvid 变化（含 popstate 后退）立即清空旧刻度与旧总结镜像，异步回调核对 bvid 后落位；
    //   - 时长变化（durationchange/loadedmetadata/首次 play 唤醒）只重算百分比、不重新采集，
    //     覆盖「章节数据先到、video metadata 后到」的时序（否则刻度全 0% 且不重算）。
    const chapterSync = new ChapterSync({
      pageHref: () => window.location.href,
      totalSeconds: chapterTotalSeconds,
      collectVideoMeta,
      collectViewPoints,
      readCache: readChapterCache,
      writeCache: writeChapterCache,
      publish: (marks) => {
        ui.chapterMarks = marks
        syncFallbackMarksBox()
      },
      clearSummary: () => {
        ui.summarySegments = []
      },
      log: (message) => console.info(message),
    })

    // 总结生成成功（SummaryTab 镜像 ui.summarySegments）→ 缓存时间线 + 重上章节条。
    watch(
      () => ui.summarySegments,
      (segments) => chapterSync.onSummaryChanged(segments),
    )

    // ---------- 消息接线 ----------
    // 面板动作注入：跳播/打开设置/端口调用（always 经 resolveBackend 唯一分派）。
    panelActions.seek = (seconds) => {
      const video = findVideo()
      if (!video) return // 无播放器 → 忽略
      try {
        video.currentTime = seconds
      } catch {
        // 播放器拒绝 seek：静默忽略。
      }
    }
    // 章节标记点击跳转复用面板跳播（同一个 video 元素、同一套失败静默）。
    ui.actions.onSeek = (seconds) => panelActions.seek(seconds)
    panelActions.openSettings = openOptionsViaBackground
    panelActions.summarize = async (input) => {
      const settings = await readAiSettings()
      return resolveBackend(settings).summarize(input)
    }
    panelActions.chat = async (input, handlers) => {
      const settings = await readAiSettings()
      return resolveBackend(settings).chat(input, handlers)
    }
    // 形态切换（内嵌 ⇄ 侧栏，ADR-0029）：偏好存 storage.local 单独键（不进配置备份/同步）。
    panelActions.setLayout = (next) => {
      const layout = normalizePanelLayout(next)
      if (panel.layout === layout) return
      panel.layout = layout
      void browser.storage.local
        .set({ panelLayout: layout })
        .catch(() => {
          // 偏好写失败静默：本次会话仍按用户选择渲染。
        })
      placement.tick()
      syncFullscreenSidebarSpace()
    }

    // ---------- 面板会话：懒采集上下文（视频/字幕/弹幕/评论）供总结/提问使用 ----------
    // 只在面板实际可见（设置读回 + 总开关/页内开关）且页面可见（非后台标签）时采集；
    // 退避按 bvid 记忆（导航即重置，SPA 快切不困在旧冷却里），失败指数退避带封顶。
    let panelCollectFailures = 0
    let panelNextCollectAt = 0
    let panelCollectBvid: string | null = null
    let panelCollecting = false

    function panelShownNow(): boolean {
      return panelVisibleNow(panel, window.document.visibilityState === 'visible')
    }

    /** 换视频/离开视频页：复位会话与 ui 镜像（旧视频广告不得并入新视频时间线）。 */
    function resetPanelSession(): void {
      panel.session = null
      panel.collectError = false
      ui.currentTime = 0
      ui.ads = []
    }

    async function syncPanelSession(): Promise<void> {
      if (!panelShownNow()) return
      const bvid = extractBvidFromUrl(window.location.href)
      if (!bvid) {
        if (panel.session !== null) resetPanelSession()
        return
      }
      const sessionBvid = panel.session?.bvid
      if (sessionBvid === bvid) return
      // SPA 换视频：旧会话立即失效（tab 按 bvid 键控重建）；退避换 bvid 立即重置。
      if (sessionBvid !== undefined && sessionBvid !== null) resetPanelSession()
      if (panelCollectBvid !== bvid) {
        panelCollectBvid = bvid
        panelCollectFailures = 0
        panelNextCollectAt = 0
        panel.collectError = false
      }
      if (panelCollecting) return
      const nowMs = Date.now()
      if (nowMs < panelNextCollectAt) return
      panelNextCollectAt = nowMs + panelBackoffMs(panelCollectFailures)
      panelCollecting = true
      try {
        const meta = await collectVideoMeta()
        const currentBvid = extractBvidFromUrl(window.location.href)
        if (currentBvid !== bvid) return // 过时回调：导航已变，丢弃（新导航会重新采集）。
        if (!meta || meta.bvid !== bvid) {
          // 视频元数据失败 = 硬失败：面板错误态 + 重试按钮，退避后自动重试。
          panelCollectFailures += 1
          panel.collectError = true
          return
        }
        // 单源失败不硬失败：allSettled 拼部分上下文（字幕/弹幕/评论各自独立降级为空）。
        const [subtitles, danmaku, comments] = await Promise.allSettled([
          collectSubtitles(meta),
          collectDanmaku(meta),
          collectComments(meta),
        ])
        const finalBvid = extractBvidFromUrl(window.location.href)
        if (finalBvid !== bvid) return // 过时采集回调：不覆盖新会话。
        panel.collectError = false
        panelCollectFailures = 0
        panel.session = {
          bvid: meta.bvid,
          title: meta.title,
          context: {
            video: meta,
            subtitles: subtitles.status === 'fulfilled' ? subtitles.value : [],
            danmaku: danmaku.status === 'fulfilled' ? danmaku.value : [],
            comments: comments.status === 'fulfilled' ? comments.value : [],
          },
        }
      } catch {
        // 元数据读取抛错等意外：按硬失败对待（退避重试）。
        panelCollectFailures += 1
        panel.collectError = true
      } finally {
        panelCollecting = false
      }
    }

    // 重试按钮：清退避后立即再采（per-bvid 冷却一并清零）。
    panelActions.retryCollection = () => {
      panel.collectError = false
      panelCollectFailures = 0
      panelNextCollectAt = 0
      void syncPanelSession()
    }

    // ---------- 面板落位/浮动 dock（状态机在 modules/content/panel-placement，可注入依赖、可单测） ----------
    // 原版（bili-helper 旧产物）同款方法：就绪三重门（整页 load→评论探针→右栏静止）+
    // up 卡/弹幕框锚点 + 800ms 淡入；稍后再看扩展：/list/* 走列表模式（锚
    // .playlist-container--right 内部最前即播放列表上方，跳评论探针门），首页 WatchLater tab
    // 等未知布局由浮动 dock 兜底（已知稍后看面且内联容器持续缺失 12s；视频页永不触发）。

    const placement = new PanelPlacementController({
      timers,
      now: () => Date.now(),
      doc: () => window.document,
      pageHref: () => window.location.href,
      dom: createDefaultPanelPlacementDom(() => window.document),
      findVideo,
      panelShown: panelShownNow,
      // 生效形态（全屏强制侧栏）与侧栏宿主目标/宽度：与全屏让位共用同一算法。
      getForm: () => resolvePanelForm(panel.layout, panel.fullscreen),
      getFullscreenElement: () => window.document.fullscreenElement,
      getSidebarWidth: () => panelSidebarWidth(window.innerWidth),
      // 已知稍后看面判定（dock 触发面）：panel-placement 导出的纯函数（可单测）。
      isWatchlaterSurface: () => isWatchlaterSurfaceHref(window.location.href),
      getHost: () => (panelMount && panelContainer ? panelMount.shadowHost : null),
      mountPanelApp: () => {
        if (panelContainer) createApp(PanelApp).mount(panelContainer)
      },
    })

    // 周期检查驱动就绪三重门与失位重插（原版为 500ms 重试链 + 观察器，这里以 1.5s 周期承担）。
    placement.tick()

    // 形态/收起变化：立即重落位，并同步全屏让位宽度（面板头按钮直接改 panel 状态）。
    watch(
      () => [panel.layout, panel.collapsed, panel.fullscreen],
      () => {
        placement.tick()
        syncFullscreenSidebarSpace()
      },
    )

    function getPanelPageState(): PanelPageState {
      return { available: true, pageEnabled: panel.pageEnabled, masterEnabled: panel.masterEnabled }
    }

    function handlePanelToggleMessage(enabled: unknown): PanelToggleResponse {
      if (typeof enabled === 'boolean') {
        panel.pageEnabled = enabled
        if (panel.pageEnabled) void syncPanelSession()
      }
      return { ok: typeof enabled === 'boolean', state: getPanelPageState() }
    }

    browser.runtime.onMessage.addListener((message: unknown) => {
      if (isPanelMessage(message)) {
        if (message.type === MSG_PANEL_PAGE_STATE) return Promise.resolve(getPanelPageState())
        return Promise.resolve(handlePanelToggleMessage((message as PanelToggleRequest).enabled))
      }
      if (!isKnownMessage(message)) return undefined
      if (message.type === MSG_AD_SKIP_PAGE_STATE) {
        return Promise.resolve(controller.getState())
      }
      return Promise.resolve(
        controller.handleToggleMessage((message as AdSkipToggleRequest).enabled),
      )
    })

    // ---------- 设置同步 ----------
    browser.storage.onChanged.addListener((changes, area) => {
      if (area !== 'sync') return
      const next = changes.aiAssistantSettings?.newValue as Partial<AiSettings> | undefined
      if (next && typeof next.adSkipEnabled === 'boolean') {
        controller.syncMasterEnabled(next.adSkipEnabled)
      }
      if (next && (next.mode === 'local' || next.mode === 'server' || next.mode === 'auto')) {
        // 面板错误文案读运行模式：auto 的「流开始前已回退 / 流已开始不重试」要靠它区分。
        panel.mode = next.mode
      }
      if (next && typeof next.panelEnabled === 'boolean') {
        panel.masterEnabled = next.panelEnabled
        if (panel.masterEnabled) void syncPanelSession()
      }
      if (next && typeof next.chapterMarksEnabled === 'boolean') {
        // 关闭立即清空；重新开启重跑采集（缓存请求免网络重复）。
        chapterSync.setEnabled(next.chapterMarksEnabled)
      }
    })

    // ---------- 站点循环：事件驱动 + 低频兜底（替代 1.5s 全量轮询） ----------
    // 唤醒来源：媒体事件（loadedmetadata/durationchange/play/pause）、全屏/可见性变化、
    // 主世界广播的 SPA 路由事件（intercept.content.ts patch history）；8s 兜底只做保险。
    // 面板落位/章节采集未完成的启动期用 1.5s 紧凑节拍，完成后自动退回 8s。
    let settleDeadline = Date.now() + SETTLE_WINDOW_MS

    function sitePending(): boolean {
      if (Date.now() > settleDeadline) return false
      const placementState = placement.debugState()
      const placementPending =
        placementState.mode !== 'none' &&
        !placementState.inlineConnected &&
        !placementState.dockConnected
      return placementPending || chapterSync.pending()
    }

    function updatePanelTime(): void {
      if (!panel.masterEnabled || !panel.pageEnabled) return
      const video = findVideo()
      if (video) ui.currentTime = video.currentTime
    }

    function siteWake(reason: SiteWakeReason): void {
      if (reason === 'route' || reason === 'loadedmetadata' || reason === 'durationchange') {
        settleDeadline = Date.now() + SETTLE_WINDOW_MS
      }
      controller.retryIfNeeded()
      controller.checkNavigation()
      controller.requestRemesh()
      syncOverlay()
      void syncPanelSession()
      void chapterSync.sync()
      // 时长就绪/变化（durationchange/loadedmetadata/首次 play 都经站点循环唤醒）：
      // 章节数据可能先到，这里按最新总时长重算刻度百分比（只算几何，不重新采集）。
      chapterSync.refreshGeometry()
      placement.tick()
      nativeMarks.wake()
      nativeMarks.syncHoverVisibility()
      if (reason === 'pause') fallbackMarksBox.stop()
      else syncFallbackMarksBox()
      updatePanelTime()
    }

    const siteLoop = new SiteLoop({
      timers,
      doc: window.document,
      win: window,
      video: () => findVideo(),
      onWake: siteWake,
      pending: sitePending,
    })

    // 根节点 class 变化（夜间模式/SPA 换面）与播放器重挂：微批一次处理，不再逐条回调。
    const documentObserver = createMutationBatch(() => {
      controller.applyDark()
      controller.checkNavigation()
      syncFallbackMarksBox()
      syncOverlay()
    })
    documentObserver.observe(window.document.documentElement, {
      attributes: true,
      attributeFilter: ['class'],
      childList: true,
    })

    // 播放进度事件驱动（替代 500ms 轮询）：面板「当前播放段高亮」数据源。
    window.document.addEventListener('timeupdate', updatePanelTime, true)
    window.document.addEventListener('seeked', updatePanelTime, true)

    // ---------- 全屏：浮层宿主迁移 + 侧栏形态让位（ADR-0029） ----------
    // 真全屏时只有 fullscreenElement 内的节点才渲染：覆盖层宿主与侧栏宿主都必须迁进去。
    // 侧栏展开时把播放器主区域收窄、右侧让出一列（真机实测控件/弹幕/进度条自适应），
    // 收起/退出全屏必须还原并 dispatch resize（否则普通布局被压窄）。
    let fsSidebarApplied: { area: HTMLElement; prevWidth: string; prevFlex: string } | null = null
    let fsSidebarWidthPx = 0

    function clearFullscreenSidebarSpace(): void {
      if (!fsSidebarApplied) return
      fsSidebarApplied.area.style.width = fsSidebarApplied.prevWidth
      fsSidebarApplied.area.style.flex = fsSidebarApplied.prevFlex
      fsSidebarApplied = null
      fsSidebarWidthPx = 0
      window.dispatchEvent(new Event('resize'))
    }

    function syncFullscreenSidebarSpace(): void {
      const fullscreen = window.document.fullscreenElement
      const reserve =
        fullscreen !== null &&
        resolvePanelForm(panel.layout, true) === 'sidebar' &&
        !panel.collapsed &&
        panelShownNow()
      const area = fullscreen?.querySelector<HTMLElement>('.bpx-player-primary-area') ?? null
      if (!reserve || !area) {
        clearFullscreenSidebarSpace()
        return
      }
      if (fsSidebarApplied && fsSidebarApplied.area !== area) clearFullscreenSidebarSpace()
      if (!fsSidebarApplied) {
        fsSidebarApplied = { area, prevWidth: area.style.width, prevFlex: area.style.flex }
      }
      const width = panelSidebarWidth(window.innerWidth)
      if (fsSidebarWidthPx === width && area.style.width !== '') return
      fsSidebarWidthPx = width
      area.style.width = `calc(100% - ${width}px)`
      area.style.flex = '0 0 auto'
      window.dispatchEvent(new Event('resize'))
    }

    const onFullscreenChange = (): void => {
      panel.fullscreen = window.document.fullscreenElement !== null
      const host = uiMount?.shadowHost
      if (host) {
        const fullscreen = window.document.fullscreenElement
        try {
          if (fullscreen && host.parentElement !== fullscreen) {
            fullscreen.appendChild(host)
          } else if (!fullscreen && host.parentElement !== window.document.body) {
            window.document.body.appendChild(host)
          }
        } catch {
          // 全屏元素不可用/已被移除：留在原宿主，不做任何 UI 打扰。
        }
      }
      placement.tick()
      syncFullscreenSidebarSpace()
      controller.requestRemesh()
      fallbackMarksBox.requestRemesh()
      syncOverlay()
      nativeMarks.recheck()
    }
    window.document.addEventListener('fullscreenchange', onFullscreenChange)

    // 扩展重载/失效：摘掉注入进原生条的节点与样式，内联面板 wrapper 与浮动 dock wrapper
    // 一并从宿主 DOM 移除（不留空壳；Shadow 浮层随宿主自生自灭）。
    ctx.onInvalidated(() => {
      clearFullscreenSidebarSpace()
      siteLoop.stop()
      documentObserver.disconnect()
      fallbackMarksBox.stop()
      nativeMarks.dispose()
      overlayGeometry.stop()
      placement.dispose()
    })

    // ---------- 面板启动：设置读回前保持隐藏（panelEnabled=false 不闪现），再读开关并首采 ----------
    try {
      const initialSettings = await readAiSettings()
      panel.masterEnabled = initialSettings.panelEnabled
      panel.mode = initialSettings.mode
      chapterSync.setEnabled(initialSettings.chapterMarksEnabled)
    } catch {
      // 读取失败保留默认 true（被动 UI 无惊扰），用户可在设置页切换。
    }
    try {
      const storedLayout = await browser.storage.local.get({ panelLayout: 'inline' })
      panel.layout = normalizePanelLayout(storedLayout.panelLayout)
    } catch {
      // 偏好读取失败：保持默认内嵌形态。
    }
    panel.ready = true
    syncOverlay()
    overlayGeometry.start()
    void syncPanelSession()
    void chapterSync.sync()

    void controller.start()
    nativeMarks.start()
    syncFallbackMarksBox()
    siteLoop.start()
    // 启动与空闲诊断输出：启动耗时为「模块加载 → 站点循环首拍」的全过程；
    // 唤醒计数周期打印（60s），真机上线前后对比空闲功耗、确认没有高频轮询残留。
    console.info(formatStartupDiagnostic(performance.now() - CONTENT_SCRIPT_STARTED_AT))
    const wakeDiagnosticTimer = window.setInterval(() => {
      if (!siteLoop.active) return
      console.info(formatWakeDiagnostic(siteLoop.stats()))
    }, WAKE_DIAGNOSTIC_INTERVAL_MS)
    ctx.onInvalidated(() => window.clearInterval(wakeDiagnosticTimer))
  },
})