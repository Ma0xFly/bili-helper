import { describe, expect, it } from 'vitest'
import {
  panelSidebarWidth,
  resolvePanelForm,
  PANEL_SIDEBAR_MIN_WIDTH_PX,
  PANEL_SIDEBAR_WIDTH_PX,
} from './panel-layout'

describe('panelSidebarWidth（侧栏与全屏让位同源）', () => {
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
  it('真全屏侧栏；非全屏内嵌', () => {
    expect(resolvePanelForm(true)).toBe('sidebar')
    expect(resolvePanelForm(false)).toBe('inline')
  })
})
