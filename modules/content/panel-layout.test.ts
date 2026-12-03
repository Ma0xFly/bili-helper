import { describe, expect, it } from 'vitest'
import {
  normalizePanelLayout,
  panelSidebarWidth,
  resolvePanelForm,
  PANEL_SIDEBAR_MIN_WIDTH_PX,
  PANEL_SIDEBAR_WIDTH_PX,
} from './panel-layout'

describe('normalizePanelLayout（偏好收敛）', () => {
  it('sidebar 保留，未知/损坏值回落 inline', () => {
    expect(normalizePanelLayout('sidebar')).toBe('sidebar')
    expect(normalizePanelLayout('inline')).toBe('inline')
    expect(normalizePanelLayout(undefined)).toBe('inline')
    expect(normalizePanelLayout('sideways')).toBe('inline')
    expect(normalizePanelLayout(1)).toBe('inline')
  })
})

describe('panelSidebarWidth（浮层与全屏让位同源）', () => {
  it('26% 收缩并夹在 [320, 400]', () => {
    expect(panelSidebarWidth(1600)).toBe(PANEL_SIDEBAR_WIDTH_PX)
    expect(panelSidebarWidth(1280)).toBe(333)
    expect(panelSidebarWidth(1000)).toBe(PANEL_SIDEBAR_MIN_WIDTH_PX)
    expect(panelSidebarWidth(800)).toBe(PANEL_SIDEBAR_MIN_WIDTH_PX)
  })

  it('非法视口宽回落到上限 400', () => {
    expect(panelSidebarWidth(0)).toBe(PANEL_SIDEBAR_WIDTH_PX)
    expect(panelSidebarWidth(Number.NaN)).toBe(PANEL_SIDEBAR_WIDTH_PX)
  })
})

describe('resolvePanelForm（生效形态）', () => {
  it('全屏强制侧栏；非全屏按偏好', () => {
    expect(resolvePanelForm('inline', true)).toBe('sidebar')
    expect(resolvePanelForm('sidebar', true)).toBe('sidebar')
    expect(resolvePanelForm('inline', false)).toBe('inline')
    expect(resolvePanelForm('sidebar', false)).toBe('sidebar')
  })
})
