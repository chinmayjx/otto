// Waking a device that's down, for a schedule aimed at it. Today: an EC2 instance, started through AWS's API with the
// machine's own role (its instance metadata), so nothing secret is kept here. The role needs ec2:StartInstances on
// that instance only. Which devices can be woken, and how, is [wake.<device>] in the Otto config:
//
//   [wake.otto-poc]
//   ec2 = "i-0123456789abcdef0"
//   region = "ap-south-1"
import crypto from 'node:crypto';

export interface WakeSetting { ec2?: string; region?: string }

const IMDS = 'http://169.254.169.254';

async function credentials() {
  const token = await (await fetch(`${IMDS}/latest/api/token`, { method: 'PUT', headers: { 'x-aws-ec2-metadata-token-ttl-seconds': '300' } })).text();
  const h = { 'x-aws-ec2-metadata-token': token };
  const role = (await (await fetch(`${IMDS}/latest/meta-data/iam/security-credentials/`, { headers: h })).text()).trim().split('\n')[0];
  if (!role) throw new Error('this machine has no AWS role');
  const c = await (await fetch(`${IMDS}/latest/meta-data/iam/security-credentials/${role}`, { headers: h })).json();
  return { key: c.AccessKeyId as string, secret: c.SecretAccessKey as string, token: c.Token as string };
}

const sha = (s: string) => crypto.createHash('sha256').update(s).digest('hex');
const hmac = (k: crypto.BinaryLike, s: string) => crypto.createHmac('sha256', k).update(s).digest();

/** One EC2 API call (the query API), signed with SigV4. */
async function ec2(region: string, params: Record<string, string>): Promise<string> {
  const c = await credentials();
  const host = `ec2.${region}.amazonaws.com`;
  const body = new URLSearchParams({ ...params, Version: '2016-11-15' }).toString();
  const now = new Date().toISOString().replace(/[:-]|\.\d{3}/g, '');
  const day = now.slice(0, 8);
  const headers: Record<string, string> = {
    'content-type': 'application/x-www-form-urlencoded; charset=utf-8',
    host, 'x-amz-date': now, 'x-amz-security-token': c.token,
  };
  const names = Object.keys(headers).sort();
  const canonical = ['POST', '/', '', ...names.map(n => `${n}:${headers[n]}`), '', names.join(';'), sha(body)].join('\n');
  const scope = `${day}/${region}/ec2/aws4_request`;
  const toSign = ['AWS4-HMAC-SHA256', now, scope, sha(canonical)].join('\n');
  const key = hmac(hmac(hmac(hmac(`AWS4${c.secret}`, day), region), 'ec2'), 'aws4_request');
  const signature = crypto.createHmac('sha256', key).update(toSign).digest('hex');
  const r = await fetch(`https://${host}/`, {
    method: 'POST', body,
    headers: { ...headers, authorization: `AWS4-HMAC-SHA256 Credential=${c.key}/${scope}, SignedHeaders=${names.join(';')}, Signature=${signature}` },
  });
  const text = await r.text();
  if (!r.ok) throw new Error(`AWS said ${r.status}: ${(text.match(/<Message>([^<]*)/)?.[1] ?? text).slice(0, 200)}`);
  return text;
}

/** Starts the device's machine; what happened, in words. Throws when it can't. */
export async function wake(name: string, w: WakeSetting | undefined): Promise<string> {
  if (!w?.ec2) throw new Error(`${name} can't be woken: no [wake.${name}] in the Otto config`);
  const xml = await ec2(w.region ?? 'ap-south-1', { Action: 'StartInstances', 'InstanceId.1': w.ec2 });
  const state = xml.match(/<currentState>[\s\S]*?<name>([^<]*)/)?.[1] ?? '?';
  return `started ${name}'s instance (${state})`;
}
