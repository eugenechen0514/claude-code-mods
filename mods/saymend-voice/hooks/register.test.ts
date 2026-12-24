import { expect, mock, test } from 'claude-code/testing'
import type { On } from 'claude-code'

import { createLineReader, isStopPhrase, parseEvent, toSpeech } from './speech'

// ── 純函式 ──

test('toSpeech 拿掉程式碼、表格與 markdown 標記', async () => {
  const answer = [
    '## 結果',
    '',
    '已修好 `parse_event`，詳見 [文件](https://example.com/doc)。',
    '',
    '```ts',
    'const x = 1',
    '```',
    '',
    '| 欄 | 值 |',
    '|---|---|',
    '| a | 1 |',
    '',
    '- **重點**：測試通過',
  ].join('\n')

  expect(toSpeech(answer)).toBe(
    ['結果', '已修好 parse_event，詳見 文件。', '（程式碼略）', '（表格略）', '重點：測試通過'].join(
      '\n',
    ),
  )
})

test('toSpeech 超過上限時在句尾截斷並提示', async () => {
  const spoken = toSpeech('第一句話。第二句話。第三句話。', 12)

  expect(spoken).toBe('第一句話。第二句話。\n後面的內容請看畫面。')
})

test('createLineReader 處理跨塊的行與一塊多行', async () => {
  const read = createLineReader()

  expect(read('{"type":"sta')).toEqual([])
  expect(read('rted"}\n{"type":"final","text":"好"}\n{"ty')).toEqual([
    '{"type":"started"}',
    '{"type":"final","text":"好"}',
  ])
  expect(parseEvent('{"type":"final","text":"好"}')?.text).toBe('好')
  expect(parseEvent('不是 JSON')).toBeUndefined()
  expect(parseEvent('{"v":1}')).toBeUndefined()
})

test('isStopPhrase 只認整句的停止指令', async () => {
  expect(isStopPhrase('停止語音。')).toBe(true)
  expect(isStopPhrase('請 結束對話')).toBe(true)
  expect(isStopPhrase('幫我停止語音辨識的那個 bug')).toBe(false)
})

// ── 掛在引擎上的行為 ──

type World = {
  spoken: string[]
  submitted: { text: string; asUser?: boolean }[]
  /** 每則送進去的 prompt 旁，附給 model 看的 context（沒有就是空陣列） */
  contexts: string[][]
  filled: string[]
  toasts: string[]
  spawned: string[][]
  /** `$.process.run` 被呼叫時的 argv（例如 `saymend cancel`） */
  ran: string[][]
  /** 朗讀被中斷（signal abort）的次數 */
  cutOff: number
  /** status line 依序被設成什麼（undefined＝清掉） */
  statuses: (string | undefined)[]
  /** 交給外部朗讀指令（`/saymend speaker`）的呼叫：argv 與 stdin 的文字 */
  voiced: { argv: string[]; input?: string }[]
  /** 外部朗讀指令的行程被結束的次數 */
  voiceKilled: number
  /** `saymend events` 連線被結束的次數 */
  eventsKilled: number
  /** 交給 `saymend say` 的呼叫：argv 與 stdin 的文字 */
  saymendSaid: { argv: string[]; input?: string }[]
  /** 模擬換到另一個 session：session 內的狀態（$.state）清空，$.store 留著 */
  newSession: () => void
}

/** 測試用的外部朗讀指令（實際使用時是 Saymend 裝到遠端的 `say` client）。 */
const SPEAKER = '/remote/.saymend-remote/bin/say'

/**
 * 代替引擎回答 mod 用到的呼叫。
 * `dictate`：`saymend dictate` 要吐的行與結束碼；`events`：`saymend events` 要吐的行。
 */
function world(
  on: On,
  script: {
    dictate?: { lines: string[]; code: number }
    /** 依序給每一次 `saymend dictate` 用的結果；用完之後回到 `dictate` */
    dictateSequence?: { lines: string[]; code: number }[]
    events?: string[]
    /** events 串流吐完行之後，等到這個 promise 完成才結束（模擬連線持續開著） */
    hold?: Promise<void>
    /** 引擎拒收送出的 prompt 時給的理由 */
    drop?: string
    /** 朗讀要等到這個 promise 完成才唸完（模擬一段還在唸的回覆） */
    speakHold?: Promise<void>
    /** dictate 吐出 `started` 後，等到這個 promise 完成才繼續吐後面的行 */
    dictateHold?: Promise<void>
    /** 外部朗讀指令失敗時寫到 stderr 的話（有給就以結束碼 1 結束） */
    speakerError?: string
    /**
     * `saymend say` 的結果。沒指定＝舊版 Saymend，不認得 `say`（exit 2）：
     * 原本測「引擎的系統語音」的測試因此照舊走 `$.audio.speak`。
     */
    saymendSay?: { code: number; stderr?: string }
    /** `saymend status --json` 的 stdout */
    status?: string
    /**
     * 一開始 `$.store` 裡已經有的設定（例如舊版留下的）。
     * 沒指定 `pin` 時這裡當成關著：多數測試不想要常駐狀態列與一直開著的 events 連線。
     */
    stored?: Record<string, unknown>
    /** 舊版 saymend CLI：不認得 `events --presence`，以用法錯誤（exit 2）結束 */
    oldCli?: boolean
  } = {},
): World {
  const seen: World = {
    spoken: [],
    submitted: [],
    contexts: [],
    filled: [],
    toasts: [],
    spawned: [],
    ran: [],
    cutOff: 0,
    statuses: [],
    voiced: [],
    voiceKilled: 0,
    eventsKilled: 0,
    saymendSaid: [],
    newSession: () => {
      held.clear()
    },
  }
  /** `$.state`：引擎替這個 session 保管的值 */
  const held = new Map<string, { value: unknown; version: number }>()

  mock.store(on, { pin: false, ...script.stored })
  on('state.get', (_, e) => ({ value: held.get(e.key) ?? { value: undefined, version: 0 } }))
  on('state.set', (_, e) => {
    const version = (held.get(e.key)?.version ?? 0) + 1
    held.set(e.key, { value: e.value, version })

    return { value: { isSet: true, version } }
  })
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('command.register', (_, e) => ({ value: { command: e.name } }))
  on('ui.status', (_, e) => {
    seen.statuses.push(e.text)

    return { value: undefined }
  })
  on('ui.toast', (_, e) => {
    seen.toasts.push(e.text)

    return { value: undefined }
  })
  on('audio.speak', async (_, e, next) => {
    seen.spoken.push(e.text)
    next.signal.addEventListener('abort', () => {
      seen.cutOff += 1
    })
    await script.speakHold

    return { value: { via: 'system' as const } }
  })
  on('prompt.submit', (_, e) => {
    seen.submitted.push({
      text: e.text,
      asUser: e.origin.kind === 'plugin' ? e.origin.asUser : undefined,
    })
    seen.contexts.push([...(e.context ?? [])])

    return script.drop === undefined ? { text: e.text } : { drop: script.drop }
  })
  on('prompt.fill', (_, e) => {
    seen.filled.push(e.text)

    return { isFilled: true, text: e.text, cursor: e.text.length }
  })
  on('turn.complete', (_, e) => ({ text: e.answer }))
  on('process.run', (_, e) => {
    seen.ran.push([...e.argv])

    return {
      value: {
        exitCode: 0,
        stdout: e.argv[1] === 'status' ? (script.status ?? '') : '',
        stderr: '',
        isStdoutTruncated: false,
        isStderrTruncated: false,
      },
    }
  })
  on('process.spawn', async function* (_, e, next) {
    seen.spawned.push([...e.argv])
    if (e.argv[0] === SPEAKER) {
      seen.voiced.push({ argv: [...e.argv], input: e.input })
      next.signal.addEventListener('abort', () => {
        seen.voiceKilled += 1
      })
      await script.speakHold
      if (script.speakerError !== undefined) {
        yield { stream: 'stderr' as const, text: `${script.speakerError}\n` }

        return { value: { code: 1, signal: null } }
      }

      return { value: { code: 0, signal: null } }
    }
    if (e.argv[1] === 'say') {
      seen.saymendSaid.push({ argv: [...e.argv], input: e.input })
      next.signal.addEventListener('abort', () => {
        seen.voiceKilled += 1
      })
      const result = script.saymendSay ?? {
        code: 2,
        stderr: 'saymend: 未知指令：say',
      }
      if (result.code === 0) {
        await script.speakHold
      }
      if (result.stderr !== undefined) {
        yield { stream: 'stderr' as const, text: `${result.stderr}\n` }
      }

      return { value: { code: result.code, signal: null } }
    }
    if (e.argv[1] === 'events') {
      next.signal.addEventListener('abort', () => {
        seen.eventsKilled += 1
      })
      if (script.oldCli === true && e.argv.includes('--presence')) {
        yield {
          stream: 'stdout' as const,
          text: '{"v":1,"type":"error","code":"usage","message":"未知選項：--presence"}\n',
        }

        return { value: { code: 2, signal: null } }
      }
      for (const line of script.events ?? []) {
        yield { stream: 'stdout' as const, text: `${line}\n` }
      }
      await script.hold

      return { value: { code: 3, signal: null } }
    }
    if (script.dictateHold !== undefined) {
      yield { stream: 'stdout' as const, text: '{"v":1,"type":"started"}\n' }
      await script.dictateHold
    }
    const result = script.dictateSequence?.shift() ?? script.dictate
    for (const line of result?.lines ?? []) {
      yield { stream: 'stdout' as const, text: `${line}\n` }
    }

    return { value: { code: result?.code ?? 0, signal: null } }
  })

  return seen
}

