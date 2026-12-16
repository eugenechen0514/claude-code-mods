import type { EngineInterface, Register, Timer, TurnUsage } from 'claude-code'

import {
  DEFAULT_SETTINGS,
  ENTRY_PREFIX,
  type Entry,
  type Settings,
  type Ttl,
  baseName,
  contextTokens,
  decideTtl,
  displayState,
  entryKey,
  expand,
  expiresAt,
  formatRemaining,
  isEntry,
  listRow,
  shouldPrune,
  soonMs,
  statusText,
  toSettings,
} from './logic'

/** 這個 session 的快取時鐘（$.state）。 */
const CLOCK = { plugin: 'cache-keeper', key: 'clock' } as const

/** running 期間寫 store 的最小間隔：狀態轉換時一律寫，只有 step 的更新會節流。 */
const WRITE_THROTTLE_MS = 60_000
/** 提醒指令（預設 say）最多跑多久。 */
const SPEAK_TIMEOUT_MS = 30_000

const SETTING_KEYS = ['enabled', 'speaker', 'message', 'soon5m', 'soon1h', 'minContext'] as const

const USAGE = [
  'Reminds you, out loud, before this conversation\'s prompt cache expires while it is your turn.',
  '',
  '  /cache-keeper list                 every session\'s cache: state, TTL, expiry time (default)',
  '  /cache-keeper on|off               turn reminders on or off (every session on this machine)',
  '  /cache-keeper test                 play the reminder now with the current settings',
  '  /cache-keeper mute                 no reminder for this session until your next message',
  'Settings (shared by every session on this machine)',
  '  /cache-keeper set speaker <argv…>  command that reads the message from stdin (default: say -r 180)',
  '  /cache-keeper set message <text>   what to say; {project} {session} {remaining} {ttl} (default: {project} 快取剩 {remaining})',
  '  /cache-keeper set soon5m <sec>     remind this long before a 5-minute cache expires (default 60)',
  '  /cache-keeper set soon1h <sec>     remind this long before a 1-hour cache expires (default 300)',
  '  /cache-keeper set minContext <n>   skip sessions whose context is under n tokens (default 20000)',
].join('\n')

// ── 模組狀態（reload 後歸零；快取時鐘從 $.state 讀回） ──

/** 最近一次寫入 store 時用的 session id：和當下的不同就代表對話換掉了（/clear、resume…） */
let sessionId: string | undefined
let cwd = ''
let isInteractive = true
/** 主對話的回合是否在跑（turn.start → turn.complete） */
let turnRunning = false
/** session.state 是否為 waiting（有對話框在等人） */
let waiting = false
let lastRequestAt: number | undefined
let ttl: Ttl | undefined
let lastTtl: Ttl | undefined
let context: number | undefined
let notifiedFor: number | undefined
let muted = false
let timer: Timer | undefined
let lastWriteAt = 0
/** 上一次設給狀態列的文字；null 表示還沒設過 */
let lastStatus: string | undefined | null = null

function isAwaiting(): boolean {
  return !turnRunning || waiting
}

/** 清掉這個對話的一切（session id 換掉、session 結束時）。 */
function resetConversation(): void {
  timer?.cancel()
  timer = undefined
  turnRunning = false
  waiting = false
  lastRequestAt = undefined
  ttl = undefined
  lastTtl = undefined
  context = undefined
  notifiedFor = undefined
  muted = false
  lastWriteAt = 0
}

/** 快取時鐘歸零（compact、換 model 之後，舊的到期時間沒有意義）。 */
function clearClock(): void {
  lastRequestAt = undefined
  ttl = undefined
  notifiedFor = undefined
}

/** 執行一段工作，吞掉錯誤：這個 mod 不能讓任何 hook 因為自己出錯而失敗。 */
async function safely(work: () => Promise<void>): Promise<void> {
  try {
    await work()
  } catch {
    // 寫 store 拿不到 lock 之類的暫時性錯誤：下一次寫入或評估時會補上
  }
}

/**
 * 以當下的 session id 為準。和上次用的不同（/clear、resume、branch、rewind…），
 * 就刪掉舊 key 並重置狀態。
 */
