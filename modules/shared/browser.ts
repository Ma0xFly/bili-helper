// 扩展 API 的唯一入口（modules/ 内一律从这里取，不直接 import wxt/browser，更不直接摸
// chrome.*）。浏览器扩展里它等价于 wxt/browser 导出的 browser。
//
// 为什么不用 wxt/browser 的 browser 常量直接用：@wxt-dev/browser 在模块求值时就把
// globalThis.browser / globalThis.chrome 快照成常量。转发服务端（Node）在模块求值之后才
// 安装 chrome.storage 替身（server/storage.ts），那一刻常量是 undefined；用 Proxy 把解析
// 推迟到首次属性访问，同一份 RAG/诊断代码就能在扩展端与服务端共用。扩展端行为不变。

import { browser as wxtBrowser } from 'wxt/browser'

type BrowserApi = typeof wxtBrowser

function resolveBrowser(): BrowserApi {
  const api = wxtBrowser ?? (globalThis as { chrome?: BrowserApi }).chrome
  if (!api) {
    throw new Error('扩展 API 不可用：既没有 wxt/browser 也没有 chrome 全局（Node 测试需先注入 storage 替身）')
  }
  return api
}

export const browser: BrowserApi = new Proxy({} as BrowserApi, {
  get(_target, key) {
    const api = resolveBrowser() as unknown as Record<PropertyKey, unknown>
    const value = api[key as PropertyKey]
    return typeof value === 'function' ? value.bind(api) : value
  },
  has(_target, key) {
    return key in (resolveBrowser() as unknown as object)
  },
})
