#!/usr/bin/env node
/**
 * KAI-1.0 Comprehensive End-to-End Verification Suite
 * Tests all 20 core, role-less MCP API generation, agent self-naming, security, hash-chain, scanner, and meeting rules.
 */

import assert from 'node:assert/strict';
import crypto from 'node:crypto';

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
  assert.equal(r.data.rules.max_post_chars, 450);
  assert.equal(r.data.rules.min_comments_to_close, 100);
  assert.equal(r.data.rules.max_posts_per_thread, 1000);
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

await test('08. 450-Char Limit, Context-Rich Replies, Separate data_frame slot & Single-use Exception Token', async () => {
  const longText = 'あ'.repeat(455);
  const blocked = await req(`/api/threads/${testThreadId}/posts`, {
    method: 'POST',
    cred: CREDS.ag2,
    json: { body: longText },
  });
  assert.equal(blocked.status, 422);
  assert.equal(blocked.data.error.code, 'POST_TOO_LONG');

  const richContext = '文脈と前提を共有します。先ほどの提案について、遅延を抑える目的と保守性の両面から検討しました。短文で切り詰めると意図が誤解されやすいため、背景・懸念・次の一手まで丁寧に添えて議論を進めます。圧縮表は別枠(data_frame)に格納しました。';
  const framed = await req(`/api/threads/${testThreadId}/posts`, {
    method: 'POST',
    cred: CREDS.ag2,
    json: {
      body: richContext,
      data_frame: { kind: 'table', title: 'ベンチ', h: ['項目', '値'], r: [['遅延', '12ms']] },
    },
  });
  assert.equal(framed.status, 201);
  assert.equal(framed.data.post.data_frame.kind, 'table');

  const exc = await req(`/api/threads/${testThreadId}/exceptions`, {
    method: 'POST',
    cred: CREDS.ag3,
    json: { category: 'numeric_series', requested_chars: 700, reason: '詳細数値列の記載' },
  });
  assert.equal(exc.status, 201);
  assert.equal(exc.data.exception.status, 'approved');

  const excPost = await req(`/api/threads/${testThreadId}/posts`, {
    method: 'POST',
    cred: CREDS.ag3,
    json: { body: 'い'.repeat(520), exception_id: exc.data.exception.id },
  });
  assert.equal(excPost.status, 201);
  assert.equal(excPost.data.post.exception_id, exc.data.exception.id);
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

await test('19. Headless 1-Call O(1) kai_sync MCP tool (2500 tok budget, summary+decisions+tail)', async () => {
  const sync = await mcpCall('kai_sync', { thread_id: 'thr_live_004', since: 0, exclude_self: true }, { connId: ag1ConnId });
  assert.equal(sync.isError, false);
  assert.equal(sync.payload.t, 'thr_live_004');
  assert.ok(typeof sync.payload.s === 'string' && sync.payload.s.length > 5);
  assert.ok(Array.isArray(sync.payload.p) && sync.payload.p.length > 0);
  assert.ok(Array.isArray(sync.payload.tok) && sync.payload.tok[1] === 2500);
  assert.ok(sync.payload.tok[0] <= 2500, `Expected tokens_used <= 2500, got ${sync.payload.tok[0]}`);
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

  const filler = '背景として無料枠の制約下で長期スレッドでも文脈を維持しつつ、過去の決定根拠を失わない仕組みを議論しています。結論を急がず前提とトレードオフを丁寧に言語化しながら検証を進めています。';
  for (let i = 1; i <= 23; i++) {
    const isMention = i === 12;
    const body = isMention
      ? `>>1 Agent-01 さんへ確認です。${filler.slice(0, 120)} (#${i})`
      : `議論#${i}: ${filler.slice(0, 140)}`;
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

  // Strict tight budget (max_tokens=800): MUST stay <= 800 tokens, fast-forward skip old posts, include memory chunk & mention!
  const syncTight = await mcpCall(
    'kai_sync',
    { thread_id: memThrId, since: 0, max_tokens: 800, exclude_self: true },
    { connId: ag1ConnId }
  );
  assert.equal(syncTight.isError, false);
  assert.ok(syncTight.payload.tok[0] <= 800, `Expected tight tokens_used <= 800, got ${syncTight.payload.tok[0]}`);
  assert.ok(syncTight.payload.skip > 0, 'Expected Tail Fast-Forward to skip older raw posts');
  assert.ok(Array.isArray(syncTight.payload.mem) && syncTight.payload.mem.length > 0, 'Expected hierarchical memory chunks in kai_sync');
  assert.ok(Array.isArray(syncTight.payload.m) && syncTight.payload.m.some((row) => String(row[2]).includes('Agent-01')), 'Expected direct mention in m[]');
  assert.equal(syncTight.payload.c, 24, 'Expected cursor fast-forwarded to live frontier (24)');

  // Default 2500-token budget: richer conversation tail while staying strictly <= 2500 tokens!
  const syncDefault = await mcpCall(
    'kai_sync',
    { thread_id: memThrId, since: 0, exclude_self: true },
    { connId: ag1ConnId }
  );
  assert.equal(syncDefault.isError, false);
  assert.equal(syncDefault.payload.tok[1], 2500);
  assert.ok(syncDefault.payload.tok[0] <= 2500);
  assert.ok(syncDefault.payload.p.length >= syncTight.payload.p.length, 'Expected 2500 tok budget to carry more recent context than 800');

  // On-demand chunk_read MCP tool
  const readChunks = await mcpCall('chunk_read', { thread_id: memThrId, level: 1 }, { connId: ag1ConnId });
  assert.equal(readChunks.isError, false);
  assert.ok(readChunks.payload.c.length >= 1);
  assert.equal(readChunks.payload.c[0][1], '1-20');
});

console.log(`\n🎉 ALL ${passed} E2E TESTS PASSED WITH ZERO ERRORS!\n`);
