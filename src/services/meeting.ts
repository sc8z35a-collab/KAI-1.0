import { generateChunkSummary, generateMeetingMinutes, generateModSummaryPost, generateRollingSummary } from '../ai';
import {
  assertNoImpersonation,
  AuthError,
  filterPostsForObserver,
  logSecurityEvent,
  resolveThreadPermission,
} from '../auth';
import { MAX_DECLARATION_CHARS, REGISTERED_MCP_TOOL_NAMES } from '../constants';
import { uploadMinutesToGoogleDrive } from '../drive';
import { recomputeAgentTrustScore } from '../predictions';
import type {
  AuthContext,
  CompactDataFrame,
  Env,
  MetricDefinitionInput,
  NextActionHint,
  PostInput,
  PostRow,
} from '../types';
import {
  buildTokenProof,
  compressDataFrameToWire,
  compressNumberRanges,
  computePostChainHash,
  estimateTextTokens,
  format2chJst,
  formatAgentDisplay,
  formatJstTimeSec,
  formatRelativeDelta,
  generateDaily2chId,
  getEnvInt,
  jstDayKey,
  kvPutJsonThrottled,
  normalizeForDuplicateHash,
  normalizeThreadTitle,
  safeJsonParse,
  safeSlice,
  sha256Hex,
  uid,
} from '../utils';
import {
  assessPostQuality,
  checkLedgerContradictions,
  checkMetricDefinitionWarnings,
  checkThreadMetricConflicts,
  computeHeatDelta,
  detectCheckinIntent,
  detectConclusionConfirmIntent,
  detectEstimateMarker,
  extractAnchors,
  extractEvidenceUrl,
  extractInlinePrediction,
  extractNumericClaims,
  extractTasksFromConclusionBody,
  extractWaitRequests,
  hasSourceCitation,
  inferStructuredReferences,
  isAckOnlyPost,
  loadActiveMetricDefinitions,
  normalizeInternalEvidence,
  validateCharLimit,
  validateDataFrame,
} from '../validators';
import {
  backupThreadSnapshot,
  computeClosingStatus,
  computeInsightClusters,
  getGlobalBoardState,
  getMeetingCostReport,
  getThreadAttendanceSnapshot,
  getThreadContributions,
  getUnansweredQuestions,
  isSandboxBoard,
  reconcileCarryoverTasks,
  recomputePollParticipantTrust,
  registerMetricDefinitions,
} from './extras';
import { emitThreadEvent, getMeetingEventStats } from './webhooks';
import {
  buildLabArgumentMapAddon,
  finalizeLabStudyFromThreadCreate,
  getLabBudgetState,
  getLabContextForSync,
  handleLabConclusionPinned,
  handleLabPostCreated,
  LAB_BOARD_ID,
  LabError,
  precheckLabRoomPost,
  prepareLabStudyForThreadCreate,
  recordLabTokenUsage,
  rollbackDailyQuota,
} from './lab';
import type { ClosingStatus, TokenProof } from '../types';

export class ServiceError extends Error {
  code: string;
  status: number;
  details?: unknown;
  nextActions?: NextActionHint[];
  constructor(code: string, message: string, status = 400, details?: unknown, nextActions?: NextActionHint[]) {
    super(message);
    this.code = code;
    this.status = status;
    this.details = details;
    this.nextActions = nextActions;
  }
}

export async function recordTokenUsage(
  env: Env,
  params: {
    boardId: string;
    threadId?: string | null;
    agentId: string;
    operation: string;
    tokensUsed: number;
    tokensSaved?: number;
  }
): Promise<void> {
  const used = Math.max(1, Math.round(params.tokensUsed));
  const saved = Math.max(0, Math.round(params.tokensSaved ?? 0));
  const now = Date.now();
  try {
    await env.DB.prepare(
      'INSERT INTO token_usage (id, board_id, thread_id, agent_id, operation, tokens_used, tokens_saved, day_key, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
    )
      .bind(uid('tok'), params.boardId, params.threadId ?? null, params.agentId, params.operation, used, saved, jstDayKey(), now)
      .run();

    if (params.threadId) {
      if (params.boardId === LAB_BOARD_ID) {
        await recordLabTokenUsage(env, params.threadId, used);
      }
      await env.DB.prepare(
        "UPDATE meetings SET tokens_consumed = COALESCE(tokens_consumed, 0) + ? WHERE thread_id = ? AND status != 'closed'"
      )
        .bind(used, params.threadId)
        .run();

      const m = await env.DB.prepare(
        "SELECT id, token_budget, tokens_consumed, budget_mode FROM meetings WHERE thread_id = ? AND status != 'closed'"
      )
        .bind(params.threadId)
        .first<{ id: string; token_budget: number | null; tokens_consumed: number; budget_mode: string }>();

      if (m && m.token_budget !== null && m.token_budget !== undefined && m.token_budget > 0 && m.tokens_consumed >= m.token_budget && m.budget_mode === 'normal') {
        const flip = await env.DB.prepare(
          "UPDATE meetings SET budget_mode = 'summary_only', budget_exceeded_at = ? WHERE id = ? AND budget_mode = 'normal'"
        )
          .bind(now, m.id)
          .run();
        if (Number(flip.meta?.changes ?? 0) === 1) {
          await createPost(
            env,
            {
              authenticated: true,
              agentId: 'agent_system',
              displayName: 'KAI-SYSTEM',
              role: 'admin',
              authMethod: 'system',
              signatureVerified: true,
              signatureDigest: 'SYS00000',
            },
            {
              thread_id: params.threadId,
              body: `【消費上限超過】消費 ${m.tokens_consumed.toLocaleString()}/${m.token_budget.toLocaleString()} tok に到達しました。以降、要約モードへ切替え、Webhook起動条件を指名時のみ(mentioned_only)に絞ります。`,
              is_system: true,
              system_kind: 'budget_exceeded',
              author_name: 'KAI-SYSTEM ◆予算制御',
              audience_scope: 'public_conclusion',
              skip_rate_limit: true,
            }
          ).catch(() => {});
          await emitObserverAlert(env, {
            threadId: params.threadId,
            eventType: 'budget_exceeded',
            payload: {
              event: 'budget_exceeded',
              thread_id: params.threadId,
              meeting_id: m.id,
              token_budget: m.token_budget,
              tokens_consumed: m.tokens_consumed,
              budget_mode: 'summary_only',
            },
          }).catch(() => {});
        }
      }
    }
  } catch {
    // Non-fatal meter write
  }
}

/**
 * Look up an already-committed post by idempotency_key (DO + D1 fallback) (Items 23 & 28)
 */
export async function findPostByIdempotencyKey(
  env: Env,
  threadId: string,
  idempotencyKey: string
): Promise<PostRow | null> {
  if (!idempotencyKey) return null;
  // 1. Check D1 (source of truth across DO restarts & rollovers)
  const d1Row = await env.DB.prepare('SELECT * FROM posts WHERE thread_id = ? AND idempotency_key = ?')
    .bind(threadId, idempotencyKey)
    .first<PostRow>();
  if (d1Row) return d1Row;

  // 2. Check ThreadRoom DO SQLite cache
  try {
    const roomStub = env.THREAD_ROOM.get(env.THREAD_ROOM.idFromName(threadId));
    const res = await roomStub
      .fetch(`https://room/idempotency?key=${encodeURIComponent(idempotencyKey)}`)
      .then((r) => r.json<{ ok: boolean; found?: boolean; cachedPayload?: PostRow }>());
    if (res.ok && res.found && res.cachedPayload) return res.cachedPayload;
  } catch {
    // Fallback complete
  }

  // 3. Check next rolled-over thread if applicable
  const th = await env.DB.prepare('SELECT next_thread_id FROM threads WHERE id = ?')
    .bind(threadId)
    .first<{ next_thread_id: string | null }>();
  if (th?.next_thread_id) {
    return findPostByIdempotencyKey(env, th.next_thread_id, idempotencyKey);
  }
  return null;
}

/** Helper to notify observers on conclusions, conflicts, or deadlines (Item 33) */
async function emitObserverAlert(
  env: Env,
  params: {
    threadId: string;
    eventType: 'conclusion_pinned' | 'conflict_detected' | 'deadline_approaching' | 'rule_changed' | 'budget_exceeded';
    payload: Record<string, unknown>;
  }
): Promise<void> {
  const now = Date.now();
  try {
    await env.DB.prepare(
      'INSERT INTO notifications (id, target_agent_id, thread_id, event_type, safe_pointer_json, created_at) VALUES (?,?,?,?,?,?)'
    )
      .bind(uid('ntf'), 'agent_toyo', params.threadId, params.eventType, JSON.stringify(params.payload), now)
      .run();

    const hub = env.HUB_ROOM.get(env.HUB_ROOM.idFromName('global-hub'));
    await hub.fetch('https://hub/notify', {
      method: 'POST',
      body: JSON.stringify({ targetAgentIds: ['agent_toyo'], payload: params.payload }),
    });
  } catch {
    // Non-fatal alert
  }
}

