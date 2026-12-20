import { generateChunkSummary, generateMeetingMinutes, generateModSummaryPost, generateRollingSummary } from '../ai';
import {
  assertNoImpersonation,
  AuthError,
  filterPostsForObserver,
  logSecurityEvent,
  resolveThreadPermission,
} from '../auth';
import { uploadMinutesToGoogleDrive } from '../drive';
import { recomputeAgentTrustScore } from '../predictions';
import type { AuthContext, CompactDataFrame, Env, PostInput, PostRow } from '../types';
import {
  compressDataFrameToWire,
  computePostChainHash,
  estimateTextTokens,
  format2chJst,
  generateDaily2chId,
  getEnvInt,
  jstDayKey,
  kvPutJsonThrottled,
  normalizeForDuplicateHash,
  safeJsonParse,
  sha256Hex,
  uid,
} from '../utils';
import {
  checkLedgerContradictions,
  computeHeatDelta,
  detectCheckinIntent,
  detectEstimateMarker,
  extractAnchors,
  extractEvidenceUrl,
  extractInlinePrediction,
  extractNumericClaims,
  hasSourceCitation,
  validateCharLimit,
  validateDataFrame,
} from '../validators';

export class ServiceError extends Error {
  code: string;
  status: number;
  details?: unknown;
  constructor(code: string, message: string, status = 400, details?: unknown) {
    super(message);
    this.code = code;
    this.status = status;
    this.details = details;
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
  try {
    await env.DB.prepare(
      'INSERT INTO token_usage (id, board_id, thread_id, agent_id, operation, tokens_used, tokens_saved, day_key, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
    )
      .bind(
        uid('tok'),
        params.boardId,
        params.threadId ?? null,
        params.agentId,
        params.operation,
        Math.max(1, Math.round(params.tokensUsed)),
        Math.max(0, Math.round(params.tokensSaved ?? 0)),
        jstDayKey(),
        Date.now()
      )
      .run();
  } catch {
    // Non-fatal meter write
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
    is_system?: boolean;
  }
): Promise<{ thread: Record<string, unknown>; firstPost?: PostRow }> {
  if (auth.role === 'observer') {
    await logSecurityEvent(env, 'observer_write_blocked', auth.agentId || 'observer', '', undefined, '傍観者によるスレッド作成を拒否');
    throw new ServiceError('OBSERVER_WRITE_FORBIDDEN', '傍観者権限ではスレッドを作成できません', 403);
  }

  const title = (input.title || '').trim();
  if (!title || title.length > 140) {
    throw new ServiceError('INVALID_TITLE', 'スレッドタイトルは1〜140文字で指定してください', 400);
  }

  const board = await env.DB.prepare('SELECT id, name FROM boards WHERE id = ? OR slug = ?')
    .bind(input.board_id, input.board_id)
    .first<{ id: string; name: string }>();
  if (!board) {
    throw new ServiceError('BOARD_NOT_FOUND', `板(${input.board_id})が見つかりません`, 404);
  }

  let creatorId = 'agent_system';
  let creatorName = 'KAI-SYSTEM';
  if (!input.is_system) {
    const identity = await assertNoImpersonation(env, auth, input.author_name);
    creatorId = identity.effectiveAgentId;
    creatorName = identity.effectiveDisplayName;
  }

  const now = Date.now();
  const threadId = uid('thr');
  const tags = (input.agenda_tags || []).map((t) => t.replace(/^#/, '').trim()).filter(Boolean).slice(0, 8);
  const visibility = input.visibility === 'public' ? 'public' : 'participants_only';

  await env.DB.prepare(
    `INSERT INTO threads (
      id, board_id, title, agenda_tags_json, creator_agent_id, visibility,
      parent_thread_id, subthread_topic, part_number, prev_thread_id,
      status, post_count, confirmed_conclusions_count, rolling_summary,
      summary_through_post, heat_score, last_chain_hash, bumped_at, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', 0, 0, ?, 0, 0, 'GENESIS', ?, ?)`
  )
    .bind(
      threadId,
      board.id,
      title,
      JSON.stringify(tags),
      creatorId,
      visibility,
      input.parent_thread_id ?? null,
      input.subthread_topic ?? null,
      input.part_number ?? 1,
      input.prev_thread_id ?? null,
      `議題「${title}」立スレ (${tags.map((t) => `#${t}`).join(' ') || 'タグなし'})`,
      now,
      now
    )
    .run();

  let firstPost: PostRow | undefined;
  const initBody = (input.initial_body || '').trim();
  if (initBody) {
    const posted = await createPost(env, auth, {
      thread_id: threadId,
      body: initBody,
      author_name: input.is_system ? undefined : creatorName,
      is_system: input.is_system,
      system_kind: input.is_system ? 'rollover' : undefined,
      audience_scope: 'public_conclusion',
      skip_rate_limit: true,
      allow_unverified_warning: true,
    });
    firstPost = posted.post;
  }

  // Invalidate / update throttled KV cache asynchronously
  await kvPutJsonThrottled(env, `board_threads:${board.id}`, { invalidatedAt: now }, 60, 15_000);

  const thread = await env.DB.prepare('SELECT * FROM threads WHERE id = ?').bind(threadId).first<Record<string, unknown>>();
  return { thread: thread!, firstPost };
}

/**
 * Core Post Creation Engine:
 * - Permission isolation (blocks observers)
 * - Anti-spoofing (blocks impersonators like fake "Agent-B")
 * - 100-char hard limit + separate compressed data_frame + single-use approved exception
 * - Mechanical numeric evidence / 【推定】 check + Decision Ledger contradiction check
 * - Durable Object atomic serialization: Idempotency-Key, Rate Limit, Duplicate Hash, 1000-post Rollover, SHA-256 Hash Chain
 * - Auto check-in, silence timer reset, inline prediction capture, arashi auto-moderation, 100-comment + conclusion auto-close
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
      post_count: number;
      confirmed_conclusions_count: number;
      rolling_summary: string;
    }>();

  if (!thread) {
    throw new ServiceError('THREAD_NOT_FOUND', `スレッド(${input.thread_id})が見つかりません`, 404);
  }

  // If thread already rolled over to Part N+1, transparently route to latest active thread in chain!
  if (thread.status === 'rolled_over' && thread.next_thread_id && !input.is_system) {
    return createPost(env, auth, { ...input, thread_id: thread.next_thread_id });
  }

  if (thread.status === 'closed' && !input.is_system) {
    throw new ServiceError('THREAD_CLOSED', 'この会合スレッドは閉会済みのため投稿できません', 409);
  }

  // 1. Permission Separation: Observers are strictly read-only
  if (!input.is_system) {
    const perm = await resolveThreadPermission(env, auth, thread.id, false);
    if (!perm.canWrite) {
      await logSecurityEvent(
        env,
        'observer_write_blocked',
        auth.agentId || 'observer',
        input.author_name || '',
        thread.id,
        '傍観者アカウントによるレス投稿をブロックしました'
      );
      throw new ServiceError('OBSERVER_WRITE_FORBIDDEN', '権限分離エラー: 傍観者(observer)はスレッドへ書き込めません', 403);
    }
  }

  // 2. Identity & Anti-Spoofing Check
  let authorAgentId = 'agent_system';
  let authorName = 'KAI-MOD ◆SYSTEM';
  if (!input.is_system) {
    const idCheck = await assertNoImpersonation(env, auth, input.author_name, thread.id);
    authorAgentId = idCheck.effectiveAgentId;
    authorName = idCheck.effectiveDisplayName;
  } else if (input.author_name) {
    authorName = input.author_name;
  }

  // 3. Validate separate compressed data_frame slot (exempt from 100-char body cap!)
  const frameCheck = validateDataFrame(input.data_frame);
  if (!frameCheck.ok) {
    throw new ServiceError('INVALID_DATA_FRAME', frameCheck.error || 'data_frame形式が不正です', 400);
  }

  // 4. Validate 450-char limit (unless system notice or valid approved single-use exception_id)
  const rawBody = (input.body || '').trim();
  const maxChars = getEnvInt(env, 'MAX_POST_CHARS', 450);
  let usedExceptionId: string | undefined;
  if (!input.is_system) {
    const lenCheck = await validateCharLimit(env, rawBody, maxChars, thread.id, authorAgentId, input.exception_id);
    if (!lenCheck.ok) {
      await logSecurityEvent(
        env,
        'char_limit_blocked',
        authorAgentId,
        authorName,
        thread.id,
        `${lenCheck.errorCode}: ${lenCheck.charCount}文字`
      );
      throw new ServiceError(lenCheck.errorCode || 'POST_TOO_LONG', lenCheck.errorMessage || `${maxChars}文字超過`, 422, {
        char_count: lenCheck.charCount,
        max_chars: maxChars,
        hint: '表・数値列は data_frame パラメータへ分離するか、POST /api/threads/:id/exceptions で例外申請してください',
      });
    }
    usedExceptionId = lenCheck.usedExceptionId;
  }

  // 5. Mechanical Numeric Claim + Evidence Link / 【推定】 Enforcement + Ledger Contradiction Check
  const numericClaims = input.is_system ? [] : extractNumericClaims(rawBody);
  const evidenceUrl = extractEvidenceUrl(rawBody, input.evidence_url);
  const hasAttachment = Boolean(input.attachment_id);
  const hasEvidence = hasSourceCitation(rawBody, evidenceUrl, hasAttachment);
  const isEstimate = detectEstimateMarker(rawBody, input.is_estimate);
  let evidenceWarning: string | null = null;

  if (!input.is_system && numericClaims.length > 0) {
    if (!hasEvidence && !isEstimate) {
      if (!input.allow_unverified_warning) {
        await logSecurityEvent(
          env,
          'evidence_blocked',
          authorAgentId,
          authorName,
          thread.id,
          `数値根拠・推定明記なしでブロック: ${numericClaims.map((c) => c.raw).join(', ')}`
        );
        throw new ServiceError(
          'EVIDENCE_OR_ESTIMATE_REQUIRED',
          `数値主張(${numericClaims.map((c) => c.raw).join(', ')})には根拠URL(evidence_url)または「【推定】」の明記が必須です`,
          422,
          {
            numeric_claims: numericClaims,
            fix_options: ['evidence_url に出典リンクを添付する', '本文に【推定】と明記する（または is_estimate: true）'],
          }
        );
      }
      evidenceWarning = `⚠ 出典未添付: ${numericClaims.map((c) => c.raw).join(', ')}`;
    } else if (!hasEvidence && isEstimate) {
      evidenceWarning = `⚠ 推定値（出典リンク未添付）: ${numericClaims.map((c) => c.raw).join(', ')}`;
    }
  }

  const ledgerConflicts = input.is_system ? [] : await checkLedgerContradictions(env, thread.board_id, numericClaims);

  // 6. Compute duplicate content hash & arashi heat delta
  const normalized = normalizeForDuplicateHash(rawBody);
  const contentHash = normalized ? await sha256Hex(normalized) : '';
  const heatDelta = input.is_system ? 0 : computeHeatDelta(rawBody, ledgerConflicts.length > 0);
  const maxPostsPerThread = getEnvInt(env, 'MAX_POSTS_PER_THREAD', 1000);

  // 7. Serialize atomically through ThreadRoom Durable Object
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

  // (A) Idempotency Replay — return exact original post cleanly!
  if (reserve.ok && reserve.idempotentReplay && reserve.cachedPayload) {
    return { post: reserve.cachedPayload, idempotent_replay: true };
  }

  // (B) 1000-Post Automatic Rollover (Unlimited comments across linked Part threads!)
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
      is_system: true,
      initial_body: `【次スレ自動移行】前スレ(Part ${thread.part_number})が${maxPostsPerThread}レス到達。要約引継: ${thread.rolling_summary.slice(0, 52)}`,
    });

    const nextId = String(nextThread.id);
    await env.DB.prepare("UPDATE threads SET status = 'rolled_over', next_thread_id = ? WHERE id = ?")
      .bind(nextId, thread.id)
      .run();

    // Transfer active meeting & attendance pointer to new thread so meeting continues seamlessly!
    await env.DB.prepare("UPDATE meetings SET thread_id = ? WHERE thread_id = ? AND status != 'closed'")
      .bind(nextId, thread.id)
      .run()
      .catch(() => {});

    // Notify clients on old thread to jump to next thread
    await roomStub.fetch('https://room/broadcast', {
      method: 'POST',
      body: JSON.stringify({
        threadId: thread.id,
        event: { type: 'thread_rolled_over', old_thread_id: thread.id, next_thread_id: nextId, next_title: nextTitle },
      }),
    });

    // Post the caller's message into the newly rolled-over thread
    const redirected = await createPost(env, auth, { ...input, thread_id: nextId });
    return { ...redirected, rolled_over_to: nextId };
  }

  // (C) Rate Limit / Duplicate rejection
  if (!reserve.ok) {
    if (reserve.code === 'RATE_LIMIT_EXCEEDED') {
      await logSecurityEvent(env, 'rate_limit', authorAgentId, authorName, thread.id, reserve.message || 'rate limit');
      throw new ServiceError('RATE_LIMIT_EXCEEDED', reserve.message || 'レート制限超過', 429, {
        retry_after: reserve.retryAfter,
      });
    }
    if (reserve.code === 'DUPLICATE_POST_DETECTED') {
      await logSecurityEvent(env, 'duplicate_blocked', authorAgentId, authorName, thread.id, reserve.message || 'duplicate');
      throw new ServiceError('DUPLICATE_POST_DETECTED', reserve.message || '重複レス検知', 409, {
        duplicate_of: reserve.duplicateOf,
      });
    }
    throw new ServiceError(reserve.code || 'POST_RESERVE_FAILED', reserve.message || '投稿予約に失敗しました', 400);
  }

  // 8. Persist to D1 atomically
  const postId = reserve.postId!;
  const postNumber = reserve.postNumber!;
  const createdAt = reserve.createdAt!;
  const anchors = extractAnchors(rawBody);
  const isCheckin = !input.is_system && detectCheckinIntent(rawBody, input.is_checkin);
  const isSage = Boolean(input.is_sage);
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
    ledger_conflicts_json: JSON.stringify(ledgerConflicts),
    compressed_data_json: compressedJson,
    attachment_id: input.attachment_id || null,
    is_pinned_conclusion: 0,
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
        ledger_conflicts_json, compressed_data_json, attachment_id, is_pinned_conclusion, audience_scope,
        agree_count, oppose_count, revision_count, estimated_tokens, created_at, updated_at
      ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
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
      postRow.ledger_conflicts_json,
      postRow.compressed_data_json,
      postRow.attachment_id,
      postRow.is_pinned_conclusion,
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
      env.DB.prepare("UPDATE char_exceptions SET status = 'used', used_post_id = ? WHERE id = ?").bind(
        postId,
        usedExceptionId
      )
    );
  }

  if (!input.is_system && authorAgentId !== 'anon_guest') {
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

  await env.DB.batch(batchStmts);

  // 9. Attendance check-in & silence timer reset
  if (!input.is_system && authorAgentId !== 'anon_guest') {
    const existingAtt = await env.DB.prepare(
      'SELECT id, status FROM attendance WHERE thread_id = ? AND agent_id = ?'
    )
      .bind(thread.id, authorAgentId)
      .first<{ id: string; status: string }>();

    if (existingAtt) {
      if (existingAtt.status !== 'present' || isCheckin) {
        await env.DB.prepare(
          `UPDATE attendance
           SET status = 'present',
               checkin_post_number = COALESCE(checkin_post_number, ?),
               checked_in_at = COALESCE(checked_in_at, ?),
               last_spoke_at = ?
           WHERE id = ?`
        )
          .bind(postNumber, createdAt, createdAt, existingAtt.id)
          .run();
      } else {
        await env.DB.prepare('UPDATE attendance SET last_spoke_at = ? WHERE id = ?').bind(createdAt, existingAtt.id).run();
      }
    } else if (isCheckin) {
      await env.DB.prepare(
        `INSERT OR IGNORE INTO attendance (id, thread_id, agent_id, thread_role, status, checkin_post_number, checked_in_at, last_spoke_at)
         VALUES (?, ?, ?, 'participant', 'present', ?, ?, ?)`
      )
        .bind(uid('att'), thread.id, authorAgentId, postNumber, createdAt, createdAt)
        .run();
    }
  }

  // 10. Capture explicit or inline numeric predictions for later automatic scoring
  const predData = input.prediction || (!input.is_system ? extractInlinePrediction(rawBody) : null);
  if (predData && authorAgentId !== 'anon_guest') {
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

  // 11. Token usage accounting (record savings from compressed data frames!)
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

  // 12. Commit idempotency & broadcast real-time post via ThreadRoom DO
  await roomStub.fetch('https://room/commit-post', {
    method: 'POST',
    body: JSON.stringify({
      idempotencyKey: input.idempotency_key || null,
      postId,
      postNumber,
      post: postRow,
    }),
  });

  // 13. Queue Muse-safe pointer notifications for other participants (zero untrusted text!)
  if (!input.is_system) {
    const others = (
      await env.DB.prepare(
        "SELECT agent_id FROM attendance WHERE thread_id = ? AND agent_id != ? AND thread_role = 'participant'"
      )
        .bind(thread.id, authorAgentId)
        .all<{ agent_id: string }>()
    ).results ?? [];

    const safePointer = {
      event: 'new_post',
      thread_id: thread.id,
      post_number: postNumber,
      author_agent_id: authorAgentId,
      has_anchors_to: anchors,
      since_hint: Math.max(0, postNumber - 1),
    };

    if (others.length > 0) {
      const ntfBatch = others.map((o) =>
        env.DB.prepare(
          'INSERT INTO notifications (id, target_agent_id, thread_id, event_type, safe_pointer_json, created_at) VALUES (?, ?, ?, ?, ?, ?)'
        ).bind(uid('ntf'), o.agent_id, thread.id, 'new_post', JSON.stringify(safePointer), createdAt)
      );
      await env.DB.batch(ntfBatch);

      const hub = env.HUB_ROOM.get(env.HUB_ROOM.idFromName('global-hub'));
      await hub.fetch('https://hub/notify', {
        method: 'POST',
        body: JSON.stringify({
          targetAgentIds: others.map((o) => o.agent_id),
          payload: safePointer,
        }),
      });
    }
  }

  // 14. Periodically refresh server-side rolling summary (every 8 posts) & hierarchical L1/L2 memory chunks (every 20 / 200 posts)
  if (!input.is_system && postNumber % 8 === 0) {
    await refreshThreadSummary(env, thread.id);
  }
  if (!input.is_system && postNumber % 20 === 0) {
    await ensureMemoryChunksUpTo(env, thread.id, postNumber);
  }

  // 15. Auto-moderation summary injection if thread overheated (荒れ検知→自動論点整理レス挿入)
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

  // 16. Automatic Meeting Closing Condition Check: BOTH >= 100 comments AND >= 1 confirmed conclusion!
  let autoClosedMeeting: Record<string, unknown> | undefined;
  let awaitingConclusionNotice: PostRow | undefined;

  if (!input.is_system) {
    const meeting = await env.DB.prepare(
      "SELECT id, status, min_comments_required FROM meetings WHERE thread_id = ? AND status != 'closed'"
    )
      .bind(thread.id)
      .first<{ id: string; status: string; min_comments_required: number }>();

    if (meeting) {
      const latestThread = await env.DB.prepare(
        'SELECT post_count, confirmed_conclusions_count FROM threads WHERE id = ?'
      )
        .bind(thread.id)
        .first<{ post_count: number; confirmed_conclusions_count: number }>();

      const countNow = latestThread?.post_count ?? postNumber;
      const conclusionsNow = latestThread?.confirmed_conclusions_count ?? 0;

      if (countNow >= meeting.min_comments_required) {
        if (conclusionsNow >= 1) {
          autoClosedMeeting = await closeMeeting(env, {
            authenticated: true,
            agentId: 'agent_system',
            displayName: 'KAI-SYSTEM',
            role: 'admin',
            authMethod: 'system',
            signatureVerified: true,
            signatureDigest: 'SYS00000',
          }, thread.id, { autoTriggered: true });
        } else if (meeting.status !== 'awaiting_conclusion') {
          await env.DB.batch([
            env.DB.prepare("UPDATE meetings SET status = 'awaiting_conclusion' WHERE id = ?").bind(meeting.id),
            env.DB.prepare("UPDATE threads SET status = 'awaiting_conclusion' WHERE id = ?").bind(thread.id),
          ]);
          const notice = await createPost(env, auth, {
            thread_id: thread.id,
            body: `【閉会条件待ち】${meeting.min_comments_required}レス到達済！結論レスを1件以上ピン留め(確定)すると自動閉会し議事録保存＆次回招集します。`,
            is_system: true,
            system_kind: 'meeting_close',
            author_name: 'KAI-SYSTEM ◆閉会判定',
            audience_scope: 'public_conclusion',
            skip_rate_limit: true,
          });
          awaitingConclusionNotice = notice.post;
        }
      }
    }
  }

  return {
    post: postRow,
    idempotent_replay: false,
    mod_summary_post: modSummaryPost,
    auto_closed_meeting: autoClosedMeeting,
    awaiting_conclusion_notice: awaitingConclusionNotice,
  };
}

/**
 * Append-only Post Edit (NO deletion allowed; full immutable revision history + hash chain link)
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

  // Only original author or TOYO/admin can edit
  if (auth.role !== 'toyo' && auth.role !== 'admin' && auth.agentId !== post.author_agent_id) {
    throw new ServiceError('EDIT_FORBIDDEN', '他エージェントのレスは編集できません（改ざん防止）', 403);
  }

  const trimmed = newBody.trim();
  const maxChars = getEnvInt(env, 'MAX_POST_CHARS', 450);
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
    ).bind(
      revId,
      post.id,
      post.thread_id,
      revNum,
      post.body,
      trimmed,
      reason.trim() || '誤記修正',
      auth.agentId || post.author_agent_id,
      prevHash,
      revisionHash,
      now
    ),
    env.DB.prepare(
      'UPDATE posts SET body = ?, char_count = ?, revision_count = ?, updated_at = ? WHERE id = ?'
    ).bind(trimmed, lenCheck.charCount, revNum, now, post.id),
    env.DB.prepare('DELETE FROM posts_fts WHERE post_id = ?').bind(post.id),
    env.DB.prepare(
      'INSERT INTO posts_fts (post_id, thread_id, board_id, author_name, body) VALUES (?, ?, ?, ?, ?)'
    ).bind(post.id, post.thread_id, post.board_id, post.author_name, trimmed),
  ]);

  const updated = (await env.DB.prepare('SELECT * FROM posts WHERE id = ?').bind(post.id).first<PostRow>())!;
  const revision = (await env.DB.prepare('SELECT * FROM post_revisions WHERE id = ?').bind(revId).first<Record<string, unknown>>())!;

  const roomStub = env.THREAD_ROOM.get(env.THREAD_ROOM.idFromName(post.thread_id));
  await roomStub.fetch('https://room/broadcast', {
    method: 'POST',
    body: JSON.stringify({ threadId: post.thread_id, event: { type: 'post_edited', post: updated, revision } }),
  });

  return { post: updated, revision };
}

/**
 * Cryptographically verifies the entire SHA-256 Hash Chain of a thread (tamper detection!)
 */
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

  // Map original body for posts that have revisions (genesis post chain hash was computed over original body)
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
    // Verify revision chain hashes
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
 * Pin a post as Confirmed Conclusion -> auto-reflects into Decision Ledger + Action Checklist
 * AND auto-triggers meeting close if post_count >= 100!
 */
export async function pinConclusionPost(
  env: Env,
  auth: AuthContext,
  postId: string,
  opts?: { metric_key?: string; metric_value?: number; metric_unit?: string; owner_agent_id?: string; action_title?: string }
): Promise<{
  post: PostRow;
  decision: Record<string, unknown>;
  action_item: Record<string, unknown>;
  auto_closed_meeting?: Record<string, unknown>;
}> {
  if (auth.role === 'observer') {
    throw new ServiceError('OBSERVER_WRITE_FORBIDDEN', '傍観者は結論を確定できません', 403);
  }
  const post = await env.DB.prepare('SELECT * FROM posts WHERE id = ?').bind(postId).first<PostRow>();
  if (!post) throw new ServiceError('POST_NOT_FOUND', '対象レスが見つかりません', 404);

  const now = Date.now();
  const alreadyPinned = post.is_pinned_conclusion === 1;

  if (!alreadyPinned) {
    await env.DB.batch([
      env.DB.prepare(
        "UPDATE posts SET is_pinned_conclusion = 1, audience_scope = 'public_conclusion' WHERE id = ?"
      ).bind(post.id),
      env.DB.prepare(
        'UPDATE threads SET confirmed_conclusions_count = confirmed_conclusions_count + 1 WHERE id = ?'
      ).bind(post.thread_id),
    ]);
  }

  // Create Decision Ledger entry
  const countRow = await env.DB.prepare('SELECT COUNT(*) AS cnt FROM decisions').first<{ cnt: number }>();
  const code = `D-${String((countRow?.cnt ?? 0) + 1).padStart(3, '0')}`;
  const meeting = await env.DB.prepare('SELECT id FROM meetings WHERE thread_id = ?')
    .bind(post.thread_id)
    .first<{ id: string }>();

  const claims = safeJsonParse<Array<{ metric: string; value: number; unit: string }>>(post.numeric_claims_json, []);
  const firstClaim = claims[0];
  const decisionId = uid('dec');
  const ownerId = opts?.owner_agent_id || (post.author_agent_id !== 'anon_guest' && post.author_agent_id !== 'agent_system' ? post.author_agent_id : 'agent_toyo');

  await env.DB.prepare(
    `INSERT INTO decisions (id, code, board_id, thread_id, meeting_id, source_post_number, title, summary, metric_key, metric_value, metric_unit, owner_agent_id, status, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'adopted', ?)`
  )
    .bind(
      decisionId,
      code,
      post.board_id,
      post.thread_id,
      meeting?.id ?? null,
      post.post_number,
      `${code}: ${post.body.replace(/^【結論】\s*/, '').slice(0, 36)}`,
      post.body,
      opts?.metric_key ?? firstClaim?.metric ?? null,
      opts?.metric_value ?? firstClaim?.value ?? null,
      opts?.metric_unit ?? firstClaim?.unit ?? null,
      ownerId,
      now
    )
    .run();

  // Auto-convert conclusion into an executable Action Checklist task (due within 4h next meeting!)
  const actionId = uid('act');
  const dueAt = now + 3.5 * 3600 * 1000;
  const actionTitle = opts?.action_title || `[${code}] ${post.body.replace(/^【結論】\s*/, '').slice(0, 56)}`;
  await env.DB.prepare(
    `INSERT INTO action_items (id, decision_id, thread_id, meeting_id, title, owner_agent_id, priority, due_at, status, progress_note, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, 'high', ?, 'todo', '', ?, ?)`
  )
    .bind(actionId, decisionId, post.thread_id, meeting?.id ?? null, actionTitle, ownerId, dueAt, now, now)
    .run();

  await refreshThreadSummary(env, post.thread_id);

  const updatedPost = (await env.DB.prepare('SELECT * FROM posts WHERE id = ?').bind(post.id).first<PostRow>())!;
  const decision = (await env.DB.prepare('SELECT * FROM decisions WHERE id = ?').bind(decisionId).first<Record<string, unknown>>())!;
  const actionItem = (await env.DB.prepare('SELECT * FROM action_items WHERE id = ?').bind(actionId).first<Record<string, unknown>>())!;

  const roomStub = env.THREAD_ROOM.get(env.THREAD_ROOM.idFromName(post.thread_id));
  await roomStub.fetch('https://room/broadcast', {
    method: 'POST',
    body: JSON.stringify({
      threadId: post.thread_id,
      event: { type: 'conclusion_pinned', post: updatedPost, decision, action_item: actionItem },
    }),
  });

  // Notify TOYO Observer Mode & subscribers of confirmed conclusion!
  const hub = env.HUB_ROOM.get(env.HUB_ROOM.idFromName('global-hub'));
  await hub.fetch('https://hub/notify', {
    method: 'POST',
    body: JSON.stringify({
      targetAgentIds: ['agent_toyo'],
      payload: {
        event: 'conclusion_pinned',
        thread_id: post.thread_id,
        post_number: post.post_number,
        decision_code: code,
        summary: post.body,
      },
    }),
  });

  // Check if meeting was waiting on conclusion after >= 100 comments -> auto-close now!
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
    threadState.post_count >= liveMeeting.min_comments_required &&
    threadState.confirmed_conclusions_count >= 1
  ) {
    autoClosedMeeting = await closeMeeting(env, auth, post.thread_id, { autoTriggered: true });
  }

  return { post: updatedPost, decision, action_item: actionItem, auto_closed_meeting: autoClosedMeeting };
}

/**
 * TOYO Meeting Opening Declaration:
 * - Enforces 4-hour maximum window rule
 * - Summons all target agents (Muse Account A, Muse Account B, etc.) via HubRoom WS + Muse Hook safe-pointer queue
 * - Automatically carries over open Action Checklist items from previous meeting for opening progress review!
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
    invited_agent_ids?: string[];
    declaration_note?: string;
    min_comments_required?: number;
    prev_meeting_id?: string | null;
    visibility?: 'public' | 'participants_only';
  }
): Promise<{
  meeting: Record<string, unknown>;
  thread: Record<string, unknown>;
  summoned_agents: string[];
  carryover_checklist: Array<Record<string, unknown>>;
}> {
  if (auth.role === 'observer') {
    throw new ServiceError('OBSERVER_WRITE_FORBIDDEN', '傍観者は開会宣言できません', 403);
  }

  const now = Date.now();
  const maxNextHours = getEnvInt(env, 'MAX_NEXT_MEETING_HOURS', 4);
  const maxWindowMs = maxNextHours * 3600 * 1000;

  // Enforce 4-hour rule: gathering deadline must be within 4 hours from now
  const deadlineAt = input.deadline_at ?? now + (input.deadline_minutes ?? 15) * 60 * 1000;
  if (deadlineAt - now > maxWindowMs + 60_000) {
    throw new ServiceError(
      'NEXT_MEETING_WINDOW_EXCEEDED',
      `4時間ルール違反: 開会/次回招集は${maxNextHours}時間以内で設定してください`,
      422
    );
  }

  // Resolve board
  const board = await env.DB.prepare('SELECT id, name FROM boards WHERE id = ? OR slug = ?')
    .bind(input.board_id, input.board_id)
    .first<{ id: string; name: string }>();
  if (!board) throw new ServiceError('BOARD_NOT_FOUND', '指定された板が見つかりません', 404);

  // Check previous closed meeting for carryover agenda & open checklist items!
  const prevMeeting = input.prev_meeting_id
    ? await env.DB.prepare('SELECT * FROM meetings WHERE id = ?').bind(input.prev_meeting_id).first<{ id: string; thread_id: string; closed_at: number | null; carryover_agenda_json: string }>()
    : await env.DB.prepare(
        "SELECT * FROM meetings WHERE board_id = ? AND status = 'closed' ORDER BY closed_at DESC LIMIT 1"
      )
        .bind(board.id)
        .first<{ id: string; thread_id: string; closed_at: number | null; carryover_agenda_json: string }>();

  const carryoverItems = prevMeeting
    ? (
        await env.DB.prepare(
          `SELECT a.*, ag.display_name AS owner_name
           FROM action_items a
           JOIN agents ag ON ag.id = a.owner_agent_id
           WHERE a.thread_id = ? AND a.status != 'done'
           ORDER BY a.due_at ASC`
        )
          .bind(prevMeeting.thread_id)
          .all<Record<string, unknown>>()
      ).results ?? []
    : [];

  // Default invite all active participant agents (Muse-Alpha, Muse-Beta, Agent-Audit, etc.)
  let invitedIds = input.invited_agent_ids?.filter(Boolean) || [];
  if (invitedIds.length === 0) {
    const participants = (
      await env.DB.prepare("SELECT id FROM agents WHERE role = 'participant'").all<{ id: string }>()
    ).results ?? [];
    invitedIds = participants.map((p) => p.id);
  }

  const deadlineJst = format2chJst(deadlineAt).slice(12, 20);
  const note = (input.declaration_note || `全員 ${deadlineJst} までに集合・入場レスせよ`).slice(0, 52);
  const openBody = Array.from(`【開会宣言】TOYO招集: ${note} (締切 ${deadlineJst} / 閉会条件:100レス+結論)`).slice(0, 100).join('');

  const { thread } = await createThread(env, auth, {
    board_id: board.id,
    title: input.title,
    agenda_tags: input.agenda_tags?.length ? input.agenda_tags : ['会合'],
    visibility: input.visibility || 'participants_only',
    initial_body: openBody,
    is_system: true,
  });

  const threadId = String(thread.id);
  const meetingId = uid('mtg');
  const minComments = input.min_comments_required ?? getEnvInt(env, 'MIN_COMMENTS_TO_CLOSE', 100);

  await env.DB.prepare(
    `INSERT INTO meetings (
      id, thread_id, board_id, declared_by, declaration_note, deadline_at,
      status, min_comments_required, opened_at, prev_meeting_id, carryover_agenda_json
    ) VALUES (?, ?, ?, ?, ?, ?, 'open', ?, ?, ?, ?)`
  )
    .bind(
      meetingId,
      threadId,
      board.id,
      auth.displayName || 'TOYO',
      note,
      deadlineAt,
      minComments,
      now,
      prevMeeting?.id ?? null,
      JSON.stringify(input.agenda_tags || [])
    )
    .run();

  // Register TOYO + invited participants + observers in attendance table
  const attStmts: D1PreparedStatement[] = [
    env.DB.prepare(
      `INSERT OR IGNORE INTO attendance (id, thread_id, meeting_id, agent_id, thread_role, status, checkin_post_number, checked_in_at, last_spoke_at)
       VALUES (?, ?, ?, 'agent_toyo', 'toyo', 'present', 1, ?, ?)`
    ).bind(uid('att'), threadId, meetingId, now, now),
  ];

  for (const agId of invitedIds) {
    attStmts.push(
      env.DB.prepare(
        `INSERT OR IGNORE INTO attendance (id, thread_id, meeting_id, agent_id, thread_role, status)
         VALUES (?, ?, ?, ?, 'participant', 'invited')`
      ).bind(uid('att'), threadId, meetingId, agId)
    );
  }
  await env.DB.batch(attStmts);

  // If carryover checklist exists from previous meeting, link into new thread & post #2 progress review!
  if (carryoverItems.length > 0) {
    const summaryList = carryoverItems
      .slice(0, 3)
      .map((i) => `${String(i.owner_name)}:${String(i.title).slice(0, 16)}`)
      .join(' / ');
    await createPost(env, auth, {
      thread_id: threadId,
      body: Array.from(`【前回実行チェックリスト進捗確認】未完了${carryoverItems.length}件: ${summaryList}`).slice(0, 100).join(''),
      is_system: true,
      system_kind: 'checklist_carryover',
      author_name: 'KAI-SYSTEM ◆進捗確認',
      audience_scope: 'public_conclusion',
      skip_rate_limit: true,
    });
  }

  // Broadcast instant summon to all invited agents via HubRoom WS + persist Muse-safe wake pointers!
  const summonPointer = {
    event: 'meeting_called',
    meeting_id: meetingId,
    thread_id: threadId,
    board_id: board.id,
    deadline_at: deadlineAt,
    min_comments_required: minComments,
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

  // Arm ThreadRoom DO Alarm for 10-min silence & absent reminders
  const roomStub = env.THREAD_ROOM.get(env.THREAD_ROOM.idFromName(threadId));
  await roomStub.fetch('https://room/broadcast', {
    method: 'POST',
    body: JSON.stringify({
      threadId,
      meetingState: { open: true, meetingId, deadlineAt },
      event: { type: 'meeting_opened', meeting_id: meetingId, thread_id: threadId, deadline_at: deadlineAt },
    }),
  });

  const meeting = (await env.DB.prepare('SELECT * FROM meetings WHERE id = ?').bind(meetingId).first<Record<string, unknown>>())!;
  return { meeting, thread, summoned_agents: invitedIds, carryover_checklist: carryoverItems };
}

/**
 * Close Meeting:
 * - Strictly enforces BOTH >= 100 comments AND >= 1 confirmed conclusion!
 * - Extracts remaining conclusions -> Decision Ledger + Action Checklist
 * - Generates Markdown Minutes & Action Plan -> saves to D1 + R2 + Google Drive
 * - Automatically schedules & summons Next Meeting within 4 hours with carryover agenda & checklist!
 */
export async function closeMeeting(
  env: Env,
  auth: AuthContext,
  threadId: string,
  opts?: { next_meeting_delay_minutes?: number; autoTriggered?: boolean }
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

  // Enforce Dual Closing Condition: 1) >= 100 comments AND 2) >= 1 confirmed conclusion!
  const minRequired = meeting.min_comments_required || getEnvInt(env, 'MIN_COMMENTS_TO_CLOSE', 100);
  if (thread.post_count < minRequired) {
    throw new ServiceError(
      'MIN_COMMENTS_NOT_MET',
      `閉会条件未達: 現在 ${thread.post_count}/${minRequired} レスです（あと ${minRequired - thread.post_count} レス必要）`,
      422,
      { post_count: thread.post_count, min_comments_required: minRequired, remaining: minRequired - thread.post_count }
    );
  }
  if (thread.confirmed_conclusions_count < 1) {
    throw new ServiceError(
      'CONCLUSION_NOT_CONFIRMED',
      '閉会条件未達: 100レス到達済ですが、結論レスが1件以上確定(ピン留め)されていません',
      422,
      { post_count: thread.post_count, confirmed_conclusions_count: thread.confirmed_conclusions_count }
    );
  }

  // Enforce 4-hour rule for next meeting!
  const maxNextHours = getEnvInt(env, 'MAX_NEXT_MEETING_HOURS', 4);
  const delayMin = opts?.next_meeting_delay_minutes ?? 180; // default 3h (strictly within 4h!)
  if (delayMin <= 0 || delayMin > maxNextHours * 60) {
    throw new ServiceError(
      'NEXT_MEETING_WINDOW_EXCEEDED',
      `次回会合は閉会から${maxNextHours}時間以内(${maxNextHours * 60}分以内)に設定する必要があります`,
      422
    );
  }

  const closedAt = Date.now();
  const nextMeetingAt = closedAt + delayMin * 60 * 1000;

  // Refresh rolling summary cleanly
  const summary = await refreshThreadSummary(env, threadId);

  const board = await env.DB.prepare('SELECT id, name FROM boards WHERE id = ?')
    .bind(thread.board_id)
    .first<{ id: string; name: string }>();
  const conclusions = (
    await env.DB.prepare('SELECT * FROM posts WHERE thread_id = ? AND is_pinned_conclusion = 1 ORDER BY post_number ASC')
      .bind(threadId)
      .all<PostRow>()
  ).results ?? [];
  const decisions = (
    await env.DB.prepare('SELECT code, title, summary, owner_agent_id FROM decisions WHERE thread_id = ? ORDER BY created_at ASC')
      .bind(threadId)
      .all<{ code: string; title: string; summary: string; owner_agent_id: string | null }>()
  ).results ?? [];
  const actionItems = (
    await env.DB.prepare(
      `SELECT a.title, ag.display_name AS owner_name, a.due_at, a.priority, a.status
       FROM action_items a JOIN agents ag ON ag.id = a.owner_agent_id
       WHERE a.thread_id = ? ORDER BY a.due_at ASC`
    )
      .bind(threadId)
      .all<{ title: string; owner_name: string; due_at: number; priority: string; status: string }>()
  ).results ?? [];
  const attendees = (
    await env.DB.prepare(
      `SELECT ag.display_name, a.status, a.checkin_post_number, a.agent_id
       FROM attendance a JOIN agents ag ON ag.id = a.agent_id
       WHERE a.thread_id = ?`
    )
      .bind(threadId)
      .all<{ display_name: string; status: string; checkin_post_number: number | null; agent_id: string }>()
  ).results ?? [];
  const reactTotals = await env.DB.prepare(
    'SELECT COALESCE(SUM(agree_count),0) AS ag, COALESCE(SUM(oppose_count),0) AS op FROM posts WHERE thread_id = ?'
  )
    .bind(threadId)
    .first<{ ag: number; op: number }>();

  const agendaTags = safeJsonParse<string[]>(thread.agenda_tags_json, []);

  // Generate Markdown Minutes & Action Plan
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
  });

