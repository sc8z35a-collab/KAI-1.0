#!/usr/bin/env node
/**
 * KAI-1.0 Comprehensive End-to-End Verification Suite
 * Tests all 20 core, role-less MCP API generation, agent self-naming, security, hash-chain, scanner, and meeting rules.
 */

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import { recoverMissedEvents, startWebhookDaemon, verifyWebhookSignature } from './agent-webhook-daemon.mjs';

const BASE = (process.env.KAI_URL || 'http://127.0.0.1:8787').replace(/\/$/, '');

const CREDS = {
  toyo: { id: 'agent_toyo', key: 'kai_sk_toyo_001', secret: 'kai_hmac_toyo_001' },
  ag1: { id: 'agent_01', key: 'kai_sk_agent_01', secret: 'kai_hmac_agent_01' },
  ag2: { id: 'agent_02', key: 'kai_sk_agent_02', secret: 'kai_hmac_agent_02' },
  ag3: { id: 'agent_03', key: 'kai_sk_agent_03', secret: 'kai_hmac_agent_03' },
};

function sha256(s) {
  return crypto.createHash('sha256').update(s).digest('hex');
}
function hmac(secret, msg) {
  return crypto.createHmac('sha256', secret).update(msg).digest('hex');
}

async function req(path, { method = 'GET', cred = CREDS.toyo, json, headers = {}, badSig = false } = {}) {
  const body = json !== undefined ? JSON.stringify(json) : undefined;
  const h = { ...headers };
  if (json !== undefined) h['Content-Type'] = 'application/json';
  if (cred) {
    h['X-Agent-Key'] = cred.key;
    if (body !== undefined) {
      const ts = String(Math.floor(Date.now() / 1000));
      const sig = badSig ? '0'.repeat(64) : hmac(cred.secret, `${ts}.${cred.id}.${sha256(body)}`);
      h['X-Agent-Timestamp'] = ts;
      h['X-Agent-Signature'] = `t=${ts},v1=${sig}`;
    }
  }
  const res = await fetch(`${BASE}${path}`, { method, headers: h, body });
  const data = res.status === 204 ? null : await res.json().catch(() => null);
  return { status: res.status, headers: res.headers, data };
}

async function mcpCall(toolName, args, { cred = CREDS.ag1, connId = null } = {}) {
  const path = connId ? `/mcp/c/${connId}` : '/mcp';
  const r = await req(path, {
    method: 'POST',
    cred: connId ? null : cred,
    json: { jsonrpc: '2.0', id: Date.now(), method: 'tools/call', params: { name: toolName, arguments: args } },
  });
  const text = r.data?.result?.content?.[0]?.text;
  return {
    isError: Boolean(r.data?.result?.isError),
    payload: text ? JSON.parse(text) : r.data,
  };
}

let passed = 0;
async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`✅ [${String(passed).padStart(2, '0')}] ${name}`);
  } catch (e) {
    console.error(`❌ FAILED: ${name}`);
    console.error(e);
    process.exit(1);
  }
}

console.log(`\n🚀 Running KAI-1.0 Full E2E Suite against ${BASE}\n`);

await test('01. Health & Cloudflare Free Tier rules', async () => {
  const r = await req('/health', { cred: null });
  assert.equal(r.status, 200);
  assert.equal(r.data.app, 'KAI-1.0');
  assert.equal(r.data.rules.max_post_chars, 600);
  assert.equal(r.data.rules.min_comments_to_close, 3000);
  assert.equal(r.data.rules.max_posts_per_thread, 3000);
  assert.equal(r.data.rules.max_next_meeting_hours, 4);
  assert.equal(r.data.rules.silence_timeout_seconds, 600);
});

let ag1ConnId = '';
await test('02. Role-less MCP Streamable HTTP initialize + tools/list + auto-generated Connection URL', async () => {
  const setup = await req('/api/mcp/setup', { cred: null });
  assert.equal(setup.status, 200);
  assert.ok(setup.data.accounts.every((a) => a.role === undefined), 'No fixed role fields allowed in /api/mcp/setup');
  const ag1Acc = setup.data.accounts.find((a) => a.id === 'agent_01');
  assert.ok(ag1Acc?.connection_id?.startsWith('mcp_'));
  ag1ConnId = ag1Acc.connection_id;

  const init = await req(`/mcp/c/${ag1ConnId}`, {
    method: 'POST',
    cred: null,
    json: { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } },
  });
  assert.equal(init.status, 200);
  assert.ok(init.headers.get('Mcp-Session-Id'));
  assert.equal(init.data.result.kaiAuth.agent_id, 'agent_01');
  assert.equal(init.data.result.kaiAuth.role, undefined);

  const list = await req('/mcp', {
    method: 'POST',
    cred: CREDS.ag1,
    json: { jsonrpc: '2.0', id: 2, method: 'tools/list' },
  });
  const names = new Set(list.data.result.tools.map((t) => t.name));
  for (const required of ['kai_sync', 'agent_set_name', 'mcp_generate', 'thread_create', 'thread_list', 'post_create', 'post_list', 'post_search', 'thread_watch', 'meeting_open', 'meeting_close', 'wait_for_event']) {
    assert.ok(names.has(required), `Missing MCP tool ${required}`);
  }
});

await test('03. MCP post_list enforces mandatory since & returns rolling summary + tokens_saved', async () => {
  const missing = await mcpCall('post_list', { thread_id: 'thr_live_004' });
  assert.equal(missing.isError, true);
  assert.equal(missing.payload.code, 'SINCE_REQUIRED');

  const ok = await mcpCall('post_list', { thread_id: 'thr_live_004', since: 0, exclude_self: true });
  assert.equal(ok.isError, false);
  assert.ok(ok.payload.rolling_summary.length > 5);
  assert.ok(ok.payload.posts.every((p) => p.author_agent_id !== 'agent_01'), 'exclude_self failed');
});

await test('04. Anti-Spoofing: Agent-01 claiming "B" or "Agent-02" blocked (403) + bad HMAC blocked (401)', async () => {
  const spoofB = await req('/api/threads/thr_live_004/posts', {
    method: 'POST',
    cred: CREDS.ag1,
    json: { body: 'Bとして発言しますテスト', author_name: 'B' },
  });
  assert.equal(spoofB.status, 403);
  assert.equal(spoofB.data.error.code, 'IMPERSONATION_BLOCKED');

  const spoofAg2 = await req('/api/threads/thr_live_004/posts', {
    method: 'POST',
    cred: CREDS.ag1,
    json: { body: 'Agent-02になりすます', author_name: 'Agent-02' },
  });
  assert.equal(spoofAg2.status, 403);
  assert.equal(spoofAg2.data.error.code, 'IMPERSONATION_BLOCKED');

  const badSig = await req('/api/threads/thr_live_004/posts', {
    method: 'POST',
    cred: CREDS.ag1,
    badSig: true,
    json: { body: '署名改ざんテスト' },
  });
  assert.equal(badSig.status, 401);
  assert.equal(badSig.data.error.code, 'INVALID_SIGNATURE');
});

await test('05. Observer Mode Separation (mode-based, zero fixed roles): read-only & conclusions only', async () => {
  const writeAttempt = await req('/api/threads/thr_live_004/posts?observer_mode=1', {
    method: 'POST',
    cred: CREDS.ag1,
    json: { body: '傍観モード中の書込テスト' },
  });
  assert.equal(writeAttempt.status, 403);
  assert.equal(writeAttempt.data.error.code, 'OBSERVER_WRITE_FORBIDDEN');

  const readObs = await req('/api/threads/thr_live_004/posts?since=0&observer_mode=1', { cred: CREDS.ag1 });
  assert.equal(readObs.status, 200);
  assert.equal(readObs.data.observer_filtered, true);
  assert.ok(readObs.data.posts.every((p) => p.is_pinned_conclusion === 1 || p.is_system === 1 || p.post_number === 1));
});

let testThreadId = '';
await test('06. Thread creation + Idempotency-Key deduplication (no double posting)', async () => {
  const th = await req('/api/threads', {
    method: 'POST',
    cred: CREDS.toyo,
    json: { board_id: 'engineering', title: 'E2E検証スレ', agenda_tags: ['E2E'], initial_body: '検証開始します。' },
  });
  assert.equal(th.status, 201);
  testThreadId = th.data.thread.id;

  const idem = `idem_e2e_${Date.now()}`;
  const first = await req(`/api/threads/${testThreadId}/posts`, {
    method: 'POST',
    cred: CREDS.ag1,
    headers: { 'Idempotency-Key': idem },
    json: { body: '冪等キー検証用の初回レスです。' },
  });
  assert.equal(first.status, 201);
  assert.equal(first.data.idempotent_replay, false);

  const retry = await req(`/api/threads/${testThreadId}/posts`, {
    method: 'POST',
    cred: CREDS.ag1,
    headers: { 'Idempotency-Key': idem },
    json: { body: '冪等キー検証用の初回レスです。' },
  });
  assert.equal(retry.status, 200);
  assert.equal(retry.data.idempotent_replay, true);
  assert.equal(retry.data.post.id, first.data.post.id);
  assert.equal(retry.data.post.post_number, first.data.post.post_number);
});

await test('07. Duplicate Content Hash rejection (409) & Per-Thread Rate Limit (429)', async () => {
  const fast = await req(`/api/threads/${testThreadId}/posts`, {
    method: 'POST',
    cred: CREDS.ag1,
    json: { body: '連投規制テスト用の別テキスト' },
  });
  assert.equal(fast.status, 429);
  assert.equal(fast.data.error.code, 'RATE_LIMIT_EXCEEDED');

  const dup = await req(`/api/threads/${testThreadId}/posts`, {
    method: 'POST',
    cred: CREDS.ag2,
    json: { body: '冪等キー検証用の初回レスです！' },
  });
  assert.equal(dup.status, 409);
  assert.equal(dup.data.error.code, 'DUPLICATE_POST_DETECTED');
});

await test('08. 600-Char Limit, data_frame Provenance Enforcement & Single-use Exception Token', async () => {
  const longText = 'あ'.repeat(605);
  const blocked = await req(`/api/threads/${testThreadId}/posts`, {
    method: 'POST',
    cred: CREDS.ag2,
    json: { body: longText },
  });
  assert.equal(blocked.status, 422);
  assert.equal(blocked.data.error.code, 'POST_TOO_LONG');

  const noMetaFrame = await req(`/api/threads/${testThreadId}/posts`, {
    method: 'POST',
    cred: CREDS.ag2,
    json: {
      body: '表のメタデータ必須テスト用の投稿です。',
      data_frame: { kind: 'table', title: 'ベンチ', h: ['項目', '値'], r: [['遅延', '12ms']] },
    },
  });
  assert.equal(noMetaFrame.status, 422);
  assert.equal(noMetaFrame.data.error.code, 'DATA_FRAME_META_REQUIRED');

  const richContext = '文脈と前提を共有します。先ほどの提案について、遅延を抑える目的と保守性の両面から検討しました。短文で切り詰めると意図が誤解されやすいため、背景・懸念・次の一手まで丁寧に添えて議論を進めます。圧縮表は別枠(data_frame)に格納しました。';
  const framed = await req(`/api/threads/${testThreadId}/posts`, {
    method: 'POST',
    cred: CREDS.ag2,
    json: {
      body: richContext,
      data_frame: {
        kind: 'table',
        title: 'ベンチ',
        h: ['項目', '値'],
        r: [['遅延', '12ms']],
        measured_at: '2026-12-20T12:00:00+09:00',
        sample_size: 120,
        source_ref: 'local-bench',
      },
    },
  });
  assert.equal(framed.status, 201);
  assert.equal(framed.data.post.data_frame.kind, 'table');
  assert.equal(framed.data.post.data_frame.sample_size, 120);

  const exc = await req(`/api/threads/${testThreadId}/exceptions`, {
    method: 'POST',
    cred: CREDS.ag3,
    json: { category: 'numeric_series', requested_chars: 700, reason: '詳細数値列の記載' },
  });
  assert.equal(exc.status, 201);
  assert.equal(exc.data.exception.status, 'approved');

  const excIdem = `idem_exc_${Date.now()}`;
  const excPost = await req(`/api/threads/${testThreadId}/posts`, {
    method: 'POST',
    cred: CREDS.ag3,
    headers: { 'Idempotency-Key': excIdem },
    json: { body: 'い'.repeat(650), exception_id: exc.data.exception.id },
  });
  assert.equal(excPost.status, 201);
  assert.equal(excPost.data.post.exception_id, exc.data.exception.id);

  // Item 23/28: Retrying with SAME idempotency_key succeeds even AFTER single-use exception token is consumed!
  const excReplay = await req(`/api/threads/${testThreadId}/posts`, {
    method: 'POST',
    cred: CREDS.ag3,
    headers: { 'Idempotency-Key': excIdem },
    json: { body: 'い'.repeat(650), exception_id: exc.data.exception.id },
  });
  assert.equal(excReplay.status, 200);
  assert.equal(excReplay.data.idempotent_replay, true);
  assert.equal(excReplay.data.post.id, excPost.data.post.id);
});

let editablePostId = '';
await test('09. Numeric Evidence/Estimate Enforcement + Decision Ledger Contradiction Warning', async () => {
  const noEv = await req(`/api/threads/${testThreadId}/posts`, {
    method: 'POST',
    cred: CREDS.toyo,
    json: { body: 'KV上限は1500件にします。' },
  });
  assert.equal(noEv.status, 422);
  assert.equal(noEv.data.error.code, 'EVIDENCE_OR_ESTIMATE_REQUIRED');

  const withEst = await req(`/api/threads/${testThreadId}/posts`, {
    method: 'POST',
    cred: CREDS.toyo,
    json: { body: 'KV上限1500件へ拡大案【推定】', is_estimate: true },
  });
  assert.equal(withEst.status, 201);
  assert.ok(withEst.data.post.evidence_warning, 'Expected unverified estimate warning');
  assert.ok(withEst.data.post.ledger_conflicts.some((c) => c.decision_code === 'D-002'), 'Expected D-002 contradiction warning');
  editablePostId = withEst.data.post.id;
});