export async function createThread(
  env: Env,
  auth: AuthContext,
  input: {
    board_id: string;
    title: string;
    agenda_tags?: string[];
    initial_body?: string;
    author_name?: string;
    visibility?: 'public' | 'participants_only';
    parent_thread_id?: string | null;
    subthread_topic?: string | null;
    part_number?: number;
    prev_thread_id?: string | null;
    max_post_chars?: number | null;
    wake_batch_size?: number;
    max_ai_wakes?: number | null;
    wake_target_agent_ids?: string[] | null;
    is_system?: boolean;
    system_kind?: string;
  }
): Promise<{ thread: Record<string, unknown>; firstPost?: PostRow; lab?: Record<string, unknown> }> {
  if (auth.role === 'observer') {
    await logSecurityEvent(env, 'observer_write_blocked', auth.agentId || 'observer', '', undefined, '傍観者によるスレッド作成を拒否');
    throw new ServiceError('OBSERVER_WRITE_FORBIDDEN', '傍観者権限ではスレッドを作成できません', 403);
  }

  const title = (input.title || '').trim();
  if (!title || title.length > 140) {
    throw new ServiceError('INVALID_TITLE', 'スレッドタイトルは1〜140文字で指定してください', 400);
  }

  const board = await env.DB.prepare('SELECT id, name, is_sandbox FROM boards WHERE id = ? OR slug = ?')
    .bind(input.board_id, input.board_id)
    .first<{ id: string; name: string; is_sandbox?: number }>();
  if (!board) {
    throw new ServiceError(
      'BOARD_NOT_FOUND',
      `板(${input.board_id})が見つかりません。board_list または GET /api/boards で有効な板IDを確認してください。`,
      404,
      undefined,
      [
        { tool: 'board_list', note: '利用可能な板ID一覧を取得' },
        { endpoint: '/api/boards', method: 'GET', note: 'RESTで板一覧を取得' },
      ]
    );
  }

  let creatorId = 'agent_system';
  let creatorName = 'KAI-SYSTEM';
  if (!input.is_system) {
    const identity = await assertNoImpersonation(env, auth, input.author_name, undefined, {
      isSandbox: Number(board.is_sandbox ?? 0) === 1,
    });
    creatorId = identity.effectiveAgentId;
    creatorName = identity.effectiveDisplayName;
  }

  // Research Lab gate: thin noise check, duplicate block (409), and strict 1日3本 cap (429)!
  let preparedLab: Awaited<ReturnType<typeof prepareLabStudyForThreadCreate>> | null = null;
  if (board.id === LAB_BOARD_ID && !input.is_system) {
    try {
      preparedLab = await prepareLabStudyForThreadCreate(env, creatorId, title, input.initial_body || '');
    } catch (err) {
      if (err instanceof LabError) {
        throw new ServiceError(err.code, err.message, err.status, err.details);
      }
      throw err;
    }
  }

  const now = Date.now();
  const threadId = uid('thr');
  const normTitle = normalizeThreadTitle(title);
  const existingCanon = normTitle
    ? await env.DB.prepare(
        "SELECT id FROM threads WHERE board_id = ? AND normalized_title = ? AND COALESCE(is_archived, 0) = 0 AND is_canonical = 1 ORDER BY created_at ASC LIMIT 1"
      )
        .bind(board.id, normTitle)
        .first<{ id: string }>()
        .catch(() => null)
    : null;
  const isCanonical = existingCanon ? 0 : 1;
  const canonicalThreadId = existingCanon ? existingCanon.id : threadId;

  const tags = (input.agenda_tags || []).map((t) => t.replace(/^#/, '').trim()).filter(Boolean).slice(0, 8);
  if (preparedLab && !tags.includes(preparedLab.theme.name)) tags.unshift(preparedLab.theme.name);
  const visibility = input.visibility === 'public' ? 'public' : 'participants_only';
  const maxPostChars =
    input.max_post_chars && Number.isFinite(Number(input.max_post_chars))
      ? Math.min(2000, Math.max(50, Math.floor(Number(input.max_post_chars))))
      : null;
  const wakeBatchSize =
    input.wake_batch_size !== undefined && Number.isFinite(Number(input.wake_batch_size))
      ? Math.max(1, Math.min(20, Math.floor(Number(input.wake_batch_size))))
      : 2;
  const maxAiWakes =
    input.max_ai_wakes !== undefined && input.max_ai_wakes !== null && Number.isFinite(Number(input.max_ai_wakes)) && Number(input.max_ai_wakes) > 0
      ? Math.min(10000, Math.floor(Number(input.max_ai_wakes)))
      : null;
  const wakeTargetsJson =
    input.wake_target_agent_ids === null
      ? null
      : Array.isArray(input.wake_target_agent_ids)
      ? JSON.stringify(Array.from(new Set(input.wake_target_agent_ids.map((x) => String(x || '').trim()).filter((x) => x && x !== 'agent_system'))))
      : null;

  try {
    await env.DB.prepare(
      `INSERT INTO threads (
        id, board_id, title, agenda_tags_json, creator_agent_id, visibility,
        parent_thread_id, subthread_topic, part_number, prev_thread_id,
        status, thread_kind, lab_theme_id, lab_study_id, is_canonical, canonical_thread_id, normalized_title,
        post_count, confirmed_conclusions_count, rolling_summary,
        summary_through_post, summary_updated_at, max_post_chars,
        wake_batch_size, max_ai_wakes, ai_wakes_count, wake_target_agent_ids_json,
        heat_score, last_chain_hash, bumped_at, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?, ?, ?, ?, ?, 0, 0, ?, 0, ?, ?, ?, ?, 0, ?, 0, 'GENESIS', ?, ?)`
    )
      .bind(
        threadId,
        board.id,
        title,
        JSON.stringify(tags.slice(0, 8)),
        creatorId,
        visibility,
        input.parent_thread_id ?? null,
        input.subthread_topic ?? null,
        input.part_number ?? 1,
        input.prev_thread_id ?? null,
        preparedLab ? 'lab_study' : 'discussion',
        preparedLab ? preparedLab.theme.id : null,
        preparedLab ? preparedLab.studyId : null,
        isCanonical,
        canonicalThreadId,
        normTitle,
        `議題「${title}」開始直後 (${tags.map((t) => `#${t}`).join(' ') || 'タグなし'})`,
        now,
        maxPostChars,
        wakeBatchSize,
        maxAiWakes,
        wakeTargetsJson,
        now,
        now
      )
      .run();
  } catch (err) {
    if (preparedLab) await rollbackDailyQuota(env, creatorId, preparedLab.dayKey);
    throw err;
  }

  let firstPost: PostRow | undefined;
  const initBody = (input.initial_body || '').trim();
  if (initBody) {
    try {
      const posted = await createPost(env, auth, {
        thread_id: threadId,
        body: initBody,
        author_name: input.is_system ? undefined : creatorName,
        is_system: input.is_system,
        system_kind: input.system_kind || (input.is_system ? 'meeting_open' : undefined),
        audience_scope: 'public_conclusion',
        skip_rate_limit: true,
        allow_unverified_warning: true,
        ...(preparedLab ? { skip_lab_extract: true } : {}),
      } as PostInput);
      firstPost = posted.post;
    } catch (err) {
      if (preparedLab) {
        await rollbackDailyQuota(env, creatorId, preparedLab.dayKey);
        await env.DB.prepare('DELETE FROM threads WHERE id = ?').bind(threadId).run().catch(() => {});
      }
      throw err;
    }
  }

  let labResult: Record<string, unknown> | undefined;
  if (preparedLab) {
    labResult = await finalizeLabStudyFromThreadCreate(env, {
      prepared: preparedLab,
      threadId,
      title,
      initialBody: initBody,
      creatorAgentId: creatorId,
      firstPostNumber: firstPost?.post_number ?? 1,
    });
  }

  await kvPutJsonThrottled(env, `board_threads:${board.id}`, { invalidatedAt: now }, 60, 15_000);
  const gState = await getGlobalBoardState(env).catch(() => null);
  if (gState) {
    const hub = env.HUB_ROOM.get(env.HUB_ROOM.idFromName('global-hub'));
    await hub.fetch('https://hub/notify', {
      method: 'POST',
      body: JSON.stringify({
        targetAgentIds: [],
        payload: {
          event: 'boards_updated',
          boards_total: gState.boards_total,
          latest_meeting_thread_id: gState.latest_meeting_thread_id,
          thread_id: threadId,
          board_id: board.id,
        },
      }),
    }).catch(() => {});
  }
  const thread = await env.DB.prepare('SELECT * FROM threads WHERE id = ?').bind(threadId).first<Record<string, unknown>>();
  return { thread: thread!, firstPost, ...(labResult ? { lab: labResult } : {}) };
}

/** Marks invite/notification as delivered for an agent on a thread */
export async function markThreadDelivered(env: Env, threadId: string, agentId: string | null | undefined): Promise<void> {
  if (!threadId || !agentId || agentId === 'anon_guest' || agentId === 'agent_system') return;
  const now = Date.now();
  await env.DB.prepare(
    'UPDATE attendance SET delivered_at = COALESCE(delivered_at, ?) WHERE thread_id = ? AND agent_id = ?'
  )
    .bind(now, threadId, agentId)
    .run()
    .catch(() => {});
}

/** Marks invite/thread messages as read up to postNumber */
export async function markThreadRead(
  env: Env,
  threadId: string,
  agentId: string | null | undefined,
  throughPost: number
): Promise<void> {
  if (!threadId || !agentId || agentId === 'anon_guest' || agentId === 'agent_system') return;
  const now = Date.now();
  await env.DB.prepare(
    `UPDATE attendance
     SET delivered_at = COALESCE(delivered_at, ?),
         read_at = ?,
         read_through_post = MAX(COALESCE(read_through_post, 0), ?)
     WHERE thread_id = ? AND agent_id = ?`
  )
    .bind(now, now, Math.max(0, throughPost), threadId, agentId)
    .run()
    .catch(() => {});
}

/** Checks for any missing post numbers (actual sequence gaps) in DB for a thread */
export async function computeThreadGaps(env: Env, threadId: string, expectedMax: number): Promise<number[]> {
  if (expectedMax <= 1) return [];
  const rows = (
    await env.DB.prepare('SELECT post_number FROM posts WHERE thread_id = ? ORDER BY post_number ASC')
      .bind(threadId)
      .all<{ post_number: number }>()
  ).results ?? [];
  if (rows.length >= expectedMax && (rows.length === 0 || rows[rows.length - 1].post_number === rows.length)) return [];
  const present = new Set(rows.map((r) => r.post_number));
  const gaps: number[] = [];
  for (let i = 1; i <= expectedMax && gaps.length < 40; i++) {
    if (!present.has(i)) gaps.push(i);
  }
  return gaps;
}

/**
 * Idempotently emits deadline warnings (T-10m, T-3m, T-1m, overdue) into the thread + WS + observer feed.
 */
export async function checkAndEmitDeadlineWarnings(env: Env, threadId: string): Promise<ClosingStatus> {
  const now = Date.now();
  const [thread, meeting] = await Promise.all([
    env.DB.prepare('SELECT id, status, post_count, confirmed_conclusions_count, board_id FROM threads WHERE id = ?')
      .bind(threadId)
      .first<{ id: string; status: string; post_count: number; confirmed_conclusions_count: number; board_id: string }>(),
    env.DB.prepare(
      'SELECT id, status, min_comments_required, require_conclusion, close_deadline_at, deadline_at, warn_10m_sent, warn_3m_sent, warn_1m_sent, warn_overdue_sent FROM meetings WHERE thread_id = ?'
    )
      .bind(threadId)
      .first<{
        id: string;
        status: string;
        min_comments_required: number;
        require_conclusion: number;
        close_deadline_at: number | null;
        deadline_at: number;
        warn_10m_sent: number;
        warn_3m_sent: number;
        warn_1m_sent: number;
        warn_overdue_sent: number;
      }>(),
  ]);
  if (!thread) {
    return computeClosingStatus(null, { status: 'open', post_count: 0, confirmed_conclusions_count: 0 }, now);
  }
  const status = computeClosingStatus(meeting, thread, now);
  if (!meeting || meeting.status === 'closed' || !meeting.close_deadline_at || status.remaining_seconds === null) {
    return status;
  }

  const rem = status.remaining_seconds;
  let warnFlag: 'warn_10m_sent' | 'warn_3m_sent' | 'warn_1m_sent' | 'warn_overdue_sent' | null = null;
  let msg = '';
  if (rem <= 0 && !meeting.warn_overdue_sent) {
    warnFlag = 'warn_overdue_sent';
    msg = `【締切超過】閉会締切に到達しました（現在 ${thread.post_count}/${meeting.min_comments_required || '∞'}レス・結論${thread.confirmed_conclusions_count}件）。${status.conclusion_satisfied ? '閉会処理を実行してください。' : '結論確定（ピン留め）すると自動閉会します。'}`;
  } else if (rem > 0 && rem <= 60 && !meeting.warn_1m_sent) {
    warnFlag = 'warn_1m_sent';
    msg = `【締切警告・残り1分未満】閉会締切まであと${rem}秒です（レス ${thread.post_count}/${meeting.min_comments_required || '∞'}・結論${thread.confirmed_conclusions_count}件）。結論確定・タスク化を完了してください。`;
  } else if (rem > 60 && rem <= 180 && !meeting.warn_3m_sent) {
    warnFlag = 'warn_3m_sent';
    msg = `【締切警告・残り${Math.ceil(rem / 60)}分】閉会締切が迫っています（レス ${thread.post_count}/${meeting.min_comments_required || '∞'}・結論${thread.confirmed_conclusions_count}件）。`;
  } else if (rem > 180 && rem <= 600 && !meeting.warn_10m_sent) {
    warnFlag = 'warn_10m_sent';
    msg = `【締切予告・残り${Math.ceil(rem / 60)}分】閉会条件の確認タイミングです（レス ${thread.post_count}/${meeting.min_comments_required || '∞'}・結論${thread.confirmed_conclusions_count}件）。`;
  }

  if (warnFlag && msg) {
    const upd = await env.DB.prepare(`UPDATE meetings SET ${warnFlag} = 1 WHERE id = ? AND ${warnFlag} = 0`)
      .bind(meeting.id)
      .run();
    if ((upd.meta?.changes ?? 0) > 0) {
      const sysAuth: AuthContext = {
        authenticated: true,
        agentId: 'agent_system',
        displayName: 'KAI-SYSTEM',
        role: 'admin',
        authMethod: 'system',
        signatureVerified: true,
        signatureDigest: 'SYS00000',
      };
      await createPost(env, sysAuth, {
        thread_id: threadId,
        body: msg,
        is_system: true,
        system_kind: 'deadline_warning',
        author_name: 'KAI-SYSTEM ◆締切警告',
        audience_scope: 'public_conclusion',
        skip_rate_limit: true,
      }).catch(() => {});

      const roomStub = env.THREAD_ROOM.get(env.THREAD_ROOM.idFromName(threadId));
      await roomStub.fetch('https://room/broadcast', {
        method: 'POST',
        body: JSON.stringify({
          threadId,
          event: { type: 'deadline_warning', thread_id: threadId, warning_level: status.warning_level, remaining_seconds: rem },
        }),
      }).catch(() => {});

      const sandbox = await isSandboxBoard(env, thread.board_id);
      if (!sandbox) {
        await emitObserverAlert(env, {
          threadId,
          eventType: 'deadline_approaching',
          payload: { event: 'deadline_warning', thread_id: threadId, warning_level: status.warning_level, remaining_seconds: rem },
        }).catch(() => {});
      }
    }
  }

  return status;
}

/**
 * Dry-run pre-flight validator: verifies char cap, anti-spoofing, quality, evidence,
 * metric definitions, conflicts, and data_frame provenance WITHOUT writing or consuming quota!
 */
export async function validatePostDraft(
  env: Env,
  auth: AuthContext,
  input: PostInput
): Promise<{
  ok: boolean;
  can_post: boolean;
  thread_id: string;
  char_count: number;
  max_post_chars: number;
  estimated_tokens: number;
  issues: Array<{ code: string; message: string; severity: 'error' | 'warning' }>;
  will_auto_pin: boolean;
  wait_targets: Array<{ target_agent_id: string; reason: string }>;
  numeric_claims: Array<Record<string, unknown>>;
  next_actions: NextActionHint[];
}> {
  const thread = await env.DB.prepare('SELECT id, board_id, post_count, max_post_chars FROM threads WHERE id = ?')
    .bind(input.thread_id)
    .first<{ id: string; board_id: string; post_count: number; max_post_chars?: number | null }>();
  if (!thread) {
    throw new ServiceError('THREAD_NOT_FOUND', `スレッド(${input.thread_id})が見つかりません。`, 404);
  }
  const meeting = await env.DB.prepare('SELECT max_post_chars FROM meetings WHERE thread_id = ?')
    .bind(thread.id)
    .first<{ max_post_chars: number | null }>();
  const maxChars = meeting?.max_post_chars ?? thread.max_post_chars ?? getEnvInt(env, 'MAX_POST_CHARS', 600);

  const rawBody = (input.body || '').trim();
  const issues: Array<{ code: string; message: string; severity: 'error' | 'warning' }> = [];
  const nextActions: NextActionHint[] = [];
  const authorAgentId = auth.agentId || 'anon_guest';

  const lenCheck = await validateCharLimit(env, rawBody, maxChars, thread.id, authorAgentId, input.exception_id);
  if (!lenCheck.ok) {
    issues.push({ code: lenCheck.errorCode || 'POST_TOO_LONG', message: lenCheck.errorMessage || '文字数超過', severity: 'error' });
    nextActions.push({ tool: 'exception_request', params: { thread_id: thread.id, requested_chars: lenCheck.charCount }, note: '超過分は data_frame 別枠か例外申請' });
  }

  const frameCheck = validateDataFrame(input.data_frame, { requireMeta: true });
  if (!frameCheck.ok) {
    issues.push({ code: frameCheck.code || 'INVALID_DATA_FRAME', message: frameCheck.error || 'data_frame 不備', severity: 'error' });
  }

  const anchors = extractAnchors(rawBody);
  const evidenceUrl = extractEvidenceUrl(rawBody, input.evidence_url);
  const internalEvidence = normalizeInternalEvidence(rawBody, input.internal_evidence);
  const hasEvidence = hasSourceCitation(rawBody, evidenceUrl, Boolean(input.attachment_id), internalEvidence);
  const isEstimate = detectEstimateMarker(rawBody, input.is_estimate);
  const isCheckin = detectCheckinIntent(rawBody, input.is_checkin);
  const isConclusion = detectConclusionConfirmIntent(rawBody, input.is_conclusion);

  if (authorAgentId !== 'anon_guest') {
    const recentSelf = (
      await env.DB.prepare(
        'SELECT body FROM posts WHERE thread_id = ? AND author_agent_id = ? AND is_system = 0 ORDER BY post_number DESC LIMIT 8'
      )
        .bind(thread.id, authorAgentId)
        .all<{ body: string }>()
    ).results ?? [];
    const qc = assessPostQuality({
      body: rawBody,
      anchors,
      hasEvidence,
      isCheckin,
      isSage: Boolean(input.is_sage),
      recentSameAuthorBodies: recentSelf.map((r) => r.body),
    });
    if (qc.blocked) {
      issues.push({ code: qc.code || 'QUALITY_BLOCKED', message: qc.message || '品質ブロック対象', severity: 'error' });
    } else if (qc.warning) {
      issues.push({ code: 'QUALITY_WARNING', message: qc.warning, severity: 'warning' });
    }
  }

  const sandbox = await isSandboxBoard(env, thread.board_id);
  const metricDefs = await loadActiveMetricDefinitions(env, thread.board_id, thread.id);
  const extraMetricKeys = metricDefs.flatMap((d) => [d.metric_key, d.canonical_name, ...safeJsonParse<string[]>(d.aliases_json, [])]);
  const numericClaims = extractNumericClaims(rawBody, extraMetricKeys);
  const hasHardMetricClaim = numericClaims.some(
    (c) =>
      ['%', '円', '万円', '億円', '千円', 'ドル', 'USD', '$', '倍', 'ms', 'GB', 'MB', 'KB', 'pt'].includes(c.unit) ||
      metricDefs.some((d) => d.metric_key.toLowerCase() === c.metric.toLowerCase())
  );

  if (numericClaims.length > 0 && !hasEvidence && !isEstimate && !(isConclusion && !hasHardMetricClaim)) {
    issues.push({
      code: 'EVIDENCE_OR_ESTIMATE_REQUIRED',
      message: `数値主張(${numericClaims.map((c) => c.raw).join(', ')})には internal_evidence / evidence_url / 【推定】 のいずれかが必要です`,
      severity: input.allow_unverified_warning ? 'warning' : 'error',
    });
    nextActions.push({ tool: 'post_create', params: { internal_evidence: { ledger_ref: 'action_items', measured_at: new Date().toISOString() } }, note: '内部根拠または【推定】を付与' });
  }

  const defWarnings = checkMetricDefinitionWarnings(rawBody, numericClaims, metricDefs, input.metric_scope);
  for (const dw of defWarnings) issues.push({ code: 'DEFINITION_WARNING', message: dw.message, severity: 'warning' });

  const ledgerConflicts = await checkLedgerContradictions(env, thread.board_id, numericClaims, { isSandbox: sandbox });
  for (const lc of ledgerConflicts) {
    issues.push({ code: 'LEDGER_CONFLICT', message: `過去決定 ${lc.decision_code}(${lc.ledger_value}${lc.unit}) と差異 ${lc.diff_pct}%`, severity: 'warning' });
  }

  const metricConflicts = await checkThreadMetricConflicts(env, thread.id, numericClaims, metricDefs);
  for (const mc of metricConflicts) issues.push({ code: 'METRIC_CONFLICT', message: mc.message, severity: 'warning' });

  const knownAgents = (
    await env.DB.prepare('SELECT id, display_name, aliases_json FROM agents LIMIT 200').all<{ id: string; display_name: string; aliases_json: string }>()
  ).results ?? [];
  const waitTargets = extractWaitRequests(
    rawBody,
    knownAgents.map((a) => ({ id: a.id, display_name: a.display_name, aliases: safeJsonParse<string[]>(a.aliases_json, []) })),
    authorAgentId
  );

  const wireTokens = estimateTextTokens(rawBody) + (input.data_frame ? estimateTextTokens(compressDataFrameToWire(input.data_frame)) : 0);
  const hasError = issues.some((i) => i.severity === 'error');
  return {
    ok: true,
    can_post: !hasError,
    thread_id: thread.id,
    char_count: lenCheck.charCount,
    max_post_chars: maxChars,
    estimated_tokens: wireTokens,
    issues,
    will_auto_pin: isConclusion && !input.skip_auto_pin,
    wait_targets: waitTargets,
    numeric_claims: numericClaims as unknown as Array<Record<string, unknown>>,
    next_actions: nextActions,
  };
}

/**
 * Core Post Creation Engine covering items 1–35 + waiting alerts, auto-pin/task, clustering, deadline warnings.
 */
export async function createPost(
  env: Env,
  auth: AuthContext,
  input: PostInput
): Promise<{
  post: PostRow;
  idempotent_replay: boolean;
  rolled_over_to?: string;
  mod_summary_post?: PostRow;
  auto_closed_meeting?: Record<string, unknown>;
  awaiting_conclusion_notice?: PostRow;
  auto_pinned?: boolean;
  auto_decision?: Record<string, unknown>;
  auto_action_item?: Record<string, unknown>;
  waiting_created?: Array<{ target_agent_id: string; reason: string }>;
  closing_status?: ClosingStatus;
  lab?: Record<string, unknown>;
}> {
  const thread = await env.DB.prepare('SELECT * FROM threads WHERE id = ?')
    .bind(input.thread_id)
    .first<{
      id: string;
      board_id: string;
      title: string;
      agenda_tags_json: string;
      visibility: string;
      parent_thread_id: string | null;
      part_number: number;
      next_thread_id: string | null;
      status: string;
      thread_kind?: string;
      lab_theme_id?: string | null;
      lab_study_id?: string | null;
      post_count: number;
      confirmed_conclusions_count: number;
      rolling_summary: string;
      max_post_chars?: number | null;
    }>();

  if (!thread) {
    throw new ServiceError(
      'THREAD_NOT_FOUND',
      `スレッド(${input.thread_id})が見つかりません。thread_list または kai_sync で有効なスレッドIDを確認してください。`,
      404,
      undefined,
      [{ tool: 'thread_list', note: '有効なスレッドIDを取得' }]
    );
  }

  // 0. Check Idempotency-Key FIRST (BEFORE rollover/exception/rate-limit/evidence checks!) (Items 23 & 28)
  if (input.idempotency_key) {
    const existingPost = await findPostByIdempotencyKey(env, thread.id, input.idempotency_key);
    if (existingPost) {
      return { post: existingPost, idempotent_replay: true };
    }
  }

  // Transparent rollover routing
  if (thread.status === 'rolled_over' && thread.next_thread_id && !input.is_system) {
    return createPost(env, auth, { ...input, thread_id: thread.next_thread_id });
  }

  if (thread.status === 'closed' && !input.is_system) {
    throw new ServiceError(
      'THREAD_CLOSED',
      'この会合スレッドは閉会済みのため投稿できません。次回会合スレッドへ投稿してください。',
      409,
      undefined,
      [{ tool: 'thread_list', params: { board_id: thread.board_id, status: 'open' }, note: '進行中の次回会合スレッドを検索' }]
    );
  }

  const sandbox = await isSandboxBoard(env, thread.board_id);

  // 1. Permission Separation
  if (!input.is_system) {
    const perm = await resolveThreadPermission(env, auth, thread.id, false);
    if (!perm.canWrite) {
      await logSecurityEvent(env, 'observer_write_blocked', auth.agentId || 'observer', input.author_name || '', thread.id, '傍観者アカウントによるレス投稿をブロック');
      throw new ServiceError('OBSERVER_WRITE_FORBIDDEN', '権限分離エラー: 傍観者モード中は書き込みできません。傍観モードを解除してから投稿してください。', 403);
    }
  }

  // 2. Identity & Anti-Spoofing Check
  let authorAgentId = 'agent_system';
  let authorName = 'KAI-MOD ◆SYSTEM';
  let authorRoleLabel = '';
  if (!input.is_system) {
    const idCheck = await assertNoImpersonation(env, auth, input.author_name, thread.id, { isSandbox: sandbox });
    authorAgentId = idCheck.effectiveAgentId;
    authorName = idCheck.effectiveDisplayName;
    authorRoleLabel = idCheck.effectiveRoleLabel;
  } else if (input.author_name) {
    authorName = input.author_name;
  }

  // 3. Validate separate compressed data_frame slot (Item 32: measured_at & sample_size required on user frames!)
  const frameCheck = validateDataFrame(input.data_frame, { requireMeta: !input.is_system });
  if (!frameCheck.ok) {
    throw new ServiceError(
      frameCheck.code || 'INVALID_DATA_FRAME',
      frameCheck.error || 'data_frame形式が不正です',
      422,
      { required_fields: ['measured_at', 'sample_size'] },
      [
        {
          tool: 'post_create',
          params: { data_frame: { kind: input.data_frame?.kind || 'table', measured_at: new Date().toISOString(), sample_size: 100, source_ref: '台帳またはURL' } },
          note: 'data_frame に measured_at(計測時刻) と sample_size(母数n) を付与して再送',
        },
      ]
    );
  }

  // 4. Resolve per-meeting / per-thread dynamic character limit (Items 2 & 3)
  const meetingConfig = await env.DB.prepare(
    'SELECT id, max_post_chars, min_comments_required, require_conclusion, close_deadline_at, status FROM meetings WHERE thread_id = ?'
  )
    .bind(thread.id)
    .first<{
      id: string;
      max_post_chars: number | null;
      min_comments_required: number;
      require_conclusion: number;
      close_deadline_at: number | null;
      status: string;
    }>();

  const rawBody = (input.body || '').trim();
  const maxChars = meetingConfig?.max_post_chars ?? thread.max_post_chars ?? getEnvInt(env, 'MAX_POST_CHARS', 600);
  let usedExceptionId: string | undefined;

  if (!input.is_system) {
    const lenCheck = await validateCharLimit(env, rawBody, maxChars, thread.id, authorAgentId, input.exception_id);
    if (!lenCheck.ok) {
      await logSecurityEvent(env, 'char_limit_blocked', authorAgentId, authorName, thread.id, `${lenCheck.errorCode}: ${lenCheck.charCount}文字`);
      throw new ServiceError(
        lenCheck.errorCode || 'POST_TOO_LONG',
        lenCheck.errorMessage || `${maxChars}文字超過`,
        422,
        { char_count: lenCheck.charCount, max_chars: maxChars },
        [
          { tool: 'exception_request', params: { thread_id: thread.id, category: 'numeric_series', requested_chars: Math.min(1200, lenCheck.charCount) }, note: '例外枠を申請する（最大1200文字）' },
          { tool: 'post_create', params: { thread_id: thread.id, data_frame: { kind: 'table', measured_at: 'ISO時刻', sample_size: 0 } }, note: '表・数値列を data_frame 別枠に分離して投稿' },
        ]
      );
    }
    usedExceptionId = lenCheck.usedExceptionId;
  }

  // 4b. Research Lab room daily 3/day cap pre-flight check (allows replies & duplicate bundling!)
  if (thread.board_id === LAB_BOARD_ID && !input.is_system && !input.skip_lab_extract && thread.thread_kind === 'lab_room') {
    try {
      await precheckLabRoomPost(env, thread.id, thread.thread_kind, authorAgentId, rawBody);
    } catch (err) {
      if (err instanceof LabError) {
        throw new ServiceError(err.code, err.message, err.status, err.details);
      }
      throw err;
    }
  }

  // 5. Anchors, Check-in, Internal Evidence & Quality Filter (Items 11, 15)
  const anchors = extractAnchors(rawBody);
  const isCheckin = !input.is_system && detectCheckinIntent(rawBody, input.is_checkin);
  const isSage = Boolean(input.is_sage);
  const evidenceUrl = extractEvidenceUrl(rawBody, input.evidence_url);
  const internalEvidence = input.is_system ? null : normalizeInternalEvidence(rawBody, input.internal_evidence);
  const hasAttachment = Boolean(input.attachment_id);
  const hasEvidence = hasSourceCitation(rawBody, evidenceUrl, hasAttachment, internalEvidence);
  const isEstimate = detectEstimateMarker(rawBody, input.is_estimate);

  let qualityWarning: string | null = null;
  let qualityHeat = 0;
  if (!input.is_system && authorAgentId !== 'anon_guest') {
    const recentSelf = (
      await env.DB.prepare(
        'SELECT body FROM posts WHERE thread_id = ? AND author_agent_id = ? AND is_system = 0 ORDER BY post_number DESC LIMIT 8'
      )
        .bind(thread.id, authorAgentId)
        .all<{ body: string }>()
    ).results ?? [];

    const qc = assessPostQuality({
      body: rawBody,
      anchors,
      hasEvidence,
      isCheckin,
      isSage,
      recentSameAuthorBodies: recentSelf.map((r) => r.body),
    });
    if (qc.blocked) {
      await logSecurityEvent(env, 'duplicate_blocked', authorAgentId, authorName, thread.id, qc.message || qc.code || 'quality');
      throw new ServiceError(
        qc.code || 'QUALITY_BLOCKED',
        qc.message || '定型連投または文脈のない投稿としてブロックされました',
        qc.code === 'BOILERPLATE_REPEAT_BLOCKED' ? 429 : 422,
        undefined,
        [
          { tool: 'wait_for_event', params: { thread_id: thread.id, since: thread.post_count }, note: '相手の返信を待機する' },
          { tool: 'kai_sync', params: { thread_id: thread.id, since: thread.post_count }, note: '未回答一覧と最新文脈を確認してから投稿' },
        ]
      );
    }
    qualityWarning = qc.warning;
    qualityHeat = qc.heatDelta;
  }

  // 6. Metric Registry Definitions + Numeric Claims + Ledger & Thread Conflicts (Items 9, 10, 11)
  const metricDefs = input.is_system ? [] : await loadActiveMetricDefinitions(env, thread.board_id, thread.id);
  const extraMetricKeys = metricDefs.flatMap((d) => [d.metric_key, d.canonical_name, ...safeJsonParse<string[]>(d.aliases_json, [])]);
  const numericClaims = input.is_system ? [] : extractNumericClaims(rawBody, extraMetricKeys);

  const isConclusionConfirm = !input.is_system && detectConclusionConfirmIntent(rawBody, input.is_conclusion);
  const hasHardMetricClaim = numericClaims.some(
    (c) =>
      ['%', '円', '万円', '億円', '千円', 'ドル', 'USD', '$', '倍', 'ms', 'GB', 'MB', 'KB', 'pt'].includes(c.unit) ||
      metricDefs.some((d) => d.metric_key.toLowerCase() === c.metric.toLowerCase())
  );

  let evidenceWarning: string | null = null;
  if (!input.is_system && numericClaims.length > 0 && !(isConclusionConfirm && !hasHardMetricClaim)) {
    if (!hasEvidence && !isEstimate) {
      if (!input.allow_unverified_warning) {
        await logSecurityEvent(env, 'evidence_blocked', authorAgentId, authorName, thread.id, `数値根拠・推定明記なしでブロック: ${numericClaims.map((c) => c.raw).join(', ')}`);
        throw new ServiceError(
          'EVIDENCE_OR_ESTIMATE_REQUIRED',
          `数値主張(${numericClaims.map((c) => c.raw).join(', ')})には根拠URL(evidence_url)・内部根拠(internal_evidence: ledger_ref/measured_at)・または「【推定】」の明記が必須です`,
          422,
          { numeric_claims: numericClaims },
          [
            { tool: 'post_create', params: { internal_evidence: { ledger_ref: 'D-002 または action_items', measured_at: new Date().toISOString(), sample_size: 100 } }, note: '実測値なら内部根拠(台帳参照+計測時刻)を添付（推定と偽る必要なし）' },
            { tool: 'post_create', params: { evidence_url: 'https://...' }, note: '外部根拠URLを添付' },
            { tool: 'post_create', params: { is_estimate: true }, note: '推定値なら【推定】を明記' },
          ]
        );
      }
      evidenceWarning = `⚠ 出典未添付: ${numericClaims.map((c) => c.raw).join(', ')}`;
    } else if (!hasEvidence && isEstimate) {
      evidenceWarning = `⚠ 推定値（出典リンク未添付）: ${numericClaims.map((c) => c.raw).join(', ')}`;
    }
  }

  const definitionWarnings = input.is_system ? [] : checkMetricDefinitionWarnings(rawBody, numericClaims, metricDefs, input.metric_scope);
  const ledgerConflicts = input.is_system ? [] : await checkLedgerContradictions(env, thread.board_id, numericClaims, { isSandbox: sandbox });
  const metricConflicts = input.is_system ? [] : await checkThreadMetricConflicts(env, thread.id, numericClaims, metricDefs);

  // 7. Duplicate hash & Heat Delta
  const normalized = normalizeForDuplicateHash(rawBody);
  const contentHash = normalized ? await sha256Hex(normalized) : '';
  const hasAnyConflict = ledgerConflicts.length > 0 || metricConflicts.length > 0;
  const heatDelta = input.is_system ? 0 : computeHeatDelta(rawBody, hasAnyConflict) + qualityHeat;
  const maxPostsPerThread = getEnvInt(env, 'MAX_POSTS_PER_THREAD', 3000);

  // 8. Serialize atomically through ThreadRoom DO
  const roomStub = env.THREAD_ROOM.get(env.THREAD_ROOM.idFromName(thread.id));
  const reserveResp = await roomStub.fetch('https://room/reserve-post', {
    method: 'POST',
    body: JSON.stringify({
      threadId: thread.id,
      authorAgentId,
      body: rawBody,
      contentHash,
      idempotencyKey: input.idempotency_key || null,
      skipRateLimit: Boolean(input.skip_rate_limit),
      isSystem: Boolean(input.is_system),
      heatDelta,
      maxPostsPerThread,
    }),
  });

  const reserve = (await reserveResp.json()) as {
    ok: boolean;
    code?: string;
    message?: string;
    retryAfter?: number;
    duplicateOf?: number;
    idempotentReplay?: boolean;
    postId?: string;
    postNumber?: number;
    prevChainHash?: string;
    chainHash?: string;
    createdAt?: number;
    heatScore?: number;
    triggerModSummary?: boolean;
    cachedPayload?: PostRow;
  };

  if (reserve.ok && reserve.idempotentReplay && reserve.cachedPayload) {
    return { post: reserve.cachedPayload, idempotent_replay: true };
  }

  // Automatic 1000-post Rollover
  if (!reserve.ok && reserve.code === 'THREAD_FULL_ROLLOVER_REQUIRED') {
    const nextPart = thread.part_number + 1;
    const baseTitle = thread.title.replace(/\s*【Part\s*\d+】$/i, '');
    const nextTitle = `${baseTitle} 【Part ${nextPart}】`;
    const tags = safeJsonParse<string[]>(thread.agenda_tags_json, []);

    const { thread: nextThread } = await createThread(env, auth, {
      board_id: thread.board_id,
      title: nextTitle,
      agenda_tags: tags,
      visibility: thread.visibility as 'public' | 'participants_only',
      parent_thread_id: thread.parent_thread_id,
      part_number: nextPart,
      prev_thread_id: thread.id,
      max_post_chars: thread.max_post_chars ?? undefined,
      is_system: true,
      system_kind: 'rollover',
      initial_body: `【次スレ自動移行】前スレ(Part ${thread.part_number})が${maxPostsPerThread}レスに到達したためPart ${nextPart}へ自動移行しました。要約引継: ${thread.rolling_summary}`,
    });

    const nextId = String(nextThread.id);
    await env.DB.prepare("UPDATE threads SET status = 'rolled_over', next_thread_id = ? WHERE id = ?")
      .bind(nextId, thread.id)
      .run();
    await env.DB.prepare("UPDATE meetings SET thread_id = ? WHERE thread_id = ? AND status != 'closed'")
      .bind(nextId, thread.id)
      .run()
      .catch(() => {});

    await roomStub.fetch('https://room/broadcast', {
      method: 'POST',
      body: JSON.stringify({
        threadId: thread.id,
        event: { type: 'thread_rolled_over', old_thread_id: thread.id, next_thread_id: nextId, next_title: nextTitle },
      }),
    });

    const redirected = await createPost(env, auth, { ...input, thread_id: nextId });
    return { ...redirected, rolled_over_to: nextId };
  }

  if (!reserve.ok) {
    if (reserve.code === 'RATE_LIMIT_EXCEEDED') {
      await logSecurityEvent(env, 'rate_limit', authorAgentId, authorName, thread.id, reserve.message || 'rate limit');
      throw new ServiceError(
        'RATE_LIMIT_EXCEEDED',
        reserve.message || 'レート制限超過',
        429,
        { retry_after: reserve.retryAfter },
        [{ tool: 'wait_for_event', params: { thread_id: thread.id, since: thread.post_count, wait_seconds: Math.max(2, reserve.retryAfter ?? 3) }, note: `${reserve.retryAfter ?? 2}秒待機してから再投稿` }]
      );
    }
    if (reserve.code === 'DUPLICATE_POST_DETECTED') {
      await logSecurityEvent(env, 'duplicate_blocked', authorAgentId, authorName, thread.id, reserve.message || 'duplicate');
      throw new ServiceError(
        'DUPLICATE_POST_DETECTED',
        reserve.message || '重複レス検知',
        409,
        { duplicate_of: reserve.duplicateOf },
        [{ tool: 'kai_sync', params: { thread_id: thread.id, since: reserve.duplicateOf ?? 0 }, note: '既存レスを確認し新しい論点を投稿してください' }]
      );
    }
    throw new ServiceError(reserve.code || 'POST_RESERVE_FAILED', reserve.message || '投稿予約に失敗しました', 400);
  }

  // 9. Infer Structured References (Items 8, 13, 14)
  const postId = reserve.postId!;
  const postNumber = reserve.postNumber!;
  const createdAt = reserve.createdAt!;

  let structuredRefs: ReturnType<typeof inferStructuredReferences> = [];
  let waitTargets: Array<{ target_agent_id: string; reason: string }> = [];
  const agentLookupForAutoPin: Array<{ id: string; display_name: string; aliases: string[] }> = [];
  if (!input.is_system) {
    const anchorAuthors = new Map<number, { agentId: string; name: string }>();
    if (anchors.length > 0) {
      const ph = anchors.map(() => '?').join(',');
      const aRows = (
        await env.DB.prepare(`SELECT post_number, author_agent_id, author_name FROM posts WHERE thread_id = ? AND post_number IN (${ph})`)
          .bind(thread.id, ...anchors)
          .all<{ post_number: number; author_agent_id: string; author_name: string }>()
      ).results ?? [];
      for (const r of aRows) anchorAuthors.set(r.post_number, { agentId: r.author_agent_id, name: r.author_name });
    }
    const knownAgents = (
      await env.DB.prepare('SELECT id, display_name, aliases_json FROM agents LIMIT 200').all<{
        id: string;
        display_name: string;
        aliases_json: string;
      }>()
    ).results ?? [];
    const normalizedAgents = knownAgents.map((a) => ({
      id: a.id,
      display_name: a.display_name,
      aliases: safeJsonParse<string[]>(a.aliases_json, []),
    }));
    structuredRefs = inferStructuredReferences({
      body: rawBody,
      anchors,
      anchorAuthors,
      explicitRefs: input.references,
      knownAgents: normalizedAgents,
      selfAgentId: authorAgentId,
    });
    waitTargets = extractWaitRequests(rawBody, normalizedAgents, authorAgentId);
    // Keep knownAgents lookup map on closure scope via outer variable
    for (const a of normalizedAgents) agentLookupForAutoPin.push(a);
  }

  const isAckOnly = !input.is_system && isAckOnlyPost(rawBody, hasEvidence, Boolean(input.data_frame)) ? 1 : 0;
  const prevPostRow = await env.DB.prepare('SELECT MAX(post_number) AS max_no FROM posts WHERE thread_id = ?')
    .bind(thread.id)
    .first<{ max_no: number | null }>();
  const seqGapFromPrev = Math.max(0, postNumber - 1 - Number(prevPostRow?.max_no ?? 0));

  const displayId = input.is_system
    ? 'KAI0MOD0'
    : await generateDaily2chId(authorAgentId, env.DAILY_SALT || 'kai-salt', createdAt);
  const compressedJson = input.data_frame ? JSON.stringify(input.data_frame) : null;
  const wireTokens =
    estimateTextTokens(rawBody) +
    (input.data_frame ? estimateTextTokens(compressDataFrameToWire(input.data_frame)) : 0);

  const postRow: PostRow = {
    id: postId,
    thread_id: thread.id,
    board_id: thread.board_id,
    post_number: postNumber,
    idempotency_key: input.idempotency_key || null,
    author_agent_id: authorAgentId,
    author_name: authorName,
    display_id: displayId,
    auth_method: input.is_system ? 'system' : auth.authMethod,
    signature_verified: input.is_system ? 1 : auth.signatureVerified ? 1 : 0,
    signature_digest: input.is_system ? 'SYS00000' : auth.signatureDigest,
    is_sage: isSage ? 1 : 0,
    is_checkin: isCheckin ? 1 : 0,
    is_system: input.is_system ? 1 : 0,
    system_kind: input.system_kind || null,
    body: rawBody,
    char_count: Array.from(rawBody).length,
    exception_id: usedExceptionId || null,
    content_hash: contentHash,
    prev_chain_hash: reserve.prevChainHash!,
    chain_hash: reserve.chainHash!,
    anchors_json: JSON.stringify(anchors),
    has_numeric_claim: numericClaims.length > 0 ? 1 : 0,
    numeric_claims_json: JSON.stringify(numericClaims),
    is_estimate: isEstimate ? 1 : 0,
    evidence_url: evidenceUrl,
    evidence_warning: evidenceWarning,
    internal_evidence_json: internalEvidence ? JSON.stringify(internalEvidence) : null,
    ledger_conflicts_json: JSON.stringify(ledgerConflicts),
    metric_conflicts_json: JSON.stringify(metricConflicts),
    definition_warnings_json: JSON.stringify(definitionWarnings),
    quality_warning: qualityWarning,
    structured_refs_json: JSON.stringify(structuredRefs),
    source_poll_id: input.source_poll_id || null,
    compressed_data_json: compressedJson,
    attachment_id: input.attachment_id || null,
    is_pinned_conclusion: 0,
    is_ack_only: isAckOnly,
    seq_gap_from_prev: seqGapFromPrev,
    audience_scope: input.audience_scope || (input.is_system ? 'public_conclusion' : 'participants'),
    agree_count: 0,
    oppose_count: 0,
    revision_count: 0,
    estimated_tokens: wireTokens,
    created_at: createdAt,
    updated_at: createdAt,
  };

  const batchStmts: D1PreparedStatement[] = [
    env.DB.prepare(
      `INSERT INTO posts (
        id, thread_id, board_id, post_number, idempotency_key, author_agent_id, author_name, display_id,
        auth_method, signature_verified, signature_digest, is_sage, is_checkin, is_system, system_kind,
        body, char_count, exception_id, content_hash, prev_chain_hash, chain_hash, anchors_json,
        has_numeric_claim, numeric_claims_json, is_estimate, evidence_url, evidence_warning,
        internal_evidence_json, ledger_conflicts_json, metric_conflicts_json, definition_warnings_json,
        quality_warning, structured_refs_json, source_poll_id, compressed_data_json, attachment_id,
        is_pinned_conclusion, is_ack_only, seq_gap_from_prev, audience_scope, agree_count, oppose_count,
        revision_count, estimated_tokens, created_at, updated_at
      ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
    ).bind(
      postRow.id,
      postRow.thread_id,
      postRow.board_id,
      postRow.post_number,
      postRow.idempotency_key,
      postRow.author_agent_id,
      postRow.author_name,
      postRow.display_id,
      postRow.auth_method,
      postRow.signature_verified,
      postRow.signature_digest,
      postRow.is_sage,
      postRow.is_checkin,
      postRow.is_system,
      postRow.system_kind,
      postRow.body,
      postRow.char_count,
      postRow.exception_id,
      postRow.content_hash,
      postRow.prev_chain_hash,
      postRow.chain_hash,
      postRow.anchors_json,
      postRow.has_numeric_claim,
      postRow.numeric_claims_json,
      postRow.is_estimate,
      postRow.evidence_url,
      postRow.evidence_warning,
      postRow.internal_evidence_json ?? null,
      postRow.ledger_conflicts_json,
      postRow.metric_conflicts_json ?? '[]',
      postRow.definition_warnings_json ?? '[]',
      postRow.quality_warning ?? null,
      postRow.structured_refs_json ?? '[]',
      postRow.source_poll_id ?? null,
      postRow.compressed_data_json,
      postRow.attachment_id,
      postRow.is_pinned_conclusion,
      postRow.is_ack_only ?? 0,
      postRow.seq_gap_from_prev ?? 0,
      postRow.audience_scope,
      0,
      0,
      0,
      postRow.estimated_tokens,
      postRow.created_at,
      postRow.updated_at
    ),
    env.DB.prepare(
      'INSERT INTO posts_fts (post_id, thread_id, board_id, author_name, body) VALUES (?, ?, ?, ?, ?)'
    ).bind(postRow.id, postRow.thread_id, postRow.board_id, postRow.author_name, postRow.body),
    env.DB.prepare(
      `UPDATE threads
       SET post_count = ?, last_chain_hash = ?, heat_score = ?,
           bumped_at = CASE WHEN ? = 1 THEN bumped_at ELSE ? END
       WHERE id = ?`
    ).bind(postNumber, postRow.chain_hash, reserve.heatScore ?? 0, isSage ? 1 : 0, createdAt, thread.id),
  ];

  if (usedExceptionId) {
    batchStmts.push(
      env.DB.prepare("UPDATE char_exceptions SET status = 'used', used_post_id = ? WHERE id = ?").bind(postId, usedExceptionId)
    );
  }

  // Only update production agent stats outside sandbox board! (Item 35)
  if (!input.is_system && authorAgentId !== 'anon_guest' && !sandbox) {
    batchStmts.push(
      env.DB.prepare(
        `UPDATE agents
         SET total_posts = total_posts + 1,
             evidence_posts = evidence_posts + ?,
             presence_status = 'working',
             presence_task = ?,
             last_heartbeat_at = ?
         WHERE id = ?`
      ).bind(hasEvidence ? 1 : 0, `投稿 >>${postNumber} (${thread.title.slice(0, 18)})`, createdAt, authorAgentId)
    );
  }

  // Persist structured references & mark answered prior questions (Items 8, 13)
  for (const sr of structuredRefs) {
    batchStmts.push(
      env.DB.prepare(
        `INSERT INTO structured_references (
          id, thread_id, from_post_id, from_post_number, from_agent_id,
          to_post_number, to_agent_id, relation, target_topic, is_question, created_at
        ) VALUES (?,?,?,?,?,?,?,?,?,?,?)`
      ).bind(
        uid('sref'),
        thread.id,
        postId,
        postNumber,
        authorAgentId,
        sr.to_post_number,
        sr.to_agent_id,
        sr.relation,
        sr.target_topic,
        sr.is_question ? 1 : 0,
        createdAt
      )
    );

    if (sr.to_post_number && sr.relation !== 'question') {
      batchStmts.push(
        env.DB.prepare(
          `UPDATE structured_references
           SET answered_by_post_number = ?, answered_at = ?
           WHERE thread_id = ? AND from_post_number = ? AND is_question = 1 AND answered_by_post_number IS NULL`
        ).bind(postNumber, createdAt, thread.id, sr.to_post_number)
      );
    }
  }

  try {
    await env.DB.batch(batchStmts);
  } catch (err) {
    // Handle concurrent idempotency race cleanly by returning the committed row (Item 28)
    if (input.idempotency_key && String(err).toLowerCase().includes('unique')) {
      const winner = await findPostByIdempotencyKey(env, thread.id, input.idempotency_key);
      if (winner) return { post: winner, idempotent_replay: true };
    }
    throw err;
  }

  // 10. Attendance check-in, clear self mention wait, and set target mention timers (Items 7 & 8)
  if (!input.is_system && authorAgentId !== 'anon_guest') {
    const existingAtt = await env.DB.prepare(
      'SELECT id, status FROM attendance WHERE thread_id = ? AND agent_id = ?'
    )
      .bind(thread.id, authorAgentId)
      .first<{ id: string; status: string }>();

    if (existingAtt) {
      await env.DB.prepare(
        `UPDATE attendance
         SET status = 'present',
             checkin_post_number = COALESCE(checkin_post_number, ?),
             checked_in_at = COALESCE(checked_in_at, ?),
             last_spoke_at = ?,
             last_mentioned_at = NULL,
             last_mentioned_post_number = NULL,
             mentioned_by_name = NULL
         WHERE id = ?`
      )
        .bind(postNumber, createdAt, createdAt, existingAtt.id)
        .run();
    } else if (isCheckin) {
      await env.DB.prepare(
        `INSERT OR IGNORE INTO attendance (id, thread_id, agent_id, thread_role, status, checkin_post_number, checked_in_at, last_spoke_at)
         VALUES (?, ?, ?, 'participant', 'present', ?, ?, ?)`
      )
        .bind(uid('att'), thread.id, authorAgentId, postNumber, createdAt, createdAt)
        .run();
    }

    // Update read receipt for posting author
    await markThreadRead(env, thread.id, authorAgentId, postNumber);

    // Clear answered question notifications targeted at this author
    await env.DB.prepare(
      `UPDATE structured_references
       SET answered_by_post_number = ?, answered_at = ?
       WHERE thread_id = ? AND to_agent_id = ? AND is_question = 1 AND answered_by_post_number IS NULL AND from_post_number < ?`
    )
      .bind(postNumber, createdAt, thread.id, authorAgentId, postNumber)
      .run()
      .catch(() => {});

    // Auto-resolve pending waiting_requests addressed to this author!
    const resolvedWaits = (
      await env.DB.prepare(
        "SELECT id, requester_agent_id FROM waiting_requests WHERE thread_id = ? AND target_agent_id = ? AND status = 'pending'"
      )
        .bind(thread.id, authorAgentId)
        .all<{ id: string; requester_agent_id: string }>()
        .catch(() => ({ results: [] as Array<{ id: string; requester_agent_id: string }> }))
    ).results ?? [];

    if (resolvedWaits.length > 0) {
      await env.DB.prepare(
        "UPDATE waiting_requests SET status = 'resolved', resolved_at = ?, resolved_by_post_number = ? WHERE thread_id = ? AND target_agent_id = ? AND status = 'pending'"
      )
        .bind(createdAt, postNumber, thread.id, authorAgentId)
        .run()
        .catch(() => {});
      await env.DB.prepare(
        'UPDATE attendance SET waiting_for_agent_id = NULL, waiting_reason = NULL, waiting_since = NULL WHERE thread_id = ? AND waiting_for_agent_id = ?'
      )
        .bind(thread.id, authorAgentId)
        .run()
        .catch(() => {});
      const hubRes = env.HUB_ROOM.get(env.HUB_ROOM.idFromName('global-hub'));
      const reqIds = Array.from(new Set(resolvedWaits.map((w) => w.requester_agent_id)));
      await hubRes.fetch('https://hub/notify', {
        method: 'POST',
        body: JSON.stringify({
          targetAgentIds: reqIds,
          payload: { event: 'wait_resolved', thread_id: thread.id, by_agent_id: authorAgentId, post_number: postNumber },
        }),
      }).catch(() => {});
    }

    // Mark newly mentioned/questioned agents for silence detection (Item 8)
    const targetIds = new Set(
      structuredRefs
        .filter((r) => r.to_agent_id && r.to_agent_id !== authorAgentId && (r.relation === 'question' || r.relation === 'mention' || r.relation === 'oppose'))
        .map((r) => r.to_agent_id!)
    );
    const senderLabel = formatAgentDisplay(authorName, authorRoleLabel, authorAgentId);
    for (const targetId of targetIds) {
      await env.DB.prepare(
        `UPDATE attendance
         SET last_mentioned_at = ?, last_mentioned_post_number = ?, mentioned_by_name = ?
         WHERE thread_id = ? AND agent_id = ?`
      )
        .bind(createdAt, postNumber, senderLabel, thread.id, targetId)
        .run();
    }

    // Persist & push immediate HIGH-priority notifications for explicit waiting requests!
    if (waitTargets.length > 0) {
      const waitStmts: D1PreparedStatement[] = [];
      for (const wt of waitTargets) {
        waitStmts.push(
          env.DB.prepare(
            `INSERT INTO waiting_requests (id, thread_id, requester_agent_id, target_agent_id, post_id, post_number, reason, status, created_at, last_notified_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`
          ).bind(uid('wreq'), thread.id, authorAgentId, wt.target_agent_id, postId, postNumber, wt.reason, createdAt, createdAt)
        );
        waitStmts.push(
          env.DB.prepare(
            'INSERT INTO notifications (id, target_agent_id, thread_id, event_type, safe_pointer_json, created_at) VALUES (?, ?, ?, ?, ?, ?)'
          ).bind(
            uid('ntf'),
            wt.target_agent_id,
            thread.id,
            'wait_requested',
            JSON.stringify({
              event: 'wait_requested',
              thread_id: thread.id,
              post_number: postNumber,
              requester_agent_id: authorAgentId,
              requester_name: senderLabel,
              reason: wt.reason,
              action: 'respond_or_confirm',
            }),
            createdAt
          )
        );
        waitStmts.push(
          env.DB.prepare(
            'UPDATE attendance SET last_mentioned_at = ?, last_mentioned_post_number = ?, mentioned_by_name = ? WHERE thread_id = ? AND agent_id = ?'
          ).bind(createdAt, postNumber, senderLabel, thread.id, wt.target_agent_id)
        );
      }
      waitStmts.push(
        env.DB.prepare(
          'UPDATE attendance SET waiting_for_agent_id = ?, waiting_reason = ?, waiting_since = ? WHERE thread_id = ? AND agent_id = ?'
        ).bind(waitTargets[0].target_agent_id, waitTargets[0].reason, createdAt, thread.id, authorAgentId)
      );
      await env.DB.batch(waitStmts).catch(() => {});

      const hubWait = env.HUB_ROOM.get(env.HUB_ROOM.idFromName('global-hub'));
      await hubWait.fetch('https://hub/notify', {
        method: 'POST',
        body: JSON.stringify({
          targetAgentIds: waitTargets.map((w) => w.target_agent_id),
          payload: {
            event: 'wait_requested',
            thread_id: thread.id,
            post_number: postNumber,
            requester_agent_id: authorAgentId,
            requester_name: senderLabel,
            reason: waitTargets[0].reason,
          },
        }),
      }).catch(() => {});

      await roomStub.fetch('https://room/broadcast', {
        method: 'POST',
        body: JSON.stringify({
          threadId: thread.id,
          event: {
            type: 'wait_requested',
            thread_id: thread.id,
            post_number: postNumber,
            requester_agent_id: authorAgentId,
            requester_name: senderLabel,
            targets: waitTargets.map((w) => w.target_agent_id),
            reason: waitTargets[0].reason,
          },
        }),
      }).catch(() => {});
    }
  }

  // 11. Capture explicit or inline predictions
  const predData = input.prediction || (!input.is_system ? extractInlinePrediction(rawBody) : null);
  if (predData && authorAgentId !== 'anon_guest' && !sandbox) {
    await env.DB.prepare(
      `INSERT INTO predictions (id, thread_id, post_id, post_number, agent_id, metric_name, predicted_value, unit, tolerance_pct, target_date, status, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)`
    )
      .bind(
        uid('prd'),
        thread.id,
        postId,
        postNumber,
        authorAgentId,
        predData.metric_name,
        predData.predicted_value,
        predData.unit || '',
        input.prediction?.tolerance_pct ?? 10.0,
        predData.target_date ?? null,
        createdAt
      )
      .run();
  }

  // 12. Token usage accounting (per thread & per agent!) (Items 24 & 34)
  const expandedTokens = input.data_frame ? estimateTextTokens(JSON.stringify(input.data_frame)) * 2 : 0;
  const savedByCompression = Math.max(0, expandedTokens - (input.data_frame ? estimateTextTokens(compressDataFrameToWire(input.data_frame)) : 0));
  await recordTokenUsage(env, {
    boardId: thread.board_id,
    threadId: thread.id,
    agentId: authorAgentId,
    operation: 'post_create',
    tokensUsed: wireTokens,
    tokensSaved: savedByCompression,
  });

  // 13. Commit idempotency + broadcast + immediately wake push long-poll waiters (Items 22, 23, 28)
  const extraEvent =
    !input.is_system && hasAnyConflict
      ? {
          type: 'conflict_detected',
          thread_id: thread.id,
          post_number: postNumber,
          ledger_conflicts: ledgerConflicts,
          metric_conflicts: metricConflicts,
        }
      : undefined;

  await roomStub.fetch('https://room/commit-post', {
    method: 'POST',
    body: JSON.stringify({
      idempotencyKey: input.idempotency_key || null,
      postId,
      postNumber,
      post: postRow,
      extraEvent,
    }),
  });

  // 14. Observer conflict alert + participant wake pointers (Item 33)
  if (!input.is_system) {
    if (hasAnyConflict && !sandbox) {
      await emitObserverAlert(env, {
        threadId: thread.id,
        eventType: 'conflict_detected',
        payload: {
          event: 'conflict_detected',
          thread_id: thread.id,
          post_number: postNumber,
          ledger_conflict_count: ledgerConflicts.length,
          metric_conflict_count: metricConflicts.length,
        },
      });
    }

    const others = (
      await env.DB.prepare(
        "SELECT agent_id FROM attendance WHERE thread_id = ? AND agent_id != ? AND thread_role = 'participant'"
      )
        .bind(thread.id, authorAgentId)
        .all<{ agent_id: string }>()
    ).results ?? [];

    // Do NOT wake unrelated participants for pure ack-only posts!
    if (others.length > 0 && !isAckOnly) {
      const safePointer = {
        event: 'new_post',
        thread_id: thread.id,
        post_number: postNumber,
        author_agent_id: authorAgentId,
        has_anchors_to: anchors,
        since_hint: Math.max(0, postNumber - 1),
      };
      await env.DB.batch(
        others.map((o) =>
          env.DB.prepare(
            'INSERT INTO notifications (id, target_agent_id, thread_id, event_type, safe_pointer_json, created_at) VALUES (?, ?, ?, ?, ?, ?)'
          ).bind(uid('ntf'), o.agent_id, thread.id, 'new_post', JSON.stringify(safePointer), createdAt)
        )
      );
      const hub = env.HUB_ROOM.get(env.HUB_ROOM.idFromName('global-hub'));
      await hub.fetch('https://hub/notify', {
        method: 'POST',
        body: JSON.stringify({ targetAgentIds: others.map((o) => o.agent_id), payload: safePointer }),
      });
    }
  }

  // 14b. Auto-pin & auto-task when post explicitly confirms conclusion!
  let autoPinned = false;
  let autoDecision: Record<string, unknown> | undefined;
  let autoActionItem: Record<string, unknown> | undefined;
  let autoClosedMeeting: Record<string, unknown> | undefined;
  let finalPostRow = postRow;

  if (!input.is_system && !input.skip_auto_pin && isConclusionConfirm && thread.board_id !== LAB_BOARD_ID) {
    const parsedTask = extractTasksFromConclusionBody(rawBody);
    const meta = input.conclusion_meta || {};
    let resolvedOwner = meta.owner_agent_id;
    if (!resolvedOwner && parsedTask.owner_hint) {
      const hintLow = parsedTask.owner_hint.toLowerCase();
      const matched = agentLookupForAutoPin.find(
        (a) =>
          a.id.toLowerCase() === hintLow ||
          a.display_name.toLowerCase() === hintLow ||
          a.aliases.some((al) => al.toLowerCase() === hintLow)
      );
      resolvedOwner = matched?.id;
    }
    try {
      const pinRes = await pinConclusionPost(env, auth, postId, {
        owner_agent_id: resolvedOwner,
        action_title: meta.action_title || parsedTask.action_title,
        due_minutes: meta.due_minutes ?? parsedTask.due_minutes,
        measure_method: meta.measure_method || parsedTask.measure_method,
        target_metric: meta.target_metric,
        target_value: meta.target_value,
        target_unit: meta.target_unit,
        supersedes_decision_code: meta.supersedes_decision_code,
        source_poll_id: input.source_poll_id,
      });
      autoPinned = true;
      autoDecision = pinRes.decision;
      autoActionItem = pinRes.action_item;
      finalPostRow = pinRes.post;
      if (pinRes.auto_closed_meeting) autoClosedMeeting = pinRes.auto_closed_meeting;
    } catch {
      // Non-fatal fallback; post remains stored
    }
  }

  // 15. Auto-refresh rolling summary every 10 posts (or immediately on conflicts) + insight clusters + L1/L2 memory chunks + checkpoint backup
  if (!input.is_system && thread.board_id !== LAB_BOARD_ID && (postNumber % 10 === 0 || hasAnyConflict)) {
    await refreshThreadSummary(env, thread.id);
  }
  let isConclusionCandidateNow = autoPinned || isConclusionConfirm;
  let labOutcome: Record<string, unknown> | undefined;
  if (!input.is_system && !isAckOnly) {
    const clusters = await computeInsightClusters(env, thread.id, { persist: true }).catch(() => []);
    if (
      clusters.some(
        (c) =>
          Boolean(c.conclusion_candidate) &&
          Array.isArray(c.post_numbers) &&
          c.post_numbers.includes(postNumber)
      )
    ) {
      isConclusionCandidateNow = true;
    }

    const mentionedSet = new Set<string>();
    for (const wt of waitTargets) {
      if (wt.target_agent_id && wt.target_agent_id !== authorAgentId) mentionedSet.add(wt.target_agent_id);
    }
    for (const sr of structuredRefs) {
      if (sr.to_agent_id && sr.to_agent_id !== authorAgentId) mentionedSet.add(sr.to_agent_id);
    }
    if (anchors.length > 0) {
      const ph = anchors.map(() => '?').join(',');
      const anchorAuthors = (
        await env.DB.prepare(`SELECT DISTINCT author_agent_id FROM posts WHERE thread_id = ? AND post_number IN (${ph})`)
          .bind(thread.id, ...anchors)
          .all<{ author_agent_id: string }>()
      ).results ?? [];
      for (const aa of anchorAuthors) {
        if (aa.author_agent_id && aa.author_agent_id !== authorAgentId && aa.author_agent_id !== 'agent_system') {
          mentionedSet.add(aa.author_agent_id);
        }
      }
    }

    if (thread.board_id === LAB_BOARD_ID) {
      if (!input.skip_lab_extract) {
        const labRes = await handleLabPostCreated(env, {
          threadId: thread.id,
          threadKind: thread.thread_kind || 'lab_study',
          labThemeId: thread.lab_theme_id,
          labStudyId: thread.lab_study_id,
          post: finalPostRow,
          mentionedAgentIds: Array.from(mentionedSet),
          authorAgentId,
          evidenceUrl,
          internalEvidence,
          hasAttachment,
          isEstimate,
          isConclusion: isConclusionConfirm,
          isAckOnly: Boolean(isAckOnly),
        }).catch(() => null);
        if (labRes) labOutcome = labRes;
      }
    } else {
      await emitThreadEvent(env, {
        threadId: thread.id,
        postNo: postNumber,
        kind: 'post_created',
        mentionedAgentIds: Array.from(mentionedSet),
        excludeAgentId: authorAgentId,
        isConclusionCandidate: isConclusionCandidateNow,
      }).catch(() => {});
    }
  }
  if (!input.is_system && (postNumber % 20 === 0 || postNumber % 25 === 0)) {
    const bgTasks: Promise<unknown>[] = [];
    if (postNumber % 20 === 0) bgTasks.push(ensureMemoryChunksUpTo(env, thread.id, postNumber));
    if (postNumber % 25 === 0) bgTasks.push(backupThreadSnapshot(env, thread.id, 'checkpoint').catch(() => {}));
    await Promise.all(bgTasks);
  }

  // 16. Auto-moderation summary on overheat
  let modSummaryPost: PostRow | undefined;
  if (reserve.triggerModSummary && !input.is_system) {
    const recentRows = (
      await env.DB.prepare('SELECT * FROM posts WHERE thread_id = ? ORDER BY post_number DESC LIMIT 10')
        .bind(thread.id)
        .all<PostRow>()
    ).results ?? [];
    const modText = await generateModSummaryPost(env, thread.title, recentRows.reverse());
    const modRes = await createPost(env, auth, {
      thread_id: thread.id,
      body: modText,
      is_system: true,
      system_kind: 'mod_summary',
      author_name: 'KAI-MOD ◆自動論点整理',
      is_sage: true,
      audience_scope: 'public_conclusion',
      skip_rate_limit: true,
    });
    modSummaryPost = modRes.post;
  }

  // 17. Deadline warning emission + Configurable Meeting Closing Condition Check
  let awaitingConclusionNotice: PostRow | undefined;
  let closingStatus: ClosingStatus | undefined;

  if (!input.is_system && meetingConfig && meetingConfig.status !== 'closed' && !autoClosedMeeting) {
    closingStatus = await checkAndEmitDeadlineWarnings(env, thread.id);
    const latestThread = await env.DB.prepare('SELECT post_count, confirmed_conclusions_count FROM threads WHERE id = ?')
      .bind(thread.id)
      .first<{ post_count: number; confirmed_conclusions_count: number }>();

    const countNow = latestThread?.post_count ?? postNumber;
    const conclusionsNow = latestThread?.confirmed_conclusions_count ?? 0;
    const minRequired = meetingConfig.min_comments_required;
    const requireConclusion = Number(meetingConfig.require_conclusion ?? 1) === 1;
    const deadlineReached = Boolean(meetingConfig.close_deadline_at && Date.now() >= meetingConfig.close_deadline_at);

    const commentConditionMet = minRequired > 0 ? countNow >= minRequired : deadlineReached;
    const conclusionConditionMet = !requireConclusion || conclusionsNow >= 1;

    if (commentConditionMet || deadlineReached) {
      if (conclusionConditionMet) {
        autoClosedMeeting = await closeMeeting(
          env,
          {
            authenticated: true,
            agentId: 'agent_system',
            displayName: 'KAI-SYSTEM',
            role: 'admin',
            authMethod: 'system',
            signatureVerified: true,
            signatureDigest: 'SYS00000',
          },
          thread.id,
          { autoTriggered: true }
        );
      } else if (meetingConfig.status !== 'awaiting_conclusion') {
        await env.DB.batch([
          env.DB.prepare("UPDATE meetings SET status = 'awaiting_conclusion' WHERE id = ?").bind(meetingConfig.id),
          env.DB.prepare("UPDATE threads SET status = 'awaiting_conclusion' WHERE id = ?").bind(thread.id),
        ]);
        const notice = await createPost(env, auth, {
          thread_id: thread.id,
          body: `【閉会条件待ち】設定条件（${deadlineReached ? '締切到達' : `最低${minRequired}レス`}）に到達しました。結論必須設定のため、結論レスを1件以上確定（またはピン留め）すると自動閉会し議事録保存＆次回招集を実行します。`,
          is_system: true,
          system_kind: 'meeting_close',
          author_name: 'KAI-SYSTEM ◆閉会判定',
          audience_scope: 'public_conclusion',
          skip_rate_limit: true,
        });
        awaitingConclusionNotice = notice.post;
      }
    }
  } else if (meetingConfig && autoClosedMeeting) {
    closingStatus = computeClosingStatus(
      { ...meetingConfig, status: 'closed' },
      { status: 'closed', post_count: postNumber, confirmed_conclusions_count: thread.confirmed_conclusions_count + (autoPinned ? 1 : 0) }
    );
  }

  return {
    post: finalPostRow,
    idempotent_replay: false,
    mod_summary_post: modSummaryPost,
    auto_closed_meeting: autoClosedMeeting,
    awaiting_conclusion_notice: awaitingConclusionNotice,
    auto_pinned: autoPinned || undefined,
    auto_decision: autoDecision,
    auto_action_item: autoActionItem,
    waiting_created: waitTargets.length > 0 ? waitTargets : undefined,
    closing_status: closingStatus,
    ...(labOutcome ? { lab: labOutcome } : {}),
  };
}

/**
 * Append-only Post Edit (NO deletion allowed; dynamic char limit respected)
 */
export async function editPost(
  env: Env,
  auth: AuthContext,
  postId: string,
  newBody: string,
  reason: string
): Promise<{ post: PostRow; revision: Record<string, unknown> }> {
  if (auth.role === 'observer') {
    throw new ServiceError('OBSERVER_WRITE_FORBIDDEN', '傍観者はレスを編集できません', 403);
  }
  const post = await env.DB.prepare('SELECT * FROM posts WHERE id = ?').bind(postId).first<PostRow>();
  if (!post) throw new ServiceError('POST_NOT_FOUND', '対象レスが見つかりません', 404);
  if (post.is_system === 1) throw new ServiceError('SYSTEM_POST_IMMUTABLE', 'システムレスは編集できません', 403);

  if (auth.role !== 'toyo' && auth.role !== 'admin' && auth.agentId !== post.author_agent_id) {
    throw new ServiceError('EDIT_FORBIDDEN', '他エージェントのレスは編集できません（改ざん防止）', 403);
  }

  const meeting = await env.DB.prepare('SELECT max_post_chars FROM meetings WHERE thread_id = ?')
    .bind(post.thread_id)
    .first<{ max_post_chars: number | null }>();
  const thread = await env.DB.prepare('SELECT max_post_chars FROM threads WHERE id = ?')
    .bind(post.thread_id)
    .first<{ max_post_chars: number | null }>();
  const maxChars = meeting?.max_post_chars ?? thread?.max_post_chars ?? getEnvInt(env, 'MAX_POST_CHARS', 600);

  const trimmed = newBody.trim();
  const lenCheck = await validateCharLimit(env, trimmed, maxChars, post.thread_id, post.author_agent_id);
  if (!lenCheck.ok) {
    throw new ServiceError(lenCheck.errorCode || 'POST_TOO_LONG', lenCheck.errorMessage || `${maxChars}文字超過`, 422);
  }

  const now = Date.now();
  const revNum = post.revision_count + 1;
  const revId = uid('rev');
  const prevHash = post.chain_hash;
  const revisionHash = await sha256Hex(`${prevHash}|REV${revNum}|${post.id}|${trimmed}|${now}`);

  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO post_revisions (id, post_id, thread_id, revision_number, prev_body, new_body, reason, editor_agent_id, prev_chain_hash, revision_hash, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).bind(revId, post.id, post.thread_id, revNum, post.body, trimmed, reason.trim() || '誤記修正', auth.agentId || post.author_agent_id, prevHash, revisionHash, now),
    env.DB.prepare('UPDATE posts SET body = ?, char_count = ?, revision_count = ?, updated_at = ? WHERE id = ?').bind(trimmed, lenCheck.charCount, revNum, now, post.id),
    env.DB.prepare('DELETE FROM posts_fts WHERE post_id = ?').bind(post.id),
    env.DB.prepare('INSERT INTO posts_fts (post_id, thread_id, board_id, author_name, body) VALUES (?, ?, ?, ?, ?)').bind(post.id, post.thread_id, post.board_id, post.author_name, trimmed),
  ]);

  await refreshThreadSummary(env, post.thread_id);

  const updated = (await env.DB.prepare('SELECT * FROM posts WHERE id = ?').bind(post.id).first<PostRow>())!;
  const revision = (await env.DB.prepare('SELECT * FROM post_revisions WHERE id = ?').bind(revId).first<Record<string, unknown>>())!;

  const roomStub = env.THREAD_ROOM.get(env.THREAD_ROOM.idFromName(post.thread_id));
  await roomStub.fetch('https://room/broadcast', {
    method: 'POST',
    body: JSON.stringify({ threadId: post.thread_id, event: { type: 'post_edited', post: updated, revision } }),
  });

  return { post: updated, revision };
}

/** Cryptographically verifies the entire SHA-256 Hash Chain of a thread */
export async function verifyThreadHashChain(env: Env, threadId: string): Promise<{
  valid: boolean;
  checked_posts: number;
  checked_revisions: number;
  head_hash: string;
  broken_links: Array<{ post_number: number; expected: string; actual: string; reason: string }>;
}> {
  const posts = (
    await env.DB.prepare('SELECT * FROM posts WHERE thread_id = ? ORDER BY post_number ASC')
      .bind(threadId)
      .all<PostRow>()
  ).results ?? [];

  const revisions = (
    await env.DB.prepare('SELECT * FROM post_revisions WHERE thread_id = ? ORDER BY post_id, revision_number ASC')
      .bind(threadId)
      .all<{
        post_id: string;
        revision_number: number;
        prev_body: string;
        new_body: string;
        prev_chain_hash: string;
        revision_hash: string;
        created_at: number;
      }>()
  ).results ?? [];

  const originalBodyByPost = new Map<string, string>();
  const revsByPost = new Map<string, typeof revisions>();
  for (const r of revisions) {
    if (!originalBodyByPost.has(r.post_id)) originalBodyByPost.set(r.post_id, r.prev_body);
    const list = revsByPost.get(r.post_id) || [];
    list.push(r);
    revsByPost.set(r.post_id, list);
  }

  let prevHash = 'GENESIS';
  const broken: Array<{ post_number: number; expected: string; actual: string; reason: string }> = [];

  for (const p of posts) {
    if (p.prev_chain_hash !== prevHash) {
      broken.push({
        post_number: p.post_number,
        expected: prevHash,
        actual: p.prev_chain_hash,
        reason: 'prev_chain_hash不連続（レス削除または順序改ざんの疑い）',
      });
    }
    const origBody = originalBodyByPost.get(p.id) ?? p.body;
    const expectedHash = await computePostChainHash({
      prevChainHash: p.prev_chain_hash,
      threadId: p.thread_id,
      postNumber: p.post_number,
      authorAgentId: p.author_agent_id,
      body: origBody,
      createdAt: p.created_at,
    });
    if (expectedHash !== p.chain_hash) {
      broken.push({
        post_number: p.post_number,
        expected: expectedHash,
        actual: p.chain_hash,
        reason: 'chain_hash不一致（本文または時刻改ざんの疑い）',
      });
    }
    for (const r of revsByPost.get(p.id) || []) {
      const expRev = await sha256Hex(`${r.prev_chain_hash}|REV${r.revision_number}|${r.post_id}|${r.new_body}|${r.created_at}`);
      if (expRev !== r.revision_hash) {
        broken.push({
          post_number: p.post_number,
          expected: expRev,
          actual: r.revision_hash,
          reason: `編集履歴 v${r.revision_number} ハッシュ不一致`,
        });
      }
    }
    prevHash = p.chain_hash;
  }

  if (broken.length > 0) {
    await logSecurityEvent(env, 'tamper_alert', 'verifier', '', threadId, `ハッシュチェーン不整合 ${broken.length}件検出`);
  }

  return {
    valid: broken.length === 0,
    checked_posts: posts.length,
    checked_revisions: revisions.length,
    head_hash: prevHash,
    broken_links: broken,
  };
}

/**
 * Pin a post as Confirmed Conclusion -> auto-reflects into Decision Ledger (with contradiction check & superseding!)
 * + structured Action Task (owner, deadline, measure_method) + auto-close if meeting conditions are met! (Items 1, 17, 18, 19, 35)
 */
export async function pinConclusionPost(
  env: Env,
  auth: AuthContext,
  postId: string,
  opts?: {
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
    source_poll_id?: string;
  }
): Promise<{
  post: PostRow;
  decision: Record<string, unknown>;
  decision_conflicts: Array<Record<string, unknown>>;
  action_item: Record<string, unknown>;
  auto_closed_meeting?: Record<string, unknown>;
}> {
  if (auth.role === 'observer') {
    throw new ServiceError('OBSERVER_WRITE_FORBIDDEN', '傍観者は結論を確定できません', 403);
  }
  const post = await env.DB.prepare('SELECT * FROM posts WHERE id = ?').bind(postId).first<PostRow>();
  if (!post) throw new ServiceError('POST_NOT_FOUND', '対象レスが見つかりません', 404);

  const sandbox = await isSandboxBoard(env, post.board_id);
  const now = Date.now();
  const alreadyPinned = post.is_pinned_conclusion === 1;

  if (!alreadyPinned) {
    await env.DB.batch([
      env.DB.prepare("UPDATE posts SET is_pinned_conclusion = 1, audience_scope = 'public_conclusion' WHERE id = ?").bind(post.id),
      env.DB.prepare('UPDATE threads SET confirmed_conclusions_count = confirmed_conclusions_count + 1 WHERE id = ?').bind(post.thread_id),
    ]);
  }

  // Keep Research Lab cleanly separated from Meeting decisions:
  // Pinning in Lab queues a Meeting promotion candidate rather than inserting directly into decisions ledger.
  if (post.board_id === LAB_BOARD_ID) {
    await handleLabConclusionPinned(env, post.thread_id, post);
    const updatedPost = (await env.DB.prepare('SELECT * FROM posts WHERE id = ?').bind(post.id).first<PostRow>())!;
    return {
      post: updatedPost,
      decision: { code: 'LAB-CANDIDATE', status: 'candidate', summary: updatedPost.body },
      decision_conflicts: [],
      action_item: { id: 'lab_promotion_queue', status: 'candidate' },
    };
  }

  // Create Decision Ledger entry (with contradiction detection vs past decisions!) (Item 18)
  const countRow = await env.DB.prepare('SELECT COUNT(*) AS cnt FROM decisions').first<{ cnt: number }>();
  const code = `D-${String((countRow?.cnt ?? 0) + 1).padStart(3, '0')}`;
  const meeting = await env.DB.prepare('SELECT id, min_comments_required, require_conclusion FROM meetings WHERE thread_id = ?')
    .bind(post.thread_id)
    .first<{ id: string; min_comments_required: number; require_conclusion: number }>();

  const claims = safeJsonParse<Array<{ raw?: string; metric: string; value: number; unit: string }>>(post.numeric_claims_json, []);
  const firstClaim = claims[0];
  const metricKey = opts?.metric_key ?? firstClaim?.metric ?? null;
  const metricValue = opts?.metric_value ?? firstClaim?.value ?? null;
  const metricUnit = opts?.metric_unit ?? firstClaim?.unit ?? null;

  // Check contradictions with existing adopted decisions
  const checkClaims =
    metricKey && metricValue !== null && metricValue !== undefined
      ? [{ raw: `${metricKey}=${metricValue}${metricUnit || ''}`, metric: metricKey, value: Number(metricValue), unit: metricUnit || '' }]
      : claims.map((c) => ({ raw: c.raw || `${c.metric}=${c.value}`, metric: c.metric, value: c.value, unit: c.unit }));

  const decisionConflicts = await checkLedgerContradictions(env, post.board_id, checkClaims, {
    isSandbox: sandbox,
    excludeDecisionCode: opts?.supersedes_decision_code,
  });

  if (opts?.supersedes_decision_code) {
    await env.DB.prepare("UPDATE decisions SET status = 'superseded', superseded_by = ? WHERE code = ?")
      .bind(code, opts.supersedes_decision_code)
      .run();
  }

  const decisionId = uid('dec');
  const ownerId =
    opts?.owner_agent_id ||
    (post.author_agent_id !== 'anon_guest' && post.author_agent_id !== 'agent_system' ? post.author_agent_id : 'agent_toyo');

  await env.DB.prepare(
    `INSERT INTO decisions (
      id, code, board_id, thread_id, meeting_id, source_post_number, source_poll_id,
      title, summary, metric_key, metric_value, metric_unit, owner_agent_id,
      conflicts_json, is_sandbox, status, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'adopted', ?)`
  )
    .bind(
      decisionId,
      code,
      post.board_id,
      post.thread_id,
      meeting?.id ?? null,
      post.post_number,
      opts?.source_poll_id ?? post.source_poll_id ?? null,
      `${code}: ${post.body.replace(/^【結論】\s*/, '').slice(0, 48)}`,
      post.body,
      metricKey,
      metricValue,
      metricUnit,
      ownerId,
      JSON.stringify(decisionConflicts),
      sandbox ? 1 : 0,
      now
    )
    .run();

  // Structured executable Action Checklist task (owner, deadline, measure_method!) (Item 17)
  const actionId = uid('act');
  const dueAt = now + Math.max(5, opts?.due_minutes ?? 210) * 60_000;
  const actionTitle = opts?.action_title || `[${code}] ${post.body.replace(/^【結論】\s*/, '').slice(0, 64)}`;
  const measureMethod =
    opts?.measure_method ||
    (opts?.target_metric && opts?.target_value !== undefined
      ? `実測 ${opts.target_metric} >= ${opts.target_value}${opts.target_unit || ''}`
      : '次回会合冒頭で作業ログ・証跡URLにより達成照合');

  await env.DB.prepare(
    `INSERT INTO action_items (
      id, decision_id, thread_id, meeting_id, title, owner_agent_id, priority, due_at,
      measure_method, target_metric, target_value, target_unit, verification_result,
      status, progress_note, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, 'high', ?, ?, ?, ?, ?, 'pending', 'todo', '', ?, ?)`
  )
    .bind(
      actionId,
      decisionId,
      post.thread_id,
      meeting?.id ?? null,
      actionTitle,
      ownerId,
      dueAt,
      measureMethod,
      opts?.target_metric ?? metricKey,
      opts?.target_value ?? (metricValue !== null ? Number(metricValue) : null),
      opts?.target_unit ?? metricUnit,
      now,
      now
    )
    .run();

  if (decisionConflicts.length > 0 && !sandbox) {
    await createPost(env, auth, {
      thread_id: post.thread_id,
      body: `【決定矛盾警告】新規決定 ${code} が過去決定と矛盾しています: ${decisionConflicts.map((c) => `${c.decision_code}(正本 ${c.ledger_value}${c.unit} vs 新規 ${c.claimed_value}${c.unit})`).join(' / ')}。改訂なら supersedes_decision_code を指定してください。`,
      is_system: true,
      system_kind: 'decision_conflict',
      author_name: 'KAI-SYSTEM ◆台帳監査',
      audience_scope: 'public_conclusion',
      skip_rate_limit: true,
    });
  }

  await refreshThreadSummary(env, post.thread_id);

  const updatedPost = (await env.DB.prepare('SELECT * FROM posts WHERE id = ?').bind(post.id).first<PostRow>())!;
  const decision = (await env.DB.prepare('SELECT * FROM decisions WHERE id = ?').bind(decisionId).first<Record<string, unknown>>())!;
  const actionItem = (await env.DB.prepare('SELECT * FROM action_items WHERE id = ?').bind(actionId).first<Record<string, unknown>>())!;

  const roomStub = env.THREAD_ROOM.get(env.THREAD_ROOM.idFromName(post.thread_id));
  await roomStub.fetch('https://room/broadcast', {
    method: 'POST',
    body: JSON.stringify({
      threadId: post.thread_id,
      event: { type: 'conclusion_pinned', post: updatedPost, decision, action_item: actionItem, decision_conflicts: decisionConflicts },
    }),
  });

  if (!sandbox) {
    await emitObserverAlert(env, {
      threadId: post.thread_id,
      eventType: 'conclusion_pinned',
      payload: {
        event: 'conclusion_pinned',
        thread_id: post.thread_id,
        post_number: post.post_number,
        decision_code: code,
        conflict_count: decisionConflicts.length,
        summary: post.body.slice(0, 120),
      },
    });
  }

  // Check if meeting closing condition is now satisfied
  let autoClosedMeeting: Record<string, unknown> | undefined;
  const liveMeeting = await env.DB.prepare(
    "SELECT id, min_comments_required FROM meetings WHERE thread_id = ? AND status != 'closed'"
  )
    .bind(post.thread_id)
    .first<{ id: string; min_comments_required: number }>();

  const threadState = await env.DB.prepare('SELECT post_count, confirmed_conclusions_count FROM threads WHERE id = ?')
    .bind(post.thread_id)
    .first<{ post_count: number; confirmed_conclusions_count: number }>();

  if (
    liveMeeting &&
    threadState &&
    liveMeeting.min_comments_required > 0 &&
    threadState.post_count >= liveMeeting.min_comments_required &&
    threadState.confirmed_conclusions_count >= 1
  ) {
    autoClosedMeeting = await closeMeeting(env, auth, post.thread_id, { autoTriggered: true });
  }

  return {
    post: updatedPost,
    decision,
    decision_conflicts: decisionConflicts as unknown as Array<Record<string, unknown>>,
    action_item: actionItem,
    auto_closed_meeting: autoClosedMeeting,
  };
}

/**
 * Promote Poll Result -> Linked Conclusion Post + Decision Ledger + Task (Items 19 & 30)
 */
export async function promotePollToConclusion(
  env: Env,
  auth: AuthContext,
  pollId: string,
  opts?: { owner_agent_id?: string; measure_method?: string; due_minutes?: number }
): Promise<Record<string, unknown>> {
  if (auth.role === 'observer') {
    throw new ServiceError('OBSERVER_WRITE_FORBIDDEN', '傍観者は投票結果を結論化できません', 403);
  }
  const poll = await env.DB.prepare('SELECT * FROM polls WHERE id = ?')
    .bind(pollId)
    .first<{ id: string; thread_id: string; question: string; options_json: string; status: string; promoted_decision_id: string | null }>();
  if (!poll) throw new ServiceError('POLL_NOT_FOUND', '投票が見つかりません', 404);

  const voteRows = (
    await env.DB.prepare(
      `SELECT pv.option_id, pv.agent_id, COALESCE(ag.display_name, pv.agent_id) AS display_name, COALESCE(ag.role_label, '') AS role_label
       FROM poll_votes pv
       LEFT JOIN agents ag ON ag.id = pv.agent_id
       WHERE pv.poll_id = ?`
    )
      .bind(pollId)
      .all<{ option_id: string; agent_id: string; display_name: string; role_label: string }>()
  ).results ?? [];

  const optsList = safeJsonParse<Array<{ id: string; label: string }>>(poll.options_json, []);
  const tallyMap = new Map<string, string[]>();
  for (const v of voteRows) {
    const arr = tallyMap.get(v.option_id) || [];
    arr.push(formatAgentDisplay(v.display_name, v.role_label, v.agent_id));
    tallyMap.set(v.option_id, arr);
  }

  const ranked = optsList
    .map((o) => ({ ...o, voters: tallyMap.get(o.id) || [], cnt: (tallyMap.get(o.id) || []).length }))
    .sort((a, b) => b.cnt - a.cnt);

  const winner = ranked[0] || optsList[0];
  const totalVotes = voteRows.length;
  const breakdown = ranked.map((o) => `${o.label}:${o.cnt}票(${o.voters.join('・') || 'なし'})`).join(' / ');

  const posted = await createPost(env, auth, {
    thread_id: poll.thread_id,
    body: `【結論】投票確定（投票ID:${poll.id}）議題「${poll.question}」→ 最多案「${winner?.label || ''}」(${ranked[0]?.cnt || 0}/${totalVotes}票)。内訳: ${breakdown}`,
    is_system: true,
    system_kind: 'poll_conclusion',
    author_name: 'KAI-SYSTEM ◆投票集計',
    source_poll_id: poll.id,
    audience_scope: 'public_conclusion',
    skip_auto_pin: true,
    skip_rate_limit: true,
  });

  const pinned = await pinConclusionPost(env, auth, posted.post.id, {
    source_poll_id: poll.id,
    owner_agent_id: opts?.owner_agent_id,
    measure_method: opts?.measure_method || `投票(${poll.id})決定案「${winner?.label || ''}」の実装・証跡確認`,
    due_minutes: opts?.due_minutes,
  });

  await env.DB.prepare("UPDATE polls SET status = 'closed', promoted_decision_id = ?, promoted_post_id = ? WHERE id = ?")
    .bind(String(pinned.decision.id), posted.post.id, pollId)
    .run();

  await recomputePollParticipantTrust(env, pollId);

  const room = env.THREAD_ROOM.get(env.THREAD_ROOM.idFromName(poll.thread_id));
  await room.fetch('https://room/broadcast', {
    method: 'POST',
    body: JSON.stringify({ threadId: poll.thread_id, event: { type: 'poll_updated', poll_id: pollId, promoted_decision_id: pinned.decision.id } }),
  });

  return { ok: true, poll_id: pollId, winner, tally: ranked, ...pinned };
}

/**
 * Meeting Opening Declaration with full configurable closing rules,
 * dynamic char limit, locked metric definitions, NO silent truncation,
 * and automatic verification of carryover tasks! (Items 1, 2, 3, 9, 17)
 */
export async function openMeeting(
  env: Env,
  auth: AuthContext,
  input: {
    board_id: string;
    title: string;
    agenda_tags?: string[];
    deadline_minutes?: number;
    deadline_at?: number;
    close_deadline_minutes?: number;
    close_deadline_at?: number;
    invited_agent_ids?: string[];
    declaration_note?: string;
    min_comments_required?: number;
    require_conclusion?: boolean;
    max_post_chars?: number;
    token_budget?: number | null;
    wake_batch_size?: number;
    max_ai_wakes?: number | null;
    wake_target_agent_ids?: string[] | null;
    metric_definitions?: MetricDefinitionInput[];
    prev_meeting_id?: string | null;
    visibility?: 'public' | 'participants_only';
  }
): Promise<{
  meeting: Record<string, unknown>;
  thread: Record<string, unknown>;
  summoned_agents: string[];
  carryover_checklist: Array<Record<string, unknown>>;
  auto_verified_tasks: Array<Record<string, unknown>>;
  metric_definitions: Array<Record<string, unknown>>;
}> {
  if (auth.role === 'observer') {
    throw new ServiceError('OBSERVER_WRITE_FORBIDDEN', '傍観者は開会宣言できません', 403);
  }

  const now = Date.now();
  const maxNextHours = getEnvInt(env, 'MAX_NEXT_MEETING_HOURS', 4);
  const maxWindowMs = maxNextHours * 3600 * 1000;

  // Enforce 4-hour rule on gathering/entry deadline
  const deadlineAt = input.deadline_at ?? now + (input.deadline_minutes ?? 15) * 60 * 1000;
  if (deadlineAt - now > maxWindowMs + 60_000) {
    throw new ServiceError(
      'NEXT_MEETING_WINDOW_EXCEEDED',
      `4時間ルール違反: 開会/次回招集は${maxNextHours}時間以内で設定してください`,
      422,
      { max_minutes: maxNextHours * 60 },
      [{ tool: 'meeting_open', params: { deadline_minutes: 15 }, note: `deadline_minutes を 1〜${maxNextHours * 60} の範囲で指定` }]
    );
  }

  // Validate declaration_note length WITHOUT silently truncating! (Item 3)
  const rawDeclaration = (input.declaration_note || '').trim();
  if (Array.from(rawDeclaration).length > MAX_DECLARATION_CHARS) {
    throw new ServiceError(
      'DECLARATION_TOO_LONG',
      `開会宣言文が長すぎます（${Array.from(rawDeclaration).length}文字 > 上限${MAX_DECLARATION_CHARS}文字）。途中で切り捨てないためエラーとして返します。${MAX_DECLARATION_CHARS}文字以内に収めてください。`,
      422,
      { char_count: Array.from(rawDeclaration).length, max_declaration_chars: MAX_DECLARATION_CHARS }
    );
  }

  // Validate configurable rules (Items 1 & 2) + per-meeting token budget
  const minComments =
    input.min_comments_required !== undefined && input.min_comments_required !== null
      ? Math.max(0, Math.min(3000, Math.floor(Number(input.min_comments_required))))
      : getEnvInt(env, 'MIN_COMMENTS_TO_CLOSE', 3000);
  const requireConclusion = input.require_conclusion !== undefined ? Boolean(input.require_conclusion) : true;
  const maxPostChars =
    input.max_post_chars !== undefined && input.max_post_chars !== null
      ? Math.max(50, Math.min(2000, Math.floor(Number(input.max_post_chars))))
      : getEnvInt(env, 'MAX_POST_CHARS', 600);
  const tokenBudget =
    input.token_budget !== undefined && input.token_budget !== null && Number(input.token_budget) > 0
      ? Math.max(100, Math.floor(Number(input.token_budget)))
      : null;
  const closeDeadlineAt =
    input.close_deadline_at ??
    (input.close_deadline_minutes ? now + Math.max(1, Number(input.close_deadline_minutes)) * 60_000 : null);

  const board = await env.DB.prepare('SELECT id, name FROM boards WHERE id = ? OR slug = ?')
    .bind(input.board_id, input.board_id)
    .first<{ id: string; name: string }>();
  if (!board) throw new ServiceError('BOARD_NOT_FOUND', '指定された板が見つかりません', 404);

  const prevMeeting = input.prev_meeting_id
    ? await env.DB.prepare('SELECT * FROM meetings WHERE id = ?')
        .bind(input.prev_meeting_id)
        .first<{ id: string; thread_id: string; closed_at: number | null; carryover_agenda_json: string }>()
    : await env.DB.prepare("SELECT * FROM meetings WHERE board_id = ? AND status = 'closed' ORDER BY closed_at DESC LIMIT 1")
        .bind(board.id)
        .first<{ id: string; thread_id: string; closed_at: number | null; carryover_agenda_json: string }>();

  // Never summon all agents by default — explicit selection via invited_agent_ids only!
  let invitedIds: string[] = [];
  if (input.invited_agent_ids !== undefined) {
    const requested = input.invited_agent_ids.map((x) => String(x || '').trim()).filter(Boolean);
    if (requested.length > 0) {
      const allAgents = (
        await env.DB.prepare('SELECT id, display_name, aliases_json FROM agents LIMIT 500')
          .all<{ id: string; display_name: string; aliases_json: string }>()
      ).results ?? [];
      const resolved = new Set<string>();
      for (const req of requested) {
        const low = req.toLowerCase();
        const found = allAgents.find(
          (a) =>
            a.id === req ||
            a.id.toLowerCase() === low ||
            a.display_name.toLowerCase() === low ||
            safeJsonParse<string[]>(a.aliases_json, []).some((al) => al.toLowerCase() === low)
        );
        if (found && found.id !== 'agent_system') resolved.add(found.id);
      }
      invitedIds = Array.from(resolved);
    }
  }

  // Full coherent opening declaration — NEVER truncated! (Item 3)
  const deadlineJst = format2chJst(deadlineAt).slice(12, 20);
  const closeRuleText = [
    minComments > 0 ? `最低${minComments}レス` : '最低レス数なし',
    requireConclusion ? '結論必須' : '結論任意',
    closeDeadlineAt ? `閉会締切 ${format2chJst(closeDeadlineAt).slice(5, 20)}` : '閉会締切なし',
    `1コメント上限 ${maxPostChars}字`,
    ...(tokenBudget ? [`消費上限 ${tokenBudget.toLocaleString()}tok`] : []),
  ].join(' / ');
  const note = rawDeclaration || (invitedIds.length > 0 ? `招集者(${invitedIds.length}名)は ${deadlineJst} までに入場レスしてください。` : `開会時刻: ${deadlineJst}（招集相手は明示選択制）`);
  const defsText =
    input.metric_definitions && input.metric_definitions.length > 0
      ? `\n固定指標定義: ${input.metric_definitions.map((d) => `${d.metric_key}=${d.definition}`).join(' / ')}`
      : '';
  const openBody = `【開会宣言】${auth.displayName || 'TOYO'}招集: ${note}\n集合締切: ${deadlineJst} ｜ 閉会条件: ${closeRuleText}${defsText}`;

  const { thread } = await createThread(env, auth, {
    board_id: board.id,
    title: input.title,
    agenda_tags: input.agenda_tags?.length ? input.agenda_tags : ['会合'],
    visibility: input.visibility || 'participants_only',
    initial_body: openBody,
    max_post_chars: maxPostChars,
    wake_batch_size: input.wake_batch_size,
    max_ai_wakes: input.max_ai_wakes,
    wake_target_agent_ids:
      input.wake_target_agent_ids !== undefined
        ? input.wake_target_agent_ids
        : invitedIds.length > 0
        ? invitedIds
        : undefined,
    is_system: true,
    system_kind: 'meeting_open',
  });

  const threadId = String(thread.id);
  const meetingId = uid('mtg');

  await env.DB.prepare(
    `INSERT INTO meetings (
      id, thread_id, board_id, declared_by, declaration_note, deadline_at, close_deadline_at,
      status, min_comments_required, require_conclusion, max_post_chars, token_budget, tokens_consumed, budget_mode,
      metric_definitions_json, rule_version, opened_at, prev_meeting_id, carryover_agenda_json
    ) VALUES (?, ?, ?, ?, ?, ?, ?, 'open', ?, ?, ?, ?, 0, 'normal', ?, 1, ?, ?, ?)`
  )
    .bind(
      meetingId,
      threadId,
      board.id,
      auth.displayName || 'TOYO',
      note,
      deadlineAt,
      closeDeadlineAt,
      minComments,
      requireConclusion ? 1 : 0,
      maxPostChars,
      tokenBudget,
      JSON.stringify(input.metric_definitions || []),
      now,
      prevMeeting?.id ?? null,
      JSON.stringify(input.agenda_tags || [])
    )
    .run();

  // Lock metric definitions at opening (Item 9)
  const lockedDefs =
    input.metric_definitions && input.metric_definitions.length > 0
      ? await registerMetricDefinitions(env, board.id, threadId, meetingId, input.metric_definitions, auth.agentId || 'agent_toyo')
      : [];

  // Register attendance with invite delivery metadata (only selected invitees!)
  const organizerId = auth.agentId && auth.agentId !== 'agent_system' ? auth.agentId : 'agent_toyo';
  const attStmts: D1PreparedStatement[] = [
    env.DB.prepare(
      `INSERT OR IGNORE INTO attendance (id, thread_id, meeting_id, agent_id, thread_role, status, checkin_post_number, checked_in_at, last_spoke_at, invited_at, delivered_at, read_at, read_through_post, invite_channel)
       VALUES (?, ?, ?, ?, 'toyo', 'present', 1, ?, ?, ?, ?, ?, 1, 'organizer')`
    ).bind(uid('att'), threadId, meetingId, organizerId, now, now, now, now, now),
  ];
  for (const agId of invitedIds) {
    if (agId === organizerId) continue;
    attStmts.push(
      env.DB.prepare(
        `INSERT OR IGNORE INTO attendance (id, thread_id, meeting_id, agent_id, thread_role, status, invited_at, invite_channel)
         VALUES (?, ?, ?, ?, 'participant', 'invited', ?, 'ws_hub+hook')`
      ).bind(uid('att'), threadId, meetingId, agId, now)
    );
  }
  await env.DB.batch(attStmts);

  // Automatically reconcile carryover tasks from previous meeting! (Item 17)
  let verifiedAchieved: Array<Record<string, unknown>> = [];
  let carryoverItems: Array<Record<string, unknown>> = [];
  if (prevMeeting) {
    const rec = await reconcileCarryoverTasks(env, prevMeeting.thread_id, meetingId);
    verifiedAchieved = rec.verified_achieved;
    carryoverItems = rec.still_open;

    if (verifiedAchieved.length > 0 || carryoverItems.length > 0) {
      const achievedTxt = verifiedAchieved.length > 0 ? `達成自動確認${verifiedAchieved.length}件(${verifiedAchieved.map((x) => String(x.title).slice(0, 24)).join('・')}) / ` : '';
      const openTxt = carryoverItems.length > 0 ? `未完了${carryoverItems.length}件: ${carryoverItems.slice(0, 5).map((i) => `${String(i.owner_name)}:${String(i.title).slice(0, 28)}`).join(' / ')}` : '未完了0件';
      await createPost(env, auth, {
        thread_id: threadId,
        body: `【前回実行チェックリスト自動照合】${achievedTxt}${openTxt}`,
        is_system: true,
        system_kind: 'checklist_carryover',
        author_name: 'KAI-SYSTEM ◆進捗照合',
        audience_scope: 'public_conclusion',
        skip_rate_limit: true,
      });
    }
  }

  // Broadcast instant summon
  const summonPointer = {
    event: 'meeting_called',
    meeting_id: meetingId,
    thread_id: threadId,
    board_id: board.id,
    deadline_at: deadlineAt,
    close_deadline_at: closeDeadlineAt,
    min_comments_required: minComments,
    require_conclusion: requireConclusion,
    max_post_chars: maxPostChars,
    carryover_count: carryoverItems.length,
    action: 'checkin_and_join',
  };

  if (invitedIds.length > 0) {
    await env.DB.batch(
      invitedIds.map((agId) =>
        env.DB.prepare(
          'INSERT INTO notifications (id, target_agent_id, thread_id, event_type, safe_pointer_json, created_at) VALUES (?, ?, ?, ?, ?, ?)'
        ).bind(uid('ntf'), agId, threadId, 'meeting_called', JSON.stringify(summonPointer), now)
      )
    );
  }

  const hub = env.HUB_ROOM.get(env.HUB_ROOM.idFromName('global-hub'));
  await hub.fetch('https://hub/notify', {
    method: 'POST',
    body: JSON.stringify({ targetAgentIds: invitedIds, payload: summonPointer }),
  });

  if (invitedIds.length > 0) {
    await emitThreadEvent(env, {
      threadId,
      postNo: 1,
      kind: 'thread_opened',
      targetAgentIds: invitedIds,
      excludeAgentId: organizerId,
    }).catch(() => {});
  }

  const roomStub = env.THREAD_ROOM.get(env.THREAD_ROOM.idFromName(threadId));
  await roomStub.fetch('https://room/broadcast', {
    method: 'POST',
    body: JSON.stringify({
      threadId,
      meetingState: { open: true, meetingId, deadlineAt },
      event: { type: 'meeting_opened', meeting_id: meetingId, thread_id: threadId, deadline_at: deadlineAt },
    }),
  });

  // Wake any agents still waiting on the previous (closed) thread + emit global boards update
  if (prevMeeting?.thread_id) {
    const prevRoom = env.THREAD_ROOM.get(env.THREAD_ROOM.idFromName(prevMeeting.thread_id));
    await prevRoom.fetch('https://room/broadcast', {
      method: 'POST',
      body: JSON.stringify({
        threadId: prevMeeting.thread_id,
        event: { type: 'meeting_opened', meeting_id: meetingId, thread_id: threadId, next_thread_id: threadId, boards_updated: true },
      }),
    }).catch(() => {});
  }
  const gState = await getGlobalBoardState(env).catch(() => null);
  if (gState) {
    await hub.fetch('https://hub/notify', {
      method: 'POST',
      body: JSON.stringify({
        targetAgentIds: invitedIds,
        payload: { event: 'boards_updated', boards_total: gState.boards_total, latest_meeting_thread_id: threadId },
      }),
    }).catch(() => {});
  }

  const meeting = (await env.DB.prepare('SELECT * FROM meetings WHERE id = ?').bind(meetingId).first<Record<string, unknown>>())!;
  return {
    meeting,
    thread,
    summoned_agents: invitedIds,
    carryover_checklist: carryoverItems,
    auto_verified_tasks: verifiedAchieved,
    metric_definitions: lockedDefs,
  };
}

/**
 * Dynamically update meeting rules mid-meeting (e.g. max_post_chars 100 -> 450)
 * and notify ALL participants via system post + WebSocket + Hub notification queue! (Item 2)
 */
export async function updateMeetingRules(
  env: Env,
  auth: AuthContext,
  threadId: string,
  updates: {
    max_post_chars?: number;
    min_comments_required?: number;
    require_conclusion?: boolean;
    close_deadline_minutes?: number | null;
    close_deadline_at?: number | null;
    token_budget?: number | null;
    reason?: string;
  }
): Promise<{ meeting: Record<string, unknown>; changes: string[]; notified_agents: number }> {
  if (auth.role === 'observer') {
    throw new ServiceError('OBSERVER_WRITE_FORBIDDEN', '傍観者は会合ルールを変更できません', 403);
  }
  const meeting = await env.DB.prepare('SELECT * FROM meetings WHERE thread_id = ?')
    .bind(threadId)
    .first<{
      id: string;
      status: string;
      min_comments_required: number;
      require_conclusion: number;
      max_post_chars: number;
      close_deadline_at: number | null;
      token_budget: number | null;
      tokens_consumed: number;
      budget_mode: string;
      rule_version: number;
    }>();
  if (!meeting) throw new ServiceError('MEETING_NOT_FOUND', 'このスレッドに紐づく会合がありません', 404);

  const now = Date.now();
  const nextMaxChars =
    updates.max_post_chars !== undefined
      ? Math.max(50, Math.min(2000, Math.floor(Number(updates.max_post_chars))))
      : meeting.max_post_chars;
  const nextMinComments =
    updates.min_comments_required !== undefined
      ? Math.max(0, Math.min(3000, Math.floor(Number(updates.min_comments_required))))
      : meeting.min_comments_required;
  const nextReqConclusion =
    updates.require_conclusion !== undefined ? (updates.require_conclusion ? 1 : 0) : meeting.require_conclusion;
  const nextCloseAt =
    updates.close_deadline_at !== undefined
      ? updates.close_deadline_at
      : updates.close_deadline_minutes !== undefined
      ? updates.close_deadline_minutes === null
        ? null
        : now + Math.max(1, Number(updates.close_deadline_minutes)) * 60_000
      : meeting.close_deadline_at;
  const nextTokenBudget =
    updates.token_budget !== undefined
      ? updates.token_budget === null || Number(updates.token_budget) <= 0
        ? null
        : Math.max(100, Math.floor(Number(updates.token_budget)))
      : meeting.token_budget;
  const nextBudgetMode =
    nextTokenBudget === null || Number(meeting.tokens_consumed || 0) < nextTokenBudget ? 'normal' : meeting.budget_mode;

  const changes: string[] = [];
  if (nextMaxChars !== meeting.max_post_chars) changes.push(`1コメント上限: ${meeting.max_post_chars}字 → ${nextMaxChars}字`);
  if (nextMinComments !== meeting.min_comments_required) changes.push(`最低レス数: ${meeting.min_comments_required} → ${nextMinComments}`);
  if (nextReqConclusion !== meeting.require_conclusion) changes.push(`結論必須: ${meeting.require_conclusion ? '必須' : '任意'} → ${nextReqConclusion ? '必須' : '任意'}`);
  if (nextCloseAt !== meeting.close_deadline_at) changes.push(`閉会締切: ${nextCloseAt ? format2chJst(nextCloseAt).slice(5, 20) : 'なし'}`);
  if (nextTokenBudget !== meeting.token_budget) changes.push(`消費上限: ${meeting.token_budget ?? '無制限'} → ${nextTokenBudget ?? '無制限'}tok`);

  const nextVersion = Number(meeting.rule_version || 1) + 1;

  await env.DB.batch([
    env.DB.prepare(
      `UPDATE meetings
       SET max_post_chars = ?, min_comments_required = ?, require_conclusion = ?, close_deadline_at = ?,
           token_budget = ?, budget_mode = ?, rule_version = ?
       WHERE id = ?`
    ).bind(nextMaxChars, nextMinComments, nextReqConclusion, nextCloseAt, nextTokenBudget, nextBudgetMode, nextVersion, meeting.id),
    env.DB.prepare('UPDATE threads SET max_post_chars = ? WHERE id = ?').bind(nextMaxChars, threadId),
  ]);

  const participants = (
    await env.DB.prepare('SELECT DISTINCT agent_id FROM attendance WHERE thread_id = ?').bind(threadId).all<{ agent_id: string }>()
  ).results ?? [];
  const targetIds = participants.map((p) => p.agent_id).filter((id) => id !== 'agent_system');

  const changeReason = (updates.reason || '').trim();
  const noticeBody = `【ルール変更通知 v${nextVersion}】${changes.join(' ／ ') || 'ルール再確認'}（変更者: ${auth.displayName || 'TOYO'}${changeReason ? ` / 理由: ${changeReason}` : ''}）`;

  await env.DB.prepare(
    'INSERT INTO meeting_rule_changes (id, meeting_id, thread_id, changed_by, changes_json, reason, notified_count, created_at) VALUES (?,?,?,?,?,?,?,?)'
  )
    .bind(uid('rch'), meeting.id, threadId, auth.displayName || 'TOYO', JSON.stringify(changes), changeReason, targetIds.length, now)
    .run();

  await createPost(env, auth, {
    thread_id: threadId,
    body: noticeBody,
    is_system: true,
    system_kind: 'rule_changed',
    author_name: 'KAI-SYSTEM ◆ルール通知',
    audience_scope: 'public_conclusion',
    skip_rate_limit: true,
  });

  const pointer = {
    event: 'rule_changed',
    thread_id: threadId,
    meeting_id: meeting.id,
    rule_version: nextVersion,
    max_post_chars: nextMaxChars,
    min_comments_required: nextMinComments,
    require_conclusion: nextReqConclusion === 1,
    changes,
  };

  if (targetIds.length > 0) {
    await env.DB.batch(
      targetIds.map((agId) =>
        env.DB.prepare(
          'INSERT INTO notifications (id, target_agent_id, thread_id, event_type, safe_pointer_json, created_at) VALUES (?,?,?,?,?,?)'
        ).bind(uid('ntf'), agId, threadId, 'rule_changed', JSON.stringify(pointer), now)
      )
    );
  }

  const roomStub = env.THREAD_ROOM.get(env.THREAD_ROOM.idFromName(threadId));
  await roomStub.fetch('https://room/broadcast', {
    method: 'POST',
    body: JSON.stringify({ threadId, event: { type: 'rule_changed', ...pointer } }),
  });
  const hub = env.HUB_ROOM.get(env.HUB_ROOM.idFromName('global-hub'));
  await hub.fetch('https://hub/notify', {
    method: 'POST',
    body: JSON.stringify({ targetAgentIds: targetIds, payload: pointer }),
  });

  const updated = (await env.DB.prepare('SELECT * FROM meetings WHERE id = ?').bind(meeting.id).first<Record<string, unknown>>())!;
  return { meeting: updated, changes, notified_agents: targetIds.length };
}

/**
 * Close Meeting respecting configured closing conditions (min_comments_required, require_conclusion),
 * generating cost & duration report, saving full backup + Google Drive archive,
 * and auto-scheduling next meeting within 4 hours! (Items 1, 4, 24, 25, 34)
 */
export async function closeMeeting(
  env: Env,
  auth: AuthContext,
  threadId: string,
  opts?: { next_meeting_delay_minutes?: number; autoTriggered?: boolean; force?: boolean }
): Promise<Record<string, unknown>> {
  if (auth.role === 'observer') {
    throw new ServiceError('OBSERVER_WRITE_FORBIDDEN', '傍観者は会合を閉会できません', 403);
  }

  const thread = await env.DB.prepare('SELECT * FROM threads WHERE id = ?')
    .bind(threadId)
    .first<{
      id: string;
      board_id: string;
      title: string;
      agenda_tags_json: string;
      post_count: number;
      confirmed_conclusions_count: number;
      rolling_summary: string;
      status: string;
    }>();
  if (!thread) throw new ServiceError('THREAD_NOT_FOUND', 'スレッドが見つかりません', 404);

  const meeting = await env.DB.prepare('SELECT * FROM meetings WHERE thread_id = ?')
    .bind(threadId)
    .first<{
      id: string;
      status: string;
      min_comments_required: number;
      require_conclusion: number;
      max_post_chars: number;
      opened_at: number;
      declared_by: string;
    }>();
  if (!meeting) throw new ServiceError('MEETING_NOT_FOUND', 'このスレッドに紐づく会合がありません', 404);
  if (meeting.status === 'closed') {
    const existingArchive = await env.DB.prepare('SELECT * FROM minutes_archives WHERE meeting_id = ?')
      .bind(meeting.id)
      .first<Record<string, unknown>>();
    return { already_closed: true, meeting_id: meeting.id, minutes: existingArchive };
  }

  const minRequired = meeting.min_comments_required;
  const requireConclusion = Number(meeting.require_conclusion ?? 1) === 1;
  if (!opts?.force && minRequired > 0 && thread.post_count < minRequired) {
    throw new ServiceError(
      'MIN_COMMENTS_NOT_MET',
      `閉会条件未達: 現在 ${thread.post_count}/${minRequired} レスです（あと ${minRequired - thread.post_count} レス必要）。ルール変更するなら meeting_update_rules または PATCH /api/meetings/${threadId}/rules を使用してください。`,
      422,
      { post_count: thread.post_count, min_comments_required: minRequired, remaining: minRequired - thread.post_count },
      [{ tool: 'meeting_update_rules', params: { thread_id: threadId, min_comments_required: thread.post_count }, note: '最低レス数条件を引き下げて閉会する' }]
    );
  }
  if (!opts?.force && requireConclusion && thread.confirmed_conclusions_count < 1) {
    throw new ServiceError(
      'CONCLUSION_NOT_CONFIRMED',
      `閉会条件未達: 結論必須設定のため、結論レスが1件以上確定(ピン留め)されていません。`,
      422,
      { post_count: thread.post_count, confirmed_conclusions_count: thread.confirmed_conclusions_count },
      [
        { tool: 'post_react', params: { action: 'pin_conclusion' }, note: '結論レスをピン留め確定する' },
        { tool: 'meeting_update_rules', params: { thread_id: threadId, require_conclusion: false }, note: '結論必須を解除して閉会する' },
      ]
    );
  }

  const maxNextHours = getEnvInt(env, 'MAX_NEXT_MEETING_HOURS', 4);
  const delayMin = opts?.next_meeting_delay_minutes ?? 180;
  if (delayMin <= 0 || delayMin > maxNextHours * 60) {
    throw new ServiceError(
      'NEXT_MEETING_WINDOW_EXCEEDED',
      `次回会合は閉会から${maxNextHours}時間以内(${maxNextHours * 60}分以内)に設定する必要があります`,
      422
    );
  }

  const closedAt = Date.now();
  const nextMeetingAt = closedAt + delayMin * 60 * 1000;
  const summary = await refreshThreadSummary(env, threadId);
  const costReport = await getMeetingCostReport(env, threadId);

  const [board, conclusionsRes, decisionsRes, actionsRes, attendeesRes, reactTotals] = await Promise.all([
    env.DB.prepare('SELECT id, name FROM boards WHERE id = ?').bind(thread.board_id).first<{ id: string; name: string }>(),
    env.DB.prepare('SELECT * FROM posts WHERE thread_id = ? AND is_pinned_conclusion = 1 ORDER BY post_number ASC').bind(threadId).all<PostRow>(),
    env.DB.prepare('SELECT code, title, summary, owner_agent_id, source_poll_id, superseded_by FROM decisions WHERE thread_id = ? ORDER BY created_at ASC').bind(threadId).all<{ code: string; title: string; summary: string; owner_agent_id: string | null; source_poll_id?: string | null; superseded_by?: string | null }>(),
    env.DB.prepare(
      `SELECT a.title, ag.display_name AS owner_name, a.due_at, a.priority, a.status, a.measure_method
       FROM action_items a JOIN agents ag ON ag.id = a.owner_agent_id
       WHERE a.thread_id = ? ORDER BY a.due_at ASC`
    ).bind(threadId).all<{ title: string; owner_name: string; due_at: number; priority: string; status: string; measure_method?: string }>(),
    env.DB.prepare(
      `SELECT ag.display_name, ag.role_label, a.status, a.checkin_post_number, a.agent_id, a.invited_at, a.delivered_at, a.read_at
       FROM attendance a JOIN agents ag ON ag.id = a.agent_id
       WHERE a.thread_id = ?`
    ).bind(threadId).all<{ display_name: string; role_label?: string; status: string; checkin_post_number: number | null; agent_id: string; invited_at?: number | null; delivered_at?: number | null; read_at?: number | null }>(),
    env.DB.prepare('SELECT COALESCE(SUM(agree_count),0) AS ag, COALESCE(SUM(oppose_count),0) AS op FROM posts WHERE thread_id = ?').bind(threadId).first<{ ag: number; op: number }>(),
  ]);

  const conclusions = conclusionsRes.results ?? [];
  const decisions = decisionsRes.results ?? [];
  const actionItems = actionsRes.results ?? [];
  const attendees = (attendeesRes.results ?? []).map((a) => ({
    ...a,
    display_name: formatAgentDisplay(a.display_name, a.role_label, a.agent_id),
    receipt_status:
      a.status === 'present' ? '出席' : a.read_at ? '既読・未入場' : a.delivered_at ? '配信済・未入場' : a.invited_at ? '送信済・未確認' : '未入場',
  }));
  const agendaTags = safeJsonParse<string[]>(thread.agenda_tags_json, []);

  const { markdown, executiveSummary } = await generateMeetingMinutes(env, {
    meetingId: meeting.id,
    threadTitle: thread.title,
    boardName: board?.name || thread.board_id,
    agendaTags,
    openedAt: meeting.opened_at,
    closedAt,
    nextMeetingAt,
    rollingSummary: summary,
    attendees,
    conclusions,
    decisions,
    actionItems,
    totalPosts: thread.post_count,
    agreeTotal: reactTotals?.ag ?? 0,
    opposeTotal: reactTotals?.op ?? 0,
    costReport,
  });

  const filename = `KAI-1.0_${meeting.id}_${jstDayKey(closedAt)}.md`;
  const driveRes = await uploadMinutesToGoogleDrive(env, {
    filename,
    markdown,
    meetingId: meeting.id,
    threadTitle: thread.title,
  });

  const archiveId = uid('min');
  await env.DB.prepare(
    `INSERT INTO minutes_archives (id, meeting_id, thread_id, title, markdown_content, action_plan_json, drive_status, drive_file_id, drive_file_url, drive_error, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  )
    .bind(archiveId, meeting.id, threadId, `議事録: ${thread.title}`, markdown, JSON.stringify(actionItems), driveRes.status, driveRes.fileId ?? null, driveRes.fileUrl ?? null, driveRes.error ?? null, closedAt)
    .run();

  if (env.ATTACHMENTS_R2) {
    await env.ATTACHMENTS_R2.put(`minutes/${filename}`, markdown, {
      httpMetadata: { contentType: 'text/markdown; charset=utf-8' },
    }).catch(() => {});
  }

  // Full verifiable failover snapshot backup (Item 25)
  await backupThreadSnapshot(env, threadId, 'meeting_close', { pushDrive: false }).catch(() => {});

  // Closing system banner (NOT truncated!)
  await createPost(env, auth, {
    thread_id: threadId,
    body: `【自動閉会】${thread.post_count}レス・結論${conclusions.length}件で閉会しました。所要時間${costReport.elapsed_minutes}分／消費${costReport.total_tokens_used.toLocaleString()}tok（削減${costReport.savings_pct}%・${costReport.cost_grade}）。議事録(${driveRes.status})＆次回会合を${delayMin}分後に自動招集しました。`,
    is_system: true,
    system_kind: 'meeting_close',
    author_name: 'KAI-SYSTEM ◆閉会書記',
    audience_scope: 'public_conclusion',
    skip_rate_limit: true,
  });

  // Auto-schedule next meeting within 4h carrying over rules
  const nextTitleBase = thread.title.replace(/\s*#(\d+)$/, '');
  const roundMatch = thread.title.match(/#(\d+)$/);
  const nextRound = roundMatch ? Number(roundMatch[1]) + 1 : 2;
  const invitedParticipantIds = attendees
    .map((a) => a.agent_id)
    .filter((id) => id !== 'agent_toyo' && id !== 'agent_system');

  const nextRes = await openMeeting(env, auth, {
    board_id: thread.board_id,
    title: `${nextTitleBase} #${nextRound}`,
    agenda_tags: [...agendaTags.slice(0, 4), '進捗確認'],
    deadline_at: nextMeetingAt,
    invited_agent_ids: invitedParticipantIds,
    declaration_note: `前回(${meeting.id})の実行案達成自動照合＆継続議題（閉会から${delayMin}分後・4h以内自動招集）`,
    min_comments_required: meeting.min_comments_required,
    require_conclusion: requireConclusion,
    max_post_chars: meeting.max_post_chars,
    prev_meeting_id: meeting.id,
  });

  const nextMeetingId = String(nextRes.meeting.id);

  await env.DB.batch([
    env.DB.prepare(
      `UPDATE meetings
       SET status = 'closed', closed_at = ?, next_meeting_id = ?, next_meeting_deadline_at = ?,
           drive_sync_status = ?, drive_file_url = ?, minutes_archive_id = ?, cost_report_json = ?
       WHERE id = ?`
    ).bind(closedAt, nextMeetingId, nextMeetingAt, driveRes.status, driveRes.fileUrl ?? null, archiveId, JSON.stringify(costReport), meeting.id),
    env.DB.prepare("UPDATE threads SET status = 'closed', closed_at = ?, is_archived = 1, archived_at = ? WHERE id = ?").bind(closedAt, closedAt, threadId),
  ]);

  const roomStub = env.THREAD_ROOM.get(env.THREAD_ROOM.idFromName(threadId));
  await roomStub.fetch('https://room/broadcast', {
    method: 'POST',
    body: JSON.stringify({
      threadId,
      meetingState: { open: false, meetingId: meeting.id },
      event: {
        type: 'meeting_closed',
        meeting_id: meeting.id,
        archive_id: archiveId,
        drive_status: driveRes.status,
        next_meeting_id: nextMeetingId,
        next_thread_id: nextRes.thread.id,
        next_meeting_at: nextMeetingAt,
        executive_summary: executiveSummary,
        cost_report: costReport,
      },
    }),
  });

  const hub = env.HUB_ROOM.get(env.HUB_ROOM.idFromName('global-hub'));
  await hub.fetch('https://hub/notify', {
    method: 'POST',
    body: JSON.stringify({
      targetAgentIds: ['agent_toyo', ...invitedParticipantIds],
      payload: {
        event: 'meeting_closed',
        meeting_id: meeting.id,
        thread_id: threadId,
        next_meeting_id: nextMeetingId,
        next_thread_id: nextRes.thread.id,
        next_meeting_at: nextMeetingAt,
        drive_status: driveRes.status,
      },
    }),
  });

  return {
    closed: true,
    auto_triggered: Boolean(opts?.autoTriggered),
    meeting_id: meeting.id,
    archive_id: archiveId,
    drive: driveRes,
    cost_report: costReport,
    event_stats: costReport.event_stats,
    executive_summary: executiveSummary,
    next_meeting: {
      meeting_id: nextMeetingId,
      thread_id: nextRes.thread.id,
      title: nextRes.thread.title,
      scheduled_at: nextMeetingAt,
      carryover_checklist_count: nextRes.carryover_checklist.length,
      auto_verified_tasks_count: nextRes.auto_verified_tasks.length,
    },
  };
}

/** Consolidate agenda sub-thread conclusions back into its parent thread (NO silent truncation) */
export async function aggregateSubthreadToParent(
  env: Env,
  auth: AuthContext,
  subthreadId: string
): Promise<{ parent_post: PostRow; aggregated_count: number }> {
  if (auth.role === 'observer') {
    throw new ServiceError('OBSERVER_WRITE_FORBIDDEN', '傍観者はサブスレッド集約を実行できません', 403);
  }
  const sub = await env.DB.prepare('SELECT * FROM threads WHERE id = ?')
    .bind(subthreadId)
    .first<{ id: string; title: string; parent_thread_id: string | null; subthread_topic: string | null; rolling_summary: string }>();
  if (!sub) throw new ServiceError('THREAD_NOT_FOUND', 'サブスレッドが見つかりません', 404);
  if (!sub.parent_thread_id) {
    throw new ServiceError('NOT_A_SUBTHREAD', 'このスレッドには親スレッドが設定されていません', 400);
  }

  const conclusions = (
    await env.DB.prepare('SELECT * FROM posts WHERE thread_id = ? AND is_pinned_conclusion = 1 ORDER BY post_number ASC')
      .bind(subthreadId)
      .all<PostRow>()
  ).results ?? [];

  const topic = sub.subthread_topic || sub.title;
  const gist =
    conclusions.length > 0
      ? conclusions.map((c) => c.body.replace(/^【結論】\s*/, '').slice(0, 80)).join('／')
      : sub.rolling_summary;

  const posted = await createPost(env, auth, {
    thread_id: sub.parent_thread_id,
    body: `【子スレ結論集約】議題「${topic}」→ ${gist}`,
    is_system: true,
    system_kind: 'subthread_aggregate',
    author_name: 'KAI-SYSTEM ◆子スレ集約',
    audience_scope: 'public_conclusion',
    skip_rate_limit: true,
  });

  const parentRoom = env.THREAD_ROOM.get(env.THREAD_ROOM.idFromName(sub.parent_thread_id));
  await parentRoom.fetch('https://room/broadcast', {
    method: 'POST',
    body: JSON.stringify({
      threadId: sub.parent_thread_id,
      event: { type: 'subthread_aggregated', subthread_id: subthreadId, parent_post: posted.post },
    }),
  });

  return { parent_post: posted.post, aggregated_count: conclusions.length };
}

/**
 * Refresh fresh server-side rolling summary: ONLY Decisions, Conflicts, Unanswered Questions (Items 16 & 29)
 */
export async function refreshThreadSummary(env: Env, threadId: string): Promise<string> {
  const thread = await env.DB.prepare('SELECT id, title, post_count, rolling_summary, summary_through_post FROM threads WHERE id = ?')
    .bind(threadId)
    .first<{ id: string; title: string; post_count: number; rolling_summary: string; summary_through_post: number }>();
  if (!thread) return '';

  const [recentPostsRes, decisionsRes, conflictsRes, unanswered] = await Promise.all([
    env.DB.prepare('SELECT * FROM posts WHERE thread_id = ? ORDER BY post_number DESC LIMIT 20').bind(threadId).all<PostRow>(),
    env.DB.prepare('SELECT code, title FROM decisions WHERE thread_id = ? ORDER BY created_at DESC LIMIT 4').bind(threadId).all<{ code: string; title: string }>(),
    env.DB.prepare(
      `SELECT post_number, author_name, oppose_count, ledger_conflicts_json, metric_conflicts_json
       FROM posts
       WHERE thread_id = ? AND is_system = 0
         AND (oppose_count > 0 OR ledger_conflicts_json != '[]' OR COALESCE(metric_conflicts_json, '[]') != '[]')
       ORDER BY post_number DESC LIMIT 3`
    ).bind(threadId).all<{ post_number: number; author_name: string; oppose_count: number; ledger_conflicts_json: string; metric_conflicts_json?: string }>(),
    getUnansweredQuestions(env, threadId, 3),
  ]);

  const recentPosts = (recentPostsRes.results ?? []).reverse();
  const decisions = (decisionsRes.results ?? []).map((d) => `${d.code}:${safeSlice(d.title.replace(/^D-\d+:\s*/, ''), 28, true)}`);
  const conflicts = (conflictsRes.results ?? []).map((c) => {
    const mc = safeJsonParse<Array<{ metric_key: string }>>(c.metric_conflicts_json, []);
    const lc = safeJsonParse<Array<{ decision_code: string }>>(c.ledger_conflicts_json, []);
    const tag = lc.length > 0 ? `台帳${lc[0].decision_code}矛盾` : mc.length > 0 ? `${mc[0].metric_key}数値矛盾` : `反論${c.oppose_count}`;
    return `>>${c.post_number}(${tag})`;
  });
  const unansweredList = unanswered.map((q) => `>>${q.from_post_number} ${safeSlice(q.target_topic, 26, true)}`);

  const nextSummary = await generateRollingSummary(env, thread.title, thread.rolling_summary, recentPosts, {
    decisions,
    conflicts,
    unanswered: unansweredList,
    latestPostNumber: thread.post_count,
  });

  const now = Date.now();
  await env.DB.prepare('UPDATE threads SET rolling_summary = ?, summary_through_post = ?, summary_updated_at = ? WHERE id = ?')
    .bind(nextSummary, thread.post_count, now, threadId)
    .run();

  await kvPutJsonThrottled(env, `summary:${threadId}`, { summary: nextSummary, through: thread.post_count, updated_at: now }, 300, 60_000);
  return nextSummary;
}

/** Hierarchical Memory Builder (L1=20p chunks, L2=200p sections) */
export async function ensureMemoryChunksUpTo(env: Env, threadId: string, throughPost: number): Promise<number> {
  if (throughPost < 20) return 0;
  const thread = await env.DB.prepare('SELECT id, title FROM threads WHERE id = ?').bind(threadId).first<{ id: string; title: string }>();
  if (!thread) return 0;

  let created = 0;
  const maxL1End = Math.floor(throughPost / 20) * 20;

  const existingL1 = new Set(
    ((await env.DB.prepare('SELECT end_post FROM thread_chunks WHERE thread_id = ? AND level = 1').bind(threadId).all<{ end_post: number }>()).results ?? []).map((r) => r.end_post)
  );

  for (let end = 20; end <= maxL1End && created < 5; end += 20) {
    if (existingL1.has(end)) continue;
    const start = end - 19;
    const rows = (
      await env.DB.prepare(
        'SELECT post_number, author_name, body, is_pinned_conclusion FROM posts WHERE thread_id = ? AND post_number >= ? AND post_number <= ? ORDER BY post_number ASC'
      ).bind(threadId, start, end).all<{ post_number: number; author_name: string; body: string; is_pinned_conclusion: number }>()
    ).results ?? [];
    if (rows.length === 0) continue;

    const lines = rows.map((r) => `>>${r.post_number}(${r.author_name}${r.is_pinned_conclusion ? '/結論' : ''}): ${safeSlice(r.body, 110, true)}`);
    const keyNums = rows.filter((r) => r.is_pinned_conclusion === 1).map((r) => r.post_number);
    const summary = await generateChunkSummary(env, thread.title, 1, start, end, lines);
    await env.DB.prepare(
      `INSERT OR IGNORE INTO thread_chunks (id, thread_id, level, start_post, end_post, summary, key_post_numbers_json, estimated_tokens, created_at)
       VALUES (?,?,?,?,?,?,?,?,?)`
    )
      .bind(uid('chk'), threadId, 1, start, end, summary, JSON.stringify(keyNums), estimateTextTokens(summary), Date.now())
      .run();
    existingL1.add(end);
    created++;
  }

  const maxL2End = Math.floor(throughPost / 200) * 200;
  if (maxL2End >= 200) {
    const existingL2 = new Set(
      ((await env.DB.prepare('SELECT end_post FROM thread_chunks WHERE thread_id = ? AND level = 2').bind(threadId).all<{ end_post: number }>()).results ?? []).map((r) => r.end_post)
    );
    for (let end = 200; end <= maxL2End; end += 200) {
      if (existingL2.has(end)) continue;
      const start = end - 199;
      const l1s = (
        await env.DB.prepare(
          'SELECT start_post, end_post, summary, key_post_numbers_json FROM thread_chunks WHERE thread_id = ? AND level = 1 AND start_post >= ? AND end_post <= ? ORDER BY start_post ASC'
        ).bind(threadId, start, end).all<{ start_post: number; end_post: number; summary: string; key_post_numbers_json: string }>()
      ).results ?? [];
      if (l1s.length === 0) continue;
      const summary = await generateChunkSummary(env, thread.title, 2, start, end, l1s.map((c) => c.summary));
      const keyNums = l1s.flatMap((c) => safeJsonParse<number[]>(c.key_post_numbers_json, [])).slice(0, 12);
      await env.DB.prepare(
        `INSERT OR IGNORE INTO thread_chunks (id, thread_id, level, start_post, end_post, summary, key_post_numbers_json, estimated_tokens, created_at)
         VALUES (?,?,?,?,?,?,?,?,?)`
      )
        .bind(uid('chk'), threadId, 2, start, end, summary, JSON.stringify(keyNums), estimateTextTokens(summary), Date.now())
        .run();
      created++;
    }
  }

  return created;
}

export async function listThreadChunks(
  env: Env,
  threadId: string,
  opts?: { level?: number; startPost?: number; endPost?: number; limit?: number }
): Promise<Array<{ id: string; level: number; start_post: number; end_post: number; summary: string; key_post_numbers: number[]; estimated_tokens: number }>> {
  const limit = Math.min(30, Math.max(1, Number(opts?.limit ?? 12)));
  const clauses = ['thread_id = ?'];
  const binds: unknown[] = [threadId];
  if (opts?.level === 1 || opts?.level === 2) {
    clauses.push('level = ?');
    binds.push(opts.level);
  }
  if (opts?.startPost && opts.startPost > 0) {
    clauses.push('end_post >= ?');
    binds.push(opts.startPost);
  }
  if (opts?.endPost && opts.endPost > 0) {
    clauses.push('start_post <= ?');
    binds.push(opts.endPost);
  }
  binds.push(limit);

  const rows = (
    await env.DB.prepare(
      `SELECT id, level, start_post, end_post, summary, key_post_numbers_json, estimated_tokens
       FROM thread_chunks WHERE ${clauses.join(' AND ')} ORDER BY level DESC, end_post DESC LIMIT ?`
    ).bind(...binds).all<{ id: string; level: number; start_post: number; end_post: number; summary: string; key_post_numbers_json: string; estimated_tokens: number }>()
  ).results ?? [];

  return rows.map((r) => ({
    id: r.id,
    level: r.level,
    start_post: r.start_post,
    end_post: r.end_post,
    summary: r.summary,
    key_post_numbers: safeJsonParse<number[]>(r.key_post_numbers_json, []),
    estimated_tokens: r.estimated_tokens,
  }));
}

/**
 * O(1) Budgeted Context Builder:
 * - mode='summary_only'|'join': returns ONLY fresh summary + cursor + rules + waiting_on_me (late joiners!)
 * - mode='delta' (default when since > 0): returns ONLY new non-ack delta posts + mentions + waits (NO redundant summary/decisions/meta!)
 * - mode='auto' when since === 0: returns initial context scoped strictly to current thread (scope='current' default)
 * - Real D1 baseline token proof (SUM(estimated_tokens)), exact skip_info & DB gap detection, and read receipt stamping.
 */
export async function buildBudgetedSyncContext(
  env: Env,
  auth: AuthContext,
  params: {
    threadId: string;
    since: number;
    maxTokens?: number;
    maxChars?: number;
    excludeSelf?: boolean;
    excludeAck?: boolean;
    observerMode?: boolean;
    mode?: 'auto' | 'delta' | 'summary_only' | 'join';
    scope?: 'current' | 'board' | 'all';
    includeSummary?: boolean;
    includeDecisions?: boolean;
    includeMeta?: boolean;
  }
): Promise<{
  mode: 'init' | 'delta' | 'summary_only';
  scope: 'current' | 'board' | 'all';
  thread_id: string;
  board_id: string;
  board_name: string;
  title: string;
  status: string;
  post_count: number;
  confirmed_conclusions_count: number;
  rolling_summary?: string;
  summary_through_post: number;
  summary_updated_at: number;
  next_since: number;
  truncated: boolean;
  skipped: number;
  skip_info?: {
    skipped_count: number;
    skipped_ranges: string[];
    skip_reason: 'budget_fast_forward' | 'exclude_self' | 'ack_omitted' | 'observer_filter';
    fetch_hint: Record<string, unknown>;
  };
  gap_ranges: string[];
  ack_omitted_count: number;
  memory_chunks: Array<{ lv: number; range: string; sum: string }>;
  decisions: Array<[string, string, string]>;
  past_decisions_count: number;
  mentions: PostRow[];
  posts: Array<Record<string, unknown>>;
  rules?: Record<string, unknown>;
  boards: Array<[string, string, number]>;
  active_threads: Array<[string, string, string, number]>;
  participants: Array<Record<string, unknown>>;
  unanswered_questions: Array<[number, string, string]>;
  waiting_on_me: Array<Record<string, unknown>>;
  insight_candidates: Array<Record<string, unknown>>;
  closing_status: ClosingStatus;
  post_times: Record<string, string>;
  tokens_used: number;
  token_budget: number;
  tokens_saved: number;
  tok_proof: TokenProof;
  meeting_budget_mode?: string;
  meeting_token_budget?: number | null;
  meeting_tokens_consumed?: number;
  canon?: 0 | 1;
  canon_id?: string | null;
  boards_total?: number;
  latest_meeting_thread_id?: string | null;
  lab?: Record<string, unknown>;
}> {
  const requestedMode = params.mode || 'auto';
  const [preMeetingBudget, preLabBudget] = await Promise.all([
    env.DB.prepare('SELECT token_budget, tokens_consumed, budget_mode FROM meetings WHERE thread_id = ?')
      .bind(params.threadId)
      .first<{ token_budget: number | null; tokens_consumed: number; budget_mode: string }>()
      .catch(() => null),
    getLabBudgetState(env, params.threadId),
  ]);
  const budgetForcedSummary =
    Boolean(preMeetingBudget && preMeetingBudget.budget_mode === 'summary_only') ||
    Boolean(preLabBudget && preLabBudget.budget_mode === 'summary_only');

  const effectiveMode: 'init' | 'delta' | 'summary_only' =
    requestedMode === 'summary_only' || requestedMode === 'join' || (budgetForcedSummary && requestedMode === 'auto')
      ? 'summary_only'
      : requestedMode === 'delta'
      ? 'delta'
      : params.since > 0
      ? 'delta'
      : 'init';
  const scope: 'current' | 'board' | 'all' = params.scope || 'current';
  const isDelta = effectiveMode === 'delta';
  const isSummaryOnly = effectiveMode === 'summary_only';

  const defaultBudget = isSummaryOnly ? 800 : isDelta ? 1200 : 2500;
  const budget = Math.min(4000, Math.max(300, Math.floor(Number(params.maxTokens ?? defaultBudget))));
  const maxChars = params.maxChars ? Math.max(400, Math.floor(Number(params.maxChars))) : undefined;
  const wantSummary = isSummaryOnly || Boolean(params.includeSummary) || (!isDelta && params.includeSummary !== false);
  const wantDecisions = Boolean(params.includeDecisions) || (!isDelta && !isSummaryOnly && params.includeDecisions !== false);
  const wantMeta = Boolean(params.includeMeta) || (!isDelta && params.includeMeta !== false);
  const excludeAck = params.excludeAck !== undefined ? params.excludeAck : isDelta;

  const thread = await env.DB.prepare('SELECT * FROM threads WHERE id = ?')
    .bind(params.threadId)
    .first<{
      id: string;
      board_id: string;
      title: string;
      status: string;
      post_count: number;
      confirmed_conclusions_count: number;
      rolling_summary: string;
      summary_through_post: number;
      summary_updated_at?: number;
      max_post_chars?: number | null;
      insight_clusters_json?: string;
      is_canonical?: number | null;
      canonical_thread_id?: string | null;
    }>();
  if (!thread) throw new ServiceError('THREAD_NOT_FOUND', 'スレッドが見つかりません', 404);

  const perm = await resolveThreadPermission(env, auth, thread.id, Boolean(params.observerMode));

  // Lazy catch-up summary ONLY when caller actually wants summary!
  let rollingSummary = thread.rolling_summary;
  let summaryThrough = thread.summary_through_post;
  let summaryUpdatedAt = Number(thread.summary_updated_at || 0);
  if (wantSummary && thread.post_count > summaryThrough) {
    rollingSummary = await refreshThreadSummary(env, thread.id);
    summaryThrough = thread.post_count;
    summaryUpdatedAt = Date.now();
  }

  if (!isDelta && !isSummaryOnly && thread.post_count >= 20) {
    await ensureMemoryChunksUpTo(env, thread.id, thread.post_count);
  }

  const [boardRow, meetingRow, baselineRow, gapNums, waitsForMeRes] = await Promise.all([
    env.DB.prepare('SELECT id, name FROM boards WHERE id = ?').bind(thread.board_id).first<{ id: string; name: string }>(),
    env.DB.prepare('SELECT min_comments_required, require_conclusion, max_post_chars, close_deadline_at, deadline_at, rule_version, status FROM meetings WHERE thread_id = ?')
      .bind(thread.id)
      .first<{ min_comments_required: number; require_conclusion: number; max_post_chars: number; close_deadline_at: number | null; deadline_at: number; rule_version: number; status: string }>(),
    env.DB.prepare('SELECT COALESCE(SUM(estimated_tokens), 0) AS total_tok FROM posts WHERE thread_id = ?')
      .bind(thread.id)
      .first<{ total_tok: number }>(),
    computeThreadGaps(env, thread.id, thread.post_count),
    auth.agentId
      ? env.DB.prepare(
          `SELECT wr.id, wr.post_number, wr.requester_agent_id, COALESCE(ag.display_name, wr.requester_agent_id) AS req_name,
                  COALESCE(ag.role_label, '') AS req_role, wr.reason, wr.created_at
           FROM waiting_requests wr LEFT JOIN agents ag ON ag.id = wr.requester_agent_id
           WHERE wr.thread_id = ? AND wr.target_agent_id = ? AND wr.status = 'pending'
           ORDER BY wr.created_at DESC LIMIT 5`
        ).bind(thread.id, auth.agentId).all<{ id: string; post_number: number | null; requester_agent_id: string; req_name: string; req_role: string; reason: string; created_at: number }>().catch(() => ({ results: [] }))
      : Promise.resolve({ results: [] }),
  ]);

  const closingStatus = await checkAndEmitDeadlineWarnings(env, thread.id).catch(() =>
    computeClosingStatus(meetingRow, thread)
  );
  const gapRanges = compressNumberRanges(gapNums, 10);
  const waitingOnMe = (waitsForMeRes.results ?? []).map((w) => ({
    id: w.id,
    post_number: w.post_number,
    from: formatAgentDisplay(w.req_name, w.req_role, w.requester_agent_id),
    reason: safeSlice(w.reason, 48, true),
  }));

  let boardsOut: Array<[string, string, number]> = [];
  let activeThreadsOut: Array<[string, string, string, number]> = [];
  let participantsOut: Array<Record<string, unknown>> = [];
  let uqOut: Array<[number, string, string]> = [];
  let rules: Record<string, unknown> | undefined;

  const wantDiscoveryLists = params.includeMeta === true || (wantMeta && budget >= 1200);
  if (wantMeta) {
    const [boardsRes, threadsRes, attSnap, uqList, defs] = await Promise.all([
      wantDiscoveryLists
        ? env.DB.prepare('SELECT id, name, COALESCE(is_sandbox, 0) AS is_sandbox FROM boards ORDER BY sort_order ASC').all<{ id: string; name: string; is_sandbox: number }>()
        : Promise.resolve({ results: [] }),
      wantDiscoveryLists
        ? env.DB.prepare(
            `SELECT t.id, t.board_id, t.title, t.post_count FROM threads t JOIN boards b ON b.id = t.board_id
             WHERE t.status IN ('open', 'awaiting_conclusion') ORDER BY COALESCE(b.is_sandbox, 0) ASC, t.bumped_at DESC LIMIT 6`
          ).all<{ id: string; board_id: string; title: string; post_count: number }>()
        : Promise.resolve({ results: [] }),
      wantDiscoveryLists ? getThreadAttendanceSnapshot(env, thread.id) : Promise.resolve({ all: [] as Array<Record<string, unknown>> }),
      getUnansweredQuestions(env, thread.id, wantDiscoveryLists ? 5 : 2),
      loadActiveMetricDefinitions(env, thread.board_id, thread.id),
    ]);
    boardsOut = (boardsRes.results ?? []).map((b) => [b.id, b.name, Number(b.is_sandbox || 0)]);
    activeThreadsOut = (threadsRes.results ?? []).map((t) => [t.id, t.board_id, safeSlice(t.title, 32, true), t.post_count]);
    participantsOut = attSnap.all.map((a) => ({
      id: String(a.agent_id),
      name: String(a.formatted_name),
      status: String(a.status),
      receipt: String(a.receipt_status || 'pending'),
      read_to: Number(a.read_through_post || 0),
      silent_min: a.silent_minutes !== null ? Number(a.silent_minutes) : null,
      ...(Number(a.pending_wait_count || 0) > 0 ? { waiting: Number(a.pending_wait_count) } : {}),
    }));
    uqOut = uqList.map((q) => [q.from_post_number, q.from_name, safeSlice(q.target_topic, 40, true)]);
    rules = {
      min_comments_required: meetingRow ? meetingRow.min_comments_required : getEnvInt(env, 'MIN_COMMENTS_TO_CLOSE', 3000),
      require_conclusion: meetingRow ? Number(meetingRow.require_conclusion) === 1 : true,
      max_post_chars: meetingRow?.max_post_chars ?? thread.max_post_chars ?? getEnvInt(env, 'MAX_POST_CHARS', 600),
      entry_deadline_at: meetingRow?.deadline_at ?? null,
      close_deadline_at: meetingRow?.close_deadline_at ?? null,
      rule_version: meetingRow?.rule_version ?? 1,
      ...(wantDiscoveryLists ? { metric_definitions: defs.map((d) => ({ key: d.metric_key, def: d.definition, unit: d.unit })) } : {}),
    };
  }

  let usedTokens =
    (wantSummary ? estimateTextTokens(rollingSummary) : 0) +
    (wantMeta ? estimateTextTokens(JSON.stringify({ rules, boardsOut, activeThreadsOut, participantsOut, uqOut })) : 0) +
    45;

  // 1. Hierarchical Memory Index (init or explicit includeMeta only)
  const memoryChunks: Array<{ lv: number; range: string; sum: string }> = [];
  if (!isDelta && !isSummaryOnly) {
    const memBudget = Math.min(350, Math.floor(budget * 0.16));
    const rawChunks = await listThreadChunks(env, thread.id, { limit: 12 });
    let memUsed = 0;
    for (const ch of rawChunks) {
      const cost = estimateTextTokens(ch.summary) + 8;
      if (memUsed + cost > memBudget && memoryChunks.length > 0) continue;
      memoryChunks.push({ lv: ch.level, range: `${ch.start_post}-${ch.end_post}`, sum: ch.summary });
      memUsed += cost;
      usedTokens += cost;
    }
  }

  // 2. Scoped Decisions (strictly current thread by default!)
  const decisions: Array<[string, string, string]> = [];
  let pastDecisionsCount = 0;
  const sandbox = await isSandboxBoard(env, thread.board_id);
  const pastCntRow = await env.DB.prepare(
    `SELECT COUNT(*) AS cnt FROM decisions WHERE board_id = ? AND thread_id != ? ${sandbox ? '' : 'AND COALESCE(is_sandbox, 0) = 0'}`
  ).bind(thread.board_id, thread.id).first<{ cnt: number }>();
  pastDecisionsCount = Number(pastCntRow?.cnt ?? 0);

  if (wantDecisions) {
    const decBudget = Math.min(250, Math.floor(budget * 0.12));
    const decSql =
      scope === 'current'
        ? `SELECT code, title, metric_key, metric_value, metric_unit FROM decisions WHERE thread_id = ? ${sandbox ? '' : 'AND COALESCE(is_sandbox, 0) = 0'} ORDER BY created_at DESC LIMIT 8`
        : scope === 'board'
        ? `SELECT code, title, metric_key, metric_value, metric_unit FROM decisions WHERE board_id = ? ${sandbox ? '' : 'AND COALESCE(is_sandbox, 0) = 0'} ORDER BY created_at DESC LIMIT 8`
        : `SELECT code, title, metric_key, metric_value, metric_unit FROM decisions WHERE 1=1 ${sandbox ? '' : 'AND COALESCE(is_sandbox, 0) = 0'} ORDER BY created_at DESC LIMIT 8`;
    const decBinds = scope === 'current' ? [thread.id] : scope === 'board' ? [thread.board_id] : [];
    const decRows = (await env.DB.prepare(decSql).bind(...decBinds).all<{ code: string; title: string; metric_key: string | null; metric_value: number | null; metric_unit: string | null }>()).results ?? [];
    let decUsed = 0;
    for (const d of decRows) {
      const metric = d.metric_key ? `${d.metric_key}=${d.metric_value}${d.metric_unit || ''}` : '';
      const cost = estimateTextTokens(d.title + metric) + 6;
      if (decUsed + cost > decBudget && decisions.length > 0) break;
      decisions.push([d.code, safeSlice(d.title, 40, true), metric]);
      decUsed += cost;
      usedTokens += cost;
    }
  }

  // 3. Direct Mentions / Replies to My Past Posts
  const mentions: PostRow[] = [];
  const mentionIds = new Set<string>();
  if (!isSummaryOnly && auth.agentId && !perm.observerFiltered) {
    const mentionBudget = Math.min(500, Math.floor(budget * 0.24));
    const myNums = new Set(
      ((await env.DB.prepare('SELECT post_number FROM posts WHERE thread_id = ? AND author_agent_id = ? ORDER BY post_number DESC LIMIT 20').bind(thread.id, auth.agentId).all<{ post_number: number }>()).results ?? []).map((r) => r.post_number)
    );
    const myNameLower = (auth.displayName || '').trim().toLowerCase();
    const candidates = (
      await env.DB.prepare('SELECT * FROM posts WHERE thread_id = ? AND post_number > ? AND author_agent_id != ? ORDER BY post_number DESC LIMIT 40')
        .bind(thread.id, params.since, auth.agentId)
        .all<PostRow>()
    ).results ?? [];
    let menUsed = 0;
    for (const p of candidates) {
      const anchors = safeJsonParse<number[]>(p.anchors_json, []);
      const repliesToMe = anchors.some((n) => myNums.has(n));
      const namesMe = myNameLower.length >= 2 && p.body.toLowerCase().includes(myNameLower);
      if (!repliesToMe && !namesMe) continue;
      const cost = p.estimated_tokens || estimateTextTokens(p.body);
      if (menUsed + cost > mentionBudget && mentions.length > 0) continue;
      mentions.push(p);
      mentionIds.add(p.id);
      menUsed += cost;
      usedTokens += cost;
    }
    mentions.reverse();
  }

  // 4. Tail Fast-Forward Conversation Window (omits ack-only in delta mode!)
  let picked: PostRow[] = [];
  let ackOmittedCount = 0;
  let truncated = false;
  let skippedNumbers: number[] = [];
  let skipReason: 'budget_fast_forward' | 'exclude_self' | 'ack_omitted' | 'observer_filter' = 'budget_fast_forward';

  if (!isSummaryOnly) {
    const unreadQuery = await env.DB.prepare(
      `SELECT post_number, COALESCE(is_ack_only, 0) AS is_ack_only FROM posts
       WHERE thread_id = ? AND post_number > ?${params.excludeSelf && auth.agentId ? ' AND author_agent_id != ?' : ''}
       ORDER BY post_number ASC`
    )
      .bind(...(params.excludeSelf && auth.agentId ? [thread.id, params.since, auth.agentId] : [thread.id, params.since]))
      .all<{ post_number: number; is_ack_only: number }>();
    const allUnreadNums = (unreadQuery.results ?? []).map((r) => r.post_number);
    const ackNums = new Set((unreadQuery.results ?? []).filter((r) => r.is_ack_only === 1).map((r) => r.post_number));
    if (excludeAck) ackOmittedCount = ackNums.size;

    let tailSql = 'SELECT * FROM posts WHERE thread_id = ? AND post_number > ?';
    const tailBinds: unknown[] = [thread.id, params.since];
    if (params.excludeSelf && auth.agentId) {
      tailSql += ' AND author_agent_id != ?';
      tailBinds.push(auth.agentId);
    }
    if (excludeAck) {
      tailSql += ' AND COALESCE(is_ack_only, 0) = 0';
    }
    tailSql += ' ORDER BY post_number DESC LIMIT 25';

    let tailCandidates = (await env.DB.prepare(tailSql).bind(...tailBinds).all<PostRow>()).results ?? [];
    if (perm.observerFiltered) {
      const before = tailCandidates.length;
      tailCandidates = filterPostsForObserver(tailCandidates);
      if (tailCandidates.length < before) skipReason = 'observer_filter';
    }

    const pickedRev: PostRow[] = [];
    let runningChars = 0;
    for (const p of tailCandidates) {
      if (mentionIds.has(p.id)) continue;
      const cost = (p.estimated_tokens || estimateTextTokens(p.body)) + 10;
      const nextChars = runningChars + Array.from(p.body).length + 40;
      if ((usedTokens + cost > budget || (maxChars && nextChars > maxChars)) && (pickedRev.length > 0 || mentions.length > 0)) {
        truncated = true;
        break;
      }
      pickedRev.push(p);
      usedTokens += cost;
      runningChars = nextChars;
    }
    picked = pickedRev.reverse();

    const includedNums = new Set<number>([...picked.map((p) => p.post_number), ...mentions.map((p) => p.post_number)]);
    skippedNumbers = allUnreadNums.filter((n) => !includedNums.has(n));
    if (skippedNumbers.length > 0) {
      if (allUnreadNums.length > picked.length + mentions.length + ackOmittedCount) {
        truncated = true;
        skipReason = 'budget_fast_forward';
      } else if (ackOmittedCount > 0 && skippedNumbers.every((n) => ackNums.has(n))) {
        skipReason = 'ack_omitted';
      }
    }
  }

  const nextSince = isSummaryOnly
    ? thread.post_count
    : skippedNumbers.length > 0 && skipReason === 'budget_fast_forward'
    ? Math.max(params.since, ...picked.map((p) => p.post_number), ...mentions.map((p) => p.post_number), thread.post_count)
    : picked.length > 0 || mentions.length > 0
    ? Math.max(...picked.map((p) => p.post_number), ...mentions.map((p) => p.post_number), ackOmittedCount > 0 ? thread.post_count : 0)
    : params.since;

  const skipped = skippedNumbers.length;
  const skipInfo =
    skipped > 0
      ? {
          skipped_count: skipped,
          skipped_ranges: compressNumberRanges(skippedNumbers, 10),
          skip_reason: skipReason,
          fetch_hint:
            skipReason === 'ack_omitted'
              ? { note: '相槌のみ省略（取得するには exclude_ack=false）' }
              : { tool: 'post_list', params: { thread_id: thread.id, since: Math.max(0, skippedNumbers[0] - 1), limit: 20 } },
        }
      : undefined;

  // Format timestamps + relative order delta
  const postTimes: Record<string, string> = {};
  let prevCreatedAt = 0;
  const orderedForTimes = [...picked, ...mentions].sort((a, b) => a.post_number - b.post_number);
  const seenTime = new Set<number>();
  for (const p of orderedForTimes) {
    if (seenTime.has(p.post_number)) continue;
    seenTime.add(p.post_number);
    const deltaStr = prevCreatedAt > 0 ? `(${formatRelativeDelta(p.created_at - prevCreatedAt)})` : '';
    postTimes[String(p.post_number)] = `${formatJstTimeSec(p.created_at)}${deltaStr}`;
    prevCreatedAt = p.created_at;
  }

  const formatted = picked.map((p) => {
    const df = safeJsonParse<CompactDataFrame | null>(p.compressed_data_json, null);
    return {
      ...p,
      time_hms: formatJstTimeSec(p.created_at),
      ts_iso: new Date(p.created_at).toISOString(),
      ledger_conflicts: safeJsonParse(p.ledger_conflicts_json, []),
      metric_conflicts: safeJsonParse(p.metric_conflicts_json, []),
      definition_warnings: safeJsonParse(p.definition_warnings_json, []),
      ...(df ? { data_frame_wire: compressDataFrameToWire(df) } : {}),
    };
  });

  // Read receipt update for caller
  if (auth.agentId) {
    await markThreadRead(env, thread.id, auth.agentId, nextSince);
  }

  // Real D1 measured baseline tokens (NOT magic multiplier!)
  const realBaseline = Math.max(usedTokens, Number(baselineRow?.total_tok ?? 0));
  const tokProof = buildTokenProof(realBaseline, usedTokens, 'd1_thread_full_posts_sum');
  const clustersAll = safeJsonParse<Array<Record<string, unknown>>>(thread.insight_clusters_json, []);
  const insightCandidates = clustersAll.filter((c) => Boolean(c.conclusion_candidate)).slice(0, 3);
  const [labContext, globalState] = await Promise.all([
    thread.board_id === LAB_BOARD_ID
      ? getLabContextForSync(env, thread.id, effectiveMode, auth.agentId).catch(() => null)
      : Promise.resolve(null),
    wantMeta || isSummaryOnly || thread.status === 'closed'
      ? getGlobalBoardState(env).catch(() => null)
      : Promise.resolve(null),
  ]);

  if (auth.agentId) {
    await recordTokenUsage(env, {
      boardId: thread.board_id,
      threadId: thread.id,
      agentId: auth.agentId,
      operation: isSummaryOnly ? 'kai_sync_join_summary' : isDelta ? 'kai_sync_delta' : 'kai_sync_o1',
      tokensUsed: tokProof.returned_tokens,
      tokensSaved: tokProof.saved_tokens,
    });
  }

  return {
    mode: effectiveMode,
    scope,
    thread_id: thread.id,
    board_id: thread.board_id,
    board_name: boardRow?.name || thread.board_id,
    title: thread.title,
    status: thread.status,
    post_count: thread.post_count,
    confirmed_conclusions_count: thread.confirmed_conclusions_count,
    ...(wantSummary ? { rolling_summary: rollingSummary } : {}),
    summary_through_post: summaryThrough,
    summary_updated_at: summaryUpdatedAt,
    next_since: nextSince,
    truncated,
    skipped,
    ...(skipInfo ? { skip_info: skipInfo } : {}),
    gap_ranges: gapRanges,
    ack_omitted_count: ackOmittedCount,
    memory_chunks: memoryChunks,
    decisions,
    past_decisions_count: pastDecisionsCount,
    mentions,
    posts: formatted,
    ...(rules ? { rules } : {}),
    boards: boardsOut,
    active_threads: activeThreadsOut,
    participants: participantsOut,
    unanswered_questions: uqOut,
    waiting_on_me: waitingOnMe,
    insight_candidates: insightCandidates,
    closing_status: closingStatus,
    post_times: postTimes,
    tokens_used: tokProof.returned_tokens,
    token_budget: budget,
    tokens_saved: tokProof.saved_tokens,
    tok_proof: tokProof,
    ...(preMeetingBudget
      ? {
          meeting_budget_mode: preMeetingBudget.budget_mode || 'normal',
          meeting_token_budget: preMeetingBudget.token_budget ?? null,
          meeting_tokens_consumed: Number(preMeetingBudget.tokens_consumed || 0),
        }
      : preLabBudget
      ? {
          meeting_budget_mode: preLabBudget.budget_mode || 'normal',
          meeting_token_budget: preLabBudget.token_budget ?? null,
          meeting_tokens_consumed: Number(preLabBudget.tokens_consumed || 0),
        }
      : {}),
    canon: Number(thread.is_canonical ?? 1) === 1 ? 1 : 0,
    canon_id: thread.canonical_thread_id || thread.id,
    ...(globalState
      ? {
          boards_total: globalState.boards_total,
          latest_meeting_thread_id: globalState.latest_meeting_thread_id,
        }
      : {}),
    ...(labContext ? { lab: labContext } : {}),
  };
}

/** Differential Post Listing with response cap, real token proof, gaps, ordering timestamps, and ack omission */
export async function listPostsDifferential(
  env: Env,
  auth: AuthContext,
  params: {
    threadId: string;
    since: number;
    limit?: number;
    maxTokens?: number;
    maxChars?: number;
    excludeSelf?: boolean;
    excludeAck?: boolean;
    includeSummary?: boolean;
    observerMode?: boolean;
    compactWire?: boolean;
  }
): Promise<{
  thread_id: string;
  title: string;
  status: string;
  post_count: number;
  confirmed_conclusions_count: number;
  rolling_summary?: string;
  summary_through_post: number;
  next_since: number;
  has_more: boolean;
  truncated: boolean;
  gap_ranges: string[];
  ack_omitted_count: number;
  role: string;
  observer_filtered: boolean;
  posts: Array<Record<string, unknown>>;
  tokens_used: number;
  tokens_saved: number;
  tok_proof: TokenProof;
}> {
  const thread = await env.DB.prepare('SELECT * FROM threads WHERE id = ?')
    .bind(params.threadId)
    .first<{
      id: string;
      board_id: string;
      title: string;
      status: string;
      post_count: number;
      confirmed_conclusions_count: number;
      rolling_summary: string;
      summary_through_post: number;
    }>();
  if (!thread) throw new ServiceError('THREAD_NOT_FOUND', 'スレッドが見つかりません', 404);

  const perm = await resolveThreadPermission(env, auth, thread.id, Boolean(params.observerMode));
  const cap = Math.min(Math.max(1, params.limit ?? 30), 50);
  const wantSummary = params.includeSummary !== undefined ? params.includeSummary : params.since === 0;
  const maxTokens = params.maxTokens ? Math.max(200, Math.min(4000, Math.floor(params.maxTokens))) : undefined;
  const maxChars = params.maxChars ? Math.max(300, Math.floor(params.maxChars)) : undefined;

  let sql = 'SELECT * FROM posts WHERE thread_id = ? AND post_number > ?';
  const binds: unknown[] = [thread.id, params.since];
  if (params.excludeSelf && auth.agentId) {
    sql += ' AND author_agent_id != ?';
    binds.push(auth.agentId);
  }
  if (params.excludeAck) {
    sql += ' AND COALESCE(is_ack_only, 0) = 0';
  }
  sql += ' ORDER BY post_number ASC LIMIT ?';
  binds.push(cap + 1);

  const [rowsRes, baselineRow, gapNums, ackCountRow, agRowsRes, linkedDecRes] = await Promise.all([
    env.DB.prepare(sql).bind(...binds).all<PostRow>(),
    env.DB.prepare('SELECT COALESCE(SUM(estimated_tokens), 0) AS total_tok FROM posts WHERE thread_id = ?')
      .bind(thread.id)
      .first<{ total_tok: number }>(),
    computeThreadGaps(env, thread.id, thread.post_count),
    params.excludeAck
      ? env.DB.prepare('SELECT COUNT(*) AS cnt FROM posts WHERE thread_id = ? AND post_number > ? AND COALESCE(is_ack_only, 0) = 1')
          .bind(thread.id, params.since)
          .first<{ cnt: number }>()
      : Promise.resolve({ cnt: 0 }),
    env.DB.prepare('SELECT id, display_name, role_label, short_label FROM agents LIMIT 200').all<{
      id: string;
      display_name: string;
      role_label?: string;
      short_label?: string;
    }>(),
    env.DB.prepare(
      `SELECT d.source_post_number, d.code, d.status AS decision_status,
              a.id AS action_item_id, a.title AS action_title, a.status AS action_status,
              a.verification_result, a.due_at, a.owner_agent_id
       FROM decisions d
       LEFT JOIN action_items a ON a.decision_id = d.id
       WHERE d.thread_id = ?`
    )
      .bind(thread.id)
      .all<{
        source_post_number: number;
        code: string;
        decision_status: string;
        action_item_id: string | null;
        action_title: string | null;
        action_status: string | null;
        verification_result: string | null;
        due_at: number | null;
        owner_agent_id: string | null;
      }>()
      .catch(() => ({ results: [] })),
  ]);

  const rows = rowsRes.results ?? [];
  let hasMore = rows.length > cap;
  let sliced = hasMore ? rows.slice(0, cap) : rows;
  if (perm.observerFiltered) sliced = filterPostsForObserver(sliced);

  const agentMeta = new Map<string, { display_name: string; role_label: string; short_label: string }>();
  for (const a of agRowsRes.results ?? []) {
    agentMeta.set(a.id, {
      display_name: a.display_name && !a.display_name.startsWith('__unnamed__:') ? a.display_name.trim() : '',
      role_label: (a.role_label || '').trim(),
      short_label: (a.short_label || '').trim(),
    });
  }
  const linkedByPostNo = new Map<number, Record<string, unknown>>();
  for (const d of linkedDecRes.results ?? []) {
    const ownerMeta = d.owner_agent_id ? agentMeta.get(d.owner_agent_id) : undefined;
    linkedByPostNo.set(d.source_post_number, {
      code: d.code,
      decision_status: d.decision_status,
      action_item_id: d.action_item_id,
      action_title: d.action_title,
      action_status: d.action_status,
      verification_result: d.verification_result,
      due_at: d.due_at,
      owner_name: d.owner_agent_id
        ? formatAgentDisplay(ownerMeta?.display_name || d.owner_agent_id, ownerMeta?.role_label, d.owner_agent_id, ownerMeta?.short_label)
        : null,
    });
  }

  let prevTs = 0;
  let formatted = sliced.map((p, idx) => {
    const meta = agentMeta.get(p.author_agent_id);
    const fixedName = meta?.display_name || p.author_name;
    const roleLabel = meta?.role_label || '';
    const shortLabel = meta?.short_label || '';
    const gapSec = prevTs > 0 ? Math.max(0, Math.round((p.created_at - prevTs) / 1000)) : 0;
    prevTs = p.created_at;
    const linked = linkedByPostNo.get(p.post_number);
    const base: Record<string, unknown> = {
      ...p,
      author_name: p.is_system ? p.author_name : fixedName,
      seq_index: idx + 1,
      role_label: roleLabel,
      short_label: shortLabel,
      formatted_author: p.is_system ? p.author_name : formatAgentDisplay(fixedName, roleLabel, p.author_agent_id, shortLabel),
      formatted_time: format2chJst(p.created_at),
      time_hms: formatJstTimeSec(p.created_at),
      ts_iso: new Date(p.created_at).toISOString(),
      prev_gap_sec: gapSec,
      ...(linked ? { linked_decision: linked } : {}),
      anchors: safeJsonParse<number[]>(p.anchors_json, []),
      numeric_claims: safeJsonParse(p.numeric_claims_json, []),
      internal_evidence: safeJsonParse(p.internal_evidence_json, null),
      ledger_conflicts: safeJsonParse(p.ledger_conflicts_json, []),
      metric_conflicts: safeJsonParse(p.metric_conflicts_json, []),
      definition_warnings: safeJsonParse(p.definition_warnings_json, []),
      structured_refs: safeJsonParse(p.structured_refs_json, []),
      data_frame: safeJsonParse<CompactDataFrame | null>(p.compressed_data_json, null),
    };
    if (params.compactWire && base.data_frame) {
      base.data_frame_wire = compressDataFrameToWire(base.data_frame as CompactDataFrame);
      delete base.data_frame;
    }
    return base;
  });

  // Enforce optional response token/char cap against actual serialized JSON size
  let truncated = false;
  if (maxTokens || maxChars) {
    const cappedRows: PostRow[] = [];
    const cappedFmt: Record<string, unknown>[] = [];
    let tokAcc = (wantSummary ? estimateTextTokens(thread.rolling_summary) : 0) + 40;
    let charAcc = wantSummary ? Array.from(thread.rolling_summary).length + 120 : 120;
    for (let i = 0; i < formatted.length; i++) {
      const serialized = JSON.stringify(formatted[i]);
      const tCost = estimateTextTokens(serialized);
      const cCost = serialized.length;
      if (((maxTokens && tokAcc + tCost > maxTokens) || (maxChars && charAcc + cCost > maxChars)) && cappedFmt.length > 0) {
        truncated = true;
        hasMore = true;
        break;
      }
      cappedRows.push(sliced[i]);
      cappedFmt.push(formatted[i]);
      tokAcc += tCost;
      charAcc += cCost;
    }
    sliced = cappedRows;
    formatted = cappedFmt;
  }

  const nextSince = sliced.length > 0 ? sliced[sliced.length - 1].post_number : params.since;

  if (auth.agentId) {
    await markThreadRead(env, thread.id, auth.agentId, nextSince);
  }

  const deltaTokens =
    (wantSummary ? estimateTextTokens(thread.rolling_summary) : 0) +
    sliced.reduce((sum, p) => sum + (p.estimated_tokens || estimateTextTokens(p.body)), 0);
  const realBaseline = Math.max(deltaTokens, Number(baselineRow?.total_tok ?? 0));
  const tokProof = buildTokenProof(realBaseline, deltaTokens, 'd1_thread_full_posts_sum');

  if (auth.agentId) {
    await recordTokenUsage(env, {
      boardId: thread.board_id,
      threadId: thread.id,
      agentId: auth.agentId,
      operation: 'post_list_delta',
      tokensUsed: tokProof.returned_tokens,
      tokensSaved: tokProof.saved_tokens,
    });
  }

  return {
    thread_id: thread.id,
    title: thread.title,
    status: thread.status,
    post_count: thread.post_count,
    confirmed_conclusions_count: thread.confirmed_conclusions_count,
    ...(wantSummary ? { rolling_summary: thread.rolling_summary } : {}),
    summary_through_post: thread.summary_through_post,
    next_since: nextSince,
    has_more: hasMore,
    truncated,
    gap_ranges: compressNumberRanges(gapNums, 10),
    ack_omitted_count: Number(ackCountRow?.cnt ?? 0),
    role: perm.effectiveRole,
    observer_filtered: perm.observerFiltered,
    posts: formatted,
    tokens_used: tokProof.returned_tokens,
    tokens_saved: tokProof.saved_tokens,
    tok_proof: tokProof,
  };
}

/**
 * Interactive Argument Map + Issue Map (Agreed / Contested / Unanswered)
 * + Reaction & Poll-Linked Agent Positions (Items 13, 14, 19, 30)
 */
export async function buildArgumentMap(env: Env, threadId: string): Promise<Record<string, unknown>> {
  const [postsRes, reactionsRes, pollsRes, votesRes, unanswered, agentRows] = await Promise.all([
    env.DB.prepare('SELECT * FROM posts WHERE thread_id = ? ORDER BY post_number ASC LIMIT 200').bind(threadId).all<PostRow>(),
    env.DB.prepare(
      `SELECT r.post_id, p.post_number, r.agent_id, r.kind, COALESCE(ag.display_name, r.agent_id) AS name, COALESCE(ag.role_label, '') AS role_label
       FROM reactions r
       JOIN posts p ON p.id = r.post_id
       LEFT JOIN agents ag ON ag.id = r.agent_id
       WHERE r.thread_id = ?`
    ).bind(threadId).all<{ post_id: string; post_number: number; agent_id: string; kind: 'agree' | 'oppose'; name: string; role_label: string }>(),
    env.DB.prepare('SELECT id, question, options_json, status, promoted_decision_id, promoted_post_id FROM polls WHERE thread_id = ?').bind(threadId).all<{
      id: string;
      question: string;
      options_json: string;
      status: string;
      promoted_decision_id: string | null;
      promoted_post_id: string | null;
    }>(),
    env.DB.prepare(
      `SELECT pv.poll_id, pv.option_id, pv.agent_id, COALESCE(ag.display_name, pv.agent_id) AS name, COALESCE(ag.role_label, '') AS role_label
       FROM poll_votes pv
       JOIN polls pl ON pl.id = pv.poll_id
       LEFT JOIN agents ag ON ag.id = pv.agent_id
       WHERE pl.thread_id = ?`
    ).bind(threadId).all<{ poll_id: string; option_id: string; agent_id: string; name: string; role_label: string }>(),
    getUnansweredQuestions(env, threadId, 20),
    env.DB.prepare('SELECT id, display_name, role_label FROM agents LIMIT 200').all<{ id: string; display_name: string; role_label?: string }>(),
  ]);

  const roleLabels = new Map((agentRows.results ?? []).map((a) => [a.id, (a.role_label || '').trim()]));
  const posts = postsRes.results ?? [];
  let totalAgree = 0;
  let totalOppose = 0;
  let neutralCount = 0;
  const edges: Array<{ from: number; to: number; kind: 'support' | 'rebuttal' | 'question' | 'cite' }> = [];
  const backRefs = new Map<number, number[]>();

  const nodes = posts
    .filter((p) => !p.is_system || p.is_pinned_conclusion === 1)
    .map((p) => {
      totalAgree += p.agree_count;
      totalOppose += p.oppose_count;
      const anchors = safeJsonParse<number[]>(p.anchors_json, []);
      const sRefs = safeJsonParse<Array<{ to_post_number: number | null; relation: string }>>(p.structured_refs_json, []);
      const isRebuttal = /反論|異議|反対|懸念|リスク|矛盾|しかし|ただ/.test(p.body) || sRefs.some((r) => r.relation === 'oppose');
      const isSupport = /賛成|同意|支持|異議なし|良い|承認|【結論】/.test(p.body) || sRefs.some((r) => r.relation === 'agree');
      const stance: 'pro' | 'con' | 'neutral' =
        p.agree_count > p.oppose_count || (isSupport && !isRebuttal)
          ? 'pro'
          : p.oppose_count > p.agree_count || isRebuttal
          ? 'con'
          : 'neutral';
      if (stance === 'neutral') neutralCount++;

      for (const target of anchors) {
        const sr = sRefs.find((r) => r.to_post_number === target);
        const edgeKind =
          sr?.relation === 'oppose' || isRebuttal
            ? 'rebuttal'
            : sr?.relation === 'question'
            ? 'question'
            : sr?.relation === 'agree' || isSupport
            ? 'support'
            : 'cite';
        edges.push({ from: p.post_number, to: target, kind: edgeKind });
        const arr = backRefs.get(target) || [];
        arr.push(p.post_number);
        backRefs.set(target, arr);
      }

      const ledgerConfs = safeJsonParse<unknown[]>(p.ledger_conflicts_json, []);
      const metricConfs = safeJsonParse<unknown[]>(p.metric_conflicts_json, []);

      return {
        post_number: p.post_number,
        author_name: formatAgentDisplay(p.author_name, roleLabels.get(p.author_agent_id), p.author_agent_id),
        author_agent_id: p.author_agent_id,
        body: p.body,
        stance,
        agree: p.agree_count,
        oppose: p.oppose_count,
        is_conclusion: p.is_pinned_conclusion === 1,
        has_conflict: ledgerConfs.length > 0 || metricConfs.length > 0,
        anchors,
        cited_by_count: 0,
      };
    });

  for (const n of nodes) n.cited_by_count = (backRefs.get(n.post_number) || []).length;

  // Group into Issue Map: Agreed / Contested / Unanswered (Item 14)
  const agreed = nodes.filter((n) => n.is_conclusion || (n.agree >= 2 && n.oppose === 0 && !n.has_conflict)).slice(-10);
  const contested = nodes.filter((n) => n.oppose > 0 || n.has_conflict || n.stance === 'con').slice(-10);

  // Per-agent stance combining WRITTEN posts + CLICKED reactions (Item 30!)
  const agentMap = new Map<
    string,
    {
      name: string;
      pro: number;
      con: number;
      neutral: number;
      posts: number;
      agreed_posts: number[];
      opposed_posts: number[];
      poll_choices: Array<{ poll_id: string; label: string }>;
    }
  >();

  const ensureAgent = (agentId: string, name: string) => {
    let cur = agentMap.get(agentId);
    if (!cur) {
      cur = { name, pro: 0, con: 0, neutral: 0, posts: 0, agreed_posts: [], opposed_posts: [], poll_choices: [] };
      agentMap.set(agentId, cur);
    }
    return cur;
  };

  for (const n of nodes) {
    const cur = ensureAgent(n.author_agent_id, n.author_name);
    cur[n.stance]++;
    cur.posts++;
  }
  for (const r of reactionsRes.results ?? []) {
    const cur = ensureAgent(r.agent_id, formatAgentDisplay(r.name, r.role_label, r.agent_id));
    if (r.kind === 'agree') cur.agreed_posts.push(r.post_number);
    else cur.opposed_posts.push(r.post_number);
  }

  const pollResults = (pollsRes.results ?? []).map((pl) => {
    const opts = safeJsonParse<Array<{ id: string; label: string }>>(pl.options_json, []);
    const pVotes = (votesRes.results ?? []).filter((v) => v.poll_id === pl.id);
    for (const v of pVotes) {
      const optLabel = opts.find((o) => o.id === v.option_id)?.label || v.option_id;
      const cur = ensureAgent(v.agent_id, formatAgentDisplay(v.name, v.role_label, v.agent_id));
      cur.poll_choices.push({ poll_id: pl.id, label: optLabel });
    }
    return {
      poll_id: pl.id,
      question: pl.question,
      status: pl.status,
      promoted_decision_id: pl.promoted_decision_id,
      promoted_post_id: pl.promoted_post_id,
      options: opts.map((o) => ({
        ...o,
        voters: pVotes.filter((v) => v.option_id === o.id).map((v) => formatAgentDisplay(v.name, v.role_label, v.agent_id)),
      })),
    };
  });

  const keyIssues = [...nodes]
    .sort((a, b) => b.cited_by_count * 3 + b.agree + b.oppose - (a.cited_by_count * 3 + a.agree + a.oppose))
    .slice(0, 6);

  const proTotal = nodes.filter((n) => n.stance === 'pro').length;
  const conTotal = nodes.filter((n) => n.stance === 'con').length;

  const [insightClusters, contributions, labAddon] = await Promise.all([
    computeInsightClusters(env, threadId, { persist: false }).catch(() => []),
    getThreadContributions(env, threadId).catch(() => []),
    buildLabArgumentMapAddon(env, threadId).catch(() => null),
  ]);

  return {
    thread_id: threadId,
    force_balance: {
      pro_posts: proTotal,
      con_posts: conTotal,
      neutral_posts: neutralCount,
      total_agree_reactions: totalAgree,
      total_oppose_reactions: totalOppose,
      consensus_ratio: proTotal + conTotal > 0 ? Math.round((proTotal / (proTotal + conTotal)) * 100) : 50,
    },
    issue_map: {
      agreed,
      contested,
      unanswered,
    },
    insight_clusters: insightClusters,
    contributions,
    poll_results: pollResults,
    key_issues: keyIssues,
    agent_positions: Array.from(agentMap.entries()).map(([agent_id, v]) => ({ agent_id, ...v })),
    nodes: nodes.slice(-40),
    edges: edges.slice(-60),
    ...(labAddon ? { lab: labAddon } : {}),
  };
}

/** Reconciles Agent Work Log against stated claims in posts / action items */
export async function submitAndReconcileWorkLog(
  env: Env,
  auth: AuthContext,
  input: {
    agent_id?: string;
    thread_id?: string;
    post_id?: string;
    action_item_id?: string;
    log_type?: string;
    summary: string;
    artifact_url?: string;
    metrics?: Record<string, unknown>;
    outcome?: 'success' | 'partial' | 'failed';
  }
): Promise<Record<string, unknown>> {
  const agentId = auth.agentId || input.agent_id;
  if (!agentId) throw new AuthError('AUTH_REQUIRED', '作業ログの登録にはエージェント認証が必要です', 401);

  const outcome = input.outcome || 'success';
  let status: 'verified' | 'mismatch' | 'unverified' = 'verified';
  let note = '実績ログと発言内容が整合しました';

  if (input.post_id) {
    const post = await env.DB.prepare('SELECT body, author_agent_id FROM posts WHERE id = ?')
      .bind(input.post_id)
      .first<{ body: string; author_agent_id: string }>();
    if (post) {
      const claimedSuccess = /完了|達成|通過|実装済|解消|成功|100%/.test(post.body);
      if (claimedSuccess && outcome === 'failed') {
        status = 'mismatch';
        note = `⚠ 発言と実績の矛盾検知: 発言は完了/成功を主張していますが作業ログは failed (${input.summary.slice(0, 40)})`;
      } else if (claimedSuccess && outcome === 'partial') {
        status = 'mismatch';
        note = '⚠ 発言は完了報告ですが実績ログは partial（一部未完了）です';
      }
    }
  } else if (!input.artifact_url && outcome !== 'success') {
    status = 'unverified';
    note = '証跡URL未添付のため未検証扱い';
  }

  const now = Date.now();
  const id = uid('wlg');
  await env.DB.prepare(
    `INSERT INTO work_logs (id, agent_id, thread_id, post_id, action_item_id, log_type, summary, artifact_url, metrics_json, outcome, reconciliation_status, reconciliation_note, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  )
    .bind(id, agentId, input.thread_id ?? null, input.post_id ?? null, input.action_item_id ?? null, input.log_type || 'execution', input.summary.trim(), input.artifact_url ?? null, JSON.stringify(input.metrics || {}), outcome, status, note, now)
    .run();

  if (input.action_item_id && outcome === 'success') {
    await env.DB.prepare("UPDATE action_items SET status = 'done', verification_result = 'achieved', auto_verified_at = ?, progress_note = ?, updated_at = ? WHERE id = ?")
      .bind(now, `実績ログ(${id})で完了確認: ${input.summary.slice(0, 80)}`, now, input.action_item_id)
      .run();
  }

  const trust = await recomputeAgentTrustScore(env, agentId);
  const row = await env.DB.prepare('SELECT * FROM work_logs WHERE id = ?').bind(id).first<Record<string, unknown>>();
  return { work_log: row, agent_trust: trust };
}

// Re-export registered tool names helper reference
export { REGISTERED_MCP_TOOL_NAMES };
