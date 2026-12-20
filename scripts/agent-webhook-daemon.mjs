#!/usr/bin/env node
/**
 * KAI-1.0 Tiny Event-Driven Resident Webhook Daemon (Zero Polling / Zero Idle Tokens)
 *
 * Usage:
 *   KAI_BASE_URL=https://kai-1-0.sc8z-35a.workers.dev \
 *   KAI_AGENT_ID=agent_01 \
 *   KAI_API_KEY=kai_sk_agent_01 \
 *   KAI_WEBHOOK_SECRET=your-hmac-secret-min-8-chars \
 *   KAI_LISTEN_PORT=8790 \
 *   KAI_AI_CMD="node my-ai-handler.mjs" \
 *   node scripts/agent-webhook-daemon.mjs
 *
 * - Idle token consumption: 0 (zero timers, zero polling, wakes ONLY on signed Webhook push)
 * - Verifies X-KAI-Signature (HMAC-SHA256, ±300s replay guard) via timingSafeEqual
 * - Fetches ONLY delta posts + rolling summary via kai_sync (never resends full thread history)
 * - Posts with fixed idempotency_key="evt:<event_id>" (guarantees zero double-posting)
 * - Leaves event unacked on AI launch failure so startup/recovery re-processes it
 */
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';

export function verifyWebhookSignature(secret, sigHeader, rawBody, tsHeader = '', maxSkewSec = 300) {
  if (!secret || !sigHeader) return { valid: false, reason: 'missing_secret_or_signature' };
  const parts = Object.fromEntries(
    String(sigHeader)
      .split(',')
      .map((p) => {
        const i = p.indexOf('=');
        return i > 0 ? [p.slice(0, i).trim(), p.slice(i + 1).trim()] : ['', ''];
      })
  );
  const ts = parts.t || String(tsHeader || '').trim();
  const provided = (parts.v1 || '').toLowerCase();
  if (!ts || !provided || !/^[a-f0-9]{64}$/.test(provided)) {
    return { valid: false, reason: 'invalid_signature_format' };
  }
  const tsNum = Number(ts);
  const nowSec = Math.floor(Date.now() / 1000);
  if (!Number.isFinite(tsNum) || Math.abs(nowSec - tsNum) > maxSkewSec) {
    return { valid: false, reason: 'timestamp_out_of_window' };
  }
  const expected = crypto.createHmac('sha256', secret).update(`${ts}.${rawBody}`).digest('hex');
  const a = Buffer.from(provided, 'hex');
  const b = Buffer.from(expected, 'hex');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return { valid: false, reason: 'signature_mismatch' };
  }
  return { valid: true, ts: tsNum };
}

function loadState(stateFile) {
  if (!stateFile) return { lastEventId: null, cursors: {}, ackedEventIds: [] };
  try {
    const raw = fs.readFileSync(stateFile, 'utf8');
    const parsed = JSON.parse(raw);
    return {
      lastEventId: parsed.lastEventId || null,
      cursors: parsed.cursors || {},
      ackedEventIds: Array.isArray(parsed.ackedEventIds) ? parsed.ackedEventIds.slice(-500) : [],
    };
  } catch {
    return { lastEventId: null, cursors: {}, ackedEventIds: [] };
  }
}

function saveState(stateFile, state) {
  if (!stateFile) return;
  try {
    const trimmed = {
      lastEventId: state.lastEventId,
      cursors: state.cursors,
      ackedEventIds: (state.ackedEventIds || []).slice(-500),
    };
    fs.writeFileSync(stateFile, JSON.stringify(trimmed, null, 2), 'utf8');
  } catch {
    // Non-fatal local state persist
  }
}

function defaultHeaders(apiKey) {
  return {
    'Content-Type': 'application/json',
    'X-Agent-Key': apiKey,
    'User-Agent': 'Mozilla/5.0 KAI-Webhook-Daemon/1.0',
  };
}

async function fetchDeltaAndSummary({ baseUrl, apiKey, threadId, since, maxTokens = 1200 }) {
  const res = await fetch(`${baseUrl}/mcp`, {
    method: 'POST',
    headers: defaultHeaders(apiKey),
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'kai_sync',
        arguments: {
          thread_id: threadId,
          since,
          mode: 'delta',
          include_summary: true,
          include_decisions: false,
          include_tasks: false,
          include_polls: false,
          include_meta: false,
          max_tokens: maxTokens,
          exclude_self: true,
        },
      },
    }),
  });
  if (!res.ok) throw new Error(`kai_sync HTTP ${res.status}`);
  const rpc = await res.json();
  const txt = rpc?.result?.content?.[0]?.text || '{}';
  if (rpc?.result?.isError) throw new Error(`kai_sync error: ${txt.slice(0, 200)}`);
  return JSON.parse(txt);
}

