import { expect, mock, test } from 'claude-code/testing'
import type { On } from 'claude-code'

import {
  DEFAULT_ENDPOINT,
  DEFAULT_SETTINGS,
  decide,
  effect,
  fallbackFor,
  needsYou,
  parseEndpoint,
  parseSecondsOrOff,
  toSettings,
  uuidV4,
} from './logic'

// ── 純函式 ──

const S = DEFAULT_SETTINGS

test('needsYou：只有 Claude 在找你的等待才算', async () => {
  expect(needsYou({ status: 'waiting', waitingFor: 'permission prompt' })).toBe(true)
  expect(needsYou({ status: 'waiting', waitingFor: 'input needed' })).toBe(true)
  expect(needsYou({ status: 'waiting', waitingFor: 'dialog open' })).toBe(false)
  expect(needsYou({ status: 'busy' })).toBe(false)
})

test('decide：進入等待震 attention，換等待對象再震，同一個等待不重震', async () => {
  const perm = { status: 'waiting', waitingFor: 'permission prompt' } as const
  const ask = { status: 'waiting', waitingFor: 'input needed' } as const
  expect(decide({ status: 'busy' }, perm, 1000, S)).toEqual({ action: 'attention' })
  expect(decide(perm, ask, 1000, S)).toEqual({ action: 'attention' })
  expect(decide(perm, perm, 1000, S)).toEqual({ action: 'none' })
  expect(decide(perm, { status: 'busy' }, 1000, S)).toEqual({ action: 'stop' })
})

test('decide：工作夠久才在結束時震 done；第一次觀察與關閉時不震', async () => {
  expect(decide({ status: 'busy' }, { status: 'idle' }, 10_000, S)).toEqual({ action: 'done' })
  expect(decide({ status: 'busy' }, { status: 'idle' }, 9_999, S)).toEqual({ action: 'stop' })
  expect(decide({ status: 'busy' }, { status: 'idle' }, 60_000, { ...S, doneAfter: null })).toEqual({
    action: 'stop',
  })
  expect(decide(undefined, { status: 'waiting', waitingFor: 'permission prompt' }, 0, S)).toEqual({
    action: 'none',
  })
  expect(
    decide({ status: 'busy' }, { status: 'waiting', waitingFor: 'permission prompt' }, 0, { ...S, enabled: false }),
  ).toEqual({ action: 'stop' })
})

test('toSettings：不合法的值用預設值', async () => {
  expect(toSettings({})).toEqual(S)
  expect(
    toSettings({ intensity: 2, doneAfter: -1, repeatEvery: 1, repeatTimes: 1.5, attentionStyle: 'nope', doneStyle: 3 }),
  ).toEqual(S)
  expect(
    toSettings({
      enabled: false,
      intensity: 0.3,
      doneAfter: null,
      repeatEvery: null,
      repeatTimes: 5,
      attentionStyle: 'chime',
      doneStyle: 'pulse',
      endpoint: 'http://localhost:8080/',
    }),
  ).toEqual({
    enabled: false,
    intensity: 0.3,
    doneAfter: null,
    repeatEvery: null,
    repeatTimes: 5,
    attentionStyle: 'chime',
    doneStyle: 'pulse',
    endpoint: 'http://localhost:8080',
  })
  expect(toSettings({ endpoint: 'ftp://localhost' }).endpoint).toBe(DEFAULT_ENDPOINT)
})

test('parseEndpoint：只收 http(s) 位址，拿掉結尾的斜線', async () => {
  expect(parseEndpoint('http://127.0.0.1:59723')).toBe('http://127.0.0.1:59723')
  expect(parseEndpoint('http://localhost:8080/')).toBe('http://localhost:8080')
  expect(parseEndpoint('https://mac.local/fmm/')).toBe('https://mac.local/fmm')
  expect(parseEndpoint('http://[::1]:59723')).toBe('http://[::1]:59723')
  for (const bad of [
    undefined,
    42,
    '',
    'localhost:59723',
    '127.0.0.1',
    'ftp://localhost',
    'http://',
    'http://user:pw@localhost',
    'http://localhost/?a=1',
    'http://localhost/#x',
    'http://local host',
    'http://localhost:99999',
  ]) {
    expect(parseEndpoint(bad)).toBe(undefined)
  }
})

