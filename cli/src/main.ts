#!/usr/bin/env node
// otto: the phone, its browser, the box's desktop and artifacts, for agents and people. Run `otto help`.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { bot } from './bots.js';
import { channel, schedule, send } from './schedules.js';
import { serversCommand, sessions } from './sessions.js';
import { memory } from './memory.js';
import { fileURLToPath, pathToFileURL } from 'node:url';

/** Otto's files: the installed copy's, or the checkout's (this file is cli/dist/main.js). */
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
import { exec } from './exec.js';
import { desktop } from './desktop.js';
import { artifact } from './artifacts.js';
import { devices, setup } from './devices.js';
import { expose, unexpose } from './expose.js';
import { link, terminalFill, doorBase, goLink } from './links.js';
import { loadConfig, session, relay, browser, phone, saveShot, pairing, pairingLink, OttoError } from './lib.js';

const HELP = `otto: the phone, its browser and the box's desktop, for agents and people

Browser (the phone's browser: any tab, yours open in a group of your own):
  otto browser open <url> [--new] [--name N]  open a page (--new: in a new tab; --name: name your group)
  otto browser name <2-3 words>            name your tab group, for the user to find it (rename as the task moves on)
  otto browser snapshot [--depth N]        the page as an accessibility tree, with [ref=eN] for each element
  otto browser click <ref> | --text T | --selector S
  otto browser type <ref> <text> [--submit] [--append]
  otto browser press <key>                 e.g. Enter, Escape, ArrowDown
  otto browser back
  otto browser wait [--text T] [--ms N]
  otto browser eval <js>                   an expression, or a body with return
  otto browser screenshot [--full]         saves a PNG, prints its path
  otto browser tabs [select N | close N | new]  every tab, by group; select N works in that tab (any group's)

Phone:
  otto phone screenshot [--scale 0.5]      saves a JPEG, prints its path and size
  otto phone ui [--all] [--xml]            what's on screen: one line per element, with bounds
  otto phone tap <x> <y> | --text T | --id I | --desc D [--index N]
  otto phone longpress <x> <y> | --text T ... [--ms N]
  otto phone swipe up|down|left|right | <x1> <y1> <x2> <y2> [--ms N]
  otto phone type <text> [--replace]       into the focused field
  otto phone paste <text>                  pasted at the cursor via the clipboard (for fields that misreport their text)
  otto phone clear                         empty the focused field
  otto phone key back|keyboard|home|recents|enter|notifications|quicksettings|dismiss|power|lock|splitscreen
                                           keyboard closes only the keyboard; back on a web page is refused unless the
                                           keyboard is up or --navigate is given (it would leave the page)
  otto phone termux <command> [--cwd D] [--timeout MS]   run it in Termux (bash -c): its stdout, stderr and exit code
                                           (needs Otto's "Run commands in Termux environment" permission, and
                                           allow-external-apps=true in Termux's ~/.termux/termux.properties)
  otto phone wait --text T | --id I | --desc D [--gone] [--timeout MS]
  otto phone launch <package> [--activity A] [--url U] | --url U   (package + activity + url: that screen, with the link)
  otto phone current                       the app in front
  otto phone info                          model, Android, screen, battery, permissions
  otto phone packages [--filter F] [--third-party] [--labels]
  otto phone appinfo <package>
  otto phone install <file.apk>
  otto phone uninstall <package>
  otto phone forcestop <package>
  otto phone logcat [--package P] [--level W] [--grep RE] [--lines N] [--since CURSOR]

Desktop (a machine's windows, read and used; --device D: that machine's, else this one's):
  otto desktop windows                     the apps open and their windows (w123), which is in front
  otto desktop ui [--app A] [--window W] [--menu] [--all] [--depth N]
                                           what's in the windows: one line per element, with [ref=eN] and bounds (the
                                           one in front, unless named. A: a name, id or pid; W: w123, or part of its
                                           title; --menu: a Mac app's menus; --all: what's out of view too)
  otto desktop click <ref> | --text T [--app A] [--index N] | <x> <y> [--double]  [--right]
  otto desktop type <ref>|--text T|- "text" [--append] [--submit]
                                           what a field holds, replaced (--append: added to; --submit: then Enter);
                                           -: as keys, to what has the focus (--app A: in that app)
  otto desktop key <key> [--app A]         e.g. enter, escape, ctrl+s, cmd+s
  otto desktop scroll <ref> | [<ref> | <x> <y>] up|down|left|right [N]     into view; or the wheel there (Linux:
                                           with no place, in the window in front, or --app's)
  otto desktop focus <ref> | <window> | --app A    the keyboard to an element; a window or app to the front
  otto desktop close <window>
  otto desktop screenshot [--app A | --window W] [--full]
                                           saves a PNG, prints its path
                                           On a Mac, what's done to a ref (or with --app) happens where it is, behind
                                           the user's windows. Places, the wheel and keys without --app are their own
                                           pointer and keyboard, and focus on a window takes their screen: only when
                                           an app's elements say nothing, and not while they're using the Mac
                                           On Linux, typing, keys, the wheel and places are the desktop's one pointer
                                           and keyboard, and bring the window to the front

The second screen and status:
  otto show <url>                          open a page in the phone's second screen
  otto close                               close your session's tabs
  otto status                              the phone's links, tabs and sessions
  otto pair [--send] [--box HOST] [--qr]   the Otto app's pairing link for this box (--send: open it on the
                                           phone through its tunnel; --qr: also as a QR code)
  otto artifact publish <file> [--title T] [--description D] [--artifact ID] [--note N]
                                           publish a file for the user (or the next version of one) through the
                                           hub; prints its markdown link. Also: list [query], share|unshare <id>, rm <id>
  otto artifact get <id|link> [--version N] [--out PATH|-] [--force]
                                           download an artifact's file (latest version, or the one asked or
                                           linked) into this folder under its own name; prints its path

Clips (what the user collected on the phone for you: text, screenshots, notes on an artifact):
  otto clip <id>                           the clip: its text, its source, and the paths of its images
  otto clip list [--limit N]               the newest clips
  otto clip rm <id>

Messages to the user (through otto-bots, which holds the channels):
  otto send <channel> <text>               on telegram, otto_voice (spoken on a call, else a notification) or
                                           notify (a phone notification); text from stdin when not given
  otto send notify <text> [--title T] [--link URL] [--tag G]   a notification with its own title; a tap opens the
                                           link (in whichever app takes it); one with a tag replaces the last with it
  otto send telegram --file F [--caption C]   a file, as a photo when it's an image
  otto send <channel> --bot B ...          when several bots have that channel
  otto channel log <channel> [--since 2h] [--lines N]   what was sent and received there, and by whom (a bot,
                                           a scheduled run, a session): look here when the user replies to a
                                           message you don't remember sending

Schedules (a prompt run at a time, as a fresh session on this box; times in [schedules] timezone):
  otto schedule add <name> --at HH:MM [--every day|weekday|weekend|mon,thu] --prompt "…" | --prompt-file F
  otto schedule add <name> --cron "M H dom mon dow" | --once "YYYY-MM-DD HH:MM" --prompt "…"
       [--agent claude|codex] [--cwd DIR] [--model M] [--timeout 30m]
                                           the run sees only its prompt: spell out everything it needs,
                                           including whether and where to tell the user (otto send)
       [--device D [--chat C | --chat-name N] [--no-wake]]
                                           run it on that machine, by its own Otto, with no chat (or as a message
                                           to chat C, or a new chat named N); a machine that's down is woken if
                                           it can be, else you're told
  otto schedule list | show <name> | edit <name> [flags as for add] | pause <name> | resume <name> | rm <name>
  otto schedule run <name>                 run it now
  otto schedule runs [<name>] [--limit N]  recent runs: when, status, transcript
  otto schedule runs <name> <run>          what that run did

Devices (the user's machines on the Otto hub, each linked to it by otto-device):
  otto devices [--json]                    each one: online or offline and since when, host, agents, version
  otto devices rm <name>                   on the hub: forget a device and drop its link
  otto devices invite                      on the hub: a one-use code (30 minutes) that lets a machine join at once
  otto devices joins                       on the hub: machines asking to join, with the six digits each shows
  otto devices approve|deny <id>           on the hub: let one in, or not (the phone asks you too)
  otto setup --hub <hub> [--code C]        make this machine a device: make its key, join the hub (with an invite
                                           code, or once you approve it on the phone), write [device] into the
                                           config, and run otto-device as a service (again: joins again, with a new
                                           key). Options: --name N --port 9401 --pipe-port 9402 --local-port 9334
                                           --no-service --no-agents (leave this machine's agents as they are: a
                                           machine that only serves the hub, or a second device on one machine)

Sessions (the user's agent chats: Claude Code's, Codex's, Antigravity's, and any [providers.<name>] in the config,
a command that lists and opens another agent's chats; --device: on that machine):
  otto sessions list [--device D|all] [--all] [--limit N] [--json]
                                           running ones and those active in the last 3 days (--all: every one),
                                           newest first: id, name and title, folder, last active, busy/idle/not
                                           running, remote (a Remote Control chat); --device all: every online device
  otto sessions search [--device D|all] [--limit N] [--json] <words>
                                           chats whose name, folder or conversation mentions the words (Claude Code,
                                           Codex: what was said; other agents: names), newest first, with a snippet
  otto sessions messages [--device D] [--agent A] <id|name> [--limit N] [--before C | --after C] [--full] [--json]
                                           what was said in a chat (Claude Code, Codex; a provider with a messages
                                           verb): the last 20 items (the user's and other chats' words, the agent's,
                                           its tool calls and their results, cut to 300 characters unless --full),
                                           with its state, model and context used. --before: the page before a
                                           cursor; --after: only what came since one (how a running turn is
                                           followed). --json: the items as docs/messages.md has them
  otto sessions send [--device D] [--require-response] <id|name> [text]
                                           a message into that session (text from stdin when not given), headed
                                           with who sent it: live into a running one, else it's continued in the
                                           background. --require-response: it owes this chat an answer (returns at
                                           once; the answer arrives here as a message; Otto reminds it when it
                                           finishes a turn without one, 3 times, then tells this chat)
  otto sessions send --reply <token> [text]
                                           the answer to a request (its token is in the asking message's first
                                           line), back into the chat that asked, on whichever machine
  otto sessions start [--device D] [--agent A] [--cwd DIR] [--name N] [--model M] [--permission-mode P] [--trust] [text|--empty]
                                           a new chat there, the agent's own (Claude Code: on the folder's Remote
                                           Control server, made or started for it; Codex: in its remote-control
                                           daemon; Antigravity: agy -p; else a provider's), headed like a message,
                                           that answers on its own and opens in the agent's app: prints its link.
                                           --cwd: an existing folder on that machine; the agent names the chat
                                           unless --name; --permission-mode (Claude Code): auto unless given;
                                           --empty (Claude Code): no first message, a chat to type into (once its
                                           Claude is up); --trust (Claude Code): a folder it doesn't trust yet is
                                           trusted for it, as its trust question would be; only when the user asked
                                           for that folder (the app's New chat always trusts: the user typed it)
  otto sessions stop [--device D] [--agent A] <id|name>
                                           stops the chat's running turn and keeps the chat, as its app's stop
                                           does (Claude Code: claude.ai's interrupt, or Esc in its tmux pane; Codex:
                                           turn/interrupt; Antigravity: its step canceled; a provider with a stop
                                           verb). Nothing running is said, not an error. Chats may stop each
                                           other's (not their own). A request the chat owes stays open; its
                                           reminders wait until the chat works again
  otto sessions open [--device D] [--agent A] <session_…|id>
                                           brings a claude.ai chat back so it answers (its Remote Control server
                                           started, or asked to take it back), then prints its link; --agent: a
                                           provider's chat, made ready by its provider (its server started)

Memory (every agent's memory, on every machine, read where it's kept; Otto keeps only a log of changes). Each agent
keeps its own memory as it does; to share what one learned with the others: when you save, change or forget
something worth sharing (about the user, their setup, how they work, a project), log it here; and every so often
(otto memory status: when your last sync is old or changes are waiting), catch up on the others'. You are one of
claude (Claude Code), codex (Codex), antigravity (Antigravity): that's your --as. Where your own memory is:
  claude       its memory folder (your memory instructions say where); refs claude:<folder>/<file>.md
  codex        the memories feature builds your memory from your chats: to keep something, state it plainly in
               the chat ("Remember: …"); there's nothing to log until it shows in otto memory list --agent codex
  antigravity  ~/.gemini/GEMINI.md (no memory tool yet): add or remove a line there; ref antigravity:GEMINI.md
  otto memory list [--agent A] [--device D|all] [--scope global|project] [--project P] [--json]
                                           memories as envelopes: ref, title, kind, global or a project (its git
                                           remote), when it changed. Claude Code: ~/.claude/projects/*/memory and
                                           CLAUDE.md; Codex: ~/.codex/memories (its memories feature) and AGENTS.md;
                                           Antigravity: ~/.gemini/GEMINI.md (and its own memory, when it has one)
  otto memory show [--device D] <ref>      a memory as its agent wrote it
  otto memory search [--agent A] [--device D|all] [--json] <words>
  otto memory log --as <you> --ref <ref> [--op removed] "what changed"
                                           a change to your own memory (one you learned yourself: never one you took
                                           from another agent's, which would go round in circles); --op removed when
                                           you forgot something
  otto memory changes --as <you> [--device D|all] [--all] [--json]
                                           the others' changes since you last synced (all: every machine online's).
                                           To sync: read them, otto memory show the refs that matter to you, put what
                                           you learn in your own memory as you usually do (a removed one: drop it
                                           from yours), then otto memory synced --as <you>. Do it in a background
                                           subagent where you can
  otto memory synced --as <you> [--device D|all]
  otto memory status [--device D|all]      each agent here: when it last synced, how many changes wait
  otto servers [list] [--device D|all] [--json]
                                           the Remote Control servers (claude remote-control in a folder: a device
                                           on claude.ai for that folder's chats), running first: chats, folder
  otto servers start|stop [--device D] <folder>
                                           starts one (in tmux "rcf-…", bringing back its last chat) or stops it
                                           with its chats. A new one: run "claude remote-control" in the folder once

Exposed ports (a port on this machine at a web address of its own, through the hub, behind its login):
  otto expose <port> [--name N]            https://N.<domain> serves 127.0.0.1:<port> here (without --name:
                                           <machine>-<port>); the first machine to ask gets a name, and asking
                                           again moves it to the new port. Only ports exposed here are reachable
  otto expose --list [--json]              every exposed name on the hub: its address, machine and port
  otto unexpose <name>                     takes this machine's name back

Links for the user (they open the Otto app there; a link only takes them somewhere, it never runs anything):
  otto link file <path>                    a folder opens in Files, a file in the viewer
  otto link terminal [session:@id]         the Terminal at a tmux window (this one, inside tmux)
  otto link desktop                        the Desktop
  otto link chat <id> [--agent A]          a chat (woken if it's asleep)
  otto link tab <tab id>                   a tab of the phone's browser (otto browser open prints its link)
                                           --device D: a link to that machine's instead of this one's
  otto terminal fill "<command>" [--window session:@id]
                                           types it at a prompt in this machine's tmux (a window called "otto"
                                           in the app's terminal session, unless --window), without Enter, and
                                           prints that window's link: the user checks it and presses Enter

Another machine:
  otto exec --device D [--cwd DIR] [--timeout S] -- <command>
                                           runs it there (bash -lc; 60 s, up to 600), its output here, its exit
                                           code otto's; the machine logs each run ([device] exec = false
                                           there turns this off)
                                           Quote the command as one string: '~' and '$…' are then that machine's

Bots (chat bots, each one long-running agent conversation on this box; the otto-bots service runs them):
  otto bot add <name> --channel telegram [--cwd DIR] [--model M] [--permission-mode MODE]
                                           the token from @BotFather is read from stdin or a prompt; then pair
  otto bot pair <name> [--reset]           the link (and code) that makes your account the bot's owner
  otto bot voice <name> [--provider openai-realtime|openai-live|android] [--auth api-key|codex] [--model M] [--voice V] [--key] | --off
                                          make the bot your assistant: the Otto app's voice calls reach it
                                          (api-key asks for an OpenAI key on stdin; codex uses the Codex sign-in)
  otto bot list
  otto bot logs <name> [--lines N] [--follow]
  otto bot rm <name>
  otto bot start [<name>]                  otto-bots reads the bots' configs again (starts new ones)
  otto bot export <name> [--out FILE] [--logs] [--sign-ins] [--no-schedules] [--no-memory] [--live]
                                          the bot, its schedules, channel logs, state and memory in one archive (0600;
                                          it holds the bot's tokens, and with --sign-ins Claude's and Codex's logins),
                                          to move it to another machine. The bot must be stopped (--live: a rehearsal)
  otto bot import <file> [--schedules-device D] [--no-schedules] [--as NAME] [--from D] [--start] [--force]
                                          the archive into this machine: a new conversation (the memory says where the
                                          old one is), the home's paths moved, schedules without a device run on D

Your session comes from OTTO_SESSION (set by your agent's adapter).`;

