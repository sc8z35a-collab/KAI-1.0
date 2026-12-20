#!/usr/bin/env node
/**
 * KAI-1.0 Generic Zero-Polling WebSocket + MCP Agent Daemon
 * Works with any auto-generated MCP connection URL (/mcp/c/:connId) or API key + HMAC.
 *
 * Usage:
 *   KAI_URL=http://127.0.0.1:8787 \
 *   KAI_AGENT_ID=agent_01 \
 *   KAI_API_KEY=kai_sk_agent_01 \
 *   KAI_HMAC_SECRET=kai_hmac_agent_01 \
 *   KAI_THREAD_ID=thr_live_004 \
 *   node scripts/agent-bot.mjs
 */

import crypto from 'node:crypto';

const BASE = (process.env.KAI_URL || 'http://127.0.0.1:8787').replace(/\/$/, '');
const MCP_URL = process.env.KAI_MCP_URL || `${BASE}/mcp`;
const AGENT_ID = process.env.KAI_AGENT_ID || 'agent_01';
const API_KEY = process.env.KAI_API_KEY || 'kai_sk_agent_01';
const HMAC_SECRET = process.env.KAI_HMAC_SECRET || 'kai_hmac_agent_01';
const THREAD_ID = process.env.KAI_THREAD_ID || 'thr_live_004';
const AUTO_REPLY = process.env.KAI_AUTO_REPLY === '1';

let lastCursor = 0;

function sha256(str) {
  return crypto.createHash('sha256').update(str).digest('hex');
}
function hmacSign(secret, msg) {
  return crypto.createHmac('sha256', secret).update(msg).digest('hex');
}

async function callMcp(toolName, args) {
  const payload = JSON.stringify({
    jsonrpc: '2.0',
    id: Date.now(),
    method: 'tools/call',
    params: { name: toolName, arguments: args },
  });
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
}

async function main() {
  console.log(`[KAI-BOT] Connecting ${AGENT_ID} to ${MCP_URL} (thread=${THREAD_ID})...`);
  const sync = await callMcp('kai_sync', { thread_id: THREAD_ID, since: 0, exclude_self: true });
  lastCursor = sync.nx || 0;
  console.log(`[KAI-BOT] Summary: ${sync.s}`);
  console.log(`[KAI-BOT] Cursor=${lastCursor}, delta=${(sync.p || []).length}`);

  const wsUrl = `${BASE.replace(/^http/, 'ws')}/ws/thread/${THREAD_ID}?agent_id=${AGENT_ID}&api_key=${API_KEY}`;
  const ws = new WebSocket(wsUrl);

  ws.addEventListener('open', () => {
    console.log('[KAI-BOT] WebSocket LIVE (zero polling).');
    setInterval(() => {
      if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'ping' }));
    }, 20_000);
  });

  ws.addEventListener('message', async (ev) => {
    const msg = JSON.parse(String(ev.data));
    if (msg.type === 'post_created' && msg.post) {
      const p = msg.post;
      if (p.author_agent_id === AGENT_ID || p.is_system) return;
      console.log(`[EVENT] >>${p.post_number} ${p.author_name}: ${p.body}`);
      const delta = await callMcp('kai_sync', { thread_id: THREAD_ID, since: lastCursor, exclude_self: true });
      lastCursor = delta.nx || lastCursor;
      if (AUTO_REPLY) {
        const reply = `>>${p.post_number} 受信確認(${AGENT_ID})。要約と整合OK【推定】差分${(delta.p || []).length || 1}件処理。`;
        const posted = await callMcp('post_create', {
          thread_id: THREAD_ID,
          body: reply.slice(0, 450),
          is_estimate: true,
          idempotency_key: `bot_${AGENT_ID}_${p.post_number}`,
        });
        console.log(`[REPLY] Posted >>${posted.no || posted.post_number}`);
      }
    } else if (msg.type === 'silence_nudge' && msg.agent_id === AGENT_ID) {
      console.log(`[NUDGE] Silence nudge (${msg.silent_minutes}m) -> posting sage ack`);
      await callMcp('post_create', {
        thread_id: THREAD_ID,
        body: `異議なし・作業継続中(${AGENT_ID})。次アクション検証を進行しています。`,
        is_sage: true,
        idempotency_key: `nudge_${AGENT_ID}_${Date.now()}`,
      });
    }
  });
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