const TURN = { durationMs: 1, isAborted: false, turnId: 't1', reason: 'answer' } as const

/** 使用者在輸入框打指令時，引擎會帶上的來源與顯示資訊。 */
const TYPED = {
  origin: { kind: 'composer' },
  presentation: { isFullscreen: false, columns: 120 },
} as const

test('read 模式：回覆結束後朗讀整理過的文字，不聆聽', async ($, on) => {
  const clock = mock.clock(on)
  const seen = world(on)

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.command.run({ ...TYPED, command: 'saymend', args: 'read' })
  await $.turn.complete({ ...TURN, answer: '已完成 `build`。' })
  await clock.settle()

  expect(seen.spoken).toEqual(['已完成 build。'])
  expect(seen.spawned.some(argv => argv[1] === 'dictate')).toBe(false)
})

test('off 模式：不朗讀', async ($, on) => {
  const clock = mock.clock(on)
  const seen = world(on)

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.command.run({ ...TYPED, command: 'saymend', args: 'off' })
  await $.turn.complete({ ...TURN, answer: '已完成。' })
  await clock.settle()

  expect(seen.spoken).toEqual([])
})

test('read off、loop off 等於 off：不朗讀也不聆聽', async ($, on) => {
  const clock = mock.clock(on)
  const seen = world(on)

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  for (const args of ['read off', 'loop off']) {
    // 原本就關著：不能反而打開
    const reply = await $.command.run({ ...TYPED, command: 'saymend', args })
    expect(reply.text).toBe('Voice is off for this session.')
    // 原本開著：要真的關掉
    await $.command.run({ ...TYPED, command: 'saymend', args: 'read' })
    await $.command.run({ ...TYPED, command: 'saymend', args })
    const status = await $.command.run({ ...TYPED, command: 'saymend', args: 'status' })
    expect(status.text).toContain('mode: off')
  }
  await $.turn.complete({ ...TURN, answer: '不該唸。' })
  await clock.settle()

  expect(seen.spoken).toEqual([])
  expect(seen.spawned.some(argv => argv[1] === 'dictate')).toBe(false)
})

test('read on、loop on 等於 read、loop；其他參數不改模式', async ($, on) => {
  world(on)

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  const modeAfter = async (args: string) => {
    const reply = await $.command.run({ ...TYPED, command: 'saymend', args })
    const status = await $.command.run({ ...TYPED, command: 'saymend', args: 'status' })

    return { reply: reply.text, mode: /^mode: (\w+)/.exec(status.text ?? '')?.[1] }
  }

  expect((await modeAfter('read on')).mode).toBe('read')
  expect((await modeAfter('loop on')).mode).toBe('loop')
  await $.command.run({ ...TYPED, command: 'saymend', args: 'off' })
  // 打錯字時不要默默打開
  expect(await modeAfter('read of')).toEqual({
    reply: 'read takes on or off; the mode is still off.',
    mode: 'off',
  })
})

test('loop 模式：朗讀後聆聽，聽到的話以使用者身分送出', async ($, on) => {
  const clock = mock.clock(on)
  const seen = world(on, {
    dictate: {
      lines: ['{"v":1,"type":"started"}', '{"v":1,"type":"final","text":"接著跑測試"}'],
      code: 0,
    },
  })

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.command.run({ ...TYPED, command: 'saymend', args: 'loop' })
  await $.turn.complete({ ...TURN, answer: '已完成。' })
  await clock.settle()

  const dictate = seen.spawned.find(argv => argv[1] === 'dictate')
  expect(dictate).toContain('--no-speech-seconds')
  expect(dictate).toContain('--silence-ms')
  expect(seen.submitted).toEqual([{ text: '接著跑測試', asUser: true }])
})

