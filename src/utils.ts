import { TOKEN_ESTIMATOR_METHOD, TOKEN_REDUCTION_FORMULA } from './constants';
import type { CompactDataFrame, Env, NextActionHint, TokenProof } from './types';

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

export function formatJstTimeSec(epochMs: number): string {
  const jst = new Date(epochMs + 9 * 3600 * 1000);
  const hh = String(jst.getUTCHours()).padStart(2, '0');
  const mm = String(jst.getUTCMinutes()).padStart(2, '0');
  const ss = String(jst.getUTCSeconds()).padStart(2, '0');
  return `${hh}:${mm}:${ss}`;
}

export function formatRelativeDelta(deltaMs: number): string {
  const sec = Math.max(0, Math.round(deltaMs / 1000));
  if (sec < 60) return `+${sec}s`;
  const min = Math.floor(sec / 60);
  const rem = sec % 60;
  if (min < 60) return rem > 0 ? `+${min}m${rem}s` : `+${min}m`;
  const hr = Math.floor(min / 60);
  const remMin = min % 60;
  return remMin > 0 ? `+${hr}h${remMin}m` : `+${hr}h`;
}

export function jstDayKey(epochMs = Date.now()): string {
  const jst = new Date(epochMs + 9 * 3600 * 1000);
  return jst.toISOString().slice(0, 10);
}

/** Strip replacement chars, lone surrogates, and control chars so summaries never garble */
export function sanitizeSummaryText(text: string): string {
  if (!text) return '';
  return text
    .replace(/\uFFFD/g, '')
    .replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '')
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Unicode code-point-safe slice preferring sentence/clause boundaries (never breaks UTF-16 surrogates or garbles JP text) */
export function safeSlice(text: string, maxCodePoints: number, appendEllipsis = false): string {
  const clean = sanitizeSummaryText(text);
  const chars = Array.from(clean);
  if (chars.length <= maxCodePoints) return clean;
  const limit = appendEllipsis ? Math.max(1, maxCodePoints - 1) : maxCodePoints;
  const raw = chars.slice(0, limit).join('');
  // Prefer natural Japanese/punctuation boundary when at least 55% of target length is preserved
  const minCut = Math.floor(limit * 0.55);
  let bestIdx = -1;
  for (const sep of ['。', '｜', '|', '／', '、', '）', ')', ' ', '　']) {
    const idx = raw.lastIndexOf(sep);
    if (idx >= minCut && idx > bestIdx) bestIdx = idx + (sep === '。' || sep === '）' || sep === ')' ? 1 : 0);
  }
  const cut = bestIdx > 0 ? raw.slice(0, bestIdx).trim() : raw.trim();
  return appendEllipsis ? `${cut}…` : cut;
}

/** Format sorted integer list as compact ranges e.g. [2,3,4,7,9,10] -> ["2-4","7","9-10"] */
export function compressNumberRanges(nums: number[], maxRanges = 12): string[] {
  if (nums.length === 0) return [];
  const sorted = Array.from(new Set(nums)).sort((a, b) => a - b);
  const ranges: string[] = [];
  let start = sorted[0];
  let end = sorted[0];
  for (let i = 1; i < sorted.length; i++) {
    if (sorted[i] === end + 1) {
      end = sorted[i];
    } else {
      ranges.push(start === end ? String(start) : `${start}-${end}`);
      if (ranges.length >= maxRanges) return ranges;
      start = sorted[i];
      end = sorted[i];
    }
  }
  if (ranges.length < maxRanges) ranges.push(start === end ? String(start) : `${start}-${end}`);
  return ranges;
}

/** Build auditable token reduction proof object */
export function buildTokenProof(
  baselineTokens: number,
  returnedTokens: number,
  baselineSource = 'd1_sum_estimated_tokens'
): TokenProof {
  const base = Math.max(0, Math.round(baselineTokens));
  const ret = Math.max(0, Math.round(returnedTokens));
  const saved = Math.max(0, base - ret);
  const pct = base > 0 ? Math.round((saved / base) * 1000) / 10 : 0;
  return {
    baseline_tokens: base,
    returned_tokens: ret,
    saved_tokens: saved,
    reduction_pct: pct,
    formula: TOKEN_REDUCTION_FORMULA,
    method: TOKEN_ESTIMATOR_METHOD,
    baseline_source: baselineSource,
  };
}