test('effect 與 uuid、參數解析', async () => {
  const taps = effect('taps', 0.6)
  expect(taps.length).toBe(1)
  expect(taps[0]!.path).toBe('/v1/sequences')
  expect((taps[0]!.body.steps as { intensity: number }[]).map(s => s.intensity)).toEqual([0.6, 0.6, 0.6])
  expect(effect('pulse', 0.5)).toEqual([
    { path: '/v1/resonance', body: { mode: 'timed', intensity: 0.5, fineness: 0.5, durationMs: 300 }, afterMs: 0 },
  ])
  const chime = effect('chime', 1)
  expect(chime.map(c => [c.path, c.body.frequencyHz, c.afterMs])).toEqual([
    ['/v1/tones', 880, 200],
    ['/v1/tones', 660, 0],
  ])
  expect(uuidV4()).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
  expect(parseSecondsOrOff('off', { min: 0, max: 10 })).toBe(null)
  expect(parseSecondsOrOff('5', { min: 0, max: 10 })).toBe(5)
  expect(parseSecondsOrOff('11', { min: 0, max: 10 })).toBe(undefined)
  expect(parseSecondsOrOff(undefined, { min: 0, max: 10 })).toBe(undefined)
})

// ── 整個 mod ──

type Sent = { url: string; body: unknown; client: string | undefined }

