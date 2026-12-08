#!/usr/bin/env node
// Sets Claude Code up to use Otto, for every session of this user:
//   - otto's session id comes from this adapter (OTTO_SESSION_COMMAND in ~/.claude/settings.json's env);
//   - `otto send` is allowed without a prompt (Bash(otto send:*)): a chat nobody is watching can still reply. Nothing
//     else of otto's is: every other otto command goes through Claude's own checks (an older, broader Bash(otto:*) is
//     taken out);
//   - the eyes MCP server is registered (user scope);
//   - Otto's instructions are in ~/.claude/CLAUDE.md, between markers.
// It checks Claude's own login but never touches it.
import fs from 'node:fs';
import path from 'node:path';
import { OTTO, HOME, installInstructions, write } from '../lib.mjs';

const settingsFile = path.join(HOME, '.claude/settings.json');
const settings = fs.existsSync(settingsFile) ? JSON.parse(fs.readFileSync(settingsFile, 'utf8')) : {};
settings.env = { ...settings.env, OTTO_SESSION_COMMAND: `node ${path.join(OTTO, 'adapters/claude/session.mjs')}` };
settings.permissions ??= {};
settings.permissions.allow = [...new Set([...(settings.permissions.allow ?? []).filter(r => r !== 'Bash(otto:*)'), 'Bash(otto send:*)'])];
write(settingsFile, JSON.stringify(settings, null, 2) + '\n');
console.log(`settings: ${settingsFile} (session command, Bash(otto send:*) allowed)`);

// User-scope MCP servers live in ~/.claude.json (what `claude mcp add --scope user` writes).
const eyes = path.join(OTTO, 'mcp/dist/main.js');
const stateFile = path.join(HOME, '.claude.json');
const state = fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile, 'utf8')) : {};
// The Node running this: on a machine whose own node is too old, the one Otto was set up with.
state.mcpServers = { ...state.mcpServers, 'otto-eyes': { type: 'stdio', command: process.execPath, args: [eyes], env: {} } };
write(stateFile, JSON.stringify(state, null, 2) + '\n');
console.log(`MCP: otto-eyes -> ${process.execPath} ${eyes} (${stateFile})`);

const instructions = path.join(HOME, '.claude/CLAUDE.md');
installInstructions(instructions);
console.log(`instructions: ${instructions}`);

if (!fs.existsSync(path.join(HOME, '.claude/.credentials.json'))) console.log('Claude Code is not logged in yet: run `claude` and log in.');