async function currentSession($: EngineInterface): Promise<string> {
  const id = await $.session.id()
  if (sessionId !== undefined && id !== sessionId) {
    const old = sessionId
    resetConversation()
    await safely(() => $.store.delete(entryKey(old)))
  }
  sessionId = id

  return id
}

async function readSettings($: EngineInterface): Promise<Settings> {
  const raw: Partial<Record<keyof Settings, unknown>> = {}
  for (const key of SETTING_KEYS) {
    raw[key] = await $.store.get(key)
  }

  return toSettings(raw)
}

async function saveClock($: EngineInterface): Promise<void> {
  if (sessionId === undefined) {
    return
  }
  const id = sessionId
  await safely(async () => {
    await $.state.set(CLOCK, {
      sessionId: id,
      lastRequestAt,
      ttl,
      lastTtl,
      context,
      notifiedFor,
      muted,
    })
  })
}

async function restoreClock($: EngineInterface): Promise<void> {
  const held = (await $.state.get(CLOCK)).value
  if (held === undefined || held.sessionId !== sessionId) {
    return
  }
  lastRequestAt = held.lastRequestAt
  ttl = held.ttl
  lastTtl = held.lastTtl
  context = held.context
  notifiedFor = held.notifiedFor
  muted = held.muted === true
}

/**
 * 把這個 session 的項目整筆寫進 store。`force` 為 false 時（step 的更新），
 * running 期間每 WRITE_THROTTLE_MS 最多寫一次。被別的 session 誤刪也會在下次寫入時補回來。
 */
async function writeEntry($: EngineInterface, force: boolean): Promise<void> {
  if (!isInteractive) {
    return
  }
  const id = await currentSession($)
  const now = await $.clock.now()
  if (!force && !isAwaiting() && now - lastWriteAt < WRITE_THROTTLE_MS) {
    return
  }
  lastWriteAt = now
  const entry: Entry = {
    sessionId: id,
    cwd,
    lastRequestAt,
    ttl,
    awaiting: isAwaiting(),
    muted,
    updatedAt: now,
  }
  await safely(() => $.store.set(entryKey(id), entry))
}

function setStatus($: EngineInterface, text: string | undefined): void {
  if (text !== lastStatus) {
    lastStatus = text
    $.ui.status(text)
  }
}

/**
 * 重新評估：更新狀態列、重排 timer，該提醒時提醒。
 * timer 觸發、turn.complete、session.state 改變、session.start 恢復之後都會呼叫。
 */
async function evaluate($: EngineInterface): Promise<void> {
  if (!isInteractive) {
    return
  }
  // 事件只是重新評估的時機；「是否在等人」以引擎當下的狀態為準
  await safely(async () => {
    const state = (await $.session.info()).state
    if (state !== undefined) {
      waiting = state.status === 'waiting'
    }
  })
  const now = await $.clock.now()
  const settings = await readSettings($)
  timer?.cancel()
  timer = undefined

  if (!settings.enabled) {
    setStatus($, undefined)

    return
  }

  const clock = { lastRequestAt, ttl, awaiting: isAwaiting() }
  const expires = expiresAt(clock)
  const state = displayState(clock, now, settings)
  setStatus($, statusText(state, expires))

  if (expires === undefined || ttl === undefined) {
    return
  }

  // 一個 session 只有一支 timer：排在下一個邊界（進入 soon，或到期）
  const soonAt = expires - soonMs(ttl, settings)
  const nextAt = now < soonAt ? soonAt : now < expires ? expires : undefined
  if (nextAt !== undefined) {
    timer = $.clock.after(nextAt - now, () => {
      void evaluate($)
    })
  }

  if (
    state === 'soon' &&
    notifiedFor !== expires &&
    !muted &&
    context !== undefined &&
    context >= settings.minContext
  ) {
    notifiedFor = expires
    await saveClock($)
    void remind($, settings, expires - now)
  }
}

