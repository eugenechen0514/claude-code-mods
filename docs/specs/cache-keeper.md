# Spec：`cache-keeper` mod

> 狀態：設計定案。經 reviewer 兩輪審查（第二輪結論：有條件 Go，條件已滿足），§8 spike (a)(b)(d) 已完成（2026-12-16）。
> 最低版本：Claude Code **2.1.348**（`session.state` 事件、`$.store` 的 lock 與版本都是這版才有）。

## 1. 要解的問題

Claude Code 對話有 prompt cache。agent 停下後，使用者若太久沒回話，快取會失效，下一回合得重新寫入整段 context，又貴又慢。
`cache-keeper` 在快取快失效、且輪到使用者時主動提醒（預設用 macOS `say`），並提供跨 session 的列表，看各 session 的快取何時到期。

和引擎內建功能的差別：`/usage` 的「Prompt cache (main)」只能被動查詢快取是否 warm。本 mod 提供的是**主動語音提醒**和**跨 session 列表**。

## 2. 背景事實

代號：`n.ts` = Claude Code 2.1.348 的 mod API 型別檔（mod 載入後位於 `mods/cache-keeper/.claude-plugin/types/claude-code/index.d.ts`）。下面以型別或事件名稱為準；行號只供參考，會隨版本變動。

- **TTL 不固定**（https://code.claude.com/docs/en/prompt-caching.md）：
  - 訂閱方案的主對話在額度內預設 1h；超額改用 usage credits 時，會**在 session 中途**掉到 5m。
  - API key、Bedrock、Vertex、Foundry 預設 5m。
  - 其他請求（subagent、compaction 等）預設 5m，server 控制的 helper 請求例外（1h）。subagent 的 TTL 可以用 `CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL`、`subagentPromptCacheTtl`、frontmatter `cacheTtl` 調整。
  - 主對話可以用 `FORCE_PROMPT_CACHING_5M`、`CLAUDE_CODE_PROMPT_CACHE_TTL`、`promptCacheTtl`、`ENABLE_PROMPT_CACHING_1H` 覆寫。
- **壽命從請求發出時開始算**（`AgentRequest.at` 的說明），不是從回應結束算。打中快取就會重設倒數。
- **`turn.step` 的 usage**（`TurnUsage`）：欄位是平的，`usage.ephemeral_5m_input_tokens` 和 `usage.ephemeral_1h_input_tokens` 要嘛同時出現、要嘛都沒有。`usage` 本身可能是 `null`。
- **引擎對 `cacheTtl` 的定義**（`AgentRequest.cacheTtl`）：同時寫入 5m 和 1h 時取較短的；只讀時沿用上一次寫入的 TTL。
- **推論，未查證**：讀同一段 prefix 的背景請求（例如 prompt suggestion）會延長主快取，但 mod 看不到這些請求。subagent、背景 Bash、Monitor 不會延長主快取。
- **`$.store`**（`n.ts:4877-4921`）：每個 plugin 一個 JSON 檔，所有 session 共用。寫入時會取得 store 的 lock，**拿不到 lock 時會 reject，什麼都不寫**。`get(key, { isVersioned: true })` 會回傳 `{ value, version }`；`set`、`delete` 支援 `{ ifVersion }`。用 `--plugin-dir` 載入和從 marketplace 安裝，用的是不同的 store 檔。
- **`session.state`**（`n.ts:6915-6931`、`SessionState` `n.ts:18440-18455`）：session 在做的事改變時觸發，`status` 是 `busy`、`waiting` 或 `idle`；`waiting` 時會帶 `waitingFor`。這個事件只用來觀察；同一時間的多次變化會合併成最新的一個，所以可能重複收到同一個狀態。plugin 在 busy 或 waiting 時載入或 reload，會重新收到目前的狀態。也可以隨時用 `$.session.info().state` 讀取。注意：`busy` 也包含「背景 agent 在跑」。
- **session id 會變**：`/clear`、resume、branch、rewind 等都會換掉對話（`session.load`、`session.end` 的 `reason`，包含 `clear`、`unload`）。`/clear` 之後不會觸發 `session.start`。
- **`session.end`**：所有 hook 共用約 1.5 秒的時限。
- **`prompt.submit`**：slash command 也會觸發，也包含別的來源的 prompt 和排隊中的 prompt，**不能拿來當「使用者回話」的訊號**。
- **`tool.call`／`tool.run` hook 有副作用**（`n.ts:5926-5933`）：只要 matcher 可能比對到某個工具，即使只是 `next(e)` 傳下去，也會關掉該工具的部分功能（例如 web fetch／web search 移到背景執行）。**本 mod 不掛任何 `tool.*` hook。**
- **`tool.check` 無法判斷真的有對話框**：`ask` 可能交給對話框、auto mode 的 classifier 或 host 處理，結果不會說是誰回答的。
- **hot reload**：會讓 `$.clock.after`、`$.clock.every` 排的 timer 消失，重新載入後會再觸發一次 `session.start`。
- **快取會提早失效的情況**：換 model、改 effort、開 fast mode、MCP 或 plugin 變動、compact 都會讓下一個請求 miss。所以本 mod 算出來的到期時間只是**上界**。

