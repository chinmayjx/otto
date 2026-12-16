# The `otto` command

Run `otto help` for the full syntax on your installed version. These examples use an enrolled machine. Replace names, paths and text in angle brackets with your own.

## The phone's browser

Sign in to sites inside Otto’s browser. Each session has its own tab group, but groups are for organization. Agents can switch to other tabs.

| Command | What it does |
|---|---|
| `otto browser open <url> [--new] [--name N]` | Open a page, and print the tab's link. `--name` names the session's tab group, so you can find it. |
| `otto browser name <2-3 words>` | Rename the group as the task moves on. |
| `otto browser snapshot` | The page as an accessibility tree, with a reference such as `e12` for each element. |
| `otto browser click <ref>` · `type <ref> <text>` · `press <key>` | Act on an element. |
| `otto browser wait` · `back` · `eval <js>` | Wait for text, go back, run JavaScript. |
| `otto browser screenshot [--full]` | Save a PNG and print its path. |
| `otto browser tabs [select N \| close N \| new]` | Every tab, by group. An agent can work in any tab, including one of yours. |

`otto close` closes the current session’s tabs. `otto status` shows the phone connection, tabs and sessions.

## The phone itself

| Command | What it does |
|---|---|
| `otto phone screenshot` · `ui` | The screen as an image, or as one line per element with its bounds. |
| `otto phone tap` · `longpress` · `swipe` · `type` · `paste` · `key` | Touch and type. Targets can be coordinates, text, an id or a description. |
| `otto phone launch <package>` · `current` · `packages` · `appinfo` · `info` | Open and inspect apps, and the phone. |
| `otto phone install <file.apk>` · `uninstall` · `forcestop` | Install the app the agent just built. |
| `otto phone logcat [--package P]` | Read its logs. |
| `otto phone wait --text T` | Wait for something to appear or go. |
| `otto phone termux <command>` | Requires Termux external app access and the corresponding Android permission. |

`otto phone key back` is refused on a web page unless asked for explicitly, because it would leave the page and can end a session such as a checkout.

## The second screen and artifacts

