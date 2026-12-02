// @vitest-environment happy-dom
// SPA 路由事件：主世界 patch history.pushState/replaceState 后广播 DOM 事件，
// 隔离世界订阅后即时触发站点检查（替代 1.5s 轮询兜底）。
import { describe, expect, it, vi } from 'vitest'
import {
  installRouteEvents,
  ROUTE_EVENT_NAME,
  subscribeRouteEvents,
} from './route-events'

interface FakeHistory {
  pushState(data: unknown, unused: string, url?: string | URL | null): void
  replaceState(data: unknown, unused: string, url?: string | URL | null): void
}

function fakeTarget(): {
  history: FakeHistory
  dispatchEvent: ReturnType<typeof vi.fn<(event: Event) => boolean>>
} {
  const history: FakeHistory = {
    pushState: vi.fn<FakeHistory['pushState']>(),
    replaceState: vi.fn<FakeHistory['replaceState']>(),
  }
  return { history, dispatchEvent: vi.fn<(event: Event) => boolean>(() => true) }
}

describe('installRouteEvents', () => {
  it('pushState / replaceState 原调用照常转发并广播一次路由事件', () => {
    const target = fakeTarget()
    const originalPush = target.history.pushState
    const originalReplace = target.history.replaceState
    installRouteEvents(target)
    target.history.pushState({ a: 1 }, '', '/video/BV1xx')
    target.history.replaceState(null, '', '/video/BV2xx')
    expect(originalPush).toHaveBeenCalledWith({ a: 1 }, '', '/video/BV1xx')
    expect(originalReplace).toHaveBeenCalledWith(null, '', '/video/BV2xx')
    expect(target.dispatchEvent).toHaveBeenCalledTimes(2)
    const event = target.dispatchEvent.mock.calls[0]![0] as Event
    expect(event.type).toBe(ROUTE_EVENT_NAME)
  })

  it('重复安装不重复包装（同一 history 只广播一次）', () => {
    const target = fakeTarget()
    installRouteEvents(target)
    installRouteEvents(target)
    target.history.pushState(null, '', '/list/1')
    expect(target.dispatchEvent).toHaveBeenCalledTimes(1)
  })

  it('广播失败不打断页面路由（事件构造/派发异常吞掉）', () => {
    const target = fakeTarget()
    const originalPush = target.history.pushState
    target.dispatchEvent.mockImplementation(() => {
      throw new Error('dispatch failed')
    })
    installRouteEvents(target)
    expect(() => target.history.pushState(null, '', '/x')).not.toThrow()
    expect(originalPush).toHaveBeenCalledTimes(1)
  })

  it('history 方法缺失（无 pushState 的环境）时安静跳过', () => {
    const target = { history: {} as never, dispatchEvent: vi.fn() }
    expect(() => installRouteEvents(target as never)).not.toThrow()
  })
})

describe('subscribeRouteEvents', () => {
  it('订阅/退订成对生效：事件触发回调，退订后不再触发', () => {
    const target = new EventTarget()
    const handler = vi.fn()
    const off = subscribeRouteEvents(target, handler)
    target.dispatchEvent(new Event(ROUTE_EVENT_NAME))
    expect(handler).toHaveBeenCalledTimes(1)
    off()
    target.dispatchEvent(new Event(ROUTE_EVENT_NAME))
    expect(handler).toHaveBeenCalledTimes(1)
  })
})

interface FakeWindow {
  history: FakeHistory
  dispatchEvent: ReturnType<typeof vi.fn<(event: Event) => boolean>>
  addEventListener: ReturnType<typeof vi.fn<(type: string, listener: (event: Event) => void) => void>>
  fire(type: string): void
}

/** window 形目标：记录 popstate 监听，手动触发（happy-dom 的 window 上也可直接 dispatchEvent）。 */
function fakeWindow(): FakeWindow {
  const listeners = new Map<string, Set<(event: Event) => void>>()
  return {
    history: {
      pushState: vi.fn<FakeHistory['pushState']>(),
      replaceState: vi.fn<FakeHistory['replaceState']>(),
    },
    dispatchEvent: vi.fn<(event: Event) => boolean>(() => true),
    addEventListener: vi.fn((type: string, listener: (event: Event) => void) => {
      const set = listeners.get(type) ?? new Set<(event: Event) => void>()
      set.add(listener)
      listeners.set(type, set)
    }),
    fire(type: string): void {
      for (const listener of listeners.get(type) ?? []) listener(new Event(type))
    },
  }
}

describe('installRouteEvents：popstate 也广播路由事件', () => {
  it('浏览器前进/后退（popstate）不经过 history 方法，也必须广播一次路由事件', () => {
    const target = fakeWindow()
    installRouteEvents(target)
    target.fire('popstate')
    expect(target.dispatchEvent).toHaveBeenCalledTimes(1)
    const event = target.dispatchEvent.mock.calls[0]![0] as Event
    expect(event.type).toBe(ROUTE_EVENT_NAME)
  })

  it('重复安装同一 history 只挂一次 popstate 监听（不重复广播）', () => {
    const target = fakeWindow()
    installRouteEvents(target)
    installRouteEvents(target)
    expect(target.addEventListener).toHaveBeenCalledTimes(1)
    target.fire('popstate')
    expect(target.dispatchEvent).toHaveBeenCalledTimes(1)
  })

  it('无法挂 popstate（addEventListener 抛错）时安装不抛错，pushState 广播照常', () => {
    const target = fakeWindow()
    target.addEventListener.mockImplementation(() => {
      throw new Error('listen failed')
    })
    expect(() => installRouteEvents(target)).not.toThrow()
    target.history.pushState(null, '', '/video/BV1xx')
    expect(target.dispatchEvent).toHaveBeenCalledTimes(1)
  })

  it('没有 addEventListener 的极简目标（仅 history）不抛错', () => {
    const target = fakeTarget()
    expect(() => installRouteEvents(target as never)).not.toThrow()
    target.history.pushState(null, '', '/x')
    expect(target.dispatchEvent).toHaveBeenCalledTimes(1)
  })
})
