export type LimitWindow = {
  /** 0 to 100 */
  percent: number
  /** ISO 8601 */
  resetsAt?: string
}

export type Limits = {
  fiveHour: LimitWindow | null
  sevenDay: LimitWindow | null
  updatedAt: number
}

export type DayUsage = {
  /** Local calendar day, YYYY-MM-DD */
  day: string
  input: number
  output: number
  cacheWrite: number
  cacheRead: number
}

export type History = {
  /** Oldest first, the last 30 local days, one entry per day with any usage */
  days: DayUsage[]
  scannedAt: number
  files: number
  isScanning: boolean
}

declare module 'claude-code' {
  interface PluginState {
    'usage-backdrop': {
      limits: Shaped<Limits>
      history: Shaped<History>
    }
  }
}
