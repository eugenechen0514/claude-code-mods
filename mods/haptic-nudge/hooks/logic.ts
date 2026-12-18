// haptic-nudge 的純函式：設定、何時震動、震動的節奏。不碰 `$`，方便單獨測試。

/** session 在做什麼（`session.state` 的 `status`）。 */
export type Status = 'busy' | 'waiting' | 'idle'

/** session 在等什麼（`session.state` 的 `waitingFor`）。 */
export type WaitingFor =
  | 'permission prompt'
  | 'input needed'
  | 'dialog open'
  | 'goal proposal'
  | 'sandbox request'
  | 'worker request'

/** 一次 `session.state` 的觀察。 */
export type Observed = { status: Status; waitingFor?: WaitingFor }

/** 兩種震動：Claude 在等你回應、Claude 做完了。 */
export type Kind = 'attention' | 'done'

/** 使用者可調的設定（存在 `$.store`，所有 session 共用）。 */
export type Settings = {
  enabled: boolean
  /** 整體強度 0–1 */
  intensity: number
  /** Claude 忙了至少幾秒後才在結束時震動；`null` 表示結束時不震動 */
  doneAfter: number | null
  /** 等你回應時，每隔幾秒再震一次；`null` 表示只震一次 */
  repeatEvery: number | null
  /** 最多再震幾次 */
  repeatTimes: number
  /** 等你回應時的風格 */
  attentionStyle: Style
  /** 做完時的風格 */
  doneStyle: Style
  /** Feel My Mac Local API 的位址（不含結尾的 `/`），例如換了 port 或經過 port forward */
  endpoint: string
}

/** Feel My Mac Local API 的預設位址。 */
export const DEFAULT_ENDPOINT = 'http://127.0.0.1:59723'

export const DEFAULT_SETTINGS: Settings = {
  enabled: true,
  intensity: 0.6,
  doneAfter: 10,
  repeatEvery: 30,
  repeatTimes: 3,
  attentionStyle: 'buzz',
  doneStyle: 'taps',
  endpoint: DEFAULT_ENDPOINT,
}

/** 設定值的範圍。 */
export const LIMITS = {
  doneAfter: { min: 0, max: 3600 },
  repeatEvery: { min: 5, max: 3600 },
  repeatTimes: { min: 1, max: 20 },
} as const

/**
 * 需要你動手的等待：權限確認、Claude 問你問題、計畫／目標提案、sandbox 與 worker 的請求。
 * `dialog open` 是你自己打開的對話框（例如 `/config`），不算 Claude 在找你。
 */
const NEEDS_YOU: ReadonlySet<WaitingFor> = new Set<WaitingFor>([
  'permission prompt',
  'input needed',
  'goal proposal',
  'sandbox request',
  'worker request',
])

export function needsYou(o: Observed): boolean {
  return o.status === 'waiting' && o.waitingFor !== undefined && NEEDS_YOU.has(o.waitingFor)
}

/** 從 `$.store` 讀出的原始值整理成設定；不合法的值用預設值。 */
export function toSettings(raw: Record<string, unknown>): Settings {
  const s = { ...DEFAULT_SETTINGS }
  if (typeof raw.enabled === 'boolean') {
    s.enabled = raw.enabled
  }
  if (typeof raw.intensity === 'number' && raw.intensity > 0 && raw.intensity <= 1) {
    s.intensity = raw.intensity
  }
  if (raw.doneAfter === null || inRange(raw.doneAfter, LIMITS.doneAfter)) {
    s.doneAfter = raw.doneAfter as number | null
  }
  if (raw.repeatEvery === null || inRange(raw.repeatEvery, LIMITS.repeatEvery)) {
    s.repeatEvery = raw.repeatEvery as number | null
  }
  if (inRange(raw.repeatTimes, LIMITS.repeatTimes) && Number.isInteger(raw.repeatTimes)) {
    s.repeatTimes = raw.repeatTimes as number
  }
  if (isStyle(raw.attentionStyle)) {
    s.attentionStyle = raw.attentionStyle
  }
  if (isStyle(raw.doneStyle)) {
    s.doneStyle = raw.doneStyle
  }
  const endpoint = parseEndpoint(raw.endpoint)
  if (endpoint !== undefined) {
    s.endpoint = endpoint
  }

  return s
}

