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

Not there yet: the mic (the phone's, through the hub), stopping a turn, starting a chat, artifacts.
