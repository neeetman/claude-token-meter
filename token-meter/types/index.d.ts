/** What the meter shows while a response streams. */
export type Live = {
  phase: 'idle' | 'waiting' | 'streaming'
  /** tok/s: an estimate while streaming, the API's count once a step stops. */
  tps: number
  isEstimate: boolean
  model: string
}

/** One finished main-loop turn. */
export type TurnStats = {
  id: string
  /** Wall-clock end, epoch ms. */
  endedAt: number
  model: string
  tps: number
  firstTokenMs: number | null
  firstTextMs: number | null
  durationMs: number
  generatingMs: number
  requests: number
  avgFirstTokenMs: number | null
  input: number
  cacheWrite: number
  cacheRead: number
  output: number
  /** Thinking share of output, estimated from streamed characters. */
  thinkingEst: number
  isAborted: boolean
}

/** Running totals for the session's main loop, plus subagents' tokens. */
export type SessionStats = {
  turns: number
  timeMs: number
  generatingMs: number
  speedOutput: number
  ttftSumMs: number
  ttftCount: number
  input: number
  cacheWrite: number
  cacheRead: number
  output: number
  thinkingEst: number
  peakTps: number
  subagentTokens: number
  subagentRequests: number
}

declare module 'claude-code' {
  interface PluginState {
    'token-meter': {
      live: Shaped<Live>
      last: Shaped<TurnStats | null>
      session: Shaped<SessionStats>
      speeds: Shaped<number[]>
      recent: Shaped<TurnStats[]>
      isBandHidden: boolean
    }
  }
}
