# Links into the app

An agent can hand the user a link that opens the Otto app at the right place: a file or folder on one of their
machines, a terminal window, a desktop, a chat, a tab of the phone's browser. The link is plain `https`, so it's
clickable in any chat app, and the app claims it on the phone.

```
https://<door>/go/files?machine=<m>&path=<path>          a folder opens in Files, a file in the viewer (its folder behind it)
https://<door>/go/terminal?machine=<m>[&window=<s:@id>]  the machine's Terminal, at that tmux window
https://<door>/go/desktop?machine=<m>                    its Desktop
https://<door>/go/chat?machine=<m>&id=<id>[&agent=<a>]   a chat, woken first if it's asleep (agent: claude by default)
https://<door>/go/browser?tab=<tab id>                   a tab of the phone's browser
```

The route names what opens; everything else is a query parameter, each value URL-encoded whole, so a link is easy
to write by hand: `path` is the file's absolute path as it is, encoded (`/home/me/report (final).md` →
`%2Fhome%2Fme%2Freport%20%28final%29.md`). The app decodes only `%XX` (a `+` stays a plus). `<door>` is the hub's door
(`[phone] door_url` on the hub, `[device] relay` elsewhere). A file that's gone opens the nearest folder that's
still there. The first links (stable 74) carried the machine and target in the path (`/go/<machine>/files/…`); the
app still opens those.

## Making them

```
otto link file <path>              otto link terminal [session:@id]      otto link desktop
otto link chat <id> [--agent A]    otto link tab <tab id>                --device D: another machine's
otto terminal fill "<command>" [--window session:@id]
```

`otto browser open` prints its tab's link. `otto terminal fill` types the command at a prompt, without Enter, in a
window called `otto` in the session the app's terminal opens (`[device] terminal_session`, "phone"; a new window
when that one is busy), and prints the window's link.

## What a link can do

Only take the user somewhere. Nothing in a link runs anything: `terminal fill` has typed the command before the
link exists, and the Enter is the user's. The app opens a link only on the door it's paired with, and only what its
sections could open anyway; links to another hub go on to the browser.

## On the phone

The door's host is the user's own, so it's built in like the artifact hub's public one:
`otto.extraLinkHosts=<artifacts host>,<door host>` in `android/local.properties`, and turned on under
Settings → Apps → Otto → Open by default. A door on the tailnet (`*.ts.net`) is claimed without that. The dev build
claims no links: open one in it with
`otto phone launch io.github.otto.dev --activity io.github.otto.LinkActivity --url '<link>'`.

Opened somewhere without the app (a laptop), the door answers a `/go/` link with a short page that says to open it
on the phone. Off the tailnet the door sits behind Cloudflare Access (service tokens only), which stops a browser
before that page.
