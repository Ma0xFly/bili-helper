# 稍后再看两个播放入口：query bvid 严格校验，落位有 dock 兜底

稍后再看有两个入口：列表播放页 `/list/watchlater?oid=&bvid=` 与首页 `/?page=WatchLater`（内嵌播放）。
决定只从 URL query 取 bvid 且必须通过严格格式校验，不做 oid→bvid 反查；补充内容脚本的 matches 覆盖；
页面状态与请求 bvid 不一致或 `cid <= 0` 时改走 view 接口；落位状态机抽成可注入模块，已知稍后看面上长时间找不到容器
（12 秒）就用固定浮动 dock 兜底。这样既不串视频上下文，也不至于在两个官方入口上完全没有 UI。

**Status:** accepted —— 登录态实机验证仍未完成，见 [issue #7](https://github.com/Ma0xFly/bili-helper/issues/7)。
