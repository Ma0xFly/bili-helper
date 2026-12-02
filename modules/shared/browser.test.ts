// 扩展 API 统一入口的行为回归：浏览器扩展里与 chrome.storage 测试替身同源；
// 转发服务端（Node）在模块求值后才安装 chrome.storage shim，入口必须延迟到首次访问再解析。
import { describe, expect, it, vi } from 'vitest'

type ChromeGlobal = { chrome?: unknown }

describe('modules/shared/browser（扩展 API 唯一入口）', () => {
  it('扩展运行时：与测试注入的 chrome.storage 是同一个 StorageArea（既有 mock 语义不变）', async () => {
    vi.resetModules()
    const { browser } = await import('./browser')
    await browser.storage.sync.set({ sharedProbe: 1 })
    expect(await chrome.storage.sync.get('sharedProbe')).toEqual({ sharedProbe: 1 })
  })

  it('Node（转发服务端）：模块求值时没有 chrome，安装 shim 后首次访问仍可用', async () => {
    const saved = (globalThis as ChromeGlobal).chrome
    delete (globalThis as ChromeGlobal).chrome
    try {
      // 模块求值发生在没有扩展 API 的 Node 环境（server 装 shim 之前）：
      // 用 doMock 把 wxt/browser 的 browser 常量置空，等价于 @wxt-dev/browser 在 Node 下
      // 求值即 undefined；之后才挂 chrome 全局替身。
      vi.doMock('wxt/browser', () => ({ browser: undefined }))
      vi.resetModules()
      const { browser } = await import('./browser')
      // 模拟 server/storage.ts 的 installStorageShim：模块加载后才挂全局替身。
      const area = {
        get: vi.fn(async () => ({})),
        set: vi.fn(async () => {}),
        remove: vi.fn(async () => {}),
        clear: vi.fn(async () => {}),
      }
      ;(globalThis as ChromeGlobal).chrome = {
        storage: { local: area, sync: area, session: area },
      }
      await browser.storage.local.set({ probe: 1 })
      expect(area.set).toHaveBeenCalledWith({ probe: 1 })
    } finally {
      ;(globalThis as ChromeGlobal).chrome = saved
      vi.doUnmock('wxt/browser')
      vi.resetModules()
    }
  })
})
