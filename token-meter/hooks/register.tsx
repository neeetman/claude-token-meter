import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register, TurnUsage } from 'claude-code'

import type { Live, SessionStats, TurnStats } from '../types'

const PLUGIN = 'token-meter'
const PANE = 'token-meter'
const PANE_TITLE = 'Token meter'

const EMPTY_SESSION: SessionStats = {
  turns: 0,
  timeMs: 0,
  generatingMs: 0,
  speedOutput: 0,
  ttftSumMs: 0,
  ttftCount: 0,
  input: 0,
  cacheWrite: 0,
  cacheRead: 0,
  output: 0,
  thinkingEst: 0,
  peakTps: 0,
  subagentTokens: 0,
  subagentRequests: 0,
}
const IDLE: Live = { phase: 'idle', tps: 0, isEstimate: false, model: '' }

// Bump a tag when that value's fields change: the old value is then declined.
const live = atom({ plugin: 'token-meter', key: 'live' } as const, IDLE, { shape: 'live-2' })
const last = atom({ plugin: 'token-meter', key: 'last' } as const, null, { shape: 'turn-2' })
const session = atom({ plugin: 'token-meter', key: 'session' } as const, EMPTY_SESSION, {
  shape: 'session-2',
})
const speeds = atom({ plugin: 'token-meter', key: 'speeds' } as const, [], { shape: 'speeds-2' })
const recent = atom({ plugin: 'token-meter', key: 'recent' } as const, [], { shape: 'turns-2' })
const isBandHidden = atom({ plugin: 'token-meter', key: 'isBandHidden' } as const, false)

const SPEED_SAMPLES = 48
const RECENT_TURNS = 12
const LIVE_EVERY_MS = 250
// A request counts toward tok/s only when its window is long enough to time
// and the result is a speed a model can reach; anything else is a burst
// (text or tool JSON delivered at once) and would read as thousands of tok/s.
const MIN_GEN_MS = 400
const MIN_OUTPUT = 32
const MAX_TPS = 1000

function isPlausible(output: number, genMs: number): boolean {
  return genMs >= MIN_GEN_MS && output >= MIN_OUTPUT && output / (genMs / 1000) <= MAX_TPS
}

// ---------- measuring ----------

type Step = {
  ttftMs: number | null
  genMs: number
  usage: TurnUsage | null
  thinkChars: number
  otherChars: number
}

type Turn = {
  id: string
  startedAt: number
  firstTextAt: number | null
  steps: Step[]
  model: string
}

/** Rough token count of streamed text, for the live figure only. */
function estimateTokens(s: string): number {
  let ascii = 0
  let wide = 0
  for (let i = 0; i < s.length; i++) {
    if (s.charCodeAt(i) < 128) ascii++
    else wide++
  }
  return ascii / 4 + wide * 0.9
}

function totalOf(u: TurnUsage): number {
  return u.input_tokens + u.cache_creation_input_tokens + u.cache_read_input_tokens + u.output_tokens
}

function summarize(turn: Turn, durationMs: number, isAborted: boolean): TurnStats {
  let input = 0
  let cacheWrite = 0
  let cacheRead = 0
  let output = 0
  let thinkingEst = 0
  let genMs = 0
  let speedOut = 0
  let ttftSum = 0
  let ttftN = 0
  let model = turn.model
  for (const s of turn.steps) {
    if (s.ttftMs !== null) {
      ttftSum += s.ttftMs
      ttftN++
    }
    if (!s.usage) continue
    input += s.usage.input_tokens
    cacheWrite += s.usage.cache_creation_input_tokens
    cacheRead += s.usage.cache_read_input_tokens
    output += s.usage.output_tokens
    model = s.usage.model || model
    const chars = s.thinkChars + s.otherChars
    if (chars > 0) thinkingEst += Math.round((s.usage.output_tokens * s.thinkChars) / chars)
    if (isPlausible(s.usage.output_tokens, s.genMs)) {
      genMs += s.genMs
      speedOut += s.usage.output_tokens
    }
  }
  const first = turn.steps[0]
  return {
    id: turn.id,
    endedAt: Date.now(),
    model,
    tps: genMs > 0 ? speedOut / (genMs / 1000) : 0,
    firstTokenMs: first?.ttftMs ?? null,
    firstTextMs: turn.firstTextAt === null ? null : turn.firstTextAt - turn.startedAt,
    durationMs,
    generatingMs: genMs,
    requests: turn.steps.length,
    avgFirstTokenMs: ttftN > 0 ? ttftSum / ttftN : null,
    input,
    cacheWrite,
    cacheRead,
    output,
    thinkingEst,
    isAborted,
  }
}