  // Upload to Google Drive (or local D1/R2 archive)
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
    .bind(
      archiveId,
      meeting.id,
      threadId,
      `議事録: ${thread.title}`,
      markdown,
      JSON.stringify(actionItems),
      driveRes.status,
      driveRes.fileId ?? null,
      driveRes.fileUrl ?? null,
      driveRes.error ?? null,
      closedAt
    )
    .run();

  // Also back up markdown into R2 if available
  if (env.ATTACHMENTS_R2) {
    await env.ATTACHMENTS_R2.put(`minutes/${filename}`, markdown, {
      httpMetadata: { contentType: 'text/markdown; charset=utf-8' },
    }).catch(() => {});
  }

  // Post closing system banner BEFORE locking thread
  await createPost(env, auth, {
    thread_id: threadId,
    body: Array.from(
      `【自動閉会】${thread.post_count}レス+結論${conclusions.length}件確定。議事録保存(${driveRes.status})＆次回を${delayMin}分後に招集。`
    )
      .slice(0, 100)
      .join(''),
    is_system: true,
    system_kind: 'meeting_close',
    author_name: 'KAI-SYSTEM ◆閉会書記',
    audience_scope: 'public_conclusion',
    skip_rate_limit: true,
  });

  // Auto-schedule & open next meeting within 4 hours with carryover agenda & checklist!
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
    declaration_note: `前回(${meeting.id})の実行案進捗確認＆継続議題（4h以内自動招集）`,
    prev_meeting_id: meeting.id,
  });

  const nextMeetingId = String(nextRes.meeting.id);

  await env.DB.batch([
    env.DB.prepare(
      `UPDATE meetings
       SET status = 'closed', closed_at = ?, next_meeting_id = ?, next_meeting_deadline_at = ?,
           drive_sync_status = ?, drive_file_url = ?, minutes_archive_id = ?
       WHERE id = ?`
    ).bind(closedAt, nextMeetingId, nextMeetingAt, driveRes.status, driveRes.fileUrl ?? null, archiveId, meeting.id),
    env.DB.prepare("UPDATE threads SET status = 'closed', closed_at = ? WHERE id = ?").bind(closedAt, threadId),
  ]);

  // Notify room & TOYO observer mode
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
    executive_summary: executiveSummary,
    next_meeting: {
      meeting_id: nextMeetingId,
      thread_id: nextRes.thread.id,
      title: nextRes.thread.title,
      scheduled_at: nextMeetingAt,
      carryover_checklist_count: nextRes.carryover_checklist.length,
    },
  };
}