/** 跑提醒指令：message 展開後從 stdin 交給 speaker。 */
async function remind($: EngineInterface, settings: Settings, remainingMs: number): Promise<void> {
  const text = expand(settings.message, {
    project: baseName(cwd),
    session: (sessionId ?? '').slice(0, 8),
    remaining: formatRemaining(remainingMs),
    ttl: ttl ?? '',
  })
  try {
    const result = await $.process.run(settings.speaker, {
      stdin: text,
      timeoutMs: SPEAK_TIMEOUT_MS,
    })
    if (result.exitCode !== 0) {
      const why = result.stderr.trim().slice(0, 200)
      $.ui.toast(`cache-keeper: ${settings.speaker[0]} exited with ${result.exitCode}${why ? `: ${why}` : ''}`)
    }
  } catch (err) {
    $.ui.toast(`cache-keeper: could not run ${settings.speaker[0]}: ${String(err)}`)
  }
}

/** 一個主對話 step 回來了：用請求發出的時間和 usage 更新快取時鐘。 */
async function onStep($: EngineInterface, at: number, usage: TurnUsage | null): Promise<void> {
  // 沒有 usage：沿用舊值（提醒偏早是安全側）
  if (usage === null) {
    return
  }
  await currentSession($)
  context = contextTokens(usage)
  const decided = decideTtl(usage, lastTtl)
  if (decided === null) {
    // 這次請求完全沒用到快取：不倒數
    clearClock()
  } else {
    lastRequestAt = at
    ttl = decided
    if (usage.cache_creation_input_tokens > 0) {
      lastTtl = decided
    }
  }
  await saveClock($)
  await writeEntry($, false)
  await evaluate($)
}

async function listEntries($: EngineInterface): Promise<string> {
  await writeEntry($, true)
  const now = await $.clock.now()
  const settings = await readSettings($)
  const rows: { entry: Entry; isSelf: boolean }[] = []
  let pruned = 0

  for (const key of await $.store.keys()) {
    if (!key.startsWith(ENTRY_PREFIX)) {
      continue
    }
    await safely(async () => {
      const held = await $.store.get(key, { isVersioned: true })
      if (!isEntry(held.value) || shouldPrune(held.value, now)) {
        // 用版本比對刪除：擁有者剛好更新了就不刪
        const { isDeleted } = await $.store.delete(key, { ifVersion: held.version })
        if (isDeleted) {
          pruned += 1
        }

        return
      }
      rows.push({ entry: held.value, isSelf: held.value.sessionId === sessionId })
    })
  }

  const order = (r: { entry: Entry; isSelf: boolean }) =>
    r.isSelf ? -Infinity : (expiresAt(r.entry) ?? Infinity)
  rows.sort((a, b) => order(a) - order(b))

  const lines = [
    `reminders: ${settings.enabled ? 'on' : 'off'} · soon at ${settings.soon5m}s (5m) / ${settings.soon1h}s (1h) · min context ${settings.minContext}`,
  ]
  if (rows.length === 0) {
    lines.push('No sessions tracked yet.')
  } else {
    lines.push('  session   state   ttl expires  project', ...rows.map(r => listRow(r.entry, now, settings, r.isSelf)))
  }
  if (pruned > 0) {
    lines.push(`(removed ${pruned} old entr${pruned === 1 ? 'y' : 'ies'})`)
  }

  return lines.join('\n')
}

