# 后端选择只由 `settings.mode` 决定

调用方永不自己选「走本地还是走服务器」：统一经 `resolveBackend(settings)`，`mode` 只有 `local` / `server` / `auto`。
`auto` 先试 server、失败回退 local，且聊天流一旦已开始输出就不回退，避免两条事件流混合；这样切换模式不会漏改某条路径，
也不会把「识别策略」和「后端」两个正交概念混成一个字段。

**Status:** accepted（「流开始前才回退、中止不重试」是实现期对规则的必要收紧）。