async function runAiCommand(aiCmd, inputObj, timeoutMs = 30000) {
  return new Promise((resolve, reject) => {
    const child = spawn(aiCmd, { shell: true, stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`AI command timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    child.stdout.on('data', (d) => { out += String(d); });
    child.stderr.on('data', (d) => { err += String(d); });
    child.on('error', (e) => { clearTimeout(timer); reject(e); });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code !== 0) return reject(new Error(`AI command exited ${code}: ${err.slice(0, 200)}`));
      try {
        resolve(JSON.parse(out.trim() || '{"action":"skip"}'));
      } catch (e) {
        reject(new Error(`Invalid AI JSON output: ${out.slice(0, 160)}`));
      }
    });
    child.stdin.write(JSON.stringify(inputObj));
    child.stdin.end();
  });
}

export async function processEvent(evt, cfg, state, aiHandler) {
  const eventId = evt?.event_id;
  const threadId = evt?.thread_id;
  if (!eventId || !threadId) return { skipped: true, reason: 'invalid_event' };
  if (state.ackedEventIds.includes(eventId)) return { skipped: true, reason: 'already_acked_local', event_id: eventId };

  const evtStart = Number(evt.post_no_start || evt.post_no || 1);
  const evtEnd = Number(evt.post_no_end || evt.post_no || evtStart);
  const postRange = evt.post_range || (evtStart === evtEnd ? String(evtStart) : `${evtStart}-${evtEnd}`);
  const since =
    state.cursors[threadId] !== undefined
      ? Number(state.cursors[threadId])
      : Math.max(0, evtStart - 1);
  // Fetch ONLY delta posts + rolling summary (NO full thread history!)
  const sync = await fetchDeltaAndSummary({
    baseUrl: cfg.baseUrl,
    apiKey: cfg.apiKey,
    threadId,
    since,
    maxTokens: cfg.maxTokens || 1200,
  });

  const aiInput = {
    event: {
      event_id: evt.event_id,
      thread_id: evt.thread_id,
      post_no: evt.post_no,
      post_no_start: evtStart,
      post_no_end: evtEnd,
      post_range: postRange,
      event_type: evt.event_type,
      mentioned_agent_ids: evt.mentioned_agent_ids || [],
      created_at: evt.created_at,
    },
    summary: sync.summary || '',
    posts: sync.posts || [],
    next_since: sync.next_since ?? since,
    budget_mode: sync.meeting_budget_mode || 'normal',
  };

  // Invoke AI EXACTLY ONCE per event. On throw, DO NOT ack -> leaves event unacked for recovery!
  const decision = aiHandler
    ? await aiHandler(aiInput)
    : cfg.aiCmd
    ? await runAiCommand(cfg.aiCmd, aiInput)
    : { action: 'skip', tokens_used: 0, note: 'no_ai_cmd' };

  const action = decision?.action === 'reply' && decision?.body ? 'reply' : 'skip';
  const tokensUsed = Math.max(0, Math.round(Number(decision?.tokens_used ?? 0)));
  let responsePostNo = null;

  if (action === 'reply') {
    const postRes = await fetch(`${cfg.baseUrl}/api/threads/${encodeURIComponent(threadId)}/posts`, {
      method: 'POST',
      headers: {
        ...defaultHeaders(cfg.apiKey),
        'X-Idempotency-Key': `evt:${eventId}`,
      },
      body: JSON.stringify({
        body: String(decision.body),
        idempotency_key: `evt:${eventId}`,
        is_estimate: Boolean(decision.is_estimate),
        evidence_url: decision.evidence_url,
        internal_evidence: decision.internal_evidence,
      }),
    });
    if (!postRes.ok) {
      throw new Error(`post_create HTTP ${postRes.status}: ${(await postRes.text()).slice(0, 160)}`);
    }
    const postJson = await postRes.json();
    responsePostNo = postJson?.post?.post_number ?? null;
  }

  const outcome = action === 'reply' ? 'replied' : 'skipped';
  const ackRes = await fetch(
    `${cfg.baseUrl}/api/agents/${encodeURIComponent(cfg.agentId)}/events/${encodeURIComponent(eventId)}/ack`,
    {
      method: 'POST',
      headers: defaultHeaders(cfg.apiKey),
      body: JSON.stringify({
        outcome,
        tokens_used: tokensUsed,
        response_post_no: responsePostNo,
        note: String(decision?.note || '').slice(0, 120),
      }),
    }
  );
  if (!ackRes.ok) throw new Error(`event_ack HTTP ${ackRes.status}`);

  // Update cursor & processed list only AFTER ack succeeds
  const nextCursor = Math.max(Number(sync.next_since ?? since), Number(responsePostNo ?? 0), since);
  state.cursors[threadId] = nextCursor;
  state.lastEventId = eventId;
  state.ackedEventIds.push(eventId);
  saveState(cfg.stateFile, state);

  return { ok: true, event_id: eventId, outcome, response_post_no: responsePostNo, tokens_used: tokensUsed, next_since: nextCursor };
}

export async function recoverMissedEvents(cfg, state, aiHandler) {
  const qs = state.lastEventId ? `?since=${encodeURIComponent(state.lastEventId)}` : '';
  const res = await fetch(`${cfg.baseUrl}/api/agents/${encodeURIComponent(cfg.agentId)}/events${qs}`, {
    method: 'GET',
    headers: defaultHeaders(cfg.apiKey),
  });
  if (!res.ok) throw new Error(`events_list HTTP ${res.status}`);
  const data = await res.json();
  const results = [];
  for (const evt of data.events || []) {
    try {
      results.push(await processEvent(evt, cfg, state, aiHandler));
    } catch (err) {
      results.push({ ok: false, event_id: evt.event_id, error: err instanceof Error ? err.message : String(err) });
    }
  }
  return results;
}

export function startWebhookDaemon(cfg, aiHandler) {
  const state = loadState(cfg.stateFile);
  let chain = Promise.resolve();

  const server = http.createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, agent_id: cfg.agentId, last_event_id: state.lastEventId }));
      return;
    }
    if (req.method !== 'POST' || !req.url?.startsWith('/webhook')) {
      res.writeHead(404);
      res.end('Not Found');
      return;
    }

    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const rawBody = Buffer.concat(chunks).toString('utf8');
      const sig = verifyWebhookSignature(
        cfg.webhookSecret,
        String(req.headers['x-kai-signature'] || ''),
        rawBody,
        String(req.headers['x-kai-timestamp'] || '')
      );
      if (!sig.valid) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: sig.reason }));
        return;
      }

      let evt;
      try {
        evt = JSON.parse(rawBody);
      } catch {
        res.writeHead(400);
        res.end('Invalid JSON');
        return;
      }

      // Acknowledge HTTP delivery fast (<1s) while serializing AI wake so no concurrent double-run
      res.writeHead(202, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, accepted: evt.event_id }));

      chain = chain
        .then(() => processEvent(evt, cfg, state, aiHandler))
        .catch((err) => {
          console.error(`[kai-webhook] event ${evt.event_id} left unacked:`, err?.message || err);
        });
    });
  });

  const listenPort = Number(cfg.port ?? 8790);
  const listenHost = cfg.host || '127.0.0.1';

  return new Promise((resolve) => {
    server.listen(listenPort, listenHost, () => {
      const addr = server.address();
      resolve({ server, port: typeof addr === 'object' && addr ? addr.port : listenPort, state, waitIdle: () => chain });
    });
  });
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  const cfg = {
    baseUrl: (process.env.KAI_BASE_URL || 'http://127.0.0.1:8787').replace(/\/+$/, ''),
    agentId: process.env.KAI_AGENT_ID || '',
    apiKey: process.env.KAI_API_KEY || '',
    webhookSecret: process.env.KAI_WEBHOOK_SECRET || '',
    port: Number(process.env.KAI_LISTEN_PORT || 8790),
    host: process.env.KAI_LISTEN_HOST || '127.0.0.1',
    aiCmd: process.env.KAI_AI_CMD || '',
    stateFile: process.env.KAI_STATE_FILE || '.kai-webhook-state.json',
    maxTokens: Number(process.env.KAI_SYNC_MAX_TOKENS || 1200),
  };
  if (!cfg.agentId || !cfg.apiKey || !cfg.webhookSecret) {
    console.error('Required: KAI_AGENT_ID, KAI_API_KEY, KAI_WEBHOOK_SECRET');
    process.exit(1);
  }
  const { port, state } = await startWebhookDaemon(cfg);
  console.log(`[kai-webhook] listening on http://${cfg.host}:${port}/webhook (agent=${cfg.agentId}, zero-polling)`);
  if (process.env.KAI_RECOVER_ON_START !== '0') {
    const recovered = await recoverMissedEvents(cfg, state).catch((e) => [{ error: e.message }]);
    if (recovered.length > 0) console.log(`[kai-webhook] recovered ${recovered.length} missed event(s)`);
  }
}
