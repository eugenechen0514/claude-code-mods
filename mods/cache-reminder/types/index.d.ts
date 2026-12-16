// cache-reminder 放在 $.state 的值。
// `clock` 只在這個 process 有效（hot reload 後仍在）；`kept` 隨對話保存，resume 之後還原。

/** 快取的存活時間。 */
export type CacheTtl = '5m' | '1h'

/** 一個 session 的快取時鐘與它的擁有者。 */
export type ClockState = {
  /** 值屬於哪個對話：`/clear` 等換掉 session id 之後，舊值就不還原 */
  sessionId: string
  /** 寫入的模組副本：hot reload 後舊副本看到不是自己就退場 */
  owner: string
  /** 主對話的回合是否在跑：reload 後還原，不靠 busy／idle 猜 */
  turnRunning?: boolean
  /** 這個對話是否已經有過主對話 step */
  seenStep?: boolean
  lastRequestAt?: number
  ttl?: CacheTtl
  /** 上一次寫入快取時的 TTL：只讀沒寫的請求沿用它 */
  lastTtl?: CacheTtl
  /** 最近一個主對話 step 的 context 大小（tokens） */
  context?: number
  /** 已經提醒過的 expiresAt：同一個到期時間只提醒一次 */
  notifiedFor?: number
  muted?: boolean
  /** 主回合結束時，最早會叫醒這個 session 的排程時間（/loop、CronCreate…） */
  nextWakeAt?: number
  /** 主回合結束時還在跑的背景工作數量 */
  background?: number
}

/**
 * 隨對話保存的快取時鐘（`lasts: "transcript"`）：離開後 resume 同一個對話時用它還原。
 * 會寫進 transcript 檔，所以只放時間與 TTL，還原前要檢查內容。
 * 排程與背景工作不會跨 process 留下來，不放在這裡。
 */
export type KeptClock = {
  /** 值屬於哪個對話：fork 出來的對話 id 不同，不還原 */
  sessionId: string
  lastRequestAt?: number
  ttl?: CacheTtl
  lastTtl?: CacheTtl
  context?: number
  notifiedFor?: number
  muted?: boolean
}

declare module 'claude-code' {
  interface PluginState {
    'cache-reminder': {
      clock: ClockState
      kept: KeptClock
    }
  }
}