// ---------- formatting ----------

function fmtTokens(n: number): string {
  if (n >= 1e9) return `${(n / 1e9).toFixed(2)}B`
  if (n >= 1e6) return `${(n / 1e6).toFixed(2)}M`
  if (n >= 1e4) return `${(n / 1e3).toFixed(1)}k`
  return Math.round(n).toLocaleString('en-US')
}

function fmtCount(n: number): string {
  return Math.round(n).toLocaleString('en-US')
}

function fmtSecs(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms)) return '—'
  const s = ms / 1000
  if (s < 60) return `${s.toFixed(s < 10 ? 2 : 1)}s`
  const m = Math.floor(s / 60)
  if (m < 60) return `${m}m ${String(Math.floor(s % 60)).padStart(2, '0')}s`
  return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, '0')}m`
}

function fmtTps(n: number): string {
  return n > 0 ? String(Math.round(n)) : '—'
}

function fmtClock(epochMs: number): string {
  const d = new Date(epochMs)
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

function prettyModel(id: string): string {
  if (!id) return ''
  const parts = id.replace(/^claude-/, '').split('-').filter(p => !/^\d{8}$/.test(p))
  const name = parts.filter(p => !/^\d+$/.test(p))
  const ver = parts.filter(p => /^\d+$/.test(p))
  const label = name.map(p => p.charAt(0).toUpperCase() + p.slice(1)).join(' ')
  return ver.length > 0 ? `${label} ${ver.join('.')}` : label
}

function cacheHit(input: number, write: number, readN: number): number {
  const all = input + write + readN
  return all > 0 ? readN / all : 0
}

const BLOCKS = '▁▂▃▄▅▆▇█'
function sparkText(values: readonly number[], width: number): string {
  const vs = values.slice(-width)
  if (vs.length === 0) return ''
  const max = Math.max(...vs, 1)
  return vs.map(v => BLOCKS[Math.min(7, Math.round((v / max) * 7))] ?? '▁').join('')
}

const ACCENT = '#D97757'
function sparkSvg(values: readonly number[]): string {
  const W = 600
  const H = 96
  const pad = 6
  const vs = values.length >= 2 ? values.slice(-SPEED_SAMPLES) : [values[0] ?? 0, values[0] ?? 0]
  const max = Math.max(...vs, 1) * 1.15
  const step = (W - pad * 2) / (vs.length - 1)
  const pts = vs.map((v, i) => [pad + i * step, H - pad - (v / max) * (H - pad * 2)] as const)
  const line = pts.map(([x, y], i) => `${i === 0 ? 'M' : 'L'}${x.toFixed(1)},${y.toFixed(1)}`).join(' ')
  const area = `${line} L${(W - pad).toFixed(1)},${H - pad} L${pad},${H - pad} Z`
  const lastPt = pts[pts.length - 1] ?? [0, 0]
  const grid = [0.25, 0.5, 0.75]
    .map(f => {
      const y = (pad + f * (H - pad * 2)).toFixed(1)
      return `<line x1="${pad}" x2="${W - pad}" y1="${y}" y2="${y}" stroke="rgba(128,128,128,0.18)" stroke-width="1" stroke-dasharray="3 5"/>`
    })
    .join('')
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" preserveAspectRatio="none">` +
    `<defs><linearGradient id="g" x1="0" y1="0" x2="0" y2="1">` +
    `<stop offset="0" stop-color="${ACCENT}" stop-opacity="0.38"/>` +
    `<stop offset="1" stop-color="${ACCENT}" stop-opacity="0.02"/></linearGradient></defs>` +
    grid +
    `<path d="${area}" fill="url(#g)"/>` +
    `<path d="${line}" fill="none" stroke="${ACCENT}" stroke-width="2.2" stroke-linejoin="round" stroke-linecap="round"/>` +
    `<circle cx="${lastPt[0].toFixed(1)}" cy="${lastPt[1].toFixed(1)}" r="3.6" fill="${ACCENT}"/>` +
    `</svg>`
  )
}

const BAR = '#5B8DEF'
function barSvg(ratio: number): string {
  const W = 600
  const H = 8
  const w = Math.max(0, Math.min(1, ratio)) * W
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" preserveAspectRatio="none">` +
    `<rect x="0" y="0" width="${W}" height="${H}" rx="4" fill="rgba(128,128,128,0.22)"/>` +
    `<rect x="0" y="0" width="${w.toFixed(1)}" height="${H}" rx="4" fill="${BAR}"/>` +
    `</svg>`
  )
}

