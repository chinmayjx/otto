# Otto documentation

Otto connects an Android phone to coding agents running on your Linux machines and Macs. You host the hub and sign in to each agent on the computer where it runs.

## Start here

- **First installation?** [Run the hub, pair Android and add a machine](https://getotto.sh/docs/setup/). You’ll need a host that stays on, an HTTPS endpoint and an Android 12+ phone.
- **Already connected?** Open Chats, tap **+**, choose a machine, an agent and a folder, then write the first message. Tap a linked chat to continue in the agent’s app.
- **Giving an agent access?** Read the [security model](https://getotto.sh/docs/security/) first. A connected machine can use your phone’s signed-in browser and, by default, run commands on other machines.

## What you can do

| Task | Where to start |
|---|---|
| Find the chat where you debugged a build | Search Chats or run [`otto sessions search`](https://getotto.sh/docs/cli/#your-machines). Pin a chat to keep it at the top. |
| Open a file without leaving a conversation | Ask for an [Otto link](https://getotto.sh/docs/cli/#links-into-the-app). Tap it to open the viewer. The handle toggles the second screen. |
| Check a running process | Open Terminal on the machine. Its tmux session survives a dropped connection. For a graphical app, [configure a desktop](https://github.com/chinmayjx/otto/blob/main/docs/device-components.md). |
| Show an agent a problem | Swipe in from the handle, open the lens and select part of the screen. Add a note and send the [clip ID](https://getotto.sh/docs/cli/#the-second-screen-and-artifacts) to the agent. |
| Share a browser | Sign in inside [Otto’s browser](https://getotto.sh/docs/cli/#the-phones-browser). Watch the agent work or take over its tab. |
| Find a preference saved by another agent | Use the experimental [memory commands](https://getotto.sh/docs/cli/#agent-memory) to search and read the original entry. |

## Which agents work?

Claude Code, Codex and Antigravity have built-in chat adapters. Android’s current Chats list checks machines where the device service detects the `claude` executable. Use [the CLI](https://getotto.sh/docs/cli/#your-machines) to inspect sessions directly on other machines. Only sessions with links open from the app.

For another agent, such as OpenCode, [configure a chat provider](https://getotto.sh/docs/cli/#chat-providers). Any agent with shell access can use the `otto` command even without a chat provider.

## What needs extra setup?

- [Voice, Telegram and schedules](https://getotto.sh/docs/cli/#messages-and-schedules) use the separate bots service.
- [Web previews](https://getotto.sh/docs/cli/#exposed-ports) need a domain and an authenticated proxy.
- The public repository includes clients for versioned artifacts and machine wake-up. The [artifact server](https://github.com/chinmayjx/otto/tree/main/hub/artifacts) and [box control service](https://github.com/chinmayjx/otto/tree/main/hub/box-control) are separate. File links work without an artifact server while the machine is online.

## Under the hood

Read the [design decisions](https://getotto.sh/docs/design/) or follow [a command through the relay](https://getotto.sh/docs/architecture/). Otto is an early-stage project by [Chinmay Jain](https://chinmayjain.me), available under the [MIT licence](https://github.com/chinmayjx/otto/blob/main/LICENSE).