/**
 * 把使用者給的位址整理成 API 的 base URL；不合法時回傳 `undefined`。
 *
 * 只收 http／https，可以帶 port 和路徑前綴（例如 reverse proxy 掛在 `/fmm` 底下）；
 * 不收帳號密碼、query 與 fragment。結尾的 `/` 會拿掉，方便直接接上 `/v1/...`。
 */
export function parseEndpoint(v: unknown): string | undefined {
  if (typeof v !== 'string' || v === '' || /\s/.test(v)) {
    return undefined
  }
  let url: URL
  try {
    url = new URL(v)
  } catch {
    return undefined
  }
  const isHttp = url.protocol === 'http:' || url.protocol === 'https:'
  if (!isHttp || url.hostname === '' || url.username !== '' || url.password !== '') {
    return undefined
  }
  if (url.search !== '' || url.hash !== '' || v.includes('?') || v.includes('#')) {
    return undefined
  }

  return `${url.origin}${url.pathname.replace(/\/+$/, '')}`
}

function inRange(v: unknown, r: { min: number; max: number }): boolean {
  return typeof v === 'number' && Number.isFinite(v) && v >= r.min && v <= r.max
}

/** 狀態轉換後該做什麼。 */
export type Decision =
  /** 開始等你：震一次，並依設定重複 */
  | { action: 'attention' }
  /** Claude 做完了：震一次 */
  | { action: 'done' }
  /** 不再等你：停掉重複的震動 */
  | { action: 'stop' }
  | { action: 'none' }

/**
 * 依前後兩次觀察決定動作。
 *
 * - 第一次觀察（`prev` 未知，例如剛 reload）不震動，避免重載時重複提醒。
 * - 進入「需要你」的等待，或等待的對象換了（權限確認之後緊接著另一個問題）：attention。
 * - 從工作中回到 idle，而且這段工作至少 `doneAfter` 秒：done。
 * - 離開「需要你」的等待：stop。
 *
 * @param busyMs 這段工作（從 idle 進入 busy 起算）到現在多久，毫秒
 */
export function decide(
  prev: Observed | undefined,
  next: Observed,
  busyMs: number | undefined,
  settings: Settings,
): Decision {
  if (!settings.enabled) {
    return { action: 'stop' }
  }
  if (prev === undefined) {
    return { action: 'none' }
  }
  if (needsYou(next)) {
    const isNew = !needsYou(prev) || prev.waitingFor !== next.waitingFor

    return isNew ? { action: 'attention' } : { action: 'none' }
  }
  if (
    next.status === 'idle' &&
    prev.status !== 'idle' &&
    settings.doneAfter !== null &&
    busyMs !== undefined &&
    busyMs >= settings.doneAfter * 1000
  ) {
    return { action: 'done' }
  }

  return { action: 'stop' }
}

/** Feel My Mac `POST /v1/sequences` 的一步。 */
export type Step = { style: 'crisp' | 'natural' | 'soft'; intensity: number; delayMs: number }

/** 送給 Feel My Mac 的一個請求，送出後等 `afterMs` 毫秒再送下一個。 */
export type Call = { path: string; body: Record<string, unknown>; afterMs: number }

/** 可選的風格，以及給人看的說明。 */
export const STYLES = {
  taps: 'three quick crisp taps',
  double: 'two natural taps',
  knock: 'a firm tap, then a soft one',
  pulse: 'a short continuous buzz (0.3 s)',
  buzz: 'a long continuous buzz (0.8 s)',
  chime: 'two tones, high then low, like a doorbell (beta)',
  rise: 'two tones, low then high (beta)',
} as const

export type Style = keyof typeof STYLES

export function isStyle(v: unknown): v is Style {
  return typeof v === 'string' && Object.hasOwn(STYLES, v)
}

