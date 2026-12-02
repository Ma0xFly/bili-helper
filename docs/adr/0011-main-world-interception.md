# 主世界拦截统一 patch fetch 与 XHR

功能组需要的接口观察统一放在主世界运行时：注册 `world:'MAIN'` 内容脚本，`fetch` 与 `XMLHttpRequest` 都 patch，
拦截器声明匹配规则并选择「只观察」或「短路返回缓存 JSON」；配置只能从隔离世界以纯 JSON `postMessage` 同步，
主世界不读 `chrome.storage`。旧实现只 patch XHR 且用 `<script src>` 注入，既有漏拦，也带来 CSP 与资源暴露风险。

**Status:** accepted。
