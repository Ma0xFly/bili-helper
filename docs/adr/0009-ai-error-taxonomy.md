# 所有 AI 失败统一为 `AiError` 五类

能力层一律抛 `AiError`，`kind` 只有 `network` / `http` / `auth` / `parse` / `config`；HTTP 401/403 归 `auth`，
其余非 2xx 归 `http`，缺配置归 `config`，旧包的 `BHLLMError` 收敛进来而不是并存。这样「去配置 Key」与「Key 无效」
能被 UI 与降级逻辑区分开，不用每层自己拼错误形状。

**Status:** accepted。