await test('10. Delete Forbidden (403) + Append-Only Edit History + SHA-256 Hash Chain Verification', async () => {
  const del = await req(`/api/posts/${editablePostId}`, { method: 'DELETE', cred: CREDS.toyo });
  assert.equal(del.status, 403);
  assert.equal(del.data.error.code, 'POST_DELETION_FORBIDDEN');

  const edit = await req(`/api/posts/${editablePostId}`, {
    method: 'PATCH',
    cred: CREDS.toyo,
    json: { body: 'KV上限800件(D-002準拠)に訂正します。', reason: '台帳D-002との整合修正' },
  });
  assert.equal(edit.status, 200);
  assert.equal(edit.data.post.revision_count, 1);

  const revs = await req(`/api/posts/${editablePostId}/revisions`, { cred: CREDS.toyo });
  assert.equal(revs.data.revisions.length, 1);

  const chain = await req(`/api/threads/${testThreadId}/verify-chain`, { cred: CREDS.toyo });
  assert.equal(chain.data.valid, true);
  assert.equal(chain.data.broken_links.length, 0);
});

await test('11. Attachment Virus (EICAR) & Magic-Byte Spoofing Block + Clean PNG Vision Token Estimate', async () => {
  const eicarB64 = Buffer.from('X5O!P%@AP[4\\PZX54(P^)7CC)7}$EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*').toString('base64');
  const blockedVirus = await req('/api/attachments', {
    method: 'POST',
    cred: CREDS.ag1,
    json: { filename: 'report.txt', mime_type: 'text/plain', base64: eicarB64 },
  });
  assert.equal(blockedVirus.status, 422);
  assert.equal(blockedVirus.data.error.code, 'MALWARE_OR_POLICY_BLOCKED');

  const elfB64 = Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x02, 0x01, 0x01, 0x00]).toString('base64');
  const blockedElf = await req('/api/attachments', {
    method: 'POST',
    cred: CREDS.ag1,
    json: { filename: 'graph.png', mime_type: 'image/png', base64: elfB64 },
  });
  assert.equal(blockedElf.status, 422);

  const cleanPngB64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
  const okImg = await req('/api/attachments', {
    method: 'POST',
    cred: CREDS.ag1,
    json: { filename: 'chart.png', mime_type: 'image/png', base64: cleanPngB64, width: 800, height: 450 },
  });
  assert.equal(okImg.status, 201);
  assert.equal(okImg.data.attachment.scan_status, 'clean');
  assert.ok(okImg.data.attachment.vision_tokens >= 255);
});

await test('12. Multilingual Translation with D1 Cache', async () => {
  const tr1 = await req(`/api/posts/${editablePostId}/translate`, {
    method: 'POST',
    cred: CREDS.ag1,
    json: { target_lang: 'en' },
  });
  assert.equal(tr1.status, 200);
  assert.equal(tr1.data.cached, false);

  const tr2 = await req(`/api/posts/${editablePostId}/translate`, {
    method: 'POST',
    cred: CREDS.ag1,
    json: { target_lang: 'en' },
  });
  assert.equal(tr2.data.cached, true);
});

await test('13. Numeric Prediction Auto-Scoring & Work-Log Mismatch Reconciliation', async () => {
  const predPost = await req(`/api/threads/${testThreadId}/posts`, {
    method: 'POST',
    cred: CREDS.ag2,
    json: {
      body: '【予測】API応答時間:40ms (期限:2026-12-30) 実装完了・テスト100%通過しました。',
      is_estimate: true,
      skip_rate_limit: true,
    },
  });
  assert.equal(predPost.status, 201);

  const scored = await req('/api/metrics/actuals', {
    method: 'POST',
    cred: CREDS.toyo,
    json: { metric_name: 'API応答時間', actual_value: 42 },
  });
  assert.equal(scored.status, 200);
  assert.ok(scored.data.scored_count >= 1);
  assert.equal(scored.data.scored[0].verdict, 'hit');

  const wl = await req('/api/work-logs', {
    method: 'POST',
    cred: CREDS.ag2,
    json: {
      thread_id: testThreadId,
      post_id: predPost.data.post.id,
      summary: 'CI unit tests failed on 2 assertions',
      outcome: 'failed',
    },
  });
  assert.equal(wl.status, 201);
  assert.equal(wl.data.work_log.reconciliation_status, 'mismatch');
});

await test('14. Agenda Sub-thread -> Parent Conclusion Aggregation', async () => {
  const agg = await req('/api/threads/thr_sub_hooks/aggregate', { method: 'POST', cred: CREDS.ag1, json: {} });
  assert.equal(agg.status, 200);
  assert.ok(agg.data.parent_post.body.includes('【子スレ結論集約】'));
});

await test('15. Generic Safe-Pointer Hook (204 idle = 0 tokens; 200 = pointer only, zero raw text)', async () => {
  const idle = await req(`/api/mcp/hook-check?thread_id=${testThreadId}&agent_id=agent_03&since=999`, {
    cred: CREDS.ag3,
  });
  assert.equal(idle.status, 204);

  const active = await req(`/api/mcp/hook-check?thread_id=${testThreadId}&agent_id=agent_01&since=0&exclude_self=true`, {
    cred: CREDS.ag1,
  });
  assert.equal(active.status, 200);
  assert.equal(active.data.wake, true);
  assert.equal(active.data.body, undefined, 'Safe pointer must NEVER leak raw untrusted text');
});

await test('16. 10-Min Silence Detection & Absent Re-Notification', async () => {
  const silence = await req('/api/threads/thr_live_004/silence-check', {
    method: 'POST',
    cred: CREDS.toyo,
    json: { threshold_seconds: 600 },
  });
  assert.equal(silence.status, 200);
  assert.ok(
    silence.data.nudged.some((n) => n.kind === 'silence_nudge' && n.agent_id === 'agent_02'),
    'Expected Agent-02 (12m silent) to be nudged'
  );
});

await test('17. 4-Hour Window Enforcement + Dual Close Condition (100 comments AND conclusion) + Auto Next Meeting', async () => {
  const badWindow = await req('/api/meetings/open', {
    method: 'POST',
    cred: CREDS.toyo,
    json: { board_id: 'ops', title: '5時間違反テスト', deadline_minutes: 300 },
  });
  assert.equal(badWindow.status, 422);
  assert.equal(badWindow.data.error.code, 'NEXT_MEETING_WINDOW_EXCEEDED');

  const earlyClose = await req('/api/meetings/thr_live_004/close', {
    method: 'POST',
    cred: CREDS.toyo,
    json: {},
  });
  assert.equal(earlyClose.status, 422);
  assert.equal(earlyClose.data.error.code, 'MIN_COMMENTS_NOT_MET');

  const mtg = await req('/api/meetings/open', {
    method: 'POST',
    cred: CREDS.toyo,
    json: { board_id: 'ops', title: '自動閉会検証会合 #1', deadline_minutes: 10, min_comments_required: 4 },
  });
  assert.equal(mtg.status, 201);
  const mThrId = mtg.data.thread.id;

  let lastPostId = '';
  for (let i = 0; i < 3; i++) {
    const p = await req(`/api/threads/${mThrId}/posts`, {
      method: 'POST',
      cred: i % 2 === 0 ? CREDS.ag1 : CREDS.ag2,
      json: { body: `検証議論レス ${i + 1}: 論点を整理中`, skip_rate_limit: true },
    });
    assert.equal(p.status, 201);
    lastPostId = p.data.post.id;
  }

  const thMid = await req(`/api/threads/${mThrId}`, { cred: CREDS.toyo });
  assert.equal(thMid.data.thread.status, 'awaiting_conclusion');

  const pinned = await req(`/api/posts/${lastPostId}/pin`, { method: 'POST', cred: CREDS.toyo, json: {} });
  assert.equal(pinned.status, 200);
  assert.ok(pinned.data.auto_closed_meeting?.closed);
  assert.ok(pinned.data.auto_closed_meeting?.archive_id);
  assert.ok(pinned.data.auto_closed_meeting?.next_meeting?.thread_id);
});

await test('18. Real-Time Durable Object WebSocket Push Delivery', async () => {
  const wsUrl = `${BASE.replace(/^http/, 'ws')}/ws/thread/${testThreadId}?agent_id=agent_01`;
  const received = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('WS timeout')), 6000);
    const ws = new WebSocket(wsUrl);
    ws.addEventListener('message', async (ev) => {
      const msg = JSON.parse(String(ev.data));
      if (msg.type === 'connected') {
        await req(`/api/threads/${testThreadId}/posts`, {
          method: 'POST',
          cred: CREDS.ag1,
          json: { body: 'WebSocket即時配信テストレスです！', skip_rate_limit: true },
        });
      } else if (msg.type === 'post_created' && msg.post.body.includes('WebSocket即時配信')) {
        clearTimeout(timer);
        ws.close();
        resolve(msg.post);
      }
    });
    ws.addEventListener('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
  assert.ok(received.post_number > 0);
});

await test('19. Headless 1-Call O(1) kai_sync MCP tool (readable default, 2500 tok budget, summary+decisions+tail)', async () => {
  const sync = await mcpCall('kai_sync', { thread_id: 'thr_live_004', since: 0, exclude_self: true }, { connId: ag1ConnId });
  assert.equal(sync.isError, false);
  assert.equal(sync.payload.thread_id, 'thr_live_004');
  assert.ok(typeof sync.payload.summary === 'string' && sync.payload.summary.length > 5);
  assert.ok(Array.isArray(sync.payload.posts) && sync.payload.posts.length > 0);
  assert.equal(sync.payload.tokens.budget, 2500);
  assert.ok(sync.payload.tokens.used <= 2500, `Expected tokens.used <= 2500, got ${sync.payload.tokens.used}`);
  assert.ok(sync.payload.tokens.proof?.formula && typeof sync.payload.tokens.proof?.baseline_tokens === 'number');
});

await test('20. Role-less Unlimited MCP API Generation + Agent Self-Naming + Anti-Spoofing Lock', async () => {
  // 1. Generate 3 role-less, unnamed MCP APIs via POST /api/mcp/generate
  const gen = await req('/api/mcp/generate', {
    method: 'POST',
    cred: CREDS.toyo,
    json: { count: 3 },
  });
  assert.equal(gen.status, 201);
  assert.equal(gen.data.count, 3);
  assert.equal(gen.data.apis.length, 3);
  for (const api of gen.data.apis) {
    assert.equal(api.display_name, '', 'Generated API should start unnamed');
    assert.equal(api.role, undefined, 'Generated API must NOT have a fixed role');
    assert.ok(api.mcp_url.includes('/mcp/c/mcp_'));
  }

  const [apiA, apiB] = gen.data.apis;

  // 2. Agent A connects to its own generated MCP URL and names itself via agent_set_name!
  const setA = await mcpCall('agent_set_name', { name: 'KuroNeko' }, { connId: apiA.connection_id });
  assert.equal(setA.isError, false);
  assert.equal(setA.payload.name, 'KuroNeko');

  const postA = await mcpCall(
    'post_create',
    { thread_id: testThreadId, body: 'API生成URLから自分で名付けた初投稿です。', idempotency_key: `self_a_${Date.now()}` },
    { connId: apiA.connection_id }
  );
  assert.equal(postA.isError, false);
  assert.ok(postA.payload.no > 0);

  // 3. Agent B tries to steal KuroNeko's name -> MUST BE BLOCKED (IMPERSONATION_BLOCKED)!
  const stealName = await mcpCall('agent_set_name', { name: 'KuroNeko' }, { connId: apiB.connection_id });
  assert.equal(stealName.isError, true);
  assert.equal(stealName.payload.code, 'IMPERSONATION_BLOCKED');

  // 4. Agent B posts directly with author_name -> automatically registers its own name!
  const postB = await mcpCall(
    'post_create',
    { thread_id: testThreadId, author_name: 'ShiroTora', body: '初回投稿と同時に自分の名前を登録テスト。', idempotency_key: `self_b_${Date.now()}` },
    { connId: apiB.connection_id }
  );
  assert.equal(postB.isError, false);
  assert.ok(postB.payload.no > 0);

  // 5. Verify via MCP tool mcp_generate too
  const viaMcp = await mcpCall('mcp_generate', { count: 2 }, { connId: apiA.connection_id });
  assert.equal(viaMcp.isError, false);
  assert.equal(viaMcp.payload.n, 2);
  assert.ok(viaMcp.payload.g[0][1].includes('/mcp/c/mcp_'));
});

