// cache-keeper 放在 $.state 的值（只在當下的 session 有效，reload 後仍在）。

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

declare module 'claude-code' {
  interface PluginState {
    'cache-keeper': {
      clock: ClockState
    }
  }
}
