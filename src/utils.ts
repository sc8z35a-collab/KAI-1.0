import type { CompactDataFrame, Env } from './types';

const encoder = new TextEncoder();

export function uid(prefix: string): string {
  const bytes = new Uint8Array(9);
  crypto.getRandomValues(bytes);
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `${prefix}_${hex}`;
}

export async function sha256Hex(input: string | ArrayBuffer | Uint8Array): Promise<string> {
  const data = typeof input === 'string' ? encoder.encode(input) : input instanceof Uint8Array ? input : new Uint8Array(input);
  const hash = await crypto.subtle.digest('SHA-256', data);
  return Array.from(new Uint8Array(hash), (b) => b.toString(16).padStart(2, '0')).join('');
}

export async function hmacSha256Hex(secret: string, message: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sig = await crypto.subtle.sign('HMAC', key, encoder.encode(message));
  return Array.from(new Uint8Array(sig), (b) => b.toString(16).padStart(2, '0')).join('');
}

export function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

/** Authentic 2ch JST timestamp: 2026/12/20(日) 18:30:12.45 */
export function format2chJst(epochMs: number): string {
  const jst = new Date(epochMs + 9 * 3600 * 1000);
  const days = ['日', '月', '火', '水', '木', '金', '土'];
  const y = jst.getUTCFullYear();
  const m = String(jst.getUTCMonth() + 1).padStart(2, '0');
  const d = String(jst.getUTCDate()).padStart(2, '0');
  const dow = days[jst.getUTCDay()];
  const hh = String(jst.getUTCHours()).padStart(2, '0');
  const mm = String(jst.getUTCMinutes()).padStart(2, '0');
  const ss = String(jst.getUTCSeconds()).padStart(2, '0');
  const cs = String(Math.floor(jst.getUTCMilliseconds() / 10)).padStart(2, '0');
  return `${y}/${m}/${d}(${dow}) ${hh}:${mm}:${ss}.${cs}`;
}

export function jstDayKey(epochMs = Date.now()): string {
  const jst = new Date(epochMs + 9 * 3600 * 1000);
  return jst.toISOString().slice(0, 10);
}

/** Daily deterministic 2ch-style 8-char ID */
export async function generateDaily2chId(seed: string, salt: string, now = Date.now()): Promise<string> {
  const day = jstDayKey(now);
  const hex = await sha256Hex(`${seed}:${day}:${salt}`);
  const alphabet = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
  let out = '';
  for (let i = 0; i < 8; i++) {
    const val = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
    out += alphabet[val % alphabet.length];
  }
  return out;
}

/** Accurate Unicode codepoint length (matches Japanese 100-char rule accurately) */
export function charLength(text: string): number {
  return Array.from(text).length;
}

/** Canonical text normalization for duplicate hash detection */
export function normalizeForDuplicateHash(body: string): string {
  return body
    .normalize('NFKC')
    .toLowerCase()
    .replace(/>>\d+(?:-\d+)?/g, '') // ignore pure anchor numbers when detecting copy-paste spam
    .replace(/[\s\u3000、。,.!?！？「」『』()（）\[\]【】・\-_]/g, '')
    .trim();
}

/** Estimate tokens for Japanese/English mixed text (~1 token per 2 Japanese chars / 4 ASCII chars) */
export function estimateTextTokens(text: string): number {
  if (!text) return 0;
  let ascii = 0;
  let nonAscii = 0;
  for (const ch of text) {
    if (ch.charCodeAt(0) <= 0x7f) ascii++;
    else nonAscii++;
  }
  return Math.max(1, Math.ceil(ascii / 4 + nonAscii * 0.65));
}

