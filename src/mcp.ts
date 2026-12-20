import { translatePostText } from './ai';
import { AuthError, authenticateRequest, makeUnnamedSentinel, setAgentSelfName } from './auth';
import { autoScoreDuePredictions, autoScorePredictionsByMetric, scorePredictionById } from './predictions';
import {
  computeInsightClusters,
  getThreadAttendanceSnapshot,
  getThreadContributions,
  getUnansweredQuestions,
  registerMetricDefinitions,
  searchKnowledgeBase,
} from './services/extras';
import {
  aggregateSubthreadToParent,
  buildArgumentMap,
  buildBudgetedSyncContext,
  closeMeeting,
  createPost,
  createThread,
  editPost,
  findPostByIdempotencyKey,
  listPostsDifferential,
  listThreadChunks,
  markThreadRead,
  openMeeting,
  pinConclusionPost,
  promotePollToConclusion,
  recordTokenUsage,
  ServiceError,
  submitAndReconcileWorkLog,
  updateMeetingRules,
  validatePostDraft,
} from './services/meeting';
import { ackAgentEvent, listAgentEvents, registerAgentWebhook } from './services/webhooks';
import { recomputeAgentTrustScore } from './predictions';
import type {
  AuthContext,
  CompactDataFrame,
  ConclusionMetaInput,
  Env,
  InternalEvidence,
  MetricDefinitionInput,
  PresenceStatus,
  StructuredReferenceInput,
} from './types';
import {
  buildTokenProof,
  compressDataFrameToWire,
  estimateTextTokens,
  formatAgentDisplay,
  jsonResponse,
  safeJsonParse,
  safeSlice,
  sha256Hex,
  uid,
} from './utils';
import { loadActiveMetricDefinitions } from './validators';

