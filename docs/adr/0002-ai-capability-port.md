# AI 能力收敛为唯一端口

去广告、总结、提问收敛为一个稳定端口（`detectAds` / `summarize` / `chat`），请求与响应形状锁定，后端只是可替换适配器，
依赖只能单向：UI → 端口 → 适配器。否则本地与服务器两条实现会各自返回不同结构，UI 被迫按后端分叉解析、缓存键也会漂移。

**Status:** accepted; partially superseded by ADR-0017 —— `detectAds` 不再接收评论，`strategy` 类型保留但实现固定为 `smart`。

**Considered options:** 不做稳定契约、让调用方各自适配；被对抗性评审证明必然漂移，否决。