test('loop 模式：說「停止語音」會關掉迴圈而不送出', async ($, on) => {
  const clock = mock.clock(on)
  const seen = world(on, {
    dictate: { lines: ['{"v":1,"type":"final","text":"停止語音。"}'], code: 0 },
  })

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.command.run({ ...TYPED, command: 'saymend', args: 'loop' })
  await $.turn.complete({ ...TURN, answer: '已完成。' })
  await clock.settle()

  expect(seen.submitted).toEqual([])
  const status = await $.command.run({ ...TYPED, command: 'saymend', args: 'status' })
  expect(status.text).toContain('mode: read')
})

test('loop 模式：沒聽到聲音就待命，不送出', async ($, on) => {
  const clock = mock.clock(on)
  const seen = world(on, { dictate: { lines: [], code: 6 } })

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.command.run({ ...TYPED, command: 'saymend', args: 'loop' })
  await $.turn.complete({ ...TURN, answer: '已完成。' })
  await clock.settle()

  expect(seen.submitted).toEqual([])
  expect(seen.toasts.some(text => text.includes('loop is paused'))).toBe(true)
})

test('/listen 說完直接送出；/listen draft 只填進輸入框', async ($, on) => {
  const clock = mock.clock(on)
  const seen = world(on, {
    dictate: { lines: ['{"v":1,"type":"final","text":"幫我看這個錯誤"}'], code: 0 },
  })

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.command.run({ ...TYPED, command: 'listen', args: '' })
  await clock.settle()
  expect(seen.submitted).toEqual([{ text: '幫我看這個錯誤', asUser: true }])
  expect(seen.filled).toEqual([])

  await $.command.run({ ...TYPED, command: 'listen', args: 'draft' })
  await clock.settle()
  expect(seen.filled).toEqual(['幫我看這個錯誤'])
  expect(seen.submitted.length).toBe(1)
})

test('送出被擋下時，文字留在輸入框並提示', async ($, on) => {
  const clock = mock.clock(on)
  const seen = world(on, {
    dictate: { lines: ['{"v":1,"type":"final","text":"幫我看這個錯誤"}'], code: 0 },
    drop: '被擋下',
  })

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.command.run({ ...TYPED, command: 'listen', args: '' })
  await clock.settle()

  expect(seen.filled).toEqual(['幫我看這個錯誤'])
  expect(seen.toasts.some(text => text.includes('Could not send'))).toBe(true)
})

test('Saymend 沒在執行時 /listen 會提示', async ($, on) => {
  const clock = mock.clock(on)
  const seen = world(on, {
    dictate: { lines: ['{"v":1,"type":"error","code":"not_running","message":"app 未執行"}'], code: 3 },
  })

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.command.run({ ...TYPED, command: 'listen', args: '' })
  await clock.settle()

  expect(seen.toasts).toEqual(['Saymend is not running'])
  expect(seen.filled).toEqual([])
})

test('使用者正在用熱鍵聽寫時，回覆結束不朗讀', async ($, on) => {
  const clock = mock.clock(on)
  let release = (): void => undefined
  const hold = new Promise<void>(resolve => {
    release = resolve
  })
  const seen = world(on, {
    events: ['{"v":1,"type":"state","state":"recording","source":"hotkey"}'],
    hold,
  })

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.command.run({ ...TYPED, command: 'saymend', args: 'read' })
  await clock.settle()
  await $.turn.complete({ ...TURN, answer: '已完成。' })
  await clock.settle()

  expect(seen.spawned.some(argv => argv[1] === 'events')).toBe(true)
  expect(seen.spoken).toEqual([])
  release()
})

// ── 邊唸邊聽 ──

/** 一個由測試決定何時完成的 promise。 */
function gate(): { promise: Promise<void>; open: () => void } {
  let open = (): void => undefined
  const promise = new Promise<void>(resolve => {
    open = resolve
  })

  return { promise, open }
}

test('邊唸邊聽：朗讀時就開麥，聽到開口即切掉朗讀並送出', async ($, on) => {
  const clock = mock.clock(on)
  const speech = gate()
  const seen = world(on, {
    speakHold: speech.promise,
    saymendSay: { code: 0 },
    dictate: {
      lines: [
        '{"v":1,"type":"started"}',
        '{"v":1,"type":"partial","text":"等一下"}',
        '{"v":1,"type":"final","text":"等一下，先跑測試"}',
      ],
      code: 0,
    },
  })

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.command.run({ ...TYPED, command: 'saymend', args: 'bargein on' })
  await $.command.run({ ...TYPED, command: 'saymend', args: 'loop' })
  await $.turn.complete({ ...TURN, answer: '這是一段很長的回覆。' })
  await clock.settle()

  const dictate = seen.spawned.find(argv => argv[1] === 'dictate')
  // 待命時間改由 mod 從朗讀結束後起算，不交給 CLI 從開麥起算
  expect(dictate?.includes('--no-speech-seconds')).toBe(false)
  expect(seen.saymendSaid.map(call => call.input)).toEqual(['這是一段很長的回覆。'])
  expect(seen.voiceKilled).toBe(1)
  expect(seen.spoken).toEqual([])
  expect(seen.submitted).toEqual([{ text: '等一下，先跑測試', asUser: true }])
  speech.open()
})

test('邊唸邊聽：朗讀唸完後一直沒人開口，就取消聽寫並待命', async ($, on) => {
  const clock = mock.clock(on)
  const mic = gate()
  const seen = world(on, { dictateHold: mic.promise, dictate: { lines: [], code: 5 } })

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.command.run({ ...TYPED, command: 'saymend', args: 'bargein on' })
  await $.command.run({ ...TYPED, command: 'saymend', args: 'loop' })
  await $.turn.complete({ ...TURN, answer: '已完成。' })
  await clock.settle()

  // 朗讀已唸完、麥克風還開著：還沒到待命時間，不該取消
  await clock.advance(9000)
  expect(seen.ran.some(argv => argv[1] === 'cancel')).toBe(false)

  await clock.advance(2000)
  expect(seen.ran.some(argv => argv[1] === 'cancel')).toBe(true)
  expect(seen.toasts.some(text => text.includes('loop is paused'))).toBe(true)
  expect(seen.submitted).toEqual([])
  mic.open()
})

test('邊唸邊聽關閉時（預設）：迴圈照舊等唸完才開麥', async ($, on) => {
  const clock = mock.clock(on)
  const speech = gate()
  const seen = world(on, {
    speakHold: speech.promise,
    dictate: { lines: ['{"v":1,"type":"final","text":"好"}'], code: 0 },
  })

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.command.run({ ...TYPED, command: 'saymend', args: 'bargein off' })
  await $.command.run({ ...TYPED, command: 'saymend', args: 'loop' })
  await $.turn.complete({ ...TURN, answer: '已完成。' })
  await clock.settle()
  expect(seen.spawned.some(argv => argv[1] === 'dictate')).toBe(false)

  speech.open()
  await clock.settle()
  expect(seen.submitted).toEqual([{ text: '好', asUser: true }])
})