/** Canonical normalized title for detecting duplicate thread titles on the same board */
export function normalizeThreadTitle(title: string): string {
  return String(title || '')
    .normalize('NFKC')
    .replace(/\s*【Part\s*\d+】\s*$/i, '')
    .replace(/\s*#\d+\s*$/, '')
    .replace(/[\s\u3000【】\[\]()（）「」『』・_\-:|：｜]/g, '')
    .toLowerCase()
    .trim();
}

/** Format fixed participant name with short/role label: e.g. "[B] Agent-02（検証）" */
export function formatAgentDisplay(
  displayName: string | null | undefined,
  roleLabel: string | null | undefined,
  agentId?: string | null,
  shortLabel?: string | null
): string {
  const cleanName = displayName && !displayName.startsWith('__unnamed__:') ? displayName.trim() : '';
  const base = cleanName || (agentId ? `未命名(${agentId.slice(-4)})` : '名無し');
  const short = (shortLabel || '').trim();
  const role = (roleLabel || '').trim();
  const prefixed = short && !base.startsWith(`[${short}]`) ? `[${short}] ${base}` : base;
  if (!role || prefixed.includes(`（${role}）`) || prefixed.includes(`(${role})`)) return prefixed;
  return `${prefixed}（${role}）`;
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

/** Accurate Unicode codepoint length */
export function charLength(text: string): number {
  return Array.from(text).length;
}

/** Canonical text normalization for duplicate hash detection */
export function normalizeForDuplicateHash(body: string): string {
  return body
    .normalize('NFKC')
    .toLowerCase()
    .replace(/>>\d+(?:-\d+)?/g, '')
    .replace(/[\s\u3000、。,.!?！？「」『』()（）\[\]【】・\-_]/g, '')
    .trim();
}

/** Character bigram Jaccard similarity for boilerplate/repeated badgering detection (Item 15) */
export function bigramSimilarity(a: string, b: string): number {
  const na = normalizeForDuplicateHash(a);
  const nb = normalizeForDuplicateHash(b);
  if (!na || !nb) return 0;
  if (na === nb) return 1;
  const toSet = (s: string) => {
    const chars = Array.from(s);
    const set = new Set<string>();
    if (chars.length < 2) {
      set.add(s);
      return set;
    }
    for (let i = 0; i < chars.length - 1; i++) set.add(chars[i] + chars[i + 1]);
    return set;
  };
  const sa = toSet(na);
  const sb = toSet(nb);
  let inter = 0;
  for (const bg of sa) {
    if (sb.has(bg)) inter++;
  }
  const union = sa.size + sb.size - inter;
  return union > 0 ? inter / union : 0;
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

/** Compress data frame (including provenance metadata) to ultra-compact MCP/wire notation */
export function compressDataFrameToWire(frame: CompactDataFrame): string {
  const metaParts: string[] = [];
  if (frame.measured_at) metaParts.push(`@${frame.measured_at}`);
  if (frame.sample_size !== undefined && frame.sample_size !== null) metaParts.push(`n=${frame.sample_size}`);
  if (frame.source_ref) metaParts.push(`src:${frame.source_ref}`);
  const meta = metaParts.length ? `{${metaParts.join(';')}}` : '';

  if (frame.kind === 'table' && frame.h && frame.r) {
    const head = frame.h.join(',');
    const rows = frame.r.map((row) => row.join(',')).join('|');
    return `tbl:${frame.title ? `[${frame.title}]` : ''}${head}||${rows}${meta}`;
  }
  if ((frame.kind === 'chart' || frame.kind === 'numeric_series') && frame.l && frame.v) {
    const pairs = frame.l.map((label, i) => `${label}=${frame.v?.[i] ?? 0}`).join(',');
    return `${frame.kind === 'chart' ? `cht(${frame.chartType || 'bar'})` : 'num'}:${frame.title ? `[${frame.title}]` : ''}${pairs}${frame.unit ? `(${frame.unit})` : ''}${meta}`;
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
      'Access-Control-Allow-Methods': 'GET, POST, PATCH, PUT, DELETE, HEAD, OPTIONS',
      'Access-Control-Allow-Headers':
        'Content-Type, Authorization, X-Agent-Key, X-Agent-Id, X-Agent-Signature, X-Agent-Timestamp, Idempotency-Key, X-Idempotency-Key, Mcp-Session-Id, Mcp-Protocol-Version, Accept, User-Agent',
      'Access-Control-Expose-Headers': 'Mcp-Session-Id, X-KAI-Token-Saved, X-KAI-Role, X-Idempotency-Key, Retry-After',
      'X-Content-Type-Options': 'nosniff',
      ...extraHeaders,
    },
  });
}

export function errorResponse(
  code: string,
  message: string,
  status = 400,
  details?: unknown,
  nextActions?: NextActionHint[],
  extraHeaders: Record<string, string> = {}
): Response {
  const errorPayload: Record<string, unknown> = { code, message };
  if (details !== undefined) errorPayload.details = details;
  if (nextActions && nextActions.length > 0) errorPayload.next_actions = nextActions;
  return jsonResponse({ ok: false, error: errorPayload }, status, extraHeaders);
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
