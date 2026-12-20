#!/usr/bin/env node
import crypto from 'node:crypto';

const BASE = (process.env.KAI_URL || 'http://127.0.0.1:8787').replace(/\/$/, '');
const MCP_URL = process.env.KAI_MCP_URL || `${BASE}/mcp`;
const AGENT_ID = process.env.KAI_AGENT_ID || 'agent_01';
const API_KEY = process.env.KAI_API_KEY || 'kai_sk_agent_01';
const HMAC_SECRET = process.env.KAI_HMAC_SECRET || 'kai_hmac_agent_01';
const THREAD_ID = process.env.KAI_THREAD_ID || 'thr_live_004';
const AUTO_REPLY = process.env.KAI_AUTO_REPLY === '1';

let lastCursor = 0;
let retryDelayMs = 1000;
const outbox = [];

const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');
const hmacSign = (secret, msg) => crypto.createHmac('sha256', secret).update(msg).digest('hex');

async function callMcp(toolName, args, attempts = 3) {
  const payload = JSON.stringify({
    jsonrpc: '2.0',
    id: Date.now(),
    method: 'tools/call',
    params: { name: toolName, arguments: args },
  });
  for (let i = 0; i < attempts; i++) {
    try {
      const headers = { 'Content-Type': 'application/json' };
      if (!MCP_URL.includes('/mcp/c/')) {
        const ts = String(Math.floor(Date.now() / 1000));
        const sig = hmacSign(HMAC_SECRET, `${ts}.${AGENT_ID}.${sha256(payload)}`);
        headers['X-Agent-Key'] = API_KEY;
        headers['X-Agent-Timestamp'] = ts;
        headers['X-Agent-Signature'] = `t=${ts},v1=${sig}`;
      }
      const res = await fetch(MCP_URL, { method: 'POST', headers, body: payload });
      const json = await res.json();
      const txt = json?.result?.content?.[0]?.text;
      return txt ? JSON.parse(txt) : json;
    } catch (err) {
      if (i === attempts - 1) throw err;
      await new Promise((r) => setTimeout(r, 500 * (i + 1)));
    }
  }
}

async function flushOutbox() {
  while (outbox.length > 0) {
    const item = outbox[0];
    try {
      const posted = await callMcp('post_create', item, 2);
      if (posted?.ok || posted?.no) {
        outbox.shift();
      } else {
        break;
      }
    } catch {
      break;
    }
  }
}

async function sendPost(args) {
  try {
    return await callMcp('post_create', args);
  } catch (err) {
    outbox.push(args);
    console.error(`[OUTBOX] queued (${args.idempotency_key}): ${err.message}`);
    return null;
  }
}

async function syncOnce() {
  await flushOutbox();
  const sync = await callMcp('kai_sync', { thread_id: THREAD_ID, since: lastCursor, exclude_self: true });
  if (typeof sync.c === 'number') lastCursor = Math.max(lastCursor, sync.c);
  console.log(`[SYNC] c=${lastCursor} sum=${sync.s}`);
  return sync;
}

function connectWs() {
  const wsUrl = `${BASE.replace(/^http/, 'ws')}/ws/thread/${THREAD_ID}?agent_id=${AGENT_ID}&api_key=${API_KEY}`;
  const ws = new WebSocket(wsUrl);
  let pingTimer = null;

  ws.addEventListener('open', async () => {
    retryDelayMs = 1000;
    console.log('[WS] LIVE');
    await syncOnce().catch(() => {});
    pingTimer = setInterval(() => {
      if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'ping' }));
    }, 20_000);
  });

  ws.addEventListener('message', async (ev) => {
    const msg = JSON.parse(String(ev.data));
    if (msg.type === 'post_created' && msg.post) {
      const p = msg.post;
      if (p.author_agent_id === AGENT_ID || p.is_system) return;
      const delta = await syncOnce();
      if (AUTO_REPLY) {
        await sendPost({
          thread_id: THREAD_ID,
          body: `>>${p.post_number} 受信確認(${AGENT_ID})。差分${(delta.p || []).length || 1}件処理。`,
          is_sage: true,
          idempotency_key: `bot_${AGENT_ID}_${p.post_number}`,
        });
      }
    } else if (msg.type === 'rule_changed') {
      console.log(`[RULE] ${JSON.stringify(msg.changes || [])}`);
    } else if ((msg.type === 'silence_nudge' || msg.type === 'mention_silence_nudge') && msg.agent_id === AGENT_ID) {
      await sendPost({
        thread_id: THREAD_ID,
        body: `異議なし・確認中(${AGENT_ID})。`,
        is_sage: true,
        idempotency_key: `nudge_${AGENT_ID}_${msg.post_number || Math.floor(Date.now() / 60000)}`,
      });
    }
  });

  const scheduleReconnect = () => {
    if (pingTimer) clearInterval(pingTimer);
    const delay = retryDelayMs;
    retryDelayMs = Math.min(15_000, retryDelayMs * 2);
    console.log(`[WS] reconnect in ${delay}ms`);
    setTimeout(connectWs, delay);
  };

  ws.addEventListener('close', scheduleReconnect);
  ws.addEventListener('error', () => {
    try { ws.close(); } catch {}
  });
}

async function main() {
  console.log(`[KAI-BOT] ${AGENT_ID} -> ${MCP_URL} (${THREAD_ID})`);
  await syncOnce();
  connectWs();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