// ── 可調的停頓時間與單段上限 ──

test('/saymend silence 與 limit 會改變交給 CLI 的參數，超出範圍則拒絕', async ($, on) => {
  const clock = mock.clock(on)
  const seen = world(on, {
    dictate: { lines: ['{"v":1,"type":"final","text":"好"}'], code: 0 },
  })
  const flag = (argv: string[] | undefined, name: string): string | undefined =>
    argv === undefined ? undefined : argv[argv.indexOf(name) + 1]

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.command.run({ ...TYPED, command: 'saymend', args: 'bargein off' })
  await $.command.run({ ...TYPED, command: 'saymend', args: 'silence 3' })
  await $.command.run({ ...TYPED, command: 'saymend', args: 'limit 300' })
  await $.command.run({ ...TYPED, command: 'listen', args: '' })
  await clock.settle()

  const first = seen.spawned.find(argv => argv[1] === 'dictate')
  expect(flag(first, '--silence-ms')).toBe('3000')
  expect(flag(first, '--max-seconds')).toBe('300')

  // 超出範圍或不是數字：回報範圍，設定維持原值
  const tooShort = await $.command.run({ ...TYPED, command: 'saymend', args: 'silence 0.1' })
  expect(tooShort.text).toContain('between 0.5 and 10 seconds')
  const notNumber = await $.command.run({ ...TYPED, command: 'saymend', args: 'limit 很久' })
  expect(notNumber.text).toContain('between 10 and 3600 seconds')
  const status = await $.command.run({ ...TYPED, command: 'saymend', args: 'status' })
  expect(status.text).toContain('silence: 3s')
  expect(status.text).toContain('limit: 300s')

  // 還原成預設值，避免影響同一個模組狀態下的其他測試
  await $.command.run({ ...TYPED, command: 'saymend', args: 'silence 1.5' })
  await $.command.run({ ...TYPED, command: 'saymend', args: 'limit 120' })
})

// ── status line ──

test('status line 只在做事時顯示：待命時清掉，熱鍵聽寫時顯示提示', async ($, on) => {
  const clock = mock.clock(on)
  const hotkey = gate()
  const seen = world(on, {
    events: ['{"v":1,"type":"state","state":"recording","source":"hotkey"}'],
    hold: hotkey.promise,
    dictate: { lines: ['{"v":1,"type":"final","text":"好"}'], code: 0 },
  })

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.command.run({ ...TYPED, command: 'saymend', args: 'loop' })
  await clock.settle()
  // 使用者按著 Saymend 熱鍵說話：顯示的是熱鍵聽寫，不是常駐的模式提示
  expect(seen.statuses.at(-1)).toBe('hotkey dictation…')

  // 熱鍵聽寫結束（事件串流斷開）→ 迴圈模式還開著，但待命時不留任何一行
  hotkey.open()
  await clock.settle()
  expect(seen.statuses.at(-1)).toBeUndefined()

  // /listen 期間顯示聆聽中，結束後再清掉
  await $.command.run({ ...TYPED, command: 'listen', args: '' })
  await clock.settle()
  expect(seen.statuses.some(text => text?.startsWith('listening…'))).toBe(true)
  expect(seen.statuses.at(-1)).toBeUndefined()
  expect(seen.statuses.some(text => text?.includes('loop'))).toBe(false)
})

// ── 潤飾 ──

test('/saymend polish on 之後聽寫會帶 --polish，off 則不帶', async ($, on) => {
  const clock = mock.clock(on)
  const seen = world(on, {
    dictate: { lines: ['{"v":1,"type":"final","text":"好"}'], code: 0 },
  })

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.command.run({ ...TYPED, command: 'saymend', args: 'polish on' })
  await $.command.run({ ...TYPED, command: 'listen', args: '' })
  await clock.settle()
  expect(seen.spawned.filter(argv => argv[1] === 'dictate').at(-1)).toContain('--polish')

  await $.command.run({ ...TYPED, command: 'saymend', args: 'polish off' })
  await $.command.run({ ...TYPED, command: 'listen', args: '' })
  await clock.settle()
  expect(seen.spawned.filter(argv => argv[1] === 'dictate').at(-1)?.includes('--polish')).toBe(
    false,
  )
})

test('朗讀開著時，送出的 prompt 會附上「不要自行發聲」的說明；off 與斜線指令不附', async ($, on) => {
  const clock = mock.clock(on)
  const seen = world(on)

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.command.run({ ...TYPED, command: 'saymend', args: 'read' })
  await $.prompt.submit({ text: '幫我跑測試', wait: false, origin: { kind: 'composer' } })
  await $.command.run({ ...TYPED, command: 'saymend', args: 'off' })
  await $.prompt.submit({ text: '再跑一次', wait: false, origin: { kind: 'composer' } })
  await clock.settle()

  expect(seen.contexts).toHaveLength(2)
  expect(seen.contexts[0]).toHaveLength(1)
  expect(seen.contexts[0]?.[0]).toContain('不要自行執行 `say`')
  // 聲音不一定是系統語音（預設由 Saymend 依「設定 › 朗讀」朗讀），說明裡不寫死
  expect(seen.contexts[0]?.[0]).not.toContain('系統語音')
  expect(seen.contexts[1]).toEqual([])
})

test('/saymend 不帶參數與 /saymend listen 都等同 /listen；listen draft 只填進輸入框', async ($, on) => {
  const clock = mock.clock(on)
  const seen = world(on, {
    dictate: { lines: ['{"v":1,"type":"final","text":"幫我看這個錯誤"}'], code: 0 },
  })

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.command.run({ ...TYPED, command: 'saymend', args: '' })
  await clock.settle()
  expect(seen.submitted).toEqual([{ text: '幫我看這個錯誤', asUser: true }])

  await $.command.run({ ...TYPED, command: 'saymend', args: 'listen' })
  await clock.settle()
  expect(seen.submitted.length).toBe(2)
  expect(seen.filled).toEqual([])

  await $.command.run({ ...TYPED, command: 'saymend', args: 'listen draft' })
  await clock.settle()
  expect(seen.filled).toEqual(['幫我看這個錯誤'])
  expect(seen.submitted.length).toBe(2)

  const status = await $.command.run({ ...TYPED, command: 'saymend', args: 'status' })
  expect(status.text).toContain('mode: off')
})

