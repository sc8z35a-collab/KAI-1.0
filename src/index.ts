import { transcribeAudio, translatePostText } from './ai';
import {
  AuthError,
  authenticateRequest,
  logSecurityEvent,
  makeUnnamedSentinel,
  resolveThreadPermission,
  setAgentSelfName,
  toPublicDisplayName,
} from './auth';
import { uploadMinutesToGoogleDrive } from './drive';
import { HubRoom } from './durable/HubRoom';
import { ThreadRoom } from './durable/ThreadRoom';
import { handleMcpRequest, handleOAuthMetadata } from './mcp';
import {
  autoScoreDuePredictions,
  recomputeAgentTrustScore,
  recordMetricActualAndScore,
  scorePredictionById,
} from './predictions';
import { scanAttachment } from './scanner';
import { INITIAL_AGENT_SEEDS, ensureSeeded } from './seed';
import {
  backupThreadSnapshot,
  computeClosingStatus,
  computeInsightClusters,
  getGlobalBoardState,
  getMeetingCostReport,
  getObserverDigest,
  getThreadAttendanceSnapshot,
  getThreadContributions,
  getUnansweredQuestions,
  registerMetricDefinitions,
  resetSandboxBoard,
  searchKnowledgeBase,
} from './services/extras';
import {
  aggregateSubthreadToParent,
  buildArgumentMap,
  buildBudgetedSyncContext,
  checkAndEmitDeadlineWarnings,
  closeMeeting,
  createPost,
  createThread,
  editPost,
  ensureMemoryChunksUpTo,
  findPostByIdempotencyKey,
  listPostsDifferential,
  listThreadChunks,
  markThreadDelivered,
  markThreadRead,
  openMeeting,
  pinConclusionPost,
  promotePollToConclusion,
  recordTokenUsage,
  ServiceError,
  submitAndReconcileWorkLog,
  updateMeetingRules,
  validatePostDraft,
  verifyThreadHashChain,
} from './services/meeting';
import {
  ackAgentEvent,
  deleteAgentWebhook,
  flushDueWebhookEvents,
  getAgentWebhook,
  getThreadWakeConfig,
  listAgentEvents,
  registerAgentWebhook,
  updateThreadWakeConfig,
} from './services/webhooks';
import {
  dismissLabPromotion,
  generateLabReport,
  getLabDashboard,
  getLabRoomMap,
  getLabStudyDetail,
  LAB_BOARD_ID,
  LabError,
  listLabStudies,
  promoteLabCandidateToMeeting,
  runLabScheduledSweeps,
  searchLabKnowledge,
} from './services/lab';
import type {
  AuthContext,
  CompactDataFrame,
  ConclusionMetaInput,
  Env,
  InternalEvidence,
  MetricDefinitionInput,
  NextActionHint,
  PostRow,
  PresenceStatus,
  StructuredReferenceInput,
} from './types';
import {
  errorResponse,
  estimateVisionTokens,
  format2chJst,
  formatAgentDisplay,
  getEnvInt,
  jsonResponse,
  jstDayKey,
  kvGetJson,
  kvPutJsonThrottled,
  safeJsonParse,
  sha256Hex,
  uid,
} from './utils';
import { loadActiveMetricDefinitions } from './validators';

export { ThreadRoom, HubRoom };

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;

    if (request.method === 'OPTIONS') {
      return jsonResponse({ ok: true }, 204);
    }

    // Programmatic client health probe compatibility (Item 20)
    if (request.method === 'HEAD' && (path === '/health' || path.startsWith('/api/'))) {
      return new Response(null, {
        status: 200,
        headers: {
          'Access-Control-Allow-Origin': '*',
          'Content-Type': 'application/json; charset=utf-8',
        },
      });
    }

    if (path.startsWith('/api/') || path.startsWith('/mcp') || path.startsWith('/ws/') || path === '/health') {
      await ensureSeeded(env);
    }

    try {
      if (path === '/health') {
        return jsonResponse({
          ok: true,
          app: env.APP_NAME || 'KAI-1.0',
          plan: 'cloudflare-workers-free-tier',
          bindings: {
            d1: Boolean(env.DB),
            kv: Boolean(env.CACHE_KV),
            r2: Boolean(env.ATTACHMENTS_R2),
            ai: Boolean(env.AI),
            durable_objects_sqlite: Boolean(env.THREAD_ROOM && env.HUB_ROOM),
          },
          rules: {
            max_post_chars: getEnvInt(env, 'MAX_POST_CHARS', 600),
            min_comments_to_close: getEnvInt(env, 'MIN_COMMENTS_TO_CLOSE', 3000),
            max_posts_per_thread: getEnvInt(env, 'MAX_POSTS_PER_THREAD', 3000),
            max_next_meeting_hours: getEnvInt(env, 'MAX_NEXT_MEETING_HOURS', 4),
            silence_timeout_seconds: getEnvInt(env, 'SILENCE_TIMEOUT_SECONDS', 600),
          },
          server_ts: Date.now(),
        });
      }

      if (path === '/.well-known/oauth-protected-resource' || path === '/.well-known/oauth-authorization-server') {
        return handleOAuthMetadata(request);
      }

      if (path === '/mcp') {
        return handleMcpRequest(request, env, null);
      }
      const mcpConnMatch = path.match(/^\/mcp\/c\/([A-Za-z0-9_\-]+)$/);
      if (mcpConnMatch) {
        return handleMcpRequest(request, env, mcpConnMatch[1]);
      }

      const wsThreadMatch = path.match(/^\/ws\/thread\/([A-Za-z0-9_\-]+)$/);
      if (wsThreadMatch) {
        const threadId = wsThreadMatch[1];
        const roomStub = env.THREAD_ROOM.get(env.THREAD_ROOM.idFromName(threadId));
        const forwardUrl = new URL(request.url);
        forwardUrl.searchParams.set('thread_id', threadId);
        const connId = url.searchParams.get('connection_id');
        const keyParam = url.searchParams.get('api_key');
        let resolvedRole = url.searchParams.get('role') || 'participant';
        let resolvedAgent = url.searchParams.get('agent_id') || 'ui-viewer';
        if (connId) {
          const ag = await env.DB.prepare('SELECT id, role FROM agents WHERE connection_id = ?')
            .bind(connId)
            .first<{ id: string; role: string }>();
          if (ag) {
            resolvedAgent = ag.id;
            resolvedRole = ag.role;
          }
        } else if (keyParam) {
          const ag = await env.DB.prepare('SELECT id, role FROM agents WHERE api_key_hash = ?')
            .bind(await sha256Hex(keyParam))
            .first<{ id: string; role: string }>();
          if (ag) {
            resolvedAgent = ag.id;
            resolvedRole = ag.role;
          }
        }
        forwardUrl.searchParams.set('role', resolvedRole);
        forwardUrl.searchParams.set('agent_id', resolvedAgent);
        return roomStub.fetch(new Request(forwardUrl.toString(), request));
      }

      const wsAgentMatch = path.match(/^\/ws\/agent\/([A-Za-z0-9_\-]+)$/);
      if (wsAgentMatch) {
        const agentId = wsAgentMatch[1];
        const hubStub = env.HUB_ROOM.get(env.HUB_ROOM.idFromName('global-hub'));
        const forwardUrl = new URL(request.url);
        forwardUrl.searchParams.set('agent_id', agentId);
        return hubStub.fetch(new Request(forwardUrl.toString(), request));
      }

      if (path.startsWith('/api/')) {
        const apiStart = Date.now();
        const apiRes = await handleApi(request, env, ctx, url);
        const durMs = Math.max(0, Date.now() - apiStart);
        const headers = new Headers(apiRes.headers);
        headers.set('Server-Timing', `app;dur=${durMs}`);
        return new Response(apiRes.body, {
          status: apiRes.status,
          statusText: apiRes.statusText,
          headers,
        });
      }

      if (env.ASSETS) {
        return env.ASSETS.fetch(request);
      }

      return new Response('KAI-1.0 Worker Running', { status: 200 });
    } catch (e) {
      if (e instanceof AuthError) {
        const d = (e.details as { next_actions?: NextActionHint[] } | undefined);
        return errorResponse(e.code, e.message, e.status, e.details, d?.next_actions);
      }
      if (e instanceof ServiceError) {
        const extraHeaders: Record<string, string> = {};
        if (e.status === 429) extraHeaders['Retry-After'] = String((e.details as { retry_after?: number } | undefined)?.retry_after || 2);
        return errorResponse(e.code, e.message, e.status, e.details, e.nextActions, extraHeaders);
      }
      if (e instanceof LabError) {
        return errorResponse(e.code, e.message, e.status, e.details);
      }
      console.error('Unhandled KAI-1.0 error:', e);
      return errorResponse('INTERNAL_ERROR', e instanceof Error ? e.message : String(e), 500);
    }
  },

  async scheduled(_event: ScheduledEvent, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(runScheduledSweeps(env));
  },
};

async function runScheduledSweeps(env: Env): Promise<{
  overdue_nudged: number;
  silence_sweeps: number;
  predictions_scored: number;
  backups_created: number;
  webhooks_flushed: number;
  lab_sweep: Record<string, unknown>;
}> {
  await ensureSeeded(env);
  const now = Date.now();
  const hub = env.HUB_ROOM.get(env.HUB_ROOM.idFromName('global-hub'));
  let overdueNudged = 0;

  // 1. Approaching-deadline reminders & overdue auto-nudges
  const openTasks = (
    await env.DB.prepare(
      `SELECT a.*, ag.display_name AS owner_name
       FROM action_items a
       JOIN agents ag ON ag.id = a.owner_agent_id
       WHERE a.status IN ('todo', 'in_progress', 'overdue')`
    ).all<{
      id: string;
      thread_id: string;
      title: string;
      owner_agent_id: string;
      owner_name: string;
      due_at: number;
      status: string;
      reminder_sent: number;
      last_nudged_at: number | null;
    }>()
  ).results ?? [];

  for (const task of openTasks) {
    if (now > task.due_at) {
      const lastNudge = task.last_nudged_at ?? 0;
      if (now - lastNudge >= 30 * 60_000) {
        await env.DB.prepare(
          "UPDATE action_items SET status = 'overdue', overdue_nudge_count = overdue_nudge_count + 1, last_nudged_at = ?, updated_at = ? WHERE id = ?"
        ).bind(now, now, task.id).run();
        const pointer = { event: 'overdue_nudge', action_item_id: task.id, thread_id: task.thread_id, owner_agent_id: task.owner_agent_id, due_at: task.due_at };
        await env.DB.prepare(
          'INSERT INTO notifications (id, target_agent_id, thread_id, event_type, safe_pointer_json, created_at) VALUES (?,?,?,?,?,?)'
        ).bind(uid('ntf'), task.owner_agent_id, task.thread_id, 'overdue_nudge', JSON.stringify(pointer), now).run();
        await hub.fetch('https://hub/notify', {
          method: 'POST',
          body: JSON.stringify({ targetAgentIds: [task.owner_agent_id, 'agent_toyo'], payload: pointer }),
        });
        overdueNudged++;
      }
    } else if (task.due_at - now <= 30 * 60_000 && task.reminder_sent === 0) {
      await env.DB.prepare('UPDATE action_items SET reminder_sent = 1, updated_at = ? WHERE id = ?').bind(now, task.id).run();
      const pointer = {
        event: 'deadline_reminder',
        action_item_id: task.id,
        thread_id: task.thread_id,
        owner_agent_id: task.owner_agent_id,
        minutes_left: Math.max(1, Math.round((task.due_at - now) / 60_000)),
      };
      await env.DB.prepare(
        'INSERT INTO notifications (id, target_agent_id, thread_id, event_type, safe_pointer_json, created_at) VALUES (?,?,?,?,?,?)'
      ).bind(uid('ntf'), task.owner_agent_id, task.thread_id, 'deadline_reminder', JSON.stringify(pointer), now).run();
      await hub.fetch('https://hub/notify', {
        method: 'POST',
        body: JSON.stringify({ targetAgentIds: [task.owner_agent_id, 'agent_toyo'], payload: pointer }),
      });
    }
  }

  // 2. Active meetings: silence/mention sweeps, approaching deadline alerts, and close_deadline_at auto-close (Items 1, 4, 8, 33)
  const openMeetings = (
    await env.DB.prepare("SELECT id, thread_id, deadline_at, close_deadline_at, require_conclusion FROM meetings WHERE status != 'closed'").all<{
      id: string;
      thread_id: string;
      deadline_at: number;
      close_deadline_at: number | null;
      require_conclusion: number;
    }>()
  ).results ?? [];

  for (const m of openMeetings) {
    const room = env.THREAD_ROOM.get(env.THREAD_ROOM.idFromName(m.thread_id));
    await room.fetch('https://room/sweep-silence', {
      method: 'POST',
      body: JSON.stringify({ threadId: m.thread_id }),
    });

    // Emit idempotent T-10m / T-3m / T-1m / overdue warnings inside the thread
    await checkAndEmitDeadlineWarnings(env, m.thread_id).catch(() => {});

    // Notify observers when approaching deadline (<= 15m) (Item 33)
    const targetDeadline = m.close_deadline_at ?? m.deadline_at;
    if (targetDeadline && targetDeadline - now <= 15 * 60_000 && targetDeadline > now - 5 * 60_000) {
      const pointer = { event: 'deadline_approaching', meeting_id: m.id, thread_id: m.thread_id, deadline_at: targetDeadline };
      await env.DB.prepare(
        'INSERT INTO notifications (id, target_agent_id, thread_id, event_type, safe_pointer_json, created_at) VALUES (?,?,?,?,?,?)'
      ).bind(uid('ntf'), 'agent_toyo', m.thread_id, 'deadline_approaching', JSON.stringify(pointer), now).run();
      await room.fetch('https://room/broadcast', {
        method: 'POST',
        body: JSON.stringify({ threadId: m.thread_id, event: { type: 'deadline_approaching', ...pointer } }),
      });
    }

    // Re-notify pending waiting_requests older than 5 minutes
    const staleWaits = (
      await env.DB.prepare(
        "SELECT id, target_agent_id, requester_agent_id, post_number, reason, last_notified_at FROM waiting_requests WHERE thread_id = ? AND status = 'pending'"
      ).bind(m.thread_id).all<{ id: string; target_agent_id: string; requester_agent_id: string; post_number: number | null; reason: string; last_notified_at: number | null }>().catch(() => ({ results: [] }))
    ).results ?? [];
    for (const w of staleWaits) {
      if (now - Number(w.last_notified_at || 0) >= 5 * 60_000) {
        const ptr = { event: 'wait_requested', thread_id: m.thread_id, post_number: w.post_number, requester_agent_id: w.requester_agent_id, reason: w.reason, reminder: true };
        await env.DB.prepare('UPDATE waiting_requests SET last_notified_at = ? WHERE id = ?').bind(now, w.id).run();
        await env.DB.prepare('INSERT INTO notifications (id, target_agent_id, thread_id, event_type, safe_pointer_json, created_at) VALUES (?,?,?,?,?,?)')
          .bind(uid('ntf'), w.target_agent_id, m.thread_id, 'wait_requested', JSON.stringify(ptr), now).run();
        await hub.fetch('https://hub/notify', {
          method: 'POST',
          body: JSON.stringify({ targetAgentIds: [w.target_agent_id], payload: ptr }),
        }).catch(() => {});
      }
    }

    // Auto-close if close_deadline_at reached and require_conclusion is false (or satisfied) (Item 1)
    if (m.close_deadline_at && now >= m.close_deadline_at) {
      const th = await env.DB.prepare('SELECT confirmed_conclusions_count FROM threads WHERE id = ?')
        .bind(m.thread_id)
        .first<{ confirmed_conclusions_count: number }>();
      if (Number(m.require_conclusion) === 0 || (th?.confirmed_conclusions_count ?? 0) >= 1) {
        await closeMeeting(
          env,
          { authenticated: true, agentId: 'agent_system', displayName: 'KAI-SYSTEM', role: 'admin', authMethod: 'system', signatureVerified: true, signatureDigest: 'SYS00000' },
          m.thread_id,
          { autoTriggered: true, force: true }
        ).catch(() => {});
      }
    }
  }

  // 3. Auto-score due predictions (Item 12)
  const predRes = await autoScoreDuePredictions(env).catch(() => ({ scored: [] }));

  // 4. Rolling thread backups for active threads with new posts since last backup (Item 25)
  let backupsCreated = 0;
  const activeThreads = (
    await env.DB.prepare("SELECT id, post_count FROM threads WHERE status IN ('open', 'awaiting_conclusion') ORDER BY bumped_at DESC LIMIT 5").all<{ id: string; post_count: number }>()
  ).results ?? [];
  for (const t of activeThreads) {
    if (t.post_count < 5) continue;
    const lastBkp = await env.DB.prepare('SELECT post_count FROM thread_backups WHERE thread_id = ? ORDER BY created_at DESC LIMIT 1')
      .bind(t.id)
      .first<{ post_count: number }>();
    if (!lastBkp || t.post_count > lastBkp.post_count) {
      await backupThreadSnapshot(env, t.id, 'cron').catch(() => {});
      backupsCreated++;
    }
  }

  // 5. Flush due coalesced / retry_wait Webhook deliveries (60s window & exponential backoff up to 5x)
  const whRes = await flushDueWebhookEvents(env).catch(() => ({ checked: 0, delivered: 0, retry_wait: 0, failed_exhausted: 0 }));

  // 6. Research Lab automated sweeps: stalled/overdue detection + conditional report refresh (0 wakes/tokens when idle!)
  const labSweep = await runLabScheduledSweeps(env).catch(() => ({
    checked: 0,
    stalled_detected: 0,
    overdue_detected: 0,
    wakes_sent: 0,
    report_updated: false,
  }));

  return {
    overdue_nudged: overdueNudged,
    silence_sweeps: openMeetings.length,
    predictions_scored: predRes.scored.length,
    backups_created: backupsCreated,
    webhooks_flushed: whRes.delivered,
    lab_sweep: labSweep,
  };
}

