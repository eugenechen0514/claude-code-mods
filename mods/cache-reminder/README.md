# cache-reminder

English | [繁體中文](README_tw.md)

Claude Code keeps a prompt cache for each conversation. If you leave a conversation alone for too long after Claude stops, the cache expires, and your next message has to write the whole context again, which is slower and costs more.

cache-reminder says a reminder out loud (macOS `say` by default) shortly before the cache expires, and only while it is your turn. It also lists every session on this machine with the time its cache expires.

Claude Code's own `/usage` shows whether the cache is warm right now. This mod adds a reminder that comes to you, and a list across sessions.

Requires Claude Code **2.1.348** or later.

## Installation

```
/plugin install cache-reminder --marketplace eugenechen0514/claude-code-mods
```

### Coming from cache-keeper

As of 0.4.0 this mod is called `cache-reminder`, not `cache-keeper`, and its command is `/cache-reminder`, not `/cache-keeper`. If you installed `cache-keeper`, remove it and then install this one:

```
claude plugin uninstall cache-keeper@claude-code-mods
claude plugin marketplace update claude-code-mods
claude plugin install cache-reminder --marketplace eugenechen0514/claude-code-mods
```

- Don't keep both installed, or you are reminded twice.
- Settings (`set speaker`, `set message` and the rest) do not carry over: set them again.
- The first resume or `/restart` after the switch shows an empty status line once: a clock kept under the old name cannot be read.

## Why a reminder