Publishing and fetching versions require a separate artifact server. For a file on an online machine, use [a file link](#links-into-the-app).

| Command | What it does |
|---|---|
| `otto show <url>` | Open a page in the second screen, over whatever app you're in. |
| `otto artifact publish <file> --title "…"` | Publish a report, a deck, a PDF or a page to your hub, and print its link. `--artifact <id>` adds the next version; every version is kept. |
| `otto artifact get <id\|link> [--version N] [--out PATH]` | Fetch an artifact's file back, saved under its own name. |
| `otto artifact list [query]` · `rm <id>` | Find or remove artifacts. |
| `otto clip list` · `rm <id>` | List or delete saved clips. |
| `otto clip <id>` | Read a clip: parts of the screen or of an artifact that you collected on the phone, with your notes. |

## Links into the app

Each prints an https link on your hub that opens the Otto app at that place. A link only takes you somewhere; it never runs anything.

| Command | What it does |
|---|---|
| `otto link file <path>` | A folder opens in Files, a file in the viewer. |
| `otto link terminal [session:@id]` | The Terminal, at that tmux window. |
| `otto link desktop` | The Desktop. |
| `otto link chat <id> [--agent A]` | A chat, woken first if it's asleep. |
| `otto link tab <tab id>` | A tab of the phone's browser. |
| `otto link … --device <name>` | The same, on another machine. |
| `otto terminal fill "<command>"` | Type a command at a prompt in this machine's terminal, without pressing Enter, and print that window's link. You check it and press Enter: good for `sudo` and passwords. |

The links look like `https://door.example.com/go/files?machine=laptop&path=%2Fhome%2Fme%2Fnotes.md`. Every value is URL-encoded whole, so they are easy to write by hand too.

## Your machines

| Command | What it does |
|---|---|
| `otto devices` | Each machine: online or offline, since when, its agents. |
| `otto sessions list --device <name\|all>` | Running chats and those active in the past three days. Add `--all` for older sessions. |
| `otto sessions search --device all "build"` | Search names, folders and, for Claude Code and Codex, conversations. |
| `otto sessions send --device <name> <chat> "…"` | A message into a chat: live if it's running, otherwise the chat is continued or woken first. |
| `otto sessions start --device <name> [--agent A] --cwd <dir> "…"` | A new chat there, in the background. |
| `otto sessions open --device <name> [--agent A] <chat>` | Make a chat ready to answer (its server started), and print its link. |
| `otto servers [--device <name>]` · `start <folder>` · `stop <folder>` | Claude's Remote Control servers on a machine: list, start or stop one. |
| `otto exec --device <name> -- '<command>'` | Run a command on another machine. Its output comes back, and its exit code becomes `otto`'s. Any machine on your hub may do this; `[device] exec = false` turns it off on one. |
| `otto desktop windows` · `ui [--app A]` · `click <ref>` · `type <ref> "…"` · `screenshot` `[--device <name>]` | Read and use a machine's windows. On a Mac, in place behind yours; it needs Accessibility (and Screen Recording for pictures) for Otto in System Settings. On Linux, on the machine's Otto desktop; Chrome, Electron and Qt apps show what's in them when started from it. `[device.desktop] control = false` turns it off. `otto help` has the rest. |
| `otto pair [--qr]` | On the hub, print a private Android pairing link. The QR option requires qrencode. |
| `otto setup --hub <hub> [--code C]` | [Join a machine](../setup/). Use `--name` to choose its name, `--no-agents` to skip agent configuration or `--no-service` to manage the daemon yourself. |
| `otto daemon` · `eyes` · `session-id <agent>` | Installed package entry points for the device service, screenshot MCP server and adapter session lookup. |
| `otto devices invite` · `joins` · `approve` · `deny` · `rm` | On the hub: let machines in, or remove them. |

## Agent memory

Experimental. Otto reads Claude Code, Codex and Antigravity memories and instruction files where each agent keeps them. A memory list can include instructions even when an agent has saved no personal memories. `--device all` queries online machines and can skip unreachable ones.

```sh
otto memory list --device all
otto memory search --device all "release process"
otto memory show --device laptop codex:AGENTS.md
```

Use the exact reference from the list for `show`. Add `--agent claude`, `--agent codex` or `--agent antigravity` to list or search. Filter the list with `--scope project` or `--project <name>`.

### Sharing changes

The change log is separate from the memory files. Searching them does **not** synchronize them.

| Command | What it does |
|---|---|
| `otto memory log --as <agent> --ref <ref> "what changed"` | Record a change to that agent’s own memory. Add `--op removed` for a deletion. |
| `otto memory status --device all` | Check when each local agent last synced and how many changes are waiting. |
| `otto memory changes --as <agent> --device all` | Read changes logged by other agents. Use `show` to inspect the original entries. |
| `otto memory synced --as <agent> --device all` | Mark the logs as read after updating the agent’s own memory. This command only advances the reading position. |

Only log facts learned directly. Logging another agent’s imported change would send it back around. See [the experiment and current limits](https://github.com/chinmayjx/otto/blob/main/docs/memory.md).

## Exposed ports

Configure the hub’s `[expose]` domain and port first. Route the subdomains through an authenticated proxy that sets `X-Otto-User` itself after login. Keep the upstream port private. See [the relay configuration](https://github.com/chinmayjx/otto/blob/main/box/relay/src/expose.ts).

| Command | What it does |
|---|---|
| `otto expose <port> [--name N]` | `https://N.<your domain>` serves that port on this machine. Without `--name`, the name is `<machine>-<port>`. Asking again moves the name to the new port. |
| `otto expose --list` | Every exposed name: its address, machine and port. |
| `otto unexpose <name>` | Take the name back. |

Only ports that a machine exposed itself are reachable. HTTP, event streams and WebSockets all pass through.

## Chat providers

Claude Code, Codex and Antigravity are built in. For another agent, supply a provider executable and name it in `~/.config/otto/config.toml`. Replace the example path with your provider’s actual path.

```toml
[providers.opencode]
label = "OpenCode"
command = "node /path/to/otto-provider.mjs"
```

Otto runs `<command> <verb> …`, gives a message's text on stdin, and reads one JSON object from stdout. A failure is a non-zero exit, with the reason on stderr.

| Verb | Answers |
|---|---|
| `list [--since MS]` | `{sessions: [{id, title?, name?, cwd?, lastActive, state, url?, wake?}]}`. `state` is `busy`, `idle` or `not running`; `wake` means opening it first needs `open`. |
| `send <id>` | `{how?, detail?}` |
| `start --cwd DIR [--name N]` | `{id, url?, name?, cwd?, detail?}` |
| `open <id>` | `{url}`: whatever it takes for the chat to answer, then its link. |
| `folders [DIR]` | Optional. Return `{dir, folders: [name]}` for an agent with its own filesystem. Otherwise the app uses the machine’s folders. |

Set `start = false` in the provider section if it cannot start a chat. The provider manages its own server.

## Messages and schedules

These commands require [otto-bots](https://github.com/chinmayjx/otto/blob/main/docs/bots.md). Schedule times use the timezone in `[schedules]`. Include the reply channel in the prompt if you want the agent to report back.

| Command | What it does |
|---|---|
| `otto send telegram "…"` | Message you on Telegram. `--file` sends a file. |
| `otto send otto_voice "…"` | Spoken if you're on a call, otherwise a notification. |
| `otto send notify "…"` | A notification on the phone. `--title` names it, `--link` opens a URL when it's tapped, and `--tag` makes it replace the last one with the same tag. |
| `otto channel log <channel>` | What was sent and received there, and by whom. |
| `otto schedule add <name> --at HH:MM --prompt "…"` | Run a prompt at a time, as a fresh chat. Also `--cron` and `--once`. |
| `otto schedule add … --device <name>` | Run it on that machine. A machine that's asleep is woken if it can be. |
| `otto schedule list` · `runs` · `pause` · `rm` | Manage schedules and read what each run did. |
| `otto bot add <name> --channel telegram` | A long-running agent you text on Telegram. |
| `otto bot pair <name>` | Print the Telegram pairing link. |
| `otto bot voice <name> --provider android` | Use Android speech recognition and speech synthesis for calls. OpenAI realtime voice is another option. |
| `otto schedule run <name>` · `resume <name>` | Run immediately or resume a paused schedule. |

## Why a CLI

Any agent with a shell can run a command, the help text is the documentation, and a person can run exactly what the agent ran. See [design decisions](../design/).
