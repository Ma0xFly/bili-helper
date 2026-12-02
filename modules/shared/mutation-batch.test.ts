// @vitest-environment happy-dom
// MutationObserver 统一微批：多个观察器的记录合并到一次回调（microtask/rAF），
// 页面高频 DOM 变化（弹幕/推荐位）不再按观察器数量放大回调次数。
import { describe, expect, it, vi } from 'vitest'
import { createMutationBatch } from './mutation-batch'

function manualSchedule() {
  const queue: (() => void)[] = []
  return {
    schedule: (flush: () => void) => {
      queue.push(flush)
    },
    flushAll: () => {
      while (queue.length > 0) queue.shift()!()
    },
    pending: () => queue.length,
  }
}

describe('createMutationBatch', () => {
  it('同一批内多次 DOM 变化只回调一次（记录合并传入）', async () => {
    const handler = vi.fn()
    const scheduler = manualSchedule()
    const batch = createMutationBatch(handler, { schedule: scheduler.schedule })
    const target = document.createElement('div')
    document.body.append(target)
    batch.observe(target, { childList: true })

    target.append(document.createElement('span'))
    target.append(document.createElement('span'))
    await Promise.resolve()
    expect(handler).not.toHaveBeenCalled() // 调度的是 microtask，手动调度器里还没 flush
    expect(scheduler.pending()).toBe(1)

    scheduler.flushAll()
    expect(handler).toHaveBeenCalledTimes(1)
    const records = handler.mock.calls[0]![0] as MutationRecord[]
    expect(records.length).toBeGreaterThanOrEqual(2)
    batch.disconnect()
  })

  it('flush 后再次变化重新调度（不是只触发一次）', async () => {
    const handler = vi.fn()
    const scheduler = manualSchedule()
    const batch = createMutationBatch(handler, { schedule: scheduler.schedule })
    const target = document.createElement('div')
    document.body.append(target)
    batch.observe(target, { childList: true })

    target.append(document.createElement('span'))
    await Promise.resolve()
    scheduler.flushAll()
    expect(handler).toHaveBeenCalledTimes(1)

    target.append(document.createElement('span'))
    await Promise.resolve()
    scheduler.flushAll()
    expect(handler).toHaveBeenCalledTimes(2)
    batch.disconnect()
  })

  it('disconnect 后不再回调（特性关闭/离开页面）', async () => {
    const handler = vi.fn()
    const scheduler = manualSchedule()
    const batch = createMutationBatch(handler, { schedule: scheduler.schedule })
    const target = document.createElement('div')
    document.body.append(target)
    batch.observe(target, { childList: true })
    batch.disconnect()

    target.append(document.createElement('span'))
    await Promise.resolve()
    scheduler.flushAll()
    expect(handler).not.toHaveBeenCalled()
  })

  it('handler 抛错不打断后续批次（异常隔离）', async () => {
    const handler = vi
      .fn()
      .mockImplementationOnce(() => {
        throw new Error('boom')
      })
      .mockImplementation(() => {})
    const scheduler = manualSchedule()
    const batch = createMutationBatch(handler, { schedule: scheduler.schedule })
    const target = document.createElement('div')
    document.body.append(target)
    batch.observe(target, { childList: true })

    target.append(document.createElement('span'))
    await Promise.resolve()
    expect(() => scheduler.flushAll()).not.toThrow()

    target.append(document.createElement('span'))
    await Promise.resolve()
    scheduler.flushAll()
    expect(handler).toHaveBeenCalledTimes(2)
    batch.disconnect()
  })

  it('MutationObserver 不可用（极端环境）时 observe 安静降级、disconnect 安全', () => {
    const batch = createMutationBatch(() => {}, { createObserver: () => null })
    const target = document.createElement('div')
    expect(() => batch.observe(target, { childList: true })).not.toThrow()
    expect(() => batch.disconnect()).not.toThrow()
  })
})
