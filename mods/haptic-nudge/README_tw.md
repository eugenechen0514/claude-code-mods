# haptic-nudge

[English](README.md) | 繁體中文

Claude 需要你的時候，haptic-nudge 會讓 Mac 的 trackpad 震動提醒你：例如請你核准權限、問你問題、提出計畫，或做完一段工作停下來的時候。它透過 [Feel My Mac](https://feelmymac.thehighjack.it/developers/) 的本機 API 控制 trackpad。

> [!IMPORTANT]
> haptic-nudge 是獨立開發的整合，不是 Feel My Mac 的官方外掛。

需要 Claude Code **2.1.351** 以上。

## 安裝前

- **Feel My Mac 1.2.0 以上，而且要購買 License。** 免費 demo 開不了本機 API。
- 在 Feel My Mac 打開 **Settings → Lab → Use Local API** 和 **Haptic feedback**，並讓 App 保持執行。
- macOS 15.1 以上，以及支援觸覺回饋的 trackpad。

手指要放在 trackpad 上才感覺得到震動，所以「等你」時預設會再震幾次。

## 安裝

```
/plugin install haptic-nudge --marketplace eugenechen0514/claude-code-mods
```

裝好後執行 `/haptic` 確認 Feel My Mac 有回應，再用 `/haptic test` 試震一次。

## 什麼時候震

| 時機 | 預設風格 |
| --- | --- |
| **Claude 在等你**：權限確認、問你問題、計畫或目標提案、sandbox 或 worker 的請求 | `buzz`，之後每 30 秒再震一次，最多 3 次，你回應就停 |
| **Claude 做完了**：工作 10 秒以上後，session 回到閒置 | `taps` |

- 你自己打開的對話框（例如 `/config`）不算。
- 很短的回覆（工作不到 10 秒）結束時不震，免得你盯著螢幕時一直被震。
- Feel My Mac 沒開、或本機 API 關著時，mod 會安靜略過，不影響 Claude。最後一次失敗的原因可以用 `/haptic` 查看。

## 風格

| 風格 | 觸感 |
| --- | --- |
| `taps` | 三下急促的 crisp |
| `double` | 兩下 natural |
| `knock` | 一下紮實、一下輕 |
| `pulse` | 0.3 秒的持續震動 |
| `buzz` | 0.8 秒的持續震動 |
| `chime` | 一高一低兩個音，像門鈴（Feel My Mac Beta） |
| `rise` | 一低一高兩個音（Feel My Mac Beta） |

`chime` 和 `rise` 是用特定音高讓 trackpad 震動，可能會聽到一點聲音。這兩種用的是 Feel My Mac 的 Beta tones API：如果被 Feel My Mac 拒絕（例如之後的版本改了或拿掉 tones），「等你」會改用 `buzz`、「做完」改用 `taps` 來震，原因可以用 `/haptic` 查看。

## 指令

| 指令 | 作用 |
| --- | --- |
| `/haptic` | 顯示設定，並確認 Feel My Mac 能不能震 |
| `/haptic test [attention\|done\|<風格>]` | 立刻震一次 |
| `/haptic style attention\|done <風格>` | 設定「等你」或「做完」用的風格 |
| `/haptic styles` | 列出所有風格 |
| `/haptic on\|off` | 開關震動 |
| `/haptic intensity <0.1–1>` | 整體強度（預設 0.6） |
| `/haptic done <秒數\|off>` | Claude 工作至少幾秒後停下來才震（預設 10） |
| `/haptic repeat <秒數\|off> [次數]` | 等你時每隔幾秒再震一次，最多幾次（預設 30 秒、3 次） |
| `/haptic endpoint [<url>\|default]` | 顯示或設定 Feel My Mac 本機 API 的位址（預設 `http://127.0.0.1:59723`） |

設定由這台電腦上的所有 session 共用。

### 換掉 API 位址

mod 預設連 `http://127.0.0.1:59723`。Feel My Mac 換了 port，或要透過 port forward、reverse proxy 才連得到時（例如 Claude Code 跑在另一台機器，再把 port 轉回你的 Mac），可以換掉：

```
/haptic endpoint http://127.0.0.1:8080
/haptic endpoint https://mac.example.com/fmm
/haptic endpoint default
```

- 位址必須是 `http` 或 `https`，可以帶 port 和路徑前綴，不能帶帳號、密碼、query 或 fragment。
- 設定時會順便確認 Feel My Mac 在那個位址有沒有回應；只打 `/haptic endpoint` 會顯示目前的位址。
- mod 會把請求連同 client UUID 送到你設定的位址，所以只填你信任的主機。

## 運作方式

- mod 監看 session 的狀態（`busy`、`waiting` 與在等什麼、`idle`），每次狀態改變時決定要不要震。
- 它對設定的位址（沒改過就是 `http://127.0.0.1:59723`）送出 `POST /v1/sequences`、`/v1/resonance` 或 `/v1/tones`，並帶上每台電腦固定一個、存在 mod store 裡的 client UUID（`X-FMM-Client`）。
- Feel My Mac 的本機 API 沒有驗證：開著的時候，這台 Mac 上的任何程式都能讓 trackpad 震動。
