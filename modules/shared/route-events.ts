// SPA 路由事件（内容脚本收敛 #18）：B 站站内路由走 history.pushState/replaceState，
// 不会触发 navigator 导航事件，也不能靠 1.5s 轮询发现。主世界入口
// （entrypoints/intercept.content.ts，document_start）patch history 后在页面 window 上
// 广播一个无 detail 的 DOM 事件；隔离世界入口监听该事件后立即做站点检查。
// 事件不带 detail：跨世界读取页面对象的字段不可靠，订阅方直接读 location.href 即可
// （patch 先执行原方法再广播，此时 URL 已是新值）。

export const ROUTE_EVENT_NAME = 'bili-helper:route-change'

interface HistoryLike {
  pushState(data: unknown, unused: string, url?: string | URL | null): void
  replaceState(data: unknown, unused: string, url?: string | URL | null): void
}

export interface RouteEventTarget {
  history: HistoryLike
  dispatchEvent(event: Event): boolean
}

/** 已 patch 的 history（同一世界内幂等；不重复包、不重复广播）。 */
const patchedHistories = new WeakSet<object>()

/**
 * 给 history.pushState/replaceState 挂路由广播（幂等；缺失方法时安静跳过）。
 * 广播失败不能打断页面路由：异常全部吞掉。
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