test('邊唸邊聽：朗讀還沒唸完聽寫就空手結束時，重開一段繼續聽，不待命', async ($, on) => {
  const clock = mock.clock(on)
  const speech = gate()
  const seen = world(on, {
    speakHold: speech.promise,
    dictateSequence: [
      // 第一段：環境聲音被當成開口，接著靜音就定稿，結果是空的
      { lines: ['{"v":1,"type":"error","code":"empty_result","message":"辨識結果為空"}'], code: 6 },
      { lines: ['{"v":1,"type":"final","text":"等一下"}'], code: 0 },
    ],
  })

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.command.run({ ...TYPED, command: 'saymend', args: 'bargein on' })
  await $.command.run({ ...TYPED, command: 'saymend', args: 'loop' })
  await $.turn.complete({ ...TURN, answer: '這是一段很長的回覆。' })
  await clock.settle()

  expect(seen.spawned.filter(argv => argv[1] === 'dictate')).toHaveLength(2)
  expect(seen.toasts.some(text => text.includes('loop is paused'))).toBe(false)
  expect(seen.cutOff).toBe(1)
  expect(seen.submitted).toEqual([{ text: '等一下', asUser: true }])
  speech.open()
})

test('邊唸邊聽：朗讀唸完之後聽寫才空手結束，照舊待命不重開', async ($, on) => {
  const clock = mock.clock(on)
  const mic = gate()
  const seen = world(on, { dictateHold: mic.promise, dictate: { lines: [], code: 6 } })

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.command.run({ ...TYPED, command: 'saymend', args: 'bargein on' })
  await $.command.run({ ...TYPED, command: 'saymend', args: 'loop' })
  await $.turn.complete({ ...TURN, answer: '已完成。' })
  await clock.settle()
  mic.open()
  await clock.settle()

  expect(seen.spawned.filter(argv => argv[1] === 'dictate')).toHaveLength(1)
  expect(seen.toasts.some(text => text.includes('loop is paused'))).toBe(true)
})

test('/saymend pin on：待命時也顯示 Saymend 狀態與語音模式；off 時清掉', async ($, on) => {
  const clock = mock.clock(on)
  const stream = gate()
  const seen = world(on, {
    events: ['{"v":1,"type":"state","state":"idle","source":null}'],
    hold: stream.promise,
  })

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  // 語音模式關著：常駐也只顯示 off，不為了狀態列連 Saymend
  const reply = await $.command.run({ ...TYPED, command: 'saymend', args: 'pin on' })
  await clock.settle()
  expect(reply.text).toContain('pin: on')
  expect(seen.spawned.some(argv => argv[1] === 'events')).toBe(false)
  expect(seen.statuses.at(-1)).toBe('off')

  await $.command.run({ ...TYPED, command: 'saymend', args: 'read' })
  await clock.settle()
  expect(seen.statuses.at(-1)).toBe('idle｜read')

  await $.command.run({ ...TYPED, command: 'saymend', args: 'pin off' })
  await clock.settle()
  expect(seen.statuses.at(-1)).toBeUndefined()
  stream.open()
})

test('/saymend pin on：Saymend 連不上時顯示未連線', async ($, on) => {
  const clock = mock.clock(on)
  const seen = world(on)

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.command.run({ ...TYPED, command: 'saymend', args: 'pin on' })
  await $.command.run({ ...TYPED, command: 'saymend', args: 'read' })
  await clock.settle()

  expect(seen.statuses.at(-1)).toBe('offline｜read')
  await $.command.run({ ...TYPED, command: 'saymend', args: 'off' })
})


// ── 遠端使用：朗讀交給外部指令、橋接連不上 ──

test('/saymend speaker：朗讀改交給外部指令（文字走 stdin、帶語音），不用這台機器的系統語音', async ($, on) => {
  const clock = mock.clock(on)
  const seen = world(on)

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  const reply = await $.command.run({ ...TYPED, command: 'saymend', args: `speaker ${SPEAKER}` })
  expect(reply.text).toContain(SPEAKER)
  await $.command.run({ ...TYPED, command: 'saymend', args: 'voice Meijia' })
  await $.command.run({ ...TYPED, command: 'saymend', args: 'read' })
  await $.turn.complete({ ...TURN, answer: '已完成 `build`。' })
  await clock.settle()

  expect(seen.voiced).toEqual([{ argv: [SPEAKER, '-v', 'Meijia'], input: '已完成 build。' }])
  expect(seen.spoken).toEqual([])
  const status = await $.command.run({ ...TYPED, command: 'saymend', args: 'status' })
  expect(status.text).toContain(`speaker: ${SPEAKER}`)

  // 沒指定語音時不帶 -v；還原成 default 之後回到系統語音
  await $.command.run({ ...TYPED, command: 'saymend', args: 'voice default' })
  await $.turn.complete({ ...TURN, answer: '第二則。' })
  await clock.settle()
  expect(seen.voiced.at(-1)).toEqual({ argv: [SPEAKER], input: '第二則。' })

  await $.command.run({ ...TYPED, command: 'saymend', args: 'speaker default' })
  await $.turn.complete({ ...TURN, answer: '第三則。' })
  await clock.settle()
  expect(seen.voiced).toHaveLength(2)
  expect(seen.spoken).toEqual(['第三則。'])
  await $.command.run({ ...TYPED, command: 'saymend', args: 'off' })
})

test('外部朗讀指令：送出新的 prompt 會結束它；指令失敗則提示 stderr 的原因', async ($, on) => {
  const clock = mock.clock(on)
  const speech = gate()
  const seen = world(on, { speakHold: speech.promise, speakerError: 'say: 連不上 Mac' })

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.command.run({ ...TYPED, command: 'saymend', args: `speaker ${SPEAKER}` })
  await $.command.run({ ...TYPED, command: 'saymend', args: 'read' })

  // 還在唸的時候使用者送出新的 prompt：行程被結束，不算失敗
  await $.turn.complete({ ...TURN, answer: '這是一段很長的回覆。' })
  await clock.settle()
  await $.prompt.submit({ text: '先停一下', wait: false, origin: { kind: 'composer' } })
  await clock.settle()
  expect(seen.voiceKilled).toBe(1)
  expect(seen.toasts).toEqual([])

  // 指令自己失敗（例如橋接斷線）：提示原因
  speech.open()
  await clock.settle()
  await $.turn.complete({ ...TURN, answer: '第二則。' })
  await clock.settle()
  expect(seen.toasts).toEqual(['Reading aloud failed: say: 連不上 Mac'])

  await $.command.run({ ...TYPED, command: 'saymend', args: 'speaker default' })
  await $.command.run({ ...TYPED, command: 'saymend', args: 'off' })
})