## 3. 範圍

- 追蹤的對象：**互動 session 的主對話**。`isInteractive === false` 的 session（`-p`、SDK）不追蹤；subagent 不追蹤快取時鐘。
- context 小於 `minContext`（預設 20k tokens）的 session 不提醒，因為快取失效的成本跟 context 大小成正比。context 取最近一個主對話 step 的 usage 加總（input + cache_read + cache_creation + output）；還沒有數值時（第一個回應之前、剛 compact 完）**視為低於門檻**。
- 總開關 `on|off` 存在 `$.store`，**每次要提醒時重新讀取**，不快取在模組變數裡。

## 4. 狀態模型

內部只記兩件事實，顯示狀態由它們推算：

1. **快取時鐘**：`lastRequestAt` + `ttl` → `expiresAt`
2. **輪到誰**：`awaiting` = 主對話回合已結束（`turn.complete`），**或** `session.state` 是 `waiting`；其他情況是 `running`。

| 顯示狀態 | 條件 |
|---|---|
| **wait** | `running` |
| **idle** | `awaiting`，且 `now < expiresAt - soon` |
| **soon** | `awaiting`，且 `expiresAt - soon ≤ now < expiresAt` |
| **expired** | `awaiting`，且 `now ≥ expiresAt` |
| （無倒數） | 還沒有任何請求，或最近一次請求完全沒有讀寫快取 |

`running` 時一律顯示 wait，不論快取是否已過期，避免其他 session 的列表把還在跑的 session 誤判成 expired。

`soon` 門檻：5m TTL 時預設 60 秒（`soon5m`），1h TTL 時預設 300 秒（`soon1h`）。

**只有在 `awaiting` 時才發通知**。agent 自己在跑時，使用者也做不了什麼。

### 事件對應

| 事件 | 動作 |
|---|---|
| `turn.start`（主對話，`agentId` 為空） | `turnRunning = true`；解除 mute |
| `turn.step`（主對話） | `yield* next(e)` **之前**用 `$.clock.now()` 記下 `at`；拿到 `usage` 後才更新 `lastRequestAt`、`ttl`、context 並重排 timer。`usage === null` 時沿用舊值。用 try/finally，避免使用者按 Esc 時 generator 被直接收掉；finally 裡**不能**讓任何錯誤丟出來 |
| `turn.complete`（主對話，四種 `reason` 都算） | `turnRunning = false` → 重新評估 |
| `session.state` | `waiting = (e.status === 'waiting')` → 重新評估。只用來判斷「在等人」，**不用** `busy`／`idle` 判斷主對話有沒有在跑（背景 agent 在跑時會一直是 `busy`）。處理要冪等（可能重複收到同一個狀態） |
| `session.compact`（主對話、真的有 compact、不是 `precompute`） | 清掉倒數，等下一個請求的 usage |
| `classic.PostModelSwitch` | 清掉倒數 |
| `session.end` | 用 `e.sessionId` 刪除自己的項目（盡力而為）；重置模組變數（timer、mute、`lastRequestAt`、`notifiedFor`） |
| `session.start`（包含 hot reload 之後） | 從 `$.state` 恢復狀態並重排 timer；`$.state` 裡存的 `sessionId` 和目前的 id 不同時丟掉 |

**awaiting 是聯集**：`awaiting = !turnRunning || waiting`。這樣主回合中途跳出對話框（`waiting`），或主回合結束但背景 agent 還在跑（`turnRunning = false`），都算輪到使用者。

### session id 改變

不逐一列舉事件。規則只有一條：每次寫入 store 前都用當下的 `$.session.id()` 算 key；和上次寫入用的 id 不同，就刪掉舊 key 並重置模組變數。新 id 的項目在第一個 `turn.step` 時建立。

### 重新評估

