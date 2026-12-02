// UI 层共享的时间格式化：端口/存储层一律用秒或毫秒时间戳，只有展示才格式化。
// 设置页（诊断终端、纠错统计）与面板各自内联过一份 pad 拼接，重复实现容易在
// 「12/24 小时、补零、非法时间戳」这些边角上漂移，统一收在这里。

function pad2(value: number): string {
  return String(value).padStart(2, '0')
}

/** 毫秒时间戳 → 本地时区 HH:MM:SS（终端日志行/开销行）。非法值显示占位而不是 NaN。 */
export function formatClockTime(timestampMs: number): string {
  const date = new Date(timestampMs)
  if (!Number.isFinite(timestampMs) || Number.isNaN(date.getTime())) return '--:--:--'
  return `${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}`
}

/** 毫秒时间戳 → 本地时区 YYYY-MM-DD HH:MM（纠错记录等按分钟展示）。非法值显示占位。 */
export function formatDateTimeMinute(timestampMs: number): string {
  const date = new Date(timestampMs)
  if (!Number.isFinite(timestampMs) || Number.isNaN(date.getTime())) return '---- --:--'
  const day = `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`
  return `${day} ${pad2(date.getHours())}:${pad2(date.getMinutes())}`
}
