// haptic-nudge：Claude 需要你的時候，透過 FeelMyMac 的 Local API 讓 trackpad 震動。
//
// FeelMyMac（https://feelmymac.thehighjack.it/developers/）在本機開一個 HTTP API：
//   GET  http://127.0.0.1:59723/v1/status     outputAvailable 為 true 才真的能震
//   POST http://127.0.0.1:59723/v1/sequences  {"steps":[{style,intensity,delayMs},…]}
//   POST /v1/resonance、/v1/tones           持續震動、音調（風格 pulse／buzz／chime／rise）
// 每個 POST 都要帶 `X-FMM-Client: <UUID>`（每個 client 固定一個）。需要付費版、
// 並在 Settings → Lab 打開「Use Local API」。API 沒開時這個 mod 安靜略過，不影響 Claude。
//
// 什麼時候震：
//   attention  Claude 在等你：權限確認、問你問題、計畫／目標提案（依設定每隔一段時間再震）
//   done       Claude 忙了一段時間後停下來，輪到你
// 觸感只有手指放在 trackpad 上才感覺得到，所以等你回應時預設會再震幾次。

import type { EngineInterface, Register } from 'claude-code'

import {
  LIMITS,
  STYLES,
  type Kind,
  type Observed,
  type Settings,
  type Style,
  decide,
  describe,
  effect,
  fallbackFor,
  isStyle,
  parseSecondsOrOff,
  toSettings,
  uuidV4,
} from './logic'

const API = 'http://127.0.0.1:59723'
const CLIENT_NAME = 'Claude Code haptic-nudge'
const TIMEOUT_MS = 2000
const SETTING_KEYS = [
  'enabled',
  'intensity',
  'doneAfter',
  'repeatEvery',
  'repeatTimes',
  'attentionStyle',
  'doneStyle',
] as const

const USAGE = [
  '/haptic                          show settings and whether FeelMyMac can vibrate',
  '/haptic on|off                   turn the vibrations on or off (every session)',
  '/haptic test [attention|done|<style>]  vibrate once now',
  '/haptic style attention|done <style>    pick the style for each (default: attention taps, done knock)',
  '/haptic styles                   list the styles',
  '/haptic intensity <0.1–1>        overall strength (default 0.6)',
  '/haptic done <seconds|off>       vibrate when Claude stops after at least this much work (default 10)',
  '/haptic repeat <seconds|off> [n] while Claude waits on you, vibrate again every N seconds, n times (default 30, 3)',
].join('\n')

// ── 模組狀態（reload 後歸零） ──
let isInteractive = false
let prev: Observed | undefined
/** 這段工作從什麼時候開始（毫秒）；idle 時是 undefined */
let busySince: number | undefined
/** 每次開始或停止重複震動就加一；舊的那一輪看到數字變了就收掉 */
let repeatEpoch = 0
let clientId: string | undefined
let lastError: string | undefined

function debug($: EngineInterface, text: string): void {
  try {
    $.ui.log(`haptic-nudge: ${text}`, { to: 'debug' })
  } catch {
    // 連 log 都失敗就算了：不能讓 hook 因此失敗
  }
}

async function readSettings($: EngineInterface): Promise<Settings> {
  const raw: Record<string, unknown> = {}
  for (const key of SETTING_KEYS) {
    raw[key] = await $.store.get(key)
  }

  return toSettings(raw)
}

/** 每台機器固定一個 client UUID，存在 `$.store`。 */
async function getClientId($: EngineInterface): Promise<string> {
  if (clientId !== undefined) {
    return clientId
  }
  const stored = await $.store.get('clientId')
  if (typeof stored === 'string' && stored !== '') {
    clientId = stored
  } else {
    clientId = uuidV4()
    await $.store.set('clientId', clientId)
  }

  return clientId
}

/** 一個情境用的風格。 */
function styleOf(kind: Kind, settings: Settings): Style {
  return kind === 'attention' ? settings.attentionStyle : settings.doneStyle
}

/** 一次播放的結果：`error` 是失敗原因；`isUnreachable` 表示連不到 API（改用別的風格也沒用）。 */
type Played = { error?: string; isUnreachable: boolean }

