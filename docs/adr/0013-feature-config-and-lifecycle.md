# 功能 = 独立开关 + 独立配置 + 可还原的生命周期

功能配置存 `chrome.storage.local` 的自有命名空间 `biliHelperFeatures`，按功能 id 保存开关与参数，日统计按本地日期跨日归零；
`FeatureManager` 按注入面与开关启停运行时，SPA 换面自动停一批起一批，`stop()` 必须把页面还原成 B 站原样，
迁移失败则宁可不改。否则「关掉功能后页面残留一半」会成为常态。

**Status:** accepted。