以下時間點都要重新評估一次：timer 觸發、`turn.complete`、`session.state` 改變、`session.start` 恢復狀態之後。

評估時：
1. 用 `$.clock.now()` 重新計算（處理筆電睡眠後 timer 晚到的情況）。
2. 判斷 `awaiting` 時，直接讀 `$.session.info().state`，事件只是觸發重新評估的時機。
3. 處於 soon 範圍、`awaiting`、`notifiedFor !== expiresAt`、沒被 mute、總開關開著、context ≥ `minContext` → 通知，並記下 `notifiedFor = expiresAt`。
4. 已經過期就不通知，不會唸「剩 60 秒」。
5. 更新狀態列和 store。

「只提醒一次」的定義：**同一個 `expiresAt` 只提醒一次**。快取被新的請求延長後，`expiresAt` 改變，就可以再提醒。

### TTL 判斷（每個主對話 step）

1. `cache_creation_input_tokens` 和 `cache_read_input_tokens` 都是 0：沒有用到快取，**不倒數**。
2. 有 `ephemeral_*`：
   - 只有 1h 有值 → 1h
   - 只有 5m 有值，或兩個都有值 → 5m（取較短的）
3. `cache_creation > 0` 但沒有 `ephemeral_*`（provider 沒回報）→ 5m。
4. 只讀沒寫 → 沿用上一次的 TTL；還沒看過任何寫入時（reload 或 resume 後的第一個請求）用 5m。上一次的 TTL 存在 `$.state`，撐得過 reload。

### Timer

- 一個 session 只有一支 timer，排在 `expiresAt - soon`，每次重排前先 `cancel()`。不使用每秒更新的 ticker。
- `/cache-keeper off` 時取消 timer。

## 5. 通知

- 條件見 §4「重新評估」第 3 點。
- 用 `$.process.run` 執行 `speaker`（argv），把 `message` 的展開結果透過 stdin 傳入，並設定 `timeoutMs`。
  - `speaker` 預設 `["say", "-r", "180"]`
  - `message` 預設 `{project} 快取剩 {remaining}`
  - 變數：`{project}`（cwd 的資料夾名稱）、`{session}`（session id 前 8 碼）、`{remaining}`（例如「60 秒」、「4 分鐘」，在觸發當下才計算）、`{ttl}`
- 只由項目所屬的 session 發通知。
- expired 時不通知（v1）。系統通知 `$.ui.notify` 不在 v1 範圍。

## 6. 跨 session 列表與儲存

- **每個 session 一個 key**：`s:<sessionId>`，絕不把整張表放在同一個 key。
- 只存事實：`{ sessionId, cwd, lastRequestAt, ttl, awaiting, muted, updatedAt }`。顯示狀態由讀的人自己計算。
- **寫入時機**：
  - 狀態轉換時寫（`turn.start`、`turn.complete`、`session.state`、`turn.step` 更新快取時鐘）。
  - running 期間節流，**每 60 秒最多寫一次**。
  - 一律整筆 upsert。萬一被別的 session 誤刪，下次寫入時會自己補回來。
- **所有 store 寫入都要 catch**：拿不到 lock 時會 reject。寫入失敗只記 log，下一次寫入時再補上；絕不能讓錯誤從 `turn.step` 的 generator、finally 或 `session.end` 丟出去。
- **清除改由讀的人做**：`/cache-keeper list` 時用 versioned 讀取，略過並刪除（`delete(key, { ifVersion })`）以下兩種項目：
  - `awaiting` 且 `expiresAt + 1h < now`
  - `updatedAt` 超過 2 小時（crash 的 session）
  用 `ifVersion` 可以避免刪掉擁有者剛更新的項目。
- **狀態列**（`$.ui.status`）**只顯示這個 session 自己的狀態**，而且顯示**到期時刻**，不顯示倒數秒數。只在狀態改變時更新，不需要 ticker。
  - 例如 `idle → 10:42`、`soon → 10:42`、`expired`、`wait`
  - 沒有倒數時顯示空白
  - 跨 session 的摘要不在 v1 範圍

## 7. 指令

```
/cache-keeper on|off          總開關（機器共用）
/cache-keeper list            列出所有 session 的項目（順便清掉過期項目）
/cache-keeper test            立刻用目前的設定唸一次
/cache-keeper mute            這次 idle 期間不提醒這個 session（下一個主對話 turn.start 時解除）
/cache-keeper set speaker <argv...>
/cache-keeper set message <text>
/cache-keeper set soon5m <sec>
/cache-keeper set soon1h <sec>
/cache-keeper set minContext <tokens>
```

