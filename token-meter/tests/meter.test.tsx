import { expect, test } from 'claude-code/testing'

const PANE = {
  plugin: 'token-meter',
  component: 'Pane',
  requestId: 'token-meter',
  props: {
    title: 'Token meter',
    isFocused: false,
    bodyColumns: 60,
    placement: 'dock',
    scroll: { offset: 0, bodyRows: 40 },
    view: {},
  },
} as const

const BAND = {
  plugin: 'token-meter',
  component: 'AbovePrompt',
  props: {
    hasSurvey: false,
    isCollapsed: false,
    isWorking: false,
    maxRows: 6,
    bodyColumns: 100,
    scroll: { offset: 0, bodyRows: 6 },
  },
} as const

function spin(ms: number) {
  const until = performance.now() + ms
  while (performance.now() < until) {
    // wait on the real clock: the meter times with performance.now()
  }
}

test('one turn fills the band and the pane on every surface', async ($, on) => {
  on('turn.start', (_, e) => ({ turnId: e.turnId }))
  on('turn.step', async function* (_, e) {
    yield { kind: 'thinking', index: 0, text: 'thinking about it '.repeat(20) }
    spin(300)
    yield { kind: 'text', index: 1, text: 'Here is the answer. '.repeat(30) }
    spin(300)
    const usage = {
      input_tokens: 8,
      output_tokens: 300,
      cache_read_input_tokens: 200000,
      cache_creation_input_tokens: 1500,
      model: 'claude-opus-5-5',
    }
    yield { kind: 'stop', stopReason: 'end_turn', usage }
    return { turnId: e.turnId, index: e.index, answer: 'x', toolUses: [], stopReason: 'end_turn', usage }
  })
  on('turn.complete', (_, e) => ({ text: e.answer }))

  await $.turn.start({ text: 'hi', turnId: 't1' })
  for await (const _ of $.turn.step({ turnId: 't1', index: 0, model: 'claude-opus-5-5', messageCount: 1 })) {
    // drain
  }
  await $.turn.complete({ answer: 'x', durationMs: 1234, isAborted: false, turnId: 't1', reason: 'answer' })

  for (const surface of ['desktop', 'terminal', 'mobile', 'vscode'] as const) {
    const band = await $.ui.mount({ ...BAND, surface })
    expect(await band.find({ type: 'Text', text: /tok\/s/ })).toBeDefined()
    expect(await band.find({ key: 'details' })).toBeDefined()
    await band.unmount()

    const pane = await $.ui.mount({ ...PANE, surface })
    expect(await pane.find({ type: 'Text', text: /First visible text/ })).toBeDefined()
    expect(await pane.find({ type: 'Text', text: /200,000/ })).toBeDefined()
    await pane.unmount()
  }
})

test('the band invites before any turn', async $ => {
  const band = await $.ui.mount({ ...BAND, surface: 'desktop' })
  expect(await band.find({ type: 'Text', text: /waiting for the next response/ })).toBeDefined()
  await band.unmount()
})

test('a burst after unstreamed thinking is timed from the first byte', async ($, on) => {
  on('turn.start', (_, e) => ({ turnId: e.turnId }))
  on('turn.step', async function* (_, e) {
    // The response opens (an empty thinking piece stands in for the envelope,
    // which a test cannot make), the model thinks unseen, then the tool call
    // lands at once.
    yield { kind: 'thinking', index: 0, text: '' }
    spin(500)
    yield { kind: 'tool', index: 0, id: 'tu1', name: 'Bash' }
    yield { kind: 'input', index: 0, json: '{"command":"ls"}' }
    const usage = {
      input_tokens: 10,
      output_tokens: 300,
      cache_read_input_tokens: 0,
      cache_creation_input_tokens: 0,
      model: 'claude-opus-5-5',
    }
    yield { kind: 'stop', stopReason: 'tool_use', usage }
    return { turnId: e.turnId, index: e.index, answer: '', toolUses: [], stopReason: 'tool_use', usage }
  })
  on('turn.complete', (_, e) => ({ text: e.answer }))

  await $.turn.start({ text: 'go', turnId: 't2' })
  for await (const _ of $.turn.step({ turnId: 't2', index: 0, model: 'claude-opus-5-5', messageCount: 1 })) {
    // drain
  }
  await $.turn.complete({ answer: '', durationMs: 900, isAborted: false, turnId: 't2', reason: 'answer' })

  const pane = await $.ui.mount({ ...PANE, surface: 'desktop' })
  const big = await pane.find({ type: 'Text', text: /^\d+$/ })
  const tps = Number(big?.text)
  expect(tps).toBeGreaterThan(300)
  expect(tps).toBeLessThan(700)
  await pane.unmount()
})
