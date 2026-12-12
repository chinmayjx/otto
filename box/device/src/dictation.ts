// Dictation's engine: speech to text for the hub (box/relay/src/dictation.ts), on the machine that holds the
// Deepgram key. The hub's relay may have no way out to the internet (a sandbox) and must not hold the key, so it
// passes the audio it's sent here, on "dictation" pipes, and gets the words back.
//
// One WebSocket per dictation (GET /transcribe): binary frames in are the audio (16-bit mono PCM at 24 kHz), a text
// frame {"type":"stop"} says it's over; out come {"type":"draft","text"} (the phrase being written down, replacing
// the draft before it), {"type":"final","text"} (a phrase's final text), {"type":"error","message"} and, last,
// {"type":"done"}. Deepgram's live Nova-3 does the listening, streamed, so the words come while the user speaks.
//
// The key: [device.dictation] deepgram_key_file names a file with the key alone or a DEEPGRAM_API_KEY=… line, read at
// each dictation (a new key needs no restart). It never leaves this machine; transcripts never go to the log.
import fs from 'node:fs';
import http from 'node:http';
import WebSocket, { WebSocketServer } from 'ws';

export const RATE = 24_000;
const DEEPGRAM = `wss://api.deepgram.com/v1/listen?model=nova-3&encoding=linear16&sample_rate=${RATE}&channels=1`
  + '&interim_results=true&smart_format=true&endpointing=400';
/** How long finishing waits for the last phrase's text. */
const FLUSH_MS = 6000;

export function keyFrom(file: string): string | null {
  try {
    const text = fs.readFileSync(file, 'utf8');
    const m = text.match(/^\s*DEEPGRAM_API_KEY\s*=\s*(\S+)/m);
    return (m ? m[1].replace(/^["']|["']$/g, '') : text.trim()) || null;
  } catch { return null; }
}

/** The engine's server, for the hub's "dictation" pipes (emit 'connection' with each). `url`: Deepgram's, or a test's. */
export function dictationServer(keyFile: string, log: (m: string) => void = console.log, url = DEEPGRAM): http.Server {
  const server = http.createServer((_req, res) => { res.writeHead(404, { 'content-type': 'text/plain' }); res.end('not found\n'); });
  const wss = new WebSocketServer({ noServer: true, maxPayload: 1 << 20 });
  server.on('upgrade', (req, sock, head) => {
    if (!req.url?.startsWith('/transcribe')) return void sock.destroy();
    wss.handleUpgrade(req, sock, head, ws => listen(ws, keyFile, log, url));
  });
  return server;
}

function listen(client: WebSocket, keyFile: string, log: (m: string) => void, url: string) {
  const say = (o: object) => { if (client.readyState === WebSocket.OPEN) client.send(JSON.stringify(o)); };
  const end = (error?: string) => {
    if (error) say({ type: 'error', message: error });
    say({ type: 'done' });
    client.close();
  };
  const key = keyFrom(keyFile);
  if (!key) return end(`no Deepgram key on the hub (${keyFile})`);
  const started = Date.now();
  let bytes = 0, over = false;
  const waiting: Buffer[] = []; // audio that came before Deepgram answered
  const dg = new WebSocket(url, { headers: { authorization: `Token ${key}` }, handshakeTimeout: 10_000 });
  const finish = (error?: string) => {
    if (over) return;
    over = true;
    clearInterval(alive);
    log(`dictation: ${error ? `failed (${error})` : 'done'}: ${Math.round(bytes / (RATE * 2))} s of audio in ${Math.round((Date.now() - started) / 1000)} s`);
    dg.terminate();
    end(error);
  };
  // Deepgram closes a stream that's quiet for ten seconds: keep it open between phrases.
  const alive = setInterval(() => { if (dg.readyState === WebSocket.OPEN) dg.send(JSON.stringify({ type: 'KeepAlive' })); }, 5000);
  dg.on('open', () => { for (const b of waiting.splice(0)) dg.send(b); });
  dg.on('unexpected-response', (_r, res) => finish(res.statusCode === 401 || res.statusCode === 403 ? 'Deepgram refused the key' : `Deepgram said ${res.statusCode}`));
  dg.on('error', e => finish(`Deepgram: ${e.message.replace(/Token \S+/g, 'Token …').slice(0, 200)}`));
  dg.on('close', () => finish());
  dg.on('message', d => {
    let e: any;
    try { e = JSON.parse(String(d)); } catch { return; }
    if (e.type !== 'Results') return;
    const t = String(e.channel?.alternatives?.[0]?.transcript ?? '').trim();
    if (e.is_final) { if (t) say({ type: 'final', text: t }); say({ type: 'draft', text: '' }); } else say({ type: 'draft', text: t });
  });
  client.on('message', (d, binary) => {
    if (over) return;
    if (binary) {
      const b = d as Buffer;
      bytes += b.length;
      if (dg.readyState === WebSocket.OPEN) dg.send(b); else if (waiting.length < 200) waiting.push(b);
      return;
    }
    let e: any;
    try { e = JSON.parse(String(d)); } catch { return; }
    if (e.type !== 'stop') return;
    // Deepgram sends the last results, then closes (finish); if it never does, the dictation ends anyway
    if (dg.readyState === WebSocket.OPEN) dg.send(JSON.stringify({ type: 'CloseStream' })); else return finish();
    setTimeout(() => finish(), FLUSH_MS).unref();
  });
  client.on('close', () => finish());
  client.on('error', () => finish());
}