test('遠端 client 連不上 Mac 時，/listen 與 /saymend status 顯示橋接的原因而不是「Saymend 沒有在執行」', async ($, on) => {
  const clock = mock.clock(on)
  const reason = '連不上 Mac：Saymend 的遠端連線沒有開著，或 SSH 連線中斷'
  const seen = world(on, {
    dictate: {
      lines: [JSON.stringify({ v: 1, type: 'error', code: 'unreachable', message: reason })],
      code: 3,
    },
    status: `${JSON.stringify({ v: 1, app: 'not_running', message: reason })}\n`,
  })

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.command.run({ ...TYPED, command: 'listen', args: '' })
  await clock.settle()
  expect(seen.toasts).toEqual([reason])

  const status = await $.command.run({ ...TYPED, command: 'saymend', args: 'status' })
  expect(status.text).toContain(`Saymend: ${reason}`)
})

// ── 模式只在當下的 session 有效 ──

const START = { cwd: '/', surface: 'terminal', isInteractive: true } as const

test('模式只在當下的 session 有效：另一個 session 從 off 開始，同一個 session reload 後還在', async ($, on) => {
  const clock = mock.clock(on)
  const seen = world(on)

  await $.session.start(START)
  const reply = await $.command.run({ ...TYPED, command: 'saymend', args: 'read' })
  expect(reply.text).toContain('This session')
  await $.turn.complete({ ...TURN, answer: '第一則。' })
  await clock.settle()
  expect(seen.spoken).toEqual(['第一則。'])

  // 同一個 session 裡 mod 被 reload（例如更新後 /reload-plugins）：模式還在
  await $.session.start(START)
  await $.turn.complete({ ...TURN, answer: '第二則。' })
  await clock.settle()
  expect(seen.spoken).toEqual(['第一則。', '第二則。'])

  // 另一個 session：不會因為別的 session 開過朗讀就跟著唸
  seen.newSession()
  await $.session.start(START)
  await $.turn.complete({ ...TURN, answer: '第三則。' })
  await clock.settle()
  expect(seen.spoken).toEqual(['第一則。', '第二則。'])
  const status = await $.command.run({ ...TYPED, command: 'saymend', args: 'status' })
  expect(status.text).toContain('mode: off')
})

test('/saymend autoread on：每個新 session 從 read 開始，個別 session 仍可關掉；off 則回到從 off 開始', async ($, on) => {
  const clock = mock.clock(on)
  const seen = world(on)

  await $.session.start(START)
  const reply = await $.command.run({ ...TYPED, command: 'saymend', args: 'autoread on' })
  expect(reply.text).toContain('autoread: on')
  // 開的當下這個 session 也開始朗讀
  await $.turn.complete({ ...TURN, answer: '第一則。' })
  await clock.settle()
  expect(seen.spoken).toEqual(['第一則。'])

  // 這個 session 自己關掉：只影響這個 session
  await $.command.run({ ...TYPED, command: 'saymend', args: 'off' })
  await $.turn.complete({ ...TURN, answer: '不該唸。' })
  await clock.settle()
  expect(seen.spoken).toEqual(['第一則。'])

  // 新的 session 仍然從 read 開始
  seen.newSession()
  await $.session.start(START)
  await $.turn.complete({ ...TURN, answer: '第二則。' })
  await clock.settle()
  expect(seen.spoken).toEqual(['第一則。', '第二則。'])

  // 關掉選項：這個 session 的模式不變，之後的新 session 從 off 開始
  await $.command.run({ ...TYPED, command: 'saymend', args: 'autoread off' })
  const now = await $.command.run({ ...TYPED, command: 'saymend', args: 'status' })
  expect(now.text).toContain('mode: read')
  expect(now.text).toContain('autoread: off')
  seen.newSession()
  await $.session.start(START)
  const later = await $.command.run({ ...TYPED, command: 'saymend', args: 'status' })
  expect(later.text).toContain('mode: off')
})

test('新 session 的起始模式不會是 loop；舊版存在 store 的模式不再生效', async ($, on) => {
  const clock = mock.clock(on)
  // 舊版把模式存在 store：開一次，所有 session 都跟著開
  const seen = world(on, { stored: { mode: 'loop' } })

  await $.session.start(START)
  await $.turn.complete({ ...TURN, answer: '不該唸。' })
  await clock.settle()
  expect(seen.spoken).toEqual([])
  expect(seen.spawned.some(argv => argv[1] === 'dictate')).toBe(false)

  // autoread 開著時，在某個 session 開過 loop 也不會讓新 session 自動開麥
  await $.command.run({ ...TYPED, command: 'saymend', args: 'autoread on' })
  await $.command.run({ ...TYPED, command: 'saymend', args: 'loop' })
  seen.newSession()
  await $.session.start(START)
  const status = await $.command.run({ ...TYPED, command: 'saymend', args: 'status' })
  expect(status.text).toContain('mode: read')
})

// ── 常駐狀態列預設開、開著 loop 的 session 數 ──

test('常駐狀態列預設開；語音模式關著時只顯示 off，不連 Saymend（互動與非互動的 session 都一樣）', async ($, on) => {
  const clock = mock.clock(on)
  const stream = gate()
  const seen = world(on, {
    stored: { pin: undefined },
    events: ['{"v":1,"type":"state","state":"idle","source":null}'],
    hold: stream.promise,
  })

  await $.session.start({ ...START, isInteractive: false })
  await clock.settle()
  expect(seen.spawned.some(argv => argv[1] === 'events')).toBe(false)

  seen.newSession()
  await $.session.start(START)
  await clock.settle()
  // 遠端常同時開著很多 session：沒開語音的不該各占一條 events 連線
  expect(seen.spawned.some(argv => argv[1] === 'events')).toBe(false)
  expect(seen.statuses.at(-1)).toBe('off')

  // 關掉之後只在做事時顯示
  await $.command.run({ ...TYPED, command: 'saymend', args: 'pin off' })
  expect(seen.statuses.at(-1)).toBeUndefined()
  stream.open()
})

test('語音模式關掉就結束 events 連線，之後也不再重連；再打開才重新監看', async ($, on) => {
  const clock = mock.clock(on)
  const stream = gate()
  const seen = world(on, {
    stored: { pin: true },
    events: ['{"v":1,"type":"state","state":"idle","source":null}'],
    hold: stream.promise,
  })
  const eventStreams = (): string[][] => seen.spawned.filter(argv => argv[1] === 'events')

  await $.session.start(START)
  await $.command.run({ ...TYPED, command: 'saymend', args: 'read' })
  await clock.settle()
  expect(eventStreams()).toHaveLength(1)
  expect(seen.statuses.at(-1)).toBe('idle｜read')

  await $.command.run({ ...TYPED, command: 'saymend', args: 'off' })
  await clock.settle()
  expect(seen.eventsKilled).toBe(1)
  expect(seen.statuses.at(-1)).toBe('off')
  // 連線結束後也不排重試
  stream.open()
  await clock.settle()
  await clock.advance(120_000)
  expect(eventStreams()).toHaveLength(1)

  await $.command.run({ ...TYPED, command: 'saymend', args: 'read' })
  await clock.settle()
  expect(eventStreams()).toHaveLength(2)
  await $.command.run({ ...TYPED, command: 'saymend', args: 'off' })
})

