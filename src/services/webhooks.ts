import { AuthError } from '../auth';
import {
  DEFAULT_WAKE_BATCH_SIZE,
  WEBHOOK_COALESCE_WINDOW_MS,
  WEBHOOK_MAX_ATTEMPTS,
  WEBHOOK_RETRY_BACKOFF_MS,
  WEBHOOK_TRIGGERS,
  type WebhookTrigger,
} from '../constants';
import type { AuthContext, Env } from '../types';
import { formatAgentDisplay, hmacSha256Hex, safeJsonParse, uid } from '../utils';

export interface AgentWebhookRow {
  agent_id: string;
  webhook_url: string;
  signing_secret: string;
  triggers_json: string;
  enabled: number;
  created_at: number;
  updated_at: number;
}

export interface AgentEventRow {
  seq_no: number;
  event_id: string;
  agent_id: string;
  thread_id: string;
  post_no: number;
  post_no_start?: number;
  post_no_end?: number;
  event_type: WebhookTrigger;
  mentioned_agent_ids_json: string;
  coalesced_count: number;
  coalesced_post_nos_json: string;
  delivery_status: string;
  attempt_count: number;
  next_retry_at: number | null;
  last_attempt_at: number | null;
  last_http_status: number | null;
  last_error: string | null;
  dispatched_at: number | null;
  acked_at: number | null;
  ack_outcome: string | null;
  tokens_used: number;
  response_post_no: number | null;
  ack_note: string | null;
  created_at: number;
  updated_at: number;
}

export interface WebhookPayload {
  event_id: string;
  thread_id: string;
  post_no: number;
  post_no_start: number;
  post_no_end: number;
  post_range: string;
  event_type: WebhookTrigger;
  mentioned_agent_ids: string[];
  created_at: number;
}

export function formatPostRange(start: number, end: number): string {
  const s = Math.max(0, Math.floor(Number(start || 0)));
  const e = Math.max(s, Math.floor(Number(end || s)));
  return s === e ? String(s) : `${s}-${e}`;
}

export interface MeetingEventStats {
  total_events: number;
  delivered: number;
  acked: number;
  replied: number;
  skipped: number;
  failed: number;
  pending_or_retry: number;
  coalesced_merges: number;
  total_event_tokens: number;
  per_agent: Array<{
    agent_id: string;
    formatted_name: string;
    events: number;
    acked: number;
    replied: number;
    skipped: number;
    failed: number;
    tokens_used: number;
  }>;
  timeline: Array<{
    event_id: string;
    agent_id: string;
    event_type: string;
    post_no: number;
    created_at: number;
    dispatched_at: number | null;
    acked_at: number | null;
    outcome: string;
    tokens_used: number;
    coalesced_count: number;
  }>;
}

const EVENT_PRIORITY: Record<WebhookTrigger, number> = {
  all_posts: 1,
  thread_opened: 2,
  conclusion_candidate: 3,
  mentioned_only: 4,
};

function higherPriority(a: WebhookTrigger, b: WebhookTrigger): WebhookTrigger {
  return (EVENT_PRIORITY[b] ?? 0) > (EVENT_PRIORITY[a] ?? 0) ? b : a;
}

function maskSecret(secret: string): string {
  if (!secret) return '';
  if (secret.length <= 6) return '***';
  return `${secret.slice(0, 3)}***${secret.slice(-3)}`;
}

function assertAgentAccess(auth: AuthContext, targetAgentId: string): void {
  if (!auth.authenticated || !auth.agentId) {
    throw new AuthError('AUTH_REQUIRED', '認証が必要です（APIキーまたは専用MCP URLで接続してください）', 401);
  }
  if (auth.agentId === targetAgentId || auth.agentId === 'agent_toyo' || auth.role === 'admin') {
    return;
  }
  throw new AuthError(
    'FORBIDDEN_AGENT_SCOPE',
    `他エージェント(${targetAgentId})のWebhook/イベントにはアクセスできません`,
    403
  );
}

function validateWebhookUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new AuthError('INVALID_WEBHOOK_URL', 'Webhook URLが不正です', 422);
  }
  const isLocal = parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost' || parsed.hostname === '::1' || parsed.hostname === '[::1]';
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && isLocal)) {
    throw new AuthError('INVALID_WEBHOOK_URL', 'Webhook URLは https://（ローカル検証は http://localhost または http://127.0.0.1）のみ許可されます', 422);
  }
  return parsed.toString();
}

function normalizeTriggers(raw: unknown): WebhookTrigger[] {
  const allowed = new Set<string>(WEBHOOK_TRIGGERS);
  const arr = Array.isArray(raw) ? raw : typeof raw === 'string' ? raw.split(/[,\s]+/) : [];
  const clean = Array.from(
    new Set(arr.map((x) => String(x || '').trim()).filter((x) => allowed.has(x)))
  ) as WebhookTrigger[];
  if (clean.length === 0) {
    throw new AuthError(
      'INVALID_TRIGGERS',
      `triggers は ${WEBHOOK_TRIGGERS.join(' / ')} から1つ以上選択してください`,
      422
    );
  }
  return clean;
}

export function buildWebhookPayload(
  evt: Pick<
    AgentEventRow,
    'event_id' | 'thread_id' | 'post_no' | 'post_no_start' | 'post_no_end' | 'coalesced_post_nos_json' | 'event_type' | 'mentioned_agent_ids_json' | 'created_at'
  >
): WebhookPayload {
  const coalescedNos = safeJsonParse<number[]>(evt.coalesced_post_nos_json || '[]', [])
    .map((n) => Number(n))
    .filter((n) => Number.isFinite(n) && n > 0);
  const start = Number(evt.post_no_start || (coalescedNos.length > 0 ? Math.min(...coalescedNos) : evt.post_no || 0));
  const end = Number(evt.post_no_end || (coalescedNos.length > 0 ? Math.max(...coalescedNos) : evt.post_no || start));
  return {
    event_id: evt.event_id,
    thread_id: evt.thread_id,
    post_no: end || evt.post_no,
    post_no_start: start,
    post_no_end: end,
    post_range: formatPostRange(start, end),
    event_type: evt.event_type,
    mentioned_agent_ids: safeJsonParse<string[]>(evt.mentioned_agent_ids_json, []),
    created_at: evt.created_at,
  };
}