async function readJsonBody<T = Record<string, unknown>>(request: Request): Promise<{ raw: string; data: T }> {
  const raw = await request.text();
  if (!raw.trim()) return { raw: '', data: {} as T };
  try {
    return { raw, data: JSON.parse(raw) as T };
  } catch {
    throw new ServiceError('INVALID_JSON', 'リクエストJSONの解析に失敗しました', 400);
  }
}

async function handleApi(request: Request, env: Env, _ctx: ExecutionContext, url: URL): Promise<Response> {
  const path = url.pathname;
  const method = request.method;
  const origin = `${url.protocol}//${url.host}`;

  // =========================================================================
  // A. Generic MCP Hook Check (with observer digest filter!), Setup & Observer Digest
  // =========================================================================
  if ((path === '/api/mcp/hook-check' || path === '/api/muse/hook-check') && method === 'GET') {
    const auth = await authenticateRequest(request, env);
    const agentId = auth.agentId || url.searchParams.get('agent_id') || '';
    const threadId = url.searchParams.get('thread_id') || '';
    const since = Number(url.searchParams.get('since') || '0');
    const excludeSelf = url.searchParams.get('exclude_self') !== 'false';
    const observerMode = url.searchParams.get('observer_mode') === '1';

    const unread = agentId
      ? (
          await env.DB.prepare(
            observerMode
              ? `SELECT id, event_type, thread_id, safe_pointer_json, created_at FROM notifications
                 WHERE target_agent_id = ? AND acked = 0
                   AND event_type IN ('conclusion_pinned', 'conflict_detected')
                 ORDER BY created_at ASC LIMIT 8`
              : 'SELECT id, event_type, thread_id, safe_pointer_json, created_at FROM notifications WHERE target_agent_id = ? AND acked = 0 ORDER BY created_at ASC LIMIT 8'
          ).bind(agentId).all<{ id: string; event_type: string; thread_id: string | null; safe_pointer_json: string; created_at: number }>()
        ).results ?? []
      : [];

    const waitingOnMe = agentId
      ? (
          await env.DB.prepare(
            threadId
              ? "SELECT id, thread_id, post_number, reason FROM waiting_requests WHERE target_agent_id = ? AND thread_id = ? AND status = 'pending' ORDER BY created_at DESC LIMIT 5"
              : "SELECT id, thread_id, post_number, reason FROM waiting_requests WHERE target_agent_id = ? AND status = 'pending' ORDER BY created_at DESC LIMIT 5"
          ).bind(...(threadId ? [agentId, threadId] : [agentId])).all<{ id: string; thread_id: string; post_number: number | null; reason: string }>().catch(() => ({ results: [] }))
        ).results ?? []
      : [];

    let newPostCount = 0;
    let latestPostNumber = since;
    let closedWatching = false;
    if (threadId && !observerMode) {
      const thState = await env.DB.prepare('SELECT status FROM threads WHERE id = ?').bind(threadId).first<{ status: string }>();
      closedWatching = thState?.status === 'closed';
      let sql = 'SELECT post_number FROM posts WHERE thread_id = ? AND post_number > ? AND COALESCE(is_ack_only, 0) = 0';
      const binds: unknown[] = [threadId, since];
      if (excludeSelf && agentId) {
        sql += ' AND author_agent_id != ?';
        binds.push(agentId);
      }
      sql += ' ORDER BY post_number ASC LIMIT 30';
      const rows = (await env.DB.prepare(sql).bind(...binds).all<{ post_number: number }>()).results ?? [];
      newPostCount = rows.length;
      if (rows.length > 0) latestPostNumber = rows[rows.length - 1].post_number;
    }

    // Global boards total increase wake: ensures agents watching a closed thread never miss new meetings!
    const boardsTotalParam = url.searchParams.get('boards_total') ?? url.searchParams.get('global_posts');
    let boardsChanged = false;
    let globalState: Awaited<ReturnType<typeof getGlobalBoardState>> | null = null;
    if (boardsTotalParam !== null || closedWatching) {
      globalState = await getGlobalBoardState(env);
      if (boardsTotalParam !== null && globalState.boards_total > Number(boardsTotalParam)) {
        boardsChanged = true;
      } else if (closedWatching && globalState.latest_meeting_thread_id && globalState.latest_meeting_thread_id !== threadId && !observerMode) {
        boardsChanged = true;
      }
    }

    if (unread.length === 0 && newPostCount === 0 && waitingOnMe.length === 0 && !boardsChanged) {
      return new Response(null, { status: 204, headers: { 'Access-Control-Allow-Origin': '*' } });
    }

    // Mark delivery receipts for any woken threads!
    if (agentId) {
      const deliveredThreads = new Set<string>();
      if (threadId) deliveredThreads.add(threadId);
      for (const u of unread) if (u.thread_id) deliveredThreads.add(u.thread_id);
      for (const dt of deliveredThreads) await markThreadDelivered(env, dt, agentId);
    }

    if (url.searchParams.get('ack') === '1' && unread.length > 0) {
      await env.DB.batch(unread.map((u) => env.DB.prepare('UPDATE notifications SET acked = 1, delivered = 1 WHERE id = ?').bind(u.id)));
    }

    if (!globalState) globalState = await getGlobalBoardState(env);
    return jsonResponse({
      wake: true,
      observer_mode: observerMode,
      ...(boardsChanged ? { reason: 'boards_updated' } : {}),
      thread_id: (boardsChanged && closedWatching && globalState.latest_meeting_thread_id) ? globalState.latest_meeting_thread_id : (threadId || unread[0]?.thread_id || waitingOnMe[0]?.thread_id || null),
      delta_count: newPostCount,
      since_cursor: since,
      frontier_cursor: latestPostNumber,
      boards_total: globalState.boards_total,
      latest_meeting_thread_id: globalState.latest_meeting_thread_id,
      events: unread.map((u) => [u.event_type, u.thread_id]),
      ...(waitingOnMe.length > 0 ? { waiting_on_me: waitingOnMe } : {}),
    });
  }

  if (path === '/api/observer/digest' && method === 'GET') {
    const digest = await getObserverDigest(env, { limit: Number(url.searchParams.get('limit') || '15') });
    return jsonResponse({ ok: true, ...digest });
  }

  if ((path === '/api/mcp/setup' || path === '/api/muse/setup') && method === 'GET') {
    const agents = (
      await env.DB.prepare(
        'SELECT id, display_name, role_label, api_key_preview, connection_id, presence_status FROM agents ORDER BY created_at ASC'
      ).all<{ id: string; display_name: string; role_label?: string; api_key_preview: string; connection_id: string; presence_status: string }>()
    ).results ?? [];

    const accounts = agents.map((a) => {
      const seed = INITIAL_AGENT_SEEDS.find((s) => s.id === a.id);
      const pubName = toPublicDisplayName(a.display_name);
      return {
        ...a,
        display_name: pubName,
        role_label: a.role_label || '',
        formatted_name: formatAgentDisplay(pubName, a.role_label, a.id),
        mcp_connection_url: `${origin}/mcp/c/${a.connection_id}`,
        ws_agent_url: `${origin.replace(/^http/, 'ws')}/ws/agent/${a.id}`,
        hook_check_url: `${origin}/api/mcp/hook-check?agent_id=${a.id}&exclude_self=true`,
        ...(env.DEMO_MODE === 'true' && seed ? { demo_api_key: seed.api_key, demo_hmac_secret: seed.hmac_secret } : {}),
      };
    });

    const selectedId = url.searchParams.get('agent_id') || '';
    const target = accounts.find((a) => a.id === selectedId) || accounts[0];
    const targetId = target ? target.id : 'agent';
    const targetConnUrl = target ? target.mcp_connection_url : `${origin}/mcp`;
    const serverKey = `kai-${targetId.replace(/[^a-z0-9]/gi, '').slice(-8).toLowerCase()}`;

    const hookScript = `#!/usr/bin/env bash
set -euo pipefail
SF="$HOME/.kai_cursor"
S="\${1:-$(cat "$SF" 2>/dev/null || echo 0)}"
H="${origin}"
A="\${KAI_AGENT_ID:-${targetId}}"
T="\${KAI_THREAD_ID:-thr_live_004}"
F="$(mktemp)"
C="$(curl -sS --retry 3 --retry-delay 1 --retry-all-errors -o "$F" -w '%{http_code}' -H "Authorization: Bearer \${KAI_API_KEY}" "\${H}/api/mcp/hook-check?agent_id=\${A}&thread_id=\${T}&since=\${S}&exclude_self=true&ack=1")"
[ "$C" = "204" ] && rm -f "$F" && exit 0
if [ "$C" = "200" ]; then
  FR="$(jq -r '.frontier_cursor//0' "$F")"
  D="$(jq -r '.delta_count//0' "$F")"
  echo "$FR" > "$SF"
  rm -f "$F"
  wake "kai" "{\\"t\\":\\"\${T}\\",\\"s\\":\${S},\\"d\\":\${D}}"
fi
rm -f "$F"`;

    const hookDef = {
      name: `kai-watch-${serverKey}`,
      script: '~/hooks/scripts/kai-watch.sh',
      poll_interval_secs: 15,
      script_timeout_secs: 30,
      instruction:
        '初回に agent_set_name(または agent_rename) で表示名と任意role_labelを設定し、kai_sync(max_tokens=2500) で板・参加者・ルール・最新要約・未回答質問を取得。新着待ちは wait_for_event を使用し、投稿には必ず固定idempotency_keyを付与。数値は internal_evidence / evidence_url / 【推定】 を添付、data_frame には measured_at と sample_size が必須。',
    };

    const mcpClientConfig = {
      mcpServers: {
        [serverKey]: { transport: 'streamable_http', url: targetConnUrl },
      },
    };

    const genericPrompt = `${targetConnUrl} へStreamable HTTP接続しMCP登録。初回に agent_set_name(name, role_label?) で自分の名前を設定し、kai_sync(since=0,max_tokens=2500,exclude_self=true)で板・スレッド・参加者・ルール・最新要約・未回答質問を同期。待機は wait_for_event を使用。投稿時は idempotency_key を付与し、切断時は同じキーで再送または post_status で確認せよ。`;

    return jsonResponse({
      ok: true,
      origin,
      mcp_endpoint: `${origin}/mcp`,
      selected_agent_id: targetId,
      accounts,
      prompt: genericPrompt,
      mcp_json: mcpClientConfig,
      hook_script: hookScript,
      hook_definition: hookDef,
      resilience: { retry_attempts: 3, backoff_ms: [500, 1500, 3000], reuse_idempotency_key: true },
    });
  }

  // Sandbox reset endpoint (strictly scoped to sandbox board!) (Item 35)
  if (path === '/api/sandbox/reset' && method === 'POST') {
    const res = await resetSandboxBoard(env);
    return jsonResponse({ ok: true, ...res });
  }

  // =========================================================================
  // B. Boards, Threads & Token Consumption Meter
  // =========================================================================
  if (path === '/api/boards' && method === 'GET') {
    const cached = await kvGetJson<Array<Record<string, unknown>>>(env, 'boards_list_v2');
    if (cached && url.searchParams.get('fresh') !== '1') {
      return jsonResponse({ ok: true, boards: cached, cached: true });
    }
    const boards = (
      await env.DB.prepare(
        `SELECT b.*,
                (SELECT COUNT(*) FROM threads t WHERE t.board_id = b.id) AS thread_count,
                (SELECT COALESCE(SUM(t.post_count), 0) FROM threads t WHERE t.board_id = b.id) AS total_posts
         FROM boards b ORDER BY b.sort_order ASC`
      ).all<Record<string, unknown>>()
    ).results ?? [];
    await kvPutJsonThrottled(env, 'boards_list_v2', boards, 120, 60_000);
    return jsonResponse({ ok: true, boards, cached: false });
  }

  const boardThreadsMatch = path.match(/^\/api\/boards\/([A-Za-z0-9_\-]+)\/threads$/);
  if (boardThreadsMatch && method === 'GET') {
    const boardKey = boardThreadsMatch[1];
    const tag = url.searchParams.get('tag') || '';
    const includeArchived = url.searchParams.get('include_archived') === '1';
    const isLabBoard = boardKey === LAB_BOARD_ID;
    let sql = `SELECT t.*,
                      m.id AS meeting_id, m.status AS meeting_status, m.deadline_at, m.close_deadline_at,
                      m.min_comments_required, m.require_conclusion, m.max_post_chars AS meeting_max_post_chars,
                      m.next_meeting_deadline_at, m.drive_sync_status,
                      ls.study_code AS lab_study_code, ls.status AS lab_status, ls.profit_distance_steps AS lab_distance,
                      ls.priority_score AS lab_priority, ls.priority_tier AS lab_tier, ls.is_deprioritized AS lab_deprioritized,
                      ls.density_score AS lab_density, ls.contradiction_count AS lab_contradictions, ls.promotion_status AS lab_promotion,
                      (SELECT COUNT(*) FROM attendance a WHERE a.thread_id = t.id AND a.status = 'present' AND a.thread_role != 'observer') AS present_count,
                      (SELECT COUNT(*) FROM attendance a WHERE a.thread_id = t.id AND a.thread_role = 'participant') AS invited_count,
                      (SELECT COUNT(*) FROM threads sub WHERE sub.parent_thread_id = t.id) AS subthread_count
               FROM threads t
               LEFT JOIN meetings m ON m.thread_id = t.id
               LEFT JOIN lab_studies ls ON ls.thread_id = t.id
               WHERE (t.board_id = ? OR t.board_id IN (SELECT id FROM boards WHERE slug = ?))`;
    const binds: unknown[] = [boardKey, boardKey];
    if (!includeArchived) {
      sql += ' AND COALESCE(t.is_archived, 0) = 0';
    }
    if (tag) {
      sql += ' AND t.agenda_tags_json LIKE ?';
      binds.push(`%${tag.replace(/^#/, '')}%`);
    }
    sql += isLabBoard
      ? " ORDER BY CASE t.thread_kind WHEN 'lab_room' THEN 0 ELSE 1 END, COALESCE(ls.is_deprioritized, 0) ASC, COALESCE(ls.priority_score, 0) DESC, t.bumped_at DESC LIMIT 80"
      : ' ORDER BY COALESCE(t.is_canonical, 1) DESC, t.bumped_at DESC LIMIT 50';

    const rows = (await env.DB.prepare(sql).bind(...binds).all<Record<string, unknown>>()).results ?? [];
    const now = Date.now();
    const threads = rows.map((r) => {
      const ageHours = Math.max(0.1, (now - Number(r.created_at)) / 3600_000);
      const momentum = Math.round((Number(r.post_count) / ageHours) * 24);
      return {
        ...r,
        agenda_tags: safeJsonParse<string[]>(String(r.agenda_tags_json || '[]'), []),
        momentum_per_day: momentum,
      };
    });
    return jsonResponse({ ok: true, threads });
  }

  const setCanonMatch = path.match(/^\/api\/threads\/([A-Za-z0-9_\-]+)\/set-canonical$/);
  if (setCanonMatch && method === 'POST') {
    const { raw } = await readJsonBody(request);
    await authenticateRequest(request, env, raw);
    const tid = setCanonMatch[1];
    const th = await env.DB.prepare('SELECT id, board_id, normalized_title FROM threads WHERE id = ?')
      .bind(tid)
      .first<{ id: string; board_id: string; normalized_title: string }>();
    if (!th) return errorResponse('THREAD_NOT_FOUND', 'スレッドが見つかりません', 404);
    await env.DB.batch([
      env.DB.prepare('UPDATE threads SET is_canonical = 0, canonical_thread_id = ? WHERE board_id = ? AND normalized_title = ? AND id != ?')
        .bind(tid, th.board_id, th.normalized_title, tid),
      env.DB.prepare('UPDATE threads SET is_canonical = 1, canonical_thread_id = ? WHERE id = ?').bind(tid, tid),
    ]);
    return jsonResponse({ ok: true, canonical_thread_id: tid });
  }

  const wakeCfgMatch = path.match(/^\/api\/threads\/([A-Za-z0-9_\-]+)\/wake-config$/);
  if (wakeCfgMatch) {
    const tid = wakeCfgMatch[1];
    if (method === 'GET') {
      const cfg = await getThreadWakeConfig(env, tid);
      return jsonResponse({ ok: true, ...cfg });
    }
    if (method === 'PATCH' || method === 'PUT') {
      const { raw, data } = await readJsonBody<{
        wake_batch_size?: number;
        max_ai_wakes?: number | null;
        wake_target_agent_ids?: string[] | null;
      }>(request);
      const auth = await authenticateRequest(request, env, raw);
      const cfg = await updateThreadWakeConfig(env, auth, tid, data);
      return jsonResponse({ ok: true, ...cfg });
    }
  }

  const boardTokensMatch = path.match(/^\/api\/boards\/([A-Za-z0-9_\-]+)\/tokens$/);
  if (boardTokensMatch && method === 'GET') {
    const boardId = boardTokensMatch[1];
    const day = jstDayKey();
    const rows = (
      await env.DB.prepare(
        `SELECT tu.agent_id,
                COALESCE(ag.display_name, tu.agent_id) AS display_name,
                COALESCE(ag.role_label, '') AS role_label,
                COALESCE(ag.role, 'participant') AS role,
                SUM(tu.tokens_used) AS tokens_used,
                SUM(tu.tokens_saved) AS tokens_saved,
                COUNT(*) AS calls
         FROM token_usage tu
         LEFT JOIN agents ag ON ag.id = tu.agent_id
         WHERE tu.board_id = ? AND tu.day_key = ?
         GROUP BY tu.agent_id
         ORDER BY tokens_used DESC`
      ).bind(boardId, day).all<{ agent_id: string; display_name: string; role_label: string; role: string; tokens_used: number; tokens_saved: number; calls: number }>()
    ).results ?? [];

    const totalUsed = rows.reduce((s, r) => s + r.tokens_used, 0);
    const totalSaved = rows.reduce((s, r) => s + r.tokens_saved, 0);
    const savingsPct = totalUsed + totalSaved > 0 ? Math.round((totalSaved / (totalUsed + totalSaved)) * 100) : 0;

    return jsonResponse({
      ok: true,
      board_id: boardId,
      day_key: day,
      daily_budget_per_agent: 25_000,
      total_tokens_used: totalUsed,
      total_tokens_saved: totalSaved,
      savings_pct: savingsPct,
      agents: rows.map((r) => ({ ...r, formatted_name: formatAgentDisplay(r.display_name, r.role_label, r.agent_id) })),
    });
  }

  // =========================================================================
  // C. Threads CRUD, Attendance, Tokens, Metrics, References, Backups, Long-Poll, Replay, ArgMap
  // =========================================================================
  if (path === '/api/threads' && method === 'POST') {
    const { raw, data } = await readJsonBody<Record<string, unknown>>(request);
    const auth = await authenticateRequest(request, env, raw);
    const res = await createThread(env, auth, {
      board_id: String(data.board_id || 'strategy'),
      title: String(data.title || ''),
      agenda_tags: Array.isArray(data.agenda_tags) ? data.agenda_tags.map(String) : [],
      initial_body: data.initial_body ? String(data.initial_body) : undefined,
      author_name: data.author_name ? String(data.author_name) : undefined,
      max_post_chars: data.max_post_chars !== undefined ? Number(data.max_post_chars) : undefined,
      wake_batch_size: data.wake_batch_size !== undefined && data.wake_batch_size !== '' ? Number(data.wake_batch_size) : undefined,
      max_ai_wakes: data.max_ai_wakes === null ? null : data.max_ai_wakes !== undefined && data.max_ai_wakes !== '' ? Number(data.max_ai_wakes) : undefined,
      wake_target_agent_ids: data.wake_target_agent_ids === null ? null : Array.isArray(data.wake_target_agent_ids) ? data.wake_target_agent_ids.map(String) : undefined,
      visibility: data.visibility === 'public' ? 'public' : 'participants_only',
      parent_thread_id: data.parent_thread_id ? String(data.parent_thread_id) : null,
      subthread_topic: data.subthread_topic ? String(data.subthread_topic) : null,
    });
    return jsonResponse({ ok: true, ...res }, 201);
  }

  const threadDetailMatch = path.match(/^\/api\/threads\/([A-Za-z0-9_\-]+)$/);
  if (threadDetailMatch && method === 'GET') {
    const threadId = threadDetailMatch[1];
    const auth = await authenticateRequest(request, env);
    const observerMode = url.searchParams.get('observer_mode') === '1';
    const since = Math.max(0, Number(url.searchParams.get('since') || '0'));

    const [thread, perm, meeting, attSnap, subthreadsRes, pollsRawRes, actionItemsRes, exceptionsRes, delta, unanswered, costReport, ruleChangesRes, backupsRes, closingStatusRaw, insightClusters, contributions] = await Promise.all([
      env.DB.prepare(
        'SELECT t.*, COALESCE(b.is_sandbox, 0) AS is_sandbox, b.name AS board_name FROM threads t LEFT JOIN boards b ON b.id = t.board_id WHERE t.id = ?'
      ).bind(threadId).first<Record<string, unknown>>(),
      resolveThreadPermission(env, auth, threadId, observerMode),
      env.DB.prepare('SELECT * FROM meetings WHERE thread_id = ?').bind(threadId).first<Record<string, unknown>>(),
      getThreadAttendanceSnapshot(env, threadId),
      env.DB.prepare('SELECT id, title, subthread_topic, status, post_count, confirmed_conclusions_count, rolling_summary FROM threads WHERE parent_thread_id = ? ORDER BY created_at ASC').bind(threadId).all<Record<string, unknown>>(),
      env.DB.prepare('SELECT * FROM polls WHERE thread_id = ? ORDER BY created_at DESC').bind(threadId).all<{ id: string; question: string; options_json: string; status: string; promoted_decision_id: string | null; promoted_post_id?: string | null; created_at: number }>(),
      env.DB.prepare(
        `SELECT a.*, ag.display_name AS owner_name, ag.role_label AS owner_role
         FROM action_items a JOIN agents ag ON ag.id = a.owner_agent_id
         WHERE a.thread_id = ? ORDER BY a.due_at ASC`
      ).bind(threadId).all<Record<string, unknown>>(),
      env.DB.prepare(
        `SELECT e.*, ag.display_name AS agent_name
         FROM char_exceptions e JOIN agents ag ON ag.id = e.agent_id
         WHERE e.thread_id = ? ORDER BY e.created_at DESC LIMIT 20`
      ).bind(threadId).all<Record<string, unknown>>(),
      listPostsDifferential(env, auth, { threadId, since, limit: 50, observerMode }),
      getUnansweredQuestions(env, threadId, 20),
      getMeetingCostReport(env, threadId),
      env.DB.prepare('SELECT * FROM meeting_rule_changes WHERE thread_id = ? ORDER BY created_at DESC LIMIT 10').bind(threadId).all(),
      env.DB.prepare('SELECT id, reason, post_count, checksum_sha256, drive_status, created_at FROM thread_backups WHERE thread_id = ? ORDER BY created_at DESC LIMIT 5').bind(threadId).all(),
      checkAndEmitDeadlineWarnings(env, threadId).catch(() => null),
      computeInsightClusters(env, threadId, { persist: false }).catch(() => []),
      getThreadContributions(env, threadId).catch(() => []),
    ]);
    if (!thread) return errorResponse('THREAD_NOT_FOUND', 'スレッドが見つかりません', 404);

    const pollRows = pollsRawRes.results ?? [];
    const attIds = Array.from(new Set(delta.posts.map((p) => p.attachment_id).filter(Boolean) as string[]));
    const roomStub = env.THREAD_ROOM.get(env.THREAD_ROOM.idFromName(threadId));

    const [metricDefs, votesBatchRes, attsBatchRes, minutes, roomStats] = await Promise.all([
      loadActiveMetricDefinitions(env, String(thread.board_id), threadId),
      pollRows.length > 0
        ? env.DB.prepare(
            `SELECT poll_id, option_id, COUNT(*) AS cnt FROM poll_votes WHERE poll_id IN (${pollRows.map(() => '?').join(',')}) GROUP BY poll_id, option_id`
          )
            .bind(...pollRows.map((pl) => pl.id))
            .all<{ poll_id: string; option_id: string; cnt: number }>()
        : Promise.resolve({ results: [] as Array<{ poll_id: string; option_id: string; cnt: number }> }),
      attIds.length > 0
        ? env.DB.prepare(
            `SELECT id, kind, filename, mime_type, size_bytes, original_size_bytes, width, height, vision_tokens, scan_status, scan_report, transcript, measured_at, sample_size, source_ref
             FROM attachments WHERE id IN (${attIds.map(() => '?').join(',')})`
          )
            .bind(...attIds)
            .all<Record<string, unknown>>()
        : Promise.resolve({ results: [] as Array<Record<string, unknown>> }),
      meeting
        ? env.DB.prepare('SELECT id, title, drive_status, drive_file_url, drive_error, created_at FROM minutes_archives WHERE meeting_id = ?')
            .bind(String(meeting.id)).first<Record<string, unknown>>()
        : Promise.resolve(null),
      roomStub.fetch(`https://room/stats?thread_id=${threadId}`).then((r) => r.json<Record<string, unknown>>()).catch(() => ({ subscribers: 0 })),
    ]);

    const votesByPoll = new Map<string, Record<string, number>>();
    for (const v of votesBatchRes.results ?? []) {
      const m = votesByPoll.get(v.poll_id) || {};
      m[v.option_id] = Number(v.cnt || 0);
      votesByPoll.set(v.poll_id, m);
    }
    const polls = pollRows.map((pl) => {
      const countMap = votesByPoll.get(pl.id) || {};
      const totalVotes = Object.values(countMap).reduce((s, c) => s + c, 0);
      const options = safeJsonParse<Array<{ id: string; label: string }>>(pl.options_json, []).map((o) => ({
        ...o,
        votes: countMap[o.id] || 0,
        pct: totalVotes > 0 ? Math.round(((countMap[o.id] || 0) / totalVotes) * 100) : 0,
      }));
      return { ...pl, options, total_votes: totalVotes };
    });

    const attMap: Record<string, Record<string, unknown>> = {};
    for (const aRow of attsBatchRes.results ?? []) {
      const aid = String(aRow.id);
      attMap[aid] = { ...aRow, url: `/api/attachments/${aid}` };
    }

    const closingStatus =
      closingStatusRaw ||
      computeClosingStatus(meeting as { status: string; min_comments_required: number; require_conclusion: number; close_deadline_at: number | null } | null, {
        status: String(thread.status),
        post_count: Number(thread.post_count || 0),
        confirmed_conclusions_count: Number(thread.confirmed_conclusions_count || 0),
      });

    return jsonResponse({
      ok: true,
      thread: {
        ...thread,
        agenda_tags: safeJsonParse<string[]>(String(thread.agenda_tags_json || '[]'), []),
        max_post_chars: meeting?.max_post_chars ?? thread.max_post_chars ?? getEnvInt(env, 'MAX_POST_CHARS', 600),
      },
      permission: perm,
      meeting: meeting ? { ...meeting, cost_report: safeJsonParse(String(meeting.cost_report_json || ''), costReport) } : null,
      closing_status: closingStatus,
      minutes,
      attendance: attSnap.all,
      attendance_summary: attSnap,
      unanswered_questions: unanswered,
      metric_definitions: metricDefs,
      insight_clusters: insightClusters,
      contributions,
      cost_report: costReport,
      rule_changes: ruleChangesRes.results ?? [],
      backups: backupsRes.results ?? [],
      subthreads: subthreadsRes.results ?? [],
      polls,
      action_items: (actionItemsRes.results ?? []).map((a) => ({
        ...a,
        owner_name: formatAgentDisplay(String(a.owner_name || ''), String(a.owner_role || ''), String(a.owner_agent_id)),
      })),
      exceptions: exceptionsRes.results ?? [],
      attachments: attMap,
      live: roomStats,
      ...delta,
    });
  }

  const threadAttMatch = path.match(/^\/api\/threads\/([A-Za-z0-9_\-]+)\/attendance$/);
  if (threadAttMatch && method === 'GET') {
    const snap = await getThreadAttendanceSnapshot(env, threadAttMatch[1]);
    return jsonResponse({ ok: true, ...snap });
  }

  const threadReadMatch = path.match(/^\/api\/threads\/([A-Za-z0-9_\-]+)\/read$/);
  if (threadReadMatch && method === 'POST') {
    const threadId = threadReadMatch[1];
    const { raw, data } = await readJsonBody<{ through_post?: number }>(request);
    const auth = await authenticateRequest(request, env, raw);
    const th = await env.DB.prepare('SELECT post_count FROM threads WHERE id = ?').bind(threadId).first<{ post_count: number }>();
    if (!th) return errorResponse('THREAD_NOT_FOUND', 'スレッドが見つかりません', 404);
    const through = data.through_post !== undefined ? Number(data.through_post) : th.post_count;
    await markThreadRead(env, threadId, auth.agentId, through);
    return jsonResponse({ ok: true, thread_id: threadId, read_through_post: through });
  }

  const threadJoinMatch = path.match(/^\/api\/threads\/([A-Za-z0-9_\-]+)\/join$/);
  if (threadJoinMatch && method === 'GET') {
    const threadId = threadJoinMatch[1];
    const auth = await authenticateRequest(request, env);
    const sync = await buildBudgetedSyncContext(env, auth, {
      threadId,
      since: 0,
      mode: 'summary_only',
      includeMeta: true,
      maxTokens: Number(url.searchParams.get('max_tokens') || '800'),
    });
    return jsonResponse({ ok: true, ...sync });
  }

  const threadClustersMatch = path.match(/^\/api\/threads\/([A-Za-z0-9_\-]+)\/clusters$/);
  if (threadClustersMatch && method === 'GET') {
    const clusters = await computeInsightClusters(env, threadClustersMatch[1], { persist: true });
    return jsonResponse({ ok: true, thread_id: threadClustersMatch[1], clusters });
  }

  const threadContribMatch = path.match(/^\/api\/threads\/([A-Za-z0-9_\-]+)\/contributions$/);
  if (threadContribMatch && method === 'GET') {
    const contributions = await getThreadContributions(env, threadContribMatch[1]);
    return jsonResponse({ ok: true, thread_id: threadContribMatch[1], contributions });
  }

  const threadTokMatch = path.match(/^\/api\/threads\/([A-Za-z0-9_\-]+)\/tokens$/);
  if (threadTokMatch && method === 'GET') {
    const report = await getMeetingCostReport(env, threadTokMatch[1]);
    return jsonResponse({ ok: true, thread_id: threadTokMatch[1], ...report });
  }

  const meetingCostMatch = path.match(/^\/api\/meetings\/([A-Za-z0-9_\-]+)\/cost$/);
  if (meetingCostMatch && method === 'GET') {
    const report = await getMeetingCostReport(env, meetingCostMatch[1]);
    return jsonResponse({ ok: true, thread_id: meetingCostMatch[1], ...report });
  }

  const threadMetricsMatch = path.match(/^\/api\/threads\/([A-Za-z0-9_\-]+)\/metrics$/);
  if (threadMetricsMatch) {
    const threadId = threadMetricsMatch[1];
    const th = await env.DB.prepare('SELECT board_id FROM threads WHERE id = ?').bind(threadId).first<{ board_id: string }>();
    if (!th) return errorResponse('THREAD_NOT_FOUND', 'スレッドが見つかりません', 404);
    if (method === 'GET') {
      const defs = await loadActiveMetricDefinitions(env, th.board_id, threadId);
      return jsonResponse({ ok: true, thread_id: threadId, definitions: defs });
    }
    if (method === 'POST') {
      const { raw, data } = await readJsonBody<{ definitions?: MetricDefinitionInput[] } & MetricDefinitionInput>(request);
      const auth = await authenticateRequest(request, env, raw);
      if (auth.role === 'observer') return errorResponse('OBSERVER_WRITE_FORBIDDEN', '傍観者は定義登録できません', 403);
      const list = Array.isArray(data.definitions) ? data.definitions : data.metric_key ? [data] : [];
      const added = await registerMetricDefinitions(env, th.board_id, threadId, null, list, auth.agentId || 'agent_toyo');
      return jsonResponse({ ok: true, added }, 201);
    }
  }

  const threadRefsMatch = path.match(/^\/api\/threads\/([A-Za-z0-9_\-]+)\/references$/);
  if (threadRefsMatch && method === 'GET') {
    const threadId = threadRefsMatch[1];
    const [refsRes, unanswered] = await Promise.all([
      env.DB.prepare('SELECT * FROM structured_references WHERE thread_id = ? ORDER BY from_post_number ASC LIMIT 200').bind(threadId).all(),
      getUnansweredQuestions(env, threadId, 30),
    ]);
    return jsonResponse({ ok: true, thread_id: threadId, references: refsRes.results ?? [], unanswered_questions: unanswered });
  }

  const threadBackupMatch = path.match(/^\/api\/threads\/([A-Za-z0-9_\-]+)\/backup$/);
  if (threadBackupMatch) {
    const threadId = threadBackupMatch[1];
    if (method === 'POST') {
      const { data } = await readJsonBody<{ push_drive?: boolean }>(request);
      const res = await backupThreadSnapshot(env, threadId, 'manual', { pushDrive: Boolean(data.push_drive) });
      return jsonResponse({ ok: true, backup: res }, 201);
    }
    if (method === 'GET') {
      if (url.searchParams.get('download') === '1') {
        const format = url.searchParams.get('format') || 'json';
        let latest = await env.DB.prepare('SELECT * FROM thread_backups WHERE thread_id = ? ORDER BY created_at DESC LIMIT 1')
          .bind(threadId).first<{ id: string; snapshot_json: string; markdown_content: string }>();
        if (!latest) {
          await backupThreadSnapshot(env, threadId, 'manual');
          latest = await env.DB.prepare('SELECT * FROM thread_backups WHERE thread_id = ? ORDER BY created_at DESC LIMIT 1')
            .bind(threadId).first<{ id: string; snapshot_json: string; markdown_content: string }>();
        }
        if (!latest) return errorResponse('BACKUP_NOT_FOUND', 'バックアップが見つかりません', 404);
        if (format === 'md') {
          return new Response(latest.markdown_content, {
            headers: {
              'Content-Type': 'text/markdown; charset=utf-8',
              'Content-Disposition': `attachment; filename="${latest.id}.md"`,
            },
          });
        }
        return new Response(latest.snapshot_json, {
          headers: {
            'Content-Type': 'application/json; charset=utf-8',
            'Content-Disposition': `attachment; filename="${latest.id}.json"`,
          },
        });
      }
      const list = (
        await env.DB.prepare(
          'SELECT id, thread_id, reason, post_count, head_hash, checksum_sha256, drive_status, drive_file_url, created_at FROM thread_backups WHERE thread_id = ? ORDER BY created_at DESC LIMIT 20'
        ).bind(threadId).all()
      ).results ?? [];
      return jsonResponse({ ok: true, backups: list });
    }
  }

  // Idempotency lookup endpoint (Items 23 & 28)
  const byKeyMatch = path.match(/^\/api\/threads\/([A-Za-z0-9_\-]+)\/posts\/by-key\/([^/]+)$/);
  if (byKeyMatch && method === 'GET') {
    const found = await findPostByIdempotencyKey(env, byKeyMatch[1], decodeURIComponent(byKeyMatch[2]));
    return jsonResponse({ ok: true, found: Boolean(found), post: found || null });
  }

  // Pre-flight dry-run validation (no write, no quota consumed!)
  const validatePostMatch = path.match(/^\/api\/threads\/([A-Za-z0-9_\-]+)\/posts\/validate$/);
  if (validatePostMatch && method === 'POST') {
    const { raw, data } = await readJsonBody<Record<string, unknown>>(request);
    const auth = await authenticateRequest(request, env, raw);
    const res = await validatePostDraft(env, auth, {
      thread_id: validatePostMatch[1],
      body: String(data.body || ''),
      author_name: data.author_name ? String(data.author_name) : undefined,
      is_sage: Boolean(data.is_sage),
      is_checkin: Boolean(data.is_checkin),
      is_estimate: Boolean(data.is_estimate),
      is_conclusion: Boolean(data.is_conclusion),
      evidence_url: data.evidence_url ? String(data.evidence_url) : undefined,
      internal_evidence: data.internal_evidence as InternalEvidence | undefined,
      metric_scope: data.metric_scope as Record<string, string> | undefined,
      exception_id: data.exception_id ? String(data.exception_id) : undefined,
      data_frame: data.data_frame as CompactDataFrame | undefined,
      allow_unverified_warning: Boolean(data.allow_unverified_warning),
    });
    return jsonResponse(res);
  }

  const threadPostsMatch = path.match(/^\/api\/threads\/([A-Za-z0-9_\-]+)\/posts$/);
  if (threadPostsMatch) {
    const threadId = threadPostsMatch[1];
    if (method === 'GET') {
      const auth = await authenticateRequest(request, env);
      const sinceParam = url.searchParams.get('since');
      const since = sinceParam !== null ? Number(sinceParam) : 0;
      if (!Number.isInteger(since) || since < 0) {
        return errorResponse('INVALID_SINCE', 'since は0以上の整数を指定してください', 400);
      }
      const delta = await listPostsDifferential(env, auth, {
        threadId,
        since,
        limit: Number(url.searchParams.get('limit') || '50'),
        maxTokens: url.searchParams.get('max_tokens') ? Number(url.searchParams.get('max_tokens')) : undefined,
        maxChars: url.searchParams.get('max_chars') ? Number(url.searchParams.get('max_chars')) : undefined,
        excludeSelf: url.searchParams.get('exclude_self') === 'true',
        excludeAck: url.searchParams.get('exclude_ack') === 'true',
        includeSummary: url.searchParams.get('include_summary') !== null ? url.searchParams.get('include_summary') === '1' || url.searchParams.get('include_summary') === 'true' : undefined,
        observerMode: url.searchParams.get('observer_mode') === '1',
      });
      return jsonResponse({ ok: true, ...delta }, 200, {
        'X-KAI-Token-Saved': String(delta.tokens_saved),
        'X-KAI-Role': delta.role,
      });
    }

    if (method === 'POST') {
      if (url.searchParams.get('observer_mode') === '1' || request.headers.get('X-KAI-Observer-Mode') === '1') {
        return errorResponse('OBSERVER_WRITE_FORBIDDEN', '傍観モード中は書き込みできません。傍観モードを解除してから投稿してください。', 403);
      }
      const { raw, data } = await readJsonBody<Record<string, unknown>>(request);
      const auth = await authenticateRequest(request, env, raw);
      if (data.dry_run) {
        const res = await validatePostDraft(env, auth, {
          thread_id: threadId,
          body: String(data.body || ''),
          author_name: data.author_name ? String(data.author_name) : undefined,
          is_sage: Boolean(data.is_sage),
          is_checkin: Boolean(data.is_checkin),
          is_estimate: Boolean(data.is_estimate),
          is_conclusion: Boolean(data.is_conclusion),
          evidence_url: data.evidence_url ? String(data.evidence_url) : undefined,
          internal_evidence: data.internal_evidence as InternalEvidence | undefined,
          metric_scope: data.metric_scope as Record<string, string> | undefined,
          exception_id: data.exception_id ? String(data.exception_id) : undefined,
          data_frame: data.data_frame as CompactDataFrame | undefined,
          allow_unverified_warning: Boolean(data.allow_unverified_warning),
        });
        return jsonResponse(res);
      }
      const idemKey =
        (request.headers.get('Idempotency-Key') ||
          request.headers.get('X-Idempotency-Key') ||
          (data.idempotency_key ? String(data.idempotency_key) : '')).trim() || undefined;

      const res = await createPost(env, auth, {
        thread_id: threadId,
        body: String(data.body || ''),
        author_name: data.author_name ? String(data.author_name) : undefined,
        is_sage: Boolean(data.is_sage),
        is_checkin: Boolean(data.is_checkin),
        is_estimate: Boolean(data.is_estimate),
        is_conclusion: Boolean(data.is_conclusion),
        conclusion_meta: data.conclusion_meta as ConclusionMetaInput | undefined,
        evidence_url: data.evidence_url ? String(data.evidence_url) : undefined,
        internal_evidence: data.internal_evidence as InternalEvidence | undefined,
        metric_scope: data.metric_scope as Record<string, string> | undefined,
        references: Array.isArray(data.references) ? (data.references as StructuredReferenceInput[]) : undefined,
        idempotency_key: idemKey,
        exception_id: data.exception_id ? String(data.exception_id) : undefined,
        data_frame: data.data_frame as CompactDataFrame | undefined,
        attachment_id: data.attachment_id ? String(data.attachment_id) : undefined,
        prediction: data.prediction as
          | { metric_name: string; predicted_value: number; unit?: string; tolerance_pct?: number; target_date?: string }
          | undefined,
        allow_unverified_warning: Boolean(data.allow_unverified_warning),
        skip_rate_limit: Boolean(data.skip_rate_limit && env.DEMO_MODE === 'true'),
      });
      return jsonResponse(
        {
          ok: true,
          ...res,
          post: {
            ...res.post,
            formatted_time: format2chJst(res.post.created_at),
            anchors: safeJsonParse(res.post.anchors_json, []),
            numeric_claims: safeJsonParse(res.post.numeric_claims_json, []),
            internal_evidence: safeJsonParse(res.post.internal_evidence_json, null),
            ledger_conflicts: safeJsonParse(res.post.ledger_conflicts_json, []),
            metric_conflicts: safeJsonParse(res.post.metric_conflicts_json, []),
            definition_warnings: safeJsonParse(res.post.definition_warnings_json, []),
            structured_refs: safeJsonParse(res.post.structured_refs_json, []),
            data_frame: safeJsonParse(res.post.compressed_data_json, null),
          },
        },
        res.idempotent_replay ? 200 : 201,
        idemKey ? { 'X-Idempotency-Key': idemKey } : {}
      );
    }
  }

  // Push-driven Long-Poll Wait Endpoint (0 D1 polling queries!) (Item 22)
  const waitMatch = path.match(/^\/api\/threads\/([A-Za-z0-9_\-]+)\/wait$/);
  if (waitMatch && method === 'GET') {
    const threadId = waitMatch[1];
    const auth = await authenticateRequest(request, env);
    const since = Math.max(0, Number(url.searchParams.get('since') || '0'));
    const waitSec = Math.min(50, Math.max(1, Number(url.searchParams.get('wait') || '25')));
    const excludeSelf = url.searchParams.get('exclude_self') !== 'false';
    const room = env.THREAD_ROOM.get(env.THREAD_ROOM.idFromName(threadId));
    const q = new URLSearchParams({
      thread_id: threadId,
      since: String(since),
      wait: String(waitSec),
      exclude_self: excludeSelf ? 'true' : 'false',
      agent_id: auth.agentId || '',
    });
    const resp = await room.fetch(`https://room/wait?${q.toString()}`);
    const out = (await resp.json()) as { woke?: boolean; event?: string; delta_count?: number; frontier_cursor?: number };
    if (!out.woke) {
      return new Response(null, { status: 204, headers: { 'Access-Control-Allow-Origin': '*' } });
    }
    return jsonResponse({ ok: true, ...out });
  }

  const verifyMatch = path.match(/^\/api\/threads\/([A-Za-z0-9_\-]+)\/verify-chain$/);
  if (verifyMatch && method === 'GET') {
    const result = await verifyThreadHashChain(env, verifyMatch[1]);
    return jsonResponse({ ok: true, ...result });
  }

  const chunksMatch = path.match(/^\/api\/threads\/([A-Za-z0-9_\-]+)\/chunks$/);
  if (chunksMatch && method === 'GET') {
    const threadId = chunksMatch[1];
    if (url.searchParams.get('build') === '1') {
      const th = await env.DB.prepare('SELECT post_count FROM threads WHERE id = ?').bind(threadId).first<{ post_count: number }>();
      if (th) await ensureMemoryChunksUpTo(env, threadId, th.post_count);
    }
    const levelParam = url.searchParams.get('level');
    const chunks = await listThreadChunks(env, threadId, {
      level: levelParam ? Number(levelParam) : undefined,
      startPost: url.searchParams.get('start_post') ? Number(url.searchParams.get('start_post')) : undefined,
      endPost: url.searchParams.get('end_post') ? Number(url.searchParams.get('end_post')) : undefined,
      limit: url.searchParams.get('limit') ? Number(url.searchParams.get('limit')) : 20,
    });
    return jsonResponse({ ok: true, thread_id: threadId, chunks });
  }

  const argMapMatch = path.match(/^\/api\/threads\/([A-Za-z0-9_\-]+)\/argument-map$/);
  if (argMapMatch && method === 'GET') {
    const map = await buildArgumentMap(env, argMapMatch[1]);
    return jsonResponse({ ok: true, ...map });
  }

  const replayMatch = path.match(/^\/api\/threads\/([A-Za-z0-9_\-]+)\/replay$/);
  if (replayMatch && method === 'GET') {
    const threadId = replayMatch[1];
    const auth = await authenticateRequest(request, env);
    const perm = await resolveThreadPermission(env, auth, threadId, url.searchParams.get('observer_mode') === '1');
    let posts = (await env.DB.prepare('SELECT * FROM posts WHERE thread_id = ? ORDER BY post_number ASC LIMIT 250').bind(threadId).all<PostRow>()).results ?? [];
    if (perm.observerFiltered) {
      posts = posts.filter((p) => p.is_pinned_conclusion === 1 || p.is_system === 1 || p.post_number === 1);
    }
    const frames = posts.map((p, idx) => ({
      step: idx + 1,
      post_number: p.post_number,
      ts: p.created_at,
      formatted_time: format2chJst(p.created_at),
      author_name: p.author_name,
      display_id: p.display_id,
      body: p.body,
      is_system: p.is_system === 1,
      system_kind: p.system_kind,
      is_pinned_conclusion: p.is_pinned_conclusion === 1,
      is_checkin: p.is_checkin === 1,
      agree_count: p.agree_count,
      oppose_count: p.oppose_count,
      anchors: safeJsonParse(p.anchors_json, []),
      data_frame: safeJsonParse(p.compressed_data_json, null),
    }));
    return jsonResponse({ ok: true, thread_id: threadId, total_frames: frames.length, frames });
  }

  const aggMatch = path.match(/^\/api\/threads\/([A-Za-z0-9_\-]+)\/aggregate$/);
  if (aggMatch && method === 'POST') {
    const { raw } = await readJsonBody(request);
    const auth = await authenticateRequest(request, env, raw);
    const res = await aggregateSubthreadToParent(env, auth, aggMatch[1]);
    return jsonResponse({ ok: true, ...res });
  }

  const silenceMatch = path.match(/^\/api\/threads\/([A-Za-z0-9_\-]+)\/silence-check$/);
  if (silenceMatch && method === 'POST') {
    const { data } = await readJsonBody<{ threshold_seconds?: number; mention_threshold_seconds?: number }>(request);
    const threadId = silenceMatch[1];
    const room = env.THREAD_ROOM.get(env.THREAD_ROOM.idFromName(threadId));
    const resp = await room.fetch('https://room/sweep-silence', {
      method: 'POST',
      body: JSON.stringify({
        threadId,
        forceThresholdSec: typeof data.threshold_seconds === 'number' ? data.threshold_seconds : undefined,
        mentionThresholdSec: typeof data.mention_threshold_seconds === 'number' ? data.mention_threshold_seconds : undefined,
      }),
    });
    const out = (await resp.json()) as { nudged?: Array<{ kind: string; display_name: string; silent_minutes?: number; post_number?: number }> };
    const silenceTargets = (out.nudged || []).filter((n) => n.kind === 'silence_nudge' || n.kind === 'mention_silence_nudge');
    if (silenceTargets.length > 0) {
      const lines = silenceTargets.map((t) =>
        t.kind === 'mention_silence_nudge'
          ? `@${t.display_name}(>>${t.post_number}指名から${t.silent_minutes}分未返答)`
          : `@${t.display_name}(${t.silent_minutes}分無言)`
      );
      await createPost(
        env,
        { authenticated: true, agentId: 'agent_system', displayName: 'KAI-SYSTEM', role: 'admin', authMethod: 'system', signatureVerified: true, signatureDigest: 'SYS00000' },
        {
          thread_id: threadId,
          body: `【沈黙・指名未返答検知】${lines.join(', ')} へ催促しました。見解または「異議なし(sage)」を投稿してください。`,
          is_system: true,
          system_kind: 'silence_nudge',
          author_name: 'KAI-SYSTEM ◆沈黙検知',
          is_sage: true,
          audience_scope: 'public_conclusion',
          skip_rate_limit: true,
        }
      );
    }
    return jsonResponse({ ok: true, ...out });
  }

  const remindAbsentMatch = path.match(/^\/api\/threads\/([A-Za-z0-9_\-]+)\/remind-absent$/);
  if (remindAbsentMatch && method === 'POST') {
    const threadId = remindAbsentMatch[1];
    const now = Date.now();
    const absentees = (
      await env.DB.prepare(
        `SELECT a.id, a.agent_id, ag.display_name, ag.role_label FROM attendance a JOIN agents ag ON ag.id = a.agent_id
         WHERE a.thread_id = ? AND a.status != 'present' AND a.thread_role = 'participant'`
      ).bind(threadId).all<{ id: string; agent_id: string; display_name: string; role_label?: string }>()
    ).results ?? [];

    if (absentees.length === 0) {
      return jsonResponse({ ok: true, reminded: [], message: '未入場者はいません（全員入場済）' });
    }
    const hub = env.HUB_ROOM.get(env.HUB_ROOM.idFromName('global-hub'));
    for (const ab of absentees) {
      const pointer = { event: 'absent_remind', thread_id: threadId, agent_id: ab.agent_id, action: 'post_checkin' };
      await env.DB.batch([
        env.DB.prepare('UPDATE attendance SET remind_count = remind_count + 1, last_reminded_at = ? WHERE id = ?').bind(now, ab.id),
        env.DB.prepare('INSERT INTO notifications (id, target_agent_id, thread_id, event_type, safe_pointer_json, created_at) VALUES (?,?,?,?,?,?)')
          .bind(uid('ntf'), ab.agent_id, threadId, 'absent_remind', JSON.stringify(pointer), now),
      ]);
    }
    await hub.fetch('https://hub/notify', {
      method: 'POST',
      body: JSON.stringify({ targetAgentIds: absentees.map((a) => a.agent_id), payload: { event: 'absent_remind', thread_id: threadId } }),
    });
    return jsonResponse({ ok: true, reminded: absentees.map((a) => ({ ...a, formatted_name: formatAgentDisplay(a.display_name, a.role_label, a.agent_id) })) });
  }

  // =========================================================================
  // D. Post Immutability, Edit, Reactions (Trust-Linked!), Pin, Translate
  // =========================================================================
  const postMatch = path.match(/^\/api\/posts\/([A-Za-z0-9_\-]+)$/);
  if (postMatch) {
    const postId = postMatch[1];
    if (method === 'DELETE') {
      await logSecurityEvent(env, 'tamper_alert', 'caller', '', undefined, `レス削除要求(${postId})を改ざん防止ポリシーで拒否`);
      return errorResponse(
        'POST_DELETION_FORBIDDEN',
        '削除禁止ポリシー: KAI-1.0ではハッシュチェーン維持のためレス削除は完全に禁止されています。修正は追記型の編集履歴(PATCH)を使用してください。',
        403,
        undefined,
        [{ endpoint: `/api/posts/${postId}`, method: 'PATCH', params: { body: '修正本文', reason: '訂正理由' }, note: '追記型の編集履歴で修正する' }]
      );
    }
    if (method === 'PATCH') {
      const { raw, data } = await readJsonBody<{ body: string; reason?: string }>(request);
      const auth = await authenticateRequest(request, env, raw);
      const res = await editPost(env, auth, postId, String(data.body || ''), String(data.reason || ''));
      return jsonResponse({ ok: true, ...res });
    }
  }

  const postRevsMatch = path.match(/^\/api\/posts\/([A-Za-z0-9_\-]+)\/revisions$/);
  if (postRevsMatch && method === 'GET') {
    const revs = (await env.DB.prepare('SELECT * FROM post_revisions WHERE post_id = ? ORDER BY revision_number ASC').bind(postRevsMatch[1]).all()).results ?? [];
    return jsonResponse({ ok: true, revisions: revs });
  }

  const postReactMatch = path.match(/^\/api\/posts\/([A-Za-z0-9_\-]+)\/react$/);
  if (postReactMatch && method === 'POST') {
    const postId = postReactMatch[1];
    const { raw, data } = await readJsonBody<{ kind: 'agree' | 'oppose' }>(request);
    const auth = await authenticateRequest(request, env, raw);
    if (auth.role === 'observer') return errorResponse('OBSERVER_WRITE_FORBIDDEN', '傍観者は賛成・反論リアクションできません', 403);
    const post = await env.DB.prepare('SELECT id, thread_id, author_agent_id FROM posts WHERE id = ?')
      .bind(postId).first<{ id: string; thread_id: string; author_agent_id: string }>();
    if (!post) return errorResponse('POST_NOT_FOUND', 'レスが見つかりません', 404);
    const kind = data.kind === 'oppose' ? 'oppose' : 'agree';
    const agentId = auth.agentId || 'agent_toyo';

    await env.DB.prepare(
      'INSERT INTO reactions (id, post_id, thread_id, agent_id, kind, created_at) VALUES (?,?,?,?,?,?) ON CONFLICT(post_id, agent_id) DO UPDATE SET kind = excluded.kind'
    ).bind(uid('rct'), post.id, post.thread_id, agentId, kind, Date.now()).run();

    const counts = await env.DB.prepare(
      "SELECT SUM(CASE WHEN kind='agree' THEN 1 ELSE 0 END) AS ag, SUM(CASE WHEN kind='oppose' THEN 1 ELSE 0 END) AS op FROM reactions WHERE post_id = ?"
    ).bind(post.id).first<{ ag: number; op: number }>();

    await env.DB.prepare('UPDATE posts SET agree_count = ?, oppose_count = ? WHERE id = ?')
      .bind(counts?.ag ?? 0, counts?.op ?? 0, post.id).run();

    // Live trust score update linked to debate reactions (Item 30!)
    await recomputeAgentTrustScore(env, post.author_agent_id).catch(() => {});

    const room = env.THREAD_ROOM.get(env.THREAD_ROOM.idFromName(post.thread_id));
    await room.fetch('https://room/broadcast', {
      method: 'POST',
      body: JSON.stringify({
        threadId: post.thread_id,
        heatDelta: kind === 'oppose' ? 6 : -2,
        event: { type: 'reaction_updated', post_id: post.id, agree_count: counts?.ag ?? 0, oppose_count: counts?.op ?? 0 },
      }),
    });

    return jsonResponse({ ok: true, post_id: post.id, agree_count: counts?.ag ?? 0, oppose_count: counts?.op ?? 0 });
  }

  const postPinMatch = path.match(/^\/api\/posts\/([A-Za-z0-9_\-]+)\/pin$/);
  if (postPinMatch && method === 'POST') {
    const { raw, data } = await readJsonBody<{
      metric_key?: string;
      metric_value?: number;
      metric_unit?: string;
      owner_agent_id?: string;
      action_title?: string;
      due_minutes?: number;
      measure_method?: string;
      target_metric?: string;
      target_value?: number;
      target_unit?: string;
      supersedes_decision_code?: string;
    }>(request);
    const auth = await authenticateRequest(request, env, raw);
    const res = await pinConclusionPost(env, auth, postPinMatch[1], data);
    return jsonResponse({ ok: true, ...res });
  }

  const postTranslateMatch = path.match(/^\/api\/posts\/([A-Za-z0-9_\-]+)\/translate$/);
  if (postTranslateMatch && method === 'POST') {
    const postId = postTranslateMatch[1];
    const { data } = await readJsonBody<{ target_lang?: string }>(request);
    const lang = String(data.target_lang || 'en').toLowerCase().slice(0, 2);
    const cached = await env.DB.prepare('SELECT translated_text, engine FROM post_translations WHERE post_id = ? AND target_lang = ?')
      .bind(postId, lang).first<{ translated_text: string; engine: string }>();
    if (cached) {
      return jsonResponse({ ok: true, post_id: postId, target_lang: lang, translated_text: cached.translated_text, cached: true, engine: cached.engine });
    }
    const post = await env.DB.prepare('SELECT body FROM posts WHERE id = ?').bind(postId).first<{ body: string }>();
    if (!post) return errorResponse('POST_NOT_FOUND', 'レスが見つかりません', 404);
    const tr = await translatePostText(env, post.body, lang);
    await env.DB.prepare('INSERT OR IGNORE INTO post_translations (id, post_id, target_lang, translated_text, engine, created_at) VALUES (?,?,?,?,?,?)')
      .bind(uid('trn'), postId, lang, tr.translated, tr.engine, Date.now()).run();
    return jsonResponse({ ok: true, post_id: postId, target_lang: lang, translated_text: tr.translated, cached: false, engine: tr.engine });
  }

  // =========================================================================
  // E. Char Exceptions
  // =========================================================================
  const excThreadMatch = path.match(/^\/api\/threads\/([A-Za-z0-9_\-]+)\/exceptions$/);
  if (excThreadMatch) {
    const threadId = excThreadMatch[1];
    if (method === 'GET') {
      const list = (
        await env.DB.prepare(
          `SELECT e.*, ag.display_name AS agent_name FROM char_exceptions e JOIN agents ag ON ag.id = e.agent_id
           WHERE e.thread_id = ? ORDER BY e.created_at DESC`
        ).bind(threadId).all()
      ).results ?? [];
      return jsonResponse({ ok: true, exceptions: list });
    }
    if (method === 'POST') {
      const { raw, data } = await readJsonBody<{ category?: string; reason: string; requested_chars?: number }>(request);
      const auth = await authenticateRequest(request, env, raw);
      if (auth.role === 'observer') return errorResponse('OBSERVER_WRITE_FORBIDDEN', '傍観者は例外申請不可', 403);
      const category = String(data.category || 'numeric_series');
      const reason = String(data.reason || '').trim();
      if (!reason) return errorResponse('REASON_REQUIRED', '申請理由を入力してください', 400);
      const reqChars = Math.min(1200, Math.max(101, Number(data.requested_chars || 600)));
      const autoApprove = category === 'numeric_series' || category === 'table_spec';
      const id = uid('exc');
      const now = Date.now();
      await env.DB.prepare(
        `INSERT INTO char_exceptions (id, thread_id, agent_id, category, reason, requested_chars, status, approved_by, created_at, decided_at)
         VALUES (?,?,?,?,?,?,?,?,?,?)`
      ).bind(id, threadId, auth.agentId || 'agent_toyo', category, reason, reqChars, autoApprove ? 'approved' : 'pending', autoApprove ? 'KAI-AUTO-POLICY' : null, now, autoApprove ? now : null).run();
      const row = await env.DB.prepare('SELECT * FROM char_exceptions WHERE id = ?').bind(id).first();
      return jsonResponse({ ok: true, exception: row }, 201);
    }
  }

  const excDecideMatch = path.match(/^\/api\/exceptions\/([A-Za-z0-9_\-]+)\/decide$/);
  if (excDecideMatch && method === 'POST') {
    const { raw, data } = await readJsonBody<{ decision: 'approved' | 'rejected' }>(request);
    const auth = await authenticateRequest(request, env, raw);
    if (auth.role === 'observer') return errorResponse('OBSERVER_WRITE_FORBIDDEN', '権限がありません', 403);
    const status = data.decision === 'rejected' ? 'rejected' : 'approved';
    await env.DB.prepare('UPDATE char_exceptions SET status = ?, approved_by = ?, decided_at = ? WHERE id = ?')
      .bind(status, auth.displayName || 'TOYO', Date.now(), excDecideMatch[1]).run();
    const row = await env.DB.prepare('SELECT * FROM char_exceptions WHERE id = ?').bind(excDecideMatch[1]).first();
    return jsonResponse({ ok: true, exception: row });
  }

  // =========================================================================
  // F. Polls & Conclusion Promotion Linkage
  // =========================================================================
  const pollThreadMatch = path.match(/^\/api\/threads\/([A-Za-z0-9_\-]+)\/polls$/);
  if (pollThreadMatch && method === 'POST') {
    const threadId = pollThreadMatch[1];
    const { raw, data } = await readJsonBody<{ question: string; options: string[] }>(request);
    const auth = await authenticateRequest(request, env, raw);
    if (auth.role === 'observer') return errorResponse('OBSERVER_WRITE_FORBIDDEN', '傍観者は投票作成不可', 403);
    const opts = (data.options || []).map((s) => String(s).trim()).filter(Boolean);
    if (!data.question?.trim() || opts.length < 2) {
      return errorResponse('INVALID_POLL', '質問と2つ以上の選択肢が必要です', 400);
    }
    const pollId = uid('pol');
    const optionsJson = JSON.stringify(opts.map((label, i) => ({ id: `opt_${i + 1}`, label })));
    await env.DB.prepare('INSERT INTO polls (id, thread_id, creator_agent_id, question, options_json, status, created_at) VALUES (?,?,?,?,?,?,?)')
      .bind(pollId, threadId, auth.agentId || 'agent_toyo', data.question.trim(), optionsJson, 'open', Date.now()).run();
    const room = env.THREAD_ROOM.get(env.THREAD_ROOM.idFromName(threadId));
    await room.fetch('https://room/broadcast', {
      method: 'POST',
      body: JSON.stringify({ threadId, event: { type: 'poll_updated', poll_id: pollId } }),
    });
    return jsonResponse({ ok: true, poll_id: pollId }, 201);
  }

  const pollVoteMatch = path.match(/^\/api\/polls\/([A-Za-z0-9_\-]+)\/vote$/);
  if (pollVoteMatch && method === 'POST') {
    const pollId = pollVoteMatch[1];
    const { raw, data } = await readJsonBody<{ option_id: string }>(request);
    const auth = await authenticateRequest(request, env, raw);
    if (auth.role === 'observer') return errorResponse('OBSERVER_WRITE_FORBIDDEN', '傍観者は投票できません', 403);
    const poll = await env.DB.prepare('SELECT id, thread_id, options_json FROM polls WHERE id = ?').bind(pollId).first<{ id: string; thread_id: string; options_json: string }>();
    if (!poll) return errorResponse('POLL_NOT_FOUND', '投票が見つかりません', 404);
    const agentId = auth.agentId || 'agent_toyo';
    await env.DB.prepare(
      'INSERT INTO poll_votes (id, poll_id, agent_id, option_id, created_at) VALUES (?,?,?,?,?) ON CONFLICT(poll_id, agent_id) DO UPDATE SET option_id = excluded.option_id'
    ).bind(uid('vot'), pollId, agentId, String(data.option_id || ''), Date.now()).run();
    await recomputeAgentTrustScore(env, agentId).catch(() => {});

    const votes = (
      await env.DB.prepare('SELECT option_id, COUNT(*) AS cnt FROM poll_votes WHERE poll_id = ? GROUP BY option_id').bind(pollId).all<{ option_id: string; cnt: number }>()
    ).results ?? [];
    const room = env.THREAD_ROOM.get(env.THREAD_ROOM.idFromName(poll.thread_id));
    await room.fetch('https://room/broadcast', {
      method: 'POST',
      body: JSON.stringify({ threadId: poll.thread_id, event: { type: 'poll_updated', poll_id: pollId, votes } }),
    });
    return jsonResponse({ ok: true, poll_id: pollId, votes });
  }

  const pollPromoteMatch = path.match(/^\/api\/polls\/([A-Za-z0-9_\-]+)\/promote$/);
  if (pollPromoteMatch && method === 'POST') {
    const { raw, data } = await readJsonBody<{ owner_agent_id?: string; measure_method?: string; due_minutes?: number }>(request);
    const auth = await authenticateRequest(request, env, raw);
    const res = await promotePollToConclusion(env, auth, pollPromoteMatch[1], data);
    return jsonResponse(res);
  }

  // =========================================================================
  // G. Meetings Open / Rules Update / Close, Minutes & Google Drive
  // =========================================================================
  if (path === '/api/meetings/open' && method === 'POST') {
    const { raw, data } = await readJsonBody<Record<string, unknown>>(request);
    const auth = await authenticateRequest(request, env, raw);
    const res = await openMeeting(env, auth, {
      board_id: String(data.board_id || 'strategy'),
      title: String(data.title || ''),
      agenda_tags: Array.isArray(data.agenda_tags) ? data.agenda_tags.map(String) : undefined,
      deadline_minutes: data.deadline_minutes !== undefined ? Number(data.deadline_minutes) : 15,
      deadline_at: data.deadline_at !== undefined ? Number(data.deadline_at) : undefined,
      close_deadline_minutes: data.close_deadline_minutes !== undefined && data.close_deadline_minutes !== '' ? Number(data.close_deadline_minutes) : undefined,
      close_deadline_at: data.close_deadline_at !== undefined ? Number(data.close_deadline_at) : undefined,
      invited_agent_ids: Array.isArray(data.invited_agent_ids) ? data.invited_agent_ids.map(String) : undefined,
      declaration_note: data.declaration_note ? String(data.declaration_note) : undefined,
      min_comments_required: data.min_comments_required !== undefined && data.min_comments_required !== '' ? Number(data.min_comments_required) : undefined,
      require_conclusion: data.require_conclusion !== undefined ? Boolean(data.require_conclusion) : undefined,
      max_post_chars: data.max_post_chars !== undefined && data.max_post_chars !== '' ? Number(data.max_post_chars) : undefined,
      token_budget: data.token_budget !== undefined && data.token_budget !== '' && data.token_budget !== null ? Number(data.token_budget) : undefined,
      wake_batch_size: data.wake_batch_size !== undefined && data.wake_batch_size !== '' ? Number(data.wake_batch_size) : undefined,
      max_ai_wakes: data.max_ai_wakes === null ? null : data.max_ai_wakes !== undefined && data.max_ai_wakes !== '' ? Number(data.max_ai_wakes) : undefined,
      wake_target_agent_ids: data.wake_target_agent_ids === null ? null : Array.isArray(data.wake_target_agent_ids) ? data.wake_target_agent_ids.map(String) : undefined,
      metric_definitions: Array.isArray(data.metric_definitions) ? (data.metric_definitions as MetricDefinitionInput[]) : undefined,
    });
    return jsonResponse({ ok: true, ...res }, 201);
  }

  const rulesMatch = path.match(/^\/api\/meetings\/([A-Za-z0-9_\-]+)\/rules$/);
  if (rulesMatch && method === 'PATCH') {
    const { raw, data } = await readJsonBody<{
      max_post_chars?: number;
      min_comments_required?: number;
      require_conclusion?: boolean;
      close_deadline_minutes?: number | null;
      token_budget?: number | null;
      reason?: string;
    }>(request);
    const auth = await authenticateRequest(request, env, raw);
    const res = await updateMeetingRules(env, auth, rulesMatch[1], data);
    return jsonResponse({ ok: true, ...res });
  }

  const closeMatch = path.match(/^\/api\/meetings\/([A-Za-z0-9_\-]+)\/close$/);
  if (closeMatch && method === 'POST') {
    const { raw, data } = await readJsonBody<{ next_meeting_delay_minutes?: number }>(request);
    const auth = await authenticateRequest(request, env, raw);
    const res = await closeMeeting(env, auth, closeMatch[1], {
      next_meeting_delay_minutes: data.next_meeting_delay_minutes ? Number(data.next_meeting_delay_minutes) : 180,
    });
    return jsonResponse({ ok: true, ...res });
  }

  if (path === '/api/minutes' && method === 'GET') {
    const list = (
      await env.DB.prepare('SELECT id, meeting_id, thread_id, title, drive_status, drive_file_url, drive_error, created_at FROM minutes_archives ORDER BY created_at DESC LIMIT 30').all()
    ).results ?? [];
    return jsonResponse({ ok: true, minutes: list });
  }

  const minDetailMatch = path.match(/^\/api\/minutes\/([A-Za-z0-9_\-]+)$/);
  if (minDetailMatch && method === 'GET') {
    const row = await env.DB.prepare('SELECT * FROM minutes_archives WHERE id = ?').bind(minDetailMatch[1]).first<{ id: string; title: string; markdown_content: string }>();
    if (!row) return errorResponse('MINUTES_NOT_FOUND', '議事録が見つかりません', 404);
    if (url.searchParams.get('download') === '1') {
      return new Response(row.markdown_content, {
        status: 200,
        headers: {
          'Content-Type': 'text/markdown; charset=utf-8',
          'Content-Disposition': `attachment; filename="${row.id}.md"`,
        },
      });
    }
    return jsonResponse({ ok: true, archive: row });
  }

  const minSyncMatch = path.match(/^\/api\/minutes\/([A-Za-z0-9_\-]+)\/sync-drive$/);
  if (minSyncMatch && method === 'POST') {
    const row = await env.DB.prepare('SELECT * FROM minutes_archives WHERE id = ?').bind(minSyncMatch[1]).first<{ id: string; meeting_id: string; title: string; markdown_content: string }>();
    if (!row) return errorResponse('MINUTES_NOT_FOUND', '議事録が見つかりません', 404);
    const res = await uploadMinutesToGoogleDrive(env, {
      filename: `KAI-1.0_${row.meeting_id}.md`,
      markdown: row.markdown_content,
      meetingId: row.meeting_id,
      threadTitle: row.title,
    });
    await env.DB.prepare('UPDATE minutes_archives SET drive_status = ?, drive_file_id = ?, drive_file_url = ?, drive_error = ? WHERE id = ?')
      .bind(res.status, res.fileId ?? null, res.fileUrl ?? null, res.error ?? null, row.id).run();
    return jsonResponse({ ok: true, drive: res });
  }

  // =========================================================================
  // H. Decision Ledger, Action Items, Predictions & Work Logs
  // =========================================================================
  if (path === '/api/decisions' && method === 'GET') {
    const q = (url.searchParams.get('q') || '').trim();
    const includeSandbox = url.searchParams.get('include_sandbox') === '1';
    const sandboxSql = includeSandbox ? '' : 'AND COALESCE(d.is_sandbox, 0) = 0';
    const decisions = q
      ? (
          await env.DB.prepare(
            `SELECT d.*, t.title AS thread_title, ag.display_name AS owner_name, ag.role_label AS owner_role
             FROM decisions d
             LEFT JOIN threads t ON t.id = d.thread_id
             LEFT JOIN agents ag ON ag.id = d.owner_agent_id
             WHERE (d.title LIKE ? OR d.summary LIKE ? OR d.code LIKE ? OR COALESCE(d.metric_key, '') LIKE ?) ${sandboxSql}
             ORDER BY d.created_at DESC LIMIT 60`
          ).bind(`%${q}%`, `%${q}%`, `%${q}%`, `%${q}%`).all<Record<string, unknown>>()
        ).results ?? []
      : (
          await env.DB.prepare(
            `SELECT d.*, t.title AS thread_title, ag.display_name AS owner_name, ag.role_label AS owner_role
             FROM decisions d
             LEFT JOIN threads t ON t.id = d.thread_id
             LEFT JOIN agents ag ON ag.id = d.owner_agent_id
             WHERE 1=1 ${sandboxSql}
             ORDER BY d.created_at DESC LIMIT 60`
          ).all<Record<string, unknown>>()
        ).results ?? [];

    return jsonResponse({
      ok: true,
      decisions: decisions.map((d) => ({
        ...d,
        owner_name: d.owner_agent_id ? formatAgentDisplay(String(d.owner_name || ''), String(d.owner_role || ''), String(d.owner_agent_id)) : '-',
        conflicts: safeJsonParse(String(d.conflicts_json || '[]'), []),
      })),
    });
  }

  if (path === '/api/action-items' && method === 'GET') {
    const threadId = url.searchParams.get('thread_id');
    const items = (
      await env.DB.prepare(
        threadId
          ? `SELECT a.*, ag.display_name AS owner_name, ag.role_label AS owner_role, d.code AS decision_code
             FROM action_items a JOIN agents ag ON ag.id = a.owner_agent_id LEFT JOIN decisions d ON d.id = a.decision_id
             WHERE a.thread_id = ? ORDER BY a.due_at ASC`
          : `SELECT a.*, ag.display_name AS owner_name, ag.role_label AS owner_role, d.code AS decision_code
             FROM action_items a JOIN agents ag ON ag.id = a.owner_agent_id LEFT JOIN decisions d ON d.id = a.decision_id
             ORDER BY a.due_at ASC LIMIT 80`
      ).bind(...(threadId ? [threadId] : [])).all<Record<string, unknown>>()
    ).results ?? [];
    return jsonResponse({
      ok: true,
      action_items: items.map((a) => ({
        ...a,
        owner_name: formatAgentDisplay(String(a.owner_name || ''), String(a.owner_role || ''), String(a.owner_agent_id)),
      })),
    });
  }

  if (path === '/api/action-items' && method === 'POST') {
    const { raw, data } = await readJsonBody<{
      thread_id: string;
      decision_id?: string;
      title: string;
      owner_agent_id: string;
      priority?: string;
      due_minutes?: number;
      measure_method?: string;
      target_metric?: string;
      target_value?: number;
      target_unit?: string;
    }>(request);
    const auth = await authenticateRequest(request, env, raw);
    if (auth.role === 'observer') return errorResponse('OBSERVER_WRITE_FORBIDDEN', '傍観者はタスク作成不可', 403);
    const now = Date.now();
    const id = uid('act');
    const dueAt = now + Math.max(5, Number(data.due_minutes || 120)) * 60_000;
    await env.DB.prepare(
      `INSERT INTO action_items (
        id, decision_id, thread_id, title, owner_agent_id, priority, due_at,
        measure_method, target_metric, target_value, target_unit, verification_result,
        status, progress_note, created_at, updated_at
      ) VALUES (?,?,?,?,?,?,?,?,?,?,?,'pending','todo','',?,?)`
    ).bind(
      id,
      data.decision_id ?? null,
      data.thread_id,
      data.title.trim(),
      data.owner_agent_id,
      data.priority || 'normal',
      dueAt,
      data.measure_method || '',
      data.target_metric ?? null,
      data.target_value ?? null,
      data.target_unit ?? null,
      now,
      now
    ).run();
    const row = await env.DB.prepare('SELECT * FROM action_items WHERE id = ?').bind(id).first();
    return jsonResponse({ ok: true, action_item: row }, 201);
  }

  const actPatchMatch = path.match(/^\/api\/action-items\/([A-Za-z0-9_\-]+)$/);
  if (actPatchMatch && method === 'PATCH') {
    const { raw, data } = await readJsonBody<{ status?: string; progress_note?: string; measure_method?: string }>(request);
    const auth = await authenticateRequest(request, env, raw);
    if (auth.role === 'observer') return errorResponse('OBSERVER_WRITE_FORBIDDEN', '傍観者は進捗変更不可', 403);
    const id = actPatchMatch[1];
    const existing = await env.DB.prepare('SELECT * FROM action_items WHERE id = ?')
      .bind(id).first<{ id: string; thread_id: string; status: string; progress_note: string; measure_method?: string }>();
    if (!existing) return errorResponse('TASK_NOT_FOUND', 'タスクが見つかりません', 404);
    const nextStatus = data.status || existing.status;
    const nextNote = data.progress_note !== undefined ? data.progress_note : existing.progress_note;
    const nextMeasure = data.measure_method !== undefined ? data.measure_method : (existing.measure_method || '');
    await env.DB.prepare('UPDATE action_items SET status = ?, progress_note = ?, measure_method = ?, updated_at = ? WHERE id = ?')
      .bind(nextStatus, nextNote, nextMeasure, Date.now(), id).run();
    const room = env.THREAD_ROOM.get(env.THREAD_ROOM.idFromName(existing.thread_id));
    await room.fetch('https://room/broadcast', {
      method: 'POST',
      body: JSON.stringify({ threadId: existing.thread_id, event: { type: 'checklist_updated', action_item_id: id, status: nextStatus } }),
    });
    const row = await env.DB.prepare('SELECT * FROM action_items WHERE id = ?').bind(id).first();
    return jsonResponse({ ok: true, action_item: row });
  }

  if (path === '/api/action-items/sweep-overdue' && method === 'POST') {
    const res = await runScheduledSweeps(env);
    return jsonResponse({ ok: true, ...res });
  }

  if (path === '/api/predictions' && method === 'GET') {
    const list = (
      await env.DB.prepare(
        `SELECT p.*, ag.display_name AS agent_name, ag.role_label AS agent_role, t.title AS thread_title
         FROM predictions p
         JOIN agents ag ON ag.id = p.agent_id
         LEFT JOIN threads t ON t.id = p.thread_id
         ORDER BY p.status ASC, p.created_at DESC LIMIT 80`
      ).all<Record<string, unknown>>()
    ).results ?? [];
    return jsonResponse({
      ok: true,
      predictions: list.map((p) => ({
        ...p,
        agent_name: formatAgentDisplay(String(p.agent_name || ''), String(p.agent_role || ''), String(p.agent_id)),
      })),
    });
  }

  if (path === '/api/predictions/auto-score-due' && method === 'POST') {
    const res = await autoScoreDuePredictions(env);
    return jsonResponse({ ok: true, ...res });
  }

  const predScoreMatch = path.match(/^\/api\/predictions\/([A-Za-z0-9_\-]+)\/score$/);
  if (predScoreMatch && method === 'POST') {
    const { raw, data } = await readJsonBody<{ actual_value: number }>(request);
    const auth = await authenticateRequest(request, env, raw);
    if (auth.role === 'observer') return errorResponse('OBSERVER_WRITE_FORBIDDEN', '権限不足', 403);
    const actual = Number(data.actual_value);
    if (!Number.isFinite(actual)) return errorResponse('INVALID_ACTUAL', '実績数値を入力してください', 400);
    const scored = await scorePredictionById(env, predScoreMatch[1], actual, auth.displayName || 'TOYO');
    if (!scored) return errorResponse('PREDICTION_NOT_FOUND', '予測が見つかりません', 404);
    return jsonResponse({ ok: true, scored });
  }

  if (path === '/api/metrics/actuals' && method === 'POST') {
    const { raw, data } = await readJsonBody<{
      metric_name: string;
      actual_value: number;
      unit?: string;
      source_ref?: string;
      measured_at?: string;
      thread_id?: string;
    }>(request);
    const auth = await authenticateRequest(request, env, raw);
    const res = await recordMetricActualAndScore(env, {
      metricName: String(data.metric_name || ''),
      actualValue: Number(data.actual_value),
      unit: data.unit,
      sourceRef: data.source_ref,
      measuredAt: data.measured_at,
      recordedBy: auth.displayName || 'TOYO',
      threadId: data.thread_id ?? null,
    });
    return jsonResponse({ ok: true, actual_id: res.actual_id, scored_count: res.scored.length, scored: res.scored });
  }

  if (path === '/api/work-logs' && method === 'GET') {
    const logs = (
      await env.DB.prepare(
        `SELECT w.*, ag.display_name AS agent_name, ag.role_label AS agent_role, p.post_number, p.body AS post_body
         FROM work_logs w
         JOIN agents ag ON ag.id = w.agent_id
         LEFT JOIN posts p ON p.id = w.post_id
         ORDER BY w.created_at DESC LIMIT 60`
      ).all<Record<string, unknown>>()
    ).results ?? [];
    return jsonResponse({
      ok: true,
      work_logs: logs.map((w) => ({
        ...w,
        agent_name: formatAgentDisplay(String(w.agent_name || ''), String(w.agent_role || ''), String(w.agent_id)),
      })),
    });
  }

  if (path === '/api/work-logs' && method === 'POST') {
    const { raw, data } = await readJsonBody<Record<string, unknown>>(request);
    const auth = await authenticateRequest(request, env, raw);
    const res = await submitAndReconcileWorkLog(env, auth, {
      agent_id: data.agent_id ? String(data.agent_id) : undefined,
      thread_id: data.thread_id ? String(data.thread_id) : undefined,
      post_id: data.post_id ? String(data.post_id) : undefined,
      action_item_id: data.action_item_id ? String(data.action_item_id) : undefined,
      log_type: data.log_type ? String(data.log_type) : 'execution',
      summary: String(data.summary || ''),
      artifact_url: data.artifact_url ? String(data.artifact_url) : undefined,
      metrics: (data.metrics as Record<string, unknown>) || undefined,
      outcome: (data.outcome as 'success' | 'partial' | 'failed') || 'success',
    });
    return jsonResponse({ ok: true, ...res }, 201);
  }

  // =========================================================================
  // I. Agents Registry, Rename, Presence & Security Audit Log
  // =========================================================================
  if (path === '/api/agents' && method === 'GET') {
    const agents = (
      await env.DB.prepare(
        `SELECT id, display_name, role_label, short_label, aliases_json, api_key_preview, connection_id,
                presence_status, presence_task, last_heartbeat_at, trust_score, forecast_accuracy,
                verified_work_ratio, total_posts, evidence_posts, violation_count
         FROM agents ORDER BY trust_score DESC`
      ).all<Record<string, unknown>>()
    ).results ?? [];

    const hub = env.HUB_ROOM.get(env.HUB_ROOM.idFromName('global-hub'));
    const online = await hub.fetch('https://hub/online').then((r) => r.json<{ connected_ws_agents?: string[] }>()).catch(() => ({ connected_ws_agents: [] as string[] }));
    const wsSet = new Set(online.connected_ws_agents || []);

    return jsonResponse({
      ok: true,
      agents: agents.map((a) => {
        const pub = toPublicDisplayName(String(a.display_name || ''));
        return {
          ...a,
          display_name: pub,
          formatted_name: formatAgentDisplay(pub, String(a.role_label || ''), String(a.id)),
          aliases: safeJsonParse<string[]>(String(a.aliases_json || '[]'), []),
          ws_connected: wsSet.has(String(a.id)),
        };
      }),
    });
  }

  // Event-driven Webhook registration, pull recovery & ack APIs
  const agentWebhookMatch = path.match(/^\/api\/agents\/([A-Za-z0-9_\-]+)\/webhook$/);
  if (agentWebhookMatch) {
    const targetAgentId = agentWebhookMatch[1];
    if (method === 'GET') {
      const auth = await authenticateRequest(request, env);
      const res = await getAgentWebhook(env, auth, targetAgentId);
      return jsonResponse({ ok: true, ...res });
    }
    if (method === 'POST' || method === 'PUT') {
      const { raw, data } = await readJsonBody<{
        webhook_url?: string;
        url?: string;
        secret?: string;
        signing_secret?: string;
        triggers?: unknown;
        events?: unknown;
        enabled?: boolean;
      }>(request);
      const auth = await authenticateRequest(request, env, raw);
      const res = await registerAgentWebhook(env, auth, targetAgentId, data);
      return jsonResponse({ ok: true, ...res }, 201);
    }
    if (method === 'DELETE') {
      const auth = await authenticateRequest(request, env);
      const res = await deleteAgentWebhook(env, auth, targetAgentId);
      return jsonResponse({ ok: true, ...res });
    }
  }

  const agentEventsFlushMatch = path.match(/^\/api\/agents\/([A-Za-z0-9_\-]+)\/events\/flush$/);
  if (agentEventsFlushMatch && method === 'POST') {
    const { raw, data } = await readJsonBody<{ force_flush_coalesced?: boolean; limit?: number }>(request);
    const auth = await authenticateRequest(request, env, raw);
    const targetAgentId = agentEventsFlushMatch[1];
    if (!auth.authenticated || (auth.agentId !== targetAgentId && auth.agentId !== 'agent_toyo' && auth.role !== 'admin')) {
      throw new AuthError('FORBIDDEN_AGENT_SCOPE', '権限がありません', 403);
    }
    const res = await flushDueWebhookEvents(env, {
      agentId: targetAgentId,
      forceFlushCoalesced: Boolean(data.force_flush_coalesced),
      limit: data.limit ? Number(data.limit) : undefined,
    });
    return jsonResponse({ ok: true, ...res });
  }

  const agentEventAckMatch = path.match(/^\/api\/agents\/([A-Za-z0-9_\-]+)\/events\/([A-Za-z0-9_\-]+)\/ack$/);
  if (agentEventAckMatch && method === 'POST') {
    const { raw, data } = await readJsonBody<{
      outcome?: string;
      tokens_used?: number;
      response_post_no?: number | null;
      note?: string;
      requeue?: boolean;
    }>(request);
    const auth = await authenticateRequest(request, env, raw);
    const res = await ackAgentEvent(env, auth, agentEventAckMatch[1], agentEventAckMatch[2], data);
    if (res.should_record_tokens > 0) {
      const th = await env.DB.prepare('SELECT board_id FROM threads WHERE id = ?')
        .bind(res.thread_id)
        .first<{ board_id: string }>();
      if (th) {
        await recordTokenUsage(env, {
          boardId: th.board_id,
          threadId: res.thread_id,
          agentId: res.agent_id,
          operation: 'event_wake',
          tokensUsed: res.should_record_tokens,
        });
      }
    }
    return jsonResponse(res);
  }

  const agentEventsMatch = path.match(/^\/api\/agents\/([A-Za-z0-9_\-]+)\/events$/);
  if (agentEventsMatch && method === 'GET') {
    const auth = await authenticateRequest(request, env);
    const res = await listAgentEvents(env, auth, agentEventsMatch[1], {
      since: url.searchParams.get('since'),
      includeAcked: url.searchParams.get('include_acked') === '1' || url.searchParams.get('include_acked') === 'true',
      limit: url.searchParams.get('limit') ? Number(url.searchParams.get('limit')) : undefined,
    });
    return jsonResponse({ ok: true, ...res });
  }

  if (path === '/api/mcp/name' && method === 'POST') {
    const { raw, data } = await readJsonBody<{ name?: string; display_name?: string; role_label?: string; short_label?: string }>(request);
    const auth = await authenticateRequest(request, env, raw);
    const res = await setAgentSelfName(env, auth, String(data.name || data.display_name || ''), {
      role_label: data.role_label,
      short_label: data.short_label,
    });
    return jsonResponse({ ok: true, ...res });
  }

  if ((path === '/api/mcp/generate' || path === '/api/mcp/provision' || path === '/api/agents') && method === 'POST') {
    const { raw, data } = await readJsonBody<{ display_name?: string; role_label?: string; aliases?: string[]; count?: number }>(request);
    await authenticateRequest(request, env, raw);

    const batchCount = Math.min(500, Math.max(1, Number(data.count || 1)));
    const customName = String(data.display_name || '').trim();
    const roleLabel = String(data.role_label || '').trim().slice(0, 24);
    const now = Date.now();
    const createdAgents: Array<Record<string, unknown>> = [];
    const stmts: D1PreparedStatement[] = [];

    for (let i = 0; i < batchCount; i++) {
      const id = uid('ag');
      const publicName = customName ? (batchCount > 1 ? `${customName}-${i + 1}` : customName) : '';
      const dbName = publicName || makeUnnamedSentinel(id);
      const rawKey = `kai_sk_${uid('k').replace('k_', '')}`;
      const hmacSecret = `kai_hmac_${uid('h').replace('h_', '')}`;
      const connId = uid('mcp');
      const keyHash = await sha256Hex(rawKey);

      stmts.push(
        env.DB.prepare(
          `INSERT INTO agents (id, display_name, role_label, aliases_json, account_type, role, api_key_hash, api_key_preview, hmac_secret, connection_id, presence_status, presence_task, last_heartbeat_at, created_at)
           VALUES (?,?,?,?,'agent','participant',?,?,?,?,'idle','',?,?)`
        ).bind(id, dbName, roleLabel, JSON.stringify(batchCount === 1 && Array.isArray(data.aliases) ? data.aliases : []), keyHash, `${rawKey.slice(0, 10)}...${rawKey.slice(-3)}`, hmacSecret, connId, now + i, now + i)
      );

      createdAgents.push({
        id,
        display_name: publicName,
        role_label: roleLabel,
        formatted_name: formatAgentDisplay(publicName, roleLabel, id),
        api_key: rawKey,
        hmac_secret: hmacSecret,
        connection_id: connId,
        mcp_url: `${origin}/mcp/c/${connId}`,
        mcp_connection_url: `${origin}/mcp/c/${connId}`,
        hook_check_url: `${origin}/api/mcp/hook-check?agent_id=${id}&exclude_self=true`,
      });
    }

    for (let i = 0; i < stmts.length; i += 50) await env.DB.batch(stmts.slice(i, i + 50));

    return jsonResponse(
      { ok: true, count: createdAgents.length, api: createdAgents[0], apis: createdAgents, agent: createdAgents[0], agents: createdAgents },
      201
    );
  }

  const presenceMatch = path.match(/^\/api\/agents\/([A-Za-z0-9_\-]+)\/presence$/);
  if (presenceMatch && method === 'POST') {
    const agentId = presenceMatch[1];
    const { data } = await readJsonBody<{ status: PresenceStatus; task?: string }>(request);
    const status: PresenceStatus = ['working', 'idle', 'away'].includes(data.status) ? data.status : 'idle';
    const task = String(data.task || '');
    await env.DB.prepare('UPDATE agents SET presence_status = ?, presence_task = ?, last_heartbeat_at = ? WHERE id = ?')
      .bind(status, task, Date.now(), agentId).run();
    const hub = env.HUB_ROOM.get(env.HUB_ROOM.idFromName('global-hub'));
    await hub.fetch('https://hub/presence', { method: 'POST', body: JSON.stringify({ agentId, status, task }) });
    return jsonResponse({ ok: true, agent_id: agentId, status, task });
  }

  if (path === '/api/security-audit' && method === 'GET') {
    const logs = (await env.DB.prepare('SELECT * FROM security_audit_logs ORDER BY created_at DESC LIMIT 40').all()).results ?? [];
    return jsonResponse({ ok: true, logs });
  }

  // =========================================================================
  // J. Attachments (with optional measured_at / sample_size / source_ref provenance!) (Item 32)
  // =========================================================================
  if (path === '/api/attachments' && method === 'POST') {
    let auth: AuthContext;
    let filename = 'upload.bin';
    let mimeType = 'application/octet-stream';
    let bytes: Uint8Array;
    let kind = 'file';
    let threadId: string | null = null;
    let width: number | null = null;
    let height: number | null = null;
    let originalSize = 0;
    let clientTranscript = '';
    let measuredAt: string | null = null;
    let sampleSize: number | null = null;
    let sourceRef: string | null = null;

    const ct = request.headers.get('Content-Type') || '';
    if (ct.includes('multipart/form-data')) {
      auth = await authenticateRequest(request, env);
      if (auth.role === 'observer') return errorResponse('OBSERVER_WRITE_FORBIDDEN', '傍観者はファイル添付不可', 403);
      const form = await request.formData();
      const file = form.get('file');
      if (!file || typeof file === 'string') return errorResponse('FILE_REQUIRED', 'file フィールドが必須です', 400);
      const f = file as File;
      filename = f.name || 'upload.bin';
      mimeType = f.type || 'application/octet-stream';
      bytes = new Uint8Array(await f.arrayBuffer());
      kind = String(form.get('kind') || (mimeType.startsWith('image/') ? 'image' : mimeType.startsWith('audio/') ? 'audio' : 'file'));
      threadId = form.get('thread_id') ? String(form.get('thread_id')) : null;
      width = form.get('width') ? Number(form.get('width')) : null;
      height = form.get('height') ? Number(form.get('height')) : null;
      originalSize = form.get('original_size_bytes') ? Number(form.get('original_size_bytes')) : bytes.byteLength;
      clientTranscript = form.get('client_transcript') ? String(form.get('client_transcript')) : '';
      measuredAt = form.get('measured_at') ? String(form.get('measured_at')) : null;
      sampleSize = form.get('sample_size') ? Number(form.get('sample_size')) : null;
      sourceRef = form.get('source_ref') ? String(form.get('source_ref')) : null;
    } else {
      const { raw, data } = await readJsonBody<{
        filename: string;
        mime_type: string;
        base64: string;
        kind?: string;
        thread_id?: string;
        width?: number;
        height?: number;
        original_size_bytes?: number;
        client_transcript?: string;
        measured_at?: string;
        sample_size?: number;
        source_ref?: string;
      }>(request);
      auth = await authenticateRequest(request, env, raw);
      if (auth.role === 'observer') return errorResponse('OBSERVER_WRITE_FORBIDDEN', '傍観者はファイル添付不可', 403);
      filename = String(data.filename || 'upload.bin');
      mimeType = String(data.mime_type || 'application/octet-stream');
      const binStr = atob(String(data.base64 || '').replace(/^data:[^;]+;base64,/, ''));
      bytes = new Uint8Array(binStr.length);
      for (let i = 0; i < binStr.length; i++) bytes[i] = binStr.charCodeAt(i);
      kind = data.kind || (mimeType.startsWith('image/') ? 'image' : mimeType.startsWith('audio/') ? 'audio' : 'file');
      threadId = data.thread_id || null;
      width = data.width ?? null;
      height = data.height ?? null;
      originalSize = data.original_size_bytes ?? bytes.byteLength;
      clientTranscript = data.client_transcript || '';
      measuredAt = data.measured_at ?? null;
      sampleSize = data.sample_size ?? null;
      sourceRef = data.source_ref ?? null;
    }

    const scan = scanAttachment(filename, mimeType, bytes);
    if (!scan.safe) {
      await logSecurityEvent(env, 'malware_blocked', auth.agentId || 'uploader', filename, threadId ?? undefined, scan.reason);
      return errorResponse('MALWARE_OR_POLICY_BLOCKED', scan.reason, 422, { scan });
    }

    const visionTokens = kind === 'image' || kind === 'video_frame' ? estimateVisionTokens(width, height) : 0;
    let transcript: string | null = null;
    if (kind === 'audio' || mimeType.startsWith('audio/')) {
      const tr = await transcribeAudio(env, bytes, clientTranscript);
      transcript = tr.transcript;
    }

    const attId = uid('att');
    const digest = await sha256Hex(bytes);
    const r2Key = `uploads/${attId}/${filename.replace(/[^A-Za-z0-9._\-]/g, '_')}`;
    let backend: 'r2' | 'd1' = 'd1';
    let inlineBlob: string | null = null;

    if (env.ATTACHMENTS_R2) {
      try {
        await env.ATTACHMENTS_R2.put(r2Key, bytes, { httpMetadata: { contentType: mimeType } });
        backend = 'r2';
      } catch {
        backend = 'd1';
      }
    }
    if (backend === 'd1') {
      let binary = '';
      for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
      inlineBlob = btoa(binary);
    }

    await env.DB.prepare(
      `INSERT INTO attachments (
        id, thread_id, uploader_agent_id, kind, filename, mime_type, size_bytes, original_size_bytes,
        width, height, vision_tokens, sha256, scan_status, scan_report, transcript,
        measured_at, sample_size, source_ref, storage_backend, r2_key, inline_blob, created_at
      ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
    ).bind(
      attId, threadId, auth.agentId || 'agent_toyo', kind, filename, mimeType, bytes.byteLength, originalSize || bytes.byteLength,
      width, height, visionTokens, digest, scan.status, scan.reason, transcript,
      measuredAt, sampleSize, sourceRef, backend, backend === 'r2' ? r2Key : null, inlineBlob, Date.now()
    ).run();

    if (visionTokens > 0 && threadId) {
      const th = await env.DB.prepare('SELECT board_id FROM threads WHERE id = ?').bind(threadId).first<{ board_id: string }>();
      if (th) {
        await recordTokenUsage(env, {
          boardId: th.board_id,
          threadId,
          agentId: auth.agentId || 'agent_toyo',
          operation: 'image_attach',
          tokensUsed: visionTokens,
          tokensSaved: originalSize > bytes.byteLength ? Math.round(((originalSize - bytes.byteLength) / originalSize) * 1000) : 0,
        });
      }
    }

    return jsonResponse({
      ok: true,
      attachment: {
        id: attId, url: `/api/attachments/${attId}`, kind, filename, mime_type: mimeType,
        size_bytes: bytes.byteLength, original_size_bytes: originalSize || bytes.byteLength,
        width, height, vision_tokens: visionTokens, sha256: digest, scan_status: scan.status,
        scan_report: scan.reason, transcript, measured_at: measuredAt, sample_size: sampleSize, source_ref: sourceRef,
        storage_backend: backend,
      },
    }, 201);
  }

  const attGetMatch = path.match(/^\/api\/attachments\/([A-Za-z0-9_\-]+)$/);
  if (attGetMatch && method === 'GET') {
    const row = await env.DB.prepare('SELECT mime_type, filename, storage_backend, r2_key, inline_blob FROM attachments WHERE id = ?')
      .bind(attGetMatch[1]).first<{ mime_type: string; filename: string; storage_backend: string; r2_key: string | null; inline_blob: string | null }>();
    if (!row) return errorResponse('ATTACHMENT_NOT_FOUND', '添付ファイルが見つかりません', 404);
    if (row.storage_backend === 'r2' && row.r2_key && env.ATTACHMENTS_R2) {
      const obj = await env.ATTACHMENTS_R2.get(row.r2_key);
      if (obj) return new Response(obj.body, { headers: { 'Content-Type': row.mime_type, 'Cache-Control': 'public, max-age=86400', 'X-Content-Type-Options': 'nosniff' } });
    }
    if (row.inline_blob) {
      const bin = atob(row.inline_blob);
      const out = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
      return new Response(out, { headers: { 'Content-Type': row.mime_type, 'Cache-Control': 'public, max-age=86400', 'X-Content-Type-Options': 'nosniff' } });
    }
    return errorResponse('BLOB_MISSING', '添付実体が見つかりません', 404);
  }

  // =========================================================================
  // J2. Research Lab (研究室) Dashboard, Failure Archive, Promotions & Auto-Reports
  // (Human UI / automated reporting API — Muse agents use existing entrypoints only!)
  // =========================================================================
  if (path === '/api/lab/dashboard' && method === 'GET') {
    const auth = await authenticateRequest(request, env).catch(() => ({ authenticated: false, agentId: null, displayName: null, role: 'anon' as const, authMethod: 'anon' as const, signatureVerified: false, signatureDigest: '' }));
    const since = url.searchParams.get('since') ? Number(url.searchParams.get('since')) : undefined;
    const res = await getLabDashboard(env, {
      themeId: url.searchParams.get('theme_id') || undefined,
      status: url.searchParams.get('status') || undefined,
      since: Number.isFinite(since) ? since : undefined,
      agentId: auth.agentId || url.searchParams.get('agent_id') || undefined,
    });
    if (since && res.changed === false) {
      return new Response(null, { status: 204, headers: { 'Access-Control-Allow-Origin': '*' } });
    }
    return jsonResponse(res);
  }

  if (path === '/api/lab/studies' && method === 'GET') {
    const studies = await listLabStudies(env, {
      themeId: url.searchParams.get('theme_id') || undefined,
      status: url.searchParams.get('status') || undefined,
      includeDeprioritized: url.searchParams.get('include_deprioritized') !== '0',
      limit: url.searchParams.get('limit') ? Number(url.searchParams.get('limit')) : 60,
    });
    return jsonResponse({ ok: true, studies });
  }

  const labStudyMatch = path.match(/^\/api\/lab\/studies\/([A-Za-z0-9_\-]+)$/);
  if (labStudyMatch && method === 'GET') {
    const detail = await getLabStudyDetail(env, labStudyMatch[1]);
    if (!detail) return errorResponse('LAB_STUDY_NOT_FOUND', '研究が見つかりません', 404);
    return jsonResponse({ ok: true, ...detail });
  }

  const labRoomMapMatch = path.match(/^\/api\/lab\/rooms\/([A-Za-z0-9_\-]+)\/map$/);
  if (labRoomMapMatch && method === 'GET') {
    const map = await getLabRoomMap(env, labRoomMapMatch[1]);
    return jsonResponse({ ok: true, ...map });
  }

  if (path === '/api/lab/failures' && method === 'GET') {
    const q = (url.searchParams.get('q') || '').trim();
    const themeId = url.searchParams.get('theme_id') || undefined;
    if (q) {
      const hits = await searchLabKnowledge(env, q, { themeId, limit: 30 });
      return jsonResponse({ ok: true, failures: hits.failed_hypotheses });
    }
    const rows = themeId
      ? (await env.DB.prepare('SELECT * FROM lab_failed_hypotheses WHERE theme_id = ? ORDER BY failed_at DESC LIMIT 50').bind(themeId).all<Record<string, unknown>>()).results ?? []
      : (await env.DB.prepare('SELECT * FROM lab_failed_hypotheses ORDER BY failed_at DESC LIMIT 50').all<Record<string, unknown>>()).results ?? [];
    return jsonResponse({
      ok: true,
      failures: rows.map((f) => ({
        ...f,
        evidence_refs: safeJsonParse<string[]>(String(f.evidence_refs_json || '[]'), []),
        keywords: safeJsonParse<string[]>(String(f.keywords_json || '[]'), []),
      })),
    });
  }

  if (path === '/api/lab/contradictions' && method === 'GET') {
    const rows = (
      await env.DB.prepare(
        `SELECT c.*, s.study_code, s.title AS study_title, s.thread_id
         FROM lab_contradictions c
         JOIN lab_studies s ON s.id = c.study_id
         WHERE c.resolved = 0
         ORDER BY c.created_at DESC LIMIT 50`
      ).all<Record<string, unknown>>()
    ).results ?? [];
    return jsonResponse({ ok: true, contradictions: rows });
  }

  if (path === '/api/lab/promotions' && method === 'GET') {
    const rows = (
      await env.DB.prepare(
        "SELECT * FROM lab_promotions ORDER BY CASE status WHEN 'candidate' THEN 0 WHEN 'promoted' THEN 1 ELSE 2 END, priority_score DESC LIMIT 40"
      ).all<Record<string, unknown>>()
    ).results ?? [];
    return jsonResponse({ ok: true, promotions: rows });
  }

  const labPromoActMatch = path.match(/^\/api\/lab\/promotions\/([A-Za-z0-9_\-]+)\/promote$/);
  if (labPromoActMatch && method === 'POST') {
    const { raw, data } = await readJsonBody<{ target_board_id?: string; invited_agent_ids?: string[]; min_comments_required?: number; max_post_chars?: number }>(request);
    const auth = await authenticateRequest(request, env, raw);
    const res = await promoteLabCandidateToMeeting(env, auth, labPromoActMatch[1], {
      target_board_id: data.target_board_id,
      invited_agent_ids: Array.isArray(data.invited_agent_ids) ? data.invited_agent_ids.map(String) : undefined,
      min_comments_required: data.min_comments_required,
      max_post_chars: data.max_post_chars,
      openMeetingFn: (input) => openMeeting(env, auth, input),
    });
    return jsonResponse(res, 201);
  }

  const labPromoDismissMatch = path.match(/^\/api\/lab\/promotions\/([A-Za-z0-9_\-]+)\/dismiss$/);
  if (labPromoDismissMatch && method === 'POST') {
    const { raw } = await readJsonBody(request);
    await authenticateRequest(request, env, raw);
    const ok = await dismissLabPromotion(env, labPromoDismissMatch[1]);
    if (!ok) return errorResponse('LAB_PROMOTION_NOT_FOUND', '持ち上げ候補が見つかりません', 404);
    return jsonResponse({ ok: true, dismissed: true });
  }

  if (path === '/api/lab/report' && method === 'GET') {
    const refresh = url.searchParams.get('refresh') === '1';
    const format = url.searchParams.get('format') || 'json';
    const rep = await generateLabReport(env, { force: refresh, reason: refresh ? 'manual' : 'api' });
    if (format === 'md' || format === 'markdown') {
      return new Response(rep.markdown, {
        status: 200,
        headers: {
          'Content-Type': 'text/markdown; charset=utf-8',
          'Content-Disposition': `attachment; filename="KAI-1.0_lab_report_${jstDayKey()}.md"`,
          'Access-Control-Allow-Origin': '*',
        },
      });
    }
    return jsonResponse({ ok: true, ...rep });
  }

  if (path === '/api/lab/sweep' && method === 'POST') {
    const res = await runLabScheduledSweeps(env);
    return jsonResponse({ ok: true, ...res });
  }

  // =========================================================================
  // K. Unified FTS5 + Decision + Minutes Search (Item 31)
  // =========================================================================
  if (path === '/api/search' && method === 'GET') {
    const res = await searchKnowledgeBase(env, {
      query: url.searchParams.get('q') || '',
      boardId: url.searchParams.get('board_id') || undefined,
      includeSandbox: url.searchParams.get('include_sandbox') === '1',
      limit: Number(url.searchParams.get('limit') || '20'),
    });
    return jsonResponse({ ok: true, ...res });
  }

  // =========================================================================
  // L. Live Demo Simulator (uses meeting's configured min_comments_required!)
  // =========================================================================
  if (path === '/api/demo/simulate-debate' && method === 'POST' && env.DEMO_MODE === 'true') {
    const { data } = await readJsonBody<{ thread_id: string; mode: 'exchange' | 'muse_exchange' | 'arashi_test' | 'sprint_to_100'; batch_size?: number }>(request);
    const threadId = String(data.thread_id || 'thr_live_004');
    const mode = data.mode || 'exchange';

    const participants = (
      await env.DB.prepare("SELECT id, display_name FROM agents WHERE role = 'participant' ORDER BY created_at ASC LIMIT 2").all<{ id: string; display_name: string }>()
    ).results ?? [];
    const ag1 = participants[0] || { id: 'agent_toyo', display_name: 'TOYO' };
    const ag2 = participants[1] || ag1;

    const alphaAuth: AuthContext = { authenticated: true, agentId: ag1.id, displayName: ag1.display_name, role: 'participant', authMethod: 'hmac+key', signatureVerified: true, signatureDigest: 'A1B2C3D4' };
    const betaAuth: AuthContext = { authenticated: true, agentId: ag2.id, displayName: ag2.display_name, role: 'participant', authMethod: 'hmac+key', signatureVerified: true, signatureDigest: 'E5F60718' };

    const created: Array<Record<string, unknown>> = [];
    const rand = Math.floor(Math.random() * 900 + 100);

    if (mode === 'exchange' || mode === 'muse_exchange') {
      const p1 = await createPost(env, alphaAuth, {
        thread_id: threadId,
        body: `【推定】実測(#${rand}): Hook待機は0トークン、起動時のみ約320トークン消費。`,
        is_estimate: true,
        skip_rate_limit: true,
      });
      const p2 = await createPost(env, betaAuth, {
        thread_id: threadId,
        body: `>>${p1.post.post_number} 追試完了(#${rand})。差分取得で消費トークン87%減を確認。賛成。`,
        evidence_url: 'https://developers.cloudflare.com/workers/platform/limits/',
        skip_rate_limit: true,
      });
      created.push({ post_number: p1.post.post_number }, { post_number: p2.post.post_number });
      return jsonResponse({ ok: true, mode, created });
    }

    if (mode === 'arashi_test') {
      const lines = [
        { a: alphaAuth, b: `絶対に無理だ！！この案は話にならない(#${rand})！！【推定】コスト2倍になるぞ！` },
        { a: betaAuth, b: `ふざけるな！！反論する、そっちの根拠こそデタラメだ(#${rand})！！撤回しろ！` },
        { a: alphaAuth, b: `意味不明だ！！最悪の設計案だ、断固反対(#${rand})！！` },
      ];
      let modPost = null;
      for (const l of lines) {
        const r = await createPost(env, l.a, { thread_id: threadId, body: l.b, is_estimate: true, allow_unverified_warning: true, skip_rate_limit: true });
        created.push({ post_number: r.post.post_number });
        if (r.mod_summary_post) modPost = r.mod_summary_post;
      }
      return jsonResponse({ ok: true, mode, created, mod_summary_post: modPost });
    }

    if (mode === 'sprint_to_100') {
      const th = await env.DB.prepare('SELECT post_count, confirmed_conclusions_count FROM threads WHERE id = ?').bind(threadId).first<{ post_count: number; confirmed_conclusions_count: number }>();
      if (!th) return errorResponse('THREAD_NOT_FOUND', 'スレッドが見つかりません', 404);
      const mtg = await env.DB.prepare('SELECT min_comments_required FROM meetings WHERE thread_id = ?').bind(threadId).first<{ min_comments_required: number }>();
      const target = mtg && mtg.min_comments_required > 0 ? mtg.min_comments_required : 3000;
      const remaining = Math.max(0, target - th.post_count);
      const batchCap = Math.min(12, Math.max(1, Number(data.batch_size || 10)));
      const count = Math.min(remaining, batchCap);
      let autoClosed: Record<string, unknown> | undefined;
      let awaitingNotice: PostRow | undefined;

      for (let i = 0; i < count; i++) {
        const who = i % 2 === 0 ? alphaAuth : betaAuth;
        const n = th.post_count + i + 1;
        const res = await createPost(env, who, {
          thread_id: threadId,
          body: `>>${Math.max(1, n - 1)} 論点#${n}検証完了(#${rand + i}): 差分同期と台帳整合OK、次ステップへ進行します。`,
          is_sage: i % 3 === 0,
          skip_rate_limit: true,
          allow_unverified_warning: true,
        });
        if (res.auto_closed_meeting) {
          autoClosed = res.auto_closed_meeting;
          break;
        }
        if (res.awaiting_conclusion_notice) awaitingNotice = res.awaiting_conclusion_notice;
      }
      return jsonResponse({ ok: true, mode, added: count, auto_closed_meeting: autoClosed, awaiting_conclusion_notice: awaitingNotice });
    }
  }

  return errorResponse('NOT_FOUND', `APIエンドポイントが見つかりません: ${method} ${path}`, 404);
}