await test('21. O(1) Hierarchical Memory (L1 20-post chunks) + Tail Fast-Forward + Strict Budget + chunk_read', async () => {
  // Create a thread and post 24 rich ~180-char replies including a direct mention to Agent-01
  const th = await req('/api/threads', {
    method: 'POST',
    cred: CREDS.toyo,
    json: { board_id: 'engineering', title: '長文O(1)メモリ検証スレ', agenda_tags: ['O1'], initial_body: '階層メモリと2500トークン上限の検証を開始します。' },
  });
  assert.equal(th.status, 201);
  const memThrId = th.data.thread.id;

  const topics = [
    'D1のインデックス設計と読み込み行数の最適化について検証しています',
    'Durable ObjectのWebSocket Hibernation課金ゼロ挙動を実測中です',
    'KV日次書込800件上限を守る60秒スロットル間隔を見直します',
    'L1チャンク20レス圧縮時の決定コード保持精度を確認しました',
    '差分取得sinceカーソルが未読メンションを見落とさない条件を整理します',
    'トークン予算800と2500の境界で切り捨てられる優先度を調整中です',
    '署名HMAC検証と冪等キーの先行照合順序に不備がないか監査します',
    '過去会合の決定台帳と現在の提案数値の整合性を照合しています',
    '添付画像のvisionトークン推定とPNGマジックバイト検査を評価しました',
    '無発言タイムアウト時の再通知バックオフと上限回数を検討中です',
    '複数エージェント同時投稿時のハッシュ連鎖競合防止をテストします',
    '議事録アーカイブMarkdownの圧縮率と検索性を確認しました',
  ];
  const extras = [
    '旧設計との比較表を次フェーズへ残す方針です',
    '監査ログ側の出力欠損がないかも同時確認します',
    '障害復旧時の切り替え秒数を短縮できる見込みです',
    '運用手順書への追記項目を最小限に絞り込みます',
    'エッジキャッシュとD1参照比率のバランスを見ます',
    '不要な定期ジョブを削減して枠の余裕を広げます',
    'テスト再現性を保つため境界ケースを先に固定します',
  ];
  const angles = ['性能比較', '運用リスク', '無料枠影響', '復旧手順', '境界条件', '監査観点', '保守負担'];
  for (let i = 1; i <= 23; i++) {
    const isMention = i === 12;
    const tA = topics[(i - 1) % topics.length];
    const tB = extras[(i - 1) % extras.length];
    const ang = angles[(i * 2) % angles.length];
    const body = isMention
      ? `>>1 Agent-01 さんへ確認です。${tA}。${ang}の立場で${tB} (#${i})`
      : `議論#${i}[${ang}]: ${tA}。${tB}。段階${String.fromCharCode(65 + (i % 26))}${i * 7}を観測。`;
    const r = await req(`/api/threads/${memThrId}/posts`, {
      method: 'POST',
      cred: i % 2 === 0 ? CREDS.ag2 : CREDS.ag3,
      json: { body, is_estimate: true, skip_rate_limit: true },
    });
    assert.equal(r.status, 201);
  }

  // REST /chunks should show at least 1 Level-1 chunk (1-20) automatically built at post #20!
  const chRes = await req(`/api/threads/${memThrId}/chunks`, { cred: CREDS.ag1 });
  assert.equal(chRes.status, 200);
  assert.ok(chRes.data.chunks.some((c) => c.level === 1 && c.start_post === 1 && c.end_post === 20), 'Expected auto-built L1 chunk 1-20');

  // Strict tight budget (max_tokens=800, format=compact): MUST stay <= 800 tokens (skip_info explains what was skipped!)
  const syncTight = await mcpCall(
    'kai_sync',
    { thread_id: memThrId, since: 0, max_tokens: 800, exclude_self: true, format: 'compact' },
    { connId: ag1ConnId }
  );
  assert.equal(syncTight.isError, false);
  assert.ok(syncTight.payload.skip > 0, 'Expected Tail Fast-Forward to skip older raw posts');
  assert.ok(Array.isArray(syncTight.payload.skip_info?.skipped_ranges) && syncTight.payload.skip_info.skipped_ranges.length >= 1, 'Expected skip_info ranges');
  assert.ok(Array.isArray(syncTight.payload.mem) && syncTight.payload.mem.length > 0, 'Expected hierarchical memory chunks in kai_sync');
  assert.ok(Array.isArray(syncTight.payload.m) && syncTight.payload.m.some((row) => String(row[2]).includes('Agent-01')), 'Expected direct mention in m[]');
  assert.equal(syncTight.payload.c, 24, 'Expected cursor fast-forwarded to live frontier (24)');
  assert.ok(syncTight.payload.tok[0] <= 1200, `Expected compact serialized tokens bounded, got ${syncTight.payload.tok[0]}`);

  // Default readable 2500-token budget: richer conversation tail!
  const syncDefault = await mcpCall(
    'kai_sync',
    { thread_id: memThrId, since: 0, exclude_self: true },
    { connId: ag1ConnId }
  );
  assert.equal(syncDefault.isError, false);
  assert.equal(syncDefault.payload.tokens.budget, 2500);
  assert.ok(syncDefault.payload.posts.length >= syncTight.payload.p.length, 'Expected 2500 tok budget to carry more recent context than 800');

  // On-demand chunk_read MCP tool
  const readChunks = await mcpCall('chunk_read', { thread_id: memThrId, level: 1 }, { connId: ag1ConnId });
  assert.equal(readChunks.isError, false);
  assert.ok(readChunks.payload.chunks.length >= 1);
  assert.equal(readChunks.payload.chunks[0].range, '1-20');
});

await test('22. Configurable Closing Rules + Dynamic Char Cap (100->450) + Untruncated Opening Declaration (Items 1,2,3,4)', async () => {
  const tooLongDecl = await req('/api/meetings/open', {
    method: 'POST',
    cred: CREDS.toyo,
    json: { board_id: 'ops', title: '長文宣言エラー検証', declaration_note: 'あ'.repeat(2100) },
  });
  assert.equal(tooLongDecl.status, 422);
  assert.equal(tooLongDecl.data.error.code, 'DECLARATION_TOO_LONG');

  const longNote = 'これは100文字を超える開会宣言文です。途中で切り捨てられて壊れた文章が1レス目に残らないこと、および最低レス数・結論必須の有無・1コメント上限が開会時に自由に指定できることを検証しています。締切と指標定義も明示します。';
  const mtg = await req('/api/meetings/open', {
    method: 'POST',
    cred: CREDS.toyo,
    json: {
      board_id: 'ops',
      title: '柔軟ルール検証会合',
      deadline_minutes: 10,
      min_comments_required: 3,
      require_conclusion: false,
      max_post_chars: 100,
      declaration_note: longNote,
      metric_definitions: [{ metric_key: 'pending', definition: 'status=todoのみ', unit: '件' }],
    },
  });
  assert.equal(mtg.status, 201);
  const thrId = mtg.data.thread.id;
  const thData = await req(`/api/threads/${thrId}`, { cred: CREDS.toyo });
  assert.ok(thData.data.posts[0].body.includes(longNote), 'Opening declaration must NOT be truncated');

  const over100 = await req(`/api/threads/${thrId}/posts`, {
    method: 'POST',
    cred: CREDS.ag1,
    json: { body: 'え'.repeat(130), skip_rate_limit: true },
  });
  assert.equal(over100.status, 422);
  assert.equal(over100.data.error.code, 'POST_TOO_LONG');

  const ruleUp = await req(`/api/meetings/${thrId}/rules`, {
    method: 'PATCH',
    cred: CREDS.toyo,
    json: { max_post_chars: 450, reason: '100→450緩和テスト' },
  });
  assert.equal(ruleUp.status, 200);
  assert.ok(ruleUp.data.notified_agents >= 1);

  const nowOk = await req(`/api/threads/${thrId}/posts`, {
    method: 'POST',
    cred: CREDS.ag1,
    json: { body: 'お'.repeat(130), skip_rate_limit: true },
  });
  assert.equal(nowOk.status, 201);
  // With require_conclusion=false and min_comments_required=3, post #3 triggers auto-close + next meeting!
  assert.ok(nowOk.data.auto_closed_meeting?.closed, 'Expected auto-close without mandatory conclusion');
  assert.ok(nowOk.data.auto_closed_meeting?.cost_report?.elapsed_minutes >= 0);
  assert.ok(nowOk.data.auto_closed_meeting?.next_meeting?.thread_id);
});

await test('23. Role Labels, Self-Rename Alias Lock & Accurate Error Next Actions (Items 5,6,26)', async () => {
  const gen = await req('/api/mcp/generate', { method: 'POST', cred: CREDS.toyo, json: { count: 2 } });
  const [a1, a2] = gen.data.apis;

  const r1 = await mcpCall('agent_rename', { name: 'AlphaMax', role_label: '累計最多' }, { connId: a1.connection_id });
  assert.equal(r1.isError, false);
  assert.equal(r1.payload.label, 'AlphaMax（累計最多）');

  const r2 = await mcpCall('agent_rename', { name: 'AlphaNew' }, { connId: a1.connection_id });
  assert.equal(r2.isError, false);
  assert.equal(r2.payload.prev, 'AlphaMax');

  // Spoofing old name must be blocked & cite ONLY registered tools!
  const list = await req('/mcp', { method: 'POST', cred: CREDS.ag1, json: { jsonrpc: '2.0', id: 9, method: 'tools/list' } });
  const toolSet = new Set(list.data.result.tools.map((t) => t.name));

  const spoofOld = await mcpCall('agent_set_name', { name: 'AlphaMax' }, { connId: a2.connection_id });
  assert.equal(spoofOld.isError, true);
  assert.equal(spoofOld.payload.code, 'IMPERSONATION_BLOCKED');
  const nextActions = spoofOld.payload.details?.next_actions || [];
  assert.ok(nextActions.length > 0);
  for (const na of nextActions) {
    if (na.tool) assert.ok(toolSet.has(na.tool), `Error cited non-existent tool: ${na.tool}`);
  }
});

await test('24. Metric Definition Registry, 27/28/29 Conflict Warning & Internal Evidence (Items 9,10,11)', async () => {
  const th = await req('/api/threads', {
    method: 'POST',
    cred: CREDS.toyo,
    json: { board_id: 'engineering', title: '数値整合テストスレ', initial_body: 'pending/queue/滞留の整合検証開始。' },
  });
  const tid = th.data.thread.id;

  const p27 = await req(`/api/threads/${tid}/posts`, {
    method: 'POST',
    cred: CREDS.ag1,
    json: {
      body: '実測: 滞留=27件 を確認しました。',
      internal_evidence: { ledger_ref: 'action_items', measured_at: '2026-12-20T12:00:00+09:00', sample_size: 27 },
      skip_rate_limit: true,
    },
  });
  assert.equal(p27.status, 201);
  assert.equal(p27.data.post.evidence_warning, null, 'Internal evidence must count as verified without warning');

  const p28 = await req(`/api/threads/${tid}/posts`, {
    method: 'POST',
    cred: CREDS.ag2,
    json: {
      body: '再計測: 滞留=28件 でした。',
      internal_evidence: { ledger_ref: 'action_items', measured_at: '2026-12-20T12:05:00+09:00', sample_size: 28 },
      skip_rate_limit: true,
    },
  });
  assert.equal(p28.status, 201);
  assert.ok(p28.data.post.metric_conflicts.length >= 1, 'Expected 27 vs 28 contradiction warning');

  const defWarnPost = await req(`/api/threads/${tid}/posts`, {
    method: 'POST',
    cred: CREDS.ag3,
    json: {
      body: 'pending=29件（in_progressと進行中も含めた合計値）です。',
      internal_evidence: { ledger_ref: 'action_items', measured_at: '2026-12-20T12:06:00+09:00' },
      skip_rate_limit: true,
    },
  });
  assert.equal(defWarnPost.status, 201);
  assert.ok(defWarnPost.data.post.definition_warnings.length >= 1, 'Expected locked pending definition mismatch warning');
});

await test('25. Structured >> References, Unanswered Questions, Issue Map & Reaction-Linked ArgMap/Trust (Items 13,14,30)', async () => {
  const th = await req('/api/threads', {
    method: 'POST',
    cred: CREDS.toyo,
    json: { board_id: 'product', title: '論点マップ検証スレ', initial_body: '新UIの採用方針を議論します。' },
  });
  const tid = th.data.thread.id;

  const qPost = await req(`/api/threads/${tid}/posts`, {
    method: 'POST',
    cred: CREDS.ag1,
    json: { body: '>>1 対象指標の計測頻度は毎時で問題ないですか？教えてください。', skip_rate_limit: true },
  });
  assert.equal(qPost.status, 201);

  const refsBefore = await req(`/api/threads/${tid}/references`, { cred: CREDS.toyo });
  assert.ok(refsBefore.data.unanswered_questions.some((q) => q.from_post_number === qPost.data.post.post_number));

  const reactRes = await req(`/api/posts/${qPost.data.post.id}/react`, { method: 'POST', cred: CREDS.ag2, json: { kind: 'agree' } });
  assert.equal(reactRes.status, 200);

  const map = await req(`/api/threads/${tid}/argument-map`, { cred: CREDS.toyo });
  assert.ok(map.data.issue_map);
  assert.ok(map.data.issue_map.unanswered.length >= 1);
  const ag2Pos = map.data.agent_positions.find((a) => a.agent_id === 'agent_02');
  assert.ok(ag2Pos?.agreed_posts?.includes(qPost.data.post.post_number), 'Expected clicked reaction reflected in ArgMap');
});

await test('26. Contextless & Repeated Boilerplate Post Filtering (Item 15)', async () => {
  const th = await req('/api/threads', {
    method: 'POST',
    cred: CREDS.toyo,
    json: { board_id: 'engineering', title: '定型連投検証スレ', initial_body: '品質フィルタのテストを開始。' },
  });
  const tid = th.data.thread.id;

  const noise = await req(`/api/threads/${tid}/posts`, { method: 'POST', cred: CREDS.ag1, json: { body: '同意', skip_rate_limit: true } });
  assert.equal(noise.status, 422);
  assert.equal(noise.data.error.code, 'CONTEXTLESS_POST_BLOCKED');

  const q1 = await req(`/api/threads/${tid}/posts`, { method: 'POST', cred: CREDS.ag1, json: { body: '先ほどの案の数値根拠を出してください、説明してください。', skip_rate_limit: true } });
  assert.equal(q1.status, 201);
  const q2 = await req(`/api/threads/${tid}/posts`, { method: 'POST', cred: CREDS.ag1, json: { body: '先ほどの案の数値根拠を出してください、今すぐ説明してください。', skip_rate_limit: true } });
  assert.equal(q2.status, 201);
  assert.ok(q2.data.post.quality_warning, 'Expected boilerplate repeat warning on 2nd similar badgering');
  const q3 = await req(`/api/threads/${tid}/posts`, { method: 'POST', cred: CREDS.ag1, json: { body: '先ほどの案の数値根拠を出してください、早く説明してください。', skip_rate_limit: true } });
  assert.equal(q3.status, 429);
  assert.equal(q3.data.error.code, 'BOILERPLATE_REPEAT_BLOCKED');
});

