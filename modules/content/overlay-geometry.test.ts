// @vitest-environment happy-dom
// 浮层几何同步：无广告/仅章节的视频也要有 overlay 几何（悬停提示的定位基准）。
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { syncOverlayGeometry } from './overlay-geometry'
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