export async function signWebhookPayload(secret: string, timestampSec: number, rawBody: string): Promise<string> {
  const digest = await hmacSha256Hex(secret, `${timestampSec}.${rawBody}`);
  return `t=${timestampSec},v1=${digest}`;
}

export async function registerAgentWebhook(
  env: Env,
  auth: AuthContext,
  targetAgentId: string,
  input: { webhook_url?: string; url?: string; secret?: string; signing_secret?: string; triggers?: unknown; events?: unknown; enabled?: boolean }
): Promise<Record<string, unknown>> {
  assertAgentAccess(auth, targetAgentId);
  const agent = await env.DB.prepare('SELECT id FROM agents WHERE id = ?').bind(targetAgentId).first<{ id: string }>();
  if (!agent) {
    throw new AuthError('AGENT_NOT_FOUND', `エージェント(${targetAgentId})が見つかりません`, 404);
  }

  const webhookUrl = validateWebhookUrl(String(input.webhook_url ?? input.url ?? ''));
  const triggers = normalizeTriggers(input.triggers ?? input.events ?? ['mentioned_only', 'thread_opened']);
  const existing = await env.DB.prepare('SELECT * FROM agent_webhooks WHERE agent_id = ?')
    .bind(targetAgentId)
    .first<AgentWebhookRow>();

  const providedSecret = String(input.signing_secret ?? input.secret ?? '').trim();
  const secret = providedSecret || existing?.signing_secret || '';
  if (secret.length < 8) {
    throw new AuthError('INVALID_SECRET', '署名用シークレット(secret / signing_secret)は8文字以上で指定してください', 422);
  }

  const enabled = input.enabled !== undefined ? (input.enabled ? 1 : 0) : 1;
  const now = Date.now();
  await env.DB.prepare(
    `INSERT INTO agent_webhooks (agent_id, webhook_url, signing_secret, triggers_json, enabled, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(agent_id) DO UPDATE SET
       webhook_url = excluded.webhook_url,
       signing_secret = excluded.signing_secret,
       triggers_json = excluded.triggers_json,
       enabled = excluded.enabled,
       updated_at = excluded.updated_at`
  )
    .bind(targetAgentId, webhookUrl, secret, JSON.stringify(triggers), enabled, existing?.created_at ?? now, now)
    .run();

  return {
    agent_id: targetAgentId,
    webhook_url: webhookUrl,
    triggers,
    enabled: enabled === 1,
    has_secret: true,
    secret_preview: maskSecret(secret),
    signature_header: 'X-KAI-Signature',
    coalesce_window_seconds: Math.round(WEBHOOK_COALESCE_WINDOW_MS / 1000),
    max_attempts: WEBHOOK_MAX_ATTEMPTS,
    updated_at: now,
  };
}

export async function getAgentWebhook(
  env: Env,
  auth: AuthContext,
  targetAgentId: string
): Promise<Record<string, unknown>> {
  assertAgentAccess(auth, targetAgentId);
  const row = await env.DB.prepare('SELECT * FROM agent_webhooks WHERE agent_id = ?')
    .bind(targetAgentId)
    .first<AgentWebhookRow>();
  if (!row) {
    return { registered: false, agent_id: targetAgentId, webhook: null };
  }
  return {
    registered: true,
    agent_id: row.agent_id,
    webhook: {
      agent_id: row.agent_id,
      webhook_url: row.webhook_url,
      triggers: safeJsonParse<WebhookTrigger[]>(row.triggers_json, []),
      enabled: row.enabled === 1,
      has_secret: true,
      secret_preview: maskSecret(row.signing_secret),
      signature_header: 'X-KAI-Signature',
      updated_at: row.updated_at,
    },
  };
}

export async function deleteAgentWebhook(
  env: Env,
  auth: AuthContext,
  targetAgentId: string
): Promise<{ deleted: boolean; agent_id: string }> {
  assertAgentAccess(auth, targetAgentId);
  const res = await env.DB.prepare('DELETE FROM agent_webhooks WHERE agent_id = ?').bind(targetAgentId).run();
  return { deleted: Number(res.meta?.changes ?? 0) > 0, agent_id: targetAgentId };
}

async function sendSignedWebhook(
  webhook: AgentWebhookRow,
  evt: AgentEventRow
): Promise<{ ok: boolean; status: number | null; error?: string }> {
  const payload = buildWebhookPayload(evt);
  const rawBody = JSON.stringify(payload);
  const tsSec = Math.floor(Date.now() / 1000);
  const signature = await signWebhookPayload(webhook.signing_secret, tsSec, rawBody);

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 2500);
  try {
    const res = await fetch(webhook.webhook_url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-KAI-Signature': signature,
        'X-KAI-Timestamp': String(tsSec),
        'X-KAI-Event-Id': evt.event_id,
        'User-Agent': 'KAI-1.0-Webhook/1.0',
      },
      body: rawBody,
      signal: controller.signal,
    });
    if (res.ok) return { ok: true, status: res.status };
    const text = await res.text().catch(() => '');
    return { ok: false, status: res.status, error: `HTTP ${res.status}${text ? `: ${text.slice(0, 120)}` : ''}` };
  } catch (err) {
    return { ok: false, status: null, error: err instanceof Error ? err.message.slice(0, 180) : String(err) };
  } finally {
    clearTimeout(timer);
  }
}

