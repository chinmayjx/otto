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
serveBox(tunnel, clips, bots, devices, handle);
if (config.voiceDevice) console.log(`otto-bots: on the device ${config.voiceDevice}`);
const ink = new Ink(config.ink, devices, live);
if (config.ink.name) exposures.site(config.ink.name, ink.handle);
exposures.listen();
ink.listen();
clips.prune();
