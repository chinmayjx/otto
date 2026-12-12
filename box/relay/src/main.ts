#!/usr/bin/env node
// otto-relay: the box's side of the phone. Holds the phone's tunnel on the box's tailnet address and serves the
// phone's browser and device API to agents on 127.0.0.1. See api.ts for the local API.
import { loadConfig } from './config.js';
import { Sessions } from './sessions.js';
import { Browser } from './browser.js';
import { Device } from './device.js';
import { PhoneKeys } from './phone-keys.js';
import { Tunnel } from './tunnel.js';
import { Clips } from './clips.js';
import { serve, serveBox } from './api.js';
import { Devices } from './devices.js';
import { Exposures } from './expose.js';
import { LiveChats } from './live.js';
import { Dictations } from './dictation.js';
import { Ink } from './ink.js';

const config = loadConfig();
const sessions = new Sessions(config.stateFile);
const devices = new Devices(config.devicesFile, config.devicesState);
const tunnel = new Tunnel(config.token, console.log, devices, new PhoneKeys(config.phoneKeysFile), config.requireKey);
devices.attach(tunnel);
const live = new LiveChats();
live.attach(tunnel);
const exposures = new Exposures(config.expose);
exposures.attach(tunnel);
const browser = new Browser(tunnel, sessions);
const device = new Device(tunnel);
const clips = new Clips(config.clipsDir);

tunnel.listen(config.tailnetHost, config.tunnelPort, config.pipePort);
if (config.doorPort) tunnel.listenDoor(config.doorHost, config.doorPort);
const bots = { port: config.voicePort, device: config.voiceDevice, devices };
const { handle } = serve(config.localPort, browser, device, sessions, clips, devices, bots, exposures);
serveBox(tunnel, clips, bots, devices, handle, console.log, (req, sock, head) => dictations.attach(req, sock, head));
if (config.voiceDevice) console.log(`otto-bots: on the device ${config.voiceDevice}`);
// Dictation (dictation.ts): the phone listens, the machine with the Deepgram key writes it down, the Kindle pages read it
const dictations = new Dictations({
  askPhone: id => device.run('dictate', { id }, { timeoutMs: 8000 }),
  enginePipe: () => {
    const d = [...tunnel.devices.values()].find(x => Array.isArray(x.info.serves) && x.info.serves.includes('dictation'));
    return d ? tunnel.openPipe(d, 'dictation') : Promise.reject(new Error("No machine does the hub's dictation ([device.dictation] on the hub's host)"));
  },
});
const ink = new Ink(config.ink, devices, live, console.log, dictations);
if (config.ink.name) exposures.site(config.ink.name, ink.handle);
exposures.listen();
ink.listen();
clips.prune();