/** 用到 Feel My Mac Beta 功能（tones）的風格：API 可能改變或移除。 */
const BETA_STYLES: ReadonlySet<Style> = new Set<Style>(['chime', 'rise'])

/**
 * Beta 風格失敗時改用的穩定風格：等你用 `buzz`，做完用 `taps`（兩者的預設）。
 * 不是 Beta 風格時回傳 `undefined`，不改用別的。
 */
export function fallbackFor(style: Style, kind: Kind): Style | undefined {
  if (!BETA_STYLES.has(style)) {
    return undefined
  }

  return kind === 'done' ? 'taps' : 'buzz'
}

/** 一個風格要送的請求；`intensity` 是整體強度 0–1。 */
export function effect(style: Style, intensity: number): Call[] {
  const at = (scale: number): number => Math.round(Math.min(1, intensity * scale) * 100) / 100
  const sequence = (steps: Step[]): Call[] => [{ path: '/v1/sequences', body: { steps }, afterMs: 0 }]
  const timed = (durationMs: number): Call[] => [
    { path: '/v1/resonance', body: { mode: 'timed', intensity: at(1), fineness: 0.5, durationMs }, afterMs: 0 },
  ]
  // 同一個 client 的新音會取代前一個，所以兩個音之間要等前一個播完
  const tones = (first: number, second: number): Call[] => [
    { path: '/v1/tones', body: { frequencyHz: first, intensity: at(0.7), durationMs: 160 }, afterMs: 200 },
    { path: '/v1/tones', body: { frequencyHz: second, intensity: at(0.7), durationMs: 280 }, afterMs: 0 },
  ]

  switch (style) {
    case 'taps':
      return sequence([
        { style: 'crisp', intensity: at(1), delayMs: 0 },
        { style: 'crisp', intensity: at(1), delayMs: 110 },
        { style: 'crisp', intensity: at(1), delayMs: 110 },
      ])
    case 'double':
      return sequence([
        { style: 'natural', intensity: at(1), delayMs: 0 },
        { style: 'natural', intensity: at(1), delayMs: 160 },
      ])
    case 'knock':
      return sequence([
        { style: 'natural', intensity: at(0.9), delayMs: 0 },
        { style: 'soft', intensity: at(0.6), delayMs: 200 },
      ])
    case 'pulse':
      return timed(300)
    case 'buzz':
      return timed(800)
    case 'chime':
      return tones(880, 660)
    case 'rise':
      return tones(523, 784)
  }
}

/** 用 Math.random 產生 UUID v4（mod 裡沒有 crypto）。 */
export function uuidV4(random: () => number = Math.random): string {
  const hex = Array.from({ length: 32 }, () => Math.floor(random() * 16))
  hex[12] = 4
  hex[16] = (hex[16]! & 0x3) | 0x8
  const s = hex.map(n => n.toString(16)).join('')

  return `${s.slice(0, 8)}-${s.slice(8, 12)}-${s.slice(12, 16)}-${s.slice(16, 20)}-${s.slice(20)}`
}

/** 解析「秒數或 off」的參數；不合法時回傳 `undefined`。 */
export function parseSecondsOrOff(
  word: string | undefined,
  r: { min: number; max: number },
): number | null | undefined {
  if (word === 'off') {
    return null
  }
  const n = Number(word)

  return word !== undefined && word !== '' && inRange(n, r) ? n : undefined
}

export function describeEndpoint(endpoint: string): string {
  return `endpoint: ${endpoint}${endpoint === DEFAULT_ENDPOINT ? ' (default)' : ''}`
}

export function describe(s: Settings): string {
  return [
    `enabled: ${s.enabled ? 'on' : 'off'}`,
    `intensity: ${s.intensity}`,
    `done: ${s.doneAfter === null ? 'off' : `after ${s.doneAfter}s of work`}`,
    `repeat: ${s.repeatEvery === null ? 'off' : `every ${s.repeatEvery}s, up to ${s.repeatTimes} times`}`,
    `style: attention ${s.attentionStyle}, done ${s.doneStyle}`,
    describeEndpoint(s.endpoint),
  ].join('\n')
}
