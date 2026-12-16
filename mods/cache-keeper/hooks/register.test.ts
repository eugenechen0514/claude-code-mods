import { expect, mock, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import type { On, SessionState, TurnUsage } from 'claude-code'

import {
  type Entry,
  DEFAULT_SETTINGS,
  decideTtl,
  displayState,
  expand,
  formatRemaining,
  shouldPrune,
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

// ── 掛在引擎上的行為 ──

type World = {
  statuses: (string | undefined)[]
  toasts: string[]
  /** 提醒指令：argv 與 stdin */
  ran: { argv: string[]; stdin?: string }[]
  /** 下一個 step 要回報的 usage */
  usage: TurnUsage | null
  /** 每個 step 在引擎裡要花多久（毫秒，模擬長時間串流） */
  stepMs: number
  /** `$.session.info().state` */
  state: SessionState
  /** `$.session.id()` */
  id: string
  /** `$.state` 裡的值 */
  held: Map<string, { value: unknown; version: number }>
  /** 自己管 store 時（`store` 選項）看得到的內容 */
  store: Map<string, { value: unknown; version: number }>
}

/** 代替引擎回答 mod 用到的呼叫。 */
function world(
  on: On,
  clock: { sleep: (ms: number) => Promise<void> },
  options: {
    stored?: Record<string, unknown>
    /** 不用 mock.store，改用這裡的版本化 store；`failWrites` 讓寫入 reject */
    store?: { failWrites?: boolean }
  } = {},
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
    store: new Map(),
  }

  if (options.store === undefined) {
    mock.store(on, options.stored ?? {})
  } else {
    const fail = options.store.failWrites === true
    for (const [k, v] of Object.entries(options.stored ?? {})) {
      w.store.set(k, { value: v, version: 1 })
    }
    on('store.get', (_, e) => {
      const held = w.store.get(e.key)
      if (e.isVersioned === true) {
        // 版本化讀取：版本跟值並列在答案的最外層
        return { value: held?.value, version: held?.version ?? 0 }
      }

      return { value: held?.value }
    })
    on('store.set', (_, e) => {
      if (fail) {
        throw new Error('store is locked')
      }
      const version = (w.store.get(e.key)?.version ?? 0) + 1
      w.store.set(e.key, { value: e.value, version })

      return { value: { isSet: true, version } }
    })
    on('store.delete', (_, e) => {
      if (fail) {
        throw new Error('store is locked')
      }
      const held = w.store.get(e.key)
      const ifVersion = e.ifVersion
      if (ifVersion !== undefined && (held?.version ?? 0) !== ifVersion) {
        return { value: { isDeleted: false, version: held?.version ?? 0 } }
      }
      w.store.delete(e.key)

      return { value: { isDeleted: true, version: 0 } }
    })
    on('store.keys', () => ({ value: [...w.store.keys()] }))
  }

  on('state.get', (_, e) => ({ value: w.held.get(e.key) ?? { value: undefined, version: 0 } }))
  on('state.set', (_, e) => {
    const version = (w.held.get(e.key)?.version ?? 0) + 1
    w.held.set(e.key, { value: e.value, version })

    return { value: { isSet: true, version } }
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
  on('turn.step', async function* (_, e) {
    if (w.stepMs > 0) {
      await clock.sleep(w.stepMs)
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
    // 本測試的引擎不吐 chunk
  }
}

/** 一個完整的回合：開始、一個 step、結束。 */
async function turn($: Engine): Promise<void> {
  await $.turn.start({ text: 'hi', turnId: 't1' })
  await step($)
  await $.turn.complete(TURN)
}

test('回合結束後，快取到期前 60 秒唸一次提醒', async ($, on) => {
  const clock = mock.clock(on)
  const w = world(on, clock)

  await $.session.start(START)
  await turn($)
  expect(w.statuses.at(-1)).toMatch(/^idle → \d\d:\d\d$/)

  await clock.advance(239_999)
  expect(w.ran).toEqual([])
  await clock.advance(1)
  expect(w.ran).toEqual([{ argv: ['say', '-r', '180'], stdin: 'app 快取剩 60 秒' }])
  expect(w.statuses.at(-1)).toMatch(/^soon → /)

  await clock.advance(60_000)
  expect(w.statuses.at(-1)).toBe('expired')
  expect(w.ran.length).toBe(1)
})

test('長時間串流的 step：從請求發出時開始算，不是從回合結束', async ($, on) => {
  const clock = mock.clock(on)
  const w = world(on, clock)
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

test('agent 在跑時不提醒；進入 soon 之後才輪到使用者，立刻提醒', async ($, on) => {
  const clock = mock.clock(on)
  const w = world(on, clock)

  await $.session.start(START)
  await $.turn.start({ text: 'hi', turnId: 't1' })
  await step($)
  w.state = { status: 'busy' }
  await clock.advance(250_000)
  expect(w.ran).toEqual([])
  expect(w.statuses.at(-1)).toBe('wait')

  // 前景工作跑過了提醒時間，之後才跳出權限對話框
  w.state = { status: 'waiting', waitingFor: 'permission prompt' }
  await $.session.state(w.state)
  await clock.settle()
  expect(w.ran.map(r => r.stdin)).toEqual(['app 快取剩 50 秒'])

  // 重複收到同一個狀態不會再唸
  await $.session.state(w.state)
  await clock.settle()
  expect(w.ran.length).toBe(1)
})

test('主回合結束但背景 agent 還在跑（busy）：仍算輪到使用者', async ($, on) => {
  const clock = mock.clock(on)
  const w = world(on, clock)

  await $.session.start(START)
  await turn($)
  w.state = { status: 'busy' }
  await $.session.state(w.state)
  await clock.advance(240_000)
  expect(w.ran.length).toBe(1)
})

test('idle 時打 slash command 不改變狀態', async ($, on) => {
  const clock = mock.clock(on)
  const w = world(on, clock)

  await $.session.start(START)
  await turn($)
  await clock.advance(100_000)
  await $.command.run({ ...TYPED, command: 'cache-keeper', args: 'list' })
  await clock.advance(140_000)
  expect(w.ran.length).toBe(1)
})

test('同一個到期時間只提醒一次；快取被延長後可以再提醒', async ($, on) => {
  const clock = mock.clock(on)
  const w = world(on, clock)

  await $.session.start(START)
  await turn($)
  await clock.advance(240_000)
  expect(w.ran.length).toBe(1)

  await turn($)
  await clock.advance(239_999)
  expect(w.ran.length).toBe(1)
  await clock.advance(1)
  expect(w.ran.length).toBe(2)
})

test('mute 後這次不提醒，下一個回合自動解除', async ($, on) => {
  const clock = mock.clock(on)
  const w = world(on, clock)

  await $.session.start(START)
  await turn($)
  const { text } = await $.command.run({ ...TYPED, command: 'cache-keeper', args: 'mute' })
  expect(text).toMatch(/muted/)
  await clock.advance(240_000)
  expect(w.ran).toEqual([])

  await turn($)
  await clock.advance(240_000)
  expect(w.ran.length).toBe(1)
})

test('1h TTL：依 soon1h 在到期前 5 分鐘提醒', async ($, on) => {
  const clock = mock.clock(on)
  const w = world(on, clock)
  w.usage = usage({ create: 30_000, e1: 30_000 })

  await $.session.start(START)
  await turn($)
  await clock.advance(3_299_999)
  expect(w.ran).toEqual([])
  await clock.advance(1)
  expect(w.ran.map(r => r.stdin)).toEqual(['app 快取剩 5 分鐘'])
})

test('context 低於門檻不提醒', async ($, on) => {
  const clock = mock.clock(on)
  const w = world(on, clock)
  w.usage = usage({ create: 100, e5: 100, input: 100 })

  await $.session.start(START)
  await turn($)
  await clock.advance(240_000)
  expect(w.ran).toEqual([])
  expect(w.statuses.at(-1)).toMatch(/^soon → /)
})

test('沒用到快取時不倒數；usage 是 null 時沿用舊值', async ($, on) => {
  const clock = mock.clock(on)
  const w = world(on, clock)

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

test('已經過期才輪到使用者：不唸「剩幾秒」', async ($, on) => {
  const clock = mock.clock(on)
  const w = world(on, clock)

  await $.session.start(START)
  await $.turn.start({ text: 'hi', turnId: 't1' })
  await step($)
  await clock.advance(350_000)
  await $.turn.complete(TURN)
  expect(w.statuses.at(-1)).toBe('expired')
  expect(w.ran).toEqual([])
})

test('off 時不提醒、狀態列清空；on 之後恢復', async ($, on) => {
  const clock = mock.clock(on)
  const w = world(on, clock)

  await $.session.start(START)
  await $.command.run({ ...TYPED, command: 'cache-keeper', args: 'off' })
  await turn($)
  expect(w.statuses.at(-1)).toBeUndefined()
  await clock.advance(240_000)
  expect(w.ran).toEqual([])

  await $.command.run({ ...TYPED, command: 'cache-keeper', args: 'on' })
  expect(w.statuses.at(-1)).toMatch(/^soon → /)
})

test('set speaker／message 改變提醒的指令與文字', async ($, on) => {
  const clock = mock.clock(on)
  const w = world(on, clock)

  await $.session.start(START)
  await $.command.run({ ...TYPED, command: 'cache-keeper', args: 'set speaker say -v Meijia' })
  await $.command.run({ ...TYPED, command: 'cache-keeper', args: 'set message {project}：還剩 {remaining}，TTL {ttl}' })
  await $.command.run({ ...TYPED, command: 'cache-keeper', args: 'test' })
  expect(w.ran).toEqual([{ argv: ['say', '-v', 'Meijia'], stdin: 'app：還剩 60 秒，TTL ' }])
})

test('session id 改變（/clear、resume）：刪掉舊 key、重置狀態', async ($, on) => {
  const clock = mock.clock(on)
  const w = world(on, clock, { store: {} })

  await $.session.start(START)
  await turn($)
  expect(w.store.has('s:session-a')).toBe(true)

  w.id = 'session-b'
  await $.turn.start({ text: 'hi', turnId: 't2' })
  expect(w.store.has('s:session-a')).toBe(false)
  expect(w.store.has('s:session-b')).toBe(true)
  // 新對話的快取時鐘從零開始
  expect((w.store.get('s:session-b')?.value as Entry).lastRequestAt).toBeUndefined()
})

test('reload 後從 $.state 恢復並重排 timer；session id 不符時丟掉', async ($, on) => {
  const clock = mock.clock(on)
  const w = world(on, clock)
  w.held.set('clock', {
    value: { sessionId: 'session-a', lastRequestAt: 0, ttl: '5m', context: 30_000 },
    version: 1,
  })

  await $.session.start(START)
  expect(w.statuses.at(-1)).toMatch(/^idle → /)
  await clock.advance(240_000)
  expect(w.ran.length).toBe(1)
})

test('reload 後 $.state 屬於別的 session：不恢復', async ($, on) => {
  const clock = mock.clock(on)
  const w = world(on, clock)
  w.held.set('clock', {
    value: { sessionId: 'other', lastRequestAt: 0, ttl: '5m', context: 30_000 },
    version: 1,
  })

  await $.session.start(START)
  await clock.advance(240_000)
  expect(w.ran).toEqual([])
})

test('store 寫入 reject 時不丟出錯誤，提醒照常', async ($, on) => {
  const clock = mock.clock(on)
  const w = world(on, clock, { store: { failWrites: true } })

  await $.session.start(START)
  await turn($)
  await clock.advance(240_000)
  expect(w.ran.length).toBe(1)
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
  const w = world(on, clock, {
    store: {},
    stored: { 's:other-session': fresh, 's:old': expiredLongAgo, 's:crashed': crashed, 's:junk': 42 },
  })

  await $.session.start(START)
  await turn($)
  const { text } = await $.command.run({ ...TYPED, command: 'cache-keeper', args: 'list' })

  expect(text).toMatch(/session-/)
  expect(text).toMatch(/other-se\s+idle\s+1h/)
  expect(text).toMatch(/web/)
  expect(text).toMatch(/removed 3 old entries/)
  expect([...w.store.keys()].sort()).toEqual(['s:other-session', 's:session-a'])
})

test('session 結束時刪掉自己的項目', async ($, on) => {
  const clock = mock.clock(on)
  const w = world(on, clock, { store: {} })

  await $.session.start(START)
  await turn($)
  expect(w.store.has('s:session-a')).toBe(true)
  await $.session.end({ reason: 'prompt_input_exit', sessionId: 'session-a', resume: { id: 'session-a' } })
  expect(w.store.has('s:session-a')).toBe(false)
})

test('非互動 session（-p、SDK）不追蹤', async ($, on) => {
  const clock = mock.clock(on)
  const w = world(on, clock, { store: {} })

  await $.session.start({ ...START, isInteractive: false })
  await turn($)
  await clock.advance(240_000)
  expect(w.ran).toEqual([])
  expect(w.store.size).toBe(0)
})

test('compact 後清掉倒數；precompute 不算', async ($, on) => {
  const clock = mock.clock(on)
  const w = world(on, clock)
  const summary = [{ role: 'user' as const, text: '摘要', toolUses: [] }]
  on('session.compact', () => ({ messages: summary }))

  await $.session.start(START)
  await turn($)
  await $.session.compact({ trigger: 'precompute', messages: summary })
  expect(w.statuses.at(-1)).toMatch(/^idle → /)

  await $.session.compact({ trigger: 'auto', messages: summary })
  expect(w.statuses.at(-1)).toBeUndefined()
  await clock.advance(240_000)
  expect(w.ran).toEqual([])
})
