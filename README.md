# Otto

Make AI agents work on your phone. **[chinmayjain.me/otto](https://chinmayjain.me/otto/)**

On a phone, an AI agent is only a chat box. At a desk it has your browser, your screen and your files; on a phone it has a text field, so the work stops at the edge of the chat.

Otto doesn't replace the chat. You keep the app you already use (Claude, the ChatGPT app for Codex, a terminal), and the agent keeps running on a machine you own. Otto adds one command for the agent, `otto`, and one handle on the edge of your phone's screen for you:

- **artifacts**: reports, decks and pages the agent publishes open over your chat with one tap, every version kept in one hub;
- **a browser the agent drives**, on your phone, signed in to your accounts, where you watch and take over for a login;
- **the phone itself**: the agent sees the screen, taps and types, installs the app it just built and reads its logs;
- **a voice**: call Otto, talk a task through, and have it message your running sessions or work your phone;
- **bots, schedules and clips**: a long-running agent in Telegram, prompts that run at a set time, and parts of your screen handed to the agent with a note;
- **the machine behind it**: its files, terminal and desktop, behind the same handle.

Your machines and your phone connect out to your own hub; nothing on them is exposed to the internet. Otto never sits between you and the agent, and never holds your provider's credentials.

> Status: early. The pieces run daily on the author's setup and are being moved into this repo one at a time; see [docs/architecture.md](docs/architecture.md) for the design and the order of work.

## How it fits together

```
 phone                                   box (Linux, may sleep)                 hub (always on)
┌──────────────────────┐   tailnet    ┌──────────────────────────────┐        ┌──────────────────┐
│ Otto app             │─────────────▶│ relay  ◀── otto CLI ◀── agent │──────▶│ artifact hub     │
│  second screen       │  dials out   │ files · terminal · desktop    │        │ box start / stop │
│  browser · device    │              │ adapters (Claude, Codex, …)   │        └──────────────────┘
└──────────────────────┘              └──────────────────────────────┘
        ▲
        └── your agent's frontend (Claude app, ChatGPT, Happy, …): links open in the second screen
```

- The **phone** dials out to the box; the box serves the phone's tools on localhost.
- Agents use one command, `otto` (`otto browser open`, `otto phone screenshot`, `otto artifact publish`, …), plus a three-tool MCP server that returns screenshots inline.
- **Adapters** set each agent up: the CLI on its PATH, the instructions file, the MCP server, its session id. Otto never holds provider credentials.

## Layout

| Directory | What |
|---|---|
| `box/relay` | the phone tunnel, the browser per agent session, the device API |
| `box/bots` | chat bots (Telegram), each one long-running agent conversation: see [docs/bots.md](docs/bots.md) |
| `box/services` | files, terminal and desktop on the box |
| `cli` | the `otto` command |
| `mcp` | the eyes MCP server (screenshots) |
| `hub/artifacts` | the artifact hub |
| `hub/box-control` | starting and stopping the box |
| `android` | the Otto app |
| `web` | the web UI for desktop browsers |
| `adapters` | per-agent setup |
| `install` | setup and service units |

## License

MIT
