#!/usr/bin/env node
// HGhub Action downloader: fetch HLS playback on a GitHub runner (no local proxy),
// download segments, decrypt AES-128, merge TS, optional remux to MP4 with ffmpeg.
// Zero third-party dependencies: Node builtins only.
import https from 'node:https';
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const BASE = 'https://huangguoai.com';
const REFERER = 'https://huangguoai.com/';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';
const OUT_ROOT = path.resolve(process.env.OUT_DIR || 'action-output');
const VIDEO_ID = (process.env.VIDEO_ID || '').trim();
const EPISODES = (process.env.EPISODES || '1').trim();
const CATEGORY = (process.env.CATEGORY || '').trim();
const CONCURRENCY = Math.max(1, Math.min(16, Number(process.env.CONCURRENCY || 8)));
const KEEP_TS = process.env.KEEP_TS !== '0';
const REMUX_MP4 = process.env.REMUX_MP4 !== '0';
const RETRY = Math.max(0, Number(process.env.RETRY || 3));
const TIMEOUT_MS = Math.max(5000, Number(process.env.TIMEOUT_MS || 30000));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function sanitize(name) {
  return String(name || 'untitled').replace(/[\\/:*?"<>|\r\n\t]/g, '_').trim().replace(/\.+$/, '').slice(0, 80) || 'untitled';
}

function resolveUrl(base, rel) {
  if (!rel) return '';
  if (/^https?:\/\//i.test(rel)) return rel;
  return new URL(rel, base).toString();
}

function requestOnce(url, { method = 'GET', headers = {}, body = null, timeout = TIMEOUT_MS } = {}) {
  return new Promise((resolve, reject) => {
    let lib = /^https:/i.test(url) ? https : http;
    const u = new URL(url);
    const req = lib.request(u, {
      method,
      headers: {
        'Referer': REFERER,
        'User-Agent': UA,
        'Accept': 'application/json, */*',
        ...headers,
      },
      timeout,
    }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        return resolve(requestOnce(resolveUrl(url, res.headers.location), { method, headers, body, timeout }));
      }
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, buffer: Buffer.concat(chunks) }));
    });
    req.on('timeout', () => req.destroy(new Error('request timeout')));
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

async function request(url, options = {}) {
  let lastErr;
  for (let i = 0; i <= RETRY; i++) {
    try {
      const res = await requestOnce(url, options);
      if (res.status >= 200 && res.status < 300) return res;
      lastErr = new Error(`HTTP ${res.status}`);
    } catch (e) {
      lastErr = e;
    }
    if (i < RETRY) await sleep(500 * (i + 1));
  }
  throw lastErr || new Error('request failed');
}

async function api(path, { method = 'GET', query = {}, body = null } = {}) {
  const u = new URL(path, BASE);
  for (const [k, v] of Object.entries(query)) u.searchParams.set(k, String(v));
  const headers = { Accept: 'application/json' };
  let payload = null;
  if (body !== null) {
    headers['Content-Type'] = 'application/json';
    payload = Buffer.from(JSON.stringify(body));
  }
  const res = await request(u.toString(), { method, headers, body: payload });
  let json;
  try { json = JSON.parse(res.buffer.toString('utf8')); }
  catch { throw new Error('invalid JSON from API'); }
  if (json.status !== 1) throw new Error(`API error: status=${json.status} msg=${json.msg || ''}`);
  return json;
}

// CDN nodes occasionally fail TLS/handshake on a specific host (e.g. tp1).
// Try tp1..tp8 by swapping the numeric prefix of a host like tp1.hfdqcn.cn.
let rememberedNode = null;
function withNode(url, n) {
  const u = new URL(url);
  u.hostname = u.hostname.replace(/^(tp)\d+(\.)/i, `$1${n}$2`);
  return u.toString();
}
async function fetchBinaryRobust(url) {
  const m = /^(https?:\/\/)(tp)(\d+)(\.[^/]+)(\/.*)$/i.exec(url);
  const candidates = [];
  if (m && rememberedNode) candidates.push(rememberedNode);
  candidates.push(null); // original host first (or after remembered)
  if (m) {
    const cur = Number(m[3]);
    for (let n = 1; n <= 8; n++) if (n !== cur) candidates.push(n);
  }
  let lastErr;
  for (const node of candidates) {
    const target = node ? withNode(url, node) : url;
    try {
      const res = await request(target, { timeout: TIMEOUT_MS });
      if (node && m) rememberedNode = node;
      return res.buffer;
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr || new Error('download failed');
}

function parseM3U8(text, baseUrl) {
  const lines = text.split(/\r?\n/).map((l) => l.trim());
  let key = null;
  let iv = null;
  const segments = [];
  for (const line of lines) {
    if (/^#EXT-X-KEY:/i.test(line)) {
      const uriM = /URI="([^"]+)"/i.exec(line) || /URI=([^,]+)/i.exec(line);
      const ivM = /IV=0[xX]([0-9a-fA-F]{32})/i.exec(line);
      const methodM = /METHOD=([^,]+)/i.exec(line);
      key = { uri: uriM ? resolveUrl(baseUrl, uriM[1]) : '', method: methodM ? methodM[1].trim() : '' };
      if (ivM) iv = Buffer.from(ivM[1], 'hex');
    } else if (line && !line.startsWith('#')) {
      segments.push(resolveUrl(baseUrl, line));
    }
  }
  return { key, iv, segments };
}

async function downloadPlaylist(m3u8Url) {
  const res = await request(m3u8Url);
  let text = res.buffer.toString('utf8');
  // master playlist -> pick first variant
  if (/#EXT-X-STREAM-INF/i.test(text)) {
    const lines = text.split(/\r?\n/);
    let pick = '';
    for (let i = 0; i < lines.length; i++) {
      if (/^#EXT-X-STREAM-INF/i.test(lines[i].trim())) {
        for (let j = i + 1; j < lines.length; j++) {
          const t = lines[j].trim();
          if (t && !t.startsWith('#')) { pick = t; break; }
        }
        if (pick) break;
      }
    }
    if (!pick) throw new Error('master playlist has no variant');
    const variant = resolveUrl(m3u8Url, pick);
    return downloadPlaylist(variant);
  }
  return { text, url: m3u8Url };
}

async function decryptAES128(data, key, iv) {
  if (!key || key.length !== 16) throw new Error('invalid AES key');
  if (!iv || iv.length !== 16) throw new Error('invalid AES IV');
  const decipher = crypto.createDecipheriv('aes-128-cbc', key, iv);
  decipher.setAutoPadding(false);
  return Buffer.concat([decipher.update(data), decipher.final()]);
}

async function downloadEpisode({ id, ep, title, category }) {
  console.log(`\n[ep ${ep}] resolving playback...`);
  const pb = await api(`/api/videos/${id}/episodes/${ep}/playback`, { method: 'POST', body: {} });
  let m3u8 = pb.data?.streams?.main || pb.data?.video_url || pb.data?.streams?.hevc || pb.data?.video_url_hevc;
  if (!m3u8) {
    const alt = await api(`/api/videos/${id}/play`, { query: { ep, page_texts: 0 } });
    m3u8 = alt.data?.video_url || alt.data?.streams?.main || alt.data?.video_url_hevc;
  }
  if (!m3u8) throw new Error('no playback URL');

  const { text, url } = await downloadPlaylist(m3u8);
  const info = parseM3U8(text, url);
  if (!info.segments.length) throw new Error('playlist has no segments');

  let keyBuf = null;
  let ivBuf = info.iv;
  if (info.key?.uri) {
    try {
      keyBuf = await fetchBinaryRobust(info.key.uri);
    } catch (e) {
      console.warn(`  key download failed: ${e.message}`);
    }
  }

  const dir = path.join(OUT_ROOT, sanitize(category || '未分类'), sanitize(title || `video-${id}`));
  fs.mkdirSync(dir, { recursive: true });
  const tsPath = path.join(dir, `ep${String(ep).padStart(3, '0')}.ts`);
  const mp4Path = path.join(dir, `ep${String(ep).padStart(3, '0')}.mp4`);

  console.log(`[ep ${ep}] ${info.segments.length} segments, key=${keyBuf ? 'yes' : 'no'}, iv=${ivBuf ? 'yes' : 'no'}`);

  // download segments concurrently, keep order
  const buffers = new Array(info.segments.length);
  let cursor = 0;
  let failed = 0;
  async function worker() {
    while (true) {
      const idx = cursor++;
      if (idx >= info.segments.length) return;
      try {
        let buf = await fetchBinaryRobust(info.segments[idx]);
        if (keyBuf) {
          if (!ivBuf) throw new Error('AES key present but IV missing');
          buf = await decryptAES128(buf, keyBuf, ivBuf);
        }
        buffers[idx] = buf;
        if ((idx + 1) % 20 === 0 || idx === info.segments.length - 1) {
          console.log(`  ${idx + 1}/${info.segments.length}`);
        }
      } catch (e) {
        failed++;
        console.warn(`  segment ${idx + 1} failed: ${e.message}`);
      }
    }
  }
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));
  if (failed) throw new Error(`${failed} segment(s) failed`);
  if (buffers.some((b) => !b)) throw new Error('some segments missing');

  // merge TS (preserve byte order)
  const writeStream = fs.createWriteStream(tsPath);
  for (const b of buffers) {
    if (!writeStream.write(b)) await new Promise((r) => writeStream.once('drain', r));
  }
  await new Promise((resolve, reject) => {
    writeStream.end(() => resolve());
    writeStream.on('error', reject);
  });
  const tsSize = fs.statSync(tsPath).size;
  console.log(`[ep ${ep}] merged TS: ${tsPath} (${(tsSize / 1048576).toFixed(1)} MB)`);

  if (REMUX_MP4) {
    try {
      const { spawnSync } = await import('node:child_process');
      const r = spawnSync('ffmpeg', ['-y', '-loglevel', 'error', '-i', tsPath, '-c', 'copy', '-bsf:a', 'aac_adtstoasc', mp4Path], { encoding: 'utf8' });
      if (r.status === 0 && fs.existsSync(mp4Path)) {
        console.log(`[ep ${ep}] remux MP4: ${mp4Path}`);
        if (!KEEP_TS) fs.unlinkSync(tsPath);
      } else {
        console.warn(`[ep ${ep}] ffmpeg remux failed (${(r.stderr || '').slice(0, 200)}), keeping TS`);
      }
    } catch (e) {
      console.warn(`[ep ${ep}] ffmpeg not available, keeping TS`);
    }
  }
  return dir;
}

