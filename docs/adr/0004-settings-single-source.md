# AI 配置只有单一读写入口

AI 配置只存 `chrome.storage.sync` 的 `aiAssistantSettings` 键，读写只能经 `readAiSettings()` / `writeAiSettings()`，
其他层不得直接读该键自造形状。否则设置页、内容脚本、各适配器会各维护一份副本，键名漂移、互相覆盖；
新字段的纪律是「先改 schema，再改 UI 与适配器」。

**Status:** accepted —— schema 此后持续扩展（向量端点、去广告专用端点、多个开关与协议字段），并在 ADR-0023 增加第二个同步键
`aiAssistantProfiles`；「单一入口、schema 先行」的规则仍有效。
