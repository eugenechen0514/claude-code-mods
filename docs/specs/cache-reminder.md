# Spec：`cache-reminder` mod

> 狀態：已實作（PR #4）。設計經 reviewer 兩輪審查，§8 spike (a)(b)(d) 已完成（2026-12-16）；PR review 的修正已併入本文（§4「reload 與作廢」、§6 寫入規則）。
> 改名：0.4.0 起由 `cache-keeper` 改名為 `cache-reminder`（原名像是會「保住」快取，但它只提醒）。plugin 名稱、指令、`$.state` 與 `$.store` 的名稱空間都跟著變；舊名字留下的設定和隨對話保存的時鐘不搬移。本文一律用新名字，PR #4–#6 與 tag `cache-keeper-v0.2.0`、`cache-keeper-v0.3.0` 是改名前的歷史。
> 最低版本：Claude Code **2.1.348**（`session.state` 事件、`$.store` 的 lock 與版本都是這版才有）。

## 1. 要解的問題

Claude Code 對話有 prompt cache。agent 停下後，使用者若太久沒回話，快取會失效，下一回合得重新寫入整段 context，又貴又慢。
`cache-reminder` 在快取快失效、且輪到使用者時主動提醒（預設用 macOS `say`），並提供跨 session 的列表，看各 session 的快取何時到期。

和引擎內建功能的差別：`/usage` 的「Prompt cache (main)」只能被動查詢快取是否 warm。本 mod 提供的是**主動語音提醒**和**跨 session 列表**。

## 2. 背景事實

代號：`n.ts` = Claude Code 2.1.348 的 mod API 型別檔（mod 載入後位於 `mods/cache-reminder/.claude-plugin/types/claude-code/index.d.ts`）。下面以型別或事件名稱為準；行號只供參考，會隨版本變動。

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
- **hot reload**：`every` 會停；`after`、`sleep` 會等舊副本手上的 hook 收尾才結束，所以**舊副本的 timer 可能在 reload 後仍觸發一次**（`n.ts:4970-4979`）。重新載入後會再觸發一次 `session.start`。`timer.cancel()` 擋不住已經開始執行的 callback。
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
| `turn.step`（主對話） | `yield* next(e)` **之前**用 `$.clock.now()` 記下 `at`；拿到 `usage` 後才更新 `lastRequestAt`、`ttl`、context 並重排 timer。`usage === null` 時沿用舊值。使用者按 Esc 時 generator 會在 `yield*` 處被收掉：在那之前只取了本地時間、什麼狀態都沒改，所以**不需要** try/finally（也不要在 finally 等提早關閉會 reject 的 `stream.result`）。之後 aborted 的 `turn.complete` 會解除 wait |
| `turn.complete`（主對話，四種 `reason` 都算） | `turnRunning = false`，存進 `$.state` → 重新評估 |
| `session.state` | `waiting = (e.status === 'waiting')` → 重新評估。只用來判斷「在等人」，**不用** `busy`／`idle` 判斷主對話有沒有在跑（背景 agent 在跑時會一直是 `busy`）。**不因為值相同就略過**：timer 可能已經先從 `$.session.info()` 讀到同一個值，但還沒同步 store；重新評估是冪等的 |
| `session.compact`（主對話、`next(e)` 回來沒有 `skip`、不是 `precompute`） | 清掉倒數，等下一個請求的 usage |
| `classic.PostModelSwitch` | 清掉倒數 |
| `session.end` | **先**作廢目前世代（timer 與進行中的評估）、重置模組變數、`$.ui.status(undefined)`（`/clear` 之後不會有新的 `session.start`），**再**用 `e.sessionId` 盡力刪除自己的項目 |
| `session.start`（包含 hot reload 之後） | 接手（見「reload 與作廢」）：`$.state` 的值屬於目前這個對話就還原，包含 `turnRunning`；然後重新評估 |

**awaiting 是聯集**：`awaiting = !turnRunning || waiting`。這樣主回合中途跳出對話框（`waiting`），或主回合結束但背景 agent 還在跑（`turnRunning = false`），都算輪到使用者。

`turnRunning` 在 `turn.start`／`turn.complete` 時存進 `$.state`。reload 後**還原存下的值**，不靠 `busy`／`idle` 猜：否則「主回合中對話框在等人時 reload」會在回答後誤唸，「主回合已結束、背景 agent 在跑時 reload」會卡在 wait。只有沒有舊資料時，才保守地把 `busy` 當成主回合在跑。

### reload 與作廢