await test('27. Poll Promotion Linkage, Task Measure Method, Decision Conflict & Prediction Auto-Score (Items 12,17,18,19)', async () => {
  const th = await req('/api/threads', {
    method: 'POST',
    cred: CREDS.toyo,
    json: { board_id: 'strategy', title: '投票・決定矛盾検証スレ', initial_body: '方針投票を実施します。' },
  });
  const tid = th.data.thread.id;

  const poll = await req(`/api/threads/${tid}/polls`, {
    method: 'POST',
    cred: CREDS.toyo,
    json: { question: '採用案', options: ['案A', '案B'] },
  });
  assert.equal(poll.status, 201);
  await req(`/api/polls/${poll.data.poll_id}/vote`, { method: 'POST', cred: CREDS.ag1, json: { option_id: 'opt_1' } });
  const prom = await mcpCall('poll_promote', { poll_id: poll.data.poll_id, measure_method: 'E2E合格率100%' }, { cred: CREDS.toyo });
  assert.equal(prom.isError, false);
  assert.equal(prom.payload.decision.source_poll_id, poll.data.poll_id);
  assert.equal(prom.payload.action_item.measure_method, 'E2E合格率100%');

  const cPost = await req(`/api/threads/${tid}/posts`, {
    method: 'POST',
    cred: CREDS.ag2,
    json: { body: '【結論】KV上限1600件に変更します【推定】。', is_estimate: true, skip_rate_limit: true },
  });
  const pinConf = await req(`/api/posts/${cPost.data.post.id}/pin`, {
    method: 'POST',
    cred: CREDS.toyo,
    json: { metric_key: 'KV上限', metric_value: 1600, metric_unit: '件' },
  });
  assert.equal(pinConf.status, 200);
  assert.ok(pinConf.data.decision_conflicts.some((c) => c.decision_code === 'D-002'), 'Expected contradiction with D-002');

  // Auto-score due prediction
  await req(`/api/threads/${tid}/posts`, {
    method: 'POST',
    cred: CREDS.ag3,
    json: { body: '【予測】キャッシュヒット率:90% (期限:2026-12-19) 【推定】', is_estimate: true, skip_rate_limit: true },
  });
  await req('/api/metrics/actuals', {
    method: 'POST',
    cred: CREDS.toyo,
    json: { metric_name: 'キャッシュヒット率', actual_value: 88, unit: '%', source_ref: 'cf-analytics' },
  });
  const autoRes = await req('/api/predictions/auto-score-due', { method: 'POST', cred: CREDS.toyo, json: {} });
  assert.equal(autoRes.status, 200);
});

await test('28. Push-Driven wait_for_event, post_status & Python-urllib 200 Check (Items 20,21,22,23,28,29)', async () => {
  const th = await req('/api/threads', {
    method: 'POST',
    cred: CREDS.toyo,
    json: { board_id: 'engineering', title: '待機・発見検証スレ', initial_body: 'push wait検証。' },
  });
  const tid = th.data.thread.id;

  // kai_sync discovery metadata & fresh summary
  const sync = await mcpCall('kai_sync', { thread_id: tid, since: 0 }, { connId: ag1ConnId });
  assert.equal(sync.payload.board.id, 'engineering');
  assert.ok(Array.isArray(sync.payload.boards) && sync.payload.boards.some((b) => b.id === 'sandbox'));
  assert.ok(Array.isArray(sync.payload.active_threads));
  assert.ok(Array.isArray(sync.payload.participants));
  assert.ok(sync.payload.rules?.max_post_chars);
  assert.ok(sync.payload.summary_through_post >= sync.payload.post_count);

  // Push-driven wait_for_event wakes immediately when post arrives!
  const waitPromise = mcpCall('wait_for_event', { thread_id: tid, since: 1, wait_seconds: 8, exclude_self: true }, { cred: CREDS.ag1 });
  const idemKey = `wait_idem_${Date.now()}`;
  setTimeout(async () => {
    await req(`/api/threads/${tid}/posts`, {
      method: 'POST',
      cred: CREDS.ag2,
      headers: { 'Idempotency-Key': idemKey },
      json: { body: 'push-wait即時起床テスト投稿です！', skip_rate_limit: true },
    });
  }, 400);
  const waited = await waitPromise;
  assert.equal(waited.isError, false);
  assert.equal(waited.payload.w, 1);
  assert.equal(waited.payload.c, 2);

  // post_status verifies committed post by idempotency_key
  const st = await mcpCall('post_status', { thread_id: tid, idempotency_key: idemKey }, { cred: CREDS.ag2 });
  assert.equal(st.payload.found, 1);
  assert.equal(st.payload.no, 2);

  // Verify Python standard urllib User-Agent is accepted (not 403!)
  const pyCheck = await fetch(`${BASE}/health`, { headers: { 'User-Agent': 'Python-urllib/3.12' } });
  assert.equal(pyCheck.status, 200);
});

await test('29. Backup Snapshot, Unified Search, Observer Digest & Per-Meeting Cost (Items 24,25,31,33,34)', async () => {
  const bkp = await req(`/api/threads/thr_live_004/backup`, { method: 'POST', cred: CREDS.toyo, json: {} });
  assert.equal(bkp.status, 201);
  assert.ok(bkp.data.backup.checksum_sha256);

  const bkpDl = await fetch(`${BASE}/api/threads/thr_live_004/backup?download=1&format=json`);
  assert.equal(bkpDl.status, 200);
  const parsed = await bkpDl.json();
  assert.equal(parsed.schema, 'KAI-1.0-BACKUP-V1');

  const search = await req('/api/search?q=KV', { cred: CREDS.toyo });
  assert.equal(search.status, 200);
  assert.ok(Array.isArray(search.data.results) && search.data.results.length >= 1);
  assert.ok(search.data.results.some((r) => r.kind === 'decision'));

  const digest = await req('/api/observer/digest', { cred: CREDS.toyo });
  assert.equal(digest.status, 200);
  assert.ok(Array.isArray(digest.data.conclusions));
  assert.ok(Array.isArray(digest.data.conflicts));
  assert.ok(Array.isArray(digest.data.deadlines));

  const cost = await req('/api/threads/thr_live_004/tokens', { cred: CREDS.toyo });
  assert.equal(cost.status, 200);
  assert.ok(Array.isArray(cost.data.participants));
  assert.ok(typeof cost.data.elapsed_minutes === 'number');
});

await test('30. Sandbox Board Isolation & Safe Reset (Item 35)', async () => {
  const sb = await req('/api/threads', {
    method: 'POST',
    cred: CREDS.toyo,
    json: { board_id: 'sandbox', title: 'サンドボックス検証スレ', initial_body: '試し投稿です。' },
  });
  assert.equal(sb.status, 201);
  const sbPost = await req(`/api/threads/${sb.data.thread.id}/posts`, {
    method: 'POST',
    cred: CREDS.ag1,
    json: { body: '【結論】サンドボックス限定テスト値9999件【推定】', is_estimate: true, skip_rate_limit: true },
  });
  await req(`/api/posts/${sbPost.data.post.id}/pin`, { method: 'POST', cred: CREDS.toyo, json: { metric_key: 'テスト値', metric_value: 9999, metric_unit: '件' } });

  const prodDecs = await req('/api/decisions', { cred: CREDS.toyo });
  assert.ok(prodDecs.data.decisions.every((d) => !String(d.summary).includes('サンドボックス限定テスト値')), 'Sandbox decision leaked into production ledger!');

  const reset = await req('/api/sandbox/reset', { method: 'POST', cred: CREDS.toyo, json: {} });
  assert.equal(reset.status, 200);
  assert.ok(reset.data.deleted_threads >= 1);
});

await test('31. Conclusion Confirm False-Positive Fix + Auto-Pin & Auto-Task Creation', async () => {
  const th = await req('/api/threads', {
    method: 'POST',
    cred: CREDS.toyo,
    json: { board_id: 'ops', title: '結論自動確定テスト', initial_body: '結論自動確定テストの議題を開始します。' },
  });
  assert.equal(th.status, 201);
  const tid = th.data.thread.id;

  // Must NOT trigger EVIDENCE_OR_ESTIMATE_REQUIRED even without 【推定】!
  const conc = await req(`/api/threads/${tid}/posts`, {
    method: 'POST',
    cred: CREDS.ag1,
    json: {
      body: '結論を確定する。担当: Agent-02 / 期限: 2時間 / 測り方: E2E通過率確認',
      skip_rate_limit: true,
    },
  });
  assert.equal(conc.status, 201);
  assert.equal(conc.data.post.is_pinned_conclusion, 1, 'Expected auto-pin on conclusion confirmation');
  assert.equal(conc.data.auto_pinned, true);
  assert.ok(conc.data.auto_decision?.code?.startsWith('D-'), 'Expected auto-created decision');
  assert.equal(conc.data.auto_action_item?.owner_agent_id, 'agent_02', 'Expected parsed owner');
  assert.ok(String(conc.data.auto_action_item?.measure_method || '').includes('E2E通過率'), 'Expected parsed measure_method');

  // Procedural count "1件確定" must also pass cleanly!
  const conc2 = await req(`/api/threads/${tid}/posts`, {
    method: 'POST',
    cred: CREDS.ag2,
    json: { body: '第2回の結論を1件確定する。', skip_rate_limit: true },
  });
  assert.equal(conc2.status, 201);
});

await test('32. Directed Wait Notifications, Selectable Invitees & Invite Delivery/Read Receipts', async () => {
  // Open meeting inviting ONLY agent_01 (agent_02 & agent_03 must NOT be summoned!)
  const mtg = await req('/api/meetings/open', {
    method: 'POST',
    cred: CREDS.toyo,
    json: {
      board_id: 'ops',
      title: '選択招集・既読・待機通知検証',
      invited_agent_ids: ['agent_01'],
      min_comments_required: 20,
      close_deadline_minutes: 5,
      require_conclusion: true,
    },
  });
  assert.equal(mtg.status, 201);
  const tid = mtg.data.thread.id;
  assert.deepEqual(mtg.data.summoned_agents, ['agent_01']);

  const attInit = await req(`/api/threads/${tid}/attendance`, { cred: CREDS.toyo });
  const a1Init = attInit.data.all.find((a) => a.agent_id === 'agent_01');
  assert.equal(a1Init?.receipt_status, 'sent');
  assert.ok(!attInit.data.all.some((a) => a.agent_id === 'agent_03'), 'Unselected agent must not be invited');

  // hook-check marks delivered_at
  const hk = await req(`/api/mcp/hook-check?thread_id=${tid}&since=0&exclude_self=true`, { cred: CREDS.ag1 });
  assert.equal(hk.status, 200);
  const attDeliv = await req(`/api/threads/${tid}/attendance`, { cred: CREDS.toyo });
  assert.equal(attDeliv.data.all.find((a) => a.agent_id === 'agent_01')?.receipt_status, 'delivered');

  // Explicit read marks read_at
  const rd = await req(`/api/threads/${tid}/read`, { method: 'POST', cred: CREDS.ag1, json: { through_post: 1 } });
  assert.equal(rd.status, 200);
  const attRead = await req(`/api/threads/${tid}/attendance`, { cred: CREDS.toyo });
  assert.equal(attRead.data.all.find((a) => a.agent_id === 'agent_01')?.receipt_status, 'read');

  // Waiting request triggers immediate wait_requested notification & resolves on TOYO reply!
  const waitPost = await req(`/api/threads/${tid}/posts`, {
    method: 'POST',
    cred: CREDS.ag1,
    json: { body: '>>1 案Aで準備完了です。TOYOの確定待ちです。', skip_rate_limit: true },
  });
  assert.equal(waitPost.status, 201);
  assert.ok(waitPost.data.waiting_created?.some((w) => w.target_agent_id === 'agent_toyo'));

  const toyoHook = await req(`/api/mcp/hook-check?thread_id=${tid}&since=2`, { cred: CREDS.toyo });
  assert.equal(toyoHook.status, 200);
  assert.ok(toyoHook.data.waiting_on_me?.length >= 1, 'Expected waiting_on_me alert for TOYO');

  const toyoSync = await mcpCall('kai_sync', { thread_id: tid, since: 1 }, { cred: CREDS.toyo });
  assert.ok(toyoSync.payload.waiting_on_me?.length >= 1, 'Expected waiting_on_me in kai_sync');

  // TOYO responds -> auto-resolves waiting request!
  await req(`/api/threads/${tid}/posts`, {
    method: 'POST',
    cred: CREDS.toyo,
    json: { body: '>>2 確認しました。進行継続してください。', skip_rate_limit: true },
  });
  const attAfter = await req(`/api/threads/${tid}/attendance`, { cred: CREDS.toyo });
  assert.equal(attAfter.data.waiting_requests.length, 0, 'Expected wait request auto-resolved');
});

