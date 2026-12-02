// 功能组内容脚本（第二阶段：过滤视频 / 布局优化 / 功能增强）。
// 与 AI 助手栈（entrypoints/content/index.ts，视频页专属）完全独立：这份脚本覆盖
// 首页与视频页两个注入面，跑 FeatureManager 按「注入面 + 开关」编排功能运行时；
// 功能运行时在各功能故事（Epic 2–4）里注册，注册表为空时管理器空转、页面零开销。
// SPA 首页 ⇄ 视频页的启停由管理器的导航节拍与配置订阅共同驱动。

import { defineContentScript } from 'wxt/utils/define-content-script'
import { browser } from 'wxt/browser'
import { FEATURE_IDS, FEATURE_STORAGE_KEY, readFeatureConfigs } from '../modules/features/config'
import type { FeatureConfigMap } from '../modules/features/config'
import { FeatureManager } from '../modules/features/manager'
import { onFilterLogEvent, pushInterceptConfigs } from '../modules/features/intercept/protocol'
import type { SerializedFeatureConfigs } from '../modules/features/intercept/protocol'
import { appendFilterLogEntries } from '../modules/features/filter/filter-log'
import { createAdVideoBlocker } from '../modules/features/blockers/ad-video'
import { createPromotedVideoBlocker } from '../modules/features/blockers/promoted-video'
import { createLabelVideoBlocker } from '../modules/features/blockers/label-video'
import { createSteplessRateRuntime } from '../modules/features/enhance/stepless-rate'
import { createPageDarkRuntime } from '../modules/features/enhance/page-dark'
import { subscribeRouteEvents } from '../modules/shared/route-events'

/** FeatureConfigMap → 主世界线协议（纯 JSON；函数过不了 postMessage）。 */
function toInterceptPayload(map: FeatureConfigMap): SerializedFeatureConfigs {
  const payload: SerializedFeatureConfigs = {}
  for (const id of FEATURE_IDS) {
    payload[id] = { enabled: map[id].enabled, config: map[id].config as Record<string, unknown> }
  }
  return payload
}

export default defineContentScript({
  matches: [
    'https://www.bilibili.com/',
    'https://www.bilibili.com/index.html',
    // 首页 query 深链（如 /?page=WatchLater）：Chrome match pattern 用 path+query 参与匹配，
    // 裸 / 模式匹配不到带 query 的首页 URL，必须显式列出；page 参数未必紧跟 ?
    // （/?spm_id_from=x&page=…、/index.html?page=…）——与裸 / 同款用 ?*page= 通配兜住任意参数序。
    // 注意通配按子串匹配，非参数精确命中；非稍后看面由运行时休眠门兜住。
    'https://www.bilibili.com/?*page=*',
    'https://www.bilibili.com/index.html?*page=*',
    'https://www.bilibili.com/video/*',
    'https://www.bilibili.com/list/*',
    'https://www.bilibili.com/v/popular/*',
    'https://search.bilibili.com/*',
  ],
  async main() {
    // 主世界拦截器需要配置（videoFilter 的规则、换一换的开关…），但主世界没有 chrome API：
    // 启动时广播一次，此后每次 storage 变化再广播（主世界收到即重建拦截规则）。
    const broadcastConfigs = async (): Promise<void> => {
      try {
        pushInterceptConfigs(window, toInterceptPayload(await readFeatureConfigs()))
      } catch {
        // 广播失败保持主世界现状，下一次变化再试。
      }
    }
    const onStorageChanged = (
      changes: Record<string, unknown>,
      area: string,
    ): void => {
      if (area === 'local' && FEATURE_STORAGE_KEY in changes) void broadcastConfigs()
    }
    browser.storage.onChanged.addListener(onStorageChanged)

    const manager = new FeatureManager({
      readConfigs: readFeatureConfigs,
      getHref: () => window.location.href,
      setInterval: (handler, ms) => window.setInterval(handler, ms),
      clearInterval: (id) => window.clearInterval(id),
      // 导航从 1.5s 轮询改为「路由事件即时 + 8s 兜底」（#18 内容脚本收敛）。
      subscribeNavigation: (listener) => subscribeRouteEvents(window, listener),
      navFallbackMs: 8_000,
      subscribeConfigChanges: (listener) => {
        const onChange = (
          changes: Record<string, unknown>,
          area: string,
        ): void => {
          if (area === 'local' && FEATURE_STORAGE_KEY in changes) listener()
        }
        browser.storage.onChanged.addListener(onChange)
        return () => browser.storage.onChanged.removeListener(onChange)
      },
    })
    // 功能运行时注册：广告视频 / 推广视频（首页，DOM 移除 + 日统计）、
    // 标签视频（首页，纯 CSS 隐藏）、无级倍速（视频页）。
    manager.register('adVideoBlocker', () => createAdVideoBlocker())
    manager.register('promotedVideoBlocker', () => createPromotedVideoBlocker())
    manager.register('labelVideoBlocker', () => createLabelVideoBlocker())
    manager.register('steplessVideoRate', () => createSteplessRateRuntime())
    manager.register('pageDarkFollow', () => createPageDarkRuntime())

    // 主世界拦截明细回传（videoFilter 命中）→ 隔离侧落库（主世界没有 browser.storage）。
    onFilterLogEvent(window, (entry) => appendFilterLogEntries([entry]))

    await manager.start()
    await broadcastConfigs()
  },
})