test('開著 loop 的 session 向 Saymend 宣告 presence；狀態列顯示共有幾個，關掉 loop 就不再宣告', async ($, on) => {
  const clock = mock.clock(on)
  const stream = gate()
  const seen = world(on, {
    stored: { pin: true },
    // Saymend 回報：連同這個 session，共有 2 個開著 loop
    events: ['{"v":1,"type":"state","state":"idle","source":null,"presence":{"loop":2}}'],
    hold: stream.promise,
    dictate: { lines: [], code: 6 },
  })
  const eventStreams = (): string[][] => seen.spawned.filter(argv => argv[1] === 'events')

  await $.session.start(START)
  await $.command.run({ ...TYPED, command: 'saymend', args: 'read' })
  await clock.settle()
  expect(eventStreams().at(-1)).toEqual(['saymend', 'events', '--json'])
  // 這個 session 沒開 loop：那 2 個都是別人
  expect(seen.statuses.at(-1)).toBe('idle｜read｜2 other sessions in loop')

  const reply = await $.command.run({ ...TYPED, command: 'saymend', args: 'loop' })
  await clock.settle()
  expect(reply.text).toContain('2 other sessions also have loop on')
  expect(eventStreams().at(-1)).toEqual(['saymend', 'events', '--json', '--presence', 'loop'])
  // 開了 loop 之後自己也算在裡面
  expect(seen.statuses.at(-1)).toBe('idle｜loop｜2 sessions in loop')

  await $.command.run({ ...TYPED, command: 'saymend', args: 'read' })
  await clock.settle()
  expect(eventStreams().at(-1)).toEqual(['saymend', 'events', '--json'])
  stream.open()
})

test('只有自己開著 loop 時不顯示數量，開 loop 也不提醒', async ($, on) => {
  const clock = mock.clock(on)
  const stream = gate()
  const seen = world(on, {
    stored: { pin: true },
    events: ['{"v":1,"type":"state","state":"idle","source":null,"presence":{}}'],
    hold: stream.promise,
    status: '{"v":1,"app":"running","state":"idle","source":null,"modelReady":true,"presence":{}}\n',
  })

  await $.session.start(START)
  await clock.settle()
  const reply = await $.command.run({ ...TYPED, command: 'saymend', args: 'loop' })
  await clock.settle()

  expect((reply.text ?? '').includes('Warning')).toBe(false)
  expect(seen.statuses.at(-1)).toBe('idle｜loop')
  const status = await $.command.run({ ...TYPED, command: 'saymend', args: 'status' })
  expect(status.text).toContain('sessions in loop: 0')
  await $.command.run({ ...TYPED, command: 'saymend', args: 'off' })
  stream.open()
})

test('舊版 Saymend 不認得 --presence：自動退回不帶參數，照常監看，也不顯示數量', async ($, on) => {
  const clock = mock.clock(on)
  const stream = gate()
  const seen = world(on, {
    stored: { pin: true },
    oldCli: true,
    events: ['{"v":1,"type":"state","state":"idle","source":null}'],
    hold: stream.promise,
    status: '{"v":1,"app":"running","state":"idle","source":null,"modelReady":true}\n',
  })
  const eventStreams = (): string[][] => seen.spawned.filter(argv => argv[1] === 'events')

  await $.session.start(START)
  // 換一支 CLI 之後能力要重新試（同一個檔案裡前面的測試可能已經試過）
  await $.command.run({ ...TYPED, command: 'saymend', args: 'bin default' })
  await $.command.run({ ...TYPED, command: 'saymend', args: 'loop' })
  await clock.settle()

  expect(eventStreams().some(argv => argv.includes('--presence'))).toBe(true)
  expect(eventStreams().at(-1)).toEqual(['saymend', 'events', '--json'])
  expect(seen.statuses.at(-1)).toBe('idle｜loop')
  expect(seen.toasts).toEqual([])
  const status = await $.command.run({ ...TYPED, command: 'saymend', args: 'status' })
  expect(status.text).toContain('sessions in loop: unknown')

  await $.command.run({ ...TYPED, command: 'saymend', args: 'off' })
  // 還原：讓後面的測試重新試 presence
  await $.command.run({ ...TYPED, command: 'saymend', args: 'bin default' })
  stream.open()
})

test('不認得的子指令會列出說明：每個指令各一行，分成聽寫、語音模式、控制、設定四組', async ($, on) => {
  world(on)

  await $.session.start(START)
  const help = await $.command.run({ ...TYPED, command: 'saymend', args: 'help' })
  const lines = (help.text ?? '').split('\n')

  expect(lines.filter(line => !line.startsWith('  '))).toEqual([
    'Dictation',
    'Voice mode (pick one; this session only)',
    'Control',
    'Settings (shared by every session on this machine)',
  ])
  // off、read、loop、cancel、status 各自有一行說明，不擠在同一行
  for (const verb of ['off', 'read', 'loop', 'cancel', 'status']) {
    expect(lines.filter(line => line.startsWith(`  /saymend ${verb} `))).toHaveLength(1)
  }
})

// ── 改名：speak→read、autospeak→autoread、pause→silence、max→limit ──

test('舊名稱存的設定會搬到新名稱；舊指令不再接受，改列出說明', async ($, on) => {
  const clock = mock.clock(on)
  const seen = world(on, { stored: { autoSpeak: true, pauseMs: 3000, maxSeconds: 300 } })

  await $.session.start(START)
  const status = await $.command.run({ ...TYPED, command: 'saymend', args: 'status' })
  // autoSpeak 搬成 autoRead：新 session 從 read 開始
  expect(status.text).toContain('mode: read')
  expect(status.text).toContain('autoread: on')
  expect(status.text).toContain('silence: 3s')
  expect(status.text).toContain('limit: 300s')
  await $.turn.complete({ ...TURN, answer: '第一則。' })
  await clock.settle()
  expect(seen.spoken).toEqual(['第一則。'])

  // 舊名稱不留別名：回的是用法說明，設定不變
  for (const args of ['speak', ['auto', 'speak off'].join(''), 'pause 5', 'max 60', 'stop', 'listen edit'.split(' ')[1] ?? '']) {
    const reply = await $.command.run({ ...TYPED, command: 'saymend', args })
    expect(reply.text).toContain('Voice mode (pick one; this session only)')
  }
  const after = await $.command.run({ ...TYPED, command: 'saymend', args: 'status' })
  expect(after.text).toContain('autoread: on')
  expect(after.text).toContain('silence: 3s')
  expect(after.text).toContain('limit: 300s')
  await $.command.run({ ...TYPED, command: 'saymend', args: 'autoread off' })
  await $.command.run({ ...TYPED, command: 'saymend', args: 'off' })
})