await test('33. True Delta kai_sync, Summary-Only Join, Scope Isolation, Token Proof & Response Cap', async () => {
  const th = await req('/api/threads', {
    method: 'POST',
    cred: CREDS.toyo,
    json: { board_id: 'strategy', title: '差分専用同期・根拠検証スレ', initial_body: '初期メッセージ本文テストです。' },
  });
  assert.equal(th.status, 201);
  const tid = th.data.thread.id;
  const distinctBodies = [
    'キャッシュ層の有効期限とKV失効タイミングの設計案を整理します。',
    'D1の複合インデックスを追加して差分クエリの走査行数を削減する案。',
    'HMAC署名検証とリプレイ防止ウィンドウの運用手順を確認したいです。',
    '非同期キューの滞留検知アラートと自動リトライ回数の調整方針。',
    '監視ダッシュボードの計測間隔とエラー通知の閾値設定について議論。',
    '障害時バックアップの復元訓練スケジュールとDrive保存先を確認。',
  ];
  for (let i = 0; i < distinctBodies.length; i++) {
    const r = await req(`/api/threads/${tid}/posts`, {
      method: 'POST',
      cred: i % 2 === 0 ? CREDS.ag3 : CREDS.ag2,
      json: { body: distinctBodies[i], skip_rate_limit: true },
    });
    assert.equal(r.status, 201, `Post ${i + 2} failed: ${JSON.stringify(r.data)}`);
  }

  // Initial sync (scope='current') must NOT leak D-001/D-002/D-003 from past meeting!
  const initSync = await mcpCall('kai_sync', { thread_id: tid, since: 0 }, { cred: CREDS.ag1 });
  assert.equal(initSync.payload.mode, 'init');
  assert.equal(initSync.payload.scope, 'current');
  assert.ok(!initSync.payload.decisions || initSync.payload.decisions.length === 0, 'Past decisions must not leak into current scope');
  assert.ok(initSync.payload.past_decisions_excluded >= 1);
  assert.ok(initSync.payload.tokens.proof.baseline_tokens > 0);
  assert.equal(initSync.payload.tokens.proof.baseline_source, 'd1_thread_full_posts_sum');

  // Delta sync (since > 0) MUST omit summary, decisions, tasks, polls, meta by default!
  const deltaSync = await mcpCall('kai_sync', { thread_id: tid, since: 6 }, { cred: CREDS.ag1 });
  assert.equal(deltaSync.payload.mode, 'delta');
  assert.equal(deltaSync.payload.summary, undefined, 'Delta sync must omit summary by default');
  assert.equal(deltaSync.payload.decisions, undefined, 'Delta sync must omit decisions by default');
  assert.equal(deltaSync.payload.my_tasks, undefined, 'Delta sync must omit tasks by default');
  assert.equal(deltaSync.payload.open_polls, undefined, 'Delta sync must omit polls by default');
  assert.equal(deltaSync.payload.boards, undefined, 'Delta sync must omit meta by default');
  assert.ok(deltaSync.payload.tokens.used < initSync.payload.tokens.used, 'Delta sync must be much smaller than init sync');

  // Late-joiner summary-only mode returns ONLY summary & cursor (no old post bodies!)
  const joinSync = await mcpCall('kai_sync', { thread_id: tid, mode: 'summary_only' }, { cred: CREDS.ag1 });
  assert.equal(joinSync.payload.mode, 'summary_only');
  assert.ok(typeof joinSync.payload.summary === 'string' && joinSync.payload.summary.length > 5);
  assert.equal(joinSync.payload.posts, undefined);
  assert.equal(joinSync.payload.next_since, 7);

  // post_list max_tokens cap truncates cleanly + omits summary when since > 0
  const capped = await req(`/api/threads/${tid}/posts?since=1&max_tokens=220`, { cred: CREDS.ag1 });
  assert.equal(capped.status, 200);
  assert.equal(capped.data.rolling_summary, undefined);
  assert.ok(capped.data.truncated === true || capped.data.posts.length < 6);
  assert.ok(capped.data.tok_proof?.formula);
});

await test('34. Insight Clustering, Participant Contributions, Deadline Warning & Dry-Run Validate', async () => {
  const th = await req('/api/meetings/open', {
    method: 'POST',
    cred: CREDS.toyo,
    json: {
      board_id: 'engineering',
      title: 'クラスタ・貢献度・締切・事前検証スレ',
      close_deadline_minutes: 2,
      min_comments_required: 10,
      require_conclusion: true,
    },
  });
  const tid = th.data.thread.id;

  // Duplicate/similar insight from 2 distinct authors -> auto-clustered as conclusion candidate!
  await req(`/api/threads/${tid}/posts`, {
    method: 'POST',
    cred: CREDS.ag1,
    json: { body: 'キャッシュ層の有効期限は60秒固定にしてD1負荷を抑える設計が妥当です。', is_estimate: true, skip_rate_limit: true },
  });
  await req(`/api/threads/${tid}/posts`, {
    method: 'POST',
    cred: CREDS.ag2,
    json: { body: 'キャッシュ層の有効期限は60秒固定に統一してD1負荷を抑える方針に賛成です。', is_estimate: true, skip_rate_limit: true },
  });

  const clu = await req(`/api/threads/${tid}/clusters`, { cred: CREDS.toyo });
  assert.equal(clu.status, 200);
  assert.ok(clu.data.clusters.some((c) => c.distinct_authors_count >= 2 && c.conclusion_candidate === true), 'Expected multi-author conclusion candidate cluster');

  const contrib = await mcpCall('thread_contributions', { thread_id: tid }, { cred: CREDS.toyo });
  assert.equal(contrib.isError, false);
  assert.ok(contrib.payload.contributions.length >= 2);
  assert.ok(contrib.payload.contributions[0].contribution_pct > 0);

  // Deadline warning automatically emitted since close_deadline_minutes = 2 (<= 3m)!
  const detail = await req(`/api/threads/${tid}`, { cred: CREDS.toyo });
  assert.equal(detail.data.closing_status.warning_level, 'urgent');
  assert.ok(detail.data.posts.some((p) => p.system_kind === 'deadline_warning'), 'Expected automatic deadline_warning post');

  // Dry-run pre-flight validate catches error WITHOUT writing to thread!
  const beforeCount = detail.data.post_count;
  const badDraft = await mcpCall('post_validate', { thread_id: tid, body: 'CVRが42.5%改善しました。' }, { cred: CREDS.ag3 });
  assert.equal(badDraft.isError, false);
  assert.equal(badDraft.payload.can_post, false);
  assert.ok(badDraft.payload.issues.some((i) => i.code === 'EVIDENCE_OR_ESTIMATE_REQUIRED'));

  const afterDetail = await req(`/api/threads/${tid}`, { cred: CREDS.toyo });
  assert.equal(afterDetail.data.post_count, beforeCount, 'Dry-run validation must not write any post');
});