- **世代編號**：換對話、session 結束、退場時遞增。timer callback 與每次評估都帶著開始時的世代，世代變了就作廢，不改狀態列、不寫 store、不提醒。
- **擁有者**：每份模組副本有自己的 `instanceId`，寫進 `$.state` 的 `owner`。`session.start` 時新副本接手（條件寫入，把 owner 改成自己）；舊副本下次寫 `$.state` 時發現 owner 不是自己，就**退場**：作廢世代、取消 timer，之後的 hook 都不再處理。
- **提醒權**：提醒之前，用 `$.state` 的條件寫入（`ifVersion`）記下 `notifiedFor = expiresAt`，寫入成功才唸。新舊副本、或同一副本裡同時發生的兩個評估，只有一個拿得到提醒權。

### resume 之後還原（0.3.0）

`$.state` 的值預設只活在這個 process：hot reload 後還在，但離開再 resume 就沒了（實測：`--continue` 之後狀態列空白、列表沒有這個 session，快取其實還有效卻不會提醒）。所以時鐘另外存一份**隨對話保存**的值：

- **兩個 key**：
  - `clock`（原有）：只在 process 內有效，帶 `owner` 與 `turnRunning`，負責 hot reload 接手與提醒權。
  - `kept`（新增）：`$.state.set(KEPT, value, { lasts: 'transcript' })`，只放 `sessionId`、`lastRequestAt`、`ttl`、`lastTtl`、`context`、`notifiedFor`、`muted`。引擎每回合把它寫進 transcript 一次，resume／compact 會帶著，`/clear` 不帶。
  - 分開的原因：`kept` 會被引擎在 resume、rewind 時放回舊值；如果 `owner` 也在裡面，舊 process 的 `owner` 回來會讓現在的副本誤以為被接手而退場。
- **什麼時候寫**：每次 `clock` 條件寫入成功之後。還沒有時鐘、也沒存過就不寫（新對話在第一個 step 前不往 transcript 寫東西）；內容沒變不寫；時鐘被清掉（compact、換 model）時**要寫**，否則 resume 會還原出舊時鐘。
- **什麼時候還原**（`adopt`）：`clock` 不是這個對話的，而 `kept` 是 → 用 `kept` 還原，`seenStep = true`，主回合是否在跑看引擎的 `busy`。排程與背景工作不會跨 process 留下來，不還原。
  - process 啟動（`--continue`、`--resume`、`/restart`）：引擎在 `session.start` **之前**把值放回 `$.state`，`session.start` 時還原。
  - process 內的 `/resume`：`session.end(reason: 'resume')` 之後引擎用 `state.set`（`next.origin.plugin === 'engine'`）把新對話的值放回來，**沒有 `session.start`**；所以掛 `state.set` hook，在還沒有追蹤中的對話時接手。`session.start` 還沒跑過（不知道是不是互動 session）就不接手。
  - rewind：引擎放回舊值，但進行中的時鐘不變；只記下「`$.state` 裡現在是舊值」，下一次存檔把目前的值寫回去。
- **不直接信保存的值**（`toKept`）：transcript 檔可以被改。`sessionId` 不是目前的對話（例如 `--fork-session`）不還原；欄位型別不對的丟掉；請求時間在未來、或沒有成對的 TTL，當成沒有時鐘。值裡只有時間與 TTL，沒有任何授權或機密。
- **還原之後**：照一般規則評估。還沒過期 → 狀態列和列表馬上出現，到點提醒；已在 soon 區間且沒提醒過 → 馬上提醒一次；已過期 → `expired`、不唸；過期超過一小時 → 狀態列 `expired`，但不寫進列表（列表一讀就會清掉）。
- **限制**：回合跑到一半 process 被強制結束，還原的是上一回合結束時的時鐘（實測：`kill -9` 後還原出前一回合的到期時刻；偏早，不會把失效的快取當成有效）。正常離開（含閒置時才寫入的 `notifiedFor`）都會存到。0.3.0 之前留下的對話沒有 `kept`；0.3.0 的 `kept` 掛在舊名字 `cache-keeper` 下，改名後讀不到。

### 背景工作與排程（PR #5）

`classic.Stop`（主對話，`agent_id` 為空）在主回合結束時觸發，帶兩個欄位（spike 實測，2.1.348）：

- `background_tasks`：還在跑的背景工作（subagent、shell、monitor、workflow）。它們結束時引擎會開一個新的主回合，延長快取；但**何時結束無法預測**。
- `session_crons`：之後會叫醒 session 的排程（`/loop`、`CronCreate`、`ScheduleWakeup`）。實際資料多一個**型別檔沒寫的 `next_fire_at`**（epoch 毫秒），排程觸發時也會開新的主回合。

