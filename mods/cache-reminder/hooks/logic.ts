// cache-reminder 的純函式：TTL 判斷、顯示狀態、清除規則、文字格式。不碰 `$`，方便單獨測試。

/** 快取的存活時間。 */
export type Ttl = '5m' | '1h'

export const TTL_MS: Record<Ttl, number> = { '5m': 300_000, '1h': 3_600_000 }

/** 一個主對話 step 回報的 usage（`TurnUsage` 中本 mod 用到的欄位）。 */
export type StepUsage = {
  input_tokens: number
  output_tokens: number
  cache_read_input_tokens: number
  cache_creation_input_tokens: number
  ephemeral_5m_input_tokens?: number
  ephemeral_1h_input_tokens?: number
}

/**
 * 從一個 step 的 usage 判斷這次請求之後的快取 TTL。
 * 回傳 `null` 表示這次請求完全沒用到快取（不倒數）。
 *
 * 規則與引擎對 `AgentRequest.cacheTtl` 的定義一致：
 * 同時寫入 5m 和 1h 時取較短的；只讀沒寫時沿用上一次寫入的 TTL；
 * 有寫入但 provider 沒回報 TTL 時當 5m；沒有前例時保守用 5m。
 */
export function decideTtl(usage: StepUsage, previous: Ttl | undefined): Ttl | null {
  const created = usage.cache_creation_input_tokens
  const read = usage.cache_read_input_tokens
  if (created === 0 && read === 0) {
    return null
  }
  if (created > 0) {
    const fiveMin = usage.ephemeral_5m_input_tokens ?? 0
    const oneHour = usage.ephemeral_1h_input_tokens ?? 0
    if (fiveMin > 0) {
      return '5m'
    }
    if (oneHour > 0) {
      return '1h'
    }
    // 有寫入但沒說寫了多久
    return '5m'
  }
  // 只讀沒寫：快取的壽命沿用上一次寫入時給的
  return previous ?? '5m'
}

/** 下一個請求會重送的 context 大小（tokens）。 */
export function contextTokens(usage: StepUsage): number {
  return (
    usage.input_tokens +
    usage.cache_read_input_tokens +
    usage.cache_creation_input_tokens +
    usage.output_tokens
  )
}

/** 存在 `$.store` 的一筆項目：只存事實，顯示狀態由讀的人自己算。 */
export type Entry = {
  sessionId: string
  cwd: string
  /** 最近一次主對話請求的發出時間（毫秒）；沒有快取時鐘時不存在 */
  lastRequestAt?: number
  ttl?: Ttl
  /** 是否輪到使用者（主回合已結束，或有對話框在等人） */
  awaiting: boolean
  muted: boolean
  updatedAt: number
}

export type DisplayState = 'wait' | 'idle' | 'soon' | 'expired' | 'none'

/** 使用者可調的設定（存在 `$.store`，所有 session 共用）。 */
export type Settings = {
  enabled: boolean
  speaker: string[]
  message: string
  /** 5m TTL 時，到期前幾秒進入 soon */
  soon5m: number
  /** 1h TTL 時，到期前幾秒進入 soon */
  soon1h: number
  /** context 小於這個值（tokens）就不提醒 */
  minContext: number
  /** 顯示時刻用的 IANA 時區（例如 Asia/Taipei）；undefined 代表跑 hook 那台機器的本地時區 */
  timeZone: string | undefined
}

export const DEFAULT_SETTINGS: Settings = {
  enabled: true,
  speaker: ['say', '-r', '180'],
  message: '{project} 快取剩 {remaining}{background}',
  soon5m: 60,
  soon1h: 300,
  minContext: 20_000,
  timeZone: undefined,
}

