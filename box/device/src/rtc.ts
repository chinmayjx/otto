// WebRTC for the desktop: a direct path between the phone and this machine whenever one can be made, so the hub
// carries only the setup and the stream doesn't go through it. The page (web/desktop.js) makes an offer with a data
// channel; it comes here through the hub, from the app only:
//
//   POST /rtc  {sdp, what: "desktop"}  →  {sdp}   this machine's answer, its candidates gathered (no trickle)
//
// The data channel then carries the same bytes a desktop WebSocket would (desktop.ts bridges either), encrypted end to
// end (DTLS). Candidates come from STUN (this machine's address as the internet sees it) and its own interfaces: no
// relay of our own, so when no direct path works the page falls back to the WebSocket through the hub, and says so.
// node-datachannel (libdatachannel) is an optional dependency: without it, POST /rtc answers 501 and the page uses the
// hub as before.
import { EventEmitter } from 'node:events';

export const STUN = ['stun:stun.cloudflare.com:3478', 'stun:stun.l.google.com:19302'];
const GATHER_MS = 3000, OPEN_MS = 20_000, MAX = 4, CHUNK = 64 << 10;

let lib: any = null, tried = false;
/** node-datachannel, or null when it isn't installed here. */
export async function rtcLib(): Promise<any> {
  if (!tried) {
    tried = true;
    try { lib = await import('node-datachannel'); } catch { lib = null; }
  }
  return lib;
}

/**
 * A data channel with the face of a `ws` WebSocket, as much of it as desktop.ts uses: on/off 'message' and 'close',
 * send(buffer), close(), ping(), readyState, bufferedAmount.
 */
export class ChannelSocket extends EventEmitter {
  readonly OPEN = 1;
  readyState = 1;
  constructor(private dc: any) {
    super();
    dc.onMessage((m: Buffer | string) => this.emit('message', typeof m === 'string' ? Buffer.from(m) : Buffer.from(m)));
    dc.onClosed(() => this.closed());
    dc.onError(() => this.closed());
  }
  get bufferedAmount(): number { try { return this.dc.bufferedAmount(); } catch { return 0; } }
  send(d: Buffer, _opts?: unknown) {
    if (this.readyState !== 1) return;
    // libdatachannel takes messages up to its maximum size (256 KiB by default): a big read goes in pieces.
    for (let i = 0; i < d.length; i += CHUNK) this.dc.sendMessageBinary(d.subarray(i, i + CHUNK));
  }
  ping() {}
  close(_code?: number, _reason?: string) {
    if (this.readyState !== 1) return;
    try { this.dc.close(); } catch {}
    this.closed();
  }
  private closed() {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.emit('close');
  }
}

let open = 0;

/**
 * Answers a page's offer: its data channel, once open, goes to attach (as a ChannelSocket). Null when WebRTC isn't
 * available here. The connection closes with its channel, or if no channel opens in time.
 */
export async function answer(offer: string, attach: (ch: ChannelSocket) => void, log = console.log): Promise<string | null> {
  const m = await rtcLib();
  if (!m) return null;
  if (open >= MAX) throw new Error('too many direct connections open');
  open++;
  const pc = new m.PeerConnection('otto', { iceServers: STUN });
  let done = false;
  const end = () => {
    if (done) return;
    done = true;
    open--;
    try { pc.close(); } catch {}
  };
  const timer = setTimeout(() => { log('rtc: no channel opened'); end(); }, OPEN_MS);
  pc.onDataChannel((dc: any) => {
    clearTimeout(timer);
    const ch = new ChannelSocket(dc);
    ch.on('close', end);
    const pair = (() => { try { return pc.getSelectedCandidatePair(); } catch { return null; } })();
    log(`rtc: ${dc.getLabel()} open${pair ? ` (${pair.local?.type} ↔ ${pair.remote?.type})` : ''}`);
    attach(ch);
  });
  pc.onStateChange((s: string) => { if (s === 'failed' || s === 'closed') end(); });
  const gathered = new Promise<void>(resolve => {
    pc.onGatheringStateChange((s: string) => { if (s === 'complete') resolve(); });
    setTimeout(resolve, GATHER_MS);
  });
  try {
    pc.setRemoteDescription(offer, 'offer'); // answered by itself (auto-negotiation)
    await gathered;
    const local = pc.localDescription();
    if (!local?.sdp) throw new Error('no answer was made');
    return local.sdp;
  } catch (e) {
    clearTimeout(timer);
    end();
    throw e;
  }
}