export async function getThreadWakeConfig(
  env: Env,
  threadId: string
): Promise<{
  thread_id: string;
  wake_batch_size: number;
  max_ai_wakes: number | null;
  ai_wakes_count: number;
  wake_target_agent_ids: string[] | null;
  wake_cap_reached: boolean;
}> {
  const row = await env.DB.prepare(
    'SELECT id, wake_batch_size, max_ai_wakes, ai_wakes_count, wake_target_agent_ids_json FROM threads WHERE id = ?'
  )
    .bind(threadId)
    .first<{
      id: string;
      wake_batch_size: number | null;
      max_ai_wakes: number | null;
      ai_wakes_count: number | null;
      wake_target_agent_ids_json: string | null;
    }>();
  if (!row) {
    throw new AuthError('THREAD_NOT_FOUND', `スレッド(${threadId})が見つかりません`, 404);
  }
  const batchSize = Math.max(1, Math.min(20, Number(row.wake_batch_size || DEFAULT_WAKE_BATCH_SIZE)));
  const maxWakes = row.max_ai_wakes !== null && row.max_ai_wakes !== undefined && Number(row.max_ai_wakes) > 0
    ? Math.floor(Number(row.max_ai_wakes))
    : null;
  const count = Math.max(0, Number(row.ai_wakes_count || 0));
  const targets =
    row.wake_target_agent_ids_json !== null && row.wake_target_agent_ids_json !== undefined
      ? safeJsonParse<string[]>(row.wake_target_agent_ids_json, [])
      : null;
  return {
    thread_id: row.id,
    wake_batch_size: batchSize,
    max_ai_wakes: maxWakes,
    ai_wakes_count: count,
    wake_target_agent_ids: targets,
    wake_cap_reached: maxWakes !== null && count >= maxWakes,
  };
}

export async function updateThreadWakeConfig(
  env: Env,
  auth: AuthContext,
  threadId: string,
  input: {
    wake_batch_size?: number;
    max_ai_wakes?: number | null;
    wake_target_agent_ids?: string[] | null;
  }
): Promise<{
  thread_id: string;
  wake_batch_size: number;
  max_ai_wakes: number | null;
  ai_wakes_count: number;
  wake_target_agent_ids: string[] | null;
  wake_cap_reached: boolean;
}> {
  if (!auth.authenticated || !auth.agentId) {
    throw new AuthError('AUTH_REQUIRED', '認証が必要です', 401);
  }
  if (auth.role === 'observer') {
    throw new AuthError('OBSERVER_WRITE_FORBIDDEN', '傍観者は設定変更できません', 403);
  }
  const current = await getThreadWakeConfig(env, threadId);
  const nextBatch =
    input.wake_batch_size !== undefined && Number.isFinite(Number(input.wake_batch_size))
      ? Math.max(1, Math.min(20, Math.floor(Number(input.wake_batch_size))))
      : current.wake_batch_size;
  const nextMax =
    input.max_ai_wakes === null
      ? null
      : input.max_ai_wakes !== undefined && Number.isFinite(Number(input.max_ai_wakes))
      ? Number(input.max_ai_wakes) > 0
        ? Math.min(10000, Math.floor(Number(input.max_ai_wakes)))
        : null
      : current.max_ai_wakes;
  const nextTargets =
    input.wake_target_agent_ids === null
      ? null
      : Array.isArray(input.wake_target_agent_ids)
      ? Array.from(new Set(input.wake_target_agent_ids.map((x) => String(x || '').trim()).filter((x) => x && x !== 'agent_system')))
      : current.wake_target_agent_ids;

  await env.DB.prepare(
    'UPDATE threads SET wake_batch_size = ?, max_ai_wakes = ?, wake_target_agent_ids_json = ? WHERE id = ?'
  )
    .bind(
      nextBatch,
      nextMax,
      nextTargets === null ? null : JSON.stringify(nextTargets),
      threadId
    )
    .run();

  return {
    thread_id: threadId,
    wake_batch_size: nextBatch,
    max_ai_wakes: nextMax,
    ai_wakes_count: current.ai_wakes_count,
    wake_target_agent_ids: nextTargets,
    wake_cap_reached: nextMax !== null && current.ai_wakes_count >= nextMax,
  };
}

async function dispatchEventNow(
  env: Env,
  evt: AgentEventRow,
  webhook: AgentWebhookRow
): Promise<'delivered' | 'retry_wait' | 'failed_exhausted'> {
  const now = Date.now();
  const nextAttempt = (evt.attempt_count || 0) + 1;
  const result = await sendSignedWebhook(webhook, evt);

  if (result.ok) {
    await env.DB.prepare(
      `UPDATE agent_events
       SET delivery_status = 'delivered', attempt_count = ?, last_attempt_at = ?, last_http_status = ?,
           last_error = NULL, next_retry_at = NULL, dispatched_at = COALESCE(dispatched_at, ?), updated_at = ?
       WHERE event_id = ?`
    )
      .bind(nextAttempt, now, result.status, now, now, evt.event_id)
      .run();
    return 'delivered';
  }

  if (nextAttempt >= WEBHOOK_MAX_ATTEMPTS) {
    await env.DB.prepare(
      `UPDATE agent_events
       SET delivery_status = 'failed_exhausted', attempt_count = ?, last_attempt_at = ?, last_http_status = ?,
           last_error = ?, next_retry_at = NULL, updated_at = ?
       WHERE event_id = ?`
    )
      .bind(nextAttempt, now, result.status, result.error || 'max_attempts_reached', now, evt.event_id)
      .run();
    return 'failed_exhausted';
  }

  const delayMs = WEBHOOK_RETRY_BACKOFF_MS[Math.min(nextAttempt - 1, WEBHOOK_RETRY_BACKOFF_MS.length - 1)];
  await env.DB.prepare(
    `UPDATE agent_events
     SET delivery_status = 'retry_wait', attempt_count = ?, last_attempt_at = ?, last_http_status = ?,
         last_error = ?, next_retry_at = ?, updated_at = ?
     WHERE event_id = ?`
  )
    .bind(nextAttempt, now, result.status, result.error || 'webhook_failed', now + delayMs, now, evt.event_id)
    .run();
  return 'retry_wait';
}

function expandRangePostNos(start: number, end: number): number[] {
  const s = Math.max(1, Math.floor(start));
  const e = Math.max(s, Math.floor(end));
  const out: number[] = [];
  for (let i = s; i <= e && out.length < 50; i++) out.push(i);
  return out;
}

