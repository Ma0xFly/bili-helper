import { defineConfig } from 'wxt'
import UnoCSS from 'unocss/vite'

// manifest 一律经此声明（不手写 rollup/vite 裸配置）；storage 与任意 http(s) 端点权限据此落地。
export default defineConfig({
  modules: ['@wxt-dev/module-vue'],
  manifest: {
    name: 'B站智能助手',
    permissions: ['storage'],
    host_permissions: ['http://*/*', 'https://*/*'],
    // 面板标题/悬浮球用项目 logo（扩展图标）；content script 注入页面后经 runtime URL 读取。
    web_accessible_resources: [
      { resources: ['icon/128.png'], matches: ['https://www.bilibili.com/*'] },
    ],
  },
  vite: () => ({
    plugins: [UnoCSS()],
  }),
})