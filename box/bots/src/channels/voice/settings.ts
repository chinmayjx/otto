// The voice's settings the user tunes from the Otto app (Settings › Voice), so they calibrate it for where they are
// (a noisy street, a quiet room, the loudspeaker) instead of the box hard-coding numbers.
//
// The box owns the list: GET /voice/settings gives each setting with its label, help, kind (choice, slider, switch),
// range or options, current value, and when it applies (which engine, which turn mode). The app draws whatever comes,
// so a new setting needs no new app. POST /voice/settings with {key: value, …} changes them: they're kept in the
// assistant's voice config and apply from the next call; turn detection and noise reduction also apply at once to a
// gpt-realtime call that's on, so the user can calibrate mid-call.
import type { ChannelConfig } from '../../config.js';

export interface Option { value: string; label: string }
export interface Setting {
  key: string;
  label: string;
  help: string;
  kind: 'choice' | 'slider' | 'switch';
  value: string | number | boolean;
  options?: Option[];
  min?: number; max?: number; step?: number; unit?: string;
  /** Shown only while these other settings have one of these values. */
  when?: Record<string, (string | boolean)[]>;
}

/** gpt-realtime's voices. gpt-live picks its own. */
const VOICES = ['marin', 'cedar', 'alloy', 'ash', 'ballad', 'coral', 'echo', 'sage', 'shimmer', 'verse'];
const REALTIME = ['openai-realtime', 'openai-live']; // gpt-live falls back to gpt-realtime's settings

export interface Hearing { threshold: number; silenceMs: number; noise: string }
/** Where the mic is: near (the phone in hand: Transcribe, the Otto app's own mic) or far (the phone across the room,
 *  listening for the Kindle). Each has its own hearing. */
export type Mic = 'near' | 'far';
const HEARING: Record<Mic, Hearing> = {
  // A pause long enough that a breath doesn't end a phrase (each phrase is written down alone: short ones lose their
  // context and come out mangled), and no noise reduction: near-field took a phone on a stand (-31 dBFS) for noise
  // and dropped most of what was said, at any speech bar; without it 0.3 to 0.5 heard it all
  near: { threshold: 0.3, silenceMs: 800, noise: 'off' },
  // A low bar and no noise reduction, which took a distant voice for noise and dropped whole phrases
  far: { threshold: 0.2, silenceMs: 500, noise: 'off' },
};

/** Dictation's hearing for a mic, from this config, with the defaults where it sets none. */
export function dictation(c: ChannelConfig, mic: Mic = 'near'): Hearing {
  const all = (c.dictation ?? {}) as Record<string, unknown>;
  // The first version kept one hearing, the Kindle's, flat
  const d = (all[mic] ?? (mic === 'far' && 'threshold' in all ? all : {})) as Record<string, unknown>;
  const def = HEARING[mic];
  return {
    threshold: typeof d.threshold === 'number' ? d.threshold : def.threshold,
    silenceMs: typeof d.silenceMs === 'number' ? d.silenceMs : def.silenceMs,
    noise: typeof d.noise === 'string' ? d.noise : def.noise,
  };
}

/** The settings, with the values in this config (OpenAI's defaults where it sets none). */
export function describe(c: ChannelConfig): Setting[] {
  const td = (c.turnDetection ?? {}) as Record<string, unknown>;
  const nr = c.noiseReduction === null ? 'off' : String((c.noiseReduction as any)?.type ?? 'far_field');
  const realtime = { provider: REALTIME };
  const near = dictation(c, 'near'), far = dictation(c, 'far');
  return [
    { key: 'provider', label: 'Voice engine', kind: 'choice', value: String(c.provider ?? 'openai-realtime'),
      help: 'Live listens and talks at once and takes turns by itself, but has no settings: in a noisy place it can keep '
        + 'listening. Realtime takes turns by the settings below. The phone\'s own speech is the most basic.',
      options: [
        { value: 'openai-live', label: 'Live (full duplex)' },
        { value: 'openai-realtime', label: 'Realtime (tunable)' },
        { value: 'android', label: 'This phone\'s own speech' },
      ] },
    { key: 'turnMode', label: 'When your turn ends', kind: 'choice', value: String(td.type ?? 'server_vad'), when: realtime,
      help: 'After a pause: you\'re done when you go quiet for the time below. When you finish a thought: a model '
        + 'judges from your words whether you\'re done.',
      options: [{ value: 'server_vad', label: 'After a pause' }, { value: 'semantic_vad', label: 'When you finish a thought' }] },
    { key: 'threshold', label: 'Noise rejection', kind: 'slider', value: Number(td.threshold ?? 0.5), min: 0.3, max: 0.95, step: 0.05,
      when: { ...realtime, turnMode: ['server_vad'] },
      help: 'How clearly something has to be speech to count. Higher ignores more street noise but needs you to speak up; '
        + 'lower catches quiet speech but noise can start a turn. 0.5 is OpenAI\'s default.' },
    { key: 'silenceMs', label: 'Pause before it answers', kind: 'slider', value: Number(td.silence_duration_ms ?? 500), min: 200, max: 1500, step: 50,
      unit: 'ms', when: { ...realtime, turnMode: ['server_vad'] },
      help: 'How long you have to be quiet before it answers. Longer lets you pause mid-sentence; shorter answers faster.' },
    { key: 'eagerness', label: 'How soon it answers', kind: 'choice', value: String(td.eagerness ?? 'auto'),
      when: { ...realtime, turnMode: ['semantic_vad'] },
      help: 'Low waits longer for you to finish; high answers as soon as you might be done.',
      options: ['low', 'medium', 'high', 'auto'].map(v => ({ value: v, label: v[0].toUpperCase() + v.slice(1) })) },
    { key: 'noise', label: 'Noise reduction', kind: 'choice', value: nr, when: realtime,
      help: 'Near: the phone is close to your mouth, or a headset. Far: the phone is away from you, on the loudspeaker.',
      options: [{ value: 'near_field', label: 'Near (phone close, headset)' }, { value: 'far_field', label: 'Far (loudspeaker)' }, { value: 'off', label: 'Off' }] },
    { key: 'interrupt', label: 'Stop when I talk over it', kind: 'switch', value: td.interrupt_response !== false, when: realtime,
      help: 'Whether talking while it speaks cuts it off.' },
    { key: 'voice', label: 'Voice', kind: 'choice', value: String(c.voice ?? 'marin'), when: realtime,
      help: 'How Realtime sounds (Live picks its own).',
      options: VOICES.map(v => ({ value: v, label: v[0].toUpperCase() + v.slice(1) })) },
    { key: 'wakeThreshold', label: 'Wake threshold', kind: 'slider', value: Number(c.wakeThreshold ?? 0.5), min: 0.3, max: 0.95, step: 0.05,
      when: { provider: ['openai-live'] },
      help: 'How clearly something has to be speech to wake Live up (its wake_policy). Higher keeps street noise from '
        + 'waking it; you may have to speak up to start. 0.5 is OpenAI\'s default.' },
    { key: 'idleTimeout', label: 'Standby after silence', kind: 'slider', value: Number(c.idleTimeout ?? 0), min: 0, max: 60, step: 5,
      unit: 's', when: { provider: ['openai-live'] },
      help: 'After this long with no speech, Live stops listening until speech wakes it again, so noise between your '
        + 'questions isn\'t taken in. 0 keeps it listening the whole call.' },
    { key: 'ackFiller', label: 'Say a word as it hands off', kind: 'switch', value: c.ackFiller !== false, when: { provider: ['openai-live'] },
      help: 'Whether Live says something short ("On it") when it passes work on.' },
    // Dictation has its own, apart from calls (nothing to interrupt), one for each mic: the phone in hand, and the
    // phone across the room listening for the Kindle. They apply from the next dictation.
    ...hearing('mic', 'Dictation', near, 'Transcribe and the Otto app\'s mic: the phone in your hand.'),
    ...hearing('kindle', 'Kindle dictation', far, 'The Kindle\'s mic: the phone, often across the room.'),
  ];
}