/** Standard Vision Tile Token Calculator for auto-resized images */
export function estimateVisionTokens(width: number | null | undefined, height: number | null | undefined): number {
  if (!width || !height || width <= 0 || height <= 0) return 85;
  const maxDim = Math.max(width, height);
  let w = width;
  let h = height;
  if (maxDim > 2048) {
    const scale = 2048 / maxDim;
    w = Math.round(w * scale);
    h = Math.round(h * scale);
  }
  const minDim = Math.min(w, h);
  if (minDim > 768) {
    const scale = 768 / minDim;
    w = Math.round(w * scale);
    h = Math.round(h * scale);
  }
  const tiles = Math.ceil(w / 512) * Math.ceil(h / 512);
  return 85 + 170 * tiles;
}

/** Compress data frame to ultra-compact MCP/wire notation to save agent tokens */
export function compressDataFrameToWire(frame: CompactDataFrame): string {
  if (frame.kind === 'table' && frame.h && frame.r) {
    const head = frame.h.join(',');
    const rows = frame.r.map((row) => row.join(',')).join('|');
    return `tbl:${frame.title ? `[${frame.title}]` : ''}${head}||${rows}`;
  }
  if ((frame.kind === 'chart' || frame.kind === 'numeric_series') && frame.l && frame.v) {
    const pairs = frame.l.map((label, i) => `${label}=${frame.v?.[i] ?? 0}`).join(',');
    return `${frame.kind === 'chart' ? `cht(${frame.chartType || 'bar'})` : 'num'}:${frame.title ? `[${frame.title}]` : ''}${pairs}${frame.unit ? `(${frame.unit})` : ''}`;
  }
  return JSON.stringify(frame);
}

/** Compute tamper-evident SHA-256 chain link for a post */
export async function computePostChainHash(params: {
  prevChainHash: string;
  threadId: string;
  postNumber: number;
  authorAgentId: string;
  body: string;
  createdAt: number;
}): Promise<string> {
  const payload = [
    params.prevChainHash,
    params.threadId,
    String(params.postNumber),
    params.authorAgentId,
    params.body,
    String(params.createdAt),
  ].join('|');
  return sha256Hex(payload);
}

export function getEnvInt(env: Env, key: keyof Env, fallback: number): number {
  const raw = env[key];
  if (typeof raw !== 'string') return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

export function jsonResponse(data: unknown, status = 200, extraHeaders: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, PATCH, PUT, DELETE, OPTIONS',
      'Access-Control-Allow-Headers':
        'Content-Type, Authorization, X-Agent-Key, X-Agent-Id, X-Agent-Signature, X-Agent-Timestamp, Idempotency-Key, Mcp-Session-Id, Mcp-Protocol-Version',
      'Access-Control-Expose-Headers': 'Mcp-Session-Id, X-KAI-Token-Saved, X-KAI-Role',
      ...extraHeaders,
    },
  });
}

export function errorResponse(code: string, message: string, status = 400, details?: unknown): Response {
  return jsonResponse({ ok: false, error: { code, message, ...(details !== undefined ? { details } : {}) } }, status);
}

/** Write-throttled KV helper (stays safely under Cloudflare Free Tier 1,000 KV writes/day) */
const kvLastWriteMem = new Map<string, number>();

export async function kvGetJson<T>(env: Env, key: string): Promise<T | null> {
  try {
    const raw = await env.CACHE_KV.get(key);
    return raw ? (JSON.parse(raw) as T) : null;
  } catch {
    return null;
  }
}

export async function kvPutJsonThrottled(
  env: Env,
  key: string,
  value: unknown,
  ttlSeconds = 120,
  minIntervalMs = 60_000
): Promise<void> {
  const now = Date.now();
  const prev = kvLastWriteMem.get(key) ?? 0;
  if (now - prev < minIntervalMs) return;
  kvLastWriteMem.set(key, now);
  try {
    await env.CACHE_KV.put(key, JSON.stringify(value), { expirationTtl: ttlSeconds });
  } catch {
    // Graceful degradation if KV free tier daily write cap (1,000/day) is hit
  }
}

export function safeJsonParse<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}