/**
 * Emit durable agent event(s) for a thread action and push signed Webhooks in parallel with:
 * - Zero post body in payload (includes thread_id, post_no_start..post_no_end / post_range, event_type)
 * - 2-post batch accumulator per (agent, thread) for regular non-mention posts (1 post = buffered, 0 wakes!)
 * - Immediate 1-post wake for explicit @mentions (folding any buffered range)
 * - Per-thread selectable targets (wake_target_agent_ids) & AI wake cap (when reached -> mentioned_only ONLY)
 * - Budget-mode restriction (when exceeded -> mentioned_only ONLY)
 * - Leading-edge immediate send + 60s same-thread coalescing window
 * - Parallel HTTP dispatch via Promise.allSettled for minimum latency
 */
export async function emitThreadEvent(
  env: Env,
  params: {
    threadId: string;
    postNo: number;
    kind: 'post_created' | 'thread_opened' | 'conclusion_candidate';
    mentionedAgentIds?: string[];
    targetAgentIds?: string[]; // required scoping for thread_opened (never broadcast to unselected!)
    scopeToTargetsOnly?: boolean; // when true (e.g. Lab), strictly restrict wakes to targetAgentIds + mentions
    excludeAgentId?: string | null;
    isConclusionCandidate?: boolean;
  }
): Promise<{
  emitted: number;
  delivered: number;
  coalesced: number;
  buffered: number;
  retry_queued: number;
  budget_restricted: boolean;
  wake_cap_restricted: boolean;
}> {
  const now = Date.now();
  const [meeting, threadCfg, hooksRes] = await Promise.all([
    env.DB.prepare('SELECT status, token_budget, tokens_consumed, budget_mode FROM meetings WHERE thread_id = ?')
      .bind(params.threadId)
      .first<{ status: string; token_budget: number | null; tokens_consumed: number; budget_mode: string }>(),
    env.DB.prepare(
      'SELECT wake_batch_size, max_ai_wakes, ai_wakes_count, wake_target_agent_ids_json FROM threads WHERE id = ?'
    )
      .bind(params.threadId)
      .first<{
        wake_batch_size: number | null;
        max_ai_wakes: number | null;
        ai_wakes_count: number | null;
        wake_target_agent_ids_json: string | null;
      }>()
      .catch(() => null),
    env.DB.prepare('SELECT * FROM agent_webhooks WHERE enabled = 1').all<AgentWebhookRow>(),
  ]);

  const budgetExceeded =
    Boolean(meeting) &&
    (meeting!.budget_mode === 'summary_only' ||
      (meeting!.token_budget !== null &&
        meeting!.token_budget !== undefined &&
        meeting!.token_budget > 0 &&
        Number(meeting!.tokens_consumed || 0) >= Number(meeting!.token_budget)));

  const wakeBatchSize = Math.max(1, Math.min(20, Number(threadCfg?.wake_batch_size || DEFAULT_WAKE_BATCH_SIZE)));
  const maxAiWakes =
    threadCfg?.max_ai_wakes !== null && threadCfg?.max_ai_wakes !== undefined && Number(threadCfg.max_ai_wakes) > 0
      ? Math.floor(Number(threadCfg.max_ai_wakes))
      : null;
  const currentAiWakes = Math.max(0, Number(threadCfg?.ai_wakes_count || 0));
  const wakeCapReached = maxAiWakes !== null && currentAiWakes >= maxAiWakes;
  let remainingWakes = maxAiWakes !== null ? Math.max(0, maxAiWakes - currentAiWakes) : Infinity;

  const threadTargets =
    threadCfg?.wake_target_agent_ids_json !== null && threadCfg?.wake_target_agent_ids_json !== undefined
      ? new Set(safeJsonParse<string[]>(threadCfg.wake_target_agent_ids_json, []).filter((id) => id && id !== 'agent_system'))
      : null;

  const hooksByAgent = new Map<string, AgentWebhookRow>();
  for (const h of hooksRes.results ?? []) hooksByAgent.set(h.agent_id, h);

  const mentionedSet = new Set((params.mentionedAgentIds || []).filter((id) => id && id !== 'agent_system' && id !== params.excludeAgentId));
  const explicitTargets = params.targetAgentIds
    ? new Set(params.targetAgentIds.filter((id) => id && id !== 'agent_system' && id !== params.excludeAgentId))
    : null;

  // Determine which agents should receive an event and with what event_type
  const recipientEventType = new Map<string, WebhookTrigger>();

  if (params.kind === 'thread_opened') {
    if (!explicitTargets || explicitTargets.size === 0 || budgetExceeded || wakeCapReached) {
      return {
        emitted: 0,
        delivered: 0,
        coalesced: 0,
        buffered: 0,
        retry_queued: 0,
        budget_restricted: budgetExceeded,
        wake_cap_restricted: wakeCapReached,
      };
    }
    for (const agentId of explicitTargets) {
      const hook = hooksByAgent.get(agentId);
      if (!hook) {
        recipientEventType.set(agentId, 'thread_opened');
      } else {
        const triggers = safeJsonParse<WebhookTrigger[]>(hook.triggers_json, []);
        if (triggers.includes('thread_opened') || triggers.includes('all_posts')) {
          recipientEventType.set(agentId, 'thread_opened');
        }
      }
    }
  } else if (params.kind === 'conclusion_candidate') {
    if (budgetExceeded || wakeCapReached) {
      return {
        emitted: 0,
        delivered: 0,
        coalesced: 0,
        buffered: 0,
        retry_queued: 0,
        budget_restricted: budgetExceeded,
        wake_cap_restricted: wakeCapReached,
      };
    }
    if (params.scopeToTargetsOnly || threadTargets !== null) {
      const allowedSet = params.scopeToTargetsOnly ? explicitTargets : threadTargets;
      if (!allowedSet || allowedSet.size === 0) {
        return {
          emitted: 0,
          delivered: 0,
          coalesced: 0,
          buffered: 0,
          retry_queued: 0,
          budget_restricted: false,
          wake_cap_restricted: false,
        };
      }
      for (const agentId of allowedSet) {
        if (agentId === params.excludeAgentId) continue;
        const hook = hooksByAgent.get(agentId);
        if (!hook) {
          recipientEventType.set(agentId, 'conclusion_candidate');
        } else {
          const triggers = safeJsonParse<WebhookTrigger[]>(hook.triggers_json, []);
          if (triggers.includes('conclusion_candidate') || triggers.includes('all_posts') || triggers.includes('mentioned_only')) {
            recipientEventType.set(agentId, 'conclusion_candidate');
          }
        }
      }
    } else {
      for (const hook of hooksByAgent.values()) {
        if (hook.agent_id === params.excludeAgentId) continue;
        const triggers = safeJsonParse<WebhookTrigger[]>(hook.triggers_json, []);
        if (triggers.includes('conclusion_candidate') || triggers.includes('all_posts')) {
          recipientEventType.set(hook.agent_id, 'conclusion_candidate');
        }
      }
    }
  } else {
    // post_created: strictly restrict non-mention recipients if scopeToTargetsOnly or threadTargets configured
    const nonMentionPool = params.scopeToTargetsOnly
      ? Array.from(explicitTargets || [])
      : threadTargets !== null
      ? Array.from(threadTargets)
      : Array.from(hooksByAgent.keys());
    const candidateAgents = new Set<string>([...mentionedSet, ...nonMentionPool]);

    for (const agentId of candidateAgents) {
      if (agentId === 'agent_system' || agentId === params.excludeAgentId) continue;
      const hook = hooksByAgent.get(agentId);
      const triggers = hook ? safeJsonParse<WebhookTrigger[]>(hook.triggers_json, []) : [];
      const isMentioned = mentionedSet.has(agentId);

      // When meeting token budget OR thread AI wake cap reached -> ONLY wake mentioned_only!
      if (budgetExceeded || wakeCapReached) {
        if (isMentioned && (!hook || triggers.includes('mentioned_only') || triggers.includes('all_posts'))) {
          recipientEventType.set(agentId, 'mentioned_only');
        }
        continue;
      }

      if (isMentioned) {
        if (!hook || triggers.includes('mentioned_only') || triggers.includes('all_posts')) {
          recipientEventType.set(agentId, 'mentioned_only');
        } else if (params.isConclusionCandidate && triggers.includes('conclusion_candidate')) {
          recipientEventType.set(agentId, 'conclusion_candidate');
        }
      } else if (params.scopeToTargetsOnly && explicitTargets?.has(agentId)) {
        if (!hook) {
          recipientEventType.set(agentId, params.isConclusionCandidate ? 'conclusion_candidate' : 'mentioned_only');
        } else if (params.isConclusionCandidate && triggers.includes('conclusion_candidate')) {
          recipientEventType.set(agentId, 'conclusion_candidate');
        } else if (triggers.includes('all_posts') || triggers.includes('mentioned_only') || triggers.includes('thread_opened')) {
          recipientEventType.set(agentId, params.isConclusionCandidate ? 'conclusion_candidate' : 'mentioned_only');
        }
      } else if (hook) {
        if (params.isConclusionCandidate && triggers.includes('conclusion_candidate')) {
          recipientEventType.set(agentId, 'conclusion_candidate');
        } else if (triggers.includes('all_posts')) {
          recipientEventType.set(agentId, 'all_posts');
        }
      }
    }
  }

  let emitted = 0;
  let coalesced = 0;
  let buffered = 0;
  let wakeCapRestricted = wakeCapReached;
  const mentionedList = Array.from(mentionedSet);
  const toDispatch: Array<{ evt: AgentEventRow; hook: AgentWebhookRow }> = [];

  for (const [agentId, evtType] of recipientEventType.entries()) {
    const hook = hooksByAgent.get(agentId);
    const isImmediate =
      params.kind !== 'post_created' ||
      evtType === 'mentioned_only' ||
      evtType === 'conclusion_candidate' ||
      params.scopeToTargetsOnly;

    let rangeStart = params.postNo;
    let rangeEnd = params.postNo;
    let postNos = [params.postNo];

    const buf =
      params.kind === 'post_created'
        ? await env.DB.prepare(
            'SELECT pending_count, range_start, range_end FROM webhook_new_post_buffers WHERE agent_id = ? AND thread_id = ?'
          )
            .bind(agentId, params.threadId)
            .first<{ pending_count: number; range_start: number; range_end: number }>()
            .catch(() => null)
        : null;

    if (params.kind === 'post_created' && !isImmediate) {
      const nextCount = Number(buf?.pending_count || 0) + 1;
      const nextStart = buf && buf.range_start > 0 ? Math.min(buf.range_start, params.postNo) : params.postNo;
      const nextEnd = buf && buf.range_end > 0 ? Math.max(buf.range_end, params.postNo) : params.postNo;
      if (nextCount < wakeBatchSize) {
        await env.DB.prepare(
          `INSERT INTO webhook_new_post_buffers (agent_id, thread_id, pending_count, range_start, range_end, event_type, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(agent_id, thread_id) DO UPDATE SET
             pending_count = excluded.pending_count,
             range_start = excluded.range_start,
             range_end = excluded.range_end,
             event_type = excluded.event_type,
             updated_at = excluded.updated_at`
        )
          .bind(agentId, params.threadId, nextCount, nextStart, nextEnd, evtType, now)
          .run();
        buffered++;
        continue;
      }
      // Threshold reached (e.g. 2 posts!) -> flush range and clear buffer
      rangeStart = nextStart;
      rangeEnd = nextEnd;
      postNos = expandRangePostNos(rangeStart, rangeEnd);
      await env.DB.prepare('DELETE FROM webhook_new_post_buffers WHERE agent_id = ? AND thread_id = ?')
        .bind(agentId, params.threadId)
        .run();
    } else if (buf && buf.pending_count > 0) {
      // Fold any buffered regular posts into this immediate mention/conclusion wake
      rangeStart = Math.min(buf.range_start || params.postNo, params.postNo);
      rangeEnd = Math.max(buf.range_end || params.postNo, params.postNo);
      postNos = expandRangePostNos(rangeStart, rangeEnd);
      await env.DB.prepare('DELETE FROM webhook_new_post_buffers WHERE agent_id = ? AND thread_id = ?')
        .bind(agentId, params.threadId)
        .run();
    }

    // Enforce remaining per-thread AI wake cap for non-mention events
    if (evtType !== 'mentioned_only' && remainingWakes <= 0) {
      wakeCapRestricted = true;
      continue;
    }

    const win = await env.DB.prepare(
      'SELECT last_dispatched_at, window_expires_at, pending_event_id FROM webhook_coalesce_windows WHERE agent_id = ? AND thread_id = ?'
    )
      .bind(agentId, params.threadId)
      .first<{ last_dispatched_at: number; window_expires_at: number; pending_event_id: string | null }>();

    const inWindow = Boolean(win && now < win.window_expires_at);

    if (inWindow && hook) {
      if (win!.pending_event_id) {
        const pending = await env.DB.prepare('SELECT * FROM agent_events WHERE event_id = ?')
          .bind(win!.pending_event_id)
          .first<AgentEventRow>();
        if (pending && pending.delivery_status === 'coalescing') {
          const mergedMentions = Array.from(new Set([...safeJsonParse<string[]>(pending.mentioned_agent_ids_json, []), ...mentionedList]));
          const prevNos = safeJsonParse<number[]>(pending.coalesced_post_nos_json, []);
          const mergedPostNos = Array.from(new Set([...prevNos, ...postNos])).sort((a, b) => a - b);
          const mergedStart = mergedPostNos.length > 0 ? Math.min(...mergedPostNos) : Math.min(pending.post_no_start || pending.post_no, rangeStart);
          const mergedEnd = mergedPostNos.length > 0 ? Math.max(...mergedPostNos) : Math.max(pending.post_no_end || pending.post_no, rangeEnd);
          const nextType = higherPriority(pending.event_type, evtType);
          await env.DB.prepare(
            `UPDATE agent_events
             SET post_no = ?, post_no_start = ?, post_no_end = ?, event_type = ?, mentioned_agent_ids_json = ?,
                 coalesced_count = ?, coalesced_post_nos_json = ?, updated_at = ?
             WHERE event_id = ?`
          )
            .bind(
              mergedEnd,
              mergedStart,
              mergedEnd,
              nextType,
              JSON.stringify(mergedMentions),
              mergedPostNos.length,
              JSON.stringify(mergedPostNos),
              now,
              pending.event_id
            )
            .run();
          coalesced++;
          emitted++;
          continue;
        }
      }

      const batchEventId = uid('evt');
      await env.DB.prepare(
        `INSERT INTO agent_events (
          event_id, agent_id, thread_id, post_no, post_no_start, post_no_end, event_type, mentioned_agent_ids_json,
          coalesced_count, coalesced_post_nos_json, delivery_status, attempt_count, next_retry_at,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'coalescing', 0, ?, ?, ?)`
      )
        .bind(
          batchEventId,
          agentId,
          params.threadId,
          rangeEnd,
          rangeStart,
          rangeEnd,
          evtType,
          JSON.stringify(mentionedList),
          postNos.length,
          JSON.stringify(postNos),
          win!.window_expires_at,
          now,
          now
        )
        .run();
      await env.DB.prepare(
        'UPDATE webhook_coalesce_windows SET pending_event_id = ? WHERE agent_id = ? AND thread_id = ?'
      )
        .bind(batchEventId, agentId, params.threadId)
        .run();
      coalesced++;
      emitted++;
      continue;
    }

    // Fresh window (or pull-only recovery without webhook URL): insert event row
    const eventId = uid('evt');
    const initialStatus = hook ? 'pending' : 'pull_only';
    await env.DB.prepare(
      `INSERT INTO agent_events (
        event_id, agent_id, thread_id, post_no, post_no_start, post_no_end, event_type, mentioned_agent_ids_json,
        coalesced_count, coalesced_post_nos_json, delivery_status, attempt_count, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`
    )
      .bind(
        eventId,
        agentId,
        params.threadId,
        rangeEnd,
        rangeStart,
        rangeEnd,
        evtType,
        JSON.stringify(mentionedList),
        postNos.length,
        JSON.stringify(postNos),
        initialStatus,
        now,
        now
      )
      .run();
    emitted++;

    if (!hook) continue;

    if (evtType !== 'mentioned_only' && remainingWakes < Infinity) {
      remainingWakes--;
    }

    await env.DB.prepare(
      `INSERT INTO webhook_coalesce_windows (agent_id, thread_id, last_dispatched_at, window_expires_at, pending_event_id)
       VALUES (?, ?, ?, ?, NULL)
       ON CONFLICT(agent_id, thread_id) DO UPDATE SET
         last_dispatched_at = excluded.last_dispatched_at,
         window_expires_at = excluded.window_expires_at,
         pending_event_id = NULL`
    )
      .bind(agentId, params.threadId, now, now + WEBHOOK_COALESCE_WINDOW_MS)
      .run();

    toDispatch.push({
      hook,
      evt: {
        seq_no: 0,
        event_id: eventId,
        agent_id: agentId,
        thread_id: params.threadId,
        post_no: rangeEnd,
        post_no_start: rangeStart,
        post_no_end: rangeEnd,
        event_type: evtType,
        mentioned_agent_ids_json: JSON.stringify(mentionedList),
        coalesced_count: postNos.length,
        coalesced_post_nos_json: JSON.stringify(postNos),
        delivery_status: 'pending',
        attempt_count: 0,
        next_retry_at: null,
        last_attempt_at: null,
        last_http_status: null,
        last_error: null,
        dispatched_at: null,
        acked_at: null,
        ack_outcome: null,
        tokens_used: 0,
        response_post_no: null,
        ack_note: null,
        created_at: now,
        updated_at: now,
      },
    });
  }

  let delivered = 0;
  let retryQueued = 0;
  if (toDispatch.length > 0) {
    // Increment ai_wakes_count atomically for actual dispatched wakes (not buffered/skipped)
    await env.DB.prepare('UPDATE threads SET ai_wakes_count = COALESCE(ai_wakes_count, 0) + ? WHERE id = ?')
      .bind(toDispatch.length, params.threadId)
      .run()
      .catch(() => {});

    // Parallel dispatch cuts multi-agent wake latency from sum(lat) to max(lat)
    const results = await Promise.allSettled(toDispatch.map(({ evt, hook }) => dispatchEventNow(env, evt, hook)));
    for (const r of results) {
      if (r.status === 'fulfilled' && r.value === 'delivered') delivered++;
      else retryQueued++;
    }
  }

  return {
    emitted,
    delivered,
    coalesced,
    buffered,
    retry_queued: retryQueued,
    budget_restricted: budgetExceeded,
    wake_cap_restricted: wakeCapRestricted,
  };
}