function parseEpisodes(spec, max) {
  const set = new Set();
  const s = spec.trim().toLowerCase();
  if (s === 'all' || s === 'a') return Array.from({ length: max }, (_, i) => i + 1);
  for (const part of s.split(/[,，\s]+/)) {
    if (!part) continue;
    const range = /^(\d+)\s*[-~]\s*(\d+)$/.exec(part);
    if (range) {
      let a = Number(range[1]); let b = Number(range[2]);
      a = Math.max(1, a); b = Math.min(max, b);
      for (let i = a; i <= b; i++) set.add(i);
    } else if (/^\d+$/.test(part)) {
      const i = Number(part);
      if (i >= 1 && i <= max) set.add(i);
    }
  }
  return [...set].sort((a, b) => a - b);
}

async function main() {
  if (!VIDEO_ID) throw new Error('VIDEO_ID is required');
  console.log(`HGhub action download: id=${VIDEO_ID} episodes=${EPISODES}`);

  const detail = await api(`/api/videos/${VIDEO_ID}`);
  const card = detail.data || {};
  const title = card.title || `video-${VIDEO_ID}`;
  const max = Number(card.total_episodes || card.episode_count || (Array.isArray(card.episodes) ? card.episodes.length : 0) || 1);
  const eps = parseEpisodes(EPISODES, max);
  if (!eps.length) throw new Error(`no valid episodes (max=${max})`);
  console.log(`Title: ${title}, total episodes: ${max}, selected: ${eps.join(',')}`);

  for (const ep of eps) {
    await downloadEpisode({ id: VIDEO_ID, ep, title, category: CATEGORY || (Array.isArray(card.tags) ? card.tags[0] : '') || 'HGhub' });
    await sleep(300);
  }
  console.log('\nDONE. Output:', OUT_ROOT);
}

main().catch((e) => {
  console.error('FAILED:', e.stack || e.message);
  process.exitCode = 1;
});
