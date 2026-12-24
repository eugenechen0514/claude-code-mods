# saymend-voice

English | [繁體中文](README_tw.md)

Use [Saymend](https://github.com/eugenechen0514/saymend) as voice input for Claude Code, and have replies read aloud, forming a loop of "speak → send to Claude Code → hear the reply".

## Two ways to use it

The mod's code runs on the machine where Claude Code runs. The microphone, the speakers and Saymend are always on the Mac in front of you. Whether those are the same machine decides which scenario applies.

| | Scenario 1: local | Scenario 2: remote |
| --- | --- | --- |
| Where Claude Code runs | Your Mac | A host you reach over SSH (Linux works too) |
| Dictation | The mod runs the `saymend` CLI directly | The mod runs a client on the remote host, which goes back over SSH to run the `saymend` CLI on the Mac |
| Reading aloud | The mod runs `saymend say`; Saymend speaks with the provider chosen in its speech settings | The mod runs a client on the remote host, which goes back over SSH to the Mac; Saymend speaks with the same settings |
| Extra setup | None | Add the host under Settings › Remote in Saymend and connect (see below) |

```
local    Claude Code (mod) ──▶ saymend CLI ──▶ Saymend.app

remote   Claude Code (mod) ──▶ client ══ SSH ══▶ Saymend.app ──▶ microphone, speakers
         └──── remote host ────┘              └──────────── your Mac ────────────┘
```

Both scenarios use the same mod and the same commands. The only difference is two settings: `/saymend bin` and `/saymend speaker`.

### The reading voice

Reading is handed to Saymend: pick the provider in Saymend's settings, on the 「朗讀」 (Read aloud) tab. It can be the system voice (macOS `say`), MiniMax, or an OpenAI-compatible service (for example OpenRouter).

- When a cloud provider fails (no network, insufficient balance, a wrong API key), Saymend finishes reading with the system voice and shows the reason in its HUD.
- When Saymend is too old to know `saymend say`, or is not running, Claude Code's system voice reads instead.
- `/saymend voice` names a macOS voice. It applies only when Saymend uses the system voice, including when a cloud provider fails and the system voice takes over. A cloud provider's voice is chosen in Saymend's settings.
- With `/saymend speaker` set, reading goes to that command as before, not through `saymend say`.

If all you need is to dictate text into a remote terminal, you do not need this mod: Saymend's hotkey dictation types into the focused window on the Mac, and an SSH terminal receives that too.

## Installation

In a Claude Code session, enter (for the remote scenario, install it in Claude Code **on the remote host**):

```
/plugin install saymend-voice --marketplace eugenechen0514/claude-code-mods
```

For other ways to install, see the [marketplace README](../../README.md).

## Scenario 1: local

Requirements:

- macOS.
- Saymend.app running, in a version that includes the local control interface.
- The `saymend` CLI on your `PATH` (Saymend's `Scripts/make-app.sh` creates a symlink at `~/.local/bin/saymend`).

Once the mod is installed it works with no further setup. The mod talks to Saymend only through the `saymend` CLI; the contract is in `docs/control-interface.md` in the Saymend repo.

## Scenario 2: remote

Saymend.app manages the connection, installs the client on the remote host and reconnects by itself. You do not keep a terminal open, and nothing else needs to be installed on the Mac.

Requirements:

- Mac: everything in scenario 1, with a Saymend version whose settings have a Remote tab (0.2.0 or later). `ssh` must log in to the host without asking for a password (a key or ssh-agent). For a host you have never connected to, run `ssh` once in a terminal first to accept its host key.
- Remote host: `python3` (3.8 or later), an `sshd` that allows forwarding (the default), and this mod installed in Claude Code.

Steps:

1. Open Settings › Remote in Saymend and add a host. You can pick one from `~/.ssh/config`, or enter the host, port and user by hand.
2. Turn on the connection switch for that host; its state becomes connected. Saymend puts the client in `~/.saymend-remote/` on the remote host, then sets up SSH forwarding, and reconnects by itself when the connection drops.
3. Once connected it shows two commands. Copy them and run them once in Claude Code on the remote host (the settings are kept):

   ```
   /saymend bin /home/user/.saymend-remote/bin/saymend
   /saymend speaker /home/user/.saymend-remote/bin/say
   ```

4. In Claude Code on the remote host, enter `/saymend status`. When it shows Saymend's state (for example `idle`), the path works.

After that, turn the connection switch on whenever you want to use it, or tick the option to connect when the app starts. While the connection is off, `/saymend` on the remote host reports that it cannot reach the Mac (the message is in Chinese).

When you no longer need it, restore the settings on the remote host, then use the button in Settings › Remote that removes the remote client:

```
/saymend bin default
/saymend speaker default
```

For every option in the settings tab, the SSH details and the wire format, see [docs/remote.md](https://github.com/eugenechen0514/saymend/blob/main/docs/remote.md) in the Saymend repo.

### Security

A remote connection lets a remote host make your Mac open its microphone and play sound. Know its limits first:

- **Connect only to hosts you trust, and not with an account several people share.** While the connection is on, any program that runs under your account on the remote host (and that host's root) can ask the Mac to dictate an utterance and receive the text, and can make the Mac's speakers talk.
- Dictation is always visible, and shows where it came from: for a dictation started remotely, Saymend's floating bar names the host, and Esc cancels it.
- Saymend stores no password and no key. It only runs the system `ssh`, with your own SSH configuration and keys.
- The remote host can send only fixed requests: `saymend` with `status`, `dictate`, `stop`, `cancel`, `events` or `--version` (arguments are checked against an allowlist), and reading text aloud with `say`. Saymend runs nothing else for the remote host.
- The sockets on the Mac and on the remote host can be reached only by your account. No TCP port is opened on the remote host.
- When you turn the connection switch off, quit Saymend, or the SSH connection drops, a dictation in progress is cancelled and the microphone closes at once.

### Known limits

- Barge-in (`bargein`) works in the remote scenario. It relies on live state notifications to tell when you start speaking, and those travel over SSH, so how quickly it reacts depends on the quality of the connection.
- Saymend never asks for a password. If your SSH asks for a password or a code every time, set up a key or ssh-agent first.

## Commands

| Command | What it does |
| --- | --- |
| `/listen` | Dictate one utterance and send it as soon as you pause |
| `/listen draft` | Dictate and only fill the prompt box as a draft, without sending |
| `/saymend`, `/saymend listen [draft]` | The same as `/listen [draft]`; `/saymend` with no arguments dictates and sends |
| `/saymend off` | Turn voice off in this session (default); `/saymend read off` and `/saymend loop off` do the same |
| `/saymend read [on]` | In this session, read each reply aloud when it finishes |
| `/saymend loop [on]` | In this session, after reading a reply, listen automatically and send what you say; say 「停止語音」 ("stop voice") to end the loop |
| `/saymend autoread <on\|off>` | Start every session in `read` (off by default: a new session starts in `off`) |
| `/saymend cancel` | Stop reading; while listening, discard the utterance without sending it (the same word as `cancel` in the `saymend` CLI) |
| `/saymend status` | Show the current mode and settings |
| `/saymend silence <seconds>` | How long a silence counts as finished speaking (0.5–10, default 1.5) |
| `/saymend limit <seconds>` | The longest a single utterance can run (10–3600, default 120) |
| `/saymend bargein <on\|off>` | Barge-in: keep the microphone open while reading, and stop reading when you start speaking (headphones required) |
| `/saymend polish <on\|off>` | Polish the text with the LLM configured in Saymend before sending |
| `/saymend pin <on\|off>` | Keep the status on the status line while idle too (on by default; when off it is shown only while reading, listening or hotkey dictation). With voice mode off it shows only `off` |
| `/saymend voice <name\|default>` | Choose the macOS voice used for reading (in the remote scenario, a voice on the Mac); not used when Saymend reads with a cloud provider |
| `/saymend bin <path\|default>` | Set the path to the `saymend` CLI; in the remote scenario, point it at the client |
| `/saymend speaker <command\|default>` | Hand reading to this command instead of `saymend say`; in the remote scenario it can point at the client's `say`. `default` returns to `saymend say` |

The voice mode (`off`, `read`, `loop`) applies only to the session where you set it: turning reading on in one session does not make other open sessions, or sessions you start later, read aloud. After the mod is updated and you run `/reload-plugins`, the session keeps its mode.

To have every session read aloud, turn on `/saymend autoread on`: sessions you start afterwards begin in `read`, other sessions that are already open follow after `/reload-plugins`, and any one session can still turn it off with `/saymend off`. `loop` cannot be a starting mode, because sessions open at the same time would compete for the same microphone.

The other settings (`autoread`, `silence`, `limit`, `bargein`, `polish`, `pin`, `voice`, `bin`, `speaker`) are kept in the mod's own store, shared by every session on the machine, and persist across sessions. Each machine keeps its own, so local and remote settings do not affect each other.

A `speaker` command has the same interface as macOS `say`: `<command> [-v voice]`, with the text to read on stdin; the process is ended when reading is interrupted.

## Status line

While idle, the status line keeps one line in the form "Saymend's state｜this session's voice mode":

```
off
idle｜read
idle｜loop｜2 sessions in loop
idle｜read｜1 other session in loop
offline｜read
unreachable｜read
```

While something is happening, the line shows what is in progress instead, and returns to the form above when it is done:

```
listening… pause when done (/saymend cancel to discard)
transcribing… (/saymend cancel to discard)
polishing… (/saymend cancel to discard)
reading reply… (/saymend cancel to stop)
reading reply… talk to interrupt (/saymend cancel)
hotkey dictation…
```

The fifth line is reading with barge-in on, and the last one means you are dictating with the Saymend hotkey.

- The first part is Saymend's state: `idle`; `offline` when Saymend is not running on this Mac; `unreachable` when, in the remote scenario, the Mac cannot be reached (the remote connection is off or SSH dropped).
- The second part is the voice mode of **the session in front of you**: `off` does not read, `read` reads replies aloud, `loop` reads and then listens.
- When another session also has `loop` on, a count follows. Saymend takes one dictation at a time, so with two sessions in `loop` what you say goes only to the one that opened the microphone first; keep `loop` on in one session at a time. `/saymend loop` also warns you on the spot when another session already has it on.
- Saymend does the counting, so local and remote sessions are counted together. This needs Saymend 0.2.0 or later; with an older version the count is not shown and everything else works as before.
- With voice mode off the line shows only `off` and does not connect to Saymend (so it shows no Saymend state, no `loop` count and no hotkey-dictation notice). The line needs a `saymend events` connection that stays open; a remote host often has many sessions open at once, and if each kept one, they would fill the slots Saymend gives that host. Turning on `read` or `loop` connects.
- To stop keeping the line, use `/saymend pin off`.

## Behavior

- Before reading, code, tables, link URLs and markdown markup are removed; text over 600 characters is cut at the end of a sentence.
- Reading stops as soon as you start dictating (with the Saymend hotkey or the CLI).
- While listening, Esc is taken by Saymend to cancel this listening, and Claude Code does not receive it; pressing the Saymend hotkey finalizes and sends early.
- Dictation is not polished by an LLM by default: only local ASR plus Simplified-to-Traditional conversion and vocabulary post-processing. Turning `polish` on uses the provider configured in Saymend.
- Barge-in is only suitable with headphones; otherwise the speaker's sound is taken as someone speaking.
- While `read` or `loop` is on, each prompt carries a note (visible only to the model) asking it not to run `say` or other sound-making commands itself, so a spoken completion notice required by your own instructions (for example in `CLAUDE.md`) does not double up with the reading.

## Development

At the repository root, run:

```
claude plugin validate mods/saymend-voice
claude plugin test mods/saymend-voice
```
