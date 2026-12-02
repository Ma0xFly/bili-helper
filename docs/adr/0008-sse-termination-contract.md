# SSE 只有三个事件且必须以 `end` 收尾

能力层聊天流只允许 `start` / `message`（载荷含 `chunk`）/ `end` 三种事件；成功、错误、用户中止都必须发 `end`，
错误信息载入 `end.error`，禁止只发 `message` 让消费方悬挂。没有这条，一个适配器用 `end` 收尾、另一个直接抛错，
UI 就会一边挂起、一边重复渲染。

**Status:** accepted。