Writing the cache again after it expires costs far more than reading it (multipliers of the base input price, from the [official pricing](https://platform.claude.com/docs/en/about-claude/pricing#prompt-caching)):

| | Write again after expiry | Hit |
| --- | ---: | ---: |
| 5-minute cache | 1.25x | 0.1x (0.05x on Opus 5.5 and Sonnet 5.5) |
| 1-hour cache | 2x | The same |

Writing the same context once again costs about as much as 12.5 to 40 hits. With Opus 5.5, a 200k-token context and a 1-hour cache, a hit costs about $0.04 and writing it again about $1.60. The larger the context, the larger the gap, which is why there is no reminder while the context is under 20,000 tokens.

## How it works

- **When the clock starts.** The cache's lifetime counts from when each request of the main conversation was sent, not from when the reply ended. A request that reads the cache restarts it.
- **5 minutes or 1 hour.** The mod reads each request's usage to tell. On a Claude subscription, the main conversation usually gets 1 hour; with an API key, or once a subscription draws on usage credits, it gets 5 minutes. When a request writes both, the shorter one counts.
- **Your turn.** The turn ended, or a dialog is waiting for you: a permission prompt, a question from Claude, a plan to approve. While Claude is working, there is no reminder, since there is nothing for you to do yet.
- **When it reminds you.** 60 seconds before a 5-minute cache expires, 5 minutes before a 1-hour one. Once for each expiry time. If Claude was still working when that time came, and it becomes your turn before the cache expires, the reminder comes right then.
- **Background work and schedules.** When the turn ends, Claude Code says what will wake the session later. If a schedule (`/loop`, `CronCreate`, `ScheduleWakeup`) will start a turn before the cache expires, there is no reminder: that turn keeps the cache warm, and the status line shows when it wakes. When a background agent or shell is still running, you are reminded all the same, since nobody knows when it will finish, and the reminder says so.
- **Leaving and coming back.** The mod keeps this conversation's cache clock with the conversation (one small record a turn in the transcript: times and the TTL, nothing else). When you resume the same conversation (`claude --continue`, `--resume`, `/resume`, `/restart`), the status line and the list are back at once, and the reminder still comes before the cache expires; one you already heard is not repeated. After `/clear` it is a new conversation and starts from nothing.
- **Which sessions.** Interactive sessions only (not `-p` or the SDK). The spoken reminder also waits until the context is at least 20,000 tokens, since a small context is cheap to write again; the list and the status line show smaller sessions all the same.

## Commands

| Command | What it does |
| --- | --- |
| `/cache-reminder` or `/cache-reminder list` | Every session's state, TTL and expiry time. Old entries are removed as it lists |
| `/cache-reminder on` / `off` | Turn reminders on or off for every session on this machine. Other sessions pick it up at their next check, at the latest when their next reminder is due |
| `/cache-reminder test` | Play the reminder now with the current settings |
| `/cache-reminder mute` | No reminder for this session until Claude's next turn starts (usually your next message) |
| `/cache-reminder set speaker <argv…>` | The command that reads the message from its stdin (default `say -r 180`) |
| `/cache-reminder set message <text>` | What to say (default `{project} 快取剩 {remaining}{background}`) |
| `/cache-reminder set soon5m <sec>` | How long before a 5-minute cache expires to remind you (default 60) |
| `/cache-reminder set soon1h <sec>` | How long before a 1-hour cache expires to remind you (default 300) |
| `/cache-reminder set minContext <tokens>` | Skip sessions whose context is smaller (default 20000) |
| `/cache-reminder set timeZone <zone>` | Show times in the status line and the list in this IANA time zone, such as `Asia/Taipei`; `local` goes back to this machine's zone (default `local`) |

Variables in the message: `{project}` (the folder name of the session's directory), `{session}` (the first 8 characters of the session id), `{remaining}` (such as `60 秒` or `5 分鐘`), `{ttl}` (`5m` or `1h`), `{background}` (`，背景工作還在跑` while background work is running, otherwise empty).

The speaker is split on spaces and quotes are not supported. The message goes to its stdin, so any command that reads stdin works, such as `say -v Meijia`.

Settings are shared by every session on this machine.

## Status line

This session's state, the cache's TTL and the time it expires:

| Shown | Meaning |
| --- | --- |
| `wait 1h → 10:42` | Claude is working; if no further request follows, the 1-hour cache expires at 10:42. Each request moves the time |
| `wait` | Claude is working, and there is no live cache: the first request has not come back yet, or a tool has run past the expiry |
| `idle 1h → 10:42` | Your turn; the 1-hour cache expires at 10:42 |
| `soon 5m → 10:42` | Your turn, and the 5-minute cache is about to expire |
| `idle 1h → 10:42 · wake 10:40` | A schedule will start a turn at 10:40, before the cache expires: no reminder |
| `expired` | The cache has expired |
| (nothing) | No cache yet (a new conversation, after `/clear`, or after compaction until the next request); or reminders are off |

It shows the expiry time instead of a countdown, so it changes only when the state does or a new request is sent.

On a subscription, `1h` turning into `5m` in the middle of a session means it has started to draw on usage credits: from then on, the cache expires after 5 minutes away.

Times are in the time zone of the machine Claude Code runs on. On a remote host that is often UTC, so the times look hours off; `/cache-reminder set timeZone Asia/Taipei` fixes the zone they are shown in. The setting lives in each machine's own store, so set it again in a session on the remote host. Once `timeZone` is set, the `TZ` environment variable no longer matters.

## Known limits

- **The expiry time is an upper bound.** Switching model, changing effort, turning on fast mode, a change to MCP servers or plugins, and compaction all make the next request miss the cache earlier.
- **A reminder may come early.** Background requests that read the same prompt (such as prompt suggestions) may have kept the cache warm, but a mod cannot see them.
- **When a schedule wakes the session** is read from a field Claude Code 2.1.348 sends but does not document (`next_fire_at`). If a later version drops it, schedules are ignored and you are reminded as usual. A schedule that has not started a turn within a minute of its time no longer holds the reminder back.
- **What a resume cannot bring back.** A conversation left before 0.4.0 (when the mod was still called cache-keeper, or earlier, before it kept a clock) has no clock to restore, and a conversation forked with `--fork-session` is not restored either: both show nothing until the next request. And when the process is killed in the middle of a turn (a crash, a closed terminal), what comes back is the clock as the previous turn left it, so the expiry time shown is on the early side.
- **Development and installed copies keep separate settings.** A copy loaded with `--plugin-dir` and one installed from the marketplace have separate stores, and their lists don't see each other.
- **With saymend-voice.** While saymend-voice is dictating, the reminder's voice may be taken as your speech.

## Development

```
claude plugin validate mods/cache-reminder
claude plugin test mods/cache-reminder
```

To try it in a session: `claude --plugin-dir mods/cache-reminder`. The design and the tests behind each decision are in [`docs/specs/cache-reminder.md`](../../docs/specs/cache-reminder.md).
