// @vitest-environment happy-dom
// 浮层几何同步：无广告/仅章节的视频也要有 overlay 几何（悬停提示的定位基准）。
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { OverlayGeometryTracker, syncOverlayGeometry } from './overlay-geometry'
import { ui } from './ui-state'

function rect(left: number, top: number, width: number, height: number): DOMRect {
  return {
    left,
    top,
    width,
    height,
    right: left + width,
    bottom: top + height,
    x: left,
    y: top,
    toJSON: () => ({}),
  } as DOMRect
}

const player = {
  findPlayerContainer: () => container,
  findProgressElement: () => null,
}

let container: HTMLElement
let video: HTMLVideoElement

beforeEach(() => {
  document.body.innerHTML = ''
  ui.overlay = { visible: false, left: 0, top: 0, width: 0, height: 0 }
  container = document.createElement('div')
  video = document.createElement('video')
  container.append(video)
  document.body.append(container)
})

describe('syncOverlayGeometry', () => {
  it('有播放器容器：按容器视口矩形写 ui.overlay（与广告无关）', () => {
    container.getBoundingClientRect = () => rect(16, 168, 668, 422)
    const visible = syncOverlayGeometry({ player, getVideo: () => video })
    expect(visible).toBe(true)
    expect(ui.overlay).toEqual({ visible: true, left: 16, top: 168, width: 668, height: 422 })
  })

  it('无容器时退到 video 矩形', () => {
    const barePlayer = {
      findPlayerContainer: () => null,
      findProgressElement: () => null,
    }
    video.getBoundingClientRect = () => rect(10, 20, 300, 200)
    expect(syncOverlayGeometry({ player: barePlayer, getVideo: () => video })).toBe(true)
    expect(ui.overlay).toMatchObject({ visible: true, left: 10, top: 20, width: 300, height: 200 })
  })

  it('没有视频或几何为零：overlay 不可见（调用方不必再判空）', () => {
    expect(syncOverlayGeometry({ player, getVideo: () => null })).toBe(false)
    expect(ui.overlay.visible).toBe(false)

    container.getBoundingClientRect = () => rect(0, 0, 0, 0)
    expect(syncOverlayGeometry({ player, getVideo: () => video })).toBe(false)
    expect(ui.overlay.visible).toBe(false)
  })

  it('页面滚动/全屏后按新矩形重写（事件驱动，非轮询）', () => {
    container.getBoundingClientRect = () => rect(16, 168, 668, 422)
    syncOverlayGeometry({ player, getVideo: () => video })
    container.getBoundingClientRect = () => rect(0, 0, 903, 994)
    syncOverlayGeometry({ player, getVideo: () => video })
    expect(ui.overlay).toEqual({ visible: true, left: 0, top: 0, width: 903, height: 994 })
  })

  it('getBoundingClientRect 抛错时不冒泡（页面异常不打断站点循环）', () => {
    const spy = vi.spyOn(container, 'getBoundingClientRect').mockImplementation(() => {
      throw new Error('layout unavailable')
    })
    expect(() => syncOverlayGeometry({ player, getVideo: () => video })).not.toThrow()
    spy.mockRestore()
  })
})

/** 手动 rAF：事件只调度一帧，同一帧内多次事件合并成一次测量。 */
function manualFrames() {
  const callbacks: (() => void)[] = []
  return {
    pending: () => callbacks.length,
    requestFrame: (callback: () => void) => {
      callbacks.push(callback)
      return callbacks.length
    },
    cancelFrame: () => {
      callbacks.length = 0
    },
    flushFrame: () => {
      for (const callback of callbacks.splice(0)) callback()
    },
  }
}

describe('OverlayGeometryTracker（滚动/缩放事件驱动 + rAF 节流）', () => {
  it('scroll/resize 合并到一帧只测一次，几何跟到新矩形', () => {
    const frames = manualFrames()
    const tracker = new OverlayGeometryTracker({
      player,
      getVideo: () => video,
      requestFrame: frames.requestFrame,
      cancelFrame: frames.cancelFrame,
    })
    let current = rect(16, 168, 668, 422)
    const spy = vi.fn(() => current)
    container.getBoundingClientRect = spy
    syncOverlayGeometry({ player, getVideo: () => video })
    expect(ui.overlay.top).toBe(168)
    tracker.start()

    container.getBoundingClientRect = spy
    current = rect(0, 0, 903, 994)
    window.dispatchEvent(new Event('scroll'))
    window.dispatchEvent(new Event('scroll'))
    window.dispatchEvent(new Event('resize'))
    expect(spy).toHaveBeenCalledTimes(1) // 初次同步 + 尚未 flush
    frames.flushFrame()
    expect(spy).toHaveBeenCalledTimes(2) // 一帧只测一次
    expect(ui.overlay).toEqual({ visible: true, left: 0, top: 0, width: 903, height: 994 })
    tracker.stop()
  })

  it('浮层不可见时不读布局（getBoundingClientRect 触发布局计算，能不测就不测）', () => {
    const frames = manualFrames()
    const tracker = new OverlayGeometryTracker({
      player,
      getVideo: () => video,
      requestFrame: frames.requestFrame,
      cancelFrame: frames.cancelFrame,
    })
    const spy = vi.fn(() => rect(16, 168, 668, 422))
    container.getBoundingClientRect = spy
    ui.overlay.visible = false
    tracker.start()
    window.dispatchEvent(new Event('scroll'))
    frames.flushFrame()
    expect(spy).not.toHaveBeenCalled()
    expect(ui.overlay.visible).toBe(false)
    tracker.stop()
  })

  it('stop 后事件不再调度测量；不建任何定时器（禁止退回轮询）', () => {
    const frames = manualFrames()
    const tracker = new OverlayGeometryTracker({
      player,
      getVideo: () => video,
      requestFrame: frames.requestFrame,
      cancelFrame: frames.cancelFrame,
    })
    ui.overlay.visible = true
    const spy = vi.fn(() => rect(0, 0, 100, 100))
    container.getBoundingClientRect = spy
    tracker.start()
    tracker.stop()
    window.dispatchEvent(new Event('scroll'))
    expect(frames.pending()).toBe(0)
    frames.flushFrame()
    expect(spy).not.toHaveBeenCalled()
  })

  it('syncNow 仍受可见性约束（站点唤醒可主动刷新已可见浮层）', () => {
    const tracker = new OverlayGeometryTracker({ player, getVideo: () => video })
    container.getBoundingClientRect = () => rect(5, 6, 700, 400)
    ui.overlay.visible = true
    tracker.syncNow()
    expect(ui.overlay).toEqual({ visible: true, left: 5, top: 6, width: 700, height: 400 })
    ui.overlay.visible = false
    container.getBoundingClientRect = () => rect(9, 9, 1, 1)
    tracker.syncNow()
    expect(ui.overlay.top).toBe(6) // 不可见不测量，保留上次值
  })
})
