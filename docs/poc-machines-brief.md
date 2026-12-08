# POC brief: Otto across devices

Working notes for the `poc-machines` branch. The planning session turns this into `docs/poc-machines.md`, a detailed plan
the implementation session builds from.

## The decided design (settled with the owner, 2026-12-08)

**The deploy box (Otto Hub): small, always on.**
- The assistant: the voice call and Telegram talk to one agent chat running there. It runs in a container with its own
  disk and full network access. The container keeps it from messing up the host's files by accident; it is not a
  security layer (it still drives the phone and the devices through the relay: that's its job). It does no heavy work
  itself: it dispatches to devices (lists their chats, messages them, starts new ones).
- Schedules: a timer plus "start a chat, or message one, on device X". If X is down: wake it when that's possible (an
  EC2 through a narrow AWS start-instance permission), otherwise tell the owner (Telegram).
- The relay, the artifact hub (artifacts stay there), the clipboard, and the list of devices with which are online.

**Devices (the devbox, the owner's Lenovo laptop, later a MacBook): on the tailnet, may sleep.** Each owns its own
things: agent chats (Claude Code, Codex), any other bots, its files (the file manager is per device), its terminal, its
desktop.

**The phone:** the Otto app; the artifacts browser lives there (reading from the artifact hub).

**The `otto` CLI manages devices:** `otto devices` (which exist, which are online), `otto sessions list|send|start
--device X` across the tailnet. The voice's chat tools (`list_chats`, `message_chat`, box/bots/src/channels/voice/sessions.ts)
take a device. On the phone, the handle's dropdown becomes a grid: one column per device (its chats, bots, schedules,
terminal, desktop), offline devices dimmed.

## The POC, in order

1. Cross-device: each device reports itself to the relay (online/offline) and answers list/send/start for its own chats;
   the relay routes `--device` calls; the CLI gets `devices` and `--device`.
2. The grid on the phone (the handle's dropdown becomes it).
3. Schedules on the hub: target a device; wake it or tell the owner when it's down.
4. The assistant in its container on the deploy box, dispatching through the commands above.

For the POC the relay may stay on the devbox (moving it to the deploy box is a later step) unless the plan finds a
reason to move it now.

## Machines

- **devbox** (this box, `claude-devbox`, arm64 EC2, always on): runs the dev relay and Otto Dev's services.
- **otto-poc** (new t4g.small EC2, Ubuntu 24.04 arm64, `ssh ubuntu@<its tailnet name>` once it joins the tailnet): the
  stand-in second device until the owner's Lenovo (`ssh chinmay@lenovo`, Pop!_OS) is back online.
- **deploy-box** (t4g.small, always on): today hosts the artifact hub. Don't change it until the plan's step for it.

## Where things are

- Repo: `~/code/personal/otto-dev` (public chinmayjx/otto), branch `poc-machines` (from `dev`). Read
  `docs/architecture.md` and `docs/bots.md` first.
- Relay: `box/relay/src` (api.ts, browser.ts, driver.ts, ...). CLI: `cli/src` (main.ts, sessions.ts, schedules.ts,
  bots.ts). Bots and voice: `box/bots`. Box services (files, terminal, desktop): `box/services`. Android app:
  `android/app/src/main/java/io/github/otto` (Screen.kt is the second screen; OverlayService.kt the handle and its tray).
- Dev setup: Otto Dev (`io.github.otto.dev`, debug build) on the redroid emulator (adb 127.0.0.1:5556; start with
  `sudo docker start emulator-ts emulator`, stop when done), paired with the dev relay. The dev relay runs as
  `OTTO_CONFIG=~/.config/otto/dev.toml node box/relay/dist/main.js` (ports 9501/9502, local API 127.0.0.1:9434). Use
  the dev CLI `node ~/code/personal/otto-dev/cli/dist/main.js`, not the `otto` on PATH (that's production).

## Rules

- Never touch production: the `otto-relay` and `otto-bots` services, `~/code/personal/otto` (main), the stable Otto app
  on the owner's phone. Test on the emulator, never the owner's phone.
- The repo is public: no secrets, tokens, personal names, emails or IPs in code, docs or commits.
- Commit in small steps on `poc-machines` and push as you go. End commit messages with
  `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`. Never merge into `dev` or `main`.
- Don't change Tailscale settings, AWS resources, or anything on the deploy box without the owner's word.