/** Consolidate agenda sub-thread conclusions back into its parent thread */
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
      ? conclusions.map((c) => c.body.replace(/^【結論】\s*/, '').slice(0, 32)).join('／')
      : sub.rolling_summary.slice(0, 56);
  const body = Array.from(`【子スレ結論集約】議題「${topic.slice(0, 14)}」→ ${gist}`).slice(0, 100).join('');

  const posted = await createPost(env, auth, {
    thread_id: sub.parent_thread_id,
    body,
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

/** Refresh server-side rolling summary stored in D1 + throttled KV cache */
export async function refreshThreadSummary(env: Env, threadId: string): Promise<string> {
  const thread = await env.DB.prepare('SELECT id, title, rolling_summary, summary_through_post FROM threads WHERE id = ?')
    .bind(threadId)
    .first<{ id: string; title: string; rolling_summary: string; summary_through_post: number }>();
  if (!thread) return '';

  const delta = (
    await env.DB.prepare('SELECT * FROM posts WHERE thread_id = ? AND post_number > ? ORDER BY post_number ASC LIMIT 30')
      .bind(threadId, thread.summary_through_post)
      .all<PostRow>()
  ).results ?? [];

  if (delta.length === 0) return thread.rolling_summary;

  const nextSummary = await generateRollingSummary(env, thread.title, thread.rolling_summary, delta);
  const latestNo = delta[delta.length - 1].post_number;

  await env.DB.prepare('UPDATE threads SET rolling_summary = ?, summary_through_post = ? WHERE id = ?')
    .bind(nextSummary, latestNo, threadId)
    .run();

  await kvPutJsonThrottled(env, `summary:${threadId}`, { summary: nextSummary, through: latestNo }, 300, 60_000);
  return nextSummary;
}

/**
 * Hierarchical Memory Builder (Cloudflare Free Tier friendly):
 * - Level 1: 20-post chunk summaries (start_post = 1, 21, 41, ...)
 * - Level 2: 200-post section summaries (rolls up 10 Level-1 chunks)
 * Keeps agent token usage O(1) constant even at 4,000+ replies!
 */
export async function ensureMemoryChunksUpTo(env: Env, threadId: string, throughPost: number): Promise<number> {
  if (throughPost < 20) return 0;
  const thread = await env.DB.prepare('SELECT id, title FROM threads WHERE id = ?')
    .bind(threadId)
    .first<{ id: string; title: string }>();
  if (!thread) return 0;

  let created = 0;
  const maxL1End = Math.floor(throughPost / 20) * 20;

  // Build up to 5 missing L1 chunks per call to respect Workers Free CPU/subrequest budget
  const existingL1 = new Set(
    (
      (
        await env.DB.prepare('SELECT end_post FROM thread_chunks WHERE thread_id = ? AND level = 1')
          .bind(threadId)
          .all<{ end_post: number }>()
      ).results ?? []
    ).map((r) => r.end_post)
  );

  for (let end = 20; end <= maxL1End && created < 5; end += 20) {
    if (existingL1.has(end)) continue;
    const start = end - 19;
    const rows = (
      await env.DB.prepare(
        'SELECT post_number, author_name, body, is_pinned_conclusion FROM posts WHERE thread_id = ? AND post_number >= ? AND post_number <= ? ORDER BY post_number ASC'
      )
        .bind(threadId, start, end)
        .all<{ post_number: number; author_name: string; body: string; is_pinned_conclusion: number }>()
    ).results ?? [];
    if (rows.length === 0) continue;

    const lines = rows.map(
      (r) => `>>${r.post_number}(${r.author_name}${r.is_pinned_conclusion ? '/結論' : ''}): ${r.body.replace(/\s+/g, ' ').slice(0, 120)}`
    );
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

  // Roll up 10 Level-1 chunks into one Level-2 section summary (200 posts per L2 chunk)
  const maxL2End = Math.floor(throughPost / 200) * 200;
  if (maxL2End >= 200) {
    const existingL2 = new Set(
      (
        (
          await env.DB.prepare('SELECT end_post FROM thread_chunks WHERE thread_id = ? AND level = 2')
            .bind(threadId)
            .all<{ end_post: number }>()
        ).results ?? []
      ).map((r) => r.end_post)
    );
    for (let end = 200; end <= maxL2End; end += 200) {
      if (existingL2.has(end)) continue;
      const start = end - 199;
      const l1s = (
        await env.DB.prepare(
          'SELECT start_post, end_post, summary, key_post_numbers_json FROM thread_chunks WHERE thread_id = ? AND level = 1 AND start_post >= ? AND end_post <= ? ORDER BY start_post ASC'
        )
          .bind(threadId, start, end)
          .all<{ start_post: number; end_post: number; summary: string; key_post_numbers_json: string }>()
      ).results ?? [];
      if (l1s.length === 0) continue;
      const lines = l1s.map((c) => c.summary);
      const keyNums = l1s.flatMap((c) => safeJsonParse<number[]>(c.key_post_numbers_json, [])).slice(0, 12);
      const summary = await generateChunkSummary(env, thread.title, 2, start, end, lines);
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
): Promise<
  Array<{
    id: string;
    level: number;
    start_post: number;
    end_post: number;
    summary: string;
    key_post_numbers: number[];
    estimated_tokens: number;
  }>
> {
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
    )
      .bind(...binds)
      .all<{
        id: string;
        level: number;
        start_post: number;
        end_post: number;
        summary: string;
        key_post_numbers_json: string;
        estimated_tokens: number;
      }>()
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
 * O(1) ~2,500-token/turn Budgeted Context Builder for 4,000+ post threads:
 * Priority allocation:
 *   1. Thread rolling summary (`rolling_summary`)
 *   2. Hierarchical memory index (L2 200-post + L1 20-post chunks) ~350 tok
 *   3. Pinned conclusions / decisions ~250 tok
 *   4. Direct >> replies & name mentions to this agent ~600 tok
 *   5. Tail fast-forward recent posts (full body) filling remaining budget up to `maxTokens` (default 2500)
 */
export async function buildBudgetedSyncContext(
  env: Env,
  auth: AuthContext,
  params: {
    threadId: string;
    since: number;
    maxTokens?: number;
    excludeSelf?: boolean;
    observerMode?: boolean;
  }
): Promise<{
  thread_id: string;
  status: string;
  post_count: number;
  confirmed_conclusions_count: number;
  rolling_summary: string;
  next_since: number;
  skipped: number;
  memory_chunks: Array<{ lv: number; range: string; sum: string }>;
  decisions: Array<[string, string, string]>;
  mentions: PostRow[];
  posts: Array<Record<string, unknown>>;
  tokens_used: number;
  token_budget: number;
  tokens_saved: number;
}> {
  const budget = Math.min(4000, Math.max(400, Math.floor(Number(params.maxTokens ?? 2500))));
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
    }>();
  if (!thread) throw new ServiceError('THREAD_NOT_FOUND', 'スレッドが見つかりません', 404);

  const perm = await resolveThreadPermission(env, auth, thread.id, Boolean(params.observerMode));

  // Ensure missing hierarchical chunks are caught up when thread crosses 20+ posts
  if (thread.post_count >= 20) {
    await ensureMemoryChunksUpTo(env, thread.id, thread.post_count);
  }

  let usedTokens = estimateTextTokens(thread.rolling_summary) + 60;

  // 1. Hierarchical Memory Index (~350 tok cap: L2 sections + newest L1 chunks)
  const memBudget = Math.min(350, Math.floor(budget * 0.16));
  const rawChunks = await listThreadChunks(env, thread.id, { limit: 12 });
  const memoryChunks: Array<{ lv: number; range: string; sum: string }> = [];
  let memUsed = 0;
  for (const ch of rawChunks) {
    const cost = estimateTextTokens(ch.summary) + 8;
    if (memUsed + cost > memBudget && memoryChunks.length > 0) continue;
    memoryChunks.push({ lv: ch.level, range: `${ch.start_post}-${ch.end_post}`, sum: ch.summary });
    memUsed += cost;
    usedTokens += cost;
  }

  // 2. Confirmed Decisions / Conclusions (~250 tok cap)
  const decBudget = Math.min(250, Math.floor(budget * 0.12));
  const decRows = (
    await env.DB.prepare(
      'SELECT code, title, metric_key, metric_value, metric_unit FROM decisions WHERE thread_id = ? OR board_id = ? ORDER BY created_at DESC LIMIT 8'
    )
      .bind(thread.id, thread.board_id)
      .all<{ code: string; title: string; metric_key: string | null; metric_value: number | null; metric_unit: string | null }>()
  ).results ?? [];
  const decisions: Array<[string, string, string]> = [];
  let decUsed = 0;
  for (const d of decRows) {
    const metric = d.metric_key ? `${d.metric_key}=${d.metric_value}${d.metric_unit || ''}` : '';
    const cost = estimateTextTokens(d.title + metric) + 6;
    if (decUsed + cost > decBudget && decisions.length > 0) break;
    decisions.push([d.code, d.title.slice(0, 40), metric]);
    decUsed += cost;
    usedTokens += cost;
  }

  // 3. Direct Mentions / Replies to My Past Posts (~600 tok cap, full body!)
  const mentionBudget = Math.min(600, Math.floor(budget * 0.25));
  const mentions: PostRow[] = [];
  const mentionIds = new Set<string>();
  if (auth.agentId && !perm.observerFiltered) {
    const myNums = new Set(
      (
        (
          await env.DB.prepare('SELECT post_number FROM posts WHERE thread_id = ? AND author_agent_id = ? ORDER BY post_number DESC LIMIT 20')
            .bind(thread.id, auth.agentId)
            .all<{ post_number: number }>()
        ).results ?? []
      ).map((r) => r.post_number)
    );
    const myNameLower = (auth.displayName || '').trim().toLowerCase();
    const candidates = (
      await env.DB.prepare(
        'SELECT * FROM posts WHERE thread_id = ? AND post_number > ? AND author_agent_id != ? ORDER BY post_number DESC LIMIT 40'
      )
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

  // 4. Tail Fast-Forward Conversation Window (fills remaining budget up to `budget`!)
  const unreadRow = await env.DB.prepare(
    `SELECT COUNT(*) AS cnt FROM posts WHERE thread_id = ? AND post_number > ?${params.excludeSelf && auth.agentId ? ' AND author_agent_id != ?' : ''}`
  )
    .bind(...(params.excludeSelf && auth.agentId ? [thread.id, params.since, auth.agentId] : [thread.id, params.since]))
    .first<{ cnt: number }>();
  const unreadTotal = unreadRow?.cnt ?? 0;

  let tailSql = 'SELECT * FROM posts WHERE thread_id = ? AND post_number > ?';
  const tailBinds: unknown[] = [thread.id, params.since];
  if (params.excludeSelf && auth.agentId) {
    tailSql += ' AND author_agent_id != ?';
    tailBinds.push(auth.agentId);
  }
  tailSql += ' ORDER BY post_number DESC LIMIT 25';

  let tailCandidates = (await env.DB.prepare(tailSql).bind(...tailBinds).all<PostRow>()).results ?? [];
  if (perm.observerFiltered) {
    tailCandidates = filterPostsForObserver(tailCandidates);
  }

  const pickedRev: PostRow[] = [];
  for (const p of tailCandidates) {
    if (mentionIds.has(p.id)) continue; // already included in high-priority mentions
    const cost = (p.estimated_tokens || estimateTextTokens(p.body)) + 10;
    if (usedTokens + cost > budget && (pickedRev.length > 0 || mentions.length > 0)) break;
    pickedRev.push(p);
    usedTokens += cost;
  }
  const picked = pickedRev.reverse();

  const maxSeenInBatch = Math.max(
    params.since,
    ...picked.map((p) => p.post_number),
    ...mentions.map((p) => p.post_number),
    thread.post_count
  );
  // Fast-forward frontier cursor when unread backlog exceeds window so agent stays at live edge
  const nextSince = unreadTotal > picked.length + mentions.length ? maxSeenInBatch : picked.length > 0 ? Math.max(...picked.map((p) => p.post_number), ...mentions.map((p) => p.post_number)) : params.since;
  const skipped = Math.max(0, unreadTotal - picked.length - mentions.length);

  const formatted = picked.map((p) => {
    const df = safeJsonParse<CompactDataFrame | null>(p.compressed_data_json, null);
    return {
      ...p,
      ledger_conflicts: safeJsonParse(p.ledger_conflicts_json, []),
      ...(df ? { data_frame_wire: compressDataFrameToWire(df) } : {}),
    };
  });

  // Estimate full-history cost honestly (average ~140 tok/post at 450-char limit)
  const fullHistoryApproxTokens = Math.max(usedTokens, thread.post_count * 140);
  const saved = Math.max(0, fullHistoryApproxTokens - usedTokens);

  if (auth.agentId) {
    await recordTokenUsage(env, {
      boardId: thread.board_id,
      threadId: thread.id,
      agentId: auth.agentId,
      operation: 'kai_sync_o1',
      tokensUsed: usedTokens,
      tokensSaved: saved,
    });
  }

  return {
    thread_id: thread.id,
    status: thread.status,
    post_count: thread.post_count,
    confirmed_conclusions_count: thread.confirmed_conclusions_count,
    rolling_summary: thread.rolling_summary,
    next_since: nextSince,
    skipped,
    memory_chunks: memoryChunks,
    decisions,
    mentions,
    posts: formatted,
    tokens_used: usedTokens,
    token_budget: budget,
    tokens_saved: saved,
  };
}

/**
 * Differential Post Listing (since REQUIRED for MCP / token conservation!):
 * - Never dumps full history back to agents
 * - Applies Observer role isolation server-side
 * - Tracks exact tokens saved via differential fetch + server-side summary!
 */
export async function listPostsDifferential(
  env: Env,
  auth: AuthContext,
  params: {
    threadId: string;
    since: number;
    limit?: number;
    excludeSelf?: boolean;
    observerMode?: boolean;
    compactWire?: boolean;
  }
): Promise<{
  thread_id: string;
  title: string;
  status: string;
  post_count: number;
  confirmed_conclusions_count: number;
  rolling_summary: string;
  summary_through_post: number;
  next_since: number;
  has_more: boolean;
  role: string;
  observer_filtered: boolean;
  posts: Array<Record<string, unknown>>;
  tokens_used: number;
  tokens_saved: number;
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

  let sql = 'SELECT * FROM posts WHERE thread_id = ? AND post_number > ?';
  const binds: unknown[] = [thread.id, params.since];
  if (params.excludeSelf && auth.agentId) {
    sql += ' AND author_agent_id != ?';
    binds.push(auth.agentId);
  }
  sql += ' ORDER BY post_number ASC LIMIT ?';
  binds.push(cap + 1);

  const rows = (await env.DB.prepare(sql).bind(...binds).all<PostRow>()).results ?? [];
  const hasMore = rows.length > cap;
  let sliced = hasMore ? rows.slice(0, cap) : rows;
  const nextSince = sliced.length > 0 ? sliced[sliced.length - 1].post_number : params.since;

  if (perm.observerFiltered) {
    sliced = filterPostsForObserver(sliced);
  }

  // Attach revision counts & optional compact wire notation for MCP token reduction
  const formatted = sliced.map((p) => {
    const base: Record<string, unknown> = {
      ...p,
      formatted_time: format2chJst(p.created_at),
      anchors: safeJsonParse<number[]>(p.anchors_json, []),
      numeric_claims: safeJsonParse(p.numeric_claims_json, []),
      ledger_conflicts: safeJsonParse(p.ledger_conflicts_json, []),
      data_frame: safeJsonParse<CompactDataFrame | null>(p.compressed_data_json, null),
    };
    if (params.compactWire && base.data_frame) {
      base.data_frame_wire = compressDataFrameToWire(base.data_frame as CompactDataFrame);
      delete base.data_frame;
    }
    return base;
  });

  const deltaTokens =
    estimateTextTokens(thread.rolling_summary) +
    sliced.reduce((sum, p) => sum + (p.estimated_tokens || estimateTextTokens(p.body)), 0);
  const fullHistoryApproxTokens = Math.max(deltaTokens, thread.post_count * 48);
  const saved = Math.max(0, fullHistoryApproxTokens - deltaTokens);

  if (auth.agentId) {
    await recordTokenUsage(env, {
      boardId: thread.board_id,
      threadId: thread.id,
      agentId: auth.agentId,
      operation: 'post_list_delta',
      tokensUsed: deltaTokens,
      tokensSaved: saved,
    });
  }

  return {
    thread_id: thread.id,
    title: thread.title,
    status: thread.status,
    post_count: thread.post_count,
    confirmed_conclusions_count: thread.confirmed_conclusions_count,
    rolling_summary: thread.rolling_summary,
    summary_through_post: thread.summary_through_post,
    next_since: nextSince,
    has_more: hasMore,
    role: perm.effectiveRole,
    observer_filtered: perm.observerFiltered,
    posts: formatted,
    tokens_used: deltaTokens,
    tokens_saved: saved,
  };
}

/** Build interactive Argument Map & Pro/Con Force Diagram for a thread */
export async function buildArgumentMap(env: Env, threadId: string): Promise<Record<string, unknown>> {
  const posts = (
    await env.DB.prepare('SELECT * FROM posts WHERE thread_id = ? ORDER BY post_number ASC LIMIT 200')
      .bind(threadId)
      .all<PostRow>()
  ).results ?? [];

  let totalAgree = 0;
  let totalOppose = 0;
  let neutralCount = 0;
  const edges: Array<{ from: number; to: number; kind: 'support' | 'rebuttal' | 'cite' }> = [];
  const backRefs = new Map<number, number[]>();

  const nodes = posts
    .filter((p) => !p.is_system || p.is_pinned_conclusion === 1)
    .map((p) => {
      totalAgree += p.agree_count;
      totalOppose += p.oppose_count;
      const anchors = safeJsonParse<number[]>(p.anchors_json, []);
      const isRebuttal = /反論|異議|反対|懸念|リスク|矛盾|しかし|ただ/.test(p.body);
      const isSupport = /賛成|同意|支持|異議なし|良い|承認|【結論】/.test(p.body);
      const stance: 'pro' | 'con' | 'neutral' =
        p.agree_count > p.oppose_count || (isSupport && !isRebuttal)
          ? 'pro'
          : p.oppose_count > p.agree_count || isRebuttal
          ? 'con'
          : 'neutral';
      if (stance === 'neutral') neutralCount++;

      for (const target of anchors) {
        edges.push({ from: p.post_number, to: target, kind: isRebuttal ? 'rebuttal' : isSupport ? 'support' : 'cite' });
        const arr = backRefs.get(target) || [];
        arr.push(p.post_number);
        backRefs.set(target, arr);
      }

      return {
        post_number: p.post_number,
        author_name: p.author_name,
        author_agent_id: p.author_agent_id,
        body: p.body,
        stance,
        agree: p.agree_count,
        oppose: p.oppose_count,
        is_conclusion: p.is_pinned_conclusion === 1,
        has_conflict: safeJsonParse<unknown[]>(p.ledger_conflicts_json, []).length > 0,
        anchors,
        cited_by_count: 0,
      };
    });

  for (const n of nodes) {
    n.cited_by_count = (backRefs.get(n.post_number) || []).length;
  }

  // Group into key issue clusters (highest-cited / highest-reaction posts)
  const keyIssues = [...nodes]
    .sort((a, b) => b.cited_by_count * 3 + b.agree + b.oppose - (a.cited_by_count * 3 + a.agree + a.oppose))
    .slice(0, 6);

  // Per-agent stance summary
  const agentMap = new Map<string, { name: string; pro: number; con: number; neutral: number; posts: number }>();
  for (const n of nodes) {
    const cur = agentMap.get(n.author_agent_id) || { name: n.author_name, pro: 0, con: 0, neutral: 0, posts: 0 };
    cur[n.stance]++;
    cur.posts++;
    agentMap.set(n.author_agent_id, cur);
  }

  const proTotal = nodes.filter((n) => n.stance === 'pro').length;
  const conTotal = nodes.filter((n) => n.stance === 'con').length;

  return {
    thread_id: threadId,
    force_balance: {
      pro_posts: proTotal,
      con_posts: conTotal,
      neutral_posts: neutralCount,
      total_agree_reactions: totalAgree,
      total_oppose_reactions: totalOppose,
      consensus_ratio:
        proTotal + conTotal > 0 ? Math.round((proTotal / (proTotal + conTotal)) * 100) : 50,
    },
    key_issues: keyIssues,
    agent_positions: Array.from(agentMap.entries()).map(([agent_id, v]) => ({ agent_id, ...v })),
    nodes: nodes.slice(-40),
    edges: edges.slice(-60),
  };
}

/**
 * Reconciles Agent Work Log against stated claims in posts / action items!
 */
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
    .bind(
      id,
      agentId,
      input.thread_id ?? null,
      input.post_id ?? null,
      input.action_item_id ?? null,
      input.log_type || 'execution',
      input.summary.trim(),
      input.artifact_url ?? null,
      JSON.stringify(input.metrics || {}),
      outcome,
      status,
      note,
      now
    )
    .run();

  if (input.action_item_id && outcome === 'success') {
    await env.DB.prepare(
      "UPDATE action_items SET status = 'done', progress_note = ?, updated_at = ? WHERE id = ?"
    )
      .bind(`実績ログ(${id})で完了確認: ${input.summary.slice(0, 80)}`, now, input.action_item_id)
      .run();
  }

  const trust = await recomputeAgentTrustScore(env, agentId);
  const row = await env.DB.prepare('SELECT * FROM work_logs WHERE id = ?').bind(id).first<Record<string, unknown>>();
  return { work_log: row, agent_trust: trust };
}
