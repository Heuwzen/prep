#!/usr/bin/env bun
// Seal private packs: plain pack files -> private.json, which only Arda's passphrase opens (src/07-daily.js).
// It uses daily.json's salt and rounds, so the key a browser keeps after unlocking the daily page opens these
// packs too. Each pack is gzipped, then sealed with AES-GCM, exactly like a daily page. Nobody who has not
// unlocked sees that private packs exist. The plain pack files never go into this repo: keep them outside it.
//
// Usage: bun tools/seal-private.mjs <dir of plain pack .json files> [--out private.json] [--daily daily.json]
// Every run seals all packs in the dir and rewrites private.json, so a pack removed from the dir disappears.
// Passphrase: the macOS Keychain item "prep-daily" (account = $USER). PREP_DAILY_PASS overrides it, for tests only.
import { readdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { gzipSync, gunzipSync } from 'node:zlib';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';

const args = process.argv.slice(2);
const opt = (name, def) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : def; };
const dir = args[0] && !args[0].startsWith('--') ? args[0] : null;
if (!dir) { console.error('usage: bun tools/seal-private.mjs <packs dir> [--out private.json] [--daily daily.json]'); process.exit(1); }
const root = join(import.meta.dir, '..');
const out = opt('--out', join(root, 'private.json'));
const dailyPath = opt('--daily', join(root, 'daily.json'));
if (!existsSync(dailyPath)) { console.error('no daily.json: its salt makes the key, seal the daily page first'); process.exit(2); }
const daily = JSON.parse(readFileSync(dailyPath, 'utf8'));
if (!daily.kdf || !daily.kdf.salt || !daily.kdf.iter || !daily.check) { console.error('daily.json has no kdf or check'); process.exit(2); }

let pass = process.env.PREP_DAILY_PASS;
if (!pass) {
  try {
    pass = execFileSync('security', ['find-generic-password', '-a', process.env.USER, '-s', 'prep-daily', '-w'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  } catch { console.error('no passphrase: add the Keychain item "prep-daily" first (see _Tools/Daily Learning.md in the vault)'); process.exit(2); }
}
pass = pass.trim().normalize('NFC');

const base = await crypto.subtle.importKey('raw', new TextEncoder().encode(pass), 'PBKDF2', false, ['deriveKey']);
const key = await crypto.subtle.deriveKey({ name: 'PBKDF2', salt: new Uint8Array(Buffer.from(daily.kdf.salt, 'base64')), iterations: daily.kdf.iter, hash: 'SHA-256' }, base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
async function seal(obj) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, gzipSync(Buffer.from(JSON.stringify(obj)))));
  return Buffer.concat([iv, ct]).toString('base64');
}
async function unseal(b64) {
  const all = Buffer.from(b64, 'base64');
  const buf = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: all.subarray(0, 12) }, key, all.subarray(12));
  return JSON.parse(gunzipSync(Buffer.from(buf)).toString('utf8'));
}

// The key must open daily.json's check blob: then every browser that unlocked the daily page opens these packs.
try {
  const c = await unseal(daily.check);
  if (!c || c.ok !== 'prep-daily') throw new Error('check');
} catch { console.error('this passphrase does not open daily.json, so phones could not open the private packs'); process.exit(3); }

const names = readdirSync(dir).filter(f => f.endsWith('.json')).sort();
const packs = [];
for (const f of names) {
  const p = JSON.parse(readFileSync(join(dir, f), 'utf8'));
  if (!p.id || !p.title) { console.error(`${f}: a pack needs an id and a title`); process.exit(4); }
  const blob = await seal(p);
  if (JSON.stringify(await unseal(blob)) !== JSON.stringify(p)) { console.error(`${f}: sealed copy does not open back to the same pack`); process.exit(5); }
  packs.push(blob);
}
const body = JSON.stringify({ v: 1, packs });
writeFileSync(out, body);
console.log(`private.json: ${packs.length} pack(s) (${names.join(', ') || 'none'}), ${Math.round(body.length / 1024)} KB, opens with the daily page's key`);