function world(on: On): { sent: Sent[]; store: Map<string, unknown>; isDown: boolean; isToneGone: boolean } {
  const w = { sent: [] as Sent[], store: new Map<string, unknown>(), isDown: false, isToneGone: false }
  on('store.get', (_, e) => ({ value: w.store.get(e.key) }))
  on('store.set', (_, e) => {
    w.store.set(e.key, e.value)

    return { value: { isSet: true, version: 1 } }
  })
  on('http.fetch', (_, e) => {
    if (w.isDown) {
      throw new Error('connect ECONNREFUSED')
    }
    if (w.isToneGone && e.url.endsWith('/v1/tones')) {
      return { value: { status: 404, ok: false, headers: {}, text: '{"error":"not_found"}' } }
    }
    if (e.url.endsWith('/v1/status')) {
      return { value: { status: 200, ok: true, headers: {}, text: '{"outputAvailable":true,"hapticEnabled":true,"mode":"localAPI"}' } }
    }
    w.sent.push({
      url: e.url,
      body: JSON.parse(String(e.init?.body)),
      client: e.init?.headers?.['X-FMM-Client'],
    })

    return { value: { status: 200, ok: true, headers: {}, text: '{"ok":true}' } }
  })
  on('ui.log', () => ({ value: undefined }))
  on('command.register', (_, e) => ({ value: { command: e.name } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.state', (_, e) => ({ status: e.status }))

  return w
}

const START = { cwd: '/work/app', surface: 'terminal', isInteractive: true } as const

/** 模擬使用者輸入 `/haptic <args>`。 */
function haptic(args: string) {
  return {
    command: 'haptic',
    args,
    origin: { kind: 'composer' },
    presentation: { isFullscreen: false, columns: 120 },
  } as const
}

test('權限確認時震 attention，之後每 30 秒再震，回應後停', async ($, on) => {
  const clock = mock.clock(on)
  const w = world(on)
  await $.session.start(START)

  await $.session.state({ status: 'busy' })
  await $.session.state({ status: 'waiting', waitingFor: 'permission prompt' })
  expect(w.sent.length).toBe(1)
  expect(w.sent[0]!.url).toBe('http://127.0.0.1:59723/v1/resonance')
  expect(w.sent[0]!.client).toBe(w.store.get('clientId'))

  await clock.advance(30_000)
  expect(w.sent.length).toBe(2)

  await $.session.state({ status: 'busy' })
  await clock.advance(120_000)
  expect(w.sent.length).toBe(2)
})

test('工作 10 秒以上才在結束時震 done', async ($, on) => {
  const clock = mock.clock(on)
  const w = world(on)
  await $.session.start(START)

  await $.session.state({ status: 'busy' })
  await clock.advance(3_000)
  await $.session.state({ status: 'idle' })
  expect(w.sent.length).toBe(0)

  await $.session.state({ status: 'busy' })
  await clock.advance(12_000)
  await $.session.state({ status: 'idle' })
  expect(w.sent.length).toBe(1)
  expect(w.sent[0]!.body).toEqual(effect('taps', S.intensity)[0]!.body)
})

test('/haptic style 換掉做完的風格；音調風格依序送出兩個音', async ($, on) => {
  const clock = mock.clock(on)
  const w = world(on)
  await $.session.start(START)

  const picked = await $.command.run(haptic('style done chime'))
  expect(JSON.stringify(picked)).toMatch(/style: done chime/)
  expect(w.store.get('doneStyle')).toBe('chime')

  await $.session.state({ status: 'busy' })
  await clock.advance(12_000)
  const idle = $.session.state({ status: 'idle' })
  await clock.advance(200)
  await idle
  expect(w.sent.map(s => [s.url.replace('http://127.0.0.1:59723', ''), (s.body as { frequencyHz: number }).frequencyHz])).toEqual([
    ['/v1/tones', 880],
    ['/v1/tones', 660],
  ])

  const bad = await $.command.run(haptic('style done nope'))
  expect(JSON.stringify(bad)).toMatch(/style takes attention or done/)
})

test('/haptic off 之後不震；API 連不上時 test 回報原因', async ($, on) => {
  mock.clock(on)
  const w = world(on)
  await $.session.start(START)

  await $.command.run(haptic('off'))
  await $.session.state({ status: 'busy' })
  await $.session.state({ status: 'waiting', waitingFor: 'permission prompt' })
  expect(w.sent.length).toBe(0)

  w.isDown = true
  const result = await $.command.run(haptic('test'))
  expect(JSON.stringify(result)).toMatch(/unreachable/)
})

test('fallbackFor：只有 Beta 風格會改用穩定風格', async () => {
  expect(fallbackFor('chime', 'attention')).toBe('buzz')
  expect(fallbackFor('rise', 'done')).toBe('taps')
  expect(fallbackFor('pulse', 'attention')).toBe(undefined)
})

test('tones 被拒絕時改用 buzz 震，並在 /haptic 留下原因', async ($, on) => {
  mock.clock(on)
  const w = world(on)
  w.isToneGone = true
  await $.session.start(START)

  await $.command.run(haptic('style attention chime'))
  await $.session.state({ status: 'busy' })
  await $.session.state({ status: 'waiting', waitingFor: 'permission prompt' })
  expect(w.sent.map(s => s.url.replace('http://127.0.0.1:59723', ''))).toEqual(['/v1/resonance'])
  expect(w.sent[0]!.body).toEqual(effect('buzz', S.intensity)[0]!.body)

  const tested = await $.command.run(haptic('test chime'))
  expect(JSON.stringify(tested)).toMatch(/chime failed .*vibrated buzz instead/)
  const status = await $.command.run(haptic('status'))
  expect(JSON.stringify(status)).toMatch(/used buzz instead/)
})

test('API 連不上時不改用別的風格', async ($, on) => {
  mock.clock(on)
  const w = world(on)
  w.isDown = true
  await $.session.start(START)

  const tested = await $.command.run(haptic('test chime'))
  expect(JSON.stringify(tested)).toMatch(/failed: .*unreachable/)
})

test('/haptic endpoint 換掉 API 位址，default 換回預設', async ($, on) => {
  mock.clock(on)
  const w = world(on)
  await $.session.start(START)

  const shown = await $.command.run(haptic('endpoint'))
  expect(JSON.stringify(shown)).toMatch(/endpoint: http:\/\/127\.0\.0\.1:59723 \(default\)/)

  const set = await $.command.run(haptic('endpoint http://localhost:8080/fmm/'))
  expect(JSON.stringify(set)).toMatch(/endpoint: http:\/\/localhost:8080\/fmm\\nFeel My Mac: ready/)
  expect(w.store.get('endpoint')).toBe('http://localhost:8080/fmm')

  await $.session.state({ status: 'busy' })
  await $.session.state({ status: 'waiting', waitingFor: 'permission prompt' })
  expect(w.sent.map(s => s.url)).toEqual(['http://localhost:8080/fmm/v1/resonance'])
  const status = await $.command.run(haptic('status'))
  expect(JSON.stringify(status)).toMatch(/endpoint: http:\/\/localhost:8080\/fmm\\n/)

  for (const bad of ['endpoint localhost:8080', 'endpoint ftp://localhost', 'endpoint http://a http://b']) {
    const refused = await $.command.run(haptic(bad))
    expect(JSON.stringify(refused)).toMatch(/endpoint takes default or one http\(s\) URL/)
  }
  expect(w.store.get('endpoint')).toBe('http://localhost:8080/fmm')

  await $.command.run(haptic('endpoint default'))
  expect(w.store.get('endpoint')).toBe(DEFAULT_ENDPOINT)
  await $.command.run(haptic('test'))
  expect(w.sent.at(-1)!.url).toBe('http://127.0.0.1:59723/v1/resonance')
})

test('連不上時，錯誤訊息帶出目前的位址；換位址後清掉舊的 last error', async ($, on) => {
  mock.clock(on)
  const w = world(on)
  await $.session.start(START)
  await $.command.run(haptic('endpoint http://localhost:8080'))

  w.isDown = true
  const tested = await $.command.run(haptic('test'))
  expect(JSON.stringify(tested)).toMatch(/unreachable at http:\/\/localhost:8080/)
  const status = await $.command.run(haptic('status'))
  expect(JSON.stringify(status)).toMatch(/not reachable at http:\/\/localhost:8080.*\/haptic endpoint default/)
  expect(JSON.stringify(status)).toMatch(/last error/)

  w.isDown = false
  await $.command.run(haptic('endpoint default'))
  const after = await $.command.run(haptic('status'))
  expect(JSON.stringify(after)).not.toMatch(/last error/)
})