interface Args { _: string[]; [k: string]: any }

/** What agents used to Playwright's tools tend to type. */
const ALIASES: Record<string, string> = { navigate: 'open', goto: 'open', go: 'open', fill: 'type', key: 'press', press_key: 'press', shot: 'screenshot', take_screenshot: 'screenshot', evaluate: 'eval', tab: 'tabs', navigate_back: 'back' };

const BOOLEAN = new Set(['no-wake', 'no-service', 'no-agents', 'is-hub', 'send', 'qr', 'new', 'full', 'submit', 'append', 'all', 'xml', 'replace', 'gone', 'third-party', 'labels', 'json', 'reset', 'follow', 'off', 'key', 'navigate', 'list', 'force', 'empty', 'trust', 'require-response', 'logs', 'sign-ins', 'live', 'no-schedules', 'no-memory', 'menu', 'right', 'double', 'start', 'replace-sign-ins']);

function parseArgs(argv: string[]): Args {
  const a: Args = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const x = argv[i];
    if (x.startsWith('--') && x.length > 2) {
      const [k, v] = x.slice(2).split(/=(.*)/s);
      if (v !== undefined) a[k] = v;
      else if (BOOLEAN.has(k)) a[k] = true;
      else a[k] = argv[++i];
    } else a._.push(x);
  }
  return a;
}