/** 用一個風格震一次，不丟例外。 */
async function play($: EngineInterface, style: Style, intensity: number): Promise<Played> {
  try {
    const id = await getClientId($)
    for (const call of effect(style, intensity)) {
      const res = await $.http.fetch(`${API}${call.path}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-FMM-Client': id,
          'X-FMM-Client-Name': CLIENT_NAME,
        },
        body: JSON.stringify(call.body),
        timeoutMs: TIMEOUT_MS,
      })
      if (!res.ok) {
        return { error: `HTTP ${res.status}: ${res.text.slice(0, 200)}`, isUnreachable: false }
      }
      if (call.afterMs > 0) {
        await $.clock.sleep(call.afterMs)
      }
    }

    return { isUnreachable: false }
  } catch (err) {
    return { error: `FeelMyMac Local API unreachable (${String(err).slice(0, 200)})`, isUnreachable: true }
  }
}

/**
 * 用一個風格震一次；Beta 風格（chime、rise）被 API 拒絕時，改用穩定的風格再震，
 * 讓 FeelMyMac 改了或拿掉 tones 時仍然會震。
 *
 * @returns 實際震出的風格（`undefined` 表示沒震），以及失敗原因
 */
async function vibrate(
  $: EngineInterface,
  kind: Kind,
  style: Style,
  intensity: number,
): Promise<{ played?: Style; error?: string }> {
  const first = await play($, style, intensity)
  if (first.error === undefined) {
    lastError = undefined

    return { played: style }
  }
  const fallback = first.isUnreachable ? undefined : fallbackFor(style, kind)
  if (fallback === undefined) {
    lastError = first.error
    debug($, `${style}: ${first.error}`)

    return { error: first.error }
  }
  const second = await play($, fallback, intensity)
  lastError =
    second.error === undefined
      ? `${style} failed (${first.error}); used ${fallback} instead`
      : `${style} failed (${first.error}); ${fallback} failed too (${second.error})`
  debug($, lastError)

  return second.error === undefined ? { played: fallback, error: first.error } : { error: lastError }
}

/** 等你回應：先震一次，之後依設定在背景每隔一段時間再震，直到不再等你。 */
async function startAttention($: EngineInterface, settings: Settings): Promise<void> {
  const epoch = ++repeatEpoch
  await vibrate($, 'attention', settings.attentionStyle, settings.intensity)
  const every = settings.repeatEvery
  if (every === null) {
    return
  }
  void (async () => {
    for (let i = 0; i < settings.repeatTimes; i++) {
      await $.clock.sleep(every * 1000)
      if (epoch !== repeatEpoch) {
        return
      }
      await vibrate($, 'attention', settings.attentionStyle, settings.intensity)
    }
  })().catch(err => debug($, `repeat: ${String(err)}`))
}

function stopAttention(): void {
  repeatEpoch++
}

async function onState($: EngineInterface, next: Observed): Promise<void> {
  const now = await $.clock.now()
  if (next.status === 'idle') {
    // busySince 留到 decide 之後再清
  } else if (busySince === undefined) {
    busySince = now
  }
  const busyMs = busySince === undefined ? undefined : now - busySince
  const settings = await readSettings($)
  const decision = decide(prev, next, busyMs, settings)
  prev = next
  if (next.status === 'idle') {
    busySince = undefined
  }

  if (decision.action === 'attention') {
    await startAttention($, settings)
  } else if (decision.action === 'done') {
    stopAttention()
    await vibrate($, 'done', settings.doneStyle, settings.intensity)
  } else if (decision.action === 'stop') {
    stopAttention()
  }
}

async function apiStatus($: EngineInterface): Promise<string> {
  try {
    const res = await $.http.fetch(`${API}/v1/status`, { timeoutMs: TIMEOUT_MS })
    if (!res.ok) {
      return `FeelMyMac: HTTP ${res.status}`
    }
    const s = JSON.parse(res.text) as { outputAvailable?: boolean; hapticEnabled?: boolean; mode?: string }
    const isReady = s.outputAvailable === true && s.hapticEnabled === true

    return `FeelMyMac: ${isReady ? 'ready' : 'connected, but cannot vibrate now'} (mode ${s.mode ?? '?'}, outputAvailable ${String(s.outputAvailable)}, hapticEnabled ${String(s.hapticEnabled)})`
  } catch {
    return 'FeelMyMac: not reachable. Open the app and turn on Settings → Lab → "Use Local API" (needs a purchased license).'
  }
}

async function save($: EngineInterface, key: string, value: unknown): Promise<string | undefined> {
  try {
    await $.store.set(key, value)

    return undefined
  } catch (err) {
    debug($, `set ${key}: ${String(err)}`)

    return `could not save ${key}; try again`
  }
}

async function runCommand($: EngineInterface, args: string): Promise<string> {
  const [verb = 'status', ...rest] = args.trim().split(/\s+/).filter(Boolean)

  if (verb === 'status') {
    const lines = [describe(await readSettings($)), await apiStatus($)]
    if (lastError !== undefined) {
      lines.push(`last error: ${lastError}`)
    }

    return lines.join('\n')
  }
  if (verb === 'on' || verb === 'off') {
    if (verb === 'off') {
      stopAttention()
    }

    return (await save($, 'enabled', verb === 'on')) ?? `vibrations: ${verb}`
  }
  if (verb === 'test') {
    const settings = await readSettings($)
    const what = rest[0] ?? 'attention'
    let style: Style
    let kind: Kind = 'attention'
    if (what === 'attention' || what === 'done') {
      kind = what
      style = styleOf(what, settings)
    } else if (isStyle(what)) {
      style = what
    } else {
      return `test takes attention, done or a style: ${Object.keys(STYLES).join(', ')}`
    }
    const { played, error } = await vibrate($, kind, style, settings.intensity)
    const label = style === what ? style : `${what} (${style})`
    if (played === undefined) {
      return `failed: ${error ?? 'unknown error'}`
    }

    return played === style ? `vibrated: ${label}` : `${style} failed (${error ?? '?'}); vibrated ${played} instead`
  }
  if (verb === 'styles') {
    return Object.entries(STYLES)
      .map(([name, text]) => `${name.padEnd(7)} ${text}`)
      .join('\n')
  }
  if (verb === 'style') {
    const [kind, name] = rest
    if ((kind !== 'attention' && kind !== 'done') || !isStyle(name)) {
      return `style takes attention or done, then one of: ${Object.keys(STYLES).join(', ')}`
    }
    const key = kind === 'attention' ? 'attentionStyle' : 'doneStyle'

    return (await save($, key, name)) ?? `style: ${kind} ${name} (try it with /haptic test ${kind})`
  }
  if (verb === 'intensity') {
    const n = Number(rest[0])
    if (!(n >= 0.1 && n <= 1)) {
      return 'intensity takes a number from 0.1 to 1'
    }

    return (await save($, 'intensity', n)) ?? `intensity: ${n}`
  }
  if (verb === 'done') {
    const v = parseSecondsOrOff(rest[0], LIMITS.doneAfter)
    if (v === undefined) {
      return `done takes off or seconds (${LIMITS.doneAfter.min}–${LIMITS.doneAfter.max})`
    }

    return (await save($, 'doneAfter', v)) ?? `done: ${v === null ? 'off' : `after ${v}s of work`}`
  }
  if (verb === 'repeat') {
    const v = parseSecondsOrOff(rest[0], LIMITS.repeatEvery)
    if (v === undefined) {
      return `repeat takes off or seconds (${LIMITS.repeatEvery.min}–${LIMITS.repeatEvery.max})`
    }
    const failed = await save($, 'repeatEvery', v)
    if (failed !== undefined) {
      return failed
    }
    if (rest[1] !== undefined) {
      const times = Number(rest[1])
      if (!Number.isInteger(times) || times < LIMITS.repeatTimes.min || times > LIMITS.repeatTimes.max) {
        return `times takes a whole number (${LIMITS.repeatTimes.min}–${LIMITS.repeatTimes.max})`
      }
      const failedTimes = await save($, 'repeatTimes', times)
      if (failedTimes !== undefined) {
        return failedTimes
      }
    }
    const s = await readSettings($)

    return `repeat: ${s.repeatEvery === null ? 'off' : `every ${s.repeatEvery}s, up to ${s.repeatTimes} times`}`
  }

  return USAGE
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    const result = await next(e)
    isInteractive = e.isInteractive
    await $.command.register({
      name: 'haptic',
      description: 'Trackpad vibrations when Claude needs you: status, on|off, test, style, intensity, done, repeat',
      argumentHint: '[status|on|off|test [kind|style]|style <kind> <style>|styles|intensity <n>|done <s|off>|repeat <s|off> [n]]',
      immediate: true,
    })

    return result
  })

  on('session.state', async ($, e, next) => {
    if (isInteractive) {
      try {
        await onState($, { status: e.status, waitingFor: e.waitingFor })
      } catch (err) {
        debug($, `session.state: ${String(err)}`)
      }
    }

    return next(e)
  })

  on('session.end', async ($, e, next) => {
    stopAttention()

    return next(e)
  })

  on('command.run', { command: 'haptic' }, async ($, e) => ({ text: await runCommand($, e.args) }))
}