async function runSet($: EngineInterface, rest: string[], raw: string): Promise<string> {
  const [key, ...values] = rest
  if (key === 'speaker') {
    if (values.length === 0) {
      return 'Usage: /cache-keeper set speaker <argv…>  (e.g. say -r 180)'
    }
    await $.store.set('speaker', values)

    return `speaker: ${values.join(' ')} (the message goes to its stdin)`
  }
  if (key === 'message') {
    // 保留原文的空白：從原始參數字串切出 message 之後的部分
    const text = raw.replace(/^\s*set\s+message\s*/, '')
    if (text.trim() === '') {
      return 'Usage: /cache-keeper set message <text>'
    }
    await $.store.set('message', text)

    return `message: ${text}`
  }
  if (key === 'soon5m' || key === 'soon1h' || key === 'minContext') {
    const n = Number(values[0])
    if (values.length !== 1 || !Number.isInteger(n) || n < 0) {
      return `Usage: /cache-keeper set ${key} <non-negative integer>`
    }
    await $.store.set(key, n)
    await evaluate($)

    return `${key}: ${n}`
  }

  return USAGE
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    const result = await next(e)
    await $.command.register({
      name: 'cache-keeper',
      description: 'Prompt cache reminders: list every session\'s cache, on|off, test, mute, set',
      argumentHint: '[list|on|off|test|mute|set <key> <value>]',
      immediate: true,
    })
    isInteractive = e.isInteractive
    cwd = e.cwd
    if (!isInteractive) {
      return result
    }
    await safely(async () => {
      await currentSession($)
      await restoreClock($)
      // reload 時正在跑的回合聽不到 turn.start：引擎說 busy 就先當成主回合在跑（安靜的一側）
      const state = (await $.session.info()).state
      turnRunning = state?.status === 'busy'
      waiting = state?.status === 'waiting'
      await writeEntry($, true)
      await evaluate($)
    })

    return result
  })

  on('turn.start', async ($, e, next) => {
    if (e.agentId === undefined && isInteractive) {
      await safely(async () => {
        await currentSession($)
        turnRunning = true
        muted = false
        await saveClock($)
        await writeEntry($, true)
        await evaluate($)
      })
    }

    return next(e)
  })

  on('turn.step', async function* ($, e, next) {
    if (e.agentId !== undefined || !isInteractive) {
      return yield* next(e)
    }
    // 快取壽命從請求「發出」算起：在 next(e) 之前記時間（實際發出只會更晚，提醒偏早是安全側）
    const at = await $.clock.now()
    // 使用者按 Esc 時 generator 可能在這裡被收掉：還沒拿到 usage 就什麼都不改，狀態保持一致
    const result = yield* next(e)
    await safely(() => onStep($, at, result.usage))

    return result
  })

  on('turn.complete', async ($, e, next) => {
    if (e.agentId === undefined && isInteractive) {
      await safely(async () => {
        turnRunning = false
        await writeEntry($, true)
        await evaluate($)
      })
    }

    return next(e)
  })

  on('session.state', async ($, e, next) => {
    // 只用來判斷「在等人」；busy／idle 不代表主回合（背景 agent 在跑時也是 busy）
    const isWaiting = e.status === 'waiting'
    if (isInteractive && isWaiting !== waiting) {
      await safely(async () => {
        waiting = isWaiting
        await writeEntry($, true)
        await evaluate($)
      })
    }

    return next(e)
  })

  on('session.compact', async ($, e, next) => {
    const result = await next(e)
    if (e.agentId === undefined && e.trigger !== 'precompute' && !('skip' in result && result.skip)) {
      // 對話被壓縮：下一個請求一定重寫快取，舊的到期時間沒有意義
      await safely(async () => {
        clearClock()
        await saveClock($)
        await writeEntry($, true)
        await evaluate($)
      })
    }

    return result
  })

  on('classic.PostModelSwitch', async ($, e, next) => {
    // 換 model：快取跟著 model 走，舊的到期時間沒有意義
    await safely(async () => {
      clearClock()
      await saveClock($)
      await writeEntry($, true)
      await evaluate($)
    })

    return next(e)
  })

  on('session.end', async ($, e, next) => {
    await safely(() => $.store.delete(entryKey(e.sessionId)))
    resetConversation()
    sessionId = undefined
    lastStatus = null

    return next(e)
  })

  on('command.run', { command: 'cache-keeper' }, async ($, e) => {
    const words = e.args.trim().split(/\s+/).filter(Boolean)
    const [verb = 'list', ...rest] = words

    if (verb === 'list') {
      return { text: await listEntries($) }
    }
    if (verb === 'on' || verb === 'off') {
      await $.store.set('enabled', verb === 'on')
      await evaluate($)

      return { text: `reminders: ${verb} (every session on this machine)` }
    }
    if (verb === 'test') {
      const settings = await readSettings($)
      const now = await $.clock.now()
      const expires = expiresAt({ lastRequestAt, ttl })
      const remaining =
        expires !== undefined && expires > now ? expires - now : DEFAULT_SETTINGS.soon5m * 1000
      await remind($, settings, remaining)

      return { text: `played: ${settings.speaker.join(' ')}` }
    }
    if (verb === 'mute') {
      muted = true
      await saveClock($)
      await writeEntry($, true)

      return { text: 'muted: no reminder for this session until your next message' }
    }
    if (verb === 'set') {
      return { text: await runSet($, rest, e.args) }
    }

    return { text: USAGE }
  })
}