`command.run` 的 `e.args` 是原始字串，`speaker` 用空白切開即可，不支援引號。

## 8. Spike 結果

實測環境：Claude Code v2.1.348、Haiku 5.5、Claude Max，用 tmux 開真的互動 session。

| # | 要驗證什麼 | 結果 |
|---|---|---|
| a | `$.store` 跨 process：兩個 session 同時寫不同的 key，會不會互相覆蓋？讀不讀得到對方的最新值？ | ✅ **通過**。兩個 `claude -p` 同時各寫自己的 key 30 次（每 100ms），最後兩個 key 都是最終值；雙方都讀到對方每一次的更新 |
| b | `classic.PermissionRequest` 能不能偵測對話框 | ❌ **不行**。只有 ExitPlanMode 觸發；Bash 權限對話框和 AskUserQuestion 都沒有。`classic.Notification`（`permission_prompt`）三種都會觸發，但要等約 6 秒 |
| c | 背景請求會不會延長主快取 | ⏭️ **未驗證**：mod 看不到這些請求，要驗證就得空等一個 TTL（1h），成本不划算。只影響 README 的說明 |
| d | `session.state` 能不能偵測對話框（default 和 auto mode） | ✅ **通過，採用**。詳見下方 |

**spike (d) 細節**：

- **default mode**：
  - AskUserQuestion → `waiting`（`input needed`）
  - Bash 權限 → `waiting`（`permission prompt`）
  - ExitPlanMode → `waiting`（`permission prompt`）
  - 三種都在對話框出現後 1–3 秒內觸發，比 `permission_prompt` 通知早約 6 秒；使用者回答後**立刻**變回 `busy`。
- **auto mode**：
  - Bash 被 classifier 直接放行，**沒有**對話框，也**沒有** `waiting`（正確）。
  - AskUserQuestion、ExitPlanMode 仍然會 `waiting`。
- **背景 agent 在跑時**：主對話跳出 AskUserQuestion，狀態是 `waiting`，不是 `busy`。
- **主回合結束、背景 agent 還在跑**：狀態維持 `busy`，直到背景 agent 結束才變成 `idle`。證實不能用 `idle` 判斷主回合是否結束，要用 `turn.complete`。
- **結論**：只用 `session.state` 判斷「在等人」，不需要 `classic.Notification`。

實作注意：
- validator 規定，接收 `$` 的 helper 必須是檔案最上層的 function declaration，不能是 `register` 裡面的 closure。
- 多個 hook 可能同時執行；對同一個 store key 做「讀出來、修改、寫回」不是 atomic（spike 的 log 因此掉了幾筆）。狀態以模組變數為準，store 只做整筆 upsert。

## 9. README 要註明

- 最低版本 Claude Code 2.1.348。
- 到期時間是上界：換 model、compact 等動作會讓快取提早失效。
- 提醒可能偏早：背景請求可能已經延長了快取，但 mod 看不到。
- 主回合結束、但還有背景工作或 `/loop` 會自己醒來時，仍然會提醒。
- 用 `--plugin-dir` 開發載入的版本和從 marketplace 安裝的版本，store 是分開的。
- saymend-voice 在聽寫時，`say` 的聲音會被當成使用者在說話（`mods/saymend-voice/hooks/register.ts:19-20`）。

## 10. 測試（`claude plugin test mods/cache-keeper`）

用虛擬時鐘和 classic 事件測試：
- 長時間串流的 step：從請求發出時開始算，不是從 Stop
- idle 時打 slash command 不會改變狀態
- session id 改變（`/clear`、resume）：刪除舊 key、重置狀態
- reload 後重排 timer；`$.state` 的 `sessionId` 不符時丟掉
- 睡眠後 timer 晚到
- `usage: null`
- 同時寫入 5m 和 1h；沒有讀寫快取時不倒數
- running 時不通知；mute 後不通知，下一回合自動解除
- **進入 soon 範圍之後才轉成 awaiting，會立刻提醒**（例如前景 subagent 跑過了提醒時間，之後才跳出對話框）
- 同一個 `expiresAt` 只提醒一次；快取被延長後可以再提醒
- `session.state` 重複收到同一個狀態
- 主回合結束、背景 agent 還在跑（`busy`）：仍算 awaiting
- 低於 `minContext`、或 context 還沒有數值時不通知
- `$.store.set` reject 時不丟出錯誤
- `list` 會用 `ifVersion` 清掉過期項目和太舊的項目
