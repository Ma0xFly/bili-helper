// SPA 路由事件：B 站站内路由走 history.pushState/replaceState，
// 不会触发 navigator 导航事件，也不能靠 1.5s 轮询发现。主世界入口
// （entrypoints/intercept.content.ts，document_start）patch history 后在页面 window 上
// 广播一个无 detail 的 DOM 事件；隔离世界入口监听该事件后立即做站点检查。
// 事件不带 detail：跨世界读取页面对象的字段不可靠，订阅方直接读 location.href 即可
// （patch 先执行原方法再广播，此时 URL 已是新值）。
//
// 后退/前进（popstate）不调用 pushState/replaceState，但同样会改变视频身份——只 patch
// history 方法时后退没有任何路由事件，实测表现为 SPA 后退后刻度与面板标题残留上一视频
// （要等 reload 才恢复）。因此同时在主世界监听 popstate 并广播同一路由事件：订阅方
// 只消费「路由变了」这一件事，不区分前进/后退。

export const ROUTE_EVENT_NAME = 'bili-helper:route-change'

interface HistoryLike {
  pushState(data: unknown, unused: string, url?: string | URL | null): void
  replaceState(data: unknown, unused: string, url?: string | URL | null): void
}

export interface RouteEventTarget {
  history: HistoryLike
  dispatchEvent(event: Event): boolean
  /** popstate 监听入口（测试里可省略；真实 window 必有）。 */
  addEventListener?(type: string, listener: (event: Event) => void): void
}

/** 已 patch 的 history（同一世界内幂等；不重复包、不重复广播、不重复挂 popstate）。 */
const patchedHistories = new WeakSet<object>()

/**
 * 给 history.pushState/replaceState 挂路由广播，并让 popstate 也走同一广播（幂等；
 * 缺失方法时安静跳过）。广播失败不能打断页面路由：异常全部吞掉。
 */
export function installRouteEvents(target: RouteEventTarget): void {
  const history = target.history as Partial<HistoryLike> | undefined
  if (!history || typeof history !== 'object' || patchedHistories.has(history as object)) return
  patchedHistories.add(history as object)
  const broadcast = (): void => {
    try {
      target.dispatchEvent(new Event(ROUTE_EVENT_NAME))
    } catch {
      // 派发失败（极端环境）：路由照常，仅少了即时检查。
    }
  }
  for (const method of ['pushState', 'replaceState'] as const) {
    const original = history[method]
    if (typeof original !== 'function') continue
    history[method] = function patchedHistoryMethod(
      this: HistoryLike,
      data: unknown,
      unused: string,
      url?: string | URL | null,
    ): void {
      original.call(this, data, unused, url)
      broadcast()
    }
  }
  // 主世界的 popstate 监听先于页面自身 handler 注册（document_start 执行），但订阅方只
  // 读 location.href 并在站点检查里重新采集，不依赖 B 站此时是否已完成渲染。
  if (typeof target.addEventListener === 'function') {
    try {
      target.addEventListener('popstate', broadcast)
    } catch {
      // 监听失败（极端环境）：前进/后退退化为媒体事件 + 兜底拍。
    }
  }
}

export interface RouteEventSource {
  addEventListener(type: string, listener: (event: Event) => void): void
  removeEventListener(type: string, listener: (event: Event) => void): void
}

/** 订阅路由事件；返回退订函数（接线层初始化时调用一次、退出时调用）。 */
export function subscribeRouteEvents(source: RouteEventSource, handler: () => void): () => void {
  const listener = (): void => handler()
  source.addEventListener(ROUTE_EVENT_NAME, listener)
  return () => source.removeEventListener(ROUTE_EVENT_NAME, listener)
}
