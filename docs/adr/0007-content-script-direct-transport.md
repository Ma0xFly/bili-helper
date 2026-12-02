# 自定义端点由内容脚本直连，端点须放行 B 站源（已取代）

早期决定所有 AI 流量从内容脚本直发用户配置的端点，因此端点必须 CORS 放行 `https://*.bilibili.com` 与 `Authorization` 预检；
server 转发统一带 `Authorization: Bearer`。这样让流式响应不经过 service worker，并把鉴权头格式提前钉死，
避免服务端实现各自发明 header；CORS 失败归为部署方责任，不做代码回退。

**Status:** superseded by ADR-0012 —— 页面源 CORS 成了最大的「换个端点就连不上」来源，改由后台中继代取。

**Considered options:** 把 server 鉴权继续留在 deferred；被评审否决，要求当时就固定传输层格式。
