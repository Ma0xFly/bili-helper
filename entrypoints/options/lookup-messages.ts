// 「按 BV 号 + 时间点提取候选词」的失败文案（UI 层）：数据层只给 code + 秒数/原文，
// 这里负责给用户读的话并复用面板同一份时间格式化（HH:MM:SS），别在 modules 里写展示口径。
import type { CorpusLookupFailure } from '../../modules/ai/corpus-lookup'
import { formatPanelTimestamp } from '../../modules/ai/panel-logic'

export function formatCorpusLookupFailure(failure: CorpusLookupFailure): string {
  const detail = failure.detail ?? {}
  switch (failure.code) {
    case 'bad-bvid':
      return 'BV 号格式不对：应为 BV + 10 位字母数字（如 BV1xx411c7mD）'
    case 'bad-time':
      return '时间点格式不对：填秒数（如 200）或 mm:ss（如 03:20）'
    case 'no-video':
      return '没拿到视频信息：BV 号不存在、接口请求失败或当前网络不可用'
    case 'no-cid':
      return '没拿到播放器 cid：视频信息接口请求失败（可能未登录或接口限流）'
    case 'out-of-range':
      return `时间点超出视频时长（本片约 ${formatPanelTimestamp(detail.duration ?? 0)}），填视频里的时间点`
    case 'collect-failed':
      return `采集失败：${detail.message ?? '未知错误'}`
    case 'no-sources':
      return '这个视频没有可用的字幕或弹幕（可能未登录、无字幕轨或接口请求失败）'
    case 'empty-window':
      return `窗口内没有字幕或弹幕（±30 秒：${formatPanelTimestamp(detail.start ?? 0)}–${formatPanelTimestamp(detail.end ?? 0)}），换个时间点试试`
  }
}
