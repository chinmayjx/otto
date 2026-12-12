# Design decisions

Otto grew out of a practical question. What would it take to keep working with a coding agent after walking away from the desk?

## 1. Keep the agent you already use

An agent already knows the repository, has a working environment and belongs to an account. Keeping that session alive means you can start in a terminal, follow a link on Android and return to the same work. Otto supplies the list, the links and the phone controls.

## 2. Give people and agents the same command

A person can repeat exactly what an agent ran. Any shell-capable agent can use `otto help` to discover commands like `otto browser open` or `otto link file`. A small MCP server handles one special case, returning screenshots directly to a model.

## 3. Isolate provider differences

Session IDs, storage formats and startup commands vary by agent. The adapters in [adapters/](https://github.com/chinmayjx/otto/tree/main/adapters) handle those details for Claude Code, Codex and Antigravity.

Other agents can supply a [chat provider](https://getotto.sh/docs/cli/#chat-providers). Otto calls that command for the operations it supports and reads JSON from stdout. The same principle applies to [memory](https://getotto.sh/docs/cli/#agent-memory). Each agent keeps its own files and decides what to remember.

## 4. Connect out from each device

A laptop on hotel Wi-Fi and a phone on mobile data can both open outbound connections. A hub with a reachable endpoint gives them a meeting point without opening public ports on the laptop or phone. The tradeoff is that you have to run and protect that hub.

## 5. Separate the relay from the work

The hub keeps the machine registry and routes traffic. Builds run where the toolchains and source files already live. If a laptop goes offline, the rest of the setup still works. Reaching the laptop again requires it to reconnect or a separate service that can wake it.

## 6. Carry existing protocols

The [tunnel](https://getotto.sh/docs/architecture/#the-tunnel) sets up byte streams. Chrome DevTools drives the browser, HTTP serves files and VNC carries desktops. Switching the tunnel from private TCP to WebSockets behind HTTPS left those protocols intact.

## 7. Build native overlays

The handle, Chats list, file browser and second screen are native Android UI. The terminal and desktop use web views. That lets the app reuse existing clients while Android handles the part that has to work over another app.

## 8. Link to a place

An HTTPS link can identify a file, terminal window, desktop, browser tab or chat. On the paired phone, Android hands it to Otto. A browser without the app can show instructions to open it on the phone if the door is reachable.

A [terminal link](https://getotto.sh/docs/cli/#links-into-the-app) identifies the window. The separate `otto terminal fill` command puts text at the prompt before the user opens the link. The user still presses Enter.