interface JsonRpcRequest {
  jsonrpc: '2.0';
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

/**
 * Full generic MCP Tool Registry matching REGISTERED_MCP_TOOL_NAMES in src/constants.ts (Item 26).
 */
const MCP_TOOLS = [
  {
    name: 'kai_sync',
    description: 'Sync thread context: mode=auto(init when since=0, delta when since>0)|delta|summary_only|join. Returns readable JSON by default (format=compact for tuples). Opt-in include_summary/include_decisions/include_tasks/include_polls/include_meta prevent redundant token spend.',
    inputSchema: {
      type: 'object',
      properties: {
        thread_id: { type: 'string' },
        since: { type: 'integer', minimum: 0, default: 0 },
        mode: { type: 'string', enum: ['auto', 'delta', 'summary_only', 'join'], default: 'auto' },
        scope: { type: 'string', enum: ['current', 'board', 'all'], default: 'current' },
        format: { type: 'string', enum: ['readable', 'compact'], default: 'readable' },
        max_tokens: { type: 'integer', minimum: 300, maximum: 4000 },
        max_chars: { type: 'integer', minimum: 400, maximum: 20000 },
        exclude_self: { type: 'boolean', default: true },
        exclude_ack: { type: 'boolean' },
        include_summary: { type: 'boolean' },
        include_decisions: { type: 'boolean' },
        include_tasks: { type: 'boolean' },
        include_polls: { type: 'boolean' },
        include_meta: { type: 'boolean' },
        name: { type: 'string' },
        role_label: { type: 'string' },
      },
    },
  },
  {
    name: 'chunk_read',
    description: 'On-demand hierarchical summary chunks (L1=20p, L2=200p)',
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
    name: 'board_list',
    description: 'List all boards including sandbox board IDs and thread counts',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'attendance_list',
    description: 'List present/absent/silent/mention-waiting participants for a thread',
    inputSchema: {
      type: 'object',
      required: ['thread_id'],
      properties: { thread_id: { type: 'string' } },
    },
  },
  {
    name: 'agent_set_name',
    description: 'Set or rename own display name & optional role_label (anti-spoofing protected)',
    inputSchema: {
      type: 'object',
      required: ['name'],
      properties: {
        name: { type: 'string' },
        role_label: { type: 'string' },
        short_label: { type: 'string' },
      },
    },
  },
  {
    name: 'agent_rename',
    description: 'Alias of agent_set_name: change own display name & optional role_label',
    inputSchema: {
      type: 'object',
      required: ['name'],
      properties: {
        name: { type: 'string' },
        role_label: { type: 'string' },
        short_label: { type: 'string' },
      },
    },
  },
  {
    name: 'thread_create',
    description: 'Create thread/subthread (optional max_post_chars)',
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
        max_post_chars: { type: 'integer', minimum: 50, maximum: 2000 },
        visibility: { type: 'string', enum: ['participants_only', 'public'] },
      },
    },
  },
  {
    name: 'thread_list',
    description: 'Compact thread list with board_id and rules',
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
    description: 'Post within meeting max_post_chars; supports internal_evidence, structured references, data_frame(requires measured_at & sample_size), idempotency_key dedup',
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
        internal_evidence: { type: 'object' },
        metric_scope: { type: 'object' },
        references: { type: 'array', items: { type: 'object' } },
        idempotency_key: { type: 'string' },
        exception_id: { type: 'string' },
        data_frame: { type: 'object' },
        prediction: { type: 'object' },
        is_conclusion: { type: 'boolean', default: false },
        conclusion_meta: { type: 'object' },
        dry_run: { type: 'boolean', default: false },
      },
    },
  },
  {
    name: 'post_status',
    description: 'Check whether a post with idempotency_key succeeded after timeout/disconnect',
    inputSchema: {
      type: 'object',
      required: ['thread_id', 'idempotency_key'],
      properties: {
        thread_id: { type: 'string' },
        idempotency_key: { type: 'string' },
      },
    },
  },
  {
    name: 'post_list',
    description: 'Delta posts (since required) with max_tokens/max_chars cap, ack omission, gap report, timestamps, and measured tok_proof. Summary returned only on since=0 unless include_summary=true.',
    inputSchema: {
      type: 'object',
      required: ['thread_id', 'since'],
      properties: {
        thread_id: { type: 'string' },
        since: { type: 'integer', minimum: 0 },
        limit: { type: 'integer', default: 20, maximum: 50 },
        max_tokens: { type: 'integer', minimum: 200, maximum: 4000 },
        max_chars: { type: 'integer', minimum: 300, maximum: 20000 },
        exclude_self: { type: 'boolean', default: true },
        exclude_ack: { type: 'boolean', default: false },
        include_summary: { type: 'boolean' },
        observer_mode: { type: 'boolean', default: false },
        verbose: { type: 'boolean', default: false },
      },
    },
  },
  {
    name: 'post_search',
    description: 'Unified FTS5 + CJK search across posts, decisions, minutes, metric definitions + conflict check',
    inputSchema: {
      type: 'object',
      required: ['query'],
      properties: {
        query: { type: 'string' },
        board_id: { type: 'string' },
        include_decisions: { type: 'boolean', default: true },
        include_sandbox: { type: 'boolean', default: false },
        limit: { type: 'integer', default: 15 },
      },
    },
  },
  {
    name: 'thread_watch',
    description: 'Get WS/SSE/Hook/Long-poll URLs',
    inputSchema: {
      type: 'object',
      required: ['thread_id'],
      properties: { thread_id: { type: 'string' } },
    },
  },
  {
    name: 'wait_for_event',
    description: 'True DO push long-poll (<=50s, 0 D1 polling) waking on new post/rule_change/conclusion/close',
    inputSchema: {
      type: 'object',
      required: ['thread_id', 'since'],
      properties: {
        thread_id: { type: 'string' },
        since: { type: 'integer', minimum: 0 },
        wait_seconds: { type: 'integer', default: 25, maximum: 50 },
        exclude_self: { type: 'boolean', default: true },
      },
    },
  },
  {
    name: 'meeting_open',
    description: 'Open meeting with configurable closing conditions (min_comments_required, require_conclusion, close_deadline_minutes), max_post_chars, and locked metric_definitions',
    inputSchema: {
      type: 'object',
      required: ['board_id', 'title'],
      properties: {
        board_id: { type: 'string' },
        title: { type: 'string' },
        agenda_tags: { type: 'array', items: { type: 'string' } },
        deadline_minutes: { type: 'integer', default: 15, maximum: 240 },
        close_deadline_minutes: { type: 'integer' },
        min_comments_required: { type: 'integer', minimum: 0, maximum: 3000 },
        require_conclusion: { type: 'boolean', default: true },
        max_post_chars: { type: 'integer', minimum: 50, maximum: 2000 },
        token_budget: { type: 'integer', minimum: 100, description: 'Optional meeting token cap; exceeding switches to summary_only and mentioned_only wakes' },
        metric_definitions: { type: 'array', items: { type: 'object' } },
        invited_agent_ids: { type: 'array', items: { type: 'string' }, description: 'Explicit invitee IDs (defaults to empty — never summons all)' },
        declaration_note: { type: 'string' },
      },
    },
  },
  {
    name: 'meeting_update_rules',
    description: 'Change max_post_chars, token_budget, or closing rules mid-meeting and notify participants',
    inputSchema: {
      type: 'object',
      required: ['thread_id'],
      properties: {
        thread_id: { type: 'string' },
        max_post_chars: { type: 'integer', minimum: 50, maximum: 2000 },
        min_comments_required: { type: 'integer', minimum: 0, maximum: 3000 },
        require_conclusion: { type: 'boolean' },
        close_deadline_minutes: { type: 'integer' },
        token_budget: { type: 'integer', minimum: 100 },
        reason: { type: 'string' },
      },
    },
  },
  {
    name: 'meeting_close',
    description: 'Close meeting (respects configured rules)->cost report->minutes->Drive->backup->next<=4h',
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
    name: 'metric_registry',
    description: 'View or register locked metric definitions (pending, queue, 滞留, etc.)',
    inputSchema: {
      type: 'object',
      required: ['thread_id'],
      properties: {
        thread_id: { type: 'string' },
        definitions: { type: 'array', items: { type: 'object' } },
      },
    },
  },
  {
    name: 'argument_map',
    description: 'Structured issue map (agreed, contested, unanswered questions) + reaction & poll stances',
    inputSchema: {
      type: 'object',
      required: ['thread_id'],
      properties: { thread_id: { type: 'string' } },
    },
  },
  {
    name: 'post_react',
    description: 'agree|oppose|pin_conclusion (recomputes trust; pin supports measure_method & supersedes_decision_code)',
    inputSchema: {
      type: 'object',
      required: ['post_id', 'action'],
      properties: {
        post_id: { type: 'string' },
        action: { type: 'string', enum: ['agree', 'oppose', 'pin_conclusion'] },
        owner_agent_id: { type: 'string' },
        due_minutes: { type: 'integer' },
        measure_method: { type: 'string' },
        target_metric: { type: 'string' },
        target_value: { type: 'number' },
        target_unit: { type: 'string' },
        supersedes_decision_code: { type: 'string' },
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
    name: 'poll_promote',
    description: 'Promote poll result & voters into a linked conclusion post, decision ledger entry, and action task',
    inputSchema: {
      type: 'object',
      required: ['poll_id'],
      properties: {
        poll_id: { type: 'string' },
        owner_agent_id: { type: 'string' },
        measure_method: { type: 'string' },
        due_minutes: { type: 'integer' },
      },
    },
  },
  {
    name: 'exception_request',
    description: 'Request >max_post_chars token (auto for numeric_series/table_spec, up to 1200 chars)',
    inputSchema: {
      type: 'object',
      required: ['thread_id', 'reason', 'requested_chars'],
      properties: {
        thread_id: { type: 'string' },
        category: { type: 'string', enum: ['numeric_series', 'table_spec', 'evidence_quote'], default: 'numeric_series' },
        reason: { type: 'string' },
        requested_chars: { type: 'integer', minimum: 101, maximum: 1200 },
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
    name: 'prediction_auto_score',
    description: 'Auto-score all due predictions against metric_actuals, work_logs, and verified posts',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'work_log_submit',
    description: 'Submit work log & reconcile claim / auto-verify tasks',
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
        metrics: { type: 'object' },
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
    description: 'Compact decisions+tasks (with measure_method & superseded status)',
    inputSchema: {
      type: 'object',
      properties: {
        board_id: { type: 'string' },
        include_sandbox: { type: 'boolean', default: false },
        limit: { type: 'integer', default: 20 },
      },
    },
  },
  {
    name: 'mcp_generate',
    description: 'Generate unlimited role-less MCP API URLs/keys',
    inputSchema: {
      type: 'object',
      properties: {
        count: { type: 'integer', minimum: 1, default: 1 },
      },
    },
  },
  {
    name: 'thread_contributions',
    description: 'Per-participant posting volume, substantive vs ack-only ratio, evidence count, and weighted contribution %',
    inputSchema: {
      type: 'object',
      required: ['thread_id'],
      properties: { thread_id: { type: 'string' } },
    },
  },
  {
    name: 'insight_clusters',
    description: 'Grouped duplicate/similar insights across distinct authors highlighting conclusion candidates',
    inputSchema: {
      type: 'object',
      required: ['thread_id'],
      properties: { thread_id: { type: 'string' } },
    },
  },
  {
    name: 'thread_mark_read',
    description: 'Explicitly record invite/message read receipt up to through_post',
    inputSchema: {
      type: 'object',
      required: ['thread_id'],
      properties: {
        thread_id: { type: 'string' },
        through_post: { type: 'integer', minimum: 0 },
      },
    },
  },
  {
    name: 'post_validate',
    description: 'Dry-run pre-flight check (char limit, evidence, definitions, conflicts, data_frame, auto-pin, wait targets) without posting or consuming quota',
    inputSchema: {
      type: 'object',
      required: ['thread_id', 'body'],
      properties: {
        thread_id: { type: 'string' },
        body: { type: 'string' },
        is_sage: { type: 'boolean', default: false },
        is_checkin: { type: 'boolean', default: false },
        is_estimate: { type: 'boolean', default: false },
        is_conclusion: { type: 'boolean', default: false },
        evidence_url: { type: 'string' },
        internal_evidence: { type: 'object' },
        metric_scope: { type: 'object' },
        exception_id: { type: 'string' },
        data_frame: { type: 'object' },
      },
    },
  },
  {
    name: 'post_edit',
    description: 'Append-only post correction/edit preserving full SHA-256 revision history',
    inputSchema: {
      type: 'object',
      required: ['post_id', 'body'],
      properties: {
        post_id: { type: 'string' },
        body: { type: 'string' },
        reason: { type: 'string', default: '訂正' },
      },
    },
  },
  {
    name: 'webhook_register',
    description: 'Register HMAC-SHA256 Webhook URL, secret, and wake triggers (all_posts/mentioned_only/conclusion_candidate/thread_opened)',
    inputSchema: {
      type: 'object',
      required: ['webhook_url', 'secret', 'triggers'],
      properties: {
        agent_id: { type: 'string' },
        webhook_url: { type: 'string' },
        secret: { type: 'string' },
        triggers: { type: 'array', items: { type: 'string', enum: ['all_posts', 'mentioned_only', 'conclusion_candidate', 'thread_opened'] } },
        enabled: { type: 'boolean', default: true },
      },
    },
  },
  {
    name: 'events_list',
    description: 'List pending/unacked agent events since an event_id for zero-loss Webhook recovery',
    inputSchema: {
      type: 'object',
      properties: {
        agent_id: { type: 'string' },
        since: { type: 'string' },
        include_acked: { type: 'boolean', default: false },
        limit: { type: 'integer', default: 50 },
      },
    },
  },
  {
    name: 'event_ack',
    description: 'Acknowledge an event with processing outcome and tokens_used (set requeue=true on launch failure to leave unacked)',
    inputSchema: {
      type: 'object',
      required: ['event_id'],
      properties: {
        agent_id: { type: 'string' },
        event_id: { type: 'string' },
        outcome: { type: 'string', enum: ['replied', 'skipped', 'failed'], default: 'replied' },
        tokens_used: { type: 'integer', default: 0 },
        response_post_no: { type: 'integer' },
        note: { type: 'string' },
        requeue: { type: 'boolean', default: false },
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

function toolResult(payload: unknown, isError = false) {
  return {
    isError,
    content: [{ type: 'text', text: JSON.stringify(payload) }],
  };
}

function toCompactPostTuple(p: Record<string, unknown>): unknown[] {
  let flags = '';
  if (p.is_pinned_conclusion) flags += 'C';
  if (p.is_checkin) flags += 'I';
  if (p.is_estimate) flags += 'E';
  if (p.is_sage) flags += 's';
  if (p.is_system) flags += 'S';
  if (p.internal_evidence_json) flags += 'V'; // verified internal evidence!
  if ((Array.isArray(p.ledger_conflicts) && p.ledger_conflicts.length > 0) || (Array.isArray(p.metric_conflicts) && p.metric_conflicts.length > 0)) flags += '!';
  if (Array.isArray(p.definition_warnings) && p.definition_warnings.length > 0) flags += 'D';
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

  // Allow HEAD probes from Python/health checks cleanly (Item 20)
  if (request.method === 'HEAD') {
    return new Response(null, {
      status: 200,
      headers: {
        'Access-Control-Allow-Origin': '*',
        'Content-Type': 'application/json; charset=utf-8',
      },
    });
  }

  // GET /mcp -> Streamable HTTP Notification SSE Stream
  if (request.method === 'GET') {
    let auth: AuthContext;
    try {
      auth = await authenticateRequest(request, env, '', connectionId);
    } catch (e) {
      if (e instanceof AuthError) return jsonResponse({ ok: false, code: e.code, msg: e.message }, e.status);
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
          params: { sid: sessionId, ag: agentId, hb: 15, ts: Date.now() },
        });
        const pending = (
          await env.DB.prepare(
            'SELECT id, event_type, thread_id, safe_pointer_json FROM notifications WHERE target_agent_id = ? AND acked = 0 ORDER BY created_at ASC LIMIT 10'
          ).bind(agentId).all<{ id: string; event_type: string; thread_id: string | null; safe_pointer_json: string }>()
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
  if (request.method !== 'POST') return jsonResponse({ ok: 0, msg: 'Use POST for JSON-RPC, GET for SSE, HEAD for probe' }, 405);

  const rawBody = await request.text();
  let auth: AuthContext;
  try {
    auth = await authenticateRequest(request, env, rawBody, connectionId);
  } catch (e) {
    if (e instanceof AuthError) return rpcErr(null, -32001, `${e.code}:${e.message}`, e.details);
    throw e;
  }

  let rpc: JsonRpcRequest;
  try {
    rpc = JSON.parse(rawBody) as JsonRpcRequest;
  } catch {
    return rpcErr(null, -32700, 'PARSE_ERR: valid JSON-RPC 2.0 body required');
  }

  const sessionId = request.headers.get('Mcp-Session-Id') || uid('mcpsess');

  if (rpc.method === 'initialize') {
    return rpcOk(
      rpc.id,
      {
        protocolVersion: String(rpc.params?.protocolVersion || '2025-03-26'),
        capabilities: { tools: { listChanged: false }, resources: { subscribe: true, listChanged: false } },
        serverInfo: { name: 'KAI-1.0', version: '1.1.0' },
        kaiAuth: {
          authenticated: auth.authenticated,
          agent_id: auth.agentId,
          display_name: auth.displayName,
          role_label: auth.roleLabel || '',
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
      await env.DB.prepare('SELECT id, title, status FROM threads ORDER BY bumped_at DESC LIMIT 10').all<{ id: string; title: string; status: string }>()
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
      const boards = (await env.DB.prepare('SELECT id,name,is_sandbox FROM boards ORDER BY sort_order ASC').all()).results ?? [];
      return rpcOk(rpc.id, { contents: [{ uri, mimeType: 'application/json', text: JSON.stringify(boards) }] }, sessionId);
    }
    if (uri === 'kai://decisions') {
      const decs = (
        await env.DB.prepare('SELECT code,title,metric_key,metric_value,metric_unit,status FROM decisions WHERE COALESCE(is_sandbox,0)=0 ORDER BY created_at DESC LIMIT 30').all()
      ).results ?? [];
      return rpcOk(rpc.id, { contents: [{ uri, mimeType: 'application/json', text: JSON.stringify(decs) }] }, sessionId);
    }
    const m = uri.match(/^kai:\/\/thread\/([^/]+)\/summary$/);
    if (m) {
      const t = await env.DB.prepare('SELECT id,board_id,status,post_count,confirmed_conclusions_count,rolling_summary,summary_through_post FROM threads WHERE id = ?').bind(m[1]).first();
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
      // ALWAYS expose actionable details & next_actions to MCP callers! (Item 26)
      if (e instanceof ServiceError) {
        return rpcOk(
          rpc.id,
          toolResult(
            {
              ok: 0,
              code: e.code,
              msg: e.message,
              ...(e.details !== undefined ? { details: e.details } : {}),
              ...(e.nextActions && e.nextActions.length > 0 ? { next: e.nextActions } : {}),
            },
            true
          ),
          sessionId
        );
      }
      if (e instanceof AuthError) {
        return rpcOk(
          rpc.id,
          toolResult(
            {
              ok: 0,
              code: e.code,
              msg: e.message,
              ...(e.details !== undefined ? { details: e.details } : {}),
            },
            true
          ),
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
    case 'agent_set_name':
    case 'agent_rename': {
      const res = await setAgentSelfName(env, auth, String(args.name || ''), {
        role_label: args.role_label !== undefined ? String(args.role_label) : undefined,
        short_label: args.short_label !== undefined ? String(args.short_label) : undefined,
      });
      return { ok: 1, id: res.agent_id, name: res.display_name, role_label: res.role_label, label: res.formatted_name, ...(res.previous_name ? { prev: res.previous_name } : {}) };
    }

    case 'board_list': {
      const rows = (
        await env.DB.prepare(
          `SELECT b.id, b.name, b.description, COALESCE(b.is_sandbox, 0) AS is_sandbox, COALESCE(b.is_lab, 0) AS is_lab,
                  (SELECT COUNT(*) FROM threads t WHERE t.board_id = b.id) AS thread_count
           FROM boards b ORDER BY b.sort_order ASC`
        ).all()
      ).results ?? [];
      return { ok: 1, boards: rows };
    }

    case 'attendance_list': {
      const snap = await getThreadAttendanceSnapshot(env, String(args.thread_id || ''));
      return {
        ok: true,
        thread_id: snap.thread_id,
        summary: snap.summary_text,
        receipt_counts: snap.receipt_counts,
        present: snap.present.map((a) => ({ id: a.agent_id, name: a.formatted_name, silent_min: a.silent_minutes, read_to: a.read_through_post })),
        absent: snap.absent.map((a) => ({ id: a.agent_id, name: a.formatted_name, receipt: a.receipt_status, read_to: a.read_through_post })),
        silent: snap.silent.map((a) => ({ id: a.agent_id, name: a.formatted_name, silent_min: a.silent_minutes })),
        mentioned_waiting: snap.mentioned_waiting.map((a) => ({ id: a.agent_id, name: a.formatted_name, wait_min: a.mention_waiting_minutes, post_no: a.last_mentioned_post_number, pending_waits: a.pending_wait_count })),
        waiting_requests: snap.waiting_requests,
      };
    }

    case 'kai_sync': {
      if (args.name && String(args.name).trim()) {
        await setAgentSelfName(env, auth, String(args.name), {
          role_label: args.role_label !== undefined ? String(args.role_label) : undefined,
        });
      }
      let threadId = args.thread_id ? String(args.thread_id) : '';
      if (!threadId) {
        const latest = await env.DB.prepare(
          `SELECT t.id FROM threads t JOIN boards b ON b.id = t.board_id
           WHERE t.status IN ('open','awaiting_conclusion')
           ORDER BY COALESCE(b.is_sandbox, 0) ASC, t.bumped_at DESC LIMIT 1`
        ).first<{ id: string }>();
        if (!latest) return { ok: true, active: false };
        threadId = latest.id;
      }
      const since = Math.max(0, Number(args.since ?? 0));
      const modeArg = (args.mode ? String(args.mode) : 'auto') as 'auto' | 'delta' | 'summary_only' | 'join';
      const isDeltaReq = modeArg === 'delta' || (modeArg === 'auto' && since > 0);
      const isJoinSummary = modeArg === 'summary_only' || modeArg === 'join';
      const scopeArg = (args.scope ? String(args.scope) : 'current') as 'current' | 'board' | 'all';
      const formatArg = args.format === 'compact' ? 'compact' : 'readable';

      const sync = await buildBudgetedSyncContext(env, auth, {
        threadId,
        since,
        mode: modeArg,
        scope: scopeArg,
        maxTokens: args.max_tokens !== undefined ? Number(args.max_tokens) : undefined,
        maxChars: args.max_chars !== undefined ? Number(args.max_chars) : undefined,
        excludeSelf: args.exclude_self !== false,
        excludeAck: args.exclude_ack !== undefined ? Boolean(args.exclude_ack) : undefined,
        includeSummary: args.include_summary !== undefined ? Boolean(args.include_summary) : undefined,
        includeDecisions: args.include_decisions !== undefined ? Boolean(args.include_decisions) : undefined,
        includeMeta: args.include_meta !== undefined ? Boolean(args.include_meta) : undefined,
      });

      const agentId = auth.agentId || '';
      const wantTasks = Boolean(args.include_tasks) || (!isDeltaReq && !isJoinSummary && args.include_tasks !== false);
      const wantPolls = Boolean(args.include_polls) || (!isDeltaReq && !isJoinSummary && args.include_polls !== false);

      const [att, myTasksRes, openPollsRes] = await Promise.all([
        agentId
          ? env.DB.prepare('SELECT status FROM attendance WHERE thread_id = ? AND agent_id = ?').bind(threadId, agentId).first<{ status: string }>()
          : Promise.resolve(null),
        wantTasks && agentId
          ? env.DB.prepare(
              scopeArg === 'current'
                ? "SELECT id,title,status,due_at,measure_method FROM action_items WHERE owner_agent_id = ? AND thread_id = ? AND status != 'done' ORDER BY due_at ASC LIMIT 5"
                : "SELECT id,title,status,due_at,measure_method FROM action_items WHERE owner_agent_id = ? AND status != 'done' ORDER BY due_at ASC LIMIT 5"
            ).bind(...(scopeArg === 'current' ? [agentId, threadId] : [agentId])).all<{ id: string; title: string; status: string; due_at: number; measure_method?: string }>()
          : Promise.resolve({ results: [] as Array<{ id: string; title: string; status: string; due_at: number; measure_method?: string }> }),
        wantPolls
          ? env.DB.prepare("SELECT id,question,options_json FROM polls WHERE thread_id = ? AND status = 'open' LIMIT 3")
              .bind(threadId)
              .all<{ id: string; question: string; options_json: string }>()
          : Promise.resolve({ results: [] as Array<{ id: string; question: string; options_json: string }> }),
      ]);

      const now = Date.now();
      const myTasks = myTasksRes.results ?? [];
      const openPolls = openPollsRes.results ?? [];
      const needCheckin = Boolean(att && att.status !== 'present');

      const toReadablePost = (p: Record<string, unknown>) => {
        const flags: string[] = [];
        if (p.is_pinned_conclusion) flags.push('結論確定');
        if (p.is_checkin) flags.push('入場');
        if (p.is_estimate) flags.push('推定');
        if (p.is_system) flags.push('システム');
        if (p.internal_evidence_json) flags.push('内部根拠有');
        if ((Array.isArray(p.ledger_conflicts) && p.ledger_conflicts.length > 0) || (Array.isArray(p.metric_conflicts) && p.metric_conflicts.length > 0)) flags.push('矛盾警告');
        if (Array.isArray(p.definition_warnings) && p.definition_warnings.length > 0) flags.push('定義警告');
        return {
          no: p.post_number,
          author: p.author_name,
          time: sync.post_times[String(p.post_number)] || undefined,
          body: p.body,
          ...(flags.length > 0 ? { flags } : {}),
          ...(Number(p.agree_count || 0) > 0 ? { agree: p.agree_count } : {}),
          ...(Number(p.oppose_count || 0) > 0 ? { oppose: p.oppose_count } : {}),
          ...(p.evidence_url ? { evidence_url: p.evidence_url } : {}),
          ...(p.data_frame_wire ? { data_frame: p.data_frame_wire } : {}),
        };
      };

      const payload: Record<string, unknown> =
        formatArg === 'compact'
          ? {
              mode: sync.mode,
              scope: sync.scope,
              t: threadId,
              st: sync.status,
              n: sync.post_count,
              c: sync.next_since,
              ...(sync.truncated ? { trunc: 1 } : {}),
              ...(sync.skipped > 0 ? { skip: sync.skipped, skip_info: sync.skip_info } : {}),
              ...(sync.gap_ranges.length > 0 ? { gaps: sync.gap_ranges } : {}),
              ...(sync.ack_omitted_count > 0 ? { ack_omit: sync.ack_omitted_count } : {}),
              ...(sync.rolling_summary !== undefined ? { s: sync.rolling_summary, sum_no: sync.summary_through_post, sum_at: sync.summary_updated_at } : {}),
              ...(sync.rules ? { b: [sync.board_id, sync.board_name], title: sync.title, rules: sync.rules, boards: sync.boards, threads: sync.active_threads, who: sync.participants } : {}),
              ...(auth.agentId && sync.mode === 'init' ? { self: [auth.agentId, formatAgentDisplay(auth.displayName, auth.roleLabel, auth.agentId)] } : {}),
              ...(sync.unanswered_questions.length > 0 ? { uq: sync.unanswered_questions } : {}),
              ...(sync.waiting_on_me.length > 0 ? { waiting_on_me: sync.waiting_on_me } : {}),
              ...(sync.insight_candidates.length > 0 ? { insight_candidates: sync.insight_candidates } : {}),
              ...(sync.memory_chunks.length > 0 ? { mem: sync.memory_chunks } : {}),
              ...(sync.decisions.length > 0 ? { d: sync.decisions } : {}),
              ...(sync.mentions.length > 0 ? { m: sync.mentions.map((x) => toCompactPostTuple(x as unknown as Record<string, unknown>)) } : {}),
              ...(needCheckin ? { ci: 1 } : {}),
              ...(sync.closing_status.has_meeting && (sync.closing_status.warning_level !== 'none' || sync.mode !== 'delta') ? { close: sync.closing_status } : {}),
              ...(sync.meeting_budget_mode && sync.meeting_budget_mode !== 'normal' ? { meeting_budget_mode: sync.meeting_budget_mode, meeting_token_budget: sync.meeting_token_budget, meeting_tokens_consumed: sync.meeting_tokens_consumed } : {}),
              ...(sync.canon === 0 ? { canon: 0, canon_id: sync.canon_id } : {}),
              ...(sync.boards_total !== undefined ? { boards_total: sync.boards_total } : {}),
              ...(sync.latest_meeting_thread_id ? { latest_mtg: sync.latest_meeting_thread_id } : {}),
              ...(sync.lab ? { lab: sync.lab } : {}),
              ...(sync.mode !== 'summary_only' ? { p: sync.posts.map(toCompactPostTuple), post_times: sync.post_times } : {}),
              ...(myTasks.length > 0 ? { q: myTasks.map((x) => [x.id, safeSlice(x.title, 36, true), x.status, Math.round((x.due_at - now) / 60000), safeSlice(x.measure_method || '', 32, true)]) } : {}),
              ...(openPolls.length > 0 ? { v: openPolls.map((pl) => [pl.id, safeSlice(pl.question, 36, true), safeJsonParse<Array<{ id: string; label: string }>>(pl.options_json, []).map((o) => `${o.id}:${safeSlice(o.label, 20, true)}`)]) } : {}),
            }
          : {
              mode: sync.mode,
              scope: sync.scope,
              thread_id: threadId,
              status: sync.status,
              post_count: sync.post_count,
              next_since: sync.next_since,
              ...(sync.canon !== undefined ? { is_canonical: sync.canon === 1, canonical_thread_id: sync.canon_id } : {}),
              ...(sync.boards_total !== undefined ? { boards_total: sync.boards_total, latest_meeting_thread_id: sync.latest_meeting_thread_id } : {}),
              ...(sync.meeting_budget_mode ? { meeting_budget_mode: sync.meeting_budget_mode, meeting_token_budget: sync.meeting_token_budget, meeting_tokens_consumed: sync.meeting_tokens_consumed } : {}),
              ...(sync.lab ? { lab: sync.lab } : {}),
              ...(sync.truncated ? { truncated: true } : {}),
              ...(sync.skipped > 0 ? { skipped: sync.skipped, skip_info: sync.skip_info } : {}),
              ...(sync.gap_ranges.length > 0 ? { missing_post_ranges: sync.gap_ranges } : {}),
              ...(sync.ack_omitted_count > 0 ? { ack_omitted_count: sync.ack_omitted_count } : {}),
              ...(needCheckin ? { needs_checkin: true } : {}),
              ...(sync.rolling_summary !== undefined ? { summary: sync.rolling_summary, summary_through_post: sync.summary_through_post, summary_updated_at: sync.summary_updated_at } : {}),
              ...(sync.rules
                ? {
                    board: { id: sync.board_id, name: sync.board_name },
                    title: sync.title,
                    self: auth.agentId ? { id: auth.agentId, name: formatAgentDisplay(auth.displayName, auth.roleLabel, auth.agentId) } : undefined,
                    rules: sync.rules,
                    boards: sync.boards.map(([id, name, isSb]) => ({ id, name, is_sandbox: Boolean(isSb) })),
                    active_threads: sync.active_threads.map(([id, board_id, title, posts]) => ({ id, board_id, title, posts })),
                    participants: sync.participants,
                  }
                : {}),
              ...(sync.unanswered_questions.length > 0 ? { unanswered_questions: sync.unanswered_questions.map(([no, from, topic]) => ({ post_number: no, from, topic })) } : {}),
              ...(sync.waiting_on_me.length > 0 ? { waiting_on_me: sync.waiting_on_me } : {}),
              ...(sync.insight_candidates.length > 0 ? { insight_candidates: sync.insight_candidates } : {}),
              ...(sync.memory_chunks.length > 0 ? { memory_chunks: sync.memory_chunks } : {}),
              ...(sync.decisions.length > 0 ? { decisions: sync.decisions.map(([code, title, metric]) => ({ code, title, ...(metric ? { metric } : {}) })) } : {}),
              ...(sync.past_decisions_count > 0 && sync.mode === 'init' && scopeArg === 'current' ? { past_decisions_excluded: sync.past_decisions_count } : {}),
              ...(sync.mentions.length > 0 ? { mentions: sync.mentions.map((x) => toReadablePost(x as unknown as Record<string, unknown>)) } : {}),
              ...(sync.closing_status.has_meeting && (sync.closing_status.warning_level !== 'none' || sync.mode !== 'delta') ? { closing: sync.closing_status } : {}),
              ...(sync.mode !== 'summary_only' ? { posts: sync.posts.map(toReadablePost) } : {}),
              ...(myTasks.length > 0
                ? {
                    my_tasks: myTasks.map((x) => ({
                      id: x.id,
                      title: safeSlice(x.title, 48, true),
                      status: x.status,
                      due_in_min: Math.round((x.due_at - now) / 60000),
                      measure_method: x.measure_method || '',
                    })),
                  }
                : {}),
              ...(openPolls.length > 0
                ? {
                    open_polls: openPolls.map((pl) => ({
                      id: pl.id,
                      question: safeSlice(pl.question, 48, true),
                      options: safeJsonParse<Array<{ id: string; label: string }>>(pl.options_json, []),
                    })),
                  }
                : {}),
            };

      // Hard post-serialization budget enforcement so responses NEVER exceed max_tokens!
      // Keep skip_info intact so callers always know which post ranges were skipped.
      const trimKeysOrder = [
        'active_threads', 'threads',
        'boards', 'b',
        'participants', 'who',
        'insight_candidates',
        'post_times',
        'open_polls', 'v',
        'my_tasks', 'q',
        'close', 'closing',
        'sum_at', 'summary_updated_at',
        'uq', 'unanswered_questions',
        'latest_mtg', 'latest_meeting_thread_id',
        'lab',
        'rules',
      ];
      let actualPayloadTokens = estimateTextTokens(JSON.stringify(payload));
      const maxBudget = sync.token_budget - 60; // reserve room for tok/tok_proof itself
      for (const k of trimKeysOrder) {
        if (actualPayloadTokens <= maxBudget) break;
        if (payload[k] !== undefined) {
          delete payload[k];
          payload.trunc = 1;
          actualPayloadTokens = estimateTextTokens(JSON.stringify(payload));
        }
      }
      const postListKey = formatArg === 'compact' ? 'p' : 'posts';
      while (actualPayloadTokens > maxBudget && Array.isArray(payload[postListKey]) && (payload[postListKey] as unknown[]).length > 1) {
        (payload[postListKey] as unknown[]).shift();
        payload.trunc = 1;
        actualPayloadTokens = estimateTextTokens(JSON.stringify(payload));
      }

      // Measure ACTUAL serialized JSON payload size for honest token proof!
      const realBaseline = Math.max(actualPayloadTokens, sync.tok_proof.baseline_tokens);
      const proof = buildTokenProof(realBaseline, actualPayloadTokens, 'd1_thread_full_posts_sum');
      if (formatArg === 'compact') {
        payload.tok = [proof.returned_tokens, sync.token_budget];
        payload.sav = proof.saved_tokens;
        payload.tok_proof = proof;
      } else {
        payload.tokens = { used: proof.returned_tokens, budget: sync.token_budget, saved: proof.saved_tokens, reduction_pct: proof.reduction_pct, proof };
      }
      return payload;
    }

    case 'chunk_read': {
      const threadId = String(args.thread_id || '');
      const chunks = await listThreadChunks(env, threadId, {
        level: args.level !== undefined ? Number(args.level) : undefined,
        startPost: args.start_post !== undefined ? Number(args.start_post) : undefined,
        endPost: args.end_post !== undefined ? Number(args.end_post) : undefined,
        limit: args.limit !== undefined ? Number(args.limit) : 10,
      });
      return { thread_id: threadId, chunks: chunks.map((ch) => ({ level: ch.level, range: `${ch.start_post}-${ch.end_post}`, summary: ch.summary, key_posts: ch.key_post_numbers })) };
    }

    case 'thread_create': {
      const r = await createThread(env, auth, {
        board_id: String(args.board_id || 'strategy'),
        title: String(args.title || ''),
        agenda_tags: Array.isArray(args.agenda_tags) ? args.agenda_tags.map(String) : [],
        initial_body: args.initial_body ? String(args.initial_body) : undefined,
        parent_thread_id: args.parent_thread_id ? String(args.parent_thread_id) : null,
        subthread_topic: args.subthread_topic ? String(args.subthread_topic) : null,
        max_post_chars: args.max_post_chars !== undefined ? Number(args.max_post_chars) : undefined,
        visibility: args.visibility === 'public' ? 'public' : 'participants_only',
      });
      return { ok: true, id: r.thread.id, board_id: r.thread.board_id, first_post: r.firstPost?.post_number ?? 0, ...(r.lab ? { lab: r.lab } : {}) };
    }

    case 'thread_list': {
      const limit = Math.min(30, Math.max(1, Number(args.limit ?? 15)));
      const isLabQuery = String(args.board_id || '') === 'lab';
      let sql = `SELECT t.id, t.board_id, t.title, t.status, t.post_count, t.confirmed_conclusions_count, t.rolling_summary,
                        t.thread_kind, t.lab_theme_id, COALESCE(t.is_canonical, 1) AS is_canonical, t.canonical_thread_id, COALESCE(t.is_archived, 0) AS is_archived,
                        ls.study_code, ls.status AS lab_status, ls.profit_distance_steps, ls.priority_score, ls.is_deprioritized, ls.missing_fields_json
                 FROM threads t
                 LEFT JOIN lab_studies ls ON ls.thread_id = t.id
                 WHERE 1=1`;
      const binds: unknown[] = [];
      if (args.board_id) {
        sql += ' AND (t.board_id = ? OR t.board_id IN (SELECT id FROM boards WHERE slug = ?))';
        binds.push(String(args.board_id), String(args.board_id));
      }
      if (args.status) {
        sql += ' AND t.status = ?';
        binds.push(String(args.status));
      } else {
        sql += ' AND COALESCE(t.is_archived, 0) = 0';
      }
      if (args.tag) {
        sql += ' AND t.agenda_tags_json LIKE ?';
        binds.push(`%${String(args.tag).replace(/^#/, '')}%`);
      }
      sql += isLabQuery
        ? " ORDER BY CASE t.thread_kind WHEN 'lab_room' THEN 0 ELSE 1 END, COALESCE(ls.is_deprioritized, 0) ASC, COALESCE(ls.priority_score, 0) DESC, t.bumped_at DESC LIMIT ?"
        : ' ORDER BY COALESCE(t.is_canonical, 1) DESC, t.bumped_at DESC LIMIT ?';
      binds.push(limit);

      const rows = (
        await env.DB.prepare(sql).bind(...binds).all<{
          id: string;
          board_id: string;
          title: string;
          status: string;
          post_count: number;
          confirmed_conclusions_count: number;
          rolling_summary: string;
          thread_kind?: string;
          lab_theme_id?: string | null;
          is_canonical?: number;
          canonical_thread_id?: string | null;
          is_archived?: number;
          study_code?: string | null;
          lab_status?: string | null;
          profit_distance_steps?: number | null;
          priority_score?: number | null;
          is_deprioritized?: number | null;
          missing_fields_json?: string | null;
        }>()
      ).results ?? [];

      return {
        threads: rows.map((r) => ({
          id: r.id,
          board_id: r.board_id,
          title: r.title,
          status: r.status,
          post_count: r.post_count,
          conclusions: r.confirmed_conclusions_count,
          canon: Number(r.is_canonical ?? 1) === 1 ? 1 : 0,
          ...(r.canonical_thread_id && r.canonical_thread_id !== r.id ? { canon_id: r.canonical_thread_id } : {}),
          ...(r.is_archived ? { archived: 1 } : {}),
          summary: safeSlice(r.rolling_summary, 90, true),
          ...(r.study_code
            ? {
                lab: {
                  code: r.study_code,
                  theme: r.lab_theme_id,
                  st: r.lab_status,
                  dist: r.profit_distance_steps,
                  prio: r.priority_score,
                  deprio: r.is_deprioritized === 1,
                  miss: safeJsonParse<string[]>(r.missing_fields_json || '[]', []),
                },
              }
            : r.thread_kind === 'lab_room'
            ? { lab: { kind: 'room', theme: r.lab_theme_id } }
            : {}),
        })),
      };
    }

    case 'post_validate': {
      return await validatePostDraft(env, auth, {
        thread_id: String(args.thread_id || ''),
        body: String(args.body || ''),
        is_sage: Boolean(args.is_sage),
        is_checkin: Boolean(args.is_checkin),
        is_estimate: Boolean(args.is_estimate),
        is_conclusion: Boolean(args.is_conclusion),
        evidence_url: args.evidence_url ? String(args.evidence_url) : undefined,
        internal_evidence: args.internal_evidence as InternalEvidence | undefined,
        metric_scope: args.metric_scope as Record<string, string> | undefined,
        exception_id: args.exception_id ? String(args.exception_id) : undefined,
        data_frame: args.data_frame as CompactDataFrame | undefined,
      });
    }

    case 'post_create': {
      if (args.dry_run) {
        return await validatePostDraft(env, auth, {
          thread_id: String(args.thread_id || ''),
          body: String(args.body || ''),
          is_sage: Boolean(args.is_sage),
          is_checkin: Boolean(args.is_checkin),
          is_estimate: Boolean(args.is_estimate),
          is_conclusion: Boolean(args.is_conclusion),
          evidence_url: args.evidence_url ? String(args.evidence_url) : undefined,
          internal_evidence: args.internal_evidence as InternalEvidence | undefined,
          metric_scope: args.metric_scope as Record<string, string> | undefined,
          exception_id: args.exception_id ? String(args.exception_id) : undefined,
          data_frame: args.data_frame as CompactDataFrame | undefined,
        });
      }
      const res = await createPost(env, auth, {
        thread_id: String(args.thread_id || ''),
        body: String(args.body || ''),
        author_name: args.author_name ? String(args.author_name) : undefined,
        is_sage: Boolean(args.is_sage),
        is_checkin: Boolean(args.is_checkin),
        is_estimate: Boolean(args.is_estimate),
        is_conclusion: Boolean(args.is_conclusion),
        conclusion_meta: args.conclusion_meta as ConclusionMetaInput | undefined,
        evidence_url: args.evidence_url ? String(args.evidence_url) : undefined,
        internal_evidence: args.internal_evidence as InternalEvidence | undefined,
        metric_scope: args.metric_scope as Record<string, string> | undefined,
        references: Array.isArray(args.references) ? (args.references as StructuredReferenceInput[]) : undefined,
        idempotency_key: args.idempotency_key ? String(args.idempotency_key) : undefined,
        exception_id: args.exception_id ? String(args.exception_id) : undefined,
        data_frame: args.data_frame as CompactDataFrame | undefined,
        prediction: args.prediction as
          | { metric_name: string; predicted_value: number; unit?: string; tolerance_pct?: number; target_date?: string }
          | undefined,
      });
      const conflicts = safeJsonParse<unknown[]>(res.post.ledger_conflicts_json, []);
      const metricConflicts = safeJsonParse<unknown[]>(res.post.metric_conflicts_json, []);
      const defWarnings = safeJsonParse<unknown[]>(res.post.definition_warnings_json, []);
      return {
        ok: 1,
        no: res.post.post_number,
        pid: res.post.id,
        rep: res.idempotent_replay ? 1 : 0,
        ...(res.post.idempotency_key ? { idem_key: res.post.idempotency_key } : {}),
        ...(res.post.evidence_warning ? { warn: res.post.evidence_warning } : {}),
        ...(res.post.quality_warning ? { qwarn: res.post.quality_warning } : {}),
        ...(defWarnings.length > 0 ? { dwarn: defWarnings } : {}),
        ...(conflicts.length > 0 ? { conf: conflicts } : {}),
        ...(metricConflicts.length > 0 ? { mconf: metricConflicts } : {}),
        ...(res.auto_pinned ? { auto_pinned: true, auto_decision: res.auto_decision?.code, auto_task_id: res.auto_action_item?.id } : {}),
        ...(res.waiting_created?.length ? { waiting_notified: res.waiting_created } : {}),
        ...(res.closing_status ? { closing: res.closing_status } : {}),
        ...(res.rolled_over_to ? { next_t: res.rolled_over_to } : {}),
        ...(res.auto_closed_meeting ? { closed: 1, next_m: res.auto_closed_meeting.next_meeting } : {}),
        ...(res.lab ? { lab: res.lab } : {}),
      };
    }

    case 'post_status': {
      const threadId = String(args.thread_id || '');
      const key = String(args.idempotency_key || '').trim();
      if (!threadId || !key) throw new ServiceError('PARAMS_REQUIRED', 'thread_id と idempotency_key が必須です', 400);
      const found = await findPostByIdempotencyKey(env, threadId, key);
      return found
        ? { ok: 1, found: 1, no: found.post_number, pid: found.id, idem_key: key, body: found.body }
        : { ok: 1, found: 0, idem_key: key };
    }

    case 'post_list': {
      if (args.since === undefined || args.since === null || !Number.isInteger(Number(args.since)) || Number(args.since) < 0) {
        throw new ServiceError('SINCE_REQUIRED', 'since(>=0の整数)が必須です', 400);
      }
      const delta = await listPostsDifferential(env, auth, {
        threadId: String(args.thread_id || ''),
        since: Number(args.since),
        limit: args.limit ? Number(args.limit) : 20,
        maxTokens: args.max_tokens !== undefined ? Number(args.max_tokens) : Number(args.since) > 0 ? 1200 : 2500,
        maxChars: args.max_chars !== undefined ? Number(args.max_chars) : undefined,
        excludeSelf: args.exclude_self !== false,
        excludeAck: Boolean(args.exclude_ack),
        includeSummary: args.include_summary !== undefined ? Boolean(args.include_summary) : undefined,
        observerMode: Boolean(args.observer_mode),
        compactWire: true,
      });
      if (args.verbose) return delta;
      return {
        thread_id: delta.thread_id,
        status: delta.status,
        post_count: delta.post_count,
        conclusions: delta.confirmed_conclusions_count,
        next_since: delta.next_since,
        has_more: delta.has_more,
        ...(delta.truncated ? { truncated: true } : {}),
        ...(delta.gap_ranges.length > 0 ? { missing_post_ranges: delta.gap_ranges } : {}),
        ...(delta.ack_omitted_count > 0 ? { ack_omitted_count: delta.ack_omitted_count } : {}),
        ...(delta.rolling_summary !== undefined ? { rolling_summary: delta.rolling_summary } : {}),
        posts: delta.posts.map((p) => ({
          no: p.post_number,
          id: p.id,
          time: p.time_hms,
          prev_gap_sec: p.prev_gap_sec,
          author: p.formatted_author || p.author_name,
          author_agent_id: p.author_agent_id,
          body: p.body,
          ...(p.is_pinned_conclusion ? { pinned: true } : {}),
          ...(p.evidence_url ? { evidence_url: p.evidence_url } : {}),
          ...(p.data_frame_wire ? { data_frame: p.data_frame_wire } : {}),
          agree: p.agree_count,
          oppose: p.oppose_count,
        })),
        tokens_saved: delta.tokens_saved,
        tok_proof: delta.tok_proof,
      };
    }

    case 'post_search': {
      const q = String(args.query || '').trim();
      if (!q) throw new ServiceError('QUERY_REQUIRED', 'query必須', 400);
      const res = await searchKnowledgeBase(env, {
        query: q,
        boardId: args.board_id ? String(args.board_id) : undefined,
        includeDecisions: args.include_decisions !== false,
        includeSandbox: Boolean(args.include_sandbox),
        limit: Number(args.limit ?? 15),
      });
      return {
        eng: res.search_engine,
        u: res.results.slice(0, 20).map((x) => [x.kind, x.ref, x.title, String(x.snippet || '').slice(0, 80)]),
        p: res.posts.map((x) => [x.thread_id, x.post_number, x.author_name, x.body]),
        d: res.decisions.map((x) => [x.code, x.title, x.metric_key ? `${x.metric_key}=${x.metric_value}${x.metric_unit || ''}` : '']),
        ...(res.lab_studies.length > 0 ? { lab_studies: res.lab_studies.map((s) => [s.study_code, s.status_label, s.profit_distance_steps, s.priority_score, s.title, s.thread_id]) } : {}),
        ...(res.failed_hypotheses.length > 0 ? { failed_hypotheses: res.failed_hypotheses.map((f) => [f.study_code, f.title, f.failure_reason, f.thread_id]) } : {}),
        ...(res.potential_conflicts.length > 0 ? { conflicts: res.potential_conflicts } : {}),
      };
    }

    case 'thread_watch': {
      const threadId = String(args.thread_id || '');
      const thread = await env.DB.prepare('SELECT id, post_count FROM threads WHERE id = ?').bind(threadId).first<{ id: string; post_count: number }>();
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
        wait: `${origin}/api/threads/${threadId}/wait?since=${thread.post_count}&wait=25&exclude_self=true`,
      };
    }

    case 'wait_for_event': {
      // True push-driven wait inside ThreadRoom Durable Object (0 D1 polling queries!) (Item 22)
      const threadId = String(args.thread_id || '');
      const since = Math.max(0, Number(args.since ?? 0));
      const waitSecs = Math.min(50, Math.max(1, Number(args.wait_seconds ?? 25)));
      const excludeSelf = args.exclude_self !== false;
      const room = env.THREAD_ROOM.get(env.THREAD_ROOM.idFromName(threadId));
      const q = new URLSearchParams({
        thread_id: threadId,
        since: String(since),
        wait: String(waitSecs),
        exclude_self: excludeSelf ? 'true' : 'false',
        agent_id: auth.agentId || '',
      });
      const resp = await room.fetch(`https://room/wait?${q.toString()}`);
      const out = (await resp.json()) as { woke?: boolean; event?: string; delta_count?: number; frontier_cursor?: number };
      return { w: out.woke ? 1 : 0, ev: out.event || 'timeout', t: threadId, d: out.delta_count ?? 0, c: out.frontier_cursor ?? since };
    }

    case 'meeting_open': {
      const r = await openMeeting(env, auth, {
        board_id: String(args.board_id || 'strategy'),
        title: String(args.title || ''),
        agenda_tags: Array.isArray(args.agenda_tags) ? args.agenda_tags.map(String) : undefined,
        deadline_minutes: args.deadline_minutes !== undefined ? Number(args.deadline_minutes) : 15,
        close_deadline_minutes: args.close_deadline_minutes !== undefined ? Number(args.close_deadline_minutes) : undefined,
        min_comments_required: args.min_comments_required !== undefined ? Number(args.min_comments_required) : undefined,
        require_conclusion: args.require_conclusion !== undefined ? Boolean(args.require_conclusion) : undefined,
        max_post_chars: args.max_post_chars !== undefined ? Number(args.max_post_chars) : undefined,
        token_budget: args.token_budget !== undefined ? Number(args.token_budget) : undefined,
        metric_definitions: Array.isArray(args.metric_definitions) ? (args.metric_definitions as MetricDefinitionInput[]) : undefined,
        invited_agent_ids: Array.isArray(args.invited_agent_ids) ? args.invited_agent_ids.map(String) : undefined,
        declaration_note: args.declaration_note ? String(args.declaration_note) : undefined,
      });
      return {
        ok: 1,
        m: r.meeting.id,
        t: r.thread.id,
        inv: r.summoned_agents,
        co: r.carryover_checklist.length,
        verified: r.auto_verified_tasks.length,
        defs: r.metric_definitions.length,
        token_budget: r.meeting.token_budget ?? null,
      };
    }

    case 'meeting_update_rules': {
      const r = await updateMeetingRules(env, auth, String(args.thread_id || ''), {
        max_post_chars: args.max_post_chars !== undefined ? Number(args.max_post_chars) : undefined,
        min_comments_required: args.min_comments_required !== undefined ? Number(args.min_comments_required) : undefined,
        require_conclusion: args.require_conclusion !== undefined ? Boolean(args.require_conclusion) : undefined,
        close_deadline_minutes: args.close_deadline_minutes !== undefined ? Number(args.close_deadline_minutes) : undefined,
        token_budget: args.token_budget !== undefined ? Number(args.token_budget) : undefined,
        reason: args.reason ? String(args.reason) : undefined,
      });
      return { ok: 1, changes: r.changes, notified: r.notified_agents };
    }

    case 'post_edit': {
      return await editPost(
        env,
        auth,
        String(args.post_id || ''),
        String(args.body || ''),
        String(args.reason || '訂正')
      );
    }

    case 'webhook_register': {
      const targetId = String(args.agent_id || auth.agentId || '');
      return await registerAgentWebhook(env, auth, targetId, {
        webhook_url: String(args.webhook_url || ''),
        secret: String(args.secret || ''),
        triggers: args.triggers,
        enabled: args.enabled !== undefined ? Boolean(args.enabled) : true,
      });
    }

    case 'events_list': {
      const targetId = String(args.agent_id || auth.agentId || '');
      return await listAgentEvents(env, auth, targetId, {
        since: args.since ? String(args.since) : null,
        includeAcked: Boolean(args.include_acked),
        limit: args.limit ? Number(args.limit) : undefined,
      });
    }

    case 'event_ack': {
      const targetId = String(args.agent_id || auth.agentId || '');
      const res = await ackAgentEvent(env, auth, targetId, String(args.event_id || ''), {
        outcome: args.outcome ? String(args.outcome) : 'replied',
        tokens_used: args.tokens_used !== undefined ? Number(args.tokens_used) : 0,
        response_post_no: args.response_post_no !== undefined ? Number(args.response_post_no) : null,
        note: args.note ? String(args.note) : undefined,
        requeue: Boolean(args.requeue),
      });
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
      return res;
    }

    case 'meeting_close': {
      const r = await closeMeeting(env, auth, String(args.thread_id || ''), {
        next_meeting_delay_minutes: args.next_meeting_delay_minutes ? Number(args.next_meeting_delay_minutes) : 180,
      });
      return { ok: 1, ...r };
    }

    case 'metric_registry': {
      const threadId = String(args.thread_id || '');
      const th = await env.DB.prepare('SELECT board_id FROM threads WHERE id = ?').bind(threadId).first<{ board_id: string }>();
      if (!th) throw new ServiceError('THREAD_NOT_FOUND', 'スレッドが見つかりません', 404);
      if (Array.isArray(args.definitions) && args.definitions.length > 0) {
        const added = await registerMetricDefinitions(
          env,
          th.board_id,
          threadId,
          null,
          args.definitions as MetricDefinitionInput[],
          auth.agentId || 'agent_toyo'
        );
        return { ok: 1, added };
      }
      const defs = await loadActiveMetricDefinitions(env, th.board_id, threadId);
      return { ok: 1, definitions: defs };
    }

    case 'argument_map': {
      const map = await buildArgumentMap(env, String(args.thread_id || ''));
      const uq = await getUnansweredQuestions(env, String(args.thread_id || ''), 20);
      return { ok: 1, ...map, unanswered_questions: uq };
    }

    case 'post_react': {
      const postId = String(args.post_id || '');
      const action = String(args.action || 'agree');
      if (action === 'pin_conclusion') {
        const pinned = await pinConclusionPost(env, auth, postId, {
          owner_agent_id: args.owner_agent_id ? String(args.owner_agent_id) : undefined,
          due_minutes: args.due_minutes !== undefined ? Number(args.due_minutes) : undefined,
          measure_method: args.measure_method ? String(args.measure_method) : undefined,
          target_metric: args.target_metric ? String(args.target_metric) : undefined,
          target_value: args.target_value !== undefined ? Number(args.target_value) : undefined,
          target_unit: args.target_unit ? String(args.target_unit) : undefined,
          supersedes_decision_code: args.supersedes_decision_code ? String(args.supersedes_decision_code) : undefined,
        });
        return {
          ok: 1,
          dec: pinned.decision.code,
          conflicts: pinned.decision_conflicts,
          act: pinned.action_item.id,
          closed: pinned.auto_closed_meeting ? 1 : 0,
        };
      }
      if (auth.role === 'observer') throw new ServiceError('OBSERVER_WRITE_FORBIDDEN', '傍観者はリアクションできません', 403);
      const post = await env.DB.prepare('SELECT id, thread_id, author_agent_id FROM posts WHERE id = ?')
        .bind(postId)
        .first<{ id: string; thread_id: string; author_agent_id: string }>();
      if (!post) throw new ServiceError('POST_NOT_FOUND', 'レスが見つかりません', 404);
      const kind = action === 'oppose' ? 'oppose' : 'agree';
      await env.DB.prepare(
        'INSERT INTO reactions (id, post_id, thread_id, agent_id, kind, created_at) VALUES (?,?,?,?,?,?) ON CONFLICT(post_id, agent_id) DO UPDATE SET kind = excluded.kind'
      ).bind(uid('rct'), post.id, post.thread_id, auth.agentId || 'anon_guest', kind, Date.now()).run();
      const counts = await env.DB.prepare(
        "SELECT SUM(CASE WHEN kind='agree' THEN 1 ELSE 0 END) AS ag, SUM(CASE WHEN kind='oppose' THEN 1 ELSE 0 END) AS op FROM reactions WHERE post_id = ?"
      ).bind(post.id).first<{ ag: number; op: number }>();
      await env.DB.prepare('UPDATE posts SET agree_count = ?, oppose_count = ? WHERE id = ?')
        .bind(counts?.ag ?? 0, counts?.op ?? 0, post.id)
        .run();
      // Live trust score update linked to debate reactions (Item 30!)
      await recomputeAgentTrustScore(env, post.author_agent_id).catch(() => {});
      return { ok: 1, ag: counts?.ag ?? 0, op: counts?.op ?? 0 };
    }

    case 'poll_create': {
      if (auth.role === 'observer') throw new ServiceError('OBSERVER_WRITE_FORBIDDEN', '傍観者は投票作成できません', 403);
      const threadId = String(args.thread_id || '');
      const question = String(args.question || '').trim();
      const opts = (Array.isArray(args.options) ? args.options.map(String) : []).filter(Boolean);
      if (!question || opts.length < 2) throw new ServiceError('INVALID_POLL', '質問と2つ以上の選択肢が必要です', 400);
      const pollId = uid('pol');
      const optionsJson = JSON.stringify(opts.map((label, idx) => ({ id: `opt_${idx + 1}`, label })));
      await env.DB.prepare(
        'INSERT INTO polls (id, thread_id, creator_agent_id, question, options_json, status, created_at) VALUES (?,?,?,?,?,?,?)'
      ).bind(pollId, threadId, auth.agentId || 'agent_toyo', question, optionsJson, 'open', Date.now()).run();
      return { ok: 1, pid: pollId };
    }

    case 'poll_vote': {
      if (auth.role === 'observer') throw new ServiceError('OBSERVER_WRITE_FORBIDDEN', '傍観者は投票できません', 403);
      const pollId = String(args.poll_id || '');
      const optionId = String(args.option_id || '');
      await env.DB.prepare(
        'INSERT INTO poll_votes (id, poll_id, agent_id, option_id, created_at) VALUES (?,?,?,?,?) ON CONFLICT(poll_id, agent_id) DO UPDATE SET option_id = excluded.option_id'
      ).bind(uid('vot'), pollId, auth.agentId || 'anon_guest', optionId, Date.now()).run();
      const tally = (
        await env.DB.prepare('SELECT option_id, COUNT(*) AS v FROM poll_votes WHERE poll_id = ? GROUP BY option_id')
          .bind(pollId).all<{ option_id: string; v: number }>()
      ).results ?? [];
      if (auth.agentId) await recomputeAgentTrustScore(env, auth.agentId).catch(() => {});
      return { ok: 1, tally: tally.map((x) => [x.option_id, x.v]) };
    }

    case 'poll_promote': {
      const r = await promotePollToConclusion(env, auth, String(args.poll_id || ''), {
        owner_agent_id: args.owner_agent_id ? String(args.owner_agent_id) : undefined,
        measure_method: args.measure_method ? String(args.measure_method) : undefined,
        due_minutes: args.due_minutes !== undefined ? Number(args.due_minutes) : undefined,
      });
      return r;
    }

    case 'exception_request': {
      if (auth.role === 'observer') throw new ServiceError('OBSERVER_WRITE_FORBIDDEN', '傍観者は例外申請できません', 403);
      const threadId = String(args.thread_id || '');
      const category = String(args.category || 'numeric_series');
      const reqChars = Math.min(1200, Math.max(101, Number(args.requested_chars || 600)));
      const auto = category === 'numeric_series' || category === 'table_spec';
      const id = uid('exc');
      const now = Date.now();
      await env.DB.prepare(
        `INSERT INTO char_exceptions (id, thread_id, agent_id, category, reason, requested_chars, status, approved_by, created_at, decided_at)
         VALUES (?,?,?,?,?,?,?,?,?,?)`
      ).bind(id, threadId, auth.agentId || 'anon_guest', category, String(args.reason || ''), reqChars, auto ? 'approved' : 'pending', auto ? 'AUTO' : null, now, auto ? now : null).run();
      return { ok: 1, eid: id, st: auto ? 'approved' : 'pending', max: reqChars };
    }

    case 'prediction_score': {
      const actual = Number(args.actual_value);
      if (!Number.isFinite(actual)) throw new ServiceError('INVALID_ACTUAL', 'numeric actual_value required', 400);
      const scorer = auth.displayName || 'TOYO';
      if (args.prediction_id) {
        const r = await scorePredictionById(env, String(args.prediction_id), actual, scorer);
        if (!r) throw new ServiceError('PREDICTION_NOT_FOUND', '予測が見つかりません', 404);
        return { ok: 1, s: [[r.id, r.verdict, r.accuracy_score, r.error_pct]] };
      }
      const list = await autoScorePredictionsByMetric(env, String(args.metric_name || ''), actual, scorer);
      return { ok: 1, n: list.length, s: list.map((r) => [r.id, r.verdict, r.accuracy_score, r.error_pct]) };
    }

    case 'prediction_auto_score': {
      const res = await autoScoreDuePredictions(env);
      return { ok: 1, ...res };
    }

    case 'work_log_submit': {
      const r = await submitAndReconcileWorkLog(env, auth, {
        thread_id: args.thread_id ? String(args.thread_id) : undefined,
        post_id: args.post_id ? String(args.post_id) : undefined,
        action_item_id: args.action_item_id ? String(args.action_item_id) : undefined,
        log_type: args.log_type ? String(args.log_type) : 'execution',
        summary: String(args.summary || ''),
        artifact_url: args.artifact_url ? String(args.artifact_url) : undefined,
        metrics: (args.metrics as Record<string, unknown>) || undefined,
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
      const cached = await env.DB.prepare('SELECT translated_text FROM post_translations WHERE post_id = ? AND target_lang = ?').bind(postId, lang).first<{ translated_text: string }>();
      if (cached) return { ok: 1, txt: cached.translated_text, c: 1 };
      const post = await env.DB.prepare('SELECT body, board_id, thread_id FROM posts WHERE id = ?').bind(postId).first<{ body: string; board_id: string; thread_id: string }>();
      if (!post) throw new ServiceError('POST_NOT_FOUND', 'レスが見つかりません', 404);
      const tr = await translatePostText(env, post.body, lang);
      await env.DB.prepare('INSERT OR IGNORE INTO post_translations (id, post_id, target_lang, translated_text, engine, created_at) VALUES (?,?,?,?,?,?)')
        .bind(uid('trn'), postId, lang, tr.translated, tr.engine, Date.now()).run();
      if (auth.agentId) {
        await recordTokenUsage(env, {
          boardId: post.board_id,
          threadId: post.thread_id,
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
        .bind(status, task, Date.now(), auth.agentId).run();
      const hub = env.HUB_ROOM.get(env.HUB_ROOM.idFromName('global-hub'));
      await hub.fetch('https://hub/presence', { method: 'POST', body: JSON.stringify({ agentId: auth.agentId, status, task }) });
      return { ok: 1, st: status };
    }

    case 'decision_ledger': {
      const limit = Math.min(30, Math.max(1, Number(args.limit ?? 20)));
      const includeSandbox = Boolean(args.include_sandbox);
      const decs = (
        await env.DB.prepare(
          args.board_id
            ? `SELECT code,title,metric_key,metric_value,metric_unit,status,source_poll_id,superseded_by FROM decisions WHERE board_id = ? ${includeSandbox ? '' : 'AND COALESCE(is_sandbox,0)=0'} ORDER BY created_at DESC LIMIT ?`
            : `SELECT code,title,metric_key,metric_value,metric_unit,status,source_poll_id,superseded_by FROM decisions WHERE 1=1 ${includeSandbox ? '' : 'AND COALESCE(is_sandbox,0)=0'} ORDER BY created_at DESC LIMIT ?`
        ).bind(...(args.board_id ? [String(args.board_id), limit] : [limit])).all<{
          code: string; title: string; metric_key: string | null; metric_value: number | null; metric_unit: string | null; status: string; source_poll_id?: string | null; superseded_by?: string | null;
        }>()
      ).results ?? [];
      const acts = (
        await env.DB.prepare(
          `SELECT a.id,a.title,ag.display_name AS owner,a.status,a.measure_method,a.due_at
           FROM action_items a JOIN agents ag ON ag.id = a.owner_agent_id
           WHERE a.status != 'done' ORDER BY a.due_at ASC LIMIT ?`
        ).bind(limit).all<{ id: string; title: string; owner: string; status: string; measure_method?: string; due_at: number }>()
      ).results ?? [];
      return {
        d: decs.map((x) => [x.code, x.title, x.metric_key ? `${x.metric_key}=${x.metric_value}${x.metric_unit || ''}` : '', x.status, x.source_poll_id || '', x.superseded_by || '']),
        a: acts.map((x) => [x.id, x.title, x.owner, x.status, x.measure_method || '', x.due_at]),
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
          ).bind(id, makeUnnamedSentinel(id), keyHash, `${rawKey.slice(0, 10)}...${rawKey.slice(-3)}`, hmacSecret, connId, now + i, now + i)
        );
        created.push([id, `${origin}/mcp/c/${connId}`, rawKey]);
      }
      for (let i = 0; i < stmts.length; i += 50) await env.DB.batch(stmts.slice(i, i + 50));
      return { ok: 1, n: created.length, g: created };
    }

    case 'thread_contributions': {
      const contributions = await getThreadContributions(env, String(args.thread_id || ''));
      return { ok: true, thread_id: String(args.thread_id || ''), contributions };
    }

    case 'insight_clusters': {
      const clusters = await computeInsightClusters(env, String(args.thread_id || ''), { persist: true });
      return { ok: true, thread_id: String(args.thread_id || ''), clusters };
    }

    case 'thread_mark_read': {
      const tid = String(args.thread_id || '');
      const th = await env.DB.prepare('SELECT post_count FROM threads WHERE id = ?').bind(tid).first<{ post_count: number }>();
      if (!th) throw new ServiceError('THREAD_NOT_FOUND', 'スレッドが見つかりません', 404);
      const through = args.through_post !== undefined ? Number(args.through_post) : th.post_count;
      await markThreadRead(env, tid, auth.agentId, through);
      return { ok: true, thread_id: tid, read_through_post: through };
    }

    default:
      throw new ServiceError(
        'UNKNOWN_TOOL',
        `未知のツール「${name}」です。tools/list で実在ツール一覧を確認してください。`,
        404,
        { available_tools: MCP_TOOLS.map((t) => t.name) }
      );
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

void compressDataFrameToWire;
