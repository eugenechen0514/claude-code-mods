import type { ClockState, KeptClock } from '../types'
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
  earliestWake,
  entryKey,
  expand,
  expiresAt,
  formatRemaining,
  isEntry,
  listRow,
  shouldPrune,
  soonMs,
  statusText,
  toKept,
  toSettings,
  toTimeZone,
  WAKE_GRACE_MS,
  wakesBeforeExpiry,
} from './logic'

/** 這個 session 的快取時鐘（$.state）。 */
const CLOCK = { plugin: 'cache-reminder', key: 'clock' } as const
/** 隨對話保存的快取時鐘：離開後 resume 同一個對話時還原。 */
const KEPT = { plugin: 'cache-reminder', key: 'kept' } as const

/** running 期間只有快取時鐘前進時，寫 store 的最小間隔。 */
const WRITE_THROTTLE_MS = 60_000
/** 提醒指令（預設 say）最多跑多久。 */
const SPEAK_TIMEOUT_MS = 30_000
/** 條件寫入 $.state 時，版本衝突最多重試幾次。 */
const SAVE_ATTEMPTS = 3

const SETTING_KEYS = ['enabled', 'speaker', 'message', 'soon5m', 'soon1h', 'minContext', 'timeZone'] as const

const NOT_SAVED = 'Not saved: the settings store is busy. Try again.'

const USAGE = [
  'Reminds you, out loud, before this conversation\'s prompt cache expires while it is your turn.',
  '',
  '  /cache-reminder list                 every session\'s cache: state, TTL, expiry time (default)',
  '  /cache-reminder on|off               turn reminders on or off (every session on this machine)',
  '  /cache-reminder test                 play the reminder now with the current settings',
  '  /cache-reminder mute                 no reminder for this session until your next message',
  'Settings (shared by every session on this machine)',
  '  /cache-reminder set speaker <argv…>  command that reads the message from stdin (default: say -r 180)',
  '  /cache-reminder set message <text>   what to say; {project} {session} {remaining} {ttl} {background} (default: {project} 快取剩 {remaining}{background})',
  '  /cache-reminder set soon5m <sec>     remind this long before a 5-minute cache expires (default 60)',
  '  /cache-reminder set soon1h <sec>     remind this long before a 1-hour cache expires (default 300)',
  '  /cache-reminder set minContext <n>   skip sessions whose context is under n tokens (default 20000)',
  '  /cache-reminder set timeZone <zone>  show times in this IANA time zone, e.g. Asia/Taipei; local = this machine\'s (default local)',
].join('\n')

// ── 模組狀態（reload 後歸零；快取時鐘從 $.state 讀回） ──

/**
 * 這份模組副本的識別碼。hot reload 時舊副本排的 timer 可能活到它手上的 hook 收尾：
 * $.state 記著目前是哪個副本在管，舊副本發現不是自己就退場，不再寫入或提醒。
 */
const instanceId = crypto.randomUUID()
/** 已經由新副本接手 */
let retired = false
/**
 * 世代編號：換對話、session 結束、退場時遞增。timer 與評估都帶著開始時的世代，
 * 世代變了就作廢（cancel 擋不住已經開始執行的評估）。
 */
let generation = 0

/** 目前這個對話的 session id：和當下的不同就代表對話換掉了（/clear、resume…） */
let sessionId: string | undefined
let cwd = ''
let isInteractive = true
/** 主對話的回合是否在跑（turn.start → turn.complete）；存進 $.state，reload 後還原 */
let turnRunning = false
/** session.state 是否為 waiting（有對話框在等人） */
let waiting = false
/** 這個對話是否已經有過主對話 step：有了才在 store 建立項目 */
let seenStep = false
let lastRequestAt: number | undefined
let ttl: Ttl | undefined
let lastTtl: Ttl | undefined
let context: number | undefined
let notifiedFor: number | undefined
let muted = false
/** 主回合結束時（classic.Stop），最早會叫醒這個 session 的排程時間 */
let nextWakeAt: number | undefined
/** 主回合結束時還在跑的背景工作數量 */
let backgroundCount = 0
let timer: Timer | undefined
/** 最後一次成功寫進 store 的項目 */
let published: Entry | undefined
/** session.start 跑過了沒：在那之前還不知道是不是互動 session */
let started = false
/** $.state 裡隨對話保存的值目前的內容（JSON）；undefined 表示沒有。內容沒變就不重寫 */
let keptText: string | undefined
let lastWriteAt = 0
/** 上一次設給狀態列的文字；null 表示還沒設過 */
let lastStatus: string | undefined | null = null
/** store 寫入依序執行：同一個 key 不會被兩筆並行的寫入交錯覆蓋 */
let storeQueue: Promise<unknown> = Promise.resolve()

