// @vitest-environment jsdom
// 面板滚动（ADR-0029 修订）：定位当前段的纯几何 + 全屏往返滚动记忆。
// 断言只针对用户可见结果（最终 scrollTop），不耦合内部实现。
import { afterEach, describe, expect, it } from 'vitest'
import {
  capturePanelScroll,
  findPanelScrollContainer,
  nearestScrollTop,
  PANEL_SCROLL_ATTR,
  PANEL_SCROLL_KEY_BODY,
  PANEL_SCROLL_KEY_CHAT,
  resetPanelScroll,
  restorePanelScroll,
} from './panel-scroll'

function makeRoot(): { root: HTMLElement; body: HTMLElement; chat: HTMLElement } {
  document.body.innerHTML = `
    <div class="bh-root">
      <div class="bh-panel-body" ${PANEL_SCROLL_ATTR}="${PANEL_SCROLL_KEY_BODY}">
        <div class="bh-hl-list"><div class="bh-hl">当前段</div></div>
        <div class="bh-chat-scroll" ${PANEL_SCROLL_ATTR}="${PANEL_SCROLL_KEY_CHAT}"></div>
        <div class="unmarked"></div>
      </div>
    </div>`
  const root = document.querySelector<HTMLElement>('.bh-root')!
  return {
    root,
    body: root.querySelector<HTMLElement>('.bh-panel-body')!,
    chat: root.querySelector<HTMLElement>('.bh-chat-scroll')!,
  }
}

afterEach(() => {
  document.body.innerHTML = ''
})

describe('nearestScrollTop（定位当前段：最小滚动量让目标卡完整可见）', () => {
  const base = { currentTop: 100, viewportHeight: 300, padding: 12 }

  it('目标已完整可见：不动（不制造跳动）', () => {
    expect(nearestScrollTop({ ...base, targetTop: 200, targetHeight: 100 })).toBe(100)
  })

  it('目标在视口上方：对齐目标上沿并留出内边距', () => {
    expect(nearestScrollTop({ ...base, targetTop: 40, targetHeight: 50 })).toBe(28)
  })

  it('目标部分露出在视口上方：仍然上对齐（同一公式）', () => {
    expect(nearestScrollTop({ ...base, targetTop: 80, targetHeight: 100 })).toBe(68)
  })

  it('目标在视口下方：对齐目标下沿并留出内边距', () => {
    // 400+100 超出视口下沿 (100+300-12=388) → 400+100-300+12 = 212
    expect(nearestScrollTop({ ...base, targetTop: 400, targetHeight: 100 })).toBe(212)
  })

  it('padding 生效：同一目标在 padding 0 时视为已可见，padding 12 时需要移动', () => {
    // 视口 [100,400]；目标 [398, 420] 露出 2px。
    expect(nearestScrollTop({ ...base, padding: 0, targetTop: 398, targetHeight: 22 })).toBe(120)
    expect(nearestScrollTop({ ...base, padding: 12, targetTop: 398, targetHeight: 22 })).toBe(132)
    // 目标 [385,399]：padding 0 下完整可见（底部 399 ≤ 400），padding 12 下越过下内边距需对齐。
    expect(nearestScrollTop({ ...base, padding: 0, targetTop: 385, targetHeight: 14 })).toBe(100)
    expect(nearestScrollTop({ ...base, padding: 12, targetTop: 385, targetHeight: 14 })).toBe(111)
  })

  it('第一个目标：上对齐后夹回 0（不产生负 scrollTop）', () => {
    expect(
      nearestScrollTop({ currentTop: 0, viewportHeight: 300, padding: 12, targetTop: 0, targetHeight: 20 }),
    ).toBe(0)
  })

  it('最后一个目标：滚动后不超过 maxScroll（内容不足时夹到最大值）', () => {
    expect(
      nearestScrollTop({
        currentTop: 100,
        viewportHeight: 300,
        padding: 12,
        targetTop: 500,
        targetHeight: 50,
        maxScroll: 200,
      }),
    ).toBe(200)
  })

  it('maxScroll 为正时下界仍夹 0；未给 maxScroll 时只夹下界', () => {
    expect(
      nearestScrollTop({ currentTop: 0, viewportHeight: 300, padding: 0, targetTop: 250, targetHeight: 40 }),
    ).toBe(0)
    expect(
      nearestScrollTop({ currentTop: 0, viewportHeight: 300, padding: 12, targetTop: 250, targetHeight: 40 }),
    ).toBe(2)
  })

  it('零高度视口：退回上对齐而不是崩溃/负值', () => {
    expect(
      nearestScrollTop({ currentTop: 40, viewportHeight: 0, padding: 12, targetTop: 50, targetHeight: 10 }),
    ).toBe(38)
    expect(
      nearestScrollTop({ currentTop: 0, viewportHeight: 0, padding: 12, targetTop: 0, targetHeight: 10 }),
    ).toBe(0)
  })

  it('零高度目标按点的可见性判断（仍能对齐）', () => {
    expect(
      nearestScrollTop({ currentTop: 100, viewportHeight: 300, padding: 12, targetTop: 90, targetHeight: 0 }),
    ).toBe(78)
    expect(
      nearestScrollTop({ currentTop: 100, viewportHeight: 300, padding: 12, targetTop: 390, targetHeight: 0 }),
    ).toBe(102)
  })

  it('目标比视口高：对齐被越过的那个边（下沿），不出现负值', () => {
    // 顶部已可见、底部远超视口 → 按“下方”处理，对齐下沿。
    expect(
      nearestScrollTop({ currentTop: 100, viewportHeight: 300, padding: 12, targetTop: 200, targetHeight: 900 }),
    ).toBe(812)
  })
})