/** One mic's dictation settings: keys <prefix>Threshold, <prefix>SilenceMs, <prefix>Noise. */
function hearing(prefix: string, label: string, h: Hearing, where: string): Setting[] {
  return [
    { key: `${prefix}Threshold`, label: `${label}: speech bar`, kind: 'slider', value: h.threshold, min: 0.05, max: 0.9, step: 0.05,
      help: `${where} How clearly something has to be speech to be written down. Lower hears a distant or quiet voice; `
        + 'too low and noise turns into words.' },
    { key: `${prefix}SilenceMs`, label: `${label}: pause that ends a phrase`, kind: 'slider', value: h.silenceMs, min: 200, max: 2000, step: 50,
      unit: 'ms', help: `${where} Each phrase is written down on its own: longer keeps a sentence together (better words); `
        + 'shorter shows text sooner.' },
    { key: `${prefix}Noise`, label: `${label}: noise reduction`, kind: 'choice', value: h.noise,
      help: `${where} Near suits a phone close to your mouth; off hears a distant voice best (noise reduction can take it for noise).`,
      options: [{ value: 'near_field', label: 'Near (phone close)' }, { value: 'far_field', label: 'Far' }, { value: 'off', label: 'Off' }] },
  ];
}

/** Applies {key: value, …} to the config, checked against describe(); throws on anything wrong. */
export function apply(c: ChannelConfig, patch: Record<string, unknown>): void {
  const all = new Map(describe(c).map(s => [s.key, s]));
  const v: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(patch)) {
    const s = all.get(key);
    if (!s) throw new Error(`no setting "${key}"`);
    if (s.kind === 'switch' && typeof value !== 'boolean') throw new Error(`${key}: on or off`);
    if (s.kind === 'choice' && !s.options!.some(o => o.value === value)) throw new Error(`${key}: one of ${s.options!.map(o => o.value).join(', ')}`);
    if (s.kind === 'slider' && (typeof value !== 'number' || !(value >= s.min! && value <= s.max!))) throw new Error(`${key}: ${s.min} to ${s.max}`);
    v[key] = value;
  }
  if (v.provider === 'openai-live' && c.auth !== 'codex') throw new Error('Live needs the Codex sign-in (otto bot voice <bot> --auth codex)');
  const now = Object.fromEntries(describe(c).map(s => [s.key, s.value]));
  const x = { ...now, ...v };
  if ('provider' in v) c.provider = x.provider;
  if ('voice' in v) c.voice = x.voice;
  if ('ackFiller' in v) c.ackFiller = x.ackFiller;
  if ('wakeThreshold' in v) c.wakeThreshold = x.wakeThreshold;
  if ('idleTimeout' in v) {
    if (x.idleTimeout !== 0 && Number(x.idleTimeout) < 5) throw new Error('idleTimeout: 0 (off) or 5 to 60');
    c.idleTimeout = x.idleTimeout;
  }
  for (const [prefix, mic] of [['mic', 'near'], ['kindle', 'far']] as const) {
    if (![`${prefix}Threshold`, `${prefix}SilenceMs`, `${prefix}Noise`].some(k => k in v)) continue;
    const old = (c.dictation ?? {}) as Record<string, unknown>;
    const both = { near: dictation(c, 'near'), far: dictation(c, 'far'), ...('threshold' in old ? {} : old) };
    both[mic] = { threshold: x[`${prefix}Threshold`] as number, silenceMs: x[`${prefix}SilenceMs`] as number, noise: x[`${prefix}Noise`] as string };
    c.dictation = { near: both.near, far: both.far };
  }
  if ('noise' in v) c.noiseReduction = x.noise === 'off' ? null : { type: x.noise };
  if (['turnMode', 'threshold', 'silenceMs', 'eagerness', 'interrupt'].some(k => k in v)) {
    c.turnDetection = x.turnMode === 'semantic_vad'
      ? { type: 'semantic_vad', eagerness: x.eagerness, interrupt_response: x.interrupt, create_response: true }
      : { type: 'server_vad', threshold: x.threshold, prefix_padding_ms: 300, silence_duration_ms: x.silenceMs,
        interrupt_response: x.interrupt, create_response: true };
  }
}