function isAwaiting(): boolean {
  return !turnRunning || waiting
}

/** 作廢目前世代的 timer 與進行中的評估。 */
function invalidate(): void {
  generation += 1
  timer?.cancel()
  timer = undefined
}

/** 清掉這個對話的一切（session id 換掉、session 結束時）。 */
function resetConversation(): void {
  invalidate()
  turnRunning = false
  waiting = false
  seenStep = false
  lastRequestAt = undefined
  ttl = undefined
  lastTtl = undefined
  context = undefined
  notifiedFor = undefined
  muted = false
  nextWakeAt = undefined
  backgroundCount = 0
  published = undefined
  lastWriteAt = 0
  keptText = undefined
}

/** 快取時鐘歸零（compact、換 model 之後，舊的到期時間沒有意義）。 */
function clearClock(): void {
  lastRequestAt = undefined
  ttl = undefined
  notifiedFor = undefined
}

function retire(): void {
  retired = true
  invalidate()
}

/** 寫一行到 debug log（`claude --debug`）。 */
function debug($: EngineInterface, text: string): void {
  try {
    $.ui.log(`cache-reminder: ${text}`, { to: 'debug' })
  } catch {
    // 連 log 都失敗就算了：不能讓 hook 因此失敗
  }
}

/** 執行一段工作，錯誤只記 debug log：這個 mod 不能讓任何 hook 因為自己出錯而失敗。 */
async function guard($: EngineInterface, label: string, work: () => Promise<void>): Promise<void> {
  try {
    await work()
  } catch (err) {
    debug($, `${label}: ${String(err)}`)
  }
}

/** 排進 store 的寫入佇列，依序執行；回傳這筆工作的結果。 */
function enqueue<T>(job: () => Promise<T>): Promise<T> {
  const run = storeQueue.then(job, job)
  storeQueue = run.catch(() => undefined)

  return run
}

function setStatus($: EngineInterface, text: string | undefined): void {
  if (text !== lastStatus) {
    lastStatus = text
    $.ui.status(text)
  }
}

/**
 * 以當下的 session id 為準。和上次用的不同（/clear、resume、branch、rewind…），
 * 就作廢舊的 timer、重置狀態，並刪掉舊 key。
 */
