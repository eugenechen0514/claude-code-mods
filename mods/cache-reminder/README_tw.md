# cache-reminder

[English](README.md) | 繁體中文

Claude Code 會為每個對話保留 prompt cache。Claude 停下後如果太久沒回話，快取就會失效，下一則訊息得重新寫入整段 context，比較慢也比較貴。

cache-reminder 會在快取失效前、而且輪到你的時候，用語音提醒你（預設是 macOS 的 `say`）。它也能列出這台電腦上每個 session 的快取何時到期。

Claude Code 內建的 `/usage` 可以查看快取現在是否有效。這個 mod 多了主動提醒，以及跨 session 的列表。

需要 Claude Code **2.1.348** 以上。

## 安裝

```
/plugin install cache-reminder --marketplace eugenechen0514/claude-code-mods
```

### 從 cache-keeper 換過來

0.4.0 起，這個 mod 從 `cache-keeper` 改名為 `cache-reminder`，指令也從 `/cache-keeper` 改成 `/cache-reminder`。裝過 `cache-keeper` 的話，先移除再安裝：

```
claude plugin uninstall cache-keeper@claude-code-mods
claude plugin marketplace update claude-code-mods
claude plugin install cache-reminder --marketplace eugenechen0514/claude-code-mods
```

- 兩個不要同時裝著，否則會提醒兩次。
- 設定（`set speaker`、`set message` 等）不會帶過來，要重新設定。
- 換裝後第一次 resume 或 `/restart`，狀態列會空白一次：用舊名字存下的時鐘讀不到。

## 為什麼要提醒

