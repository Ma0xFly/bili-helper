# AI 流量改走后台 service worker 中继（取代 0007）

内容脚本改经 `browser.runtime.Port`（`bh-net-relay`）把 AI 请求交给后台 service worker 代取：后台持有 host permissions，
fetch 不受页面 CORS 限制，端点因此不必放行 B 站源，流式响应也照常分块回传。协议按「一个端口一个请求」设计，
带保活心跳防 MV3 service worker 闲置，支持中止与超时；二进制分块必须 base64 过端口。

**Status:** accepted —— 当前方案，取代 ADR-0007。

**Considered options:** 继续要求用户给端点配 CORS；因这是最常见的部署失败原因而放弃。