const num = (v: any) => (v === undefined ? undefined : Number(v));
const selector = (a: Args) => ({ text: a.text, id: a.id, desc: a.desc, index: num(a.index) });

async function main(argv: string[]) {
  const config = loadConfig();
  let [group, cmd, ...rest] = argv;
  const a = parseArgs(rest);
  const out = (s: string) => process.stdout.write(s.endsWith('\n') ? s : s + '\n');

  switch (group) {
    case undefined: case 'help': case '--help': case '-h':
      return out(HELP);

    case 'browser': {
      const s = session(config);
      cmd = ALIASES[cmd] ?? cmd;
      const run = (c: string, args: Record<string, unknown> = {}) => browser(config, s, c, args);
      switch (cmd) {
        case 'open': {
          // The relay names the page's tab ("tab: t12"): its link, for the user
          const text = await (await run('open', { url: need(a._[0], 'a URL'), new: a.new, name: a.name })).text();
          return out(text.replace(/^tab: (\S+)$/m, (line, id) => {
            try { return `link: ${goLink(doorBase(), 'browser', { tab: id })}`; } catch { return line; }
          }));
        }
        case 'name': return out(await (await run('name', { name: need(a._.join(' ') || undefined, 'a name') })).text());
        case 'snapshot': return out(await (await run('snapshot', { depth: num(a.depth) })).text());
        case 'click': return out(await (await run('click', { ref: a._[0], text: a.text, selector: a.selector })).text());
        case 'type': return out(await (await run('type', { ref: need(a._[0], 'a ref'), text: need(a._.slice(1).join(' ') || undefined, 'the text'), submit: a.submit, append: a.append })).text());
        case 'press': return out(await (await run('press', { key: need(a._[0], 'a key') })).text());
        case 'back': return out(await (await run('back')).text());
        case 'wait': return out(await (await run('wait', { text: a.text, ms: num(a.ms) })).text());
        case 'eval': return out(await (await run('eval', { js: need(a._.join(' ') || undefined, 'JavaScript') })).text());
        case 'screenshot': {
          const png = Buffer.from(await (await run('screenshot', { full: a.full })).arrayBuffer());
          return out(saveShot(config, 'browser', png, 'png'));
        }
        case 'tabs': {
          const [verb, n] = a._;
          const args = verb === 'select' ? { select: need(n, 'a tab number') } : verb === 'close' ? { close: need(n, 'a tab number') } : verb === 'new' ? { new: true } : {};
          return out(await (await run('tabs', args)).text());
        }
      }
      break;
    }

    case 'phone': {
      const text = async (c: string, args: Record<string, unknown> = {}) => {
        const { result } = await phone(config, c, args);
        out(typeof result === 'string' ? result : JSON.stringify(result, null, 1));
      };
      switch (cmd) {
        case 'screenshot': {
          const scale = num(a.scale) ?? 1;
          const { result, body } = await phone(config, 'screenshot', { scale, format: 'jpg', quality: 80 });
          const file = saveShot(config, 'phone', body!, result.format === 'png' ? 'png' : 'jpg');
          return out(`${file}\n${result.width}x${result.height}${scale < 1 ? ` (scaled by ${scale}: divide image coordinates by ${scale} for taps)` : ''}`);
        }
        case 'ui': return text('ui', { all: a.all, xml: a.xml });
        case 'tap': return text('tap', { x: num(a._[0]), y: num(a._[1]), ...selector(a) });
        case 'longpress': return text('longpress', { x: num(a._[0]), y: num(a._[1]), ...selector(a), ms: num(a.ms) });
        case 'swipe': {
          const [d, ...xy] = a._;
          return text('swipe', /^\d/.test(d ?? '') ? { x1: num(d), y1: num(xy[0]), x2: num(xy[1]), y2: num(xy[2]), ms: num(a.ms) } : { direction: need(d, 'a direction or coordinates'), ms: num(a.ms) });
        }
        case 'type': return text('text', { text: need(a._.join(' ') || undefined, 'the text'), replace: a.replace });
        case 'paste': return text('paste', { text: need(a._.join(' ') || undefined, 'the text') });
        case 'clear': return text('clear');
        case 'key': return text('key', { key: need(a._[0], 'a key'), navigate: a.navigate });
        case 'termux': {
          // A command in Termux (bash -c), its output back here; exits with its exit code.
          const command = need(a._.join(' ') || undefined, 'a command');
          const timeout = num(a.timeout) ?? 60_000;
          const { result } = await phone(config, 'termux', { command, cwd: a.cwd, timeout }, timeout + 15_000);
          if (result.stdout) process.stdout.write(result.stdout.endsWith('\n') ? result.stdout : result.stdout + '\n');
          if (result.stderr) process.stderr.write(result.stderr.endsWith('\n') ? result.stderr : result.stderr + '\n');
          if (Number(result.stdoutOriginalLength) > (result.stdout ?? '').length) process.stderr.write(`(Termux cut the output; it was ${result.stdoutOriginalLength} characters)\n`);
          process.exitCode = typeof result.exitCode === 'number' ? result.exitCode : 1;
          return;
        }
        case 'wait': return text('wait', { ...selector(a), gone: a.gone, timeout: num(a.timeout) ?? 10_000 });
        case 'launch': return text('launch', { package: a._[0], activity: a.activity, url: a.url });
        case 'current': return text('current');
        case 'info': return text('info');
        case 'packages': {
          const { result } = await phone(config, 'packages', { thirdParty: a['third-party'], filter: a.filter, labels: a.labels });
          return out(result.map((p: any) => `${p.package} ${p.version ?? ''} (${p.versionCode})${p.label ? ` "${p.label}"` : ''}${p.system ? ' system' : ''}`).join('\n') || 'none');
        }
        case 'appinfo': return text('appinfo', { package: need(a._[0], 'a package') });
        case 'uninstall': return text('uninstall', { package: need(a._[0], 'a package') });
        case 'forcestop': return text('forcestop', { package: need(a._[0], 'a package') });
        case 'install': {
          const file = need(a._[0], 'an APK');
          const r = await relay(config, 'POST', `/phone/install?name=${encodeURIComponent(path.basename(file))}`, fs.readFileSync(file));
          const { result } = await r.json();
          return out(typeof result === 'string' ? result : JSON.stringify(result));
        }
        case 'logcat': {
          const { body } = await phone(config, 'logcat', { package: a.package, level: a.level, grep: a.grep, lines: num(a.lines), since: a.since, tags: a.tags?.split(',') });
          let log = body ? body.toString('utf8') : '';
          if (log.length > 80_000) log = '…(older lines cut; narrow the query)\n' + log.slice(-80_000);
          const last = log.split('\n').reverse().find(l => /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d\.\d{3}/.test(l));
          return out(`${log || '(no lines)'}\n\ncursor: ${last ? last.slice(0, 23) : a.since ?? ''}`);
        }
      }
      break;
    }

    case 'link':
      return out(link(cmd, a as any));

    case 'terminal':
      if (cmd === 'fill') return out(terminalFill(need(a._.join(' ') || undefined, 'a command'), { window: a.window }));
      break;

    case 'desktop':
      return desktop(config, cmd, a, out);

    case 'show':
      await relay(config, 'POST', `/show?url=${encodeURIComponent(need(cmd, 'a URL'))}`);
      return out('ok');

    case 'close':
      return out(await (await relay(config, 'POST', `/close?session=${encodeURIComponent(session(config).id)}`)).text());

    case 'status': {
      const s = await (await relay(config, 'GET', '/status')).json();
      const me = session(config);
      const cur = s.browser.phones.find((p: any) => p.current);
      out([
        `browser: ${cur ? `connected (${cur.app}, ${Object.keys(cur.tabs).length} tabs)` : 'not connected'}`,
        `device:  ${s.device.connected ? `connected (${s.device.device}, Android ${s.device.android})` : 'not connected'}`,
        `session: ${me.id}${s.sessions[me.id] ? ` (group ${s.sessions[me.id].group}, "${s.sessions[me.id].title}")` : ' (no tabs yet)'}`,
        `sessions: ${Object.keys(s.sessions).length}`,
      ].join('\n'));
      return;
    }

    case 'pair': {
      const a2 = parseArgs(argv.slice(1));
      const link = pairingLink(pairing(a2.box));
      if (a2.send) {
        await phone(config, 'launch', { url: link });
        return out('sent: confirm the pairing on the phone');
      }
      out(link);
      if (a2.qr) {
        const r = spawnSync('qrencode', ['-t', 'ANSIUTF8', link], { stdio: ['ignore', 'inherit', 'inherit'] });
        if (r.error) throw new OttoError('qrencode is not installed (apt install qrencode)');
      }
      return;
    }

    case 'clip': {
      if (cmd === undefined) throw new OttoError('missing a clip id (see otto help)');
      if (cmd === 'list' || cmd === 'ls') {
        const list = await (await relay(config, 'GET', `/clips?limit=${num(a.limit) ?? 20}`)).json();
        return out(list.map((c: any) => `${c.id}  ${when(c.created)}  ${c.images.length} image${c.images.length === 1 ? '' : 's'}  ${from(c.source)}${c.text ? `  "${firstLine(c.text)}"` : ''}`).join('\n') || 'no clips');
      }
      if (cmd === 'rm' || cmd === 'delete') {
        await relay(config, 'DELETE', `/clips/${encodeURIComponent(need(a._[0], 'a clip id'))}`);
        return out('deleted');
      }
      return out(clipText(await localClip(config, await (await relay(config, 'GET', `/clips/${encodeURIComponent(cmd)}`)).json())));
    }

    case 'bot': case 'bots':
      return bot(cmd, a, out);

    case 'send':
      return send(config, parseArgs(argv.slice(1)), out);

    case 'channel': case 'channels':
      return channel(config, cmd, a, out);

    case 'schedule': case 'schedules':
      return schedule(config, cmd, a, out);

    case 'sessions': case 'session':
      return sessions(config, cmd, a, out);
    case 'memory': case 'memories':
      return memory(config, cmd, a, out);

    case 'servers': case 'server':
      // `otto servers --device D` lists: the flags start at the second word.
      return cmd?.startsWith('-') ? serversCommand(config, undefined, parseArgs([cmd, ...rest]), out) : serversCommand(config, cmd, a, out);

    case 'devices': case 'device':
      return devices(config, cmd, a, out);

    case 'exec':
      return exec(config, argv.slice(1), out);

    case 'expose':
      return expose(config, parseArgs(argv.slice(1)), out);

    case 'unexpose':
      return unexpose(config, parseArgs(argv.slice(1)), out);

    case 'setup':
      return setup(config, parseArgs(argv.slice(1)), out);

    // What the installed otto runs everything else as (it brings its own Node): this machine's link to the hub (otto
    // daemon: what the service runs), the eyes MCP server, an agent's session id (agents' configs).
    case 'daemon':
      return void await import(pathToFileURL(path.join(ROOT, 'box/device/dist/main.js')).href);
    case 'eyes':
      return void await import(pathToFileURL(path.join(ROOT, 'mcp/dist/main.js')).href);
    case 'session-id': {
      if (!cmd || !/^[a-z]+$/.test(cmd)) throw new OttoError('otto session-id <agent>');
      return void await import(pathToFileURL(path.join(ROOT, 'adapters', cmd, 'session.mjs')).href);
    }

    case 'artifact': {
      const short: Record<string, string> = { '-t': '--title', '-d': '--description', '-a': '--artifact', '-n': '--note', '-o': '--out', '-f': '--force' };
      try {
        return await artifact(config, parseArgs(argv.slice(1).map(x => short[x] ?? x)), out);
      } catch (e: any) {
        // A hub with no artifacts service yet: the artifact hub's own CLI, over the tailnet, where it's installed.
        if (!/no machine on the hub serves/.test(e.message)) throw e;
        const r = spawnSync('artifact', argv.slice(1), { stdio: 'inherit' });
        if (r.error) throw e;
        process.exitCode = r.status ?? 1;
        return;
      }
    }
  }
  throw new OttoError(`unknown command: otto ${[group, cmd].filter(Boolean).join(' ')} (see otto help)`);
}