規則：

- 記下 `nextWakeAt = min(next_fire_at)` 與背景工作數量，存進 `$.state`；`turn.start` 時清掉（被 Esc 中斷的回合可能沒有 Stop）。
- **排程會在到期前叫醒**（`nextWakeAt ≤ expiresAt - 5 秒`）→ 不提醒，狀態列附上 `· wake HH:MM`。
- **寬限期**：排程觸發時，引擎的狀態事件會比 `turn.start` 先到（真實 session 實測抓到的多唸一次）。排程時間過後 60 秒內仍算「正在叫醒」；超過還沒有新回合（例如排程被取消）就照樣提醒，並在寬限期結束時排一支 timer 重新評估。
- 沒有 `next_fire_at`（之後版本拿掉）→ 不考慮排程，退回照常提醒。
- **背景工作還在跑** → 照樣提醒，`{background}` 變數展開成「，背景工作還在跑」（預設訊息含這個變數）。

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

- 一個 session 只有一支 timer，排在下一個邊界（`expiresAt - soon`，或 `expiresAt`），每次重排前先 `cancel()`。不使用每秒更新的 ticker。
- **提醒關閉時 timer 照樣排**，只是到點不唸：總開關是機器共用的，別的 session 重新打開後，這個 session 下一個邊界到時就會生效。
- callback 先核對世代；作廢後就不做事。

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
- **寫入時機**：每次評估後，和「最後一次**成功**寫入的項目」比較：
  - 新對話在**第一個主對話 step** 時才建立項目（`turn.start` 不建立空項目）。
  - 內容相同就不寫。
  - 只有快取時鐘前進、而且還在 running 時節流，**每 60 秒最多寫一次**；狀態轉換（awaiting、TTL、mute 改變）一律寫。
  - 一律整筆 upsert。萬一被別的 session 誤刪，下次寫入時會自己補回來。
  - 同一個 session 的寫入**依序執行**（佇列），不會交錯覆蓋。
- **所有 store 寫入都要 catch**：拿不到 lock 時會 reject。
  - 背景寫入失敗只記 debug log（`$.ui.log(..., { to: 'debug' })`），**不更新**節流時間，下一次評估就重試。
  - 設定類指令（`on|off`、`set`）寫入失敗時回報「Not saved」，請使用者重試。
  - 絕不能讓錯誤從 `turn.step` 的 generator 或 `session.end` 丟出去。
- **清除改由讀的人做**：`/cache-reminder list` 時用 versioned 讀取，略過並刪除（`delete(key, { ifVersion })`）以下兩種項目：
  - `awaiting` 且 `expiresAt + 1h < now`
  - `updatedAt` 超過 2 小時（crash 的 session）
  用 `ifVersion` 可以避免刪掉擁有者剛更新的項目。
- **狀態列**（`$.ui.status`）**只顯示這個 session 自己的狀態**，而且顯示**到期時刻**，不顯示倒數秒數。只在狀態改變時更新，不需要 ticker。
  - 例如 `idle 1h → 10:42`、`soon 5m → 10:42`、`expired`、`wait 1h → 10:42`、`wait`
  - **標出 TTL**（0.6.0）：有到期時刻時，前面附上決定到期時刻的 TTL（見「TTL 判斷」）。目的是讓訂閱方案在 session 中途從 1h 掉到 5m（開始動用 usage credits）時看得出來；原本只有 `list` 看得到。只顯示一個到期時刻、不分 5m／1h 各列一個：主對話一次只有一種 TTL；同一個請求混寫時，5m 快取的是 breakpoint 後段的對話內容，它過期就要重寫，所以取較短的就是該提醒的時刻。`wait`（沒有快取）與 `expired` 不附 TTL。
  - **running 時也顯示到期時刻**（`wait 1h → 10:42`，0.3.0）：快取從最後一個請求算起，之後沒有新請求就在那時失效；每個 step 更新一次。還沒有快取、或工具跑到過期之後，只顯示 `wait`，不留著過去的時刻（到期邊界的 timer 會重新評估）。running 時仍然不提醒。
  - 沒有倒數時顯示空白
  - 跨 session 的摘要不在 v1 範圍

## 7. 指令

```
/cache-reminder on|off          總開關（機器共用）
/cache-reminder list            列出所有 session 的項目（順便清掉過期項目）
/cache-reminder test            立刻用目前的設定唸一次
/cache-reminder mute            這次 idle 期間不提醒這個 session（下一個主對話 turn.start 時解除）
/cache-reminder set speaker <argv...>
/cache-reminder set message <text>
/cache-reminder set soon5m <sec>
/cache-reminder set soon1h <sec>
/cache-reminder set minContext <tokens>
/cache-reminder set timeZone <IANA 時區|local>
```