快取失效後重新寫入，和直接命中快取，價差很大（相對於一般 input 價格的倍率，見[官方定價](https://platform.claude.com/docs/en/about-claude/pricing#prompt-caching)）：

| | 失效後重新寫入 | 命中 |
| --- | ---: | ---: |
| 5 分鐘快取 | 1.25x | 0.1x（Opus 5.5、Sonnet 5.5 為 0.05x） |
| 1 小時快取 | 2x | 同上 |

同一段 context 重新寫入一次，大約等於命中 12.5～40 次。以 Opus 5.5、200k tokens 的 context、1 小時快取為例：命中約 $0.04，重新寫入約 $1.60。context 越大，差距越大，所以 context 小於 20,000 tokens 時不會提醒。

## 運作方式

- **從什麼時候開始算**：快取的壽命從主對話每次請求「發出」時開始算，不是從回覆結束算。有請求讀到快取，就會重新計時。
- **5 分鐘還是 1 小時**：mod 從每次請求的 usage 判斷。用 Claude 訂閱方案時，主對話通常是 1 小時；用 API key，或訂閱方案開始動用額外用量時，是 5 分鐘。同一次請求兩種都有寫入時，以較短的為準。
- **輪到你**：回合結束了，或有對話框在等你，例如權限確認、Claude 問你問題、等你核准計畫。Claude 還在工作時不提醒，因為你還沒有事可做。
- **什麼時候提醒**：5 分鐘的快取在到期前 60 秒提醒，1 小時的在到期前 5 分鐘提醒。同一個到期時間只提醒一次。如果到了提醒時間 Claude 還在工作，之後在快取失效前輪到你時，會立刻提醒。
- **背景工作與排程**：回合結束時，Claude Code 會告訴 mod 之後有什麼會叫醒這個 session。如果排程（`/loop`、`CronCreate`、`ScheduleWakeup`）會在快取到期前開始新回合，就不提醒，因為那個回合會延長快取，狀態列也會顯示叫醒的時刻。如果還有背景 agent 或 shell 在跑，照樣提醒，因為沒人知道它什麼時候結束，提醒裡會說明這件事。
- **離開後再回來**：mod 把這個對話的快取時鐘跟著對話一起存下來（每回合在 transcript 多一筆很小的記錄，只有時間和 TTL）。之後 resume 同一個對話（`claude --continue`、`--resume`、`/resume`、`/restart`），狀態列和列表馬上回到離開前的狀態，到期前照常提醒；離開前已經提醒過的不會再唸。`/clear` 之後是新的對話，從頭開始。
- **哪些 session**：只有互動 session（不含 `-p` 和 SDK）。語音提醒另外要等 context 至少 20,000 tokens 才會唸，因為 context 小的話重新寫入很便宜；列表和狀態列則照常顯示這些 session。

## 指令

| 指令 | 作用 |
| --- | --- |
| `/cache-reminder` 或 `/cache-reminder list` | 列出每個 session 的狀態、TTL、到期時刻，同時清掉舊的項目 |
| `/cache-reminder on` / `off` | 開關提醒，套用到這台電腦上的所有 session。其他 session 會在下一次檢查時套用，最晚在它們下一個提醒時間點 |
| `/cache-reminder test` | 用目前的設定立刻提醒一次 |
| `/cache-reminder mute` | 這個 session 在 Claude 下一個回合開始前（通常是你送出下一則訊息時）都不提醒 |
| `/cache-reminder set speaker <argv…>` | 從 stdin 讀入提醒文字的指令（預設 `say -r 180`） |
| `/cache-reminder set message <text>` | 要唸的內容（預設 `{project} 快取剩 {remaining}{background}`） |
| `/cache-reminder set soon5m <秒>` | 5 分鐘的快取在到期前幾秒提醒（預設 60） |
| `/cache-reminder set soon1h <秒>` | 1 小時的快取在到期前幾秒提醒（預設 300） |
| `/cache-reminder set minContext <tokens>` | context 小於這個值的 session 不提醒（預設 20000） |
| `/cache-reminder set timeZone <時區>` | 狀態列和列表用這個 IANA 時區顯示時刻，例如 `Asia/Taipei`；`local` 改回這台電腦的時區（預設 `local`） |

提醒文字可以用的變數：`{project}`（session 所在資料夾的名稱）、`{session}`（session id 前 8 碼）、`{remaining}`（例如 `60 秒`、`5 分鐘`）、`{ttl}`（`5m` 或 `1h`）、`{background}`（有背景工作在跑時是 `，背景工作還在跑`，否則是空字串）。

speaker 以空白切開，不支援引號。提醒文字會從 stdin 傳入，所以任何會讀 stdin 的指令都可以用，例如 `say -v Meijia`。

設定由這台電腦上的所有 session 共用。

## 狀態列

顯示這個 session 的狀態、快取的 TTL，以及到期時刻：

| 顯示 | 意思 |
| --- | --- |
| `wait 1h → 10:42` | Claude 正在工作；之後沒有新請求的話，1 小時的快取在 10:42 到期。每個請求都會把時刻往後推 |
| `wait` | Claude 正在工作，而且沒有有效的快取：第一個請求還沒回來，或某個工具跑得比快取壽命還久 |
| `idle 1h → 10:42` | 輪到你，1 小時的快取在 10:42 到期 |
| `soon 5m → 10:42` | 輪到你，5 分鐘的快取快要到期了 |
| `idle 1h → 10:42 · wake 10:40` | 排程會在 10:40 開始新回合，早於快取到期，所以不提醒 |
| `expired` | 快取已失效 |
| （空白） | 還沒有快取（新對話、`/clear` 之後、compact 之後的第一個請求之前），或提醒已關閉 |

顯示的是到期時刻而不是倒數，所以只有狀態改變、或有新請求時才會更新。

用訂閱方案時，如果 `1h` 在 session 中途變成 `5m`，代表開始動用額外用量了：從這時起，離開 5 分鐘快取就會失效。

時刻預設用執行 Claude Code 那台電腦的時區。在遠端主機上跑時，那台主機常常是 UTC，時刻看起來會差好幾個小時；用 `/cache-reminder set timeZone Asia/Taipei` 固定顯示的時區即可。這個設定存在各台電腦自己的 store，遠端主機要在那邊的 session 再設定一次。設了 `timeZone` 之後就不看環境變數 `TZ`。

## 已知限制

- **到期時間是上限**：換 model、改 effort、開 fast mode、MCP server 或 plugin 有變動、compact，都會讓下一個請求提早讀不到快取。
- **提醒可能偏早**：讀同一段 prompt 的背景請求（例如 prompt suggestion）可能已經延長了快取，但 mod 看不到這些請求。
- **排程何時叫醒 session**：讀的是 Claude Code 2.1.348 有送、但沒寫進文件的欄位（`next_fire_at`）。之後的版本如果拿掉，就不考慮排程、照常提醒。排程時間過了一分鐘還沒開始新回合，就不再擋住提醒。
- **resume 之後還原不了的情況**：0.4.0 之前留下的對話（當時還叫 cache-keeper，或更早還沒有這個功能）沒有可以還原的時鐘；用 `--fork-session` 分出來的對話也不還原。這兩種都要等下一個請求才開始顯示。另外，回合跑到一半 process 被強制結束（當掉、直接關掉終端機）的話，還原的是上一個回合結束時的時鐘，顯示的到期時間會偏早。
- **開發版和安裝版的設定分開**：用 `--plugin-dir` 載入的和從 marketplace 安裝的，各自有自己的 store，列表也互相看不到。
- **和 saymend-voice 一起用**：saymend-voice 在聽寫時，提醒的聲音可能會被當成你在說話。

## 開發

```
claude plugin validate mods/cache-reminder
claude plugin test mods/cache-reminder
```

在 session 裡試用：`claude --plugin-dir mods/cache-reminder`。設計細節和各項決定背後的測試，寫在 [`docs/specs/cache-reminder.md`](../../docs/specs/cache-reminder.md)。