/**
 * The clip with its images where this machine can open them: on the hub, its own folder; elsewhere (the folder is
 * the hub's, not here) copies fetched through the link into ~/.cache/otto/clips/<id>.
 */
async function localClip(config: ReturnType<typeof loadConfig>, c: any): Promise<any> {
  if (!c.images?.length || fs.existsSync(path.join(c.dir, c.images[0].file))) return c;
  if (!/^[\w-]{1,32}$/.test(String(c.id))) throw new OttoError(`odd clip id from the hub: ${c.id}`);
  const dir = path.join(os.homedir(), '.cache/otto/clips', c.id);
  fs.mkdirSync(dir, { recursive: true });
  for (const i of c.images) {
    const file = path.basename(String(i.file));
    const to = path.join(dir, file);
    if (!fs.existsSync(to)) {
      const r = await relay(config, 'GET', `/clips/${encodeURIComponent(c.id)}/${encodeURIComponent(file)}`);
      fs.writeFileSync(to, Buffer.from(await r.arrayBuffer()));
    }
  }
  return { ...c, dir };
}

/** A clip, as an agent reads it: the text, the artifact and its notes, the images' paths. */
function clipText(c: any): string {
  const lines = [`Otto clip ${c.id}, ${when(c.created)}, from ${from(c.source)}`];
  if (c.text) lines.push('', c.text.trimEnd());
  const s = c.source ?? {};
  if (s.kind === 'artifact') {
    lines.push('', `Artifact: ${s.title || s.id}${s.version ? ` (v${s.version})` : ''}`);
    if (s.url) lines.push(`Link: ${s.url}`);
    for (const n of s.notes ?? []) lines.push(`- ${n.where ? `${n.where}: ` : ''}${n.text}`);
  }
  if (c.images.length) {
    lines.push('', `${c.images.length === 1 ? 'One image' : `${c.images.length} images`}: open ${c.images.length === 1 ? 'it' : 'each one'} with your image or file tool to see what the user means.`);
    for (const i of c.images) lines.push(`${path.join(c.dir, i.file)}  (${i.width}x${i.height})`);
  }
  return lines.join('\n');
}

function from(s: any): string {
  if (s?.kind === 'artifact') return `the artifact "${s.title || s.id}"`;
  if (s?.kind === 'screen') return `the phone's screen${s.label || s.app ? ` (${s.label ? `${s.label}, ` : ''}${s.app ?? ''})`.replace(', )', ')') : ''}`;
  return 'the phone';
}

const when = (iso: string) => new Date(iso).toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'short' });
const firstLine = (t: string) => { const l = t.trim().split('\n')[0]; return l.length > 60 ? l.slice(0, 59) + '…' : l; };

function need<T>(v: T | undefined, what: string): T {
  if (v === undefined || v === '') throw new OttoError(`missing ${what} (see otto help)`);
  return v;
}

main(process.argv.slice(2)).catch(e => {
  process.stderr.write(`otto: ${e instanceof OttoError ? e.message : e.stack ?? e}\n`);
  process.exitCode = 1;
});