describe('面板滚动记忆（capture / restore / reset）', () => {
  it('按标记键捕获各滚动容器的 scrollTop（未标记节点忽略）', () => {
    const { root, body, chat } = makeRoot()
    body.scrollTop = 260
    chat.scrollTop = 40
    ;(root.querySelector('.unmarked') as HTMLElement).scrollTop = 999

    expect(capturePanelScroll(root)).toEqual({
      positions: { body: 260, chat: 40 },
      stuckToBottom: [],
    })
  })

  it('恢复：把捕获值原样写回（布局重置后可还原）', () => {
    const { root, body, chat } = makeRoot()
    body.scrollTop = 260
    chat.scrollTop = 40
    const snapshot = capturePanelScroll(root)
    body.scrollTop = 0
    chat.scrollTop = 0

    restorePanelScroll(root, snapshot)
    expect(body.scrollTop).toBe(260)
    expect(chat.scrollTop).toBe(40)
  })

  it('恢复：新布局更短时夹到新的最大滚动量（不渲染空白滚动区）', () => {
    const { root, body } = makeRoot()
    Object.defineProperty(body, 'scrollHeight', { configurable: true, value: 400 })
    Object.defineProperty(body, 'clientHeight', { configurable: true, value: 100 })

    restorePanelScroll(root, { positions: { body: 900 }, stuckToBottom: [] })
    expect(body.scrollTop).toBe(300)
  })

  it('捕获：实时读数为 0 时用最后已知位置兜底（浏览器先清零再派发 fullscreenchange）', () => {
    const { root, body } = makeRoot()
    body.scrollTop = 0
    expect(
      capturePanelScroll(root, { fallbackPositions: { [PANEL_SCROLL_KEY_BODY]: 260 } }).positions,
    ).toEqual({ [PANEL_SCROLL_KEY_BODY]: 260, [PANEL_SCROLL_KEY_CHAT]: 0 })
    // 用户真的在顶部：追踪值也是 0，不误恢复。
    expect(
      capturePanelScroll(root, { fallbackPositions: { [PANEL_SCROLL_KEY_BODY]: 0 } }).positions,
    ).toEqual({ [PANEL_SCROLL_KEY_BODY]: 0, [PANEL_SCROLL_KEY_CHAT]: 0 })
  })

  it('捕获时贴底的容器：恢复按新底端对齐（自动滚底不被误判成用户上滚）', () => {
    const { root, chat } = makeRoot()
    Object.defineProperty(chat, 'scrollHeight', { configurable: true, value: 400 })
    Object.defineProperty(chat, 'clientHeight', { configurable: true, value: 100 })
    chat.scrollTop = 300 // 贴底

    const snapshot = capturePanelScroll(root)
    expect(snapshot.stuckToBottom).toEqual([PANEL_SCROLL_KEY_CHAT])

    // 退出全屏后视口变高：可滚上限只剩 150，仍应贴着新底端而不是停在旧绝对值。
    Object.defineProperty(chat, 'scrollHeight', { configurable: true, value: 250 })
    Object.defineProperty(chat, 'clientHeight', { configurable: true, value: 100 })
    restorePanelScroll(root, snapshot)
    expect(chat.scrollTop).toBe(150)
  })

  it('恢复：缺失容器 / 空记忆 / null 根都是无操作（不抛错）', () => {
    const { root, body } = makeRoot()
    body.scrollTop = 30
    expect(() =>
      restorePanelScroll(root, { positions: { gone: 99 }, stuckToBottom: [] }),
    ).not.toThrow()
    expect(body.scrollTop).toBe(30)
    expect(() =>
      restorePanelScroll(null, { positions: { body: 99 }, stuckToBottom: [] }),
    ).not.toThrow()
    expect(() =>
      restorePanelScroll(root, { positions: {}, stuckToBottom: [] }),
    ).not.toThrow()
  })

  it('reset：换视频时把各滚动容器回落顶部', () => {
    const { root, body, chat } = makeRoot()
    body.scrollTop = 260
    chat.scrollTop = 40

    resetPanelScroll(root)
    expect(body.scrollTop).toBe(0)
    expect(chat.scrollTop).toBe(0)
  })

  it('findPanelScrollContainer：从触发元素向上找到最近标记容器；无则 null', () => {
    const { root, body } = makeRoot()
    const group = root.querySelector<HTMLElement>('.bh-hl')!
    expect(findPanelScrollContainer(group)).toBe(body)
    expect(findPanelScrollContainer(null)).toBeNull()
    const outside = document.createElement('div')
    document.body.appendChild(outside)
    expect(findPanelScrollContainer(outside)).toBeNull()
  })
})
