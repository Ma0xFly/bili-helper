// 浮层几何同步：ui.overlay 是 Shadow 浮层（悬停提示/横幅/chip）的定位基准。
// 从「广告控制器测量」解耦：章节悬停提示在没有广告的视频上也要能显示，
// 几何必须与「有没有广告」无关——站点循环/事件驱动地跟随播放器容器矩形。
import { ui } from './ui-state'
import type { MarksPlayerAdapter } from './marks-box'

export interface OverlayGeometryDeps {
  player: MarksPlayerAdapter
  getVideo: () => HTMLVideoElement | null
}

/**
 * 把播放器容器（缺容器时退 video）的视口矩形写进 ui.overlay；返回是否可见。
 * 容器/视频几何为零（未挂载、隐藏）时置不可见，调用方无需再判空。
 */
export function syncOverlayGeometry(deps: OverlayGeometryDeps): boolean {
  let rect: DOMRect | null = null
  try {
    const video = deps.getVideo()
    const container = video ? deps.player.findPlayerContainer(video) : null
    rect = container?.getBoundingClientRect() ?? video?.getBoundingClientRect() ?? null
  } catch {
    // 极端页面状态下几何读失败：视为不可见，不冒泡打断站点循环。
    rect = null
  }
  if (!rect || rect.width <= 0 || rect.height <= 0) {
    ui.overlay.visible = false
    return false
  }
  ui.overlay.visible = true
  ui.overlay.left = rect.left
  ui.overlay.top = rect.top
  ui.overlay.width = rect.width
  ui.overlay.height = rect.height
  return true
}
