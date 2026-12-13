// Chat providers: another agent's chats in Otto's Chats, through a command that agent's maker (or you) ships, not
// code in Otto. A machine names its providers in its Otto config:
//
//   [providers.opencode]
//   label = "OpenCode"                       // what the app calls them (else the name)
//   command = "node /path/to/otto-provider.mjs --link https://…"   // run with sh, so quote paths with spaces
//   start = false                            // it can't start chats: the app doesn't offer it for a new one
//
// Otto runs `<command> <verb> …` and reads one JSON object from its stdout; a failure is a non-zero exit, with why on
// stderr. A message's text goes in on stdin.
//
//   list [--since MS]                  {sessions: [{id, title?, name?, cwd?, lastActive, state, url?, wake?}]}
//                                      state: busy, idle or "not running"; wake: opening it first needs `open`
//   messages <id> [--limit N] [--before C | --after C] [--full]
//                                      {state, items, cursor, older, …}: a page of the chat's history, as
//                                      docs/messages.md has it. Optional: without it the chat lists and takes
//                                      messages, and has no history in Otto
//   send <id>               (text)     {how?, detail?}
//   start --cwd DIR [--name N] (text)  {id, url?, name?, cwd?, detail?}: a new chat in DIR (it exists), text its first
//                                      message; url: where it opens (else the one its row in list has)
//   open <id>                          {url}: whatever it takes for the chat to answer (its server started), then its link
//   stop <id>                          {stopped, detail?}: the chat's running turn stopped, the chat kept; stopped:
//                                      false when nothing was running. Optional: without it Otto can't stop its chats
//   folders [DIR]                      {dir, folders: [name]}: the folders a new chat can start in, in DIR (default:
//                                      where its chats start), for a provider whose folders aren't this machine's (a
//                                      sandbox's). Optional: without it (a usage error), they're the machine's, and
//                                      start's DIR must exist here; with it, start takes DIR as the provider gave it
//
// The provider keeps its own server's uptime: Otto never starts or stops anything but the command.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { parse } from 'smol-toml';
import { configFile } from './lib.js';

export interface Provider { name: string; label: string; command: string; start: boolean }

/** This machine's providers ([providers.<name>] in its config). */
export function providers(): Provider[] {
  let t: Record<string, any> = {};
  try { t = parse(fs.readFileSync(configFile(), 'utf8')) as Record<string, any>; } catch { return []; }
  return Object.entries(t.providers ?? {}).flatMap(([name, p]: [string, any]) =>
    typeof p?.command === 'string' && p.command.trim() ? [{ name, label: String(p.label ?? name), command: p.command, start: p.start !== false }] : []);
}

export function provider(name: string): Provider | undefined {
  return providers().find(p => p.name === name);
}

/** Runs `<command> ...args` (stdin: input), its JSON answer. */
export function call(p: Provider, args: string[], input = '', timeoutMs = 20_000): Promise<any> {
  return new Promise((resolve, reject) => {
    // sh runs the command as written, with the args after it as "$@": they're never parsed by the shell.
    const child = spawn('/bin/sh', ['-c', `${p.command} "$@"`, p.name, ...args], { stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '', err = '';
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error(`${p.label} didn't answer ${args[0]} in ${timeoutMs / 1000} s`)); }, timeoutMs);
    child.stdout.on('data', d => out += d);
    child.stderr.on('data', d => err += d);
    child.on('error', e => { clearTimeout(timer); reject(e); });
    child.on('close', code => {
      clearTimeout(timer);
      if (code !== 0) return reject(new Error(`${p.label}: ${err.trim().split('\n').pop() || `${args[0]} failed (${code})`}`));
      try { resolve(JSON.parse(out.trim().split('\n').pop() || '{}')); } catch { reject(new Error(`${p.label}: ${args[0]} gave no JSON`)); }
    });
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}
