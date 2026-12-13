# Ink: Otto's chats on a Kindle

A small site for an e-ink browser (made on a Paperwhite: old WebKit, ES5, no animation), served by the hub: every
machine's chats in one list, for every agent, and one chat at a time with a box to answer in. It came from the Ink
panel in cc-wrapper (`kindle/`), which read Claude's chats from claude.ai on one machine; this one reads any agent's
chats through Otto (`docs/messages.md`). Code: `box/relay/src/ink.ts`, `box/relay/ink/` (the script and stylesheet).

## Pages

- `/`: the chats, newest first, 10 a page with page numbers. A chat that is working says so.
- `/c/<machine>/<agent>/<id>`: one chat, paged like a book: tap the left third for the page before, anywhere else
  for the next. What was said is shown in full; a tool call is one line; results and thinking aren't shown.
  "Earlier messages" loads the page before. ☰ goes back to the chats. The empty reply box shows the chat's name,
  model, effort and context used.

## Battery

No WebSocket. The Kindle asks and is told `{"same":1}` (10 bytes) while nothing changed, so it redraws only on a change:

- the list every 10 s, with the stamp of the lists it has;
- a chat every 3 s while its agent works, every 8 s for a minute after something changed, then every 25 s, with its
  cursor and state;
- nothing after 10 minutes without a touch, until the next one.

While a Kindle is on the list page the machines watch their chats for the hub, as they do for the phone's Chats
(`box/relay/src/live.ts`, `hold`); 75 s after its last poll they stop. A chat's poll costs its machine one read of
what was written to the transcript since the cursor.

## Sending

The reply box sends the user's own words. The device delivers them as the user's (`deliverAsUser`, cli/src/sessions.ts):

- Codex: a turn (or a steer into the running one), exactly as typed in its app.
- Claude Code: through its inbox, headed `[From the user (typed on their Kindle) via Otto]`. Claude Code marks
  everything that doesn't come from its own apps as another session's, also when sent through claude.ai with the
  machine's login, so its Claude acts on the message but won't take it as approval for a permission prompt.
- Any other agent: a message headed the same way.

Only the hub's own pages can say a message is the user's: the relay drops `user` from any other caller's send.

## Setting it up on a hub

```toml
[ink]
name = "ink"   # the pages at ink.<the [expose] domain>, on the listener machines' exposed ports are served on
```

Nothing else: that address is already behind the hub's login, which sets `X-Otto-User` (without it nothing is
served), and the hub answers the name itself, so no machine can take it with `otto expose`. No part of it is public.
For an edge that sends a hostname to a port instead: `port = 9407` (on 127.0.0.1; `host` for another address).
`require_user = false` only on a dev hub with no login in front.

## The mic

The Kindle has no microphone, so the phone lends its own. All of it is one piece: `box/relay/src/dictation.ts` (the
requests), the assistant's otto-bots (the engine: `box/bots/src/transcribe.ts`), `HubDictation` in the app's `Dictation.kt`, and the mic part
of `ink/chat.js`.

1. **Mic** on a chat page makes a dictation request on the hub (`POST /api/mic`), which asks the phone to listen
   (the `dictate` command, with the request's id).
2. The phone streams its microphone to the hub against that id (WebSocket `/dictate/<id>` on its box API). It
   transcribes nothing and holds no key.
3. The hub passes the audio to the machine that does its dictation: the device that serves `dictation`, which is
   the assistant's container (`[device.dictation] engine = "bots"`). Its otto-bots writes it down as it comes
   (streamed: OpenAI realtime transcription on the assistant's Codex sign-in, with the assistant's own language
   settings; Deepgram as its fallback), and the words go back to the request. The relay (sandboxed, no way out to
   the internet), the phone and the Kindle hold no key.
4. The page polls the request (`GET /api/mic/<id>?v=<version>`, `{ "same": 1 }` when nothing is new) and writes what
   was heard into the reply box, after what's already there. **Stop** (`POST /api/mic/<id>/stop`) ends it; the text
   stays in the box to fix and send.

A request is `waiting` (for the phone), `listening`, `done` or `failed` (with why). The phone not dialling in within
six seconds fails it ("the phone didn't pick up"); a page that stops polling for a minute, or a dictation ten minutes
long, is closed, so the microphone is never left on. Android only gives Otto the microphone while the phone is
unlocked with Otto's handle showing; otherwise the request fails saying so.

Only one machine on a hub may serve `dictation`: the relay uses the first it finds.

## Artifacts

The doc button beside ☰ opens the artifact hub's list in a pane over the chat (the hub asks the machine that
forwards `artifacts`, as `x-otto-from: kindle`). Markdown and text are paged in the page itself; images come through
`/artimg/<id>/<n>`. PDFs, and office files through their `preview.pdf`, are shown as page images: `/artpg/<id>/<n>/<page>.png`
goes to that machine's `/artifact-pages/…`, which fetches the PDF once and renders each page on demand with `pdftoppm`
(greyscale, 718 px wide, at most 80 pages), cached under `~/.cache/otto/artifact-pages` for 30 days. HTML and other files
only get a note for now.

Not there yet: starting a chat.