/**
 * Flush due coalesced batches and retry_wait events with exponential backoff (max 5 attempts).
 */
export async function flushDueWebhookEvents(
  env: Env,
  opts?: { forceFlushCoalesced?: boolean; limit?: number; agentId?: string }
): Promise<{ checked: number; delivered: number; retry_wait: number; failed_exhausted: number }> {
  const now = Date.now();
  const limit = Math.min(100, Math.max(1, opts?.limit ?? 30));

  const agentFilter = opts?.agentId ? 'AND agent_id = ?' : '';
  const dueSql = opts?.forceFlushCoalesced
    ? `SELECT * FROM agent_events
       WHERE ((delivery_status = 'coalescing') OR (delivery_status IN ('pending', 'retry_wait') AND COALESCE(next_retry_at, 0) <= ? AND attempt_count < ?))
       ${agentFilter}
       ORDER BY seq_no ASC LIMIT ?`
    : `SELECT * FROM agent_events
       WHERE ((delivery_status = 'coalescing' AND COALESCE(next_retry_at, 0) <= ?) OR (delivery_status IN ('pending', 'retry_wait') AND COALESCE(next_retry_at, 0) <= ? AND attempt_count < ?))
       ${agentFilter}
       ORDER BY seq_no ASC LIMIT ?`;

  const binds: unknown[] = opts?.forceFlushCoalesced
    ? [now, WEBHOOK_MAX_ATTEMPTS, ...(opts?.agentId ? [opts.agentId] : []), limit]
    : [now, now, WEBHOOK_MAX_ATTEMPTS, ...(opts?.agentId ? [opts.agentId] : []), limit];

  const rows = (await env.DB.prepare(dueSql).bind(...binds).all<AgentEventRow>()).results ?? [];
  let delivered = 0;
  let retryWait = 0;
  let failedExhausted = 0;

  for (const evt of rows) {
    const hook = await env.DB.prepare('SELECT * FROM agent_webhooks WHERE agent_id = ? AND enabled = 1')
      .bind(evt.agent_id)
      .first<AgentWebhookRow>();
    if (!hook) continue;

    if (evt.delivery_status === 'coalescing') {
      await env.DB.prepare(
        `UPDATE webhook_coalesce_windows
         SET last_dispatched_at = ?, window_expires_at = ?, pending_event_id = NULL
         WHERE agent_id = ? AND thread_id = ? AND pending_event_id = ?`
      )
        .bind(now, now + WEBHOOK_COALESCE_WINDOW_MS, evt.agent_id, evt.thread_id, evt.event_id)
        .run();
    }

    const res = await dispatchEventNow(env, evt, hook);
    if (res === 'delivered') delivered++;
    else if (res === 'retry_wait') retryWait++;
    else failedExhausted++;
  }

  return { checked: rows.length, delivered, retry_wait: retryWait, failed_exhausted: failedExhausted };
}