// ---------- hooks ----------

function openPane($: EngineInterface) {
  return $.ui.open({ id: PANE, title: PANE_TITLE })
}

export const register: Register = on => {
  let turn: Turn | null = null


  on('session.start', async ($, e, next) => {
    await $.command.register({
      name: 'token-meter',
      description: 'Open the token meter pane (tok/s, first token, cache, totals)',
    })
    await $.command.register({
      name: 'token-meter-reset',
      description: 'Reset the token meter session totals',
    })
    return next(e)
  })

  on('command.run', { command: 'token-meter' }, async $ => {
    await update($, isBandHidden, () => false)
    await $.ui.open({ id: PANE, title: PANE_TITLE })
    return { text: 'Token meter opened.' }
  })

  on('command.run', { command: 'token-meter-reset' }, async $ => {
    await update($, session, () => EMPTY_SESSION)
    await update($, speeds, () => [])
    await update($, recent, () => [])
    return { text: 'Token meter totals reset.' }
  })

  on('turn.start', async ($, e, next) => {
    if (e.agentId === undefined) {
      turn = { id: e.turnId, startedAt: performance.now(), firstTextAt: null, steps: [], model: '' }
      void update($, live, (l): Live => ({ ...(l ?? IDLE), phase: 'waiting' }))
    }
    return next(e)
  })

  on('turn.step', async function* ($, e, next) {
    const isMain = e.agentId === undefined
    const sentAt = performance.now()
    // First byte of the response (any chunk, the API's envelope included):
    // generation is timed from here, so thinking that is not streamed and
    // tool-call JSON that arrives in one burst still fall inside the window.
    let firstByteAt: number | null = null
    let firstAt: number | null = null
    let stopAt: number | null = null
    let usage: TurnUsage | null = null
    let thinkChars = 0
    let otherChars = 0
    let estTokens = 0
    let lastLiveAt = 0

    if (isMain) {
      if (!turn || turn.id !== e.turnId) {
        turn = { id: e.turnId, startedAt: sentAt, firstTextAt: null, steps: [], model: e.model }
      }
      turn.model = e.model
      void update($, live, (l): Live => ({ ...(l ?? IDLE), phase: 'waiting', model: e.model }))
    }

    const it = next(e)[Symbol.asyncIterator]()
    let result
    for (;;) {
      const r = await it.next()
      if (r.done) {
        result = r.value
        break
      }
      const c = r.value
      try {
        const now = performance.now()
        if (firstByteAt === null) firstByteAt = now
        let piece = ''
        if (c.kind === 'thinking') {
          piece = c.text
          thinkChars += piece.length
        } else if (c.kind === 'text') {
          piece = c.text
          otherChars += piece.length
          if (isMain && turn && turn.firstTextAt === null && piece.trim() !== '') turn.firstTextAt = now
        } else if (c.kind === 'input') {
          piece = c.json
          otherChars += piece.length
        } else if (c.kind === 'tool') {
          piece = c.name
        } else if (c.kind === 'stop') {
          stopAt = now
          usage = c.usage
        }
        if (piece !== '' && firstAt === null) firstAt = now
        estTokens += estimateTokens(piece)
        if (isMain && firstAt !== null && stopAt === null && now - lastLiveAt >= LIVE_EVERY_MS) {
          lastLiveAt = now
          const secs = (now - firstAt) / 1000
          if (secs > 0.2) {
            const tps = estTokens / secs
            void update($, live, (): Live => ({ phase: 'streaming', tps, isEstimate: true, model: e.model }))
          }
        }
      } catch {
        // Measuring must never get in the way of the stream.
      }
      yield c
    }

    try {
      const u = usage ?? result?.usage ?? null
      if (!isMain) {
        if (u) {
          const add = totalOf(u)
          void update($, session, s => ({
            ...(s ?? EMPTY_SESSION),
            subagentTokens: (s ?? EMPTY_SESSION).subagentTokens + add,
            subagentRequests: (s ?? EMPTY_SESSION).subagentRequests + 1,
          }))
        }
      } else if (turn) {
        const end = stopAt ?? performance.now()
        const start = firstByteAt ?? firstAt
        const genMs = start === null ? 0 : end - start
        turn.steps.push({
          ttftMs: start === null ? null : start - sentAt,
          genMs,
          usage: u,
          thinkChars,
          otherChars,
        })
        if (u && isPlausible(u.output_tokens, genMs)) {
          const tps = u.output_tokens / (genMs / 1000)
          void update($, speeds, list => [...(list ?? []), tps].slice(-SPEED_SAMPLES))
          void update($, live, (): Live => ({ phase: 'waiting', tps, isEstimate: false, model: u.model || e.model }))
        } else {
          void update($, live, (l): Live => ({ ...(l ?? IDLE), phase: 'waiting' }))
        }
      }
    } catch {
      // ignore
    }
    return result
  })

  on('turn.complete', async ($, e, next) => {
    if (e.agentId === undefined && turn && turn.id === e.turnId) {
      const stats = summarize(turn, e.durationMs, e.isAborted)
      turn = null
      await update($, last, () => stats)
      await update($, recent, list => [stats, ...(list ?? [])].slice(0, RECENT_TURNS))
      await update($, session, prev => {
        const s = prev ?? EMPTY_SESSION
        return {
          ...s,
          turns: s.turns + 1,
          timeMs: s.timeMs + stats.durationMs,
          generatingMs: s.generatingMs + stats.generatingMs,
          speedOutput: s.speedOutput + (stats.generatingMs > 0 ? stats.tps * (stats.generatingMs / 1000) : 0),
          ttftSumMs: s.ttftSumMs + (stats.avgFirstTokenMs ?? 0) * stats.requests,
          ttftCount: s.ttftCount + (stats.avgFirstTokenMs === null ? 0 : stats.requests),
          input: s.input + stats.input,
          cacheWrite: s.cacheWrite + stats.cacheWrite,
          cacheRead: s.cacheRead + stats.cacheRead,
          output: s.output + stats.output,
          thinkingEst: s.thinkingEst + stats.thinkingEst,
          peakTps: Math.max(s.peakTps, stats.tps),
        }
      })
      await update($, live, (): Live => ({ phase: 'idle', tps: stats.tps, isEstimate: false, model: stats.model }))
    }
    return next(e)
  })


  // ---------- band above the prompt ----------

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    if (e.props.hasSurvey || (await read($, isBandHidden))) return next(e)
    const { Box, Text, Button } = $.ui.resolve(e)
    const l = await read($, live)
    const t = await read($, last)
    const isBusy = e.props.isWorking || l.phase !== 'idle'
    const narrow = e.props.bodyColumns < 80

    const stat = (key: string, value: string, label: string, accent?: boolean) => (
      <Text key={key}>
        <Text weight="medium" tabular color={accent ? 'claude' : undefined}>
          {value}
        </Text>
        <Text dimColor>{` ${label}`}</Text>
      </Text>
    )

    const tps = isBusy && l.tps > 0 ? l.tps : t?.tps ?? 0
    const tpsText = `${l.isEstimate && isBusy ? '~' : ''}${fmtTps(tps)}`

    const stats: JSX.Element[] = [stat('tps', tpsText, 'tok/s', true)]
    if (t !== null) {
      stats.push(stat('ttft', fmtSecs(t.firstTokenMs), 'first token'))
      stats.push(
        stat('out', fmtTokens(t.output), !narrow && t.thinkingEst > 0 ? `out · ≈${fmtTokens(t.thinkingEst)} think` : 'out'),
      )
      if (!narrow) {
        stats.push(stat('total', fmtTokens(t.input + t.cacheWrite + t.cacheRead + t.output), 'total'))
        stats.push(stat('time', fmtSecs(t.durationMs), 'time'))
      }
    }

    return (
      <Box flexDirection="row" justifyContent="space-between" alignItems="center" width="100%" paddingX="xs">
        <Box flexDirection="row" alignItems="center" columnGap="lg" flexShrink={1} flexWrap="wrap">
          <Text color={isBusy ? 'claude' : 'success'}>●</Text>
          {stats}
          {t === null && !isBusy ? <Text dimColor>Token meter · waiting for the next response</Text> : null}
        </Box>
        <Button key="details" plain label="Details" onPress={() => openPane($)} />
      </Box>
    )
  })

  // ---------- detail pane ----------

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const els = $.ui.resolve(e)
    const { Box, Text, Button } = els
    const Svg = 'Svg' in els ? els.Svg : undefined
    const l = await read($, live)
    const t = await read($, last)
    const s = await read($, session)
    const sp = await read($, speeds)
    const turns = await read($, recent)
    const cols = e.props.bodyColumns

    const isBusy = l.phase !== 'idle'
    const heroTps = isBusy && l.tps > 0 ? l.tps : t?.tps ?? 0
    const model = prettyModel(l.model || t?.model || '')
    const peak = Math.max(s.peakTps, ...sp, 0)
    const avg = s.generatingMs > 0 ? s.speedOutput / (s.generatingMs / 1000) : 0
    const avgTtft = s.ttftCount > 0 ? s.ttftSumMs / s.ttftCount : null

    // ----- building blocks -----

    const card = (title: string, body: JSX.Element, right?: JSX.Element) => (
      <Box
        flexDirection="column"
        borderStyle="round"
        borderColor="inactive"
        paddingX="md"
        paddingY="sm"
        rowGap="sm"
      >
        <Box flexDirection="row" justifyContent="space-between" alignItems="center">
          <Text weight="semibold">{title}</Text>
          {right ?? null}
        </Box>
        {body}
      </Box>
    )
    const group = (rows: JSX.Element[]) => (
      <Box flexDirection="column" rowGap="xs">
        {rows}
      </Box>
    )
    const row = (label: string, value: string, opts?: { sub?: boolean; strong?: boolean }) => (
      <Box flexDirection="row" justifyContent="space-between" paddingLeft={opts?.sub ? 'md' : 0}>
        <Text dimColor size={opts?.sub ? 'footnote' : 'body'} weight={opts?.strong ? 'medium' : 'regular'}>
          {label}
        </Text>
        <Text
          tabular
          size={opts?.sub ? 'footnote' : 'body'}
          dimColor={opts?.sub}
          weight={opts?.strong ? 'semibold' : opts?.sub ? 'regular' : 'medium'}
        >
          {value}
        </Text>
      </Box>
    )
    const metric = (value: string, label: string) => (
      <Box flexDirection="column" rowGap="xs">
        <Text weight="medium" tabular>
          {value}
        </Text>
        <Text dimColor size="caption">
          {label}
        </Text>
      </Box>
    )
    const hitBar = (ratio: number) => {
      const pct = `${(Math.round(ratio * 1000) / 10).toFixed(1)}%`
      const width = Math.max(8, cols - 8)
      const fill = Math.round(ratio * width)
      return (
        <Box flexDirection="column" rowGap="xs" marginTop="xs">
          <Box flexDirection="row" justifyContent="space-between">
            <Text dimColor>Cache hit</Text>
            <Text tabular weight="semibold" color="suggestion">
              {pct}
            </Text>
          </Box>
          {Svg ? (
            <Svg source={barSvg(ratio)} alt={`cache hit ${pct}`} />
          ) : (
            <Text wrap="truncate">
              <Text color="suggestion">{'━'.repeat(fill)}</Text>
              <Text dimColor>{'━'.repeat(width - fill)}</Text>
            </Text>
          )}
        </Box>
      )
    }
    const tokens = (x: {
      input: number
      cacheWrite: number
      cacheRead: number
      output: number
      thinkingEst: number
    }) =>
      group([
        row('Input', fmtCount(x.input + x.cacheWrite)),
        row('Uncached', fmtCount(x.input), { sub: true }),
        row('Written to cache', fmtCount(x.cacheWrite), { sub: true }),
        row('Cache read', fmtCount(x.cacheRead)),
        row('Output', fmtCount(x.output)),
        row('Thinking (est.)', `≈ ${fmtCount(x.thinkingEst)}`, { sub: true }),
        row('Text and tool calls', `≈ ${fmtCount(Math.max(0, x.output - x.thinkingEst))}`, { sub: true }),
        row('Total', fmtCount(x.input + x.cacheWrite + x.cacheRead + x.output), { strong: true }),
      ])

    // ----- hero -----

    const chart =
      sp.length === 0 ? (
        <Text dimColor size="footnote">
          Speed history appears after the first response.
        </Text>
      ) : Svg ? (
        <Svg source={sparkSvg(sp)} alt={`tok/s over the last ${sp.length} responses, peak ${Math.round(peak)}`} />
      ) : (
        <Text color="claude">{sparkText(sp, Math.max(8, cols - 8))}</Text>
      )

    const hero = (
      <Box flexDirection="column" borderStyle="round" borderColor="inactive" paddingX="md" paddingY="sm" rowGap="sm">
        <Box flexDirection="row" justifyContent="space-between" alignItems="center">
          <Text dimColor size="footnote">
            {isBusy ? (l.phase === 'streaming' ? 'Streaming' : 'Waiting for the model') : 'Throughput'}
          </Text>
          <Text dimColor size="footnote">
            {model}
          </Text>
        </Box>
        <Text>
          <Text size="title" weight="semibold" tabular color="claude">
            {`${l.isEstimate && isBusy ? '~' : ''}${fmtTps(heroTps)}`}
          </Text>
          <Text dimColor>{'  tok/s'}</Text>
        </Text>
        {chart}
        <Box flexDirection="row" columnGap="xl" flexWrap="wrap">
          {metric(`${fmtTps(peak)} tok/s`, 'Peak')}
          {metric(`${fmtTps(avg)} tok/s`, 'Session average')}
          {metric(fmtSecs(avgTtft), 'Avg first token')}
          {metric(fmtCount(sp.length), 'Responses')}
        </Box>
      </Box>
    )

    if (e.props.placement === 'widget') {
      return hero
    }

    // ----- cards -----

    const lastCard = card(
      'Last turn',
      t === null ? (
        <Text dimColor>No finished turn yet.</Text>
      ) : (
        <Box flexDirection="column" rowGap="md">
          {group([
            row('First token', fmtSecs(t.firstTokenMs)),
            row('First visible text', fmtSecs(t.firstTextMs)),
            row('Time taken', fmtSecs(t.durationMs)),
            row('Generating', fmtSecs(t.generatingMs)),
            row('Model requests', fmtCount(t.requests)),
            row('Average first token', fmtSecs(t.avgFirstTokenMs)),
          ])}
          {tokens(t)}
          {hitBar(cacheHit(t.input, t.cacheWrite, t.cacheRead))}
        </Box>
      ),
      t === null ? undefined : (
        <Text dimColor size="footnote">
          {fmtClock(t.endedAt)}
        </Text>
      ),
    )

    const sessionCard = card(
      'Session',
      <Box flexDirection="column" rowGap="md">
        {group([
          row('Turns metered', fmtCount(s.turns)),
          row('Average speed', `${fmtTps(avg)} tok/s`),
          row('Average first token', fmtSecs(avgTtft)),
          row('Time in turns', fmtSecs(s.timeMs)),
          row('Subagent tokens', fmtCount(s.subagentTokens)),
          row('Subagent requests', fmtCount(s.subagentRequests), { sub: true }),
        ])}
        {tokens(s)}
        {hitBar(cacheHit(s.input, s.cacheWrite, s.cacheRead))}
      </Box>,
      <Button
        key="reset"
        plain
        label="Reset"
        onPress={async () => {
          await update($, session, () => EMPTY_SESSION)
          await update($, speeds, () => [])
          await update($, recent, () => [])
        }}
      />,
    )

    const COLS = [
      { label: 'Time', width: '16%', end: false },
      { label: 'tok/s', width: '16%', end: true },
      { label: 'TTFT', width: '17%', end: true },
      { label: 'Out', width: '16%', end: true },
      { label: 'Total', width: '17%', end: true },
      { label: 'Took', width: '18%', end: true },
    ] as const
    const tableRow = (cells: readonly string[], opts: { head?: boolean; dim?: boolean }) => (
      <Box flexDirection="row">
        {COLS.map((c, i) => (
          <Box width={c.width} justifyContent={c.end ? 'flex-end' : 'flex-start'}>
            <Text tabular size={opts.head ? 'caption' : 'footnote'} dimColor={opts.head || opts.dim}>
              {cells[i] ?? ''}
            </Text>
          </Box>
        ))}
      </Box>
    )
    const recentCard = card(
      'Recent turns',
      turns.length === 0 ? (
        <Text dimColor>Nothing yet.</Text>
      ) : (
        <Box flexDirection="column" rowGap="xs">
          {tableRow(
            COLS.map(c => c.label),
            { head: true },
          )}
          {turns.map(x =>
            tableRow(
              [
                fmtClock(x.endedAt),
                fmtTps(x.tps),
                fmtSecs(x.firstTokenMs),
                fmtTokens(x.output),
                fmtTokens(x.input + x.cacheWrite + x.cacheRead + x.output),
                fmtSecs(x.durationMs),
              ],
              { dim: x.isAborted },
            ),
          )}
        </Box>
      ),
    )

    return (
      <Box flexDirection="column" paddingX="sm" paddingY="sm" rowGap="lg">
        {hero}
        {lastCard}
        {sessionCard}
        {recentCard}
        <Text dimColor size="caption">
          tok/s = output tokens ÷ streaming time, per request. The thinking split is estimated from streamed text.
        </Text>
      </Box>
    )
  })
}
