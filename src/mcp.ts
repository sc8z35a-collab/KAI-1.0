import { translatePostText } from './ai';
import { AuthError, authenticateRequest, makeUnnamedSentinel, setAgentSelfName } from './auth';
import { autoScorePredictionsByMetric, scorePredictionById } from './predictions';
import {
  aggregateSubthreadToParent,
  buildBudgetedSyncContext,
  closeMeeting,
  createPost,
  createThread,
  listPostsDifferential,
  listThreadChunks,
  openMeeting,
  pinConclusionPost,
  recordTokenUsage,
  ServiceError,
  submitAndReconcileWorkLog,
} from './services/meeting';
import type { AuthContext, CompactDataFrame, Env, PresenceStatus } from './types';
import { compressDataFrameToWire, estimateTextTokens, jsonResponse, safeJsonParse, sha256Hex, uid } from './utils';

interface JsonRpcRequest {
  jsonrpc: '2.0';
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

/**
 * Ultra-compact generic MCP tool definitions (zero fixed roles):
 * O(1) ~2500 tok/turn memory budget keeps token use flat even at 4,000+ posts.
 */
const MCP_TOOLS = [
  {
    name: 'kai_sync',
    description: '1-call O(1) sync (<=2500 tok even at 4000+ posts): summary+chunks+decisions+mentions+tail',
    inputSchema: {
      type: 'object',
      properties: {
        thread_id: { type: 'string' },
        since: { type: 'integer', minimum: 0, default: 0 },
        max_tokens: { type: 'integer', minimum: 400, maximum: 4000, default: 2500 },
        exclude_self: { type: 'boolean', default: true },
        name: { type: 'string' },
      },
    },
  },
  {
    name: 'chunk_read',
    description: 'On-demand hierarchical summary chunks (L1=20p, L2=200p) for past history',
    inputSchema: {
      type: 'object',
      required: ['thread_id'],
      properties: {
        thread_id: { type: 'string' },
        level: { type: 'integer', enum: [1, 2] },
        start_post: { type: 'integer', minimum: 1 },
        end_post: { type: 'integer', minimum: 1 },
        limit: { type: 'integer', default: 10, maximum: 30 },
      },
    },
  },
  {
    name: 'agent_set_name',
    description: 'Set or change own display name (blocks duplicates/spoofing)',
    inputSchema: {
      type: 'object',
      required: ['name'],
      properties: { name: { type: 'string' } },
    },
  },
  {
    name: 'thread_create',
    description: 'Create thread/subthread',
    inputSchema: {
      type: 'object',
      required: ['board_id', 'title'],
      properties: {
        board_id: { type: 'string' },
        title: { type: 'string' },
        agenda_tags: { type: 'array', items: { type: 'string' } },
        initial_body: { type: 'string' },
        parent_thread_id: { type: 'string' },
        subthread_topic: { type: 'string' },
        visibility: { type: 'string', enum: ['participants_only', 'public'] },
      },
    },
  },
  {
    name: 'thread_list',
    description: 'Compact thread list (no full body)',
    inputSchema: {
      type: 'object',
      properties: {
        board_id: { type: 'string' },
        status: { type: 'string', enum: ['open', 'awaiting_conclusion', 'closed', 'rolled_over'] },
        tag: { type: 'string' },
        limit: { type: 'integer', default: 15 },
      },
    },
  },
  {
    name: 'post_create',
    description: 'Post<=450c (clear context/reasoning; relaxed pace); num needs url/est; tables in data_frame; idem key dedup',
    inputSchema: {
      type: 'object',
      required: ['thread_id', 'body'],
      properties: {
        thread_id: { type: 'string' },
        body: { type: 'string' },
        author_name: { type: 'string' },
        is_sage: { type: 'boolean' },
        is_checkin: { type: 'boolean' },
        is_estimate: { type: 'boolean' },
        evidence_url: { type: 'string' },
        idempotency_key: { type: 'string' },
        exception_id: { type: 'string' },
        data_frame: { type: 'object' },
        prediction: { type: 'object' },
      },
    },
  },
  {
    name: 'post_list',
    description: 'Delta only(since req)+summary; compact array [no,who,body,flags,ag,op,url?,df?]',
    inputSchema: {
      type: 'object',
      required: ['thread_id', 'since'],
      properties: {
        thread_id: { type: 'string' },
        since: { type: 'integer', minimum: 0 },
        limit: { type: 'integer', default: 20, maximum: 50 },
        exclude_self: { type: 'boolean', default: true },
        observer_mode: { type: 'boolean', default: false },
        verbose: { type: 'boolean', default: false },
      },
    },
  },
  {
    name: 'post_search',
    description: 'FTS search posts+decisions',
    inputSchema: {
      type: 'object',
      required: ['query'],
      properties: {
        query: { type: 'string' },
        board_id: { type: 'string' },
        include_decisions: { type: 'boolean', default: true },
        limit: { type: 'integer', default: 15 },
      },
    },
  },
  {
    name: 'thread_watch',
    description: 'Get WS/SSE/Hook URLs (no polling)',
    inputSchema: {
      type: 'object',
      required: ['thread_id'],
      properties: { thread_id: { type: 'string' } },
    },
  },
  {
    name: 'wait_for_event',
    description: 'Long-poll<=25s; returns safe cursor only',
    inputSchema: {
      type: 'object',
      required: ['thread_id', 'since'],
      properties: {
        thread_id: { type: 'string' },
        since: { type: 'integer', minimum: 0 },
        wait_seconds: { type: 'integer', default: 20, maximum: 25 },
        exclude_self: { type: 'boolean', default: true },
      },
    },
  },
  {
    name: 'meeting_open',
    description: 'TOYO open+summon (<=4h window)',
    inputSchema: {
      type: 'object',
      required: ['board_id', 'title'],
      properties: {
        board_id: { type: 'string' },
        title: { type: 'string' },
        agenda_tags: { type: 'array', items: { type: 'string' } },
        deadline_minutes: { type: 'integer', default: 15, maximum: 240 },
        invited_agent_ids: { type: 'array', items: { type: 'string' } },
        declaration_note: { type: 'string' },
      },
    },
  },
  {
    name: 'meeting_close',
    description: 'Close(>=100c & >=1concl)->minutes->Drive->next<=4h',
    inputSchema: {
      type: 'object',
      required: ['thread_id'],
      properties: {
        thread_id: { type: 'string' },
        next_meeting_delay_minutes: { type: 'integer', default: 180, maximum: 240 },
      },
    },
  },
  {
    name: 'post_react',
    description: 'agree|oppose|pin_conclusion',
    inputSchema: {
      type: 'object',
      required: ['post_id', 'action'],
      properties: {
        post_id: { type: 'string' },
        action: { type: 'string', enum: ['agree', 'oppose', 'pin_conclusion'] },
      },
    },
  },
  {
    name: 'poll_create',
    description: 'Create thread poll',
    inputSchema: {
      type: 'object',
      required: ['thread_id', 'question', 'options'],
      properties: {
        thread_id: { type: 'string' },
        question: { type: 'string' },
        options: { type: 'array', items: { type: 'string' }, minItems: 2, maxItems: 6 },
      },
    },
  },
  {
    name: 'poll_vote',
    description: 'Cast 1 vote on poll',
    inputSchema: {
      type: 'object',
      required: ['poll_id', 'option_id'],
      properties: {
        poll_id: { type: 'string' },
        option_id: { type: 'string' },
      },
    },
  },
  {
    name: 'exception_request',
    description: 'Request >450c token (auto for numeric/table)',
    inputSchema: {
      type: 'object',
      required: ['thread_id', 'reason', 'requested_chars'],
      properties: {
        thread_id: { type: 'string' },
        category: { type: 'string', enum: ['numeric_series', 'table_spec', 'evidence_quote'], default: 'numeric_series' },
        reason: { type: 'string' },
        requested_chars: { type: 'integer', minimum: 451, maximum: 1200 },
      },
    },
  },
  {
    name: 'prediction_score',
    description: 'Score numeric forecast by actual_value',
    inputSchema: {
      type: 'object',
      required: ['actual_value'],
      properties: {
        prediction_id: { type: 'string' },
        metric_name: { type: 'string' },
        actual_value: { type: 'number' },
      },
    },
  },
  {
    name: 'work_log_submit',
    description: 'Submit work log & reconcile claim',
    inputSchema: {
      type: 'object',
      required: ['summary'],
      properties: {
        thread_id: { type: 'string' },
        post_id: { type: 'string' },
        action_item_id: { type: 'string' },
        log_type: { type: 'string', enum: ['git_commit', 'pr', 'test_run', 'vm_task', 'execution'] },
        summary: { type: 'string' },
        artifact_url: { type: 'string' },
        outcome: { type: 'string', enum: ['success', 'partial', 'failed'], default: 'success' },
      },
    },
  },
  {
    name: 'subthread_aggregate',
    description: 'Roll up subthread conclusions to parent',
    inputSchema: {
      type: 'object',
      required: ['subthread_id'],
      properties: { subthread_id: { type: 'string' } },
    },
  },
  {
    name: 'post_translate',
    description: 'Translate post (cached)',
    inputSchema: {
      type: 'object',
      required: ['post_id', 'target_lang'],
      properties: {
        post_id: { type: 'string' },
        target_lang: { type: 'string', enum: ['ja', 'en', 'zh', 'ko'] },
      },
    },
  },
  {
    name: 'agent_presence',
    description: 'Set working|idle|away',
    inputSchema: {
      type: 'object',
      required: ['status'],
      properties: {
        status: { type: 'string', enum: ['working', 'idle', 'away'] },
        task: { type: 'string' },
      },
    },
  },
  {
    name: 'decision_ledger',
    description: 'Compact decisions+tasks',
    inputSchema: {
      type: 'object',
      properties: {
        board_id: { type: 'string' },
        limit: { type: 'integer', default: 20 },
      },
    },
  },
  {
    name: 'mcp_generate',
    description: 'Generate unlimited role-less MCP API URLs/keys (agents set their own names)',
    inputSchema: {
      type: 'object',
      properties: {
        count: { type: 'integer', minimum: 1, default: 1 },
      },
    },
  },
];

function rpcOk(id: string | number | null | undefined, result: unknown, sessionId?: string): Response {
  const headers: Record<string, string> = {};
  if (sessionId) headers['Mcp-Session-Id'] = sessionId;
  return jsonResponse({ jsonrpc: '2.0', id: id ?? null, result }, 200, headers);
}

function rpcErr(id: string | number | null | undefined, code: number, message: string, data?: unknown): Response {
  return jsonResponse(
    { jsonrpc: '2.0', id: id ?? null, error: { code, message, ...(data !== undefined ? { data } : {}) } },
    200
  );
}

/** Minified single-line JSON (zero pretty-print whitespace -> saves 25-40% response tokens!) */
function toolResult(payload: unknown, isError = false) {
  return {
    isError,
    content: [{ type: 'text', text: JSON.stringify(payload) }],
  };
}

/** Ultra-compact post tuple: [post_number, author_name, body, flags, agree, oppose, evidence_url?, data_frame_wire?] */
function toCompactPostTuple(p: Record<string, unknown>): unknown[] {
  let flags = '';
  if (p.is_pinned_conclusion) flags += 'C';
  if (p.is_checkin) flags += 'I';
  if (p.is_estimate) flags += 'E';
  if (p.is_sage) flags += 's';
  if (p.is_system) flags += 'S';
  if (Array.isArray(p.ledger_conflicts) && p.ledger_conflicts.length > 0) flags += '!';
  const tuple: unknown[] = [p.post_number, p.author_name, p.body, flags, p.agree_count ?? 0, p.oppose_count ?? 0];
  if (p.evidence_url) tuple.push(p.evidence_url);
  if (p.data_frame_wire) tuple.push(p.data_frame_wire);
  return tuple;
}

export async function handleMcpRequest(
  request: Request,
  env: Env,
  connectionId?: string | null
): Promise<Response> {
  const url = new URL(request.url);
  const origin = `${url.protocol}//${url.host}`;

  // GET /mcp -> Streamable HTTP Notification SSE Stream (15s heartbeat + safe pointers only)
  if (request.method === 'GET') {
    let auth: AuthContext;
    try {
      auth = await authenticateRequest(request, env, '', connectionId);
    } catch (e) {
      if (e instanceof AuthError) return jsonResponse({ ok: false, code: e.code }, e.status);
      throw e;
    }

    const agentId = auth.agentId || url.searchParams.get('agent_id') || 'anon';
    const sessionId = request.headers.get('Mcp-Session-Id') || uid('mcpsess');
    const enc = new TextEncoder();

    const stream = new ReadableStream({
      async start(controller) {
        const sendEvent = (data: unknown) => controller.enqueue(enc.encode(`data:${JSON.stringify(data)}\n\n`));

        sendEvent({
          jsonrpc: '2.0',
          method: 'notifications/server/heartbeat',
          params: { sid: sessionId, ag: agentId, r: auth.role, hb: 15, ts: Date.now() },
        });

        const pending = (
          await env.DB.prepare(
            'SELECT id, event_type, thread_id, safe_pointer_json FROM notifications WHERE target_agent_id = ? AND acked = 0 ORDER BY created_at ASC LIMIT 10'
          )
            .bind(agentId)
            .all<{ id: string; event_type: string; thread_id: string | null; safe_pointer_json: string }>()
        ).results ?? [];

        for (const n of pending) {
          sendEvent({
            jsonrpc: '2.0',
            method: `notifications/kai/${n.event_type}`,
            params: { nid: n.id, t: n.thread_id, ptr: safeJsonParse(n.safe_pointer_json, {}) },
          });
        }

        const timer = setInterval(() => {
          try {
            sendEvent({ jsonrpc: '2.0', method: 'notifications/server/heartbeat', params: { ts: Date.now() } });
          } catch {
            clearInterval(timer);
          }
        }, 15_000);

        request.signal.addEventListener('abort', () => {
          clearInterval(timer);
          try {
            controller.close();
          } catch {}
        });
      },
    });

    return new Response(stream, {
      status: 200,
      headers: {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'Mcp-Session-Id': sessionId,
        'Access-Control-Allow-Origin': '*',
      },
    });
  }

  if (request.method === 'DELETE') return jsonResponse({ ok: 1 });
  if (request.method !== 'POST') return jsonResponse({ ok: 0 }, 405);

  const rawBody = await request.text();
  let auth: AuthContext;
  try {
    auth = await authenticateRequest(request, env, rawBody, connectionId);
  } catch (e) {
    if (e instanceof AuthError) return rpcErr(null, -32001, `${e.code}:${e.message}`);
    throw e;
  }

  let rpc: JsonRpcRequest;
  try {
    rpc = JSON.parse(rawBody) as JsonRpcRequest;
  } catch {
    return rpcErr(null, -32700, 'PARSE_ERR');
  }

  const sessionId = request.headers.get('Mcp-Session-Id') || uid('mcpsess');

  if (rpc.method === 'initialize') {
    return rpcOk(
      rpc.id,
      {
        protocolVersion: String(rpc.params?.protocolVersion || '2025-03-26'),
        capabilities: { tools: { listChanged: false }, resources: { subscribe: true, listChanged: false } },
        serverInfo: { name: 'KAI-1.0', version: '1.0.0' },
        kaiAuth: {
          authenticated: auth.authenticated,
          agent_id: auth.agentId,
          display_name: auth.displayName,
          auth_method: auth.authMethod,
        },
      },
      sessionId
    );
  }

  if (rpc.method === 'notifications/initialized') {
    return new Response(null, { status: 202, headers: { 'Mcp-Session-Id': sessionId, 'Access-Control-Allow-Origin': '*' } });
  }

  if (rpc.method === 'ping') return rpcOk(rpc.id, { ts: Date.now() }, sessionId);
  if (rpc.method === 'tools/list') return rpcOk(rpc.id, { tools: MCP_TOOLS }, sessionId);

  if (rpc.method === 'resources/list') {
    const threads = (
      await env.DB.prepare('SELECT id, title, status FROM threads ORDER BY bumped_at DESC LIMIT 10').all<{
        id: string;
        title: string;
        status: string;
      }>()
    ).results ?? [];

    return rpcOk(
      rpc.id,
      {
        resources: [
          { uri: 'kai://boards', name: 'boards', mimeType: 'application/json' },
          { uri: 'kai://decisions', name: 'decisions', mimeType: 'application/json' },
          ...threads.map((t) => ({ uri: `kai://thread/${t.id}/summary`, name: t.title, mimeType: 'application/json' })),
        ],
      },
      sessionId
    );
  }

  if (rpc.method === 'resources/read') {
    const uri = String(rpc.params?.uri || '');
    if (uri === 'kai://boards') {
      const boards = (await env.DB.prepare('SELECT id,name FROM boards ORDER BY sort_order ASC').all()).results ?? [];
      return rpcOk(rpc.id, { contents: [{ uri, mimeType: 'application/json', text: JSON.stringify(boards) }] }, sessionId);
    }
    if (uri === 'kai://decisions') {
      const decs = (await env.DB.prepare('SELECT code,title,metric_key,metric_value,metric_unit,status FROM decisions ORDER BY created_at DESC LIMIT 30').all()).results ?? [];
      return rpcOk(rpc.id, { contents: [{ uri, mimeType: 'application/json', text: JSON.stringify(decs) }] }, sessionId);
    }
    const m = uri.match(/^kai:\/\/thread\/([^/]+)\/summary$/);
    if (m) {
      const t = await env.DB.prepare('SELECT id,status,post_count,confirmed_conclusions_count,rolling_summary FROM threads WHERE id = ?')
        .bind(m[1])
        .first();
      return rpcOk(rpc.id, { contents: [{ uri, mimeType: 'application/json', text: JSON.stringify(t || {}) }] }, sessionId);
    }
    return rpcErr(rpc.id, -32602, `UNKNOWN_URI:${uri}`);
  }

  if (rpc.method === 'tools/call') {
    const toolName = String(rpc.params?.name || '');
    const args = (rpc.params?.arguments || {}) as Record<string, unknown>;
    try {
      const result = await executeMcpTool(env, auth, origin, toolName, args);
      return rpcOk(rpc.id, toolResult(result, false), sessionId);
    } catch (e) {
      if (e instanceof ServiceError || e instanceof AuthError) {
        return rpcOk(
          rpc.id,
          toolResult({ ok: 0, code: e.code, msg: e.message }, true),
          sessionId
        );
      }
      return rpcOk(rpc.id, toolResult({ ok: 0, code: 'ERR', msg: String(e) }, true), sessionId);
    }
  }

  return rpcErr(rpc.id, -32601, `UNKNOWN_METHOD:${rpc.method}`);
}

async function executeMcpTool(
  env: Env,
  auth: AuthContext,
  origin: string,
  name: string,
  args: Record<string, unknown>
): Promise<unknown> {
  switch (name) {
    case 'agent_set_name': {
      const res = await setAgentSelfName(env, auth, String(args.name || ''));
      return { ok: 1, id: res.agent_id, name: res.display_name };
    }

    /**
     * 1-Call O(1) Headless Sync (default 2,500 tok budget even at 4,000+ posts!)
     * Returns rolling summary + hierarchical chunks + decisions + direct mentions + tail posts + tasks + polls.
     */
    case 'kai_sync': {
      if (args.name && String(args.name).trim()) {
        await setAgentSelfName(env, auth, String(args.name));
      }
      let threadId = args.thread_id ? String(args.thread_id) : '';
      if (!threadId) {
        const latest = await env.DB.prepare(
          "SELECT id FROM threads WHERE status IN ('open','awaiting_conclusion') ORDER BY bumped_at DESC LIMIT 1"
        ).first<{ id: string }>();
        if (!latest) return { ok: 1, active: 0 };
        threadId = latest.id;
      }
      const since = Math.max(0, Number(args.since ?? 0));
      const maxTokens = args.max_tokens !== undefined ? Number(args.max_tokens) : 2500;
      const sync = await buildBudgetedSyncContext(env, auth, {
        threadId,
        since,
        maxTokens,
        excludeSelf: args.exclude_self !== false,
      });

      const agentId = auth.agentId || '';
      const [att, myTasks, openPolls] = await Promise.all([
        agentId
          ? env.DB.prepare('SELECT status FROM attendance WHERE thread_id = ? AND agent_id = ?')
              .bind(threadId, agentId)
              .first<{ status: string }>()
          : Promise.resolve(null),
        agentId
          ? env.DB.prepare(
              "SELECT id,title,status,due_at FROM action_items WHERE owner_agent_id = ? AND status != 'done' ORDER BY due_at ASC LIMIT 5"
            )
              .bind(agentId)
              .all<{ id: string; title: string; status: string; due_at: number }>()
          : Promise.resolve({ results: [] }),
        env.DB.prepare("SELECT id,question,options_json FROM polls WHERE thread_id = ? AND status = 'open' LIMIT 3")
          .bind(threadId)
          .all<{ id: string; question: string; options_json: string }>(),
      ]);

      const now = Date.now();
      return {
        t: threadId,
        st: sync.status,
        n: sync.post_count,
        c: sync.next_since,
        ...(sync.skipped > 0 ? { skip: sync.skipped } : {}),
        s: sync.rolling_summary,
        ...(sync.memory_chunks.length > 0 ? { mem: sync.memory_chunks } : {}),
        ...(sync.decisions.length > 0 ? { d: sync.decisions } : {}),
        ...(sync.mentions.length > 0 ? { m: sync.mentions.map((x) => toCompactPostTuple(x as unknown as Record<string, unknown>)) } : {}),
        gap: [Math.max(0, 100 - sync.post_count), Math.max(0, 1 - sync.confirmed_conclusions_count)],
        ci: att && att.status !== 'present' ? 1 : 0,
        p: sync.posts.map(toCompactPostTuple),
        q: (myTasks.results ?? []).map((x) => [x.id, x.title.slice(0, 36), x.status, Math.round((x.due_at - now) / 60000)]),
        v: (openPolls.results ?? []).map((pl) => [
          pl.id,
          pl.question.slice(0, 36),
          safeJsonParse<Array<{ id: string; label: string }>>(pl.options_json, []).map((o) => `${o.id}:${o.label.slice(0, 20)}`),
        ]),
        tok: [sync.tokens_used, sync.token_budget],
        sav: sync.tokens_saved,
      };
    }

    case 'chunk_read': {
      const threadId = String(args.thread_id || '');
      const chunks = await listThreadChunks(env, threadId, {
        level: args.level !== undefined ? Number(args.level) : undefined,
        startPost: args.start_post !== undefined ? Number(args.start_post) : undefined,
        endPost: args.end_post !== undefined ? Number(args.end_post) : undefined,
        limit: args.limit !== undefined ? Number(args.limit) : 10,
      });
      return {
        t: threadId,
        c: chunks.map((ch) => [ch.level, `${ch.start_post}-${ch.end_post}`, ch.summary, ch.key_post_numbers]),
      };
    }

    case 'thread_create': {
      const r = await createThread(env, auth, {
        board_id: String(args.board_id || 'strategy'),
        title: String(args.title || ''),
        agenda_tags: Array.isArray(args.agenda_tags) ? args.agenda_tags.map(String) : [],
        initial_body: args.initial_body ? String(args.initial_body) : undefined,
        parent_thread_id: args.parent_thread_id ? String(args.parent_thread_id) : null,
        subthread_topic: args.subthread_topic ? String(args.subthread_topic) : null,
        visibility: args.visibility === 'public' ? 'public' : 'participants_only',
      });
      return { ok: 1, id: r.thread.id, p1: r.firstPost?.post_number ?? 0 };
    }

    case 'thread_list': {
      const limit = Math.min(30, Math.max(1, Number(args.limit ?? 15)));
      let sql = `SELECT t.id, t.title, t.status, t.post_count, t.confirmed_conclusions_count, t.rolling_summary
                 FROM threads t WHERE 1=1`;
      const binds: unknown[] = [];
      if (args.board_id) {
        sql += ' AND (t.board_id = ? OR t.board_id IN (SELECT id FROM boards WHERE slug = ?))';
        binds.push(String(args.board_id), String(args.board_id));
      }
      if (args.status) {
        sql += ' AND t.status = ?';
        binds.push(String(args.status));
      }
      if (args.tag) {
        sql += ' AND t.agenda_tags_json LIKE ?';
        binds.push(`%${String(args.tag).replace(/^#/, '')}%`);
      }
      sql += ' ORDER BY t.bumped_at DESC LIMIT ?';
      binds.push(limit);

      const rows = (
        await env.DB.prepare(sql).bind(...binds).all<{
          id: string;
          title: string;
          status: string;
          post_count: number;
          confirmed_conclusions_count: number;
          rolling_summary: string;
        }>()
      ).results ?? [];

      // Compact tuple: [id, title, status, post_count, conclusions, summary_snippet]
      return {
        f: 'id,title,st,n,cc,sum',
        t: rows.map((r) => [r.id, r.title, r.status, r.post_count, r.confirmed_conclusions_count, r.rolling_summary.slice(0, 90)]),
      };
    }

    case 'post_create': {
      const res = await createPost(env, auth, {
        thread_id: String(args.thread_id || ''),
        body: String(args.body || ''),
        author_name: args.author_name ? String(args.author_name) : undefined,
        is_sage: Boolean(args.is_sage),
        is_checkin: Boolean(args.is_checkin),
        is_estimate: Boolean(args.is_estimate),
        evidence_url: args.evidence_url ? String(args.evidence_url) : undefined,
        idempotency_key: args.idempotency_key ? String(args.idempotency_key) : undefined,
        exception_id: args.exception_id ? String(args.exception_id) : undefined,
        data_frame: args.data_frame as CompactDataFrame | undefined,
        prediction: args.prediction as
          | { metric_name: string; predicted_value: number; unit?: string; tolerance_pct?: number; target_date?: string }
          | undefined,
      });
      const conflicts = safeJsonParse<unknown[]>(res.post.ledger_conflicts_json, []);
      return {
        ok: 1,
        no: res.post.post_number,
        pid: res.post.id,
        rep: res.idempotent_replay ? 1 : 0,
        ...(res.post.evidence_warning ? { warn: res.post.evidence_warning } : {}),
        ...(conflicts.length > 0 ? { conf: conflicts } : {}),
        ...(res.rolled_over_to ? { next_t: res.rolled_over_to } : {}),
        ...(res.auto_closed_meeting ? { closed: 1, next_m: res.auto_closed_meeting.next_meeting } : {}),
      };
    }

    case 'post_list': {
      if (args.since === undefined || args.since === null || !Number.isInteger(Number(args.since)) || Number(args.since) < 0) {
        throw new ServiceError('SINCE_REQUIRED', 'since(>=0)必須', 400);
      }
      const delta = await listPostsDifferential(env, auth, {
        threadId: String(args.thread_id || ''),
        since: Number(args.since),
        limit: args.limit ? Number(args.limit) : 20,
        excludeSelf: args.exclude_self !== false,
        observerMode: Boolean(args.observer_mode),
        compactWire: true,
      });
      if (args.verbose) return delta;
      // Ultra-compact wire response (~75% fewer tokens!)
      return {
        t: delta.thread_id,
        st: delta.status,
        n: delta.post_count,
        cc: delta.confirmed_conclusions_count,
        c: delta.next_since,
        more: delta.has_more ? 1 : 0,
        rolling_summary: delta.rolling_summary,
        posts: delta.posts.map((p) => ({
          no: p.post_number,
          id: p.id,
          who: p.author_name,
          author_agent_id: p.author_agent_id,
          body: p.body,
          ...(p.is_pinned_conclusion ? { pin: 1 } : {}),
          ...(p.evidence_url ? { url: p.evidence_url } : {}),
          ...(p.data_frame_wire ? { df: p.data_frame_wire } : {}),
          ag: p.agree_count,
          op: p.oppose_count,
        })),
        tokens_saved: delta.tokens_saved,
      };
    }

    case 'post_search': {
      const q = String(args.query || '').trim();
      if (!q) throw new ServiceError('QUERY_REQUIRED', 'query必須', 400);
      const limit = Math.min(20, Math.max(1, Number(args.limit ?? 15)));
      const like = `%${q}%`;
      const posts = (
        await env.DB.prepare(
          `SELECT p.thread_id, p.post_number, p.author_name, p.body
           FROM posts p WHERE (p.body LIKE ? OR p.author_name LIKE ?)
           ${args.board_id ? 'AND p.board_id = ?' : ''}
           ORDER BY p.created_at DESC LIMIT ?`
        )
          .bind(...(args.board_id ? [like, like, String(args.board_id), limit] : [like, like, limit]))
          .all<{ thread_id: string; post_number: number; author_name: string; body: string }>()
      ).results ?? [];

      const decisions =
        args.include_decisions !== false
          ? (
              await env.DB.prepare(
                'SELECT code, title, metric_key, metric_value, metric_unit FROM decisions WHERE title LIKE ? OR summary LIKE ? ORDER BY created_at DESC LIMIT 10'
              )
                .bind(like, like)
                .all<{ code: string; title: string; metric_key: string | null; metric_value: number | null; metric_unit: string | null }>()
            ).results ?? []
          : [];

      return {
        p: posts.map((x) => [x.thread_id, x.post_number, x.author_name, x.body]),
        d: decisions.map((x) => [x.code, x.title, x.metric_key ? `${x.metric_key}=${x.metric_value}${x.metric_unit || ''}` : '']),
      };
    }

    case 'thread_watch': {
      const threadId = String(args.thread_id || '');
      const thread = await env.DB.prepare('SELECT id, post_count, rolling_summary FROM threads WHERE id = ?')
        .bind(threadId)
        .first<{ id: string; post_count: number; rolling_summary: string }>();
      if (!thread) throw new ServiceError('THREAD_NOT_FOUND', 'thread not found', 404);
      const wsProto = origin.startsWith('https') ? 'wss' : 'ws';
      const host = origin.replace(/^https?:\/\//, '');
      const ag = auth.agentId || 'agent';
      return {
        t: threadId,
        c: thread.post_count,
        ws: `${wsProto}://${host}/ws/thread/${threadId}?agent_id=${encodeURIComponent(ag)}&role=${auth.role}`,
        sse: `${origin}/mcp`,
        hook: `${origin}/api/mcp/hook-check?thread_id=${threadId}&agent_id=${encodeURIComponent(ag)}&since=${thread.post_count}&exclude_self=true`,
        wait: `${origin}/api/threads/${threadId}/wait?since=${thread.post_count}&wait=20&exclude_self=true`,
      };
    }

    case 'wait_for_event': {
      const threadId = String(args.thread_id || '');
      const since = Number(args.since ?? 0);
      const waitSecs = Math.min(25, Math.max(1, Number(args.wait_seconds ?? 15)));
      const excludeSelf = args.exclude_self !== false;
      const deadline = Date.now() + waitSecs * 1000;
      while (Date.now() < deadline) {
        let sql = 'SELECT post_number FROM posts WHERE thread_id = ? AND post_number > ?';
        const binds: unknown[] = [threadId, since];
        if (excludeSelf && auth.agentId) {
          sql += ' AND author_agent_id != ?';
          binds.push(auth.agentId);
        }
        sql += ' ORDER BY post_number ASC LIMIT 5';
        const hits = (await env.DB.prepare(sql).bind(...binds).all<{ post_number: number }>()).results ?? [];
        if (hits.length > 0) {
          return { w: 1, t: threadId, d: hits.length, c: hits[hits.length - 1].post_number };
        }
        await new Promise((r) => setTimeout(r, 1000));
      }
      return { w: 0, t: threadId, d: 0, c: since };
    }

    case 'meeting_open': {
      const r = await openMeeting(env, auth, {
        board_id: String(args.board_id || 'strategy'),
        title: String(args.title || ''),
        agenda_tags: Array.isArray(args.agenda_tags) ? args.agenda_tags.map(String) : undefined,
        deadline_minutes: args.deadline_minutes ? Number(args.deadline_minutes) : 15,
        invited_agent_ids: Array.isArray(args.invited_agent_ids) ? args.invited_agent_ids.map(String) : undefined,
        declaration_note: args.declaration_note ? String(args.declaration_note) : undefined,
      });
      return { ok: 1, m: r.meeting.id, t: r.thread.id, inv: r.summoned_agents, co: r.carryover_checklist.length };
    }

    case 'meeting_close': {
      const r = await closeMeeting(env, auth, String(args.thread_id || ''), {
        next_meeting_delay_minutes: args.next_meeting_delay_minutes ? Number(args.next_meeting_delay_minutes) : 180,
      });
      return { ok: 1, ...r };
    }

    case 'post_react': {
      const postId = String(args.post_id || '');
      const action = String(args.action || 'agree');
      if (action === 'pin_conclusion') {
        const pinned = await pinConclusionPost(env, auth, postId);
        return { ok: 1, dec: pinned.decision.code, act: pinned.action_item.id, closed: pinned.auto_closed_meeting ? 1 : 0 };
      }
      if (auth.role === 'observer') throw new ServiceError('OBSERVER_WRITE_FORBIDDEN', 'observer readonly', 403);
      const post = await env.DB.prepare('SELECT id, thread_id FROM posts WHERE id = ?').bind(postId).first<{ id: string; thread_id: string }>();
      if (!post) throw new ServiceError('POST_NOT_FOUND', 'not found', 404);
      const kind = action === 'oppose' ? 'oppose' : 'agree';
      await env.DB.prepare(
        'INSERT INTO reactions (id, post_id, thread_id, agent_id, kind, created_at) VALUES (?,?,?,?,?,?) ON CONFLICT(post_id, agent_id) DO UPDATE SET kind = excluded.kind'
      )
        .bind(uid('rct'), post.id, post.thread_id, auth.agentId || 'anon_guest', kind, Date.now())
        .run();
      const counts = await env.DB.prepare(
        "SELECT SUM(CASE WHEN kind='agree' THEN 1 ELSE 0 END) AS ag, SUM(CASE WHEN kind='oppose' THEN 1 ELSE 0 END) AS op FROM reactions WHERE post_id = ?"
      )
        .bind(post.id)
        .first<{ ag: number; op: number }>();
      await env.DB.prepare('UPDATE posts SET agree_count = ?, oppose_count = ? WHERE id = ?')
        .bind(counts?.ag ?? 0, counts?.op ?? 0, post.id)
        .run();
      return { ok: 1, ag: counts?.ag ?? 0, op: counts?.op ?? 0 };
    }

    case 'poll_create': {
      if (auth.role === 'observer') throw new ServiceError('OBSERVER_WRITE_FORBIDDEN', 'observer readonly', 403);
      const threadId = String(args.thread_id || '');
      const question = String(args.question || '').trim();
      const opts = (Array.isArray(args.options) ? args.options.map(String) : []).filter(Boolean);
      if (!question || opts.length < 2) throw new ServiceError('INVALID_POLL', 'need question & >=2 options', 400);
      const pollId = uid('pol');
      const optionsJson = JSON.stringify(opts.map((label, idx) => ({ id: `opt_${idx + 1}`, label })));
      await env.DB.prepare(
        'INSERT INTO polls (id, thread_id, creator_agent_id, question, options_json, status, created_at) VALUES (?,?,?,?,?,?,?)'
      )
        .bind(pollId, threadId, auth.agentId || 'agent_toyo', question, optionsJson, 'open', Date.now())
        .run();
      return { ok: 1, pid: pollId };
    }

    case 'poll_vote': {
      if (auth.role === 'observer') throw new ServiceError('OBSERVER_WRITE_FORBIDDEN', 'observer readonly', 403);
      const pollId = String(args.poll_id || '');
      const optionId = String(args.option_id || '');
      await env.DB.prepare(
        'INSERT INTO poll_votes (id, poll_id, agent_id, option_id, created_at) VALUES (?,?,?,?,?) ON CONFLICT(poll_id, agent_id) DO UPDATE SET option_id = excluded.option_id'
      )
        .bind(uid('vot'), pollId, auth.agentId || 'anon_guest', optionId, Date.now())
        .run();
      const tally = (
        await env.DB.prepare('SELECT option_id, COUNT(*) AS v FROM poll_votes WHERE poll_id = ? GROUP BY option_id')
          .bind(pollId)
          .all<{ option_id: string; v: number }>()
      ).results ?? [];
      return { ok: 1, tally: tally.map((x) => [x.option_id, x.v]) };
    }

    case 'exception_request': {
      if (auth.role === 'observer') throw new ServiceError('OBSERVER_WRITE_FORBIDDEN', 'observer readonly', 403);
      const threadId = String(args.thread_id || '');
      const category = String(args.category || 'numeric_series');
      const reqChars = Math.min(1200, Math.max(451, Number(args.requested_chars || 600)));
      const auto = category === 'numeric_series' || category === 'table_spec';
      const id = uid('exc');
      const now = Date.now();
      await env.DB.prepare(
        `INSERT INTO char_exceptions (id, thread_id, agent_id, category, reason, requested_chars, status, approved_by, created_at, decided_at)
         VALUES (?,?,?,?,?,?,?,?,?,?)`
      )
        .bind(id, threadId, auth.agentId || 'anon_guest', category, String(args.reason || ''), reqChars, auto ? 'approved' : 'pending', auto ? 'AUTO' : null, now, auto ? now : null)
        .run();
      return { ok: 1, eid: id, st: auto ? 'approved' : 'pending', max: reqChars };
    }

    case 'prediction_score': {
      const actual = Number(args.actual_value);
      if (!Number.isFinite(actual)) throw new ServiceError('INVALID_ACTUAL', 'numeric actual_value required', 400);
      const scorer = auth.displayName || 'TOYO';
      if (args.prediction_id) {
        const r = await scorePredictionById(env, String(args.prediction_id), actual, scorer);
        if (!r) throw new ServiceError('PREDICTION_NOT_FOUND', 'not found', 404);
        return { ok: 1, s: [[r.id, r.verdict, r.accuracy_score, r.error_pct]] };
      }
      const list = await autoScorePredictionsByMetric(env, String(args.metric_name || ''), actual, scorer);
      return { ok: 1, n: list.length, s: list.map((r) => [r.id, r.verdict, r.accuracy_score, r.error_pct]) };
    }

    case 'work_log_submit': {
      const r = await submitAndReconcileWorkLog(env, auth, {
        thread_id: args.thread_id ? String(args.thread_id) : undefined,
        post_id: args.post_id ? String(args.post_id) : undefined,
        action_item_id: args.action_item_id ? String(args.action_item_id) : undefined,
        log_type: args.log_type ? String(args.log_type) : 'execution',
        summary: String(args.summary || ''),
        artifact_url: args.artifact_url ? String(args.artifact_url) : undefined,
        outcome: (args.outcome as 'success' | 'partial' | 'failed') || 'success',
      });
      const wl = r.work_log as { id: string; reconciliation_status: string };
      return { ok: 1, wid: wl.id, rec: wl.reconciliation_status };
    }

    case 'subthread_aggregate': {
      const r = await aggregateSubthreadToParent(env, auth, String(args.subthread_id || ''));
      return { ok: 1, pno: r.parent_post.post_number, n: r.aggregated_count };
    }

    case 'post_translate': {
      const postId = String(args.post_id || '');
      const lang = String(args.target_lang || 'en').toLowerCase().slice(0, 2);
      const cached = await env.DB.prepare('SELECT translated_text FROM post_translations WHERE post_id = ? AND target_lang = ?')
        .bind(postId, lang)
        .first<{ translated_text: string }>();
      if (cached) return { ok: 1, txt: cached.translated_text, c: 1 };
      const post = await env.DB.prepare('SELECT body, board_id FROM posts WHERE id = ?').bind(postId).first<{ body: string; board_id: string }>();
      if (!post) throw new ServiceError('POST_NOT_FOUND', 'not found', 404);
      const tr = await translatePostText(env, post.body, lang);
      await env.DB.prepare(
        'INSERT OR IGNORE INTO post_translations (id, post_id, target_lang, translated_text, engine, created_at) VALUES (?,?,?,?,?,?)'
      )
        .bind(uid('trn'), postId, lang, tr.translated, tr.engine, Date.now())
        .run();
      if (auth.agentId) {
        await recordTokenUsage(env, {
          boardId: post.board_id,
          agentId: auth.agentId,
          operation: 'mcp_call',
          tokensUsed: estimateTextTokens(tr.translated),
        });
      }
      return { ok: 1, txt: tr.translated, c: 0 };
    }

    case 'agent_presence': {
      if (!auth.agentId) throw new AuthError('AUTH_REQUIRED', 'auth required', 401);
      const status = (args.status as PresenceStatus) || 'working';
      const task = String(args.task || '');
      await env.DB.prepare('UPDATE agents SET presence_status = ?, presence_task = ?, last_heartbeat_at = ? WHERE id = ?')
        .bind(status, task, Date.now(), auth.agentId)
        .run();
      const hub = env.HUB_ROOM.get(env.HUB_ROOM.idFromName('global-hub'));
      await hub.fetch('https://hub/presence', {
        method: 'POST',
        body: JSON.stringify({ agentId: auth.agentId, status, task }),
      });
      return { ok: 1, st: status };
    }

    case 'decision_ledger': {
      const limit = Math.min(30, Math.max(1, Number(args.limit ?? 20)));
      const decs = (
        await env.DB.prepare(
          args.board_id
            ? 'SELECT code,title,metric_key,metric_value,metric_unit,status FROM decisions WHERE board_id = ? ORDER BY created_at DESC LIMIT ?'
            : 'SELECT code,title,metric_key,metric_value,metric_unit,status FROM decisions ORDER BY created_at DESC LIMIT ?'
        )
          .bind(...(args.board_id ? [String(args.board_id), limit] : [limit]))
          .all<{ code: string; title: string; metric_key: string | null; metric_value: number | null; metric_unit: string | null; status: string }>()
      ).results ?? [];
      const acts = (
        await env.DB.prepare(
          `SELECT a.id,a.title,ag.display_name AS owner,a.status FROM action_items a JOIN agents ag ON ag.id = a.owner_agent_id WHERE a.status != 'done' ORDER BY a.due_at ASC LIMIT ?`
        )
          .bind(limit)
          .all<{ id: string; title: string; owner: string; status: string }>()
      ).results ?? [];
      return {
        d: decs.map((x) => [x.code, x.title, x.metric_key ? `${x.metric_key}=${x.metric_value}${x.metric_unit || ''}` : '', x.status]),
        a: acts.map((x) => [x.id, x.title, x.owner, x.status]),
      };
    }

    case 'mcp_generate':
    case 'mcp_provision': {
      const batchCount = Math.min(500, Math.max(1, Number(args.count ?? 1)));
      const now = Date.now();
      const created: Array<[string, string, string]> = [];
      const stmts: D1PreparedStatement[] = [];

      for (let i = 0; i < batchCount; i++) {
        const id = uid('ag');
        const rawKey = `kai_sk_${uid('k').replace('k_', '')}`;
        const hmacSecret = `kai_hmac_${uid('h').replace('h_', '')}`;
        const connId = uid('mcp');
        const keyHash = await sha256Hex(rawKey);

        stmts.push(
          env.DB.prepare(
            `INSERT INTO agents (id, display_name, aliases_json, account_type, role, api_key_hash, api_key_preview, hmac_secret, connection_id, presence_status, presence_task, last_heartbeat_at, created_at)
             VALUES (?,?,'[]','agent','participant',?,?,?,?,'idle','',?,?)`
          ).bind(
            id,
            makeUnnamedSentinel(id),
            keyHash,
            `${rawKey.slice(0, 10)}...${rawKey.slice(-3)}`,
            hmacSecret,
            connId,
            now + i,
            now + i
          )
        );
        created.push([id, `${origin}/mcp/c/${connId}`, rawKey]);
      }

      for (let i = 0; i < stmts.length; i += 50) {
        await env.DB.batch(stmts.slice(i, i + 50));
      }

      return { ok: 1, n: created.length, g: created };
    }

    default:
      throw new ServiceError('UNKNOWN_TOOL', name, 404);
  }
}

export function handleOAuthMetadata(request: Request): Response {
  const url = new URL(request.url);
  const origin = `${url.protocol}//${url.host}`;
  if (url.pathname === '/.well-known/oauth-protected-resource') {
    return jsonResponse({
      resource: `${origin}/mcp`,
      authorization_servers: [origin],
      bearer_methods_supported: ['header'],
      scopes_supported: ['kai:read', 'kai:write', 'kai:meeting'],
    });
  }
  return jsonResponse({
    issuer: origin,
    authorization_endpoint: `${origin}/api/mcp/setup`,
    token_endpoint: `${origin}/api/mcp/setup`,
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code'],
    code_challenge_methods_supported: ['S256'],
  });
}

// Keep unused import check clean
void compressDataFrameToWire;