// ── cancel、listen draft、offline／unreachable ──

test('/saymend cancel：中斷朗讀；聆聽中則丟棄這一段（對應 saymend CLI 的 cancel）', async ($, on) => {
  const clock = mock.clock(on)
  const mic = gate()
  const seen = world(on, { dictateHold: mic.promise, dictate: { lines: [], code: 5 } })

  await $.session.start(START)
  await $.command.run({ ...TYPED, command: 'listen', args: '' })
  await clock.settle()
  expect(seen.statuses.at(-1)).toBe('listening… pause when done (/saymend cancel to discard)')

  const reply = await $.command.run({ ...TYPED, command: 'saymend', args: 'cancel' })
  await clock.settle()
  expect(reply.text).toContain('Cancelled')
  expect(seen.ran.some(argv => argv[1] === 'cancel')).toBe(true)
  // 不會送出 CLI 的 stop（那是定稿並保留文字）
  expect(seen.ran.some(argv => argv[1] === 'stop')).toBe(false)
  expect(seen.submitted).toEqual([])
  mic.open()
})

test('狀態列分得出 offline（Saymend 沒在執行）與 unreachable（遠端連不回 Mac）', async ($, on) => {
  const clock = mock.clock(on)
  const seen = world(on, {
    stored: { pin: true, autoRead: true },
    events: ['{"v":1,"type":"error","code":"unreachable","message":"連不上 Mac：Saymend 的遠端連線沒有開著，或 SSH 連線中斷"}'],
  })

  await $.session.start(START)
  await clock.settle()
  expect(seen.statuses.at(-1)).toBe('unreachable｜read')
  await $.command.run({ ...TYPED, command: 'saymend', args: 'off' })
})

test('狀態列：Saymend 沒在執行時是 offline', async ($, on) => {
  const clock = mock.clock(on)
  const seen = world(on, {
    stored: { pin: true, autoRead: true },
    events: ['{"v":1,"type":"error","code":"not_running","message":"app 未執行"}'],
  })

  await $.session.start(START)
  await clock.settle()
  expect(seen.statuses.at(-1)).toBe('offline｜read')
  await $.command.run({ ...TYPED, command: 'saymend', args: 'off' })
})

test('沒設 speaker 時用 saymend say 朗讀（文字走 stdin、帶語音），不用引擎的系統語音', async ($, on) => {
  const clock = mock.clock(on)
  const seen = world(on, { saymendSay: { code: 0 } })

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.command.run({ ...TYPED, command: 'saymend', args: 'voice Meijia' })
  await $.command.run({ ...TYPED, command: 'saymend', args: 'read' })
  await $.turn.complete({ ...TURN, answer: '已完成 `build`。' })
  await clock.settle()

  expect(seen.saymendSaid).toEqual([{ argv: ['saymend', 'say', '-v', 'Meijia'], input: '已完成 build。' }])
  expect(seen.spoken).toEqual([])
  const status = await $.command.run({ ...TYPED, command: 'saymend', args: 'status' })
  expect(status.text).toContain('speaker: saymend say')
})

test('舊版 Saymend 不認得 say（exit 2）：改用引擎的系統語音，這個 session 之後不再試', async ($, on) => {
  const clock = mock.clock(on)
  const seen = world(on)

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.command.run({ ...TYPED, command: 'saymend', args: 'read' })
  await $.turn.complete({ ...TURN, answer: '第一則。' })
  await clock.settle()
  await $.turn.complete({ ...TURN, answer: '第二則。' })
  await clock.settle()

  expect(seen.saymendSaid).toHaveLength(1)
  expect(seen.spoken).toEqual(['第一則。', '第二則。'])
  expect(seen.toasts).toEqual([])

  // 換了 CLI 就重新試
  await $.command.run({ ...TYPED, command: 'saymend', args: 'bin /opt/saymend' })
  await $.turn.complete({ ...TURN, answer: '第三則。' })
  await clock.settle()
  expect(seen.saymendSaid.at(-1)?.argv).toEqual(['/opt/saymend', 'say'])
})

test('Saymend 沒在執行（exit 3）：這一次改用引擎的系統語音，下一次仍先試 saymend say', async ($, on) => {
  const clock = mock.clock(on)
  const seen = world(on, { saymendSay: { code: 3, stderr: 'saymend: Saymend.app 未執行' } })

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.command.run({ ...TYPED, command: 'saymend', args: 'read' })
  await $.turn.complete({ ...TURN, answer: '第一則。' })
  await clock.settle()
  await $.turn.complete({ ...TURN, answer: '第二則。' })
  await clock.settle()

  expect(seen.saymendSaid).toHaveLength(2)
  expect(seen.spoken).toEqual(['第一則。', '第二則。'])
  expect(seen.toasts).toEqual([])
})

test('saymend say 失敗：提示 Saymend 給的原因，不再改用其他語音', async ($, on) => {
  const clock = mock.clock(on)
  const seen = world(on, {
    saymendSay: { code: 1, stderr: 'saymend: 朗讀失敗：MiniMax：逾時；改用系統語音也失敗：say 失敗' },
  })

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.command.run({ ...TYPED, command: 'saymend', args: 'read' })
  await $.turn.complete({ ...TURN, answer: '第一則。' })
  await clock.settle()

  expect(seen.spoken).toEqual([])
  expect(seen.toasts).toEqual([
    'Reading aloud failed: 朗讀失敗：MiniMax：逾時；改用系統語音也失敗：say 失敗',
  ])
})

test('saymend say 朗讀中送出新的 prompt 會結束它', async ($, on) => {
  const clock = mock.clock(on)
  const speech = gate()
  const seen = world(on, { speakHold: speech.promise, saymendSay: { code: 0 } })

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.command.run({ ...TYPED, command: 'saymend', args: 'read' })
  await $.turn.complete({ ...TURN, answer: '很長的回覆。' })
  await clock.settle()
  expect(seen.saymendSaid).toHaveLength(1)

  await $.prompt.submit({ text: '下一個問題', wait: false, origin: { kind: 'composer' } })
  await clock.settle()
  expect(seen.voiceKilled).toBe(1)
  expect(seen.toasts).toEqual([])
  speech.open()
})