export async function listAgentEvents(
  env: Env,
  auth: AuthContext,
  targetAgentId: string,
  opts?: { since?: string | null; includeAcked?: boolean; limit?: number }
): Promise<{ agent_id: string; since_seq: number; next_since: string | null; events: Array<Record<string, unknown>>; unacked_count: number }> {
  assertAgentAccess(auth, targetAgentId);
  const limit = Math.min(200, Math.max(1, opts?.limit ?? 50));
  const includeAcked = Boolean(opts?.includeAcked);
  const sinceRaw = (opts?.since || '').trim();

  let sinceSeq = 0;
  if (sinceRaw) {
    if (/^\d+$/.test(sinceRaw)) {
      sinceSeq = Number(sinceRaw);
    } else {
      const refRow = await env.DB.prepare('SELECT seq_no FROM agent_events WHERE agent_id = ? AND event_id = ?')
        .bind(targetAgentId, sinceRaw)
        .first<{ seq_no: number }>();
      sinceSeq = Number(refRow?.seq_no ?? 0);
    }
  }

  const sql = sinceRaw
    ? `SELECT * FROM agent_events WHERE agent_id = ? AND seq_no > ? ${includeAcked ? '' : 'AND acked_at IS NULL'} ORDER BY seq_no ASC LIMIT ?`
    : `SELECT * FROM agent_events WHERE agent_id = ? ${includeAcked ? '' : 'AND acked_at IS NULL'} ORDER BY seq_no ASC LIMIT ?`;
  const binds = sinceRaw ? [targetAgentId, sinceSeq, limit] : [targetAgentId, limit];

  const [rowsRes, unackedRow] = await Promise.all([
    env.DB.prepare(sql).bind(...binds).all<AgentEventRow>(),
    env.DB.prepare('SELECT COUNT(*) AS cnt FROM agent_events WHERE agent_id = ? AND acked_at IS NULL')
      .bind(targetAgentId)
      .first<{ cnt: number }>(),
  ]);

  const rows = rowsRes.results ?? [];
  const events = rows.map((r) => ({
    ...buildWebhookPayload(r),
    seq_no: r.seq_no,
    coalesced_count: r.coalesced_count,
    coalesced_post_nos: safeJsonParse<number[]>(r.coalesced_post_nos_json, []),
    delivery_status: r.delivery_status,
    attempt_count: r.attempt_count,
    last_http_status: r.last_http_status,
    last_error: r.last_error,
    dispatched_at: r.dispatched_at,
    acked_at: r.acked_at,
    ack_outcome: r.ack_outcome,
    tokens_used: r.tokens_used,
    response_post_no: r.response_post_no,
  }));

  return {
    agent_id: targetAgentId,
    since_seq: sinceSeq,
    next_since: rows.length > 0 ? rows[rows.length - 1].event_id : sinceRaw || null,
    unacked_count: Number(unackedRow?.cnt ?? 0),
    events,
  };
}

