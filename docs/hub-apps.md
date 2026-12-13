# Apps on the hub: a way in for apps that aren't the Otto app

Status: built (2026-12-12): dictation on the tailnet and as a site. First caller: Transcribe (an Android app: a pop-up on any text field, record,
transcribe on the hub, paste). The same entrance serves the next apps Otto hosts.

## The rule

A hub service that apps may call is a **hub site**: a name the relay answers itself (as the Kindle pages, `ink`,
are already). An app reaches it at the hub's name, and proves it's the user by what already gates the hub. No public
endpoint of its own, no key built into the app, no pairing with the Otto app.

| From | Address | Gate | Who the relay sees |
|---|---|---|---|
| Off the tailnet | `https://<site>.<domain>/…` (and `wss://`) | the edge: Cloudflare Access (the owner's Google login), then the gateway's JWT check | `X-Otto-User` (the gateway sets it) |
| On the tailnet | `https://<hub>.<tailnet>.ts.net:8447/<site>/…` | `tailscale serve` on the hub's host, which adds the caller's Tailscale identity | `Tailscale-User-Login`, which must be `[apps] tailnet_owner` |

Both end in the same handler. A request with neither (a dev hub: `require_user = false`) is refused.

- **Off the tailnet**, the wildcard `*.<domain>` is already behind Access and the gateway (docs/public-surface.md, step 5);
  a site needs no new DNS, edge or Access change. A native app gets an Access token the way `cloudflared access
  login` does: it opens the site's `/cdn-cgi/access/cli` login in a browser tab (the owner signs in with Google once),
  receives the app token (a JWT for that Access application, expiring with the Access session), keeps it, and sends
  it as the `cf-access-token` header. When it expires (401/redirect), the app signs in again. The token is the user's
  login, not a key in the app.
- **On the tailnet**, no login at all: Tailscale says who the phone belongs to. One change on the host:
  `tailscale serve --bg --https=8447 http://<the relay's address>:9408` (the relay's `[apps] port`).

## The dictation site

`dictation` is the first site. Contract (the same as box/device/src/dictation.ts and otto-bots' /transcribe):

```
wss://dictation.<domain>/transcribe          off the tailnet (header cf-access-token: <Access app token>)
wss://<hub>.<tailnet>.ts.net:8447/dictation/transcribe    on the tailnet

→ binary frames: 16-bit mono PCM, 24 kHz, little-endian      → text {"type":"stop"} when the user stops
← {"type":"ready","engine"}   {"type":"draft","text"} (replaces the previous draft)
← {"type":"final","text"}     {"type":"error","message"} (plain words: why)   {"type":"done"} (last, also after an error)
```

The relay joins the app's WebSocket to the machine that serves `dictation` (the assistant's container: OpenAI on the
Codex sign-in with the assistant's transcription settings, Deepgram as the fallback), as it does for the Kindle's
requests. The app holds no engine key and doesn't know the engine. A stream runs 10 minutes at most. Streams run side
by side (a new one never ends one that's going), three at once at most: one more gets an `error` saying dictation is
busy, then `done`.

- `?mic=near` (the default: the phone in hand) or `?mic=far` (across the room, as for the Kindle) picks the engine's
  hearing for that mic: its speech bar, the pause that ends a phrase, noise reduction (Settings › Voice, per mic).
- Finals are per phrase, not cumulative (join them with a space); a draft replaces the one before it.
- Send `stop` the moment the speaker is done: a phrase still under way is ended with silence on the engine's side and
  written down whole before `done` (no need to keep the mic open or send silence first). A word cut off mid-way may
  be dropped.
- Audio sent before `ready` waits for the engine. Audio may come faster than real time (a saved recording replayed:
  17 s took 3.9 s on the real engine); phrases split on silence in the audio, so keep its pauses.
- Transcribe (v1) uses the tailnet address only, and sends nothing to prove itself: Tailscale does.

## How it's built (relay)

- `apps.ts`: the tailnet listener (`[apps] port`) and the dictation stream: the app's socket joined to the engine's pipe
  (the device that serves `dictation`), messages passed both ways, three streams at most side by side, ten minutes each at most. A
  WebSocket is taken only from `[apps] from` (the host's address, where `tailscale serve` runs: nothing else that can
  reach the port can claim a login), with `Tailscale-User-Login` equal to `[apps] tailnet_owner`, at
  `/dictation/transcribe`.
- `expose.ts`: a hub site may take WebSockets; `dictation` (`[apps] dictation_site`) takes `/transcribe`.
- On the deploy box the relay runs in its container (10.200.4.10), so:

  ```toml
  [apps]
  port = 9408
  host = "0.0.0.0"                 # inside the container; reached only from the host:
  from = ["10.200.4.1"]            # the host's address on apps-otto-relay
  tailnet_owner = "<the owner's Tailscale login>"
  dictation_site = "dictation"
  ```

  and on the host: `tailscale serve --bg --https=8447 http://10.200.4.10:9408`.
- Tests: box/relay/src/test/apps.test.ts (a fake engine; refused without the owner, from elsewhere, off the path;
  ready, drafts, final, done passed through; no engine: the reason, then done; the site behind the edge's login).