/** 把 store 裡讀到的值整理成設定；型別不對的值改用預設。 */
export function toSettings(raw: Partial<Record<keyof Settings, unknown>>): Settings {
  const num = (v: unknown, fallback: number) =>
    typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : fallback
  const speaker =
    Array.isArray(raw.speaker) &&
    raw.speaker.length > 0 &&
    raw.speaker.every(s => typeof s === 'string' && s !== '')
      ? (raw.speaker as string[])
      : DEFAULT_SETTINGS.speaker

  return {
    enabled: raw.enabled !== false,
    speaker,
    message:
      typeof raw.message === 'string' && raw.message.trim() !== ''
        ? raw.message
        : DEFAULT_SETTINGS.message,
    soon5m: num(raw.soon5m, DEFAULT_SETTINGS.soon5m),
    soon1h: num(raw.soon1h, DEFAULT_SETTINGS.soon1h),
    minContext: num(raw.minContext, DEFAULT_SETTINGS.minContext),
    timeZone: typeof raw.timeZone === 'string' ? toTimeZone(raw.timeZone) : DEFAULT_SETTINGS.timeZone,
  }
}

/**
 * 檢查時區名稱，回傳正式寫法（例如 asia/taipei → Asia/Taipei）；認不得就回傳 undefined。
 * 以執行環境的 Intl 為準，所以接受它認得的 IANA 名稱與 UTC 這類別名。
 */
export function toTimeZone(name: string): string | undefined {
  if (name.trim() === '') {
    return undefined
  }
  try {
    return new Intl.DateTimeFormat('en-US', { timeZone: name.trim() }).resolvedOptions().timeZone
  } catch {
    // 不認得的時區：Intl 丟 RangeError
    return undefined
  }
}

/** 快取何時到期；沒有快取時鐘時回傳 undefined。 */
export function expiresAt(clock: { lastRequestAt?: number; ttl?: Ttl }): number | undefined {
  if (clock.lastRequestAt === undefined || clock.ttl === undefined) {
    return undefined
  }

  return clock.lastRequestAt + TTL_MS[clock.ttl]
}

/** 到期前多久（毫秒）進入 soon。 */
export function soonMs(ttl: Ttl, settings: Pick<Settings, 'soon5m' | 'soon1h'>): number {
  return (ttl === '1h' ? settings.soon1h : settings.soon5m) * 1000
}

/**
 * 推算顯示狀態。running 時一律是 wait，不論快取是否已過期：
 * 避免其他 session 的列表把還在跑的 session 誤判成 expired。
 */
export function displayState(
  entry: Pick<Entry, 'lastRequestAt' | 'ttl' | 'awaiting'>,
  now: number,
  settings: Pick<Settings, 'soon5m' | 'soon1h'>,
): DisplayState {
  if (!entry.awaiting) {
    return 'wait'
  }
  const expires = expiresAt(entry)
  if (expires === undefined || entry.ttl === undefined) {
    return 'none'
  }
  if (now >= expires) {
    return 'expired'
  }
  if (now >= expires - soonMs(entry.ttl, settings)) {
    return 'soon'
  }

  return 'idle'
}

/** 過期後再留多久才從列表移除。 */
export const KEEP_AFTER_EXPIRED_MS = 3_600_000
/** 多久沒更新就當成 session 已經不在（例如 crash）。 */
export const STALE_MS = 2 * 3_600_000

/** 讀列表時要不要順手清掉這筆項目。 */
export function shouldPrune(entry: Entry, now: number): boolean {
  if (now - entry.updatedAt > STALE_MS) {
    return true
  }
  const expires = expiresAt(entry)

  return entry.awaiting && expires !== undefined && expires + KEEP_AFTER_EXPIRED_MS < now
}

/** 把剩餘時間寫成適合唸出來的中文，例如「60 秒」、「5 分鐘」。 */
export function formatRemaining(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000))
  if (seconds < 120) {
    return `${seconds} 秒`
  }

  return `${Math.round(seconds / 60)} 分鐘`
}

/** 各時區的 HH:MM formatter；建立 Intl.DateTimeFormat 不便宜，同一個時區共用一個。 */
const clockFormats = new Map<string, Intl.DateTimeFormat>()