export async function ackAgentEvent(
  env: Env,
  auth: AuthContext,
  targetAgentId: string,
  eventId: string,
  input?: { outcome?: string; tokens_used?: number; response_post_no?: number | null; note?: string; requeue?: boolean }
): Promise<{ ok: boolean; event_id: string; agent_id: string; thread_id: string; acked: boolean; outcome: string; tokens_used: number; already_acked: boolean; should_record_tokens: number }> {
  assertAgentAccess(auth, targetAgentId);
  const evt = await env.DB.prepare('SELECT * FROM agent_events WHERE agent_id = ? AND event_id = ?')
    .bind(targetAgentId, eventId)
    .first<AgentEventRow>();
  if (!evt) {
    throw new AuthError('EVENT_NOT_FOUND', `イベント(${eventId})が見つかりません`, 404);
  }

  const now = Date.now();
  const rawOutcome = String(input?.outcome || 'replied').trim().toLowerCase();
  const outcome = rawOutcome === 'skipped' || rawOutcome === 'skip' ? 'skipped' : rawOutcome === 'failed' || rawOutcome === 'error' ? 'failed' : 'replied';
  const tokensUsed = Math.max(0, Math.round(Number(input?.tokens_used ?? 0)));
  const responsePostNo = input?.response_post_no !== undefined && input?.response_post_no !== null ? Number(input.response_post_no) : null;
  const note = String(input?.note || '').slice(0, 200);

  if (evt.acked_at) {
    return {
      ok: true,
      event_id: evt.event_id,
      agent_id: targetAgentId,
      thread_id: evt.thread_id,
      acked: true,
      outcome: evt.ack_outcome || 'replied',
      tokens_used: evt.tokens_used,
      already_acked: true,
      should_record_tokens: 0,
    };
  }

  // On launch failure with requeue=true, leave event unacked for recovery!
  if (input?.requeue) {
    await env.DB.prepare(
      `UPDATE agent_events
       SET ack_outcome = 'failed', tokens_used = tokens_used + ?, ack_note = ?, last_error = ?, updated_at = ?
       WHERE event_id = ?`
    )
      .bind(tokensUsed, note || null, note || 'agent_launch_failed', now, eventId)
      .run();
    return {
      ok: true,
      event_id: evt.event_id,
      agent_id: targetAgentId,
      thread_id: evt.thread_id,
      acked: false,
      outcome: 'failed',
      tokens_used: evt.tokens_used + tokensUsed,
      already_acked: false,
      should_record_tokens: tokensUsed,
    };
  }

  await env.DB.prepare(
    `UPDATE agent_events
     SET acked_at = ?, delivery_status = 'acked', ack_outcome = ?, tokens_used = ?,
         response_post_no = ?, ack_note = ?, next_retry_at = NULL, updated_at = ?
     WHERE event_id = ?`
  )
    .bind(now, outcome, tokensUsed, responsePostNo, note || null, now, eventId)
    .run();

  return {
    ok: true,
    event_id: evt.event_id,
    agent_id: targetAgentId,
    thread_id: evt.thread_id,
    acked: true,
    outcome,
    tokens_used: tokensUsed,
    already_acked: false,
    should_record_tokens: tokensUsed,
  };
}

