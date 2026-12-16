// cache-keeper 放在 $.state 的值（只在當下的 session 有效，reload 後仍在）。

/** 快取的存活時間。 */
export type CacheTtl = '5m' | '1h'

declare module 'claude-code' {
  interface PluginState {
    'cache-keeper': {
      /**
       * 這個 session 的快取時鐘。`sessionId` 用來辨認值是不是目前這個 session 的：
       * `/clear` 等換掉 session id 之後，舊值就丟掉。
       */
      clock: {
        sessionId: string
        lastRequestAt?: number
        ttl?: CacheTtl
        /** 上一次寫入快取時的 TTL：只讀沒寫的請求沿用它 */
        lastTtl?: CacheTtl
        /** 最近一個主對話 step 的 context 大小（tokens） */
        context?: number
        /** 已經提醒過的 expiresAt：同一個到期時間只提醒一次 */
        notifiedFor?: number
        muted?: boolean
      }
    }
  }
}