async function currentSession($: EngineInterface): Promise<string> {
  const id = await $.session.id()
  if (sessionId !== undefined && id !== sessionId) {
    const old = sessionId
    resetConversation()
    setStatus($, undefined)
    await enqueue(() => $.store.delete(entryKey(old))).catch(err => debug($, `delete ${old}: ${String(err)}`))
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

function snapshot(id: string): ClockState {
  return {
    sessionId: id,
    owner: instanceId,
    turnRunning,
    seenStep,
    lastRequestAt,
    ttl,
    lastTtl,
    context,
    notifiedFor,
    muted,
    nextWakeAt,
    background: backgroundCount,
  }
}

/**
 * 用條件寫入把快取時鐘存進 $.state。
 * 發現值已經由別的副本接手就退場。`claim` 是要提醒的到期時間：
 * 只有在值裡還沒記下這個到期時間、而且寫入成功時才回傳 true，
 * 新舊副本同時到點也只會有一個拿到提醒權。
 */
function keptSnapshot(id: string): KeptClock {
  return { sessionId: id, lastRequestAt, ttl, lastTtl, context, notifiedFor, muted }
}

/**
 * 把快取時鐘隨對話保存（引擎每回合寫進 transcript 一次），resume 之後才還原得回來。
 * 還沒有時鐘、也沒存過就不寫；內容沒變也不寫。時鐘被清掉（compact、換 model）時要寫，
 * 否則 resume 會還原出舊的時鐘。
 */
async function keep($: EngineInterface, id: string): Promise<void> {
  if (lastRequestAt === undefined && keptText === undefined) {
    return
  }
  const value = keptSnapshot(id)
  const text = JSON.stringify(value)
  if (text === keptText) {
    return
  }
  try {
    await $.state.set(KEPT, value, { lasts: 'transcript' })
    keptText = text
  } catch (err) {
    debug($, `keep: ${String(err)}`)
  }
}

async function saveClock($: EngineInterface, claim?: number): Promise<boolean> {
  for (let attempt = 0; attempt < SAVE_ATTEMPTS; attempt++) {
    const id = sessionId
    if (retired || id === undefined) {
      return false
    }
    const held = await $.state.get(CLOCK)
    const current = held.value
    if (current !== undefined && current.owner !== instanceId) {
      retire()

      return false
    }
    if (claim !== undefined && current?.sessionId === id && current.notifiedFor === claim) {
      return false
    }
    const value = { ...snapshot(id), notifiedFor: claim ?? notifiedFor }
    const result = await $.state.set(CLOCK, value, { ifVersion: held.version })
    if (result.isSet) {
      if (claim !== undefined) {
        notifiedFor = claim
      }
      await keep($, id)

      return true
    }
  }

  return false
}

/**
 * session.start（包含 hot reload）時接手：值屬於目前這個對話就還原，
 * 然後把 owner 改成自己，舊副本下次寫入時就會發現並退場。
 */
async function adopt($: EngineInterface, restored?: KeptClock): Promise<void> {
  const id = await currentSession($)
  const now = await $.clock.now()
  for (let attempt = 0; attempt < SAVE_ATTEMPTS; attempt++) {
    const held = await $.state.get(CLOCK)
    const value = held.value
    const isOurs = value !== undefined && value.sessionId === id
    // 隨對話保存的值：引擎剛放回來的（process 內 /resume），或啟動時已經在 $.state 裡的
    const raw: unknown = restored ?? (await $.state.get(KEPT)).value
    keptText = raw === undefined ? undefined : JSON.stringify(raw)
    const kept = isOurs ? undefined : toKept(raw, id, now)
    if (kept !== undefined) {
      // 這個 process 沒有這個對話的時鐘（剛啟動，或 process 內 /resume）：用保存的值還原。
      // 保存過就表示有過主對話 step；排程和背景工作不會跨 process 留下來，不還原。
      seenStep = true
      lastRequestAt = kept.lastRequestAt
      ttl = kept.ttl
      lastTtl = kept.lastTtl
      context = kept.context
      notifiedFor = kept.notifiedFor
      muted = kept.muted === true
    }
    if (isOurs) {
      turnRunning = value.turnRunning ?? false
      seenStep = value.seenStep ?? value.lastRequestAt !== undefined
      lastRequestAt = value.lastRequestAt
      ttl = value.ttl
      lastTtl = value.lastTtl
      context = value.context
      notifiedFor = value.notifiedFor
      muted = value.muted === true
      nextWakeAt = value.nextWakeAt
      backgroundCount = value.background ?? 0
    }
    const state = (await $.session.info()).state
    waiting = state?.status === 'waiting'
    if (!isOurs || value.turnRunning === undefined) {
      // 沒有舊資料：引擎說 busy 就先當成主回合在跑（安靜的一側）
      turnRunning = state?.status === 'busy'
    }
    const result = await $.state.set(CLOCK, snapshot(id), { ifVersion: held.version })
    if (result.isSet) {
      await keep($, id)

      return
    }
  }
}

/**
 * 把這個 session 的項目整筆寫進 store。和上次成功寫入的相同就不寫；
 * running 期間只有快取時鐘前進時，每 WRITE_THROTTLE_MS 最多寫一次。
 * 狀態轉換與第一個有效的 step 一律寫。寫入失敗記 debug log，下次再補。
 */
async function publish($: EngineInterface): Promise<void> {
  const id = sessionId
  if (!isInteractive || retired || id === undefined || !seenStep) {
    return
  }
  const gen = generation
  const now = await $.clock.now()
  const entry: Entry = {
    sessionId: id,
    cwd,
    lastRequestAt,
    ttl,
    awaiting: isAwaiting(),
    muted,
    updatedAt: now,
  }
  // 列表一讀就會清掉的項目不寫（例如 resume 一個過期超過一小時的對話）
  if (shouldPrune(entry, now)) {
    return
  }
  const last = published
  if (last !== undefined) {
    const sameShape =
      last.sessionId === entry.sessionId &&
      last.cwd === entry.cwd &&
      last.ttl === entry.ttl &&
      last.awaiting === entry.awaiting &&
      last.muted === entry.muted
    if (sameShape && last.lastRequestAt === entry.lastRequestAt) {
      return
    }
    const onlyClockMoved =
      sameShape && last.lastRequestAt !== undefined && entry.lastRequestAt !== undefined
    if (onlyClockMoved && !entry.awaiting && now - lastWriteAt < WRITE_THROTTLE_MS) {
      return
    }
  }
  await enqueue(async () => {
    if (gen !== generation || retired) {
      return
    }
    await $.store.set(entryKey(id), entry)
    published = entry
    lastWriteAt = now
  }).catch(err => debug($, `write ${id}: ${String(err)}`))
}

/** 排下一個邊界（進入 soon、到期、排程的寬限期結束）的 timer。一個 session 只有一支。 */
function schedule($: EngineInterface, now: number, boundaries: number[]): void {
  timer?.cancel()
  timer = undefined
  const upcoming = boundaries.filter(at => at > now)
  if (upcoming.length === 0) {
    return
  }
  const nextAt = Math.min(...upcoming)
  const gen = generation
  timer = $.clock.after(nextAt - now, () => {
    if (gen === generation && !retired) {
      evaluate($).catch(err => debug($, `timer: ${String(err)}`))
    }
  })
}

/**
 * 重新評估：更新狀態列、重排 timer、同步 store，該提醒時提醒。
 * timer 觸發、turn.start／complete、session.state、session.start 之後都會呼叫。
 * 提醒關閉時 timer 照樣排，只是到點不唸：別的 session 重新打開後，下一個邊界就會生效。
 */
async function evaluate($: EngineInterface): Promise<void> {
  if (!isInteractive || retired) {
    return
  }
  const gen = generation
  const stale = () => gen !== generation || retired
  // 事件只是重新評估的時機；「是否在等人」以引擎當下的狀態為準
  await guard($, 'session.info', async () => {
    const state = (await $.session.info()).state
    if (state !== undefined && !stale()) {
      waiting = state.status === 'waiting'
    }
  })
  const now = await $.clock.now()
  const settings = await readSettings($)
  if (stale()) {
    return
  }

  const clock = { lastRequestAt, ttl, awaiting: isAwaiting() }
  const expires = expiresAt(clock)
  const state = displayState(clock, now, settings)
  // 排程會在到期前叫醒這個 session：叫醒的回合會延長快取，不必提醒
  const wakesFirst = expires !== undefined && wakesBeforeExpiry(nextWakeAt, now, expires)
  setStatus(
    $,
    settings.enabled
      ? statusText(
          state,
          expires !== undefined && ttl !== undefined ? { expires, ttl } : undefined,
          now,
          wakesFirst ? nextWakeAt : undefined,
          settings.timeZone,
        )
      : undefined,
  )
  if (expires !== undefined && ttl !== undefined) {
    const boundaries = [expires - soonMs(ttl, settings), expires]
    if (wakesFirst && nextWakeAt !== undefined) {
      // 寬限期結束還沒有新回合，就要重新評估、照樣提醒
      boundaries.push(nextWakeAt + WAKE_GRACE_MS)
    }
    schedule($, now, boundaries)
  } else {
    timer?.cancel()
    timer = undefined
  }
  await publish($)

  const shouldRemind =
    settings.enabled &&
    expires !== undefined &&
    state === 'soon' &&
    !wakesFirst &&
    notifiedFor !== expires &&
    !muted &&
    context !== undefined &&
    context >= settings.minContext
  if (!shouldRemind || stale()) {
    return
  }
  // 播之前取得這個到期時間的提醒權：新舊副本、重複的事件都只會唸一次
  if (await saveClock($, expires)) {
    if (stale()) {
      return
    }
    await remind($, settings, expires - (await $.clock.now()))
  }
}

/** 跑提醒指令：message 展開後從 stdin 交給 speaker。 */
async function remind($: EngineInterface, settings: Settings, remainingMs: number): Promise<void> {
  const text = expand(settings.message, {
    project: baseName(cwd),
    session: (sessionId ?? '').slice(0, 8),
    remaining: formatRemaining(remainingMs),
    ttl: ttl ?? '',
    background: backgroundCount > 0 ? '，背景工作還在跑' : '',
  })
  try {
    const result = await $.process.run(settings.speaker, {
      stdin: text,
      timeoutMs: SPEAK_TIMEOUT_MS,
    })
    if (result.exitCode !== 0) {
      const why = result.stderr.trim().slice(0, 200)
      $.ui.toast(`cache-reminder: ${settings.speaker[0]} exited with ${result.exitCode}${why ? `: ${why}` : ''}`)
    }
  } catch (err) {
    $.ui.toast(`cache-reminder: could not run ${settings.speaker[0]}: ${String(err)}`)
  }
}

/** 一個主對話 step 回來了：用請求發出的時間和 usage 更新快取時鐘。 */
async function onStep($: EngineInterface, at: number, usage: TurnUsage | null): Promise<void> {
  await currentSession($)
  seenStep = true
  // 沒有 usage：快取時鐘沿用舊值（提醒偏早是安全側）
  if (usage !== null) {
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
  }
  await saveClock($)
  await evaluate($)
}

/** 在 $.store 寫一個設定；寫不進去時回傳 false（拿不到 lock）。 */
async function saveSetting($: EngineInterface, key: string, value: unknown): Promise<boolean> {
  try {
    await $.store.set(key, value)

    return true
  } catch (err) {
    debug($, `set ${key}: ${String(err)}`)

    return false
  }
}

/** 從 $.store 刪掉一個設定（回到預設）；刪不掉時回傳 false（拿不到 lock）。 */
async function clearSetting($: EngineInterface, key: string): Promise<boolean> {
  try {
    await $.store.delete(key)

    return true
  } catch (err) {
    debug($, `clear ${key}: ${String(err)}`)

    return false
  }
}

async function listEntries($: EngineInterface): Promise<string> {
  await evaluate($)
  const now = await $.clock.now()
  const settings = await readSettings($)
  const rows: { entry: Entry; isSelf: boolean }[] = []
  let pruned = 0

  for (const key of await $.store.keys()) {
    if (!key.startsWith(ENTRY_PREFIX)) {
      continue
    }
    await guard($, `list ${key}`, async () => {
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
    `reminders: ${settings.enabled ? 'on' : 'off'} · soon at ${settings.soon5m}s (5m) / ${settings.soon1h}s (1h) · min context ${settings.minContext} · time zone ${settings.timeZone ?? 'local'}`,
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
      return 'Usage: /cache-reminder set speaker <argv…>  (e.g. say -r 180)'
    }
    if (!(await saveSetting($, 'speaker', values))) {
      return NOT_SAVED
    }

    return `speaker: ${values.join(' ')} (the message goes to its stdin)`
  }
  if (key === 'message') {
    // 保留原文的空白：從原始參數字串切出 message 之後的部分
    const text = raw.replace(/^\s*set\s+message\s*/, '')
    if (text.trim() === '') {
      return 'Usage: /cache-reminder set message <text>'
    }
    if (!(await saveSetting($, 'message', text))) {
      return NOT_SAVED
    }

    return `message: ${text}`
  }
  if (key === 'soon5m' || key === 'soon1h' || key === 'minContext') {
    const n = Number(values[0])
    if (values.length !== 1 || !Number.isInteger(n) || n < 0) {
      return `Usage: /cache-reminder set ${key} <non-negative integer>`
    }
    if (!(await saveSetting($, key, n))) {
      return NOT_SAVED
    }
    await evaluate($)

    return `${key}: ${n}`
  }
  if (key === 'timeZone') {
    const usage = 'Usage: /cache-reminder set timeZone <IANA time zone, e.g. Asia/Taipei | local>'
    const [name] = values
    if (values.length !== 1 || name === undefined) {
      return usage
    }
    if (name === 'local') {
      if (!(await clearSetting($, 'timeZone'))) {
        return NOT_SAVED
      }
      await evaluate($)

      return 'timeZone: local (this machine\'s time zone)'
    }
    const zone = toTimeZone(name)
    if (zone === undefined) {
      return `Unknown time zone: ${name}\n${usage}`
    }
    if (!(await saveSetting($, 'timeZone', zone))) {
      return NOT_SAVED
    }
    // 立刻用新的時區重畫狀態列
    await evaluate($)

    return `timeZone: ${zone}`
  }

  return USAGE
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    const result = await next(e)
    await $.command.register({
      name: 'cache-reminder',
      description: 'Prompt cache reminders: list every session\'s cache, on|off, test, mute, set',
      argumentHint: '[list|on|off|test|mute|set <key> <value>]',
      immediate: true,
    })
    isInteractive = e.isInteractive
    cwd = e.cwd
    started = true
    if (isInteractive) {
      await guard($, 'session.start', async () => {
        await adopt($)
        await evaluate($)
      })
    }

    return result
  })

  on('turn.start', async ($, e, next) => {
    if (e.agentId === undefined && isInteractive && !retired) {
      await guard($, 'turn.start', async () => {
        await currentSession($)
        turnRunning = true
        muted = false
        // 新回合（使用者回話、排程或背景工作叫醒）：等這回合結束的 classic.Stop 再記
        nextWakeAt = undefined
        backgroundCount = 0
        await saveClock($)
        await evaluate($)
      })
    }

    return next(e)
  })

  on('turn.step', async function* ($, e, next) {
    if (e.agentId !== undefined || !isInteractive || retired) {
      return yield* next(e)
    }
    // 快取壽命從請求「發出」算起：在 next(e) 之前記時間（實際發出只會更晚，提醒偏早是安全側）
    const at = await $.clock.now()
    // 使用者按 Esc 時 generator 會在這裡被收掉：還沒拿到 usage 之前什麼都沒改，不需要清理
    const result = yield* next(e)
    await guard($, 'turn.step', () => onStep($, at, result.usage))

    return result
  })

  on('turn.complete', async ($, e, next) => {
    if (e.agentId === undefined && isInteractive && !retired) {
      await guard($, 'turn.complete', async () => {
        turnRunning = false
        await saveClock($)
        await evaluate($)
      })
    }

    return next(e)
  })

  on('state.set', { plugin: 'cache-reminder', key: 'kept' }, async ($, e, next) => {
    const result = await next(e)
    // 引擎把隨對話保存的值放回來（resume、rewind）。記下它目前的內容，下一次存檔才知道要不要重寫。
    // 啟動時由 session.start 接手；process 內的 /resume 不會有 session.start，所以在這裡接手。
    if (next.origin.plugin === 'engine') {
      keptText = JSON.stringify(e.value)
      if (started && isInteractive && !retired && sessionId === undefined) {
        await guard($, 'kept', async () => {
          await adopt($, e.value)
          await evaluate($)
        })
      }
    }

    return result
  })

  on('classic.Stop', async ($, e, next) => {
    // 主回合結束：記下之後會叫醒這個 session 的排程，以及還在跑的背景工作
    if (e.agent_id === undefined && isInteractive && !retired) {
      await guard($, 'Stop', async () => {
        nextWakeAt = earliestWake(e.session_crons)
        backgroundCount = e.background_tasks?.length ?? 0
        await saveClock($)
        await evaluate($)
      })
    }

    return next(e)
  })

  on('session.state', async ($, e, next) => {
    // 只用來判斷「在等人」；busy／idle 不代表主回合（背景 agent 在跑時也是 busy）。
    // 不因為值相同就略過：evaluate 會以引擎當下的狀態為準，並在有變化時同步 store
    if (isInteractive && !retired) {
      await guard($, 'session.state', async () => {
        waiting = e.status === 'waiting'
        await evaluate($)
      })
    }

    return next(e)
  })

  on('session.compact', async ($, e, next) => {
    const result = await next(e)
    const isSkipped = 'skip' in result && result.skip !== undefined
    if (e.agentId === undefined && e.trigger !== 'precompute' && !isSkipped && !retired) {
      // 對話被壓縮：下一個請求一定重寫快取，舊的到期時間沒有意義
      await guard($, 'session.compact', async () => {
        clearClock()
        await saveClock($)
        await evaluate($)
      })
    }

    return result
  })

  on('classic.PostModelSwitch', async ($, e, next) => {
    if (!retired) {
      // 換 model：快取跟著 model 走，舊的到期時間沒有意義
      await guard($, 'model switch', async () => {
        clearClock()
        await saveClock($)
        await evaluate($)
      })
    }

    return next(e)
  })

  on('session.end', async ($, e, next) => {
    // 先作廢舊工作與 timer、清掉狀態列（/clear 之後不會有新的 session.start），再盡力刪 key
    resetConversation()
    sessionId = undefined
    setStatus($, undefined)
    await enqueue(() => $.store.delete(entryKey(e.sessionId))).catch(err =>
      debug($, `delete ${e.sessionId}: ${String(err)}`),
    )

    return next(e)
  })

  on('command.run', { command: 'cache-reminder' }, async ($, e) => {
    const words = e.args.trim().split(/\s+/).filter(Boolean)
    const [verb = 'list', ...rest] = words

    if (verb === 'list') {
      return { text: await listEntries($) }
    }
    if (verb === 'on' || verb === 'off') {
      if (!(await saveSetting($, 'enabled', verb === 'on'))) {
        return { text: NOT_SAVED }
      }
      await evaluate($)

      return {
        text: `reminders: ${verb} (every session on this machine; others pick it up at their next check)`,
      }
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
      await evaluate($)

      return { text: 'muted: no reminder for this session until your next message' }
    }
    if (verb === 'set') {
      return { text: await runSet($, rest, e.args) }
    }

    return { text: USAGE }
  })
}