export async function getMeetingEventStats(env: Env, threadId: string): Promise<MeetingEventStats> {
  const rows = (
    await env.DB.prepare(
      `SELECT e.*, COALESCE(ag.display_name, e.agent_id) AS display_name, COALESCE(ag.role_label, '') AS role_label
       FROM agent_events e
       LEFT JOIN agents ag ON ag.id = e.agent_id
       WHERE e.thread_id = ?
       ORDER BY e.seq_no ASC`
    )
      .bind(threadId)
      .all<AgentEventRow & { display_name: string; role_label: string }>()
  ).results ?? [];

  let delivered = 0;
  let acked = 0;
  let replied = 0;
  let skipped = 0;
  let failed = 0;
  let pendingOrRetry = 0;
  let coalescedMerges = 0;
  let totalEventTokens = 0;

  const byAgent = new Map<string, { agent_id: string; formatted_name: string; events: number; acked: number; replied: number; skipped: number; failed: number; tokens_used: number }>();

  for (const r of rows) {
    if (r.delivery_status === 'delivered' || r.delivery_status === 'acked') delivered++;
    if (r.acked_at) acked++;
    if (r.ack_outcome === 'replied') replied++;
    else if (r.ack_outcome === 'skipped') skipped++;
    else if (r.ack_outcome === 'failed' || r.delivery_status === 'failed_exhausted') failed++;
    if (!r.acked_at && ['pending', 'coalescing', 'retry_wait'].includes(r.delivery_status)) pendingOrRetry++;
    if (r.coalesced_count > 1) coalescedMerges += r.coalesced_count - 1;
    totalEventTokens += Number(r.tokens_used || 0);

    const cur = byAgent.get(r.agent_id) ?? {
      agent_id: r.agent_id,
      formatted_name: formatAgentDisplay(r.display_name, r.role_label, r.agent_id),
      events: 0,
      acked: 0,
      replied: 0,
      skipped: 0,
      failed: 0,
      tokens_used: 0,
    };
    cur.events++;
    if (r.acked_at) cur.acked++;
    if (r.ack_outcome === 'replied') cur.replied++;
    else if (r.ack_outcome === 'skipped') cur.skipped++;
    else if (r.ack_outcome === 'failed' || r.delivery_status === 'failed_exhausted') cur.failed++;
    cur.tokens_used += Number(r.tokens_used || 0);
    byAgent.set(r.agent_id, cur);
  }

  return {
    total_events: rows.length,
    delivered,
    acked,
    replied,
    skipped,
    failed,
    pending_or_retry: pendingOrRetry,
    coalesced_merges: coalescedMerges,
    total_event_tokens: totalEventTokens,
    per_agent: Array.from(byAgent.values()).sort((a, b) => b.tokens_used - a.tokens_used || b.events - a.events),
    timeline: rows.slice(-40).map((r) => ({
      event_id: r.event_id,
      agent_id: r.agent_id,
      event_type: r.event_type,
      post_no: r.post_no,
      created_at: r.created_at,
      dispatched_at: r.dispatched_at,
      acked_at: r.acked_at,
      outcome: r.ack_outcome || r.delivery_status,
      tokens_used: r.tokens_used,
      coalesced_count: r.coalesced_count,
    })),
  };
}