`timeZone`：狀態列與列表顯示時刻用的時區。預設不設（`local`），用跑 hook 那台機器的本地時區；遠端主機常是 UTC，所以提供這個設定。寫入前用 `Intl.DateTimeFormat` 檢查並存成正式寫法（`asia/taipei` → `Asia/Taipei`），認不得的不存；`local` 會刪掉這個 key。設了之後格式化時明確帶 `timeZone`，不受環境變數 `TZ` 影響。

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
- 從 `cache-keeper` 換過來的步驟：先移除舊的再安裝，設定要重設，換裝後第一次 resume 會空白一次。
- 到期時間是上界：換 model、compact 等動作會讓快取提早失效。
- 提醒可能偏早：背景請求可能已經延長了快取，但 mod 看不到。
- 排程叫醒時間來自沒寫進文件的 `next_fire_at`；拿掉後退回照常提醒。
- resume 之後還原不了的情況：0.4.0（改名）之前留下的對話、`--fork-session`；process 在回合中途被強制結束時，還原的到期時間偏早。
- 用 `--plugin-dir` 開發載入的版本和從 marketplace 安裝的版本，store 是分開的。
- saymend-voice 在聽寫時，`say` 的聲音會被當成使用者在說話（`mods/saymend-voice/hooks/register.ts:19-20`）。

## 10. 測試（`claude plugin test mods/cache-reminder`）

用虛擬時鐘、版本化的 store／state 模擬和 classic 事件測試，共 67 個：
- 基本流程：到期前提醒、長時間串流從請求發出時算、1h TTL、沒用到快取不倒數、`usage: null` 沿用舊值、context 低於門檻只是不唸
- 狀態列標出 TTL：1h 只讀沿用、中途改寫 5m 時跟著換
- 輪到誰：running 時狀態列顯示到期時刻（每個請求更新，過期後只剩 wait）、running 時不提醒、進入 soon 之後才轉成 awaiting 會立刻提醒、背景 agent `busy` 仍算 awaiting、timer 先讀到 waiting 後同值事件仍同步 store、idle 時打 slash command 不改變狀態、串流中途被 Esc 關掉後 aborted 的 `turn.complete` 解除 wait
- 只提醒一次：重複事件與重複 `turn.complete` 不再唸、兩個評估同時發生只唸一次、快取延長後可再提醒、mute、已經過期不唸、timer 晚到（筆電睡眠）不唸
- 開關與設定：off／on、別的 session 重新打開後關著時排的 timer 會生效、set speaker／message、設定寫不進 store 時回報並可重試
- store：寫入失敗時提醒照常且恢復後補寫、節流規則、session id 改變、session 結束（含刪除失敗）、list 用版本比對清除（含讀取後擁有者剛好更新的情況）
- reload：還原並重排 timer、別的對話的值不還原、主回合中對話框在等人時 reload、主回合結束且背景 `busy` 時 reload、已提醒過不再唸、舊副本被接手後退場
- resume：時鐘隨對話保存（有時鐘才寫、內容沒變不重寫、提醒過也記下、compact 後跟著清掉）；新 process 用保存的值還原（狀態列與列表馬上出現、到點提醒、已在 soon 馬上提醒一次、提醒過不再唸、已過期顯示 expired、過期超過一小時不進列表）；別的對話或未來時間的值不還原；非互動 session 不還原；hot reload 仍以 `clock` 為準
- 背景工作與排程：到期前叫醒不唸、到期後才叫醒照常提醒、沒有 `next_fire_at` 照常提醒、排程觸發那一刻（turn.start 未到）不唸、寬限期過後照常提醒、叫醒的回合結束後照常提醒、新回合清掉排程、背景工作的提醒文字、reload 還原、subagent 的 Stop 不算
- 其他：compact（含 precompute 與被跳過的 compact）、非互動 session 不追蹤

關鍵修正都做過 mutation 檢查：拿掉該修正，對應的測試會失敗。

**只能在真實 session 驗證的路徑**：測試工具的 `$` 沒有 `state`，發不出「引擎把保存的值放回來」的 `state.set`。process 內 `/resume` 的接手已在真實 session 驗證（2026-12-16：`--continue` 與 `/restart` 後馬上還原、`/clear` 清空、`/resume` 回到前一個對話馬上顯示它的到期時刻、離開前提醒過的不重唸、`kill -9` 後還原出前一回合的時鐘）；rewind 那條路徑只有程式上的保護，沒有實測。
