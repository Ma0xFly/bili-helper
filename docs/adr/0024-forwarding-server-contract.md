# 转发服务端是参考实现，复用扩展同一套 RAG 与提示词

「我有自己的服务器」模式配套的 `server/` 是单文件、零运行时依赖的参考实现，直接复用 `modules/ai` 的检索、提示词与客户端，
而不是另写一份，以保证两种模式识别口径一致。契约固定为 `POST {serverBaseUrl}/ai/{ad-detection,summary,chat}` 与
`GET /ai/health`，可选 `Authorization: Bearer`；配置只走环境变量；用户层广告词条不同步到服务端（服务端用自己的语料），
以免破坏「只送原始上下文」的契约和缓存键。

**Status:** accepted。
