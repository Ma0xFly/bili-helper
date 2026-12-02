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