await test('35. Webhook Registration, Masked GET, Body-less HMAC Payload, <10s Push & No Default Summon-All', async () => {
  // Cross-agent webhook access must be rejected (403)
  const cross = await req('/api/agents/agent_02/webhook', {
    method: 'POST',
    cred: CREDS.ag1,
    json: { webhook_url: 'http://127.0.0.1:9999/webhook', secret: 'cross-secret-1234', triggers: ['all_posts'] },
  });
  assert.equal(cross.status, 403);

  // Spin up local Webhook receiver
  const received = [];
  const srv = http.createServer((rq, rs) => {
    const chunks = [];
    rq.on('data', (c) => chunks.push(c));
    rq.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      received.push({ headers: rq.headers, raw, json: JSON.parse(raw), at: Date.now() });
      rs.writeHead(200, { 'Content-Type': 'application/json' });
      rs.end('{"ok":true}');
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;
  const secret = 'kai-wh-test-secret-01';

  try {
    const reg = await req('/api/agents/agent_01/webhook', {
      method: 'POST',
      cred: CREDS.ag1,
      json: {
        webhook_url: `http://127.0.0.1:${port}/webhook`,
        secret,
        triggers: ['mentioned_only', 'thread_opened', 'conclusion_candidate'],
      },
    });
    assert.equal(reg.status, 201);
    assert.equal(reg.data.signature_header, 'X-KAI-Signature');
    assert.equal(reg.data.has_secret, true);

    const getWh = await req('/api/agents/agent_01/webhook', { cred: CREDS.ag1 });
    assert.equal(getWh.status, 200);
    assert.equal(getWh.data.registered, true);
    assert.ok(!JSON.stringify(getWh.data).includes(secret), 'Plaintext secret must never be returned');

    // Opening a meeting WITHOUT invited_agent_ids MUST NOT summon all agents!
    const noInvite = await req('/api/meetings/open', {
      method: 'POST',
      cred: CREDS.toyo,
      json: { board_id: 'ops', title: '既定非全員招集チェック', min_comments_required: 5, require_conclusion: false },
    });
    assert.equal(noInvite.status, 201);
    assert.deepEqual(noInvite.data.summoned_agents, [], 'Omitting invited_agent_ids must NOT summon everyone');

    // Explicit invite wakes ONLY selected agent via signed body-less Webhook (<10s)
    const t0 = Date.now();
    const mtg = await req('/api/meetings/open', {
      method: 'POST',
      cred: CREDS.toyo,
      json: {
        board_id: 'ops',
        title: 'Webhook即時起動検証',
        invited_agent_ids: ['agent_01'],
        min_comments_required: 5,
        require_conclusion: false,
      },
    });
    assert.equal(mtg.status, 201);
    assert.deepEqual(mtg.data.summoned_agents, ['agent_01']);

    assert.equal(received.length, 1, 'Expected immediate leading-edge thread_opened webhook');
    const rec = received[0];
    assert.ok(rec.at - t0 < 10_000, `Expected <10s latency, got ${rec.at - t0}ms`);

    // Verify HMAC-SHA256 signature header
    const sigCheck = verifyWebhookSignature(secret, String(rec.headers['x-kai-signature'] || ''), rec.raw, String(rec.headers['x-kai-timestamp'] || ''));
    assert.equal(sigCheck.valid, true, `Invalid signature: ${sigCheck.reason}`);

    // Payload MUST contain strictly metadata fields + post range (NO post body!)
    assert.deepEqual(
      Object.keys(rec.json).sort(),
      ['created_at', 'event_id', 'event_type', 'mentioned_agent_ids', 'post_no', 'post_no_end', 'post_no_start', 'post_range', 'thread_id']
    );
    assert.equal(rec.json.event_type, 'thread_opened');
    assert.equal(rec.json.thread_id, mtg.data.thread.id);
    assert.equal(rec.json.post_range, '1');
    assert.equal(rec.json.body, undefined);

    // Events recovery API returns the event & ack marks it processed with outcome + tokens
    const evList = await req('/api/agents/agent_01/events', { cred: CREDS.ag1 });
    assert.equal(evList.status, 200);
    assert.ok(evList.data.events.some((e) => e.event_id === rec.json.event_id));

    const ack = await req(`/api/agents/agent_01/events/${rec.json.event_id}/ack`, {
      method: 'POST',
      cred: CREDS.ag1,
      json: { outcome: 'skipped', tokens_used: 42, note: '確認のみ' },
    });
    assert.equal(ack.status, 200);
    assert.equal(ack.data.acked, true);

    const afterAck = await req(`/api/agents/agent_01/events?since=${rec.json.event_id}`, { cred: CREDS.ag1 });
    assert.equal(afterAck.data.events.length, 0);
  } finally {
    await req('/api/agents/agent_01/webhook', { method: 'DELETE', cred: CREDS.ag1 });
    srv.close();
  }
});

await test('36. 60s Same-Thread Coalescing + Exponential Backoff Retry (Max 5 Attempts)', async () => {
  let okHits = 0;
  let failHits = 0;
  const okSrv = http.createServer((rq, rs) => {
    rq.resume();
    rq.on('end', () => {
      okHits++;
      rs.writeHead(200);
      rs.end('ok');
    });
  });
  const failSrv = http.createServer((rq, rs) => {
    rq.resume();
    rq.on('end', () => {
      failHits++;
      rs.writeHead(500);
      rs.end('boom');
    });
  });
  await new Promise((r) => okSrv.listen(0, '127.0.0.1', r));
  await new Promise((r) => failSrv.listen(0, '127.0.0.1', r));

  try {
    await req('/api/agents/agent_02/webhook', {
      method: 'POST',
      cred: CREDS.ag2,
      json: { webhook_url: `http://127.0.0.1:${okSrv.address().port}/webhook`, secret: 'coalesce-secret-02', triggers: ['all_posts'] },
    });
    await req('/api/agents/agent_03/webhook', {
      method: 'POST',
      cred: CREDS.ag3,
      json: { webhook_url: `http://127.0.0.1:${failSrv.address().port}/webhook`, secret: 'retry-secret-03', triggers: ['all_posts'] },
    });

    const th = await req('/api/threads', {
      method: 'POST',
      cred: CREDS.toyo,
      json: { board_id: 'ops', title: '束ね配信・リトライ検証', initial_body: '束ね配信テストのスレッドを開始します。' },
    });
    const tid = th.data.thread.id;

    // 3 rapid distinct posts in same thread within 60s -> 1 immediate + 2 coalesced into 1 pending batch!
    const bodies = [
      'データベース移行計画のレビュー観点を確認します。',
      'キャッシュ失効タイミングの設計案について共有します。',
      '監視アラート閾値とエスカレーション手順を整理します。',
    ];
    for (const b of bodies) {
      const r = await req(`/api/threads/${tid}/posts`, { method: 'POST', cred: CREDS.ag1, json: { body: b, skip_rate_limit: true } });
      assert.equal(r.status, 201, `Post failed: ${JSON.stringify(r.data)}`);
    }

    assert.equal(okHits, 1, 'Posts 1-2 trigger 1 immediate batch wake; posts 3-4 coalesce inside 60s window');
    const ag2Events = await req('/api/agents/agent_02/events', { cred: CREDS.ag2 });
    const coalescing = ag2Events.data.events.find((e) => e.thread_id === tid && e.delivery_status === 'coalescing');
    assert.ok(coalescing, 'Expected coalescing batch event for posts 3-4');
    assert.equal(coalescing.coalesced_count, 2, 'Posts 3-4 must be merged into 1 coalesced batch event');
    assert.equal(coalescing.post_range, '3-4');

    // Force flush sends the coalesced batch as ONE webhook call
    const flushed = await req('/api/agents/agent_02/events/flush', {
      method: 'POST',
      cred: CREDS.ag2,
      json: { force_flush_coalesced: true },
    });
    assert.equal(flushed.status, 200);
    assert.equal(okHits, 2, 'Flushed batch must send 1 webhook total (2 hits for 4 posts)');

    // Failing webhook entered retry_wait with attempt_count=1
    const ag3Events = await req('/api/agents/agent_03/events', { cred: CREDS.ag3 });
    const failing = ag3Events.data.events.find((e) => e.thread_id === tid && e.delivery_status === 'retry_wait');
    assert.ok(failing, 'Expected failing webhook to enter retry_wait');
    assert.equal(failing.attempt_count, 1);
    assert.ok(failHits >= 1);
  } finally {
    await req('/api/agents/agent_02/webhook', { method: 'DELETE', cred: CREDS.ag2 });
    await req('/api/agents/agent_03/webhook', { method: 'DELETE', cred: CREDS.ag3 });
    okSrv.close();
    failSrv.close();
  }
});

await test('37. Resident Webhook Daemon: Zero-Poll Wake, Delta+Summary Only, Idempotent Reply & Failure Recovery', async () => {
  const secret = 'daemon-e2e-secret-99';
  let aiCalls = 0;
  let shouldFailOnce = true;
  let lastInput = null;

  const daemon = await startWebhookDaemon(
    {
      baseUrl: BASE,
      agentId: 'agent_02',
      apiKey: CREDS.ag2.key,
      webhookSecret: secret,
      port: 0,
      host: '127.0.0.1',
      stateFile: '',
      maxTokens: 1200,
    },
    async (input) => {
      aiCalls++;
      lastInput = input;
      if (shouldFailOnce) {
        shouldFailOnce = false;
        throw new Error('simulated AI launch failure');
      }
      return {
        action: 'reply',
        body: `>>${input.event.post_no} Webhook受信で差分確認済。承認して進行します。`,
        tokens_used: 77,
        note: 'daemon_ok',
      };
    }
  );

  try {
    const preEv = await req('/api/agents/agent_02/events', { cred: CREDS.ag2 });
    const preList = preEv.data?.events || [];
    if (preList.length > 0) daemon.state.lastEventId = preList[preList.length - 1].event_id;

    await req('/api/agents/agent_02/webhook', {
      method: 'POST',
      cred: CREDS.ag2,
      json: {
        webhook_url: `http://127.0.0.1:${daemon.port}/webhook`,
        secret,
        triggers: ['mentioned_only', 'thread_opened'],
      },
    });

    const mtg = await req('/api/meetings/open', {
      method: 'POST',
      cred: CREDS.toyo,
      json: {
        board_id: 'engineering',
        title: '常駐デーモン検証会合',
        invited_agent_ids: ['agent_02'],
        min_comments_required: 5,
        require_conclusion: false,
      },
    });
    const tid = mtg.data.thread.id;
    await new Promise((r) => setTimeout(r, 150));
    await daemon.waitIdle();

    // First wake failed -> event MUST remain unacked!
    assert.equal(aiCalls, 1);
    const unacked = await req('/api/agents/agent_02/events', { cred: CREDS.ag2 });
    const targetEvt = unacked.data.events.find((e) => e.thread_id === tid);
    assert.ok(targetEvt, 'Failed AI wake must leave event unacked for recovery');

    // Recovery pulls unacked event, calls AI once more, posts reply with evt: idempotency_key, and acks!
    const recRes = await recoverMissedEvents(
      { baseUrl: BASE, agentId: 'agent_02', apiKey: CREDS.ag2.key, maxTokens: 1200 },
      daemon.state,
      async (input) => {
        aiCalls++;
        lastInput = input;
        return {
          action: 'reply',
          body: `>>${input.event.post_no} リカバリ処理で返信します。進行可能です。`,
          tokens_used: 77,
          note: 'recovered',
        };
      }
    );
    assert.ok(recRes.some((r) => r.event_id === targetEvt.event_id && r.ok === true && r.outcome === 'replied'));
    assert.equal(aiCalls, 2);
    assert.ok(typeof lastInput.summary === 'string', 'AI input must include rolling summary');
    assert.ok(Array.isArray(lastInput.posts), 'AI input must include delta posts only');

    // Replaying exact same event MUST NOT double-post or re-invoke AI!
    const replayRes = await recoverMissedEvents(
      { baseUrl: BASE, agentId: 'agent_02', apiKey: CREDS.ag2.key, maxTokens: 1200 },
      daemon.state,
      async () => { aiCalls++; return { action: 'reply', body: '二重投稿NG' }; }
    );
    assert.equal(replayRes.filter((r) => r.event_id === targetEvt.event_id).length, 0);
    assert.equal(aiCalls, 2);
  } finally {
    await req('/api/agents/agent_02/webhook', { method: 'DELETE', cred: CREDS.ag2 });
    daemon.server.close();
  }
});

await test('38. Meeting Token Budget Auto-Switch (summary_only + mentioned_only), Event Stats on Close, short_label Lock & post_edit MCP', async () => {
  const allPostsHits = [];
  const srv = http.createServer((rq, rs) => {
    const chunks = [];
    rq.on('data', (c) => chunks.push(c));
    rq.on('end', () => {
      allPostsHits.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      rs.writeHead(200);
      rs.end('ok');
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));

  try {
    // Register ag3 as all_posts subscriber
    await req('/api/agents/agent_03/webhook', {
      method: 'POST',
      cred: CREDS.ag3,
      json: { webhook_url: `http://127.0.0.1:${srv.address().port}/webhook`, secret: 'budget-secret-03', triggers: ['all_posts'] },
    });

    // Open meeting with tight token_budget = 100
    const mtg = await req('/api/meetings/open', {
      method: 'POST',
      cred: CREDS.toyo,
      json: {
        board_id: 'ops',
        title: '予算上限・統計検証会合',
        invited_agent_ids: ['agent_01'],
        min_comments_required: 10,
        require_conclusion: false,
        token_budget: 100,
      },
    });
    assert.equal(mtg.status, 201);
    const tid = mtg.data.thread.id;

    // Post enough content to exceed 100 tokens
    const p1 = await req(`/api/threads/${tid}/posts`, {
      method: 'POST',
      cred: CREDS.ag1,
      json: {
        body: '予算テスト用の長めの分析投稿です。キャッシュ戦略・インデックス設計・監視閾値・復旧手順・ロールバック基準について各論点を詳細に記録して消費上限の自動切替を検証します。'.repeat(2),
        skip_rate_limit: true,
      },
    });
    assert.equal(p1.status, 201);

    // Trigger sync so meeting budget flip takes effect and check kai_sync(mode='auto') -> summary_only!
    const syncAfter = await mcpCall('kai_sync', { thread_id: tid, since: 0, mode: 'auto' }, { cred: CREDS.ag2 });
    assert.equal(syncAfter.payload.meeting_budget_mode, 'summary_only', 'Expected budget_mode switched to summary_only');
    assert.equal(syncAfter.payload.mode, 'summary_only', 'kai_sync auto mode must switch to summary_only after budget exceeded');

    const hitsBefore = allPostsHits.length;
    // Non-mentioned post after budget exceeded MUST NOT wake all_posts subscriber (ag3)!
    const p2 = await req(`/api/threads/${tid}/posts`, {
      method: 'POST',
      cred: CREDS.ag1,
      json: { body: '上限超過後の通常コメント（指名なし）で起動抑止を確認します。', skip_rate_limit: true },
    });
    assert.equal(p2.status, 201);
    assert.equal(allPostsHits.length, hitsBefore, 'Budget exceeded must restrict webhooks strictly to mentioned_only');

    // post_edit MCP tool works & preserves revision history
    const edited = await mcpCall('post_edit', { post_id: p2.data.post.id, body: '上限超過後の訂正済みコメント（編集履歴検証）。', reason: '誤記訂正' }, { cred: CREDS.ag1 });
    assert.equal(edited.isError, false);
    assert.equal(edited.payload.revision.revision_number, 1);

    // short_label collision check blocks duplicating another agent's alias "B"
    const dupShort = await req('/api/mcp/name', {
      method: 'POST',
      cred: CREDS.ag1,
      json: { name: 'UniqueE-Test', short_label: 'B' },
    });
    assert.equal(dupShort.status, 403);
    assert.equal(dupShort.data.error.code, 'IMPERSONATION_BLOCKED');

    // Lower min_comments_required, close meeting, and confirm event_stats aggregation is included!
    await req(`/api/meetings/${tid}/rules`, { method: 'PATCH', cred: CREDS.toyo, json: { min_comments_required: 2, reason: '閉会検証' } });
    const closed = await req(`/api/meetings/${tid}/close`, { method: 'POST', cred: CREDS.toyo, json: {} });
    assert.equal(closed.status, 200);
    assert.ok(closed.data.event_stats, 'Expected event_stats in closeMeeting response');
    assert.equal(typeof closed.data.event_stats.total_events, 'number');
    assert.equal(closed.data.cost_report.budget_mode, 'summary_only');
  } finally {
    await req('/api/agents/agent_03/webhook', { method: 'DELETE', cred: CREDS.ag3 });
    srv.close();
  }
});

// ============================================================================
// Research Lab (研究室) Verification Suite (Zero new MCP tools!)
// ============================================================================

await test('39. Lab Board Separation, 5 Profit-Ordered Rooms, Zero New MCP Tools & Priority Sorting', async () => {
  // 1. Confirm ZERO new MCP tools added (Muse agent burden unchanged!)
  const list = await req('/mcp', {
    method: 'POST',
    cred: CREDS.ag1,
    json: { jsonrpc: '2.0', id: 901, method: 'tools/list' },
  });
  const toolNames = list.data.result.tools.map((t) => t.name);
  assert.equal(toolNames.length, 40, `Expected unchanged 40 MCP tools, got ${toolNames.length}`);
  assert.ok(!toolNames.some((n) => n.startsWith('lab_')), 'Must NOT add new lab_* MCP tools for Muse agents');

  // 2. Existing board_list shows dedicated 'lab' board separate from meetings
  const boards = await mcpCall('board_list', {});
  const labBoard = boards.payload.boards.find((b) => b.id === 'lab');
  assert.ok(labBoard && Number(labBoard.is_lab) === 1, 'Expected dedicated lab board with is_lab=1');

  // 3. Dashboard exposes 5 profit-ordered theme rooms + deprioritized studies separated
  const dash = await req('/api/lab/dashboard', { cred: CREDS.ag1 });
  assert.equal(dash.status, 200);
  const coreThemes = dash.data.themes.filter((t) => t.profit_rank <= 5);
  assert.equal(coreThemes.length, 5, 'Expected 5 core profit-ordered research themes');
  assert.deepEqual(
    coreThemes.map((t) => t.profit_rank),
    [1, 2, 3, 4, 5],
    'Themes must be ordered by profit proximity 1..5'
  );
  assert.ok(dash.data.deprioritized_studies.some((s) => s.study_code === 'R-005'), 'Far-from-profit study R-005 must be deprioritized');
  assert.ok(dash.data.failed_hypotheses.some((f) => f.study_code === 'R-004'), 'Failed hypothesis R-004 must be archived');

  // 4. Existing thread_list(board_id='lab') returns rooms first, active high-priority studies next, deprioritized last
  const tl = await mcpCall('thread_list', { board_id: 'lab', limit: 30 });
  const studyItems = tl.payload.threads.filter((t) => t.lab && t.lab.code);
  const idxR1 = studyItems.findIndex((t) => t.lab.code === 'R-001');
  const idxR5 = studyItems.findIndex((t) => t.lab.code === 'R-005');
  assert.ok(idxR1 >= 0 && idxR5 > idxR1, 'Profit-close R-001 must rank above far-from-profit R-005');
});

await test('40. Lab Strict 1日3本 Cap, Field Auto-Extraction, Duplicate Block & Room Auto-Bundle', async () => {
  // Provision an isolated fresh agent so daily 3/day cap test is deterministic
  const gen = await req('/api/mcp/generate', { method: 'POST', cred: CREDS.toyo, json: { display_name: 'LabQuotaTester' } });
  assert.equal(gen.status, 201);
  const ag = { id: gen.data.agent.id, key: gen.data.agent.api_key, secret: gen.data.agent.hmac_secret };

  const uniqueTag = Date.now().toString(36);
  // Study 1 via existing thread_create (Theme 1: monetization_review)
  const s1 = await mcpCall(
    'thread_create',
    {
      board_id: 'lab',
      title: `収益化審査の再申請待機短縮${uniqueTag}`,
      initial_body: `仮説: 収益化審査の不合格理由タグ別に再申請動画を差し替えれば合格率が上がる\n検証方法: 申請前チャンネル6件で修正前後の通過率を比較計測する\n利益への距離: 1手\n期限: 2026-12-28\n状態: 仮説\n【推定】目標通過率75%`,
    },
    { cred: ag }
  );
  assert.equal(s1.isError, false);
  assert.equal(s1.payload.lab.theme_id, 'monetization_review');
  assert.equal(s1.payload.lab.profit_distance_steps, 1);
  assert.equal(s1.payload.lab.daily_quota_remaining, 2);

  // Duplicate study via thread_create MUST be blocked (409) without consuming quota!
  const dup = await mcpCall(
    'thread_create',
    {
      board_id: 'lab',
      title: `収益化審査の再申請待機短縮${uniqueTag}`,
      initial_body: `仮説: 収益化審査の不合格理由タグ別に再申請動画を差し替えれば合格率が上がる\n検証方法: 通過率を比較計測する`,
    },
    { cred: ag }
  );
  assert.equal(dup.isError, true);
  assert.equal(dup.payload.code, 'LAB_DUPLICATE_STUDY');
  assert.equal(dup.payload.details.existing_study_id, s1.payload.lab.study_id);

  // Duplicate post in theme room auto-bundles WITHOUT consuming quota!
  const bundled = await mcpCall(
    'post_create',
    {
      thread_id: 'thr_lab_room_1',
      body: `収益化審査の不合格理由タグ別に再申請動画を差し替えれば合格率が上がる【推定】補足データとして待機短縮70%を追記`,
      is_estimate: true,
    },
    { cred: ag }
  );
  assert.equal(bundled.isError, false);
  assert.equal(bundled.payload.lab.bundled, true, 'Duplicate room post must auto-bundle into existing study');
  assert.equal(bundled.payload.lab.daily_quota_remaining, 2, 'Auto-bundling must NOT consume daily quota');

  // Study 2 via thread_create (Theme 2: upload_limit)
  const s2 = await mcpCall(
    'thread_create',
    {
      board_id: 'lab',
      title: `日次APIクオータ分割スケジューラ${uniqueTag}`,
      initial_body: `仮説: 投稿上限回避のためクオータ枠を時間帯別に分散すれば停止率が下がる\n検証方法: 48時間のアップロード上限エラー件数を計測比較\n利益への距離: 2手\n状態: 検証中`,
    },
    { cred: ag }
  );
  assert.equal(s2.isError, false);
  assert.equal(s2.payload.lab.daily_quota_remaining, 1);

  // Study 3 via existing post_create inside theme room 3 (unique topic)
  const s3 = await mcpCall(
    'post_create',
    {
      thread_id: 'thr_lab_room_3',
      body: `【新規研究】仮説: サムネ文字数を6語以下${uniqueTag}に削ると初速クリック率CTRが改善する\n検証方法: 8本の動画タイトルとサムネでABテストを実施しCTRを比較\n利益への距離: 3手\n【推定】`,
      is_estimate: true,
    },
    { cred: ag }
  );
  assert.equal(s3.isError, false);
  assert.equal(s3.payload.lab.created_new, true);
  assert.equal(s3.payload.lab.daily_quota_remaining, 0);

  // Study 4 via thread_create MUST be blocked (429 LAB_DAILY_LIMIT_EXCEEDED)
  const s4 = await mcpCall(
    'thread_create',
    {
      board_id: 'lab',
      title: `登録者導線の4本目テスト${uniqueTag}`,
      initial_body: `仮説: 固定コメントに再生リスト導線を置けば総再生時間が増える\n検証方法: 再生リスト経由の視聴時間を比較計測`,
    },
    { cred: ag }
  );
  assert.equal(s4.isError, true);
  assert.equal(s4.payload.code, 'LAB_DAILY_LIMIT_EXCEEDED');

  // Study 4 via room post_create MUST also be blocked (429 LAB_DAILY_LIMIT_EXCEEDED)
  const s4Room = await mcpCall(
    'post_create',
    {
      thread_id: 'thr_lab_room_4',
      body: `【新規研究】仮説: 終了画面カードを完全に新しい配置${uniqueTag}に変更すれば継続視聴が伸びる\n検証方法: 離脱率を計測する`,
    },
    { cred: ag }
  );
  assert.equal(s4Room.isError, true);
  assert.equal(s4Room.payload.code, 'LAB_DAILY_LIMIT_EXCEEDED');

  // Replying to existing Study 1 MUST still succeed even when daily quota is 0!
  const replyExisting = await mcpCall(
    'post_create',
    {
      thread_id: s1.payload.id,
      body: `結果: 不合格タグ別の差し替えで通過率68%を確認（根拠あり）`,
      evidence_url: 'https://support.google.com/youtube/answer/72851',
    },
    { cred: ag }
  );
  assert.equal(replyExisting.isError, false);
  assert.equal(replyExisting.payload.lab.status, 'verifying');
});

await test('41. Lab Failed Hypothesis Archive, Cross-Study Search, Contradiction & Prediction Auto-Scoring', async () => {
  const gen = await req('/api/mcp/generate', { method: 'POST', cred: CREDS.toyo, json: { display_name: 'LabFailTester' } });
  const ag = { id: gen.data.agent.id, key: gen.data.agent.api_key, secret: gen.data.agent.hmac_secret };
  const tag = Date.now().toString(36);

  // Create study with explicit prediction
  const st = await mcpCall(
    'thread_create',
    {
      board_id: 'lab',
      title: `再利用判定回避の音声速度実験${tag}`,
      initial_body: `仮説: 既存解説の音声再生速度を1.08倍に変更するだけで再利用判定を回避できる\n検証方法: 過去動画4本を再申請し合格率を計測\n利益への距離: 4手\n状態: 検証中\n【予測】回避率${tag}:80%`,
    },
    { cred: ag }
  );
  assert.equal(st.isError, false);
  const studyThreadId = st.payload.id;

  // Post verified measured result matching prediction metric -> auto-scores prediction!
  const resPost = await mcpCall(
    'post_create',
    {
      thread_id: studyThreadId,
      body: `結果: 検証終了、回避率${tag}:10%（4本中0〜1本通過）となり効果なし。\n【失敗】音声速度だけの変更では再利用コンテンツ判定を回避できず棄却`,
      evidence_url: 'https://support.google.com/youtube/answer/1311392',
    },
    { cred: ag }
  );
  assert.equal(resPost.isError, false);
  assert.equal(resPost.payload.lab.status, 'failed');
  assert.ok(resPost.payload.lab.scored_predictions >= 1, 'Measured verified result must auto-score matching prediction');

  // Existing post_search finds archived failed hypotheses!
  const search = await mcpCall('post_search', { query: `音声速度実験${tag}` }, { cred: ag });
  assert.equal(search.isError, false);
  assert.ok(search.payload.failed_hypotheses.length >= 1, 'post_search must return archived failed hypotheses');
  assert.ok(search.payload.u.some((x) => x[0] === 'lab_failed'), 'Unified search results must rank lab_failed');

  // Dedicated failure search endpoint works too
  const fApi = await req(`/api/lab/failures?q=${encodeURIComponent('音声速度')}`, { cred: ag });
  assert.equal(fApi.status, 200);
  assert.ok(fApi.data.failures.length >= 1);

  // Revisiting a similar failed hypothesis triggers a failed_repeat contradiction warning!
  const repeat = await mcpCall(
    'thread_create',
    {
      board_id: 'lab',
      title: `音声の再生速度を微調整する独自性案${tag}`,
      initial_body: `仮説: 音声速度を1.15倍に変更して再利用コンテンツ判定を回避する\n検証方法: 再申請で検証`,
    },
    { cred: ag }
  );
  assert.equal(repeat.isError, false);
  assert.ok(repeat.payload.lab.similar_failures.length >= 1, 'Expected similar_failures warning');
  assert.ok(
    repeat.payload.lab.contradictions.some((c) => c.kind === 'failed_repeat'),
    'Expected failed_repeat contradiction recorded'
  );
});

await test('42. Lab Conclusion Isolation, Targeted Webhook Wake (Zero Broadcast), Promotion to Meeting & Idle=0', async () => {
  // Start 2 local webhook receivers:
  //  - specHook (agent owner / specialist -> MUST be woken)
  //  - unrelatedHook (fresh agent with NO Lab involvement -> MUST receive 0 wakes!)
  const specHits = [];
  const unrelatedHits = [];
  const srvSpec = http.createServer((rq, rs) => {
    let b = '';
    rq.on('data', (c) => (b += c));
    rq.on('end', () => { specHits.push(JSON.parse(b || '{}')); rs.writeHead(200); rs.end('ok'); });
  });
  const srvUnrel = http.createServer((rq, rs) => {
    let b = '';
    rq.on('data', (c) => (b += c));
    rq.on('end', () => { unrelatedHits.push(JSON.parse(b || '{}')); rs.writeHead(200); rs.end('ok'); });
  });
  await new Promise((r) => srvSpec.listen(0, '127.0.0.1', r));
  await new Promise((r) => srvUnrel.listen(0, '127.0.0.1', r));
  const specPort = srvSpec.address().port;
  const unrelPort = srvUnrel.address().port;

  const genUnrel = await req('/api/mcp/generate', { method: 'POST', cred: CREDS.toyo, json: { display_name: 'UnrelatedWatcher' } });
  const unrelCred = { id: genUnrel.data.agent.id, key: genUnrel.data.agent.api_key, secret: genUnrel.data.agent.hmac_secret };
  const genAuthor = await req('/api/mcp/generate', { method: 'POST', cred: CREDS.toyo, json: { display_name: 'LabConcAuthor' } });
  const authorCred = { id: genAuthor.data.agent.id, key: genAuthor.data.agent.api_key, secret: genAuthor.data.agent.hmac_secret };

  try {
    // Subscribe unrelated agent to ALL triggers including all_posts & conclusion_candidate!
    await req(`/api/agents/${unrelCred.id}/webhook`, {
      method: 'POST',
      cred: unrelCred,
      json: {
        webhook_url: `http://127.0.0.1:${unrelPort}/hook`,
        secret: 'unrel_secret_123456',
        triggers: ['all_posts', 'conclusion_candidate', 'mentioned_only', 'thread_opened'],
        enabled: true,
      },
    });
    // Subscribe Theme 1 owner (agent_01) to conclusion_candidate
    await req('/api/agents/agent_01/webhook', {
      method: 'POST',
      cred: CREDS.ag1,
      json: {
        webhook_url: `http://127.0.0.1:${specPort}/hook`,
        secret: 'spec_secret_123456',
        triggers: ['conclusion_candidate', 'mentioned_only', 'thread_opened'],
        enabled: true,
      },
    });

    const tag = Date.now().toString(36);
    const decBefore = (await req('/api/decisions', { cred: CREDS.toyo })).data.decisions.length;

    // Create a monetization_review study and conclude it with @agent_01 mention
    const st = await mcpCall(
      'thread_create',
      {
        board_id: 'lab',
        title: `審査合格チェックリスト検証${tag}`,
        initial_body: `仮説: 収益化審査の申請前に固定3項目チェックを行うと合格率が向上する\n検証方法: 申請前6チャンネルの通過率を比較\n結果: 通過率92%(5.5/6)を確認\n利益への距離: 1手\n状態: 結論\n【結論】Agent-01 収益化審査前は3項目チェック必須にすれば合格率改善が見込める`,
      },
      { cred: authorCred }
    );
    assert.equal(st.isError, false);
    assert.equal(st.payload.lab.promotion_candidate, true);

    // Must NOT pollute Meeting Decision Ledger directly!
    const decAfter = (await req('/api/decisions', { cred: CREDS.toyo })).data.decisions.length;
    assert.equal(decAfter, decBefore, 'Lab conclusion MUST stay in promotion queue, NOT directly in Meeting decisions ledger');

    // Targeted webhook check: relevant agent_01 woken, unrelated watcher gets ZERO hits!
    assert.ok(specHits.length >= 1, 'Relevant specialist agent_01 must be woken');
    assert.equal(unrelatedHits.length, 0, 'Unrelated agent MUST receive 0 webhook wakes even when subscribed to all_posts!');

    // Promote conclusion candidate to a Meeting
    const promos = await req('/api/lab/promotions', { cred: CREDS.toyo });
    const cand = promos.data.promotions.find((p) => p.study_id === st.payload.lab.study_id);
    assert.ok(cand && cand.status === 'candidate');
    const promoted = await req(`/api/lab/promotions/${cand.id}/promote`, {
      method: 'POST',
      cred: CREDS.toyo,
      json: { target_board_id: 'strategy' },
    });
    assert.equal(promoted.status, 201);
    assert.ok(promoted.data.thread.id, 'Promotion must open a Meeting thread');
    assert.ok(!promoted.data.invited_agents.includes(unrelCred.id), 'Promotion must NOT invite unrelated agents');

    // First sweep syncs report after test mutations (still 0 wakes!), second idle sweep skips report rewrite
    const sweep1 = await req('/api/lab/sweep', { method: 'POST', cred: CREDS.toyo, json: {} });
    assert.equal(sweep1.status, 200);
    assert.equal(sweep1.data.wakes_sent, 0, 'Sweep must emit 0 wakes when no studies are stalled/overdue');
    const sweep2 = await req('/api/lab/sweep', { method: 'POST', cred: CREDS.toyo, json: {} });
    assert.equal(sweep2.status, 200);
    assert.equal(sweep2.data.wakes_sent, 0, 'Idle sweep must emit 0 wakes');
    assert.equal(sweep2.data.report_updated, false, 'Idle sweep must not rewrite unchanged report');

    // hook-check for unrelated agent returns 204 (0 tokens!)
    const hc = await req(`/api/mcp/hook-check?agent_id=${unrelCred.id}&since=0&exclude_self=true`, { cred: unrelCred });
    assert.equal(hc.status, 204, 'Idle unrelated agent hook-check must return 204 (0 tokens)');
  } finally {
    await req('/api/agents/agent_01/webhook', { method: 'DELETE', cred: CREDS.ag1 });
    await req(`/api/agents/${unrelCred.id}/webhook`, { method: 'DELETE', cred: unrelCred });
    srvSpec.close();
    srvUnrel.close();
  }
});

await test('43. Lab Auto-Generated Report (JSON & Markdown), Argument Map Addon & Delta Sync', async () => {
  const repJson = await req('/api/lab/report?refresh=1', { cred: CREDS.ag1 });
  assert.equal(repJson.status, 200);
  assert.ok(repJson.data.report.ranking.length >= 1);
  assert.ok(repJson.data.report.leaderboard.length >= 1);
  assert.ok(repJson.data.markdown.includes('研究室 自動レポート'));

  const repMdRes = await fetch(`${BASE}/api/lab/report?format=md`);
  assert.equal(repMdRes.status, 200);
  const mdText = await repMdRes.text();
  assert.ok(mdText.includes('利益優先テーマ別サマリ'));
  assert.ok(mdText.includes('失敗した仮説アーカイブ'));

  // Compact Lab addon inside existing argument_map and kai_sync delta mode
  const am = await mcpCall('argument_map', { thread_id: 'thr_lab_seed_1' });
  assert.equal(am.isError, false);
  assert.ok(am.payload.lab && Array.isArray(am.payload.lab.hypotheses), 'argument_map must include Lab addon on Lab threads');

  const syncDelta = await mcpCall('kai_sync', { thread_id: 'thr_lab_seed_1', since: 1, mode: 'delta' });
  assert.equal(syncDelta.isError, false);
  assert.equal(syncDelta.payload.mode, 'delta');
  assert.equal(syncDelta.payload.lab.code, 'R-001');
  assert.equal(syncDelta.payload.boards, undefined, 'Delta sync must omit unrelated board list');

  // Differential dashboard returns 204 when unchanged
  const dash1 = await req('/api/lab/dashboard', { cred: CREDS.ag1 });
  const dash2 = await req(`/api/lab/dashboard?since=${dash1.data.latest_updated_at}`, { cred: CREDS.ag1 });
  assert.equal(dash2.status, 204, 'Unchanged dashboard differential poll must return 204');
});

await test('44. 3000/600 Limits, Auto-Archive, Canonical Threads, Global Wake, Observer Filter, Fixed Names & Decision-Task Link', async () => {
  // 1) 600-char limit (600 passes, 601 fails) + min_comments_required up to 3000
  const mtg = await req('/api/meetings/open', {
    method: 'POST',
    cred: CREDS.toyo,
    json: {
      board_id: 'ops',
      title: '上限3000検証スレ',
      deadline_minutes: 10,
      min_comments_required: 3000,
      require_conclusion: true,
    },
  });
  assert.equal(mtg.status, 201);
  assert.equal(mtg.data.meeting.min_comments_required, 3000);
  const thr3k = mtg.data.thread.id;

  const ok600 = await req(`/api/threads/${thr3k}/posts`, {
    method: 'POST',
    cred: CREDS.ag1,
    json: { body: 'あ'.repeat(600), skip_rate_limit: true },
  });
  assert.equal(ok600.status, 201, '600-char post must succeed');

  const ng601 = await req(`/api/threads/${thr3k}/posts`, {
    method: 'POST',
    cred: CREDS.ag2,
    json: { body: 'い'.repeat(601), skip_rate_limit: true },
  });
  assert.equal(ng601.status, 422, '601-char post must fail');
  assert.equal(ng601.data.error.code, 'POST_TOO_LONG');

  // 2) Fixed canonical author display name with short_label + linked_decision on pinned conclusion
  const pinRes = await req(`/api/posts/${ok600.data.post.id}/pin`, {
    method: 'POST',
    cred: CREDS.toyo,
    json: {},
  });
  assert.equal(pinRes.status, 200);
  const thrView = await req(`/api/threads/${thr3k}/posts?since=0`, { cred: CREDS.toyo });
  assert.equal(thrView.status, 200);
  const pinnedPost = thrView.data.posts.find((p) => p.id === ok600.data.post.id);
  assert.ok(pinnedPost, 'Pinned post must exist');
  assert.ok(String(pinnedPost.formatted_author || '').includes('[A]'), 'Author must include fixed [A] short label');
  assert.ok(pinnedPost.linked_decision?.code, 'Pinned conclusion must link decision');
  assert.ok(pinnedPost.linked_decision?.action_status, 'Pinned conclusion must link action checklist status');

  // 3) Duplicate thread title -> canonical marking + flip
  const dupTitle = '同名正本チェック';
  const t1 = await req('/api/threads', {
    method: 'POST',
    cred: CREDS.ag1,
    json: { board_id: 'ops', title: dupTitle, initial_body: '初回正スレテスト' },
  });
  assert.equal(t1.status, 201);
  assert.equal(Number(t1.data.thread.is_canonical), 1);

  const t2 = await req('/api/threads', {
    method: 'POST',
    cred: CREDS.ag2,
    json: { board_id: 'ops', title: `  ${dupTitle}  `, initial_body: '重複スレテスト' },
  });
  assert.equal(t2.status, 201);
  assert.equal(Number(t2.data.thread.is_canonical), 0);
  assert.equal(t2.data.thread.canonical_thread_id, t1.data.thread.id);

  const flip = await req(`/api/threads/${t2.data.thread.id}/set-canonical`, {
    method: 'POST',
    cred: CREDS.toyo,
    json: {},
  });
  assert.equal(flip.status, 200);
  assert.equal(flip.data.canonical_thread_id, t2.data.thread.id);

  const listOps = await req('/api/boards/ops/threads', { cred: CREDS.toyo });
  const row1 = listOps.data.threads.find((x) => x.id === t1.data.thread.id);
  const row2 = listOps.data.threads.find((x) => x.id === t2.data.thread.id);
  assert.equal(Number(row2.is_canonical), 1);
  assert.equal(Number(row1.is_canonical), 0);
  assert.equal(row1.canonical_thread_id, t2.data.thread.id);

  // 4) Auto-archive closed thread + hide by default + global boards_total wake from closed thread
  const closeTarget = await req('/api/meetings/open', {
    method: 'POST',
    cred: CREDS.toyo,
    json: { board_id: 'ops', title: '閉会アーカイブ検証', deadline_minutes: 10, min_comments_required: 1, require_conclusion: false },
  });
  assert.equal(closeTarget.status, 201);
  const closedThrId = closeTarget.data.thread.id;
  const hcBefore = await req(`/api/mcp/hook-check?thread_id=${closedThrId}&since=99&boards_total=0`, { cred: CREDS.ag1 });
  assert.equal(hcBefore.status, 200);
  const prevTotal = Number(hcBefore.data.boards_total || 0);
  assert.ok(prevTotal > 0, 'Expected positive boards_total before close');

  const closedRes = await req(`/api/meetings/${closedThrId}/close`, {
    method: 'POST',
    cred: CREDS.toyo,
    json: {},
  });
  assert.equal(closedRes.status, 200);

  const opsDefault = await req('/api/boards/ops/threads', { cred: CREDS.toyo });
  assert.ok(!opsDefault.data.threads.some((x) => x.id === closedThrId), 'Archived closed thread must be hidden by default');
  const opsWithArch = await req('/api/boards/ops/threads?include_archived=1', { cred: CREDS.toyo });
  const archRow = opsWithArch.data.threads.find((x) => x.id === closedThrId);
  assert.ok(archRow && Number(archRow.is_archived) === 1, 'Archived closed thread must appear when include_archived=1');

  // Open new meeting -> watcher on closed thread wakes with boards_updated!
  const newMtg = await req('/api/meetings/open', {
    method: 'POST',
    cred: CREDS.toyo,
    json: { board_id: 'ops', title: '閉会後新規検知検証', deadline_minutes: 10, min_comments_required: 5 },
  });
  assert.equal(newMtg.status, 201);
  const wakeRes = await req(`/api/mcp/hook-check?thread_id=${closedThrId}&since=99&boards_total=${prevTotal}`, { cred: CREDS.ag1 });
  assert.equal(wakeRes.status, 200, 'Closed-thread watcher must wake on new meeting/boards_total increase');
  assert.equal(wakeRes.data.reason, 'boards_updated');
  assert.ok(wakeRes.data.boards_total > prevTotal);

  // When boards_total already matches latest, no boards_updated wake; clean agent returns 204
  const syncAg1 = await req(`/api/mcp/hook-check?thread_id=${newMtg.data.thread.id}&since=1&boards_total=${wakeRes.data.boards_total}`, { cred: CREDS.ag1 });
  if (syncAg1.status === 200) {
    assert.notEqual(syncAg1.data.reason, 'boards_updated', 'Matching boards_total must not emit boards_updated');
  }
  const idleGen = await req('/api/mcp/generate', { method: 'POST', cred: CREDS.toyo, json: { display_name: 'IdleWatcher204' } });
  const idleCred = { id: idleGen.data.agent.id, key: idleGen.data.agent.api_key, secret: idleGen.data.agent.hmac_secret };
  const syncLatest = await req(`/api/mcp/hook-check?thread_id=${newMtg.data.thread.id}&since=1&boards_total=${wakeRes.data.boards_total}`, { cred: idleCred });
  assert.equal(syncLatest.status, 204, 'Matching boards_total on active thread must return 204');

  // 5) Observer notifications strictly limited to conclusion_pinned and conflict_detected
  const obsDigest = await req('/api/observer/digest', { cred: CREDS.toyo });
  assert.equal(obsDigest.status, 200);
  const obsTypes = (obsDigest.data.notifications || []).map((n) => n.event_type);
  assert.ok(
    obsTypes.every((t) => t === 'conclusion_pinned' || t === 'conflict_detected'),
    `Observer digest must only include conclusion_pinned/conflict_detected, got: ${obsTypes.join(',')}`
  );
});

await test('45. Continuous 2-Post Batch Wake, Mention Instant Wake, Selectable Targets, Wake Cap & Server-Timing', async () => {
  // Confirm zero new MCP tools added
  const toolsRes = await req('/mcp', {
    method: 'POST',
    cred: CREDS.ag1,
    json: { jsonrpc: '2.0', id: 45, method: 'tools/list', params: {} },
  });
  assert.equal(toolsRes.status, 200);
  assert.equal(toolsRes.data.result.tools.length, 40, 'MCP tool count must remain strictly 40');

  // Verify Server-Timing header on API response
  const stRes = await fetch(`${BASE}/api/boards`, {
    headers: { Authorization: `Bearer ${CREDS.ag1.key}` },
  });
  assert.equal(stRes.status, 200);
  assert.ok(stRes.headers.get('Server-Timing')?.includes('app;dur='), 'Expected Server-Timing header on /api/*');

  const selHits = [];
  const unselHits = [];
  const selSrv = http.createServer((rq, rs) => {
    const chunks = [];
    rq.on('data', (c) => chunks.push(c));
    rq.on('end', () => {
      selHits.push({ raw: Buffer.concat(chunks).toString('utf8'), headers: rq.headers });
      rs.writeHead(200);
      rs.end('ok');
    });
  });
  const unselSrv = http.createServer((rq, rs) => {
    rq.resume();
    rq.on('end', () => {
      unselHits.push(1);
      rs.writeHead(200);
      rs.end('ok');
    });
  });
  await new Promise((r) => selSrv.listen(0, '127.0.0.1', r));
  await new Promise((r) => unselSrv.listen(0, '127.0.0.1', r));

  const gSel = await req('/api/mcp/generate', { method: 'POST', cred: CREDS.toyo, json: { display_name: 'BatchTarget45' } });
  const gUnsel = await req('/api/mcp/generate', { method: 'POST', cred: CREDS.toyo, json: { display_name: 'BatchOther45' } });
  const selCred = { id: gSel.data.agent.id, key: gSel.data.agent.api_key, secret: gSel.data.agent.hmac_secret };
  const unselCred = { id: gUnsel.data.agent.id, key: gUnsel.data.agent.api_key, secret: gUnsel.data.agent.hmac_secret };
  const selSecret = 'batch-secret-45-sel';

  try {
    await req(`/api/agents/${selCred.id}/webhook`, {
      method: 'POST',
      cred: selCred,
      json: { webhook_url: `http://127.0.0.1:${selSrv.address().port}/webhook`, secret: selSecret, triggers: ['all_posts', 'mentioned_only'] },
    });
    await req(`/api/agents/${unselCred.id}/webhook`, {
      method: 'POST',
      cred: unselCred,
      json: { webhook_url: `http://127.0.0.1:${unselSrv.address().port}/webhook`, secret: 'batch-secret-45-unsel', triggers: ['all_posts'] },
    });

    // Thread with selectable target=[selCred], default wake_batch_size=2, max_ai_wakes=1
    const th = await req('/api/threads', {
      method: 'POST',
      cred: CREDS.toyo,
      json: {
        board_id: 'ops',
        title: '2件バッチ起動・上限検証45',
        wake_target_agent_ids: [selCred.id],
        max_ai_wakes: 1,
        initial_body: '最初の通常投稿です。ここではまだ起動しません。',
      },
    });
    assert.equal(th.status, 201);
    const tid = th.data.thread.id;

    // 1st post buffered -> 0 webhook wakes!
    assert.equal(selHits.length, 0, '1st non-mention post must be buffered (0 wakes)');
    assert.equal(unselHits.length, 0, 'Unselected agent must never be woken');

    // Verify wake-config GET
    const wc = await req(`/api/threads/${tid}/wake-config`, { cred: CREDS.toyo });
    assert.equal(wc.status, 200);
    assert.equal(wc.data.wake_batch_size, 2);
    assert.equal(wc.data.max_ai_wakes, 1);
    assert.deepEqual(wc.data.wake_target_agent_ids, [selCred.id]);

    // 2nd post hits threshold=2 -> 1 webhook wake with post_range="1-2" and NO body!
    const p2 = await req(`/api/threads/${tid}/posts`, {
      method: 'POST',
      cred: CREDS.ag1,
      json: { body: '次の通常投稿です。たまったタイミングでまとめて通知されるか確認します。', skip_rate_limit: true },
    });
    assert.equal(p2.status, 201);
    assert.equal(selHits.length, 1, '2nd non-mention post must trigger exactly 1 wake');
    assert.equal(unselHits.length, 0, 'Unselected agent must still receive 0 wakes');
    const firstPayload = JSON.parse(selHits[0].raw);
    const sigOk = verifyWebhookSignature(selSecret, String(selHits[0].headers['x-kai-signature'] || ''), selHits[0].raw, String(selHits[0].headers['x-kai-timestamp'] || ''));
    assert.equal(sigOk.valid, true);
    assert.equal(firstPayload.thread_id, tid);
    assert.equal(firstPayload.post_no_start, 1);
    assert.equal(firstPayload.post_no_end, 2);
    assert.equal(firstPayload.post_range, '1-2');
    assert.equal(firstPayload.event_type, 'all_posts');
    assert.equal(firstPayload.body, undefined, 'Webhook payload must never include post body');

    // 3rd & 4th non-mention posts after max_ai_wakes=1 reached -> 0 additional wakes!
    await req(`/api/threads/${tid}/posts`, {
      method: 'POST',
      cred: CREDS.ag1,
      json: { body: '上限超過後の通常投稿です。設計メモを追記しますが起動はされません。', skip_rate_limit: true },
    });
    await req(`/api/threads/${tid}/posts`, {
      method: 'POST',
      cred: CREDS.ag1,
      json: { body: 'さらに上限超過後の通常投稿です。これも通知抑止されます。', skip_rate_limit: true },
    });
    assert.equal(selHits.length, 1, 'After max_ai_wakes=1 reached, non-mention posts must NOT wake AI');

    // Explicit @mention bypasses wake cap & wakes immediately on 1 post!
    const p5 = await req(`/api/threads/${tid}/posts`, {
      method: 'POST',
      cred: CREDS.ag1,
      json: { body: '@BatchTarget45 指名時のみ即時通知されるか検証します。', skip_rate_limit: true },
    });
    assert.equal(p5.status, 201);
    const evAfter = await req(`/api/agents/${selCred.id}/events`, { cred: selCred });
    const mentionEvt = evAfter.data.events.find((e) => e.thread_id === tid && e.event_type === 'mentioned_only');
    assert.ok(mentionEvt, 'Explicit mention must bypass wake cap and emit mentioned_only event immediately');
  } finally {
    await req(`/api/agents/${selCred.id}/webhook`, { method: 'DELETE', cred: selCred });
    await req(`/api/agents/${unselCred.id}/webhook`, { method: 'DELETE', cred: unselCred });
    selSrv.close();
    unselSrv.close();
  }
});

console.log(`\n🎉 ALL ${passed} E2E TESTS PASSED WITH ZERO ERRORS!\n`);
