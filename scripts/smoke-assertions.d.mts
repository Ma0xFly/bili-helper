// scripts/smoke-assertions.mjs 的类型声明：脚本本身是零依赖 .mjs（Node 直接跑），
// 这层声明让 tests/e2e-smoke.test.ts 能在 `pnpm typecheck` 下被 vue-tsc 检查。
// 运行时与声明保持一致；改函数签名时两处一起改。

export interface ConsoleEntry {
  type?: string
  text?: string
  message?: string
}

export interface InjectionEvidence {
  /** WXT 影子宿主自定义元素是否存在。 */
  anchor?: boolean
  /** 原生进度条内 .bhx-marks 是否出现。 */
  nativeMarks?: boolean
  /** 影子层回退标记 .bh-marks / .bh-chapters 是否出现。 */
  fallbackMarks?: boolean
}

export interface InjectionVerdict {
  ok: boolean
  mode: 'native' | 'fallback' | 'anchor' | null
  failures: string[]
}

export interface ConsoleVerdict {
  ok: boolean
  extensionErrors: ConsoleEntry[]
  toleratedConsoleErrors: ConsoleEntry[]
  pageErrors: ConsoleEntry[]
}

export interface StorageToggleVerdict {
  ok: boolean
  expected: boolean
  actual: unknown
  failures: string[]
}

export interface PanelEvidence {
  hostPresent?: boolean
  shadowOpen?: boolean
  rootVisible?: boolean
  summaryTab?: string | null
  generateVisible?: boolean
  skeletonVisible?: boolean
}

export interface PanelVerdict {
  ok: boolean
  failures: string[]
}

export interface EnvironmentProbe {
  videoPresent?: boolean
  url?: string
  title?: string
  bodyText?: string
}

export interface EnvironmentVerdict {
  unavailable: boolean
  reason: string | null
}

export function computeExtensionId(absolutePath: string): string
export function findMissingManifestFiles(
  manifest: Record<string, unknown>,
  fileExists: (relativePath: string) => boolean,
): string[]
export function parseAgentJson(stdout: string): unknown
export function judgeVideoInjection(evidence: InjectionEvidence): InjectionVerdict
export function judgeConsole(
  messages: ConsoleEntry[],
  pageErrors: Array<string | ConsoleEntry>,
  extensionId: string,
): ConsoleVerdict
export function judgeStorageToggle(
  before: Record<string, unknown> | null | undefined,
  after: Record<string, unknown> | null | undefined,
  key: string,
): StorageToggleVerdict
export function judgePanel(evidence: PanelEvidence): PanelVerdict
export function classifyEnvironment(probe: EnvironmentProbe): EnvironmentVerdict
