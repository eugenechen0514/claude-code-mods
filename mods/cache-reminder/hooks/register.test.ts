import { expect, mock, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import type { On, SessionState, TurnUsage } from 'claude-code'

import {
  type Entry,
  DEFAULT_SETTINGS,
  decideTtl,
  displayState,
  earliestWake,
  expand,
  formatClock,
  formatRemaining,
  shouldPrune,
  statusText,
  toKept,
  toSettings,
  toTimeZone,
  wakesBeforeExpiry,
} from './logic'

// ── 純函式 ──

/** 組一個 step 的 usage；context 預設 30k，高於 minContext。 */
function usage(u: { create?: number; read?: number; e5?: number; e1?: number; input?: number }): TurnUsage {
  const base: TurnUsage = {
    input_tokens: u.input ?? 30_000,
    output_tokens: 100,
    cache_creation_input_tokens: u.create ?? 0,
    cache_read_input_tokens: u.read ?? 0,
    model: 'm',
  }
  if (u.e5 !== undefined || u.e1 !== undefined) {
    return { ...base, ephemeral_5m_input_tokens: u.e5 ?? 0, ephemeral_1h_input_tokens: u.e1 ?? 0 }
  }

  return base
}

test('decideTtl：依寫入判斷 TTL，混寫取較短的', async () => {
  expect(decideTtl(usage({ create: 10, e1: 10 }), undefined)).toBe('1h')
  expect(decideTtl(usage({ create: 10, e5: 10 }), '1h')).toBe('5m')
  expect(decideTtl(usage({ create: 20, e5: 10, e1: 10 }), undefined)).toBe('5m')
  // 有寫入但 provider 沒回報 TTL
  expect(decideTtl(usage({ create: 10 }), '1h')).toBe('5m')
})

test('decideTtl：只讀沿用上次的 TTL，沒有前例用 5m，沒用到快取回傳 null', async () => {
  expect(decideTtl(usage({ read: 10 }), '1h')).toBe('1h')
  expect(decideTtl(usage({ read: 10 }), undefined)).toBe('5m')
  expect(decideTtl(usage({}), '1h')).toBeNull()
})

test('displayState：running 一律 wait，awaiting 依時間推算', async () => {
  const clock = { lastRequestAt: 0, ttl: '5m' as const }
  expect(displayState({ ...clock, awaiting: false }, 400_000, DEFAULT_SETTINGS)).toBe('wait')
  expect(displayState({ ...clock, awaiting: true }, 100_000, DEFAULT_SETTINGS)).toBe('idle')
  expect(displayState({ ...clock, awaiting: true }, 240_000, DEFAULT_SETTINGS)).toBe('soon')
  expect(displayState({ ...clock, awaiting: true }, 300_000, DEFAULT_SETTINGS)).toBe('expired')
  expect(displayState({ awaiting: true }, 0, DEFAULT_SETTINGS)).toBe('none')
})

test('shouldPrune：過期一小時後、或太久沒更新才清', async () => {
  const entry: Entry = {
    sessionId: 'a',
    cwd: '/p',
    lastRequestAt: 0,
    ttl: '5m',
    awaiting: true,
    muted: false,
    updatedAt: 0,
  }
  expect(shouldPrune(entry, 300_000 + 3_600_000)).toBe(false)
  expect(shouldPrune(entry, 300_001 + 3_600_000)).toBe(true)
  // 還在跑的不因為到期而清，只看 updatedAt
  expect(shouldPrune({ ...entry, awaiting: false, updatedAt: 3_000_000 }, 3_000_000 + 3_600_001)).toBe(false)
  expect(shouldPrune({ ...entry, awaiting: false, updatedAt: 0 }, 2 * 3_600_000 + 1)).toBe(true)
})

test('formatRemaining 與 expand', async () => {
  expect(formatRemaining(60_000)).toBe('60 秒')
  expect(formatRemaining(300_000)).toBe('5 分鐘')
  expect(expand('{project} 快取剩 {remaining}{x}', { project: 'app', remaining: '60 秒' })).toBe(
    'app 快取剩 60 秒{x}',
  )
})

test('earliestWake：取最早的 next_fire_at；沒有這個欄位就是 undefined', async () => {
  expect(earliestWake([{ next_fire_at: 300 }, { next_fire_at: 100 }, { schedule: '* * * * *' }])).toBe(100)
  expect(earliestWake([{ schedule: '57 11 16 12 *' }])).toBeUndefined()
  expect(earliestWake(undefined)).toBeUndefined()
  expect(earliestWake([null, { next_fire_at: 'soon' }])).toBeUndefined()
})

test('wakesBeforeExpiry：到期前 5 秒以前；排程時間過後 1 分鐘內仍算', async () => {
  expect(wakesBeforeExpiry(200_000, 100_000, 300_000)).toBe(true)
  expect(wakesBeforeExpiry(296_000, 100_000, 300_000)).toBe(false)
  expect(wakesBeforeExpiry(50_000, 100_000, 300_000)).toBe(true)
  expect(wakesBeforeExpiry(40_000, 100_000, 300_000)).toBe(false)
  expect(wakesBeforeExpiry(undefined, 100_000, 300_000)).toBe(false)
})

test('statusText：有排程時附上 wake 時刻', async () => {
  expect(statusText('idle', { expires: 300_000, ttl: '5m' }, 100_000, 200_000)).toMatch(/^idle 5m → \d\d:\d\d · wake \d\d:\d\d$/)
  expect(statusText('wait', { expires: 300_000, ttl: '5m' }, 100_000, 200_000)).toMatch(/^wait 5m → \d\d:\d\d$/)
})

test('formatClock：指定時區時用該時區的 24 小時制 HH:MM', async () => {
  const at = Date.UTC(2026, 11, 16, 6, 59)
  expect(formatClock(at, 'UTC')).toBe('06:59')
  expect(formatClock(at, 'Asia/Taipei')).toBe('14:59')
  // 跨日、午夜顯示 00 而不是 24
  expect(formatClock(Date.UTC(2026, 11, 16, 16, 5), 'Asia/Taipei')).toBe('00:05')
  expect(formatClock(Date.UTC(2026, 11, 16, 0, 0), 'UTC')).toBe('00:00')
  // 沒指定時區：跑 hook 那台機器的本地時區
  const d = new Date(at)
  const pad = (n: number) => String(n).padStart(2, '0')
  expect(formatClock(at)).toBe(`${pad(d.getHours())}:${pad(d.getMinutes())}`)
})

test('statusText：帶時區時到期與 wake 時刻都用該時區', async () => {
  const now = Date.UTC(2026, 11, 16, 6, 0)
  expect(statusText('idle', { expires: now + 3_540_000, ttl: '1h' }, now, now + 600_000, 'Asia/Taipei')).toBe('idle 1h → 14:59 · wake 14:10')
  expect(statusText('wait', { expires: now + 3_540_000, ttl: '1h' }, now, undefined, 'UTC')).toBe('wait 1h → 06:59')
})

test('toTimeZone／toSettings：時區名稱轉成正式寫法，認不得的改用本地時區', async () => {
  expect(toTimeZone('Asia/Taipei')).toBe('Asia/Taipei')
  expect(toTimeZone('asia/taipei')).toBe('Asia/Taipei')
  expect(toTimeZone('Mars/Olympus')).toBeUndefined()
  expect(toTimeZone('')).toBeUndefined()
  expect(DEFAULT_SETTINGS.timeZone).toBeUndefined()
  expect(toSettings({ timeZone: 'Asia/Taipei' }).timeZone).toBe('Asia/Taipei')
  expect(toSettings({ timeZone: 'Mars/Olympus' }).timeZone).toBeUndefined()
  expect(toSettings({ timeZone: 8 }).timeZone).toBeUndefined()
})

test('statusText：wait 時快取還沒過期就附上到期時刻；沒有快取或已過期只顯示 wait', async () => {
  expect(statusText('wait', { expires: 300_000, ttl: '5m' }, 299_999)).toMatch(/^wait 5m → \d\d:\d\d$/)
  expect(statusText('wait', { expires: 300_000, ttl: '5m' }, 300_000)).toBe('wait')
  expect(statusText('wait', undefined, 0)).toBe('wait')
})

test('toKept：只還原這個對話、型別正確、請求時間不在未來的值', async () => {
  const raw = {
    sessionId: 'a',
    lastRequestAt: 100,
    ttl: '1h',
    lastTtl: '1h',
    context: 5,
    notifiedFor: 3_600_100,
    muted: true,
  }
  expect(toKept(raw, 'a', 200)).toEqual(raw)
  expect(toKept(raw, 'b', 200)).toBeUndefined()
  expect(toKept(undefined, 'a', 200)).toBeUndefined()
  expect(toKept('不是物件', 'a', 200)).toBeUndefined()

  // 請求時間在未來、TTL 不認得、型別不對：當成沒有時鐘（也沒有「提醒過」）
  for (const broken of [
    toKept(raw, 'a', 50),
    toKept({ ...raw, ttl: '2h' }, 'a', 200),
    toKept({ ...raw, lastRequestAt: '100' }, 'a', 200),
  ]) {
    expect(broken?.lastRequestAt).toBeUndefined()
    expect(broken?.ttl).toBeUndefined()
    expect(broken?.notifiedFor).toBeUndefined()
    expect(broken?.lastTtl).toBe('1h')
  }
  expect(toKept({ ...raw, context: '很大', muted: 'yes' }, 'a', 200)).toEqual({
    ...raw,
    context: undefined,
    muted: false,
  })
})

// ── 掛在引擎上的行為 ──


type Stored = { value: unknown; version: number }

type World = {
  statuses: (string | undefined)[]
  toasts: string[]
  /** 提醒指令：argv 與 stdin */
  ran: { argv: string[]; stdin?: string }[]
  /** 下一個 step 要回報的 usage */
  usage: TurnUsage | null
  /** 每個 step 在引擎裡要花多久（毫秒，模擬長時間串流） */
  stepMs: number
  /** step 吐出一個 chunk 之後，等這個 promise 才回傳結果（模擬串流中途） */
  stepHold?: Promise<void>
  /** `$.session.info().state` */
  state: SessionState
  /** `$.session.id()` */
  id: string
  /** `$.state` 裡的值 */
  held: Map<string, Stored>
  /** 每個 `$.state` key 最後一次寫入帶的 `lasts` */
  lasts: Map<string, string | undefined>
  /** `$.store` 的內容（版本化） */
  store: Map<string, Stored>
  /** 為 true 時 store 的寫入與刪除 reject（拿不到 lock） */
  failWrites: boolean
  /** 版本化讀取某個 key 之後要做的事（模擬擁有者剛好在此時更新） */
  afterVersionedGet?: (key: string) => void
}

/** 代替引擎回答 mod 用到的呼叫。`sleep` 讓 step 可以花時間（mock clock 的 sleep）。 */
function world(
  on: On,
  sleep: (ms: number) => Promise<void>,
  stored: Record<string, unknown> = {},
): World {
  const w: World = {
    statuses: [],
    toasts: [],
    ran: [],
    usage: usage({ create: 30_000, e5: 30_000 }),
    stepMs: 0,
    state: { status: 'idle' },
    id: 'session-a',
    held: new Map(),
    lasts: new Map(),
    store: new Map(Object.entries(stored).map(([k, v]) => [k, { value: v, version: 1 }])),
    failWrites: false,
  }

  on('store.get', (_, e) => {
    const held = w.store.get(e.key)
    if (e.isVersioned === true) {
      w.afterVersionedGet?.(e.key)

      // 版本化讀取：版本跟值並列在答案的最外層
      return { value: held?.value, version: held?.version ?? 0 }
    }

    return { value: held?.value }
  })
  on('store.set', (_, e) => {
    if (w.failWrites) {
      throw new Error('store is locked')
    }
    const version = (w.store.get(e.key)?.version ?? 0) + 1
    w.store.set(e.key, { value: e.value, version })

    return { value: { isSet: true, version } }
  })
  on('store.delete', (_, e) => {
    if (w.failWrites) {
      throw new Error('store is locked')
    }
    const held = w.store.get(e.key)
    if (e.ifVersion !== undefined && (held?.version ?? 0) !== e.ifVersion) {
      return { value: { isDeleted: false, version: held?.version ?? 0 } }
    }
    w.store.delete(e.key)

    return { value: { isDeleted: true, version: 0 } }
  })
  on('store.keys', () => ({ value: [...w.store.keys()] }))

  on('state.get', (_, e) => ({ value: w.held.get(e.key) ?? { value: undefined, version: 0 } }))
  on('state.set', (_, e) => {
    const current = w.held.get(e.key)?.version ?? 0
    if (e.ifVersion !== undefined && e.ifVersion !== current) {
      return { value: { isSet: false, version: current } }
    }
    w.held.set(e.key, { value: e.value, version: current + 1 })
    w.lasts.set(e.key, e.lasts)

    return { value: { isSet: true, version: current + 1 } }
  })
  on('session.id', () => ({ value: w.id }))
  on('session.info', () => ({ value: { transcriptPath: '', state: w.state } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('command.register', (_, e) => ({ value: { command: e.name } }))
  on('ui.status', (_, e) => {
    w.statuses.push(e.text)

    return { value: undefined }
  })
  on('ui.toast', (_, e) => {
    w.toasts.push(e.text)

    return { value: undefined }
  })
  on('ui.log', () => ({ value: undefined }))
  on('process.run', (_, e) => {
    w.ran.push({ argv: [...e.argv], stdin: e.init?.stdin })

    return {
      value: { exitCode: 0, stdout: '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false },
    }
  })
  on('turn.start', (_, e) => ({ turnId: e.turnId }))
  on('turn.complete', (_, e) => ({ text: e.answer }))
  on('session.state', (_, e) => ({ status: e.status }))
  on('session.end', (_, e) => ({ sessionId: e.sessionId }))
  on('classic.Stop', () => ({}))
  on('turn.step', async function* (_, e) {
    if (w.stepMs > 0) {
      await sleep(w.stepMs)
    }
    if (w.stepHold !== undefined) {
      yield { kind: 'text' as const, index: 0, text: '部分回覆' }
      await w.stepHold
    }

    return {
      turnId: e.turnId,
      index: e.index,
      answer: '',
      toolUses: [],
      stopReason: 'end_turn' as const,
      usage: w.usage,
    }
  })

  return w
}

/** 另一個模組副本（hot reload 之後的新副本）把快取時鐘接手過去。 */
function takeOver(w: World): void {
  const held = w.held.get('clock')
  if (held !== undefined) {
    w.held.set('clock', {
      value: { ...(held.value as object), owner: 'newer-copy' },
      version: held.version + 1,
    })
  }
}

/** reload 前的副本存下的快取時鐘：0 發出的請求、5m TTL。 */
function savedClock(extra: Record<string, unknown> = {}): Stored {
  return {
    value: {
      sessionId: 'session-a',
      owner: 'older-copy',
      seenStep: true,
      lastRequestAt: 0,
      ttl: '5m',
      lastTtl: '5m',
      context: 30_000,
      ...extra,
    },
    version: 1,
  }
}

const START = { cwd: '/work/app', surface: 'terminal', isInteractive: true } as const
const TURN = { durationMs: 1, isAborted: false, turnId: 't1', reason: 'answer', answer: '好' } as const
const TYPED = {
  origin: { kind: 'composer' },
  presentation: { isFullscreen: false, columns: 120 },
} as const

/** 跑一個主對話 step 並讀完它的串流。 */
async function step($: Engine): Promise<void> {
  const stream = $.turn.step({ turnId: 't1', index: 0, model: 'm', messageCount: 1 })
  for await (const _ of stream) {
    // 只是把串流讀完
  }
}

/** 一個完整的回合：開始、一個 step、結束。 */
async function turn($: Engine): Promise<void> {
  await $.turn.start({ text: 'hi', turnId: 't1' })
  await step($)
  await $.turn.complete(TURN)
}

function entry(w: World, id = 'session-a'): Entry | undefined {
  return w.store.get(`s:${id}`)?.value as Entry | undefined
}

// ── 基本流程 ──

test('回合結束後，快取到期前 60 秒唸一次提醒', async ($, on) => {
  const clock = mock.clock(on)
  const w = world(on, clock.sleep)

  await $.session.start(START)
  await turn($)
  expect(w.statuses.at(-1)).toMatch(/^idle 5m → \d\d:\d\d$/)

  await clock.advance(239_999)
  expect(w.ran).toEqual([])
  await clock.advance(1)
  expect(w.ran).toEqual([{ argv: ['say', '-r', '180'], stdin: 'app 快取剩 60 秒' }])
  expect(w.statuses.at(-1)).toMatch(/^soon 5m → /)

  await clock.advance(60_000)
  expect(w.statuses.at(-1)).toBe('expired')
  expect(w.ran.length).toBe(1)
})

test('長時間串流的 step：從請求發出時開始算，不是從回合結束', async ($, on) => {
  const clock = mock.clock(on)
  const w = world(on, clock.sleep)
  w.stepMs = 150_000

  await $.session.start(START)
  await $.turn.start({ text: 'hi', turnId: 't1' })
  const running = step($)
  await clock.advance(150_000)
  await running
  await $.turn.complete(TURN)

  // 請求在 0 發出：到期 300s，提醒在 240s，而不是 390s
  await clock.advance(90_000)
  expect(w.ran.map(r => r.stdin)).toEqual(['app 快取剩 60 秒'])
})

test('1h TTL：依 soon1h 在到期前 5 分鐘提醒', async ($, on) => {
  const clock = mock.clock(on)
  const w = world(on, clock.sleep)
  w.usage = usage({ create: 30_000, e1: 30_000 })

  await $.session.start(START)
  await turn($)
  expect(w.statuses.at(-1)).toMatch(/^idle 1h → \d\d:\d\d$/)
  await clock.advance(3_299_999)
  expect(w.ran).toEqual([])
  await clock.advance(1)
  expect(w.ran.map(r => r.stdin)).toEqual(['app 快取剩 5 分鐘'])
})

test('狀態列標出 TTL：訂閱方案中途從 1h 掉到 5m 時跟著換', async ($, on) => {
  const clock = mock.clock(on, { now: Date.UTC(2026, 11, 16, 6, 0) })
  const w = world(on, clock.sleep, { timeZone: 'UTC' })

  await $.session.start(START)
  w.usage = usage({ create: 30_000, e1: 30_000 })
  await turn($)
  expect(w.statuses.at(-1)).toBe('idle 1h → 07:00')

  // 只讀沒寫：沿用 1h
  await clock.advance(60_000)
  w.usage = usage({ read: 30_000 })
  await turn($)
  expect(w.statuses.at(-1)).toBe('idle 1h → 07:01')

  // 開始動用額外用量：改寫 5m
  await clock.advance(60_000)
  w.usage = usage({ create: 1_000, read: 30_000, e5: 1_000 })
  await turn($)
  expect(w.statuses.at(-1)).toBe('idle 5m → 06:07')
})

test('沒用到快取時不倒數；usage 是 null 時沿用舊值', async ($, on) => {
  const clock = mock.clock(on)
  const w = world(on, clock.sleep)

  await $.session.start(START)
  w.usage = usage({})
  await turn($)
  expect(w.statuses.at(-1)).toBeUndefined()

  w.usage = usage({ create: 30_000, e5: 30_000 })
  await turn($)
  w.usage = null
  await clock.advance(100_000)
  await turn($)
  // 到期仍以 0 發出的那次為準：240s 提醒
  await clock.advance(140_000)
  expect(w.ran.length).toBe(1)
})

test('context 低於門檻不唸，但狀態列照常顯示', async ($, on) => {
  const clock = mock.clock(on)
  const w = world(on, clock.sleep)
  w.usage = usage({ create: 100, e5: 100, input: 100 })

  await $.session.start(START)
  await turn($)
  await clock.advance(240_000)
  expect(w.ran).toEqual([])
  expect(w.statuses.at(-1)).toMatch(/^soon 5m → /)
})

// ── 輪到誰 ──

test('agent 在跑時狀態列也顯示到期時刻，每個請求更新；跑到過期就只剩 wait', async ($, on) => {
  const clock = mock.clock(on)
  const w = world(on, clock.sleep)

  await $.session.start(START)
  await $.turn.start({ text: 'hi', turnId: 't1' })
  // 第一個請求還沒回來：還沒有快取可顯示
  expect(w.statuses.at(-1)).toBe('wait')
  await step($)
  const first = w.statuses.at(-1)
  expect(first).toMatch(/^wait 5m → \d\d:\d\d$/)

  // 兩分鐘後的下一個請求把到期時刻往後推
  await clock.advance(120_000)
  await step($)
  const second = w.statuses.at(-1)
  expect(second).toMatch(/^wait 5m → \d\d:\d\d$/)
  expect(second).not.toBe(first)

  // 工具跑得比快取壽命久：到期時不唸（還輪不到使用者），狀態列不留著過去的時刻
  await clock.advance(300_000)
  expect(w.statuses.at(-1)).toBe('wait')
  expect(w.ran).toEqual([])
})

test('agent 在跑時不提醒；進入 soon 之後才輪到使用者，立刻提醒', async ($, on) => {
  const clock = mock.clock(on)
  const w = world(on, clock.sleep)

  await $.session.start(START)
  await $.turn.start({ text: 'hi', turnId: 't1' })
  await step($)
  w.state = { status: 'busy' }
  await clock.advance(250_000)
  expect(w.ran).toEqual([])
  expect(w.statuses.at(-1)).toMatch(/^wait 5m → \d\d:\d\d$/)

  // 前景工作跑過了提醒時間，之後才跳出權限對話框
  w.state = { status: 'waiting', waitingFor: 'permission prompt' }
  await $.session.state(w.state)
  expect(w.ran.map(r => r.stdin)).toEqual(['app 快取剩 50 秒'])
  expect(entry(w)?.awaiting).toBe(true)
})

test('主回合結束但背景 agent 還在跑（busy）：仍算輪到使用者', async ($, on) => {
  const clock = mock.clock(on)
  const w = world(on, clock.sleep)

  await $.session.start(START)
  await turn($)
  w.state = { status: 'busy' }
  await $.session.state(w.state)
  await clock.advance(240_000)
  expect(w.ran.length).toBe(1)
})

test('timer 先從引擎讀到 waiting：之後同值的事件仍會把 store 同步成 awaiting', async ($, on) => {
  const clock = mock.clock(on)
  const w = world(on, clock.sleep)

  await $.session.start(START)
  await $.turn.start({ text: 'hi', turnId: 't1' })
  await step($)
  expect(entry(w)?.awaiting).toBe(false)

  // 引擎已經是 waiting，但事件還沒送到；timer 先到點
  w.state = { status: 'waiting', waitingFor: 'input needed' }
  await clock.advance(240_000)
  expect(w.statuses.at(-1)).toMatch(/^soon 5m → /)
  expect(entry(w)?.awaiting).toBe(true)

  await $.session.state(w.state)
  expect(entry(w)?.awaiting).toBe(true)
  expect(w.ran.length).toBe(1)
})

test('idle 時打 slash command 不改變狀態', async ($, on) => {
  const clock = mock.clock(on)
  const w = world(on, clock.sleep)

  await $.session.start(START)
  await turn($)
  await clock.advance(100_000)
  await $.command.run({ ...TYPED, command: 'cache-reminder', args: 'list' })
  await clock.advance(140_000)
  expect(w.ran.length).toBe(1)
})

test('串流中途被 Esc 關掉：快取時鐘不變，aborted 的 turn.complete 解除 wait', async ($, on) => {
  const clock = mock.clock(on)
  const w = world(on, clock.sleep)

  await $.session.start(START)
  await turn($)
  const expiry = w.statuses.at(-1)?.replace('idle', 'wait')
  expect(expiry).toMatch(/^wait 5m → \d\d:\d\d$/)

  await clock.advance(10_000)
  await $.turn.start({ text: '再來', turnId: 't2' })
  let release = () => {}
  w.stepHold = new Promise<void>(resolve => {
    release = resolve
  })
  const stream = $.turn.step({ turnId: 't2', index: 0, model: 'm', messageCount: 3 })
  await stream.next()
  await stream.return(undefined as never)
  release()
  expect(w.statuses.at(-1)).toBe(expiry)

  await $.turn.complete({ ...TURN, turnId: 't2', reason: 'aborted', isAborted: true })
  // 仍以 0 發出的請求為準：240s 提醒
  expect(w.statuses.at(-1)).toMatch(/^idle 5m → /)
  await clock.advance(230_000)
  expect(w.ran.length).toBe(1)
})

// ── 只提醒一次 ──

test('同一個到期時間只提醒一次：重複的事件與 turn.complete 都不會再唸', async ($, on) => {
  const clock = mock.clock(on)
  const w = world(on, clock.sleep)

  await $.session.start(START)
  await turn($)
  await clock.advance(240_000)
  expect(w.ran.length).toBe(1)

  // 期限沒變，再觸發幾次評估
  await $.session.state({ status: 'idle' })
  await $.session.state({ status: 'idle' })
  await $.turn.complete(TURN)
  await clock.advance(10_000)
  expect(w.ran.length).toBe(1)
})

test('兩個評估同時發生（例如 timer 與事件同時到）：只唸一次', async ($, on) => {
  const clock = mock.clock(on)
  const w = world(on, clock.sleep)

  await $.session.start(START)
  await $.turn.start({ text: 'hi', turnId: 't1' })
  await step($)
  w.state = { status: 'busy' }
  await clock.advance(250_000)

  w.state = { status: 'waiting', waitingFor: 'input needed' }
  await Promise.all([$.session.state(w.state), $.session.state(w.state)])
  expect(w.ran.length).toBe(1)
})

test('快取被延長後可以再提醒', async ($, on) => {
  const clock = mock.clock(on)
  const w = world(on, clock.sleep)

  await $.session.start(START)
  await turn($)
  await clock.advance(240_000)
  await turn($)
  await clock.advance(239_999)
  expect(w.ran.length).toBe(1)
  await clock.advance(1)
  expect(w.ran.length).toBe(2)
})

test('mute 後這次不提醒，下一個回合自動解除', async ($, on) => {
  const clock = mock.clock(on)
  const w = world(on, clock.sleep)

  await $.session.start(START)
  await turn($)
  const { text } = await $.command.run({ ...TYPED, command: 'cache-reminder', args: 'mute' })
  expect(text).toMatch(/muted/)
  expect(entry(w)?.muted).toBe(true)
  await clock.advance(240_000)
  expect(w.ran).toEqual([])

  await turn($)
  await clock.advance(240_000)
  expect(w.ran.length).toBe(1)
})

test('已經過期才輪到使用者：不唸「剩幾秒」', async ($, on) => {
  const clock = mock.clock(on)
  const w = world(on, clock.sleep)

  await $.session.start(START)
  await $.turn.start({ text: 'hi', turnId: 't1' })
  await step($)
  await clock.advance(350_000)
  await $.turn.complete(TURN)
  expect(w.statuses.at(-1)).toBe('expired')
  expect(w.ran).toEqual([])
})

test('timer 晚到（筆電睡眠）：過期之後才觸發就不唸', async ($, on) => {
  // 自己回答 $.clock：timer 由測試決定何時觸發，而不是準時
  let now = 0
  const due: (() => void)[] = []
  on('clock.now', () => ({ value: now }))
  on('clock.after', () => new Promise(resolve => due.push(() => resolve({ value: undefined }))))
  const w = world(on, async () => {})

  await $.session.start(START)
  await turn($)
  expect(due.length).toBeGreaterThan(0)

  now = 400_000
  due.splice(0).forEach(fire => fire())
  // 等 timer 觸發的評估跑完（callback 在 host 的下一輪事件迴圈才執行）
  const { setTimeout: later } = globalThis as unknown as {
    setTimeout: (fn: () => void, ms: number) => void
  }
  for (let i = 0; i < 5 && w.statuses.at(-1) !== 'expired'; i++) {
    await new Promise<void>(resolve => later(resolve, 0))
  }
  expect(w.statuses.at(-1)).toBe('expired')
  expect(w.ran).toEqual([])
})

// ── 開關與設定 ──

test('off 時不唸、狀態列清空；on 之後恢復', async ($, on) => {
  const clock = mock.clock(on)
  const w = world(on, clock.sleep)

  await $.session.start(START)
  await $.command.run({ ...TYPED, command: 'cache-reminder', args: 'off' })
  await turn($)
  expect(w.statuses.at(-1)).toBeUndefined()
  await clock.advance(240_000)
  expect(w.ran).toEqual([])

  await $.command.run({ ...TYPED, command: 'cache-reminder', args: 'on' })
  expect(w.statuses.at(-1)).toMatch(/^soon 5m → /)
})

test('別的 session 重新打開提醒：關著時排的 timer 到點就會提醒', async ($, on) => {
  const clock = mock.clock(on)
  const w = world(on, clock.sleep, { enabled: false })

  await $.session.start(START)
  await turn($)
  await clock.advance(100_000)
  // 另一個 session 執行了 /cache-reminder on
  w.store.set('enabled', { value: true, version: 2 })
  await clock.advance(140_000)
  expect(w.ran.length).toBe(1)
})

test('set speaker／message 改變提醒的指令與文字', async ($, on) => {
  const clock = mock.clock(on)
  const w = world(on, clock.sleep)

  await $.session.start(START)
  await $.command.run({ ...TYPED, command: 'cache-reminder', args: 'set speaker say -v Meijia' })
  await $.command.run({ ...TYPED, command: 'cache-reminder', args: 'set message {project}：還剩 {remaining}，TTL {ttl}' })
  await $.command.run({ ...TYPED, command: 'cache-reminder', args: 'test' })
  expect(w.ran).toEqual([{ argv: ['say', '-v', 'Meijia'], stdin: 'app：還剩 60 秒，TTL ' }])
})

test('set timeZone：狀態列與列表改用該時區；local 回到本機時區；認不得的不存', async ($, on) => {
  // 06:00 UTC = 14:00 台北；5 分鐘快取在 06:05 UTC 到期
  const clock = mock.clock(on, { now: Date.UTC(2026, 11, 16, 6, 0) })
  const w = world(on, clock.sleep)

  await $.session.start(START)
  await turn($)

  let { text } = await $.command.run({ ...TYPED, command: 'cache-reminder', args: 'set timeZone Asia/Taipei' })
  expect(text).toBe('timeZone: Asia/Taipei')
  expect(w.store.get('timeZone')?.value).toBe('Asia/Taipei')
  expect(w.statuses.at(-1)).toBe('idle 5m → 14:05')
  ;({ text } = await $.command.run({ ...TYPED, command: 'cache-reminder', args: 'list' }))
  expect(text).toMatch(/time zone Asia\/Taipei/)
  expect(text).toMatch(/idle\s+5m\s+14:05/)

  // 大小寫不對也接受，存成正式寫法
  ;({ text } = await $.command.run({ ...TYPED, command: 'cache-reminder', args: 'set timeZone utc' }))
  expect(text).toBe('timeZone: UTC')
  expect(w.statuses.at(-1)).toBe('idle 5m → 06:05')

  ;({ text } = await $.command.run({ ...TYPED, command: 'cache-reminder', args: 'set timeZone Mars/Olympus' }))
  expect(text).toMatch(/^Unknown time zone: Mars\/Olympus/)
  expect(w.store.get('timeZone')?.value).toBe('UTC')

  ;({ text } = await $.command.run({ ...TYPED, command: 'cache-reminder', args: 'set timeZone' }))
  expect(text).toMatch(/^Usage: \/cache-reminder set timeZone/)

  ;({ text } = await $.command.run({ ...TYPED, command: 'cache-reminder', args: 'set timeZone local' }))
  expect(text).toMatch(/^timeZone: local/)
  expect(w.store.has('timeZone')).toBe(false)
  ;({ text } = await $.command.run({ ...TYPED, command: 'cache-reminder', args: 'list' }))
  expect(text).toMatch(/time zone local/)
})

test('別的 session 設好的時區：讀 store 套用', async ($, on) => {
  const clock = mock.clock(on, { now: Date.UTC(2026, 11, 16, 6, 0) })
  const w = world(on, clock.sleep, { timeZone: 'Asia/Taipei' })

  await $.session.start(START)
  await turn($)
  expect(w.statuses.at(-1)).toBe('idle 5m → 14:05')
})

test('設定寫不進 store：回報未儲存，之後可以重試', async ($, on) => {
  const clock = mock.clock(on)
  const w = world(on, clock.sleep)

  await $.session.start(START)
  w.failWrites = true
  for (const args of ['off', 'set soon5m 30', 'set speaker say', 'set message 嗨', 'set timeZone Asia/Taipei', 'set timeZone local']) {
    const { text } = await $.command.run({ ...TYPED, command: 'cache-reminder', args })
    expect(text).toMatch(/Not saved/)
  }
  w.failWrites = false
  const { text } = await $.command.run({ ...TYPED, command: 'cache-reminder', args: 'off' })
  expect(text).toMatch(/reminders: off/)
  expect(w.store.get('enabled')?.value).toBe(false)
})

// ── store ──

test('store 寫入失敗：提醒照常，恢復後補寫項目', async ($, on) => {
  const clock = mock.clock(on)
  const w = world(on, clock.sleep)
  w.failWrites = true

  await $.session.start(START)
  await turn($)
  expect(entry(w)).toBeUndefined()
  await clock.advance(240_000)
  expect(w.ran.length).toBe(1)

  // 失敗沒有啟動節流：恢復後下一次評估就補上
  w.failWrites = false
  await $.session.state({ status: 'idle' })
  expect(entry(w)?.awaiting).toBe(true)
})

test('running 期間只有快取時鐘前進時節流；第一個 step 與狀態轉換一律寫', async ($, on) => {
  const clock = mock.clock(on)
  const w = world(on, clock.sleep)

  await $.session.start(START)
  await $.turn.start({ text: 'hi', turnId: 't1' })
  expect(entry(w)).toBeUndefined()
  await step($)
  expect(entry(w)?.lastRequestAt).toBe(0)

  await clock.advance(10_000)
  await step($)
  expect(entry(w)?.lastRequestAt).toBe(0)

  await clock.advance(10_000)
  await $.turn.complete(TURN)
  expect(entry(w)).toMatchObject({ lastRequestAt: 10_000, awaiting: true })
})

test('session id 改變（/clear、resume）：作廢舊 timer、刪掉舊 key、狀態列清空', async ($, on) => {
  const clock = mock.clock(on)
  const w = world(on, clock.sleep)

  await $.session.start(START)
  await turn($)
  expect(entry(w)).toBeDefined()

  w.id = 'session-b'
  await $.turn.start({ text: 'hi', turnId: 't2' })
  expect(entry(w)).toBeUndefined()
  // 新對話要等第一個 step 才建立項目
  expect(entry(w, 'session-b')).toBeUndefined()
  await clock.advance(240_000)
  expect(w.ran).toEqual([])

  await step($)
  expect(entry(w, 'session-b')?.lastRequestAt).toBe(240_000)
})

test('session 結束：作廢 timer、狀態列清空、刪掉項目', async ($, on) => {
  const clock = mock.clock(on)
  const w = world(on, clock.sleep)

  await $.session.start(START)
  await turn($)
  await $.session.end({ reason: 'clear', sessionId: 'session-a', resume: { id: 'session-a' } })
  expect(entry(w)).toBeUndefined()
  expect(w.statuses.at(-1)).toBeUndefined()

  await clock.advance(240_000)
  expect(w.ran).toEqual([])
})

test('session 結束時刪除失敗也不丟出錯誤', async ($, on) => {
  const clock = mock.clock(on)
  const w = world(on, clock.sleep)

  await $.session.start(START)
  await turn($)
  w.failWrites = true
  await $.session.end({ reason: 'prompt_input_exit', sessionId: 'session-a', resume: { id: 'session-a' } })
  expect(entry(w)).toBeDefined()
})

test('list：列出各 session，用版本比對清掉過期與太舊的項目', async ($, on) => {
  const now = 10 * 3_600_000
  const clock = mock.clock(on, { now })
  const fresh: Entry = {
    sessionId: 'other-session',
    cwd: '/work/web',
    lastRequestAt: now - 100_000,
    ttl: '1h',
    awaiting: true,
    muted: false,
    updatedAt: now - 100_000,
  }
  const expiredLongAgo: Entry = { ...fresh, sessionId: 'old', lastRequestAt: now - 5 * 3_600_000, ttl: '5m' }
  const crashed: Entry = { ...fresh, sessionId: 'crashed', awaiting: false, updatedAt: now - 3 * 3_600_000 }
  const w = world(on, clock.sleep, {
    's:other-session': fresh,
    's:old': expiredLongAgo,
    's:crashed': crashed,
    's:junk': 42,
  })

  await $.session.start(START)
  await turn($)
  const { text } = await $.command.run({ ...TYPED, command: 'cache-reminder', args: 'list' })

  expect(text).toMatch(/→ session-/)
  expect(text).toMatch(/other-se\s+idle\s+1h/)
  expect(text).toMatch(/web/)
  expect(text).toMatch(/removed 3 old entries/)
  expect([...w.store.keys()].filter(k => k.startsWith('s:')).sort()).toEqual(['s:other-session', 's:session-a'])
})

test('list：讀取後擁有者剛好更新了，就不刪', async ($, on) => {
  const now = 10 * 3_600_000
  const clock = mock.clock(on, { now })
  const crashed: Entry = {
    sessionId: 'revived',
    cwd: '/work/web',
    awaiting: false,
    muted: false,
    updatedAt: now - 3 * 3_600_000,
  }
  const w = world(on, clock.sleep, { 's:revived': crashed })
  w.afterVersionedGet = key => {
    if (key === 's:revived') {
      // 擁有者在 list 讀完、刪除之前寫入了新版本
      w.store.set(key, { value: { ...crashed, updatedAt: now }, version: 2 })
    }
  }

  await $.session.start(START)
  const { text } = await $.command.run({ ...TYPED, command: 'cache-reminder', args: 'list' })
  expect(text).not.toMatch(/removed/)
  expect((w.store.get('s:revived')?.value as Entry).updatedAt).toBe(now)
})

// ── reload ──

test('reload：從 $.state 恢復並重排 timer', async ($, on) => {
  const clock = mock.clock(on)
  const w = world(on, clock.sleep)
  w.held.set('clock', savedClock({ turnRunning: false }))

  await $.session.start(START)
  expect(w.statuses.at(-1)).toMatch(/^idle 5m → /)
  await clock.advance(240_000)
  expect(w.ran.length).toBe(1)
})

test('reload：$.state 屬於別的對話就不恢復', async ($, on) => {
  const clock = mock.clock(on)
  const w = world(on, clock.sleep)
  w.held.set('clock', savedClock({ sessionId: 'other' }))

  await $.session.start(START)
  await clock.advance(240_000)
  expect(w.ran).toEqual([])
})

test('reload：主回合在跑、對話框在等人；回答後 agent 繼續跑，不會誤唸', async ($, on) => {
  const clock = mock.clock(on)
  const w = world(on, clock.sleep)
  w.held.set('clock', savedClock({ turnRunning: true }))
  w.state = { status: 'waiting', waitingFor: 'permission prompt' }

  await $.session.start(START)
  expect(w.statuses.at(-1)).toMatch(/^idle 5m → /)

  // 使用者回答了，agent 繼續跑
  w.state = { status: 'busy' }
  await $.session.state(w.state)
  expect(w.statuses.at(-1)).toMatch(/^wait 5m → \d\d:\d\d$/)
  await clock.advance(240_000)
  expect(w.ran).toEqual([])
})

test('reload：主回合已結束、背景 agent 在跑（busy），仍算輪到使用者', async ($, on) => {
  const clock = mock.clock(on)
  const w = world(on, clock.sleep)
  w.held.set('clock', savedClock({ turnRunning: false }))
  w.state = { status: 'busy' }

  await $.session.start(START)
  expect(w.statuses.at(-1)).toMatch(/^idle 5m → /)
  await clock.advance(240_000)
  expect(w.ran.length).toBe(1)
})

test('reload：已經提醒過這個到期時間，就不再唸', async ($, on) => {
  const clock = mock.clock(on, { now: 250_000 })
  const w = world(on, clock.sleep)
  w.held.set('clock', savedClock({ turnRunning: false, notifiedFor: 300_000 }))

  await $.session.start(START)
  expect(w.statuses.at(-1)).toMatch(/^soon 5m → /)
  expect(w.ran).toEqual([])
})

test('reload：舊副本發現快取時鐘被新副本接手，就退場不唸', async ($, on) => {
  const clock = mock.clock(on)
  const w = world(on, clock.sleep)

  await $.session.start(START)
  await turn($)
  takeOver(w)
  await clock.advance(240_000)
  expect(w.ran).toEqual([])
})

// ── resume（隨對話保存的時鐘） ──
//
// 這裡測的是 process 啟動後由 session.start 還原的路徑。process 內的 /resume 和 rewind 是引擎
// 自己發 state.set 把值放回來，測試工具的 `$` 沒有 state，發不出這個事件；那兩條路徑在真實
// session 驗證（見 spec §10）。

/** 上一個 process 隨對話保存的值：t=0 送出請求、5m TTL。 */
function keptClock(extra: Record<string, unknown> = {}) {
  return {
    sessionId: 'session-a',
    lastRequestAt: 0,
    ttl: '5m' as const,
    lastTtl: '5m' as const,
    context: 30_000,
    muted: false,
    ...extra,
  }
}

function kept(w: World): Record<string, unknown> | undefined {
  return w.held.get('kept')?.value as Record<string, unknown> | undefined
}

test('快取時鐘隨對話保存：有了時鐘才寫，內容沒變不重寫', async ($, on) => {
  const clock = mock.clock(on)
  const w = world(on, clock.sleep)

  await $.session.start(START)
  await $.turn.start({ text: 'hi', turnId: 't1' })
  // 還沒有時鐘：不往 transcript 寫東西
  expect(kept(w)).toBeUndefined()
  await step($)
  await $.turn.complete(TURN)
  expect(kept(w)).toMatchObject({ sessionId: 'session-a', lastRequestAt: 0, ttl: '5m', muted: false })
  expect(w.lasts.get('kept')).toBe('transcript')

  // 再存一次但時鐘沒變：不重寫
  const version = w.held.get('kept')?.version
  await stop($)
  expect(w.held.get('kept')?.version).toBe(version)

  // 提醒過也要記下來，resume 之後才不會再唸一次
  await clock.advance(240_000)
  expect(w.ran.length).toBe(1)
  expect(kept(w)?.notifiedFor).toBe(300_000)
})

test('compact 清掉時鐘，保存的值也跟著清掉', async ($, on) => {
  const clock = mock.clock(on)
  const w = world(on, clock.sleep)
  const summary = [{ role: 'user' as const, text: '摘要', toolUses: [] }]
  on('session.compact', () => ({ messages: summary }))

  await $.session.start(START)
  await turn($)
  expect(kept(w)?.lastRequestAt).toBe(0)
  await $.session.compact({ trigger: 'auto', messages: summary })
  expect(kept(w)?.sessionId).toBe('session-a')
  expect(kept(w)?.lastRequestAt).toBeUndefined()
  expect(kept(w)?.ttl).toBeUndefined()
})

test('resume：新的 process 用保存的值還原，狀態列和列表馬上有到期時刻，到點照常提醒', async ($, on) => {
  const clock = mock.clock(on, { now: 100_000 })
  const w = world(on, clock.sleep)
  w.held.set('kept', { value: keptClock(), version: 1 })

  await $.session.start(START)
  expect(w.statuses.at(-1)).toMatch(/^idle 5m → \d\d:\d\d$/)
  expect(entry(w)?.lastRequestAt).toBe(0)
  expect(entry(w)?.awaiting).toBe(true)

  await clock.advance(139_999)
  expect(w.ran).toEqual([])
  await clock.advance(1)
  expect(w.ran.map(r => r.stdin)).toEqual(['app 快取剩 60 秒'])
})

test('resume：已經在快到期的區間，馬上提醒一次；之前提醒過就不再唸', async ($, on) => {
  const clock = mock.clock(on, { now: 250_000 })
  const w = world(on, clock.sleep)
  w.held.set('kept', { value: keptClock(), version: 1 })

  await $.session.start(START)
  expect(w.statuses.at(-1)).toMatch(/^soon 5m → /)
  expect(w.ran.map(r => r.stdin)).toEqual(['app 快取剩 50 秒'])
})

test('resume：離開前已經提醒過這個到期時間，就不再唸', async ($, on) => {
  const clock = mock.clock(on, { now: 250_000 })
  const w = world(on, clock.sleep)
  w.held.set('kept', { value: keptClock({ notifiedFor: 300_000 }), version: 1 })

  await $.session.start(START)
  expect(w.statuses.at(-1)).toMatch(/^soon 5m → /)
  await clock.advance(60_000)
  expect(w.ran).toEqual([])
})

test('resume：快取已經過期，顯示 expired、不唸', async ($, on) => {
  const clock = mock.clock(on, { now: 400_000 })
  const w = world(on, clock.sleep)
  w.held.set('kept', { value: keptClock(), version: 1 })

  await $.session.start(START)
  expect(w.statuses.at(-1)).toBe('expired')
  expect(w.ran).toEqual([])
})

test('resume：過期超過一小時的對話，狀態列顯示 expired，但不進列表', async ($, on) => {
  const clock = mock.clock(on, { now: 300_000 + 3_600_000 + 1 })
  const w = world(on, clock.sleep)
  w.held.set('kept', { value: keptClock(), version: 1 })

  await $.session.start(START)
  expect(w.statuses.at(-1)).toBe('expired')
  expect(entry(w)).toBeUndefined()

  // 下一個請求之後照常進列表
  await turn($)
  expect(entry(w)?.lastRequestAt).toBe(300_000 + 3_600_000 + 1)
})

test('resume：別的對話的值（fork 出來的對話 id 不同）不還原', async ($, on) => {
  const clock = mock.clock(on, { now: 100_000 })
  const w = world(on, clock.sleep)
  w.held.set('kept', { value: keptClock({ sessionId: 'other' }), version: 1 })

  await $.session.start(START)
  expect(w.statuses.at(-1)).toBeUndefined()
  expect(entry(w)).toBeUndefined()
  await clock.advance(240_000)
  expect(w.ran).toEqual([])
})

test('resume：請求時間在未來的值（transcript 被改過、或時鐘不對）不還原出時鐘', async ($, on) => {
  const clock = mock.clock(on, { now: 100_000 })
  const w = world(on, clock.sleep)
  w.held.set('kept', { value: keptClock({ lastRequestAt: 900_000 }), version: 1 })

  await $.session.start(START)
  expect(w.statuses.at(-1)).toBeUndefined()
  await clock.advance(1_200_000)
  expect(w.ran).toEqual([])
})

test('resume：非互動 session（-p、SDK）不還原', async ($, on) => {
  const clock = mock.clock(on, { now: 100_000 })
  const w = world(on, clock.sleep)
  w.held.set('kept', { value: keptClock(), version: 1 })

  await $.session.start({ ...START, isInteractive: false })
  await clock.advance(240_000)
  expect(w.statuses).toEqual([])
  expect(w.ran).toEqual([])
  expect([...w.store.keys()]).toEqual([])
})

test('reload（同一個 process）：以 $.state 的時鐘為準，不用隨對話保存的舊值', async ($, on) => {
  const clock = mock.clock(on, { now: 30_000 })
  const w = world(on, clock.sleep)
  w.held.set('clock', savedClock({ turnRunning: false, lastRequestAt: 20_000 }))
  w.held.set('kept', { value: keptClock(), version: 1 })

  await $.session.start(START)
  // 20 + 300 - 60 = 260 秒才提醒（保存的舊值會是 240 秒）
  await clock.advance(229_999)
  expect(w.ran).toEqual([])
  await clock.advance(1)
  expect(w.ran.length).toBe(1)
  // 接手之後把目前的時鐘寫回去
  expect(kept(w)?.lastRequestAt).toBe(20_000)
})

// ── 背景工作與排程 ──

/** 主回合結束時引擎送出的 classic.Stop。 */
function stop(
  $: Engine,
  extra: { background_tasks?: unknown[]; session_crons?: unknown[] } = {},
): Promise<unknown> {
  return $.classic.Stop({
    stop_hook_active: false,
    background_tasks: [],
    session_crons: [],
    ...extra,
  } as never)
}

const CRON = { id: 'c1', schedule: '3 0 1 1 *', recurring: false, prompt: '排程測試' }

test('排程會在到期前叫醒 session：不唸，狀態列顯示 wake 時刻', async ($, on) => {
  const clock = mock.clock(on)
  const w = world(on, clock.sleep)

  await $.session.start(START)
  await turn($)
  await stop($, { session_crons: [{ ...CRON, next_fire_at: 270_000 }] })
  expect(w.statuses.at(-1)).toMatch(/^idle 5m → \d\d:\d\d · wake /)

  await clock.advance(240_000)
  expect(w.ran).toEqual([])
  expect(w.statuses.at(-1)).toMatch(/^soon 5m → .* · wake /)
})

test('排程觸發的那一刻（turn.start 還沒到）不唸', async ($, on) => {
  const clock = mock.clock(on)
  const w = world(on, clock.sleep)

  await $.session.start(START)
  await turn($)
  await stop($, { session_crons: [{ ...CRON, next_fire_at: 270_000 }] })
  await clock.advance(270_000)
  // 引擎先送出狀態事件，turn.start 稍後才到
  await $.session.state({ status: 'busy' })
  expect(w.ran).toEqual([])
})

test('排程時間過了一分鐘還沒有新回合（排程被取消）：照樣提醒', async ($, on) => {
  const clock = mock.clock(on)
  const w = world(on, clock.sleep)

  await $.session.start(START)
  await turn($)
  await stop($, { session_crons: [{ ...CRON, next_fire_at: 200_000 }] })
  await clock.advance(259_999)
  expect(w.ran).toEqual([])
  await clock.advance(1)
  expect(w.ran.map(r => r.stdin)).toEqual(['app 快取剩 40 秒'])
})

test('排程在到期之後才觸發：照樣提醒', async ($, on) => {
  const clock = mock.clock(on)
  const w = world(on, clock.sleep)

  await $.session.start(START)
  await turn($)
  await stop($, { session_crons: [{ ...CRON, next_fire_at: 600_000 }] })
  await clock.advance(240_000)
  expect(w.ran.length).toBe(1)
})

test('排程沒有 next_fire_at（舊版或欄位被拿掉）：照樣提醒', async ($, on) => {
  const clock = mock.clock(on)
  const w = world(on, clock.sleep)

  await $.session.start(START)
  await turn($)
  await stop($, { session_crons: [CRON] })
  await clock.advance(240_000)
  expect(w.ran.length).toBe(1)
})

test('排程叫醒的回合結束後，下一輪照常提醒', async ($, on) => {
  const clock = mock.clock(on)
  const w = world(on, clock.sleep)

  await $.session.start(START)
  await turn($)
  await stop($, { session_crons: [{ ...CRON, next_fire_at: 100_000 }] })
  await clock.advance(100_000)
  // 排程觸發：一個新回合，結束時已經沒有排程
  await turn($)
  await stop($)
  await clock.advance(239_999)
  expect(w.ran).toEqual([])
  await clock.advance(1)
  expect(w.ran.length).toBe(1)
})

test('新回合開始就清掉排程（被 Esc 中斷的回合可能沒有 Stop）', async ($, on) => {
  const clock = mock.clock(on)
  const w = world(on, clock.sleep)

  await $.session.start(START)
  await turn($)
  await stop($, { session_crons: [{ ...CRON, next_fire_at: 280_000 }] })
  // 使用者回話，回合被中斷，沒有 Stop；舊的排程資訊不能再擋住提醒（新的到期時間是 310s）
  await clock.advance(10_000)
  await $.turn.start({ text: '算了', turnId: 't2' })
  await step($)
  await $.turn.complete({ ...TURN, turnId: 't2', reason: 'aborted', isAborted: true })
  await clock.advance(240_000)
  expect(w.ran.length).toBe(1)
})

test('背景工作還在跑：照樣提醒，並在提醒裡說明', async ($, on) => {
  const clock = mock.clock(on)
  const w = world(on, clock.sleep)
  const task = { id: 'a1', type: 'subagent', status: 'running', description: '跑測試' }

  await $.session.start(START)
  await turn($)
  await stop($, { background_tasks: [task] })
  await clock.advance(240_000)
  expect(w.ran.map(r => r.stdin)).toEqual(['app 快取剩 60 秒，背景工作還在跑'])
})

test('reload 後還原排程時間', async ($, on) => {
  const clock = mock.clock(on)
  const w = world(on, clock.sleep)
  w.held.set('clock', savedClock({ turnRunning: false, nextWakeAt: 270_000 }))

  await $.session.start(START)
  await clock.advance(240_000)
  expect(w.ran).toEqual([])
})

test('subagent 的 Stop 不算', async ($, on) => {
  const clock = mock.clock(on)
  const w = world(on, clock.sleep)

  await $.session.start(START)
  await turn($)
  await $.classic.Stop({
    stop_hook_active: false,
    agent_id: 'sub-1',
    session_crons: [{ ...CRON, next_fire_at: 270_000 }],
  } as never)
  await clock.advance(240_000)
  expect(w.ran.length).toBe(1)
})

// ── 其他 ──

test('compact 後清掉倒數；precompute 和被跳過的 compact 不算', async ($, on) => {
  const clock = mock.clock(on)
  const w = world(on, clock.sleep)
  const summary = [{ role: 'user' as const, text: '摘要', toolUses: [] }]
  let skip: string | undefined
  on('session.compact', () => (skip === undefined ? { messages: summary } : { skip }))

  await $.session.start(START)
  await turn($)
  await $.session.compact({ trigger: 'precompute', messages: summary })
  expect(w.statuses.at(-1)).toMatch(/^idle 5m → /)

  skip = '使用者取消了'
  await $.session.compact({ trigger: 'auto', messages: summary })
  expect(w.statuses.at(-1)).toMatch(/^idle 5m → /)

  skip = undefined
  await $.session.compact({ trigger: 'auto', messages: summary })
  expect(w.statuses.at(-1)).toBeUndefined()
  await clock.advance(240_000)
  expect(w.ran).toEqual([])
})

test('非互動 session（-p、SDK）不追蹤', async ($, on) => {
  const clock = mock.clock(on)
  const w = world(on, clock.sleep)

  await $.session.start({ ...START, isInteractive: false })
  await turn($)
  await clock.advance(240_000)
  expect(w.ran).toEqual([])
  expect([...w.store.keys()]).toEqual([])
})