/**
 * 毫秒時間戳記轉成 HH:MM（24 小時制）。
 * 有給 `timeZone` 就用那個時區，否則用跑 hook 那台機器的本地時區（遠端主機常是 UTC）。
 */
export function formatClock(ms: number, timeZone?: string): string {
  const pad = (n: number) => String(n).padStart(2, '0')
  if (timeZone === undefined) {
    const d = new Date(ms)

    return `${pad(d.getHours())}:${pad(d.getMinutes())}`
  }

  let format = clockFormats.get(timeZone)
  if (format === undefined) {
    // hourCycle h23：午夜是 00 而不是 24
    format = new Intl.DateTimeFormat('en-US', { timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
    clockFormats.set(timeZone, format)
  }
  const parts = format.formatToParts(ms)
  const part = (type: 'hour' | 'minute') => Number(parts.find(p => p.type === type)?.value ?? 0)

  return `${pad(part('hour'))}:${pad(part('minute'))}`
}

/**
 * 狀態列的文字：顯示 TTL 與到期時刻而非倒數，只在狀態改變時更新。沒有可顯示的就回傳 undefined。
 * Claude 還在跑（wait）時，快取還沒過期就附上 TTL 與到期時刻（之後沒有新請求的話，到那時失效）；
 * 沒有快取或已經過期就只顯示 wait。
 * 顯示 TTL 是為了讓使用者看出訂閱方案在 session 中途從 1h 掉到 5m（開始動用額外用量）。
 * `cache` 是快取的到期時刻與 TTL；沒有快取時是 undefined。
 * `wakeAt` 是會在到期前叫醒這個 session 的排程時間（有的話附在後面）。
 * `timeZone` 是顯示時刻用的時區（見 {@link formatClock}）。
 */
export function statusText(
  state: DisplayState,
  cache: { expires: number; ttl: Ttl } | undefined,
  now: number,
  wakeAt?: number,
  timeZone?: string,
): string | undefined {
  switch (state) {
    case 'wait':
      return cache === undefined || now >= cache.expires
        ? 'wait'
        : `wait ${cache.ttl} → ${formatClock(cache.expires, timeZone)}`
    case 'idle':
    case 'soon': {
      if (cache === undefined) {
        return undefined
      }
      const wake = wakeAt === undefined ? '' : ` · wake ${formatClock(wakeAt, timeZone)}`

      return `${state} ${cache.ttl} → ${formatClock(cache.expires, timeZone)}${wake}`
    }
    case 'expired':
      return 'expired'
    case 'none':
      return undefined
  }
}

/** 把範本裡的 `{name}` 換成變數值；不認得的變數原樣保留。 */
export function expand(template: string, vars: Readonly<Record<string, string>>): string {
  return template.replace(/\{(\w+)\}/g, (whole, name: string) => vars[name] ?? whole)
}

/**
 * 從 classic.Stop 的 `session_crons` 找出最早的下一次執行時間（毫秒）。
 * `next_fire_at` 不在型別檔裡（2.1.348 實測才有）：沒有或格式不對就回傳 undefined，
 * 呼叫端退回「照樣提醒」。
 */
export function earliestWake(crons: unknown): number | undefined {
  if (!Array.isArray(crons)) {
    return undefined
  }
  let earliest: number | undefined
  for (const cron of crons) {
    const at = (cron as { next_fire_at?: unknown } | null)?.next_fire_at
    if (typeof at === 'number' && Number.isFinite(at) && (earliest === undefined || at < earliest)) {
      earliest = at
    }
  }

  return earliest
}

/**
 * 排程會不會在快取到期前叫醒這個 session（叫醒的回合會延長快取，就不必提醒）。
 * 留一點餘裕：排程在到期前一刻才觸發，請求可能來不及在到期前送出。
 */
export const WAKE_MARGIN_MS = 5_000
/**
 * 排程時間過後多久仍視為「正在叫醒」：排程觸發時，引擎的狀態事件會比 turn.start 先到，
 * 這段空檔不能當成排程已經不在。超過這段時間還沒有新回合（例如排程被取消），就照樣提醒。
 */
export const WAKE_GRACE_MS = 60_000

export function wakesBeforeExpiry(wakeAt: number | undefined, now: number, expires: number): boolean {
  return wakeAt !== undefined && wakeAt + WAKE_GRACE_MS > now && wakeAt <= expires - WAKE_MARGIN_MS
}

/** 隨對話保存、resume 時還原的快取時鐘（契約裡的 `KeptClock`）。 */
export type Kept = {
  sessionId: string
  lastRequestAt?: number
  ttl?: Ttl
  lastTtl?: Ttl
  context?: number
  notifiedFor?: number
  muted?: boolean
}

function finite(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function ttlOf(value: unknown): Ttl | undefined {
  return value === '5m' || value === '1h' ? value : undefined
}

/**
 * 檢查隨對話保存的值能不能用來還原。值存在 transcript 檔裡，檔案可以被改，所以不直接信：
 * 不是這個對話的回傳 undefined；欄位型別不對的丟掉；
 * 時鐘要有請求時間和 TTL，而且請求時間不在未來，否則當成沒有時鐘。
 */
export function toKept(raw: unknown, sessionId: string, now: number): Kept | undefined {
  if (typeof raw !== 'object' || raw === null) {
    return undefined
  }
  const value = raw as Record<string, unknown>
  if (value.sessionId !== sessionId) {
    return undefined
  }
  const lastRequestAt = finite(value.lastRequestAt)
  const ttl = ttlOf(value.ttl)
  const hasClock = lastRequestAt !== undefined && ttl !== undefined && lastRequestAt <= now

  return {
    sessionId,
    lastRequestAt: hasClock ? lastRequestAt : undefined,
    ttl: hasClock ? ttl : undefined,
    lastTtl: ttlOf(value.lastTtl),
    context: finite(value.context),
    notifiedFor: hasClock ? finite(value.notifiedFor) : undefined,
    muted: value.muted === true,
  }
}

/** 路徑的最後一段（資料夾名稱）。 */
export function baseName(path: string): string {
  const parts = path.split(/[\\/]+/).filter(Boolean)

  return parts[parts.length - 1] ?? path
}

/** store 裡每個 session 一個 key。 */
export const ENTRY_PREFIX = 's:'

export function entryKey(sessionId: string): string {
  return `${ENTRY_PREFIX}${sessionId}`
}

/** 檢查 store 裡讀到的值是不是一筆項目。 */
export function isEntry(value: unknown): value is Entry {
  if (typeof value !== 'object' || value === null) {
    return false
  }
  const v = value as Record<string, unknown>

  return (
    typeof v.sessionId === 'string' &&
    typeof v.cwd === 'string' &&
    typeof v.awaiting === 'boolean' &&
    typeof v.updatedAt === 'number' &&
    (v.lastRequestAt === undefined || typeof v.lastRequestAt === 'number') &&
    (v.ttl === undefined || v.ttl === '5m' || v.ttl === '1h')
  )
}

/** `/cache-reminder list` 的一列。 */
export function listRow(entry: Entry, now: number, settings: Settings, isSelf: boolean): string {
  const state = displayState(entry, now, settings)
  const expires = expiresAt(entry)
  // state 欄已經寫明 expired，這裡只放到期時刻
  const when = expires === undefined ? '-' : formatClock(expires, settings.timeZone)
  // 不用 *：Claude Code 會把行首的 * 當成 markdown 項目符號
  const mark = isSelf ? '→' : ' '
  const muted = entry.muted ? ' muted' : ''

  return `${mark} ${entry.sessionId.slice(0, 8)}  ${state.padEnd(7)} ${(entry.ttl ?? '-').padEnd(3)} ${when.padEnd(7)}  ${baseName(entry.cwd)}${muted}`
}
