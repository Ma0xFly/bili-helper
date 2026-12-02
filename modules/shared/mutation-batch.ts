// MutationObserver 统一微批（内容脚本收敛 #18）：站内 7 个观察者此前各自响应
// 记录且直接干活，B 站弹幕/推荐位的高频 DOM 变化会让回调次数按观察器数量放大。
// 这里把记录合并到一次调度（默认 microtask；页面主线程可传 rAF）后统一回调，
// 并做异常隔离：一个消费者抛错不影响其它批次。

export interface MutationBatchDeps {
  /** 调度一次 flush（默认 microtask；测试注入手动调度器）。 */
  schedule?: (flush: () => void) => void
  /** MutationObserver 工厂（默认全局；测试可注入 null 模拟不可用）。 */
  createObserver?: (callback: MutationCallback) => MutationObserver | null
}

export interface MutationBatch {
  observe(target: Node, options: MutationObserverInit): void
  disconnect(): void
}

function defaultSchedule(flush: () => void): void {
  const microtask =
    typeof queueMicrotask === 'function'
      ? queueMicrotask
      : (callback: () => void) => {
          void Promise.resolve().then(callback)
        }
  microtask(flush)
}

/** 建一个合并批次：记录在 flush 时以数组形式交给消费者（消费者可忽略内容）。 */
export function createMutationBatch(
  handler: (records: MutationRecord[]) => void,
  deps: MutationBatchDeps = {},
): MutationBatch {
  const schedule = deps.schedule ?? defaultSchedule
  const createObserver =
    deps.createObserver ??
    ((callback: MutationCallback): MutationObserver | null => {
      try {
        return new MutationObserver(callback)
      } catch {
        return null
      }
    })
  let pending: MutationRecord[] = []
  let scheduled = false
  let observer: MutationObserver | null = null

  const flush = (): void => {
    scheduled = false
    if (pending.length === 0) return
    const records = pending
    pending = []
    try {
      handler(records)
    } catch (error) {
      // 消费者异常不打断站点其它逻辑（后续变化仍会重新调度）。
      console.error('[bili-helper] MutationObserver 批处理失败:', String(error))
    }
  }

  const enqueue = (records: MutationRecord[]): void => {
    pending.push(...records)
    if (scheduled) return
    scheduled = true
    schedule(flush)
  }

  return {
    observe(target, options) {
      if (!observer) observer = createObserver((records) => enqueue(records))
      try {
        observer?.observe(target, options)
      } catch {
        // 目标非法/观察器不可用：安静降级（调用方仍有兜底检查）。
      }
    },
    disconnect() {
      observer?.disconnect()
      observer = null
      pending = []
      scheduled = false
    },
  }
}
