import type { MeetingCostReport } from '../ai';
import { uploadMinutesToGoogleDrive } from '../drive';
import { recomputeAgentTrustScore } from '../predictions';
import type { AuthContext, ClosingStatus, Env, MetricDefinitionInput, PostRow } from '../types';
import {
  bigramSimilarity,
  format2chJst,
  formatAgentDisplay,
  jstDayKey,
  kvPutJsonThrottled,
  safeJsonParse,
  safeSlice,
  sha256Hex,
  uid,
} from '../utils';
import { SANDBOX_BOARD_ID, TOKEN_ESTIMATOR_METHOD, TOKEN_REDUCTION_FORMULA } from '../constants';
import { getMeetingEventStats } from './webhooks';
import { searchLabKnowledge } from './lab';

export async function isSandboxBoard(env: Env, boardId: string): Promise<boolean> {
  if (boardId === SANDBOX_BOARD_ID) return true;
  const row = await env.DB.prepare('SELECT is_sandbox FROM boards WHERE id = ? OR slug = ?')
    .bind(boardId, boardId)
    .first<{ is_sandbox: number }>();
  return Number(row?.is_sandbox ?? 0) === 1;
}

/** Single source of truth for meeting closing conditions & deadline warning level */
export function computeClosingStatus(
  meeting: {
    status: string;
    min_comments_required: number;
    require_conclusion: number;
    close_deadline_at: number | null;
    deadline_at?: number | null;
  } | null,
  thread: { status: string; post_count: number; confirmed_conclusions_count: number },
  now = Date.now()
): ClosingStatus {
  if (!meeting) {
    return {
      has_meeting: false,
      status: thread.status,
      min_comments_required: 0,
      current_posts: thread.post_count,
      remaining_posts: 0,
      require_conclusion: false,
      confirmed_conclusions: thread.confirmed_conclusions_count,
      conclusion_satisfied: true,
      close_deadline_at: null,
      remaining_seconds: null,
      warning_level: 'none',
      can_close: thread.status !== 'closed',
      close_reason: '自由スレッド（会合ルール未設定）',
    };
  }

  const minReq = Number(meeting.min_comments_required ?? 0);
  const reqConc = Number(meeting.require_conclusion ?? 1) === 1;
  const remPosts = minReq > 0 ? Math.max(0, minReq - thread.post_count) : 0;
  const concOk = !reqConc || thread.confirmed_conclusions_count >= 1;
  const targetDeadline = meeting.close_deadline_at ?? null;
  const remSec = targetDeadline ? Math.round((targetDeadline - now) / 1000) : null;
  const deadlineReached = remSec !== null && remSec <= 0;

  let warningLevel: ClosingStatus['warning_level'] = 'none';
  if (meeting.status !== 'closed' && remSec !== null) {
    if (remSec <= 0) warningLevel = 'overdue';
    else if (remSec <= 180) warningLevel = 'urgent';
    else if (remSec <= 600) warningLevel = 'approaching';
  }

  const commentOk = minReq > 0 ? thread.post_count >= minReq : deadlineReached;
  const canClose = meeting.status !== 'closed' && ((commentOk && concOk) || (deadlineReached && concOk));

  let closeReason = '議論継続中';
  if (meeting.status === 'closed') closeReason = '閉会済';
  else if (canClose) closeReason = deadlineReached ? '締切到達・閉会可能' : '閉会条件達成';
  else if (commentOk && !concOk) closeReason = '結論確定待ち（レス数/締切は到達）';
  else if (deadlineReached && !concOk) closeReason = '締切超過・結論確定待ち';
  else if (remPosts > 0 && !concOk) closeReason = `あと${remPosts}レス・結論未確定`;
  else if (remPosts > 0) closeReason = `あと${remPosts}レス`;
  else if (remSec !== null) closeReason = `締切まで${Math.max(0, Math.ceil(remSec / 60))}分`;

  return {
    has_meeting: true,
    status: meeting.status,
    min_comments_required: minReq,
    current_posts: thread.post_count,
    remaining_posts: remPosts,
    require_conclusion: reqConc,
    confirmed_conclusions: thread.confirmed_conclusions_count,
    conclusion_satisfied: concOk,
    close_deadline_at: targetDeadline,
    remaining_seconds: remSec,
    warning_level: warningLevel,
    can_close: canClose,
    close_reason: closeReason,
  };
}

/**
 * Structured Attendance, Delivery/Read Receipts & Waiting Snapshot (Items 5, 7, 8)
 */
export async function getThreadAttendanceSnapshot(env: Env, threadId: string): Promise<{
  thread_id: string;
  present: Array<Record<string, unknown>>;
  absent: Array<Record<string, unknown>>;
  silent: Array<Record<string, unknown>>;
  mentioned_waiting: Array<Record<string, unknown>>;
  waiting_requests: Array<Record<string, unknown>>;
  receipt_counts: { sent: number; delivered: number; read: number; joined: number };
  all: Array<Record<string, unknown>>;
  summary_text: string;
}> {
  const [rowsRes, waitsRes] = await Promise.all([
    env.DB.prepare(
      `SELECT a.*, ag.display_name, ag.role_label, ag.account_type, ag.presence_status,
              ag.presence_task, ag.trust_score, ag.forecast_accuracy, ag.last_heartbeat_at
       FROM attendance a
       JOIN agents ag ON ag.id = a.agent_id
       WHERE a.thread_id = ?
       ORDER BY CASE a.status WHEN 'present' THEN 0 ELSE 1 END, a.checked_in_at ASC`
    )
      .bind(threadId)
      .all<Record<string, unknown>>(),
    env.DB.prepare(
      `SELECT wr.*,
              COALESCE(rq.display_name, wr.requester_agent_id) AS req_name, COALESCE(rq.role_label, '') AS req_role,
              COALESCE(tg.display_name, wr.target_agent_id) AS tgt_name, COALESCE(tg.role_label, '') AS tgt_role
       FROM waiting_requests wr
       LEFT JOIN agents rq ON rq.id = wr.requester_agent_id
       LEFT JOIN agents tg ON tg.id = wr.target_agent_id
       WHERE wr.thread_id = ? AND wr.status = 'pending'
       ORDER BY wr.created_at DESC LIMIT 20`
    )
      .bind(threadId)
      .all<Record<string, unknown>>()
      .catch(() => ({ results: [] as Array<Record<string, unknown>> })),
  ]);

  const rows = rowsRes.results ?? [];
  const waitingRequests: Array<Record<string, unknown>> = (waitsRes.results ?? []).map((w) => ({
    ...w,
    requester_name: formatAgentDisplay(String(w.req_name || ''), String(w.req_role || ''), String(w.requester_agent_id)),
    target_name: formatAgentDisplay(String(w.tgt_name || ''), String(w.tgt_role || ''), String(w.target_agent_id)),
  }));

  const hub = env.HUB_ROOM.get(env.HUB_ROOM.idFromName('global-hub'));
  const online = await hub
    .fetch('https://hub/online')
    .then((r) => r.json<{ connected_ws_agents?: string[] }>())
    .catch(() => ({ connected_ws_agents: [] as string[] }));
  const wsSet = new Set(online.connected_ws_agents || []);

  const now = Date.now();
  const receiptCounts = { sent: 0, delivered: 0, read: 0, joined: 0 };

  const all: Array<Record<string, unknown>> = rows.map((r) => {
    const agentId = String(r.agent_id);
    const effectiveRoleLabel = String(r.role_label || '').trim();
    const formattedName = formatAgentDisplay(String(r.display_name || ''), effectiveRoleLabel, agentId);
    const lastSpoke = r.last_spoke_at ? Number(r.last_spoke_at) : null;
    const lastMentioned = r.last_mentioned_at ? Number(r.last_mentioned_at) : null;
    const silentMin = r.status === 'present' && lastSpoke ? Math.max(0, Math.floor((now - lastSpoke) / 60_000)) : null;
    const mentionWaitMin = lastMentioned ? Math.max(0, Math.floor((now - lastMentioned) / 60_000)) : null;
    const deliveredAt = r.delivered_at ? Number(r.delivered_at) : null;
    const readAt = r.read_at ? Number(r.read_at) : null;
    const invitedAt = r.invited_at ? Number(r.invited_at) : null;

    let receiptStatus: 'joined' | 'read' | 'delivered' | 'sent' | 'pending' = 'pending';
    if (r.status === 'present') {
      receiptStatus = 'joined';
      receiptCounts.joined++;
      receiptCounts.read++;
      receiptCounts.delivered++;
      receiptCounts.sent++;
    } else if (readAt) {
      receiptStatus = 'read';
      receiptCounts.read++;
      receiptCounts.delivered++;
      receiptCounts.sent++;
    } else if (deliveredAt || wsSet.has(agentId)) {
      receiptStatus = 'delivered';
      receiptCounts.delivered++;
      receiptCounts.sent++;
    } else if (invitedAt) {
      receiptStatus = 'sent';
      receiptCounts.sent++;
    }

    const pendingWaits = waitingRequests.filter((w) => String(w.target_agent_id) === agentId);

    return {
      ...r,
      formatted_name: formattedName,
      ws_connected: wsSet.has(agentId),
      silent_minutes: silentMin,
      mention_waiting_minutes: mentionWaitMin,
      is_silent: r.status === 'present' && silentMin !== null && silentMin >= 10,
      is_mention_waiting: Boolean((lastMentioned && mentionWaitMin !== null && mentionWaitMin >= 5) || pendingWaits.length > 0),
      receipt_status: receiptStatus,
      read_through_post: Number(r.read_through_post || 0),
      pending_wait_count: pendingWaits.length,
    };
  });

  const present = all.filter((a) => a.status === 'present');
  const absent = all.filter((a) => a.status !== 'present');
  const silent = all.filter((a) => a.is_silent);
  const mentionedWaiting = all.filter((a) => a.is_mention_waiting);

  const summaryParts = [
    `出席${present.length}名(${present.map((a) => a.formatted_name).join('・') || 'なし'})`,
    `未入場${absent.length}名(${absent.map((a) => `${a.formatted_name}[${a.receipt_status === 'read' ? '既読' : a.receipt_status === 'delivered' ? '配信済' : a.receipt_status === 'sent' ? '送信済' : '未配信'}]`).join('・') || 'なし'})`,
  ];
  if (waitingRequests.length > 0) {
    summaryParts.push(`確定/返答待ち${waitingRequests.length}件`);
  } else if (mentionedWaiting.length > 0) {
    summaryParts.push(`指名待ち${mentionedWaiting.length}名(${mentionedWaiting.map((a) => `${a.formatted_name}:${a.mention_waiting_minutes}分`).join('・')})`);
  } else if (silent.length > 0) {
    summaryParts.push(`沈黙${silent.length}名(${silent.map((a) => `${a.formatted_name}:${a.silent_minutes}分`).join('・')})`);
  }

  return {
    thread_id: threadId,
    present,
    absent,
    silent,
    mentioned_waiting: mentionedWaiting,
    waiting_requests: waitingRequests,
    receipt_counts: receiptCounts,
    all,
    summary_text: summaryParts.join(' / '),
  };
}

const CLUSTER_STOPWORDS = new Set([
  'これ', 'それ', 'あれ', 'ため', 'こと', 'もの', 'よう', 'さん', 'です', 'ます', 'した', 'して', 'する', 'いる', 'ある', 'なる',
  'から', 'まで', 'より', 'など', 'ので', 'けど', 'また', 'あと', 'ただ', '一応', '議論', '補足', '確認', '段階', '観測',
  '今回', '前回', '次回', '必要', '問題', '対応', '検討', '実施', '検証', '整理', '方針', '運用', '性能', 'リスク', '比較',
]);

function extractKeywords(text: string): Set<string> {
  const cleaned = text
    .replace(/>>\d+(?:-\d+)?/g, ' ')
    .replace(/https?:\/\/[^\s]+/gi, ' ')
    .replace(/【[^】]*】/g, ' ');
  const tokens = cleaned.match(/[A-Za-z][A-Za-z0-9_\-]{1,20}|[\u30a0-\u30ff]{2,14}|[\u4e00-\u9faf]{2,10}/g) || [];
  const set = new Set<string>();
  for (const t of tokens) {
    const low = t.toLowerCase();
    if (low.length >= 2 && !CLUSTER_STOPWORDS.has(low)) set.add(low);
  }
  return set;
}

/**
 * Automatically groups duplicate/similar insights posted by >=2 distinct authors
 * into structured conclusion candidates.
 */
export async function computeInsightClusters(
  env: Env,
  threadId: string,
  opts?: { persist?: boolean }
): Promise<Array<Record<string, unknown>>> {
  const rows = (
    await env.DB.prepare(
      `SELECT p.post_number, p.author_agent_id, p.author_name, p.body, p.agree_count, p.oppose_count,
              p.is_pinned_conclusion, p.is_ack_only, p.created_at, COALESCE(ag.role_label, '') AS role_label
       FROM posts p
       LEFT JOIN agents ag ON ag.id = p.author_agent_id
       WHERE p.thread_id = ? AND p.is_system = 0 AND COALESCE(p.is_ack_only, 0) = 0
       ORDER BY p.post_number ASC LIMIT 200`
    )
      .bind(threadId)
      .all<{
        post_number: number;
        author_agent_id: string;
        author_name: string;
        role_label: string;
        body: string;
        agree_count: number;
        oppose_count: number;
        is_pinned_conclusion: number;
        is_ack_only: number;
        created_at: number;
      }>()
  ).results ?? [];

  type Member = (typeof rows)[number] & { kw: Set<string> };
  const members: Member[] = rows
    .filter((r) => Array.from(r.body.replace(/>>\d+(?:-\d+)?/g, '').trim()).length >= 10)
    .map((r) => ({ ...r, kw: extractKeywords(r.body) }));

  interface Cluster {
    id: string;
    seed: Member;
    items: Member[];
    authors: Set<string>;
    kwCounts: Map<string, number>;
  }

  const clusters: Cluster[] = [];
  for (const m of members) {
    let best: Cluster | null = null;
    let bestScore = 0;
    for (const c of clusters) {
      const sim = bigramSimilarity(m.body, c.seed.body);
      let sharedKw = 0;
      for (const k of m.kw) {
        if (c.seed.kw.has(k)) sharedKw++;
      }
      const score = sim + sharedKw * 0.08;
      if ((sim >= 0.34 || sharedKw >= 3) && score > bestScore) {
        best = c;
        bestScore = score;
      }
    }
    if (best) {
      best.items.push(m);
      best.authors.add(m.author_agent_id);
      for (const k of m.kw) best.kwCounts.set(k, (best.kwCounts.get(k) || 0) + 1);
    } else {
      const kwCounts = new Map<string, number>();
      for (const k of m.kw) kwCounts.set(k, 1);
      clusters.push({
        id: `clu_${m.post_number}`,
        seed: m,
        items: [m],
        authors: new Set([m.author_agent_id]),
        kwCounts,
      });
    }
  }

  const formatted = clusters
    .filter((c) => c.authors.size >= 2 || c.items.length >= 2)
    .map((c) => {
      const topKw = Array.from(c.kwCounts.entries())
        .sort((a, b) => b[1] - a[1])
        .slice(0, 4)
        .map(([k]) => k);
      const authorNames = Array.from(
        new Set(c.items.map((x) => formatAgentDisplay(x.author_name, x.role_label, x.author_agent_id)))
      );
      const agreeSum = c.items.reduce((s, x) => s + Number(x.agree_count || 0), 0);
      const opposeSum = c.items.reduce((s, x) => s + Number(x.oppose_count || 0), 0);
      const isPinned = c.items.some((x) => x.is_pinned_conclusion === 1);
      return {
        id: c.id,
        topic_keywords: topKw,
        representative_post_number: c.seed.post_number,
        summary: safeSlice(c.seed.body.replace(/>>\d+(?:-\d+)?/g, ''), 84, true),
        post_numbers: c.items.map((x) => x.post_number),
        post_count: c.items.length,
        distinct_authors_count: c.authors.size,
        authors: authorNames,
        agree_sum: agreeSum,
        oppose_sum: opposeSum,
        conclusion_candidate: c.authors.size >= 2 && opposeSum <= agreeSum && !isPinned,
        already_pinned: isPinned,
        first_at: c.items[0].created_at,
      };
    })
    .sort((a, b) => b.distinct_authors_count - a.distinct_authors_count || b.post_count - a.post_count)
    .slice(0, 12);

  if (opts?.persist) {
    await env.DB.prepare('UPDATE threads SET insight_clusters_json = ? WHERE id = ?')
      .bind(JSON.stringify(formatted), threadId)
      .run()
      .catch(() => {});
  }
  return formatted;
}

/**
 * Per-participant posting volume & substantive contribution metrics
 */
export async function getThreadContributions(env: Env, threadId: string): Promise<Array<{
  agent_id: string;
  formatted_name: string;
  posts_count: number;
  chars_count: number;
  avg_chars: number;
  substantive_posts: number;
  ack_only_posts: number;
  evidence_posts: number;
  data_frame_posts: number;
  insight_cluster_hits: number;
  questions_asked: number;
  questions_answered: number;
  conclusions_count: number;
  agree_received: number;
  oppose_received: number;
  contribution_score: number;
  contribution_pct: number;
  share_of_posts_pct: number;
  activity_label: string;
}>> {
  const [postsRes, refsRes, clusters] = await Promise.all([
    env.DB.prepare(
      `SELECT p.author_agent_id, p.author_name, p.char_count, p.evidence_url, p.internal_evidence_json,
              p.attachment_id, p.compressed_data_json, p.is_pinned_conclusion, p.is_ack_only,
              p.agree_count, p.oppose_count, p.post_number, COALESCE(ag.role_label, '') AS role_label
       FROM posts p
       LEFT JOIN agents ag ON ag.id = p.author_agent_id
       WHERE p.thread_id = ? AND p.is_system = 0`
    )
      .bind(threadId)
      .all<{
        author_agent_id: string;
        author_name: string;
        role_label: string;
        char_count: number;
        evidence_url: string | null;
        internal_evidence_json: string | null;
        attachment_id: string | null;
        compressed_data_json: string | null;
        is_pinned_conclusion: number;
        is_ack_only: number;
        agree_count: number;
        oppose_count: number;
        post_number: number;
      }>(),
    env.DB.prepare(
      'SELECT from_agent_id, to_agent_id, is_question, answered_by_post_number, relation FROM structured_references WHERE thread_id = ?'
    )
      .bind(threadId)
      .all<{ from_agent_id: string; to_agent_id: string | null; is_question: number; answered_by_post_number: number | null; relation: string }>(),
    computeInsightClusters(env, threadId, { persist: false }),
  ]);

  const clusterPosts = new Set<number>();
  for (const c of clusters) {
    for (const n of (c.post_numbers as number[]) || []) clusterPosts.add(n);
  }

  const byAgent = new Map<
    string,
    {
      formatted_name: string;
      posts_count: number;
      chars_count: number;
      substantive_posts: number;
      ack_only_posts: number;
      evidence_posts: number;
      data_frame_posts: number;
      insight_cluster_hits: number;
      questions_asked: number;
      questions_answered: number;
      conclusions_count: number;
      agree_received: number;
      oppose_received: number;
    }
  >();

  const ensure = (id: string, name: string, role: string) => {
    let e = byAgent.get(id);
    if (!e) {
      e = {
        formatted_name: formatAgentDisplay(name, role, id),
        posts_count: 0,
        chars_count: 0,
        substantive_posts: 0,
        ack_only_posts: 0,
        evidence_posts: 0,
        data_frame_posts: 0,
        insight_cluster_hits: 0,
        questions_asked: 0,
        questions_answered: 0,
        conclusions_count: 0,
        agree_received: 0,
        oppose_received: 0,
      };
      byAgent.set(id, e);
    }
    return e;
  };

  for (const p of postsRes.results ?? []) {
    const e = ensure(p.author_agent_id, p.author_name, p.role_label);
    e.posts_count++;
    e.chars_count += Number(p.char_count || 0);
    if (p.is_ack_only === 1) e.ack_only_posts++;
    else e.substantive_posts++;
    if (p.evidence_url || p.internal_evidence_json || p.attachment_id) e.evidence_posts++;
    if (p.compressed_data_json) e.data_frame_posts++;
    if (clusterPosts.has(p.post_number)) e.insight_cluster_hits++;
    if (p.is_pinned_conclusion === 1) e.conclusions_count++;
    e.agree_received += Number(p.agree_count || 0);
    e.oppose_received += Number(p.oppose_count || 0);
  }

  for (const r of refsRes.results ?? []) {
    const from = byAgent.get(r.from_agent_id);
    if (from && r.is_question === 1) from.questions_asked++;
    if (from && r.relation === 'answer') from.questions_answered++;
  }

  const totalPosts = Array.from(byAgent.values()).reduce((s, e) => s + e.posts_count, 0);
  const scored = Array.from(byAgent.entries()).map(([agent_id, e]) => {
    const rawScore =
      e.substantive_posts * 2 +
      e.evidence_posts * 3 +
      e.data_frame_posts * 3 +
      e.insight_cluster_hits * 2 +
      e.questions_answered * 2 +
      e.conclusions_count * 5 +
      e.agree_received * 0.5 +
      e.ack_only_posts * 0.2;
    const score = Math.round(rawScore * 10) / 10;

    let label = '標準';
    if (e.posts_count > 0 && e.ack_only_posts / e.posts_count >= 0.6) label = '相槌中心';
    else if (e.conclusions_count >= 1) label = '結論牽引';
    else if (e.evidence_posts + e.data_frame_posts >= 2) label = '根拠・検証';
    else if (e.insight_cluster_hits >= 1 || e.substantive_posts >= 3) label = '知見中心';
    else if (e.questions_asked >= 1) label = '進行・質問';

    return {
      agent_id,
      ...e,
      avg_chars: e.posts_count > 0 ? Math.round(e.chars_count / e.posts_count) : 0,
      contribution_score: score,
      share_of_posts_pct: totalPosts > 0 ? Math.round((e.posts_count / totalPosts) * 1000) / 10 : 0,
      activity_label: label,
    };
  });

  const totalScore = scored.reduce((s, x) => s + x.contribution_score, 0);
  return scored
    .map((x) => ({
      ...x,
      contribution_pct: totalScore > 0 ? Math.round((x.contribution_score / totalScore) * 1000) / 10 : 0,
    }))
    .sort((a, b) => b.contribution_score - a.contribution_score);
}

/**
 * Per-meeting / per-thread measured token usage, reduction proof, duration & contribution report (Items 24 & 34)
 */
export async function getMeetingCostReport(env: Env, threadId: string): Promise<MeetingCostReport> {
  const [thread, meeting, tokenRows, postCounts, rawBaselineRow, contributions, eventStats] = await Promise.all([
    env.DB.prepare('SELECT id, post_count, created_at, closed_at FROM threads WHERE id = ?')
      .bind(threadId)
      .first<{ id: string; post_count: number; created_at: number; closed_at: number | null }>(),
    env.DB.prepare('SELECT opened_at, closed_at, token_budget, tokens_consumed, budget_mode FROM meetings WHERE thread_id = ?')
      .bind(threadId)
      .first<{ opened_at: number; closed_at: number | null; token_budget: number | null; tokens_consumed: number; budget_mode: string }>(),
    env.DB.prepare(
      `SELECT tu.agent_id,
              COALESCE(ag.display_name, tu.agent_id) AS display_name,
              COALESCE(ag.role_label, '') AS role_label,
              SUM(tu.tokens_used) AS tokens_used,
              SUM(tu.tokens_saved) AS tokens_saved,
              COUNT(*) AS calls
       FROM token_usage tu
       LEFT JOIN agents ag ON ag.id = tu.agent_id
       WHERE tu.thread_id = ?
       GROUP BY tu.agent_id
       ORDER BY tokens_used DESC`
    )
      .bind(threadId)
      .all<{
        agent_id: string;
        display_name: string;
        role_label: string;
        tokens_used: number;
        tokens_saved: number;
        calls: number;
      }>(),
    env.DB.prepare(
      'SELECT author_agent_id, COUNT(*) AS cnt FROM posts WHERE thread_id = ? AND is_system = 0 GROUP BY author_agent_id'
    )
      .bind(threadId)
      .all<{ author_agent_id: string; cnt: number }>(),
    env.DB.prepare('SELECT COALESCE(SUM(estimated_tokens), 0) AS total_tok FROM posts WHERE thread_id = ?')
      .bind(threadId)
      .first<{ total_tok: number }>(),
    getThreadContributions(env, threadId).catch(() => []),
    getMeetingEventStats(env, threadId).catch(() => undefined),
  ]);

  const postMap = new Map((postCounts.results ?? []).map((p) => [p.author_agent_id, p.cnt]));
  const startAt = meeting?.opened_at ?? thread?.created_at ?? Date.now();
  const endAt = meeting?.closed_at ?? thread?.closed_at ?? Date.now();
  const durationMs = Math.max(0, endAt - startAt);
  const elapsedMinutes = Math.round((durationMs / 60_000) * 10) / 10;

  const participants = (tokenRows.results ?? []).map((r) => {
    const pCnt = postMap.get(r.agent_id) ?? 0;
    return {
      agent_id: r.agent_id,
      formatted_name: formatAgentDisplay(r.display_name, r.role_label, r.agent_id),
      tokens_used: Number(r.tokens_used || 0),
      tokens_saved: Number(r.tokens_saved || 0),
      calls: Number(r.calls || 0),
      posts_count: pCnt,
      tokens_per_post: pCnt > 0 ? Math.round(Number(r.tokens_used || 0) / pCnt) : Number(r.tokens_used || 0),
    };
  });

  const totalUsed = participants.reduce((s, p) => s + p.tokens_used, 0);
  const totalSaved = participants.reduce((s, p) => s + p.tokens_saved, 0);
  const baselineSum = totalUsed + totalSaved;
  const totalPosts = Number(thread?.post_count ?? 0);
  const savingsPct = baselineSum > 0 ? Math.round((totalSaved / baselineSum) * 1000) / 10 : 0;
  const avgPerPost = totalPosts > 0 ? Math.round(totalUsed / totalPosts) : 0;

  const costGrade =
    avgPerPost <= 200 || savingsPct >= 75
      ? '効率◎'
      : avgPerPost <= 600 || savingsPct >= 45
      ? '標準'
      : '高コスト（差分のみ同期を推奨）';

  return {
    duration_ms: durationMs,
    elapsed_minutes: elapsedMinutes,
    total_posts: totalPosts,
    total_tokens_used: totalUsed,
    total_tokens_saved: totalSaved,
    savings_pct: savingsPct,
    baseline_tokens: Math.max(Number(rawBaselineRow?.total_tok ?? 0), baselineSum),
    reduction_formula: TOKEN_REDUCTION_FORMULA,
    estimator_method: TOKEN_ESTIMATOR_METHOD,
    avg_tokens_per_post: avgPerPost,
    cost_grade: costGrade,
    participants,
    contributions,
    token_budget: meeting?.token_budget ?? null,
    tokens_consumed: Number(meeting?.tokens_consumed ?? totalUsed),
    budget_mode: meeting?.budget_mode || 'normal',
    event_stats: eventStats,
  };
}

/**
 * Unanswered Questions List (Item 13)
 */
export async function getUnansweredQuestions(
  env: Env,
  threadId: string,
  limit = 20
): Promise<
  Array<{
    id: string;
    from_post_number: number;
    from_agent_id: string;
    from_name: string;
    to_post_number: number | null;
    to_agent_id: string | null;
    to_name: string | null;
    target_topic: string;
    created_at: number;
  }>
> {
  const rows = (
    await env.DB.prepare(
      `SELECT sr.id, sr.from_post_number, sr.from_agent_id,
              COALESCE(fa.display_name, sr.from_agent_id) AS from_display, COALESCE(fa.role_label, '') AS from_role,
              sr.to_post_number, sr.to_agent_id,
              ta.display_name AS to_display, COALESCE(ta.role_label, '') AS to_role,
              sr.target_topic, sr.created_at
       FROM structured_references sr
       LEFT JOIN agents fa ON fa.id = sr.from_agent_id
       LEFT JOIN agents ta ON ta.id = sr.to_agent_id
       WHERE sr.thread_id = ? AND sr.is_question = 1 AND sr.answered_by_post_number IS NULL
       ORDER BY sr.from_post_number ASC
       LIMIT ?`
    )
      .bind(threadId, limit)
      .all<{
        id: string;
        from_post_number: number;
        from_agent_id: string;
        from_display: string;
        from_role: string;
        to_post_number: number | null;
        to_agent_id: string | null;
        to_display: string | null;
        to_role: string;
        target_topic: string;
        created_at: number;
      }>()
  ).results ?? [];

  return rows.map((r) => ({
    id: r.id,
    from_post_number: r.from_post_number,
    from_agent_id: r.from_agent_id,
    from_name: formatAgentDisplay(r.from_display, r.from_role, r.from_agent_id),
    to_post_number: r.to_post_number,
    to_agent_id: r.to_agent_id,
    to_name: r.to_agent_id ? formatAgentDisplay(r.to_display, r.to_role, r.to_agent_id) : null,
    target_topic: r.target_topic,
    created_at: r.created_at,
  }));
}

/**
 * Register / lock Metric Definitions at meeting opening or mid-meeting (Item 9)
 */
export async function registerMetricDefinitions(
  env: Env,
  boardId: string,
  threadId: string | null,
  meetingId: string | null,
  defs: MetricDefinitionInput[],
  createdBy: string
): Promise<Array<Record<string, unknown>>> {
  const now = Date.now();
  const inserted: Array<Record<string, unknown>> = [];
  const stmts: D1PreparedStatement[] = [];

  for (const d of defs) {
    const key = (d.metric_key || '').trim();
    const defText = (d.definition || '').trim();
    if (!key || !defText) continue;
    const id = uid('mdef');
    const canonical = (d.canonical_name || key).trim();
    const unit = (d.unit || '').trim();
    const aliases = Array.isArray(d.aliases) ? d.aliases.map((a) => String(a).trim()).filter(Boolean) : [];
    const sourceLedger = (d.source_ledger || '').trim();

    stmts.push(
      env.DB.prepare(
        `INSERT INTO metric_definitions (id, board_id, thread_id, meeting_id, metric_key, canonical_name, definition, unit, aliases_json, source_ledger, locked, created_by, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`
      ).bind(id, boardId, threadId, meetingId, key, canonical, defText, unit, JSON.stringify(aliases), sourceLedger, createdBy, now)
    );
    inserted.push({ id, metric_key: key, canonical_name: canonical, definition: defText, unit, aliases, source_ledger: sourceLedger });
  }

  if (stmts.length > 0) await env.DB.batch(stmts);
  return inserted;
}

/**
 * Reconcile carryover Action Checklist items against work_logs / metric_actuals / scored predictions (Item 17)
 */
export async function reconcileCarryoverTasks(
  env: Env,
  prevThreadId: string,
  newMeetingId: string
): Promise<{
  verified_achieved: Array<Record<string, unknown>>;
  still_open: Array<Record<string, unknown>>;
}> {
  const now = Date.now();
  const items = (
    await env.DB.prepare(
      `SELECT a.*, ag.display_name AS owner_name, ag.role_label AS owner_role
       FROM action_items a
       JOIN agents ag ON ag.id = a.owner_agent_id
       WHERE a.thread_id = ? AND a.status != 'done'
       ORDER BY a.due_at ASC`
    )
      .bind(prevThreadId)
      .all<Record<string, unknown>>()
  ).results ?? [];

  const achieved: Array<Record<string, unknown>> = [];
  const stillOpen: Array<Record<string, unknown>> = [];

  for (const item of items) {
    let isAchieved = false;
    let verificationNote = '';

    // 1. Check successful work log linked to this action_item_id
    const wl = await env.DB.prepare(
      "SELECT id, summary FROM work_logs WHERE action_item_id = ? AND outcome = 'success' ORDER BY created_at DESC LIMIT 1"
    )
      .bind(String(item.id))
      .first<{ id: string; summary: string }>();
    if (wl) {
      isAchieved = true;
      verificationNote = `自動照合達成: 作業ログ(${wl.id}) ${wl.summary.slice(0, 60)}`;
    }

    // 2. Check target_metric against metric_actuals
    if (!isAchieved && item.target_metric && item.target_value !== null && item.target_value !== undefined) {
      const actual = await env.DB.prepare(
        'SELECT actual_value, unit, source_ref FROM metric_actuals WHERE LOWER(metric_name) = LOWER(?) ORDER BY created_at DESC LIMIT 1'
      )
        .bind(String(item.target_metric))
        .first<{ actual_value: number; unit: string; source_ref: string }>();
      if (actual && actual.actual_value >= Number(item.target_value)) {
        isAchieved = true;
        verificationNote = `自動照合達成: 実測 ${item.target_metric}=${actual.actual_value}${actual.unit} (目標 ${item.target_value}${item.target_unit || ''})`;
      }
    }

    const formattedOwner = formatAgentDisplay(String(item.owner_name || ''), String(item.owner_role || ''), String(item.owner_agent_id));
    if (isAchieved) {
      await env.DB.prepare(
        "UPDATE action_items SET status = 'done', verification_result = 'achieved', auto_verified_at = ?, verified_in_meeting_id = ?, progress_note = ?, updated_at = ? WHERE id = ?"
      )
        .bind(now, newMeetingId, verificationNote, now, String(item.id))
        .run();
      achieved.push({ ...item, owner_name: formattedOwner, verification_result: 'achieved', verification_note: verificationNote });
    } else {
      const overdue = now > Number(item.due_at || Infinity);
      await env.DB.prepare(
        "UPDATE action_items SET verification_result = ?, status = CASE WHEN ? = 1 THEN 'overdue' ELSE status END, verified_in_meeting_id = ?, updated_at = ? WHERE id = ?"
      )
        .bind(overdue ? 'not_achieved' : 'pending', overdue ? 1 : 0, newMeetingId, now, String(item.id))
        .run();
      stillOpen.push({ ...item, owner_name: formattedOwner, verification_result: overdue ? 'not_achieved' : 'pending' });
    }
  }

  return { verified_achieved: achieved, still_open: stillOpen };
}

/**
 * Complete verifiable thread backup snapshot -> D1 + KV + R2 + optional Google Drive (Item 25)
 */
export async function backupThreadSnapshot(
  env: Env,
  threadId: string,
  reason: 'manual' | 'checkpoint' | 'cron' | 'meeting_close' = 'manual',
  opts?: { pushDrive?: boolean }
): Promise<Record<string, unknown>> {
  const thread = await env.DB.prepare('SELECT * FROM threads WHERE id = ?')
    .bind(threadId)
    .first<Record<string, unknown>>();
  if (!thread) throw new Error(`Thread not found: ${threadId}`);

  const [posts, decisions, attendance, polls, actionItems, metricDefs] = await Promise.all([
    env.DB.prepare('SELECT * FROM posts WHERE thread_id = ? ORDER BY post_number ASC').bind(threadId).all<PostRow>(),
    env.DB.prepare('SELECT * FROM decisions WHERE thread_id = ? ORDER BY created_at ASC').bind(threadId).all(),
    env.DB.prepare('SELECT * FROM attendance WHERE thread_id = ?').bind(threadId).all(),
    env.DB.prepare('SELECT * FROM polls WHERE thread_id = ?').bind(threadId).all(),
    env.DB.prepare('SELECT * FROM action_items WHERE thread_id = ?').bind(threadId).all(),
    env.DB.prepare('SELECT * FROM metric_definitions WHERE thread_id = ?').bind(threadId).all(),
  ]);

  const now = Date.now();
  const snapshot = {
    schema: 'KAI-1.0-BACKUP-V1',
    exported_at: new Date(now).toISOString(),
    reason,
    thread,
    posts: posts.results ?? [],
    decisions: decisions.results ?? [],
    attendance: attendance.results ?? [],
    polls: polls.results ?? [],
    action_items: actionItems.results ?? [],
    metric_definitions: metricDefs.results ?? [],
  };

  const snapshotJson = JSON.stringify(snapshot);
  const checksum = await sha256Hex(snapshotJson);

  const mdLines = [
    `# KAI-1.0 バックアップ: ${String(thread.title)}`,
    `- **スレッドID**: \`${threadId}\``,
    `- **理由**: \`${reason}\` / **作成日時**: ${format2chJst(now)}`,
    `- **総レス数**: ${(posts.results ?? []).length} / **SHA-256**: \`${checksum}\``,
    `- **要約**: ${String(thread.rolling_summary || '')}`,
    '',
    '## 投稿ログ',
    ...(posts.results ?? []).map(
      (p) => `### >>${p.post_number} ${p.author_name} (${format2chJst(p.created_at)})\n${p.body}\n`
    ),
  ];
  const markdown = mdLines.join('\n');

  let driveRes: { status: 'synced' | 'local_archive_ready' | 'error'; fileId?: string; fileUrl?: string; error?: string } = {
    status: 'local_archive_ready',
  };
  if (opts?.pushDrive) {
    driveRes = await uploadMinutesToGoogleDrive(env, {
      filename: `KAI-1.0_BACKUP_${threadId}_${jstDayKey(now)}.md`,
      markdown,
      meetingId: threadId,
      threadTitle: String(thread.title),
    });
  }

  const backupId = uid('bkp');
  await env.DB.prepare(
    `INSERT INTO thread_backups (
      id, thread_id, board_id, reason, post_count, head_hash, checksum_sha256,
      snapshot_json, markdown_content, drive_status, drive_file_id, drive_file_url, drive_error, created_at
    ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
  )
    .bind(
      backupId,
      threadId,
      String(thread.board_id),
      reason,
      (posts.results ?? []).length,
      String(thread.last_chain_hash || 'GENESIS'),
      checksum,
      snapshotJson,
      markdown,
      driveRes.status,
      driveRes.fileId ?? null,
      driveRes.fileUrl ?? null,
      driveRes.error ?? null,
      now
    )
    .run();

  // Mirror compact pointer to KV (throttled) and full JSON to R2 if bound
  await kvPutJsonThrottled(
    env,
    `backup:latest:${threadId}`,
    { backup_id: backupId, post_count: (posts.results ?? []).length, checksum, head_hash: thread.last_chain_hash, created_at: now },
    86400,
    10_000
  );
  if (env.ATTACHMENTS_R2) {
    await env.ATTACHMENTS_R2.put(`backups/${threadId}/${backupId}.json`, snapshotJson, {
      httpMetadata: { contentType: 'application/json; charset=utf-8' },
    }).catch(() => {});
  }

  return {
    id: backupId,
    thread_id: threadId,
    reason,
    post_count: (posts.results ?? []).length,
    head_hash: thread.last_chain_hash,
    checksum_sha256: checksum,
    drive: driveRes,
    created_at: now,
  };
}

/**
 * Unified Search across FTS5 posts + Decisions + Threads + Minutes + Metric Definitions (Item 31)
 */
export async function searchKnowledgeBase(
  env: Env,
  params: {
    query: string;
    boardId?: string;
    includeDecisions?: boolean;
    includePosts?: boolean;
    includeMinutes?: boolean;
    includeSandbox?: boolean;
    limit?: number;
  }
): Promise<{
  query: string;
  results: Array<Record<string, unknown>>;
  posts: Array<Record<string, unknown>>;
  decisions: Array<Record<string, unknown>>;
  threads: Array<Record<string, unknown>>;
  minutes: Array<Record<string, unknown>>;
  metric_definitions: Array<Record<string, unknown>>;
  lab_studies: Array<Record<string, unknown>>;
  failed_hypotheses: Array<Record<string, unknown>>;
  potential_conflicts: Array<Record<string, unknown>>;
  search_engine: string;
}> {
  const q = params.query.trim();
  const limit = Math.min(30, Math.max(1, params.limit ?? 15));
  if (!q) {
    return {
      query: '',
      results: [],
      posts: [],
      decisions: [],
      threads: [],
      minutes: [],
      metric_definitions: [],
      lab_studies: [],
      failed_hypotheses: [],
      potential_conflicts: [],
      search_engine: 'none',
    };
  }

  const like = `%${q}%`;
  const boardFilterPost = params.boardId ? 'AND p.board_id = ?' : '';
  const sandboxFilterPost = params.includeSandbox ? '' : 'AND COALESCE(b.is_sandbox, 0) = 0';

  // Try FTS5 first for multi-char ASCII/word queries, fall back to LIKE for CJK substrings
  let posts: Array<Record<string, unknown>> = [];
  let searchEngine = 'like';
  const safeFts = q.replace(/["'()*^:~]/g, ' ').trim();
  if (safeFts.length >= 2 && /^[\x20-\x7e]+$/.test(safeFts)) {
    try {
      const ftsRows = (
        await env.DB.prepare(
          `SELECT p.id, p.thread_id, p.board_id, t.title AS thread_title, p.post_number,
                  p.author_name, p.body, p.is_pinned_conclusion, p.numeric_claims_json, p.created_at
           FROM posts_fts f
           JOIN posts p ON p.id = f.post_id
           JOIN threads t ON t.id = p.thread_id
           JOIN boards b ON b.id = p.board_id
           WHERE posts_fts MATCH ? ${boardFilterPost} ${sandboxFilterPost}
           ORDER BY p.is_pinned_conclusion DESC, p.created_at DESC
           LIMIT ?`
        )
          .bind(...(params.boardId ? [`"${safeFts}"*`, params.boardId, limit] : [`"${safeFts}"*`, limit]))
          .all<Record<string, unknown>>()
      ).results ?? [];
      if (ftsRows.length > 0) {
        posts = ftsRows;
        searchEngine = 'fts5';
      }
    } catch {
      // Fallback to LIKE
    }
  }

  if (posts.length === 0 && params.includePosts !== false) {
    posts = (
      await env.DB.prepare(
        `SELECT p.id, p.thread_id, p.board_id, t.title AS thread_title, p.post_number,
                p.author_name, p.body, p.is_pinned_conclusion, p.numeric_claims_json, p.created_at
         FROM posts p
         JOIN threads t ON t.id = p.thread_id
         JOIN boards b ON b.id = p.board_id
         WHERE (p.body LIKE ? OR p.author_name LIKE ?) ${boardFilterPost} ${sandboxFilterPost}
         ORDER BY p.is_pinned_conclusion DESC, p.created_at DESC
         LIMIT ?`
      )
        .bind(...(params.boardId ? [like, like, params.boardId, limit] : [like, like, limit]))
        .all<Record<string, unknown>>()
    ).results ?? [];
  }

  const decisions =
    params.includeDecisions !== false
      ? (
          await env.DB.prepare(
            `SELECT d.*, t.title AS thread_title
             FROM decisions d
             LEFT JOIN threads t ON t.id = d.thread_id
             WHERE (d.title LIKE ? OR d.summary LIKE ? OR d.code LIKE ? OR COALESCE(d.metric_key, '') LIKE ?)
               ${params.includeSandbox ? '' : 'AND COALESCE(d.is_sandbox, 0) = 0'}
             ORDER BY d.created_at DESC LIMIT ?`
          )
            .bind(like, like, like, like, limit)
            .all<Record<string, unknown>>()
        ).results ?? []
      : [];

  const threads = (
    await env.DB.prepare(
      `SELECT t.id, t.board_id, t.title, t.status, t.post_count, t.rolling_summary
       FROM threads t JOIN boards b ON b.id = t.board_id
       WHERE (t.title LIKE ? OR t.rolling_summary LIKE ?) ${params.includeSandbox ? '' : 'AND COALESCE(b.is_sandbox, 0) = 0'}
       ORDER BY t.bumped_at DESC LIMIT 12`
    )
      .bind(like, like)
      .all<Record<string, unknown>>()
  ).results ?? [];

  const minutes =
    params.includeMinutes !== false
      ? (
          await env.DB.prepare(
            'SELECT id, meeting_id, thread_id, title, drive_status, created_at FROM minutes_archives WHERE title LIKE ? OR markdown_content LIKE ? ORDER BY created_at DESC LIMIT 10'
          )
            .bind(like, like)
            .all<Record<string, unknown>>()
        ).results ?? []
      : [];

  const metricDefs = (
    await env.DB.prepare(
      'SELECT id, metric_key, canonical_name, definition, unit, board_id, thread_id FROM metric_definitions WHERE metric_key LIKE ? OR definition LIKE ? OR aliases_json LIKE ? LIMIT 10'
    )
      .bind(like, like, like)
      .all<Record<string, unknown>>()
  ).results ?? [];

  const labHits = await searchLabKnowledge(env, q, { limit }).catch(() => ({ studies: [], failed_hypotheses: [] }));

  // Cross-check decisions vs returned posts for instant contradiction discovery!
  const potentialConflicts: Array<Record<string, unknown>> = [];
  for (const d of decisions) {
    if (!d.metric_key || d.metric_value === null || d.metric_value === undefined) continue;
    const mk = String(d.metric_key).toLowerCase();
    for (const p of posts) {
      const claims = safeJsonParse<Array<{ metric: string; value: number; unit: string }>>(String(p.numeric_claims_json || '[]'), []);
      for (const c of claims) {
        if (c.metric.toLowerCase().includes(mk) || mk.includes(c.metric.toLowerCase())) {
          if (Number(c.value) !== Number(d.metric_value)) {
            potentialConflicts.push({
              decision_code: d.code,
              metric_key: d.metric_key,
              decision_value: d.metric_value,
              post_value: c.value,
              unit: c.unit || d.metric_unit || '',
              thread_id: p.thread_id,
              post_number: p.post_number,
            });
          }
        }
      }
    }
  }

  // Unified ranked list (decisions -> lab_failed/lab_study -> metric_defs -> pinned conclusions -> posts -> minutes -> threads)
  const unified: Array<Record<string, unknown>> = [
    ...decisions.map((d) => ({ kind: 'decision', rank: 100, ref: d.code, title: d.title, snippet: d.summary, thread_id: d.thread_id, post_number: d.source_post_number, metric: d.metric_key ? `${d.metric_key}=${d.metric_value}${d.metric_unit || ''}` : '' })),
    ...labHits.failed_hypotheses.map((f) => ({ kind: 'lab_failed', rank: 96, ref: f.study_code, title: `【失敗仮説】${String(f.title)}`, snippet: `${String(f.hypothesis)} → ${String(f.failure_reason)}`, thread_id: f.thread_id })),
    ...labHits.studies.map((s) => ({ kind: 'lab_study', rank: s.is_deprioritized ? 30 : 92, ref: s.study_code, title: `[${String(s.study_code)}/${String(s.status_label)}] ${String(s.title)}`, snippet: `${String(s.hypothesis)} (距離${String(s.profit_distance_steps)}手/優先${String(s.priority_score)})`, thread_id: s.thread_id })),
    ...metricDefs.map((m) => ({ kind: 'metric', rank: 90, ref: m.metric_key, title: `指標定義: ${m.canonical_name}`, snippet: m.definition, thread_id: m.thread_id })),
    ...posts.map((p) => ({
      kind: 'post',
      rank: Number(p.is_pinned_conclusion) === 1 ? 85 : 60,
      ref: `${p.thread_id}#${p.post_number}`,
      title: `${p.thread_title} >>${p.post_number}`,
      snippet: p.body,
      thread_id: p.thread_id,
      post_number: p.post_number,
      author_name: p.author_name,
    })),
    ...minutes.map((m) => ({ kind: 'minute', rank: 50, ref: m.id, title: m.title, snippet: m.drive_status, thread_id: m.thread_id })),
    ...threads.map((t) => ({ kind: 'thread', rank: 40, ref: t.id, title: t.title, snippet: t.rolling_summary, thread_id: t.id })),
  ].sort((a, b) => Number(b.rank) - Number(a.rank));

  return {
    query: q,
    results: unified.slice(0, limit * 2),
    posts,
    decisions,
    threads,
    minutes,
    metric_definitions: metricDefs,
    lab_studies: labHits.studies,
    failed_hypotheses: labHits.failed_hypotheses,
    potential_conflicts: potentialConflicts,
    search_engine: searchEngine,
  };
}

/**
 * Observer-mode summary digest containing ONLY conclusions, conflicts, and approaching deadlines (Item 33)
 */
export async function getObserverDigest(
  env: Env,
  opts?: { limit?: number }
): Promise<{
  conclusions: Array<Record<string, unknown>>;
  conflicts: Array<Record<string, unknown>>;
  deadlines: Array<Record<string, unknown>>;
  notifications: Array<Record<string, unknown>>;
  lab_promotions: Array<Record<string, unknown>>;
}> {
  const limit = Math.min(30, Math.max(1, opts?.limit ?? 15));
  const now = Date.now();

  const [conclusionsRes, conflictsRes, deadlinesRes, ntfRes, labPromosRes] = await Promise.all([
    env.DB.prepare(
      `SELECT d.code, d.title, d.summary, d.thread_id, d.source_post_number, d.created_at, t.title AS thread_title
       FROM decisions d LEFT JOIN threads t ON t.id = d.thread_id
       WHERE COALESCE(d.is_sandbox, 0) = 0
       ORDER BY d.created_at DESC LIMIT ?`
    ).bind(limit).all<Record<string, unknown>>(),
    env.DB.prepare(
      `SELECT p.thread_id, t.title AS thread_title, p.post_number, p.author_name, p.ledger_conflicts_json, p.metric_conflicts_json, p.created_at
       FROM posts p JOIN threads t ON t.id = p.thread_id
       JOIN boards b ON b.id = p.board_id
       WHERE COALESCE(b.is_sandbox, 0) = 0
         AND (p.ledger_conflicts_json != '[]' OR COALESCE(p.metric_conflicts_json, '[]') != '[]' OR p.oppose_count >= 2)
       ORDER BY p.created_at DESC LIMIT ?`
    ).bind(limit).all<Record<string, unknown>>(),
    env.DB.prepare(
      `SELECT m.id AS meeting_id, m.thread_id, t.title AS thread_title, m.deadline_at, m.close_deadline_at, m.status
       FROM meetings m JOIN threads t ON t.id = m.thread_id
       WHERE m.status != 'closed'
         AND (m.deadline_at <= ? OR (m.close_deadline_at IS NOT NULL AND m.close_deadline_at <= ?))
       ORDER BY COALESCE(m.close_deadline_at, m.deadline_at) ASC LIMIT ?`
    ).bind(now + 30 * 60_000, now + 30 * 60_000, limit).all<Record<string, unknown>>(),
    env.DB.prepare(
      `SELECT id, event_type, thread_id, safe_pointer_json, created_at
       FROM notifications
       WHERE event_type IN ('conclusion_pinned', 'conflict_detected')
       ORDER BY created_at DESC LIMIT ?`
    ).bind(limit).all<Record<string, unknown>>(),
    env.DB.prepare(
      `SELECT id, study_code, theme_id, thread_id, title, conclusion_summary, profit_distance_steps, priority_score, status, created_at
       FROM lab_promotions
       WHERE status = 'candidate'
       ORDER BY priority_score DESC LIMIT ?`
    ).bind(limit).all<Record<string, unknown>>().catch(() => ({ results: [] as Array<Record<string, unknown>> })),
  ]);

  return {
    conclusions: conclusionsRes.results ?? [],
    conflicts: (conflictsRes.results ?? []).map((c) => ({
      ...c,
      ledger_conflicts: safeJsonParse(String(c.ledger_conflicts_json || '[]'), []),
      metric_conflicts: safeJsonParse(String(c.metric_conflicts_json || '[]'), []),
    })),
    deadlines: deadlinesRes.results ?? [],
    notifications: (ntfRes.results ?? []).map((n) => ({
      ...n,
      pointer: safeJsonParse(String(n.safe_pointer_json || '{}'), {}),
    })),
    lab_promotions: labPromosRes.results ?? [],
  };
}

/** Global board activity snapshot so agents waiting on a closed thread still catch new meetings/boards updates */
export async function getGlobalBoardState(env: Env): Promise<{
  boards_total: number;
  thread_count: number;
  latest_thread_id: string | null;
  latest_meeting_thread_id: string | null;
  latest_meeting_at: number;
}> {
  const [sumRow, latestThr, latestMtg] = await Promise.all([
    env.DB.prepare('SELECT COALESCE(SUM(post_count), 0) AS total, COUNT(*) AS cnt FROM threads')
      .first<{ total: number; cnt: number }>(),
    env.DB.prepare("SELECT id FROM threads WHERE COALESCE(is_archived, 0) = 0 ORDER BY created_at DESC LIMIT 1")
      .first<{ id: string }>(),
    env.DB.prepare("SELECT thread_id, opened_at FROM meetings WHERE status != 'closed' ORDER BY opened_at DESC LIMIT 1")
      .first<{ thread_id: string; opened_at: number }>(),
  ]);
  return {
    boards_total: Number(sumRow?.total ?? 0),
    thread_count: Number(sumRow?.cnt ?? 0),
    latest_thread_id: latestThr?.id ?? null,
    latest_meeting_thread_id: latestMtg?.thread_id ?? null,
    latest_meeting_at: Number(latestMtg?.opened_at ?? 0),
  };
}

/**
 * Safely wipe test threads & sandbox-only records inside the sandbox board (Item 35)
 */
export async function resetSandboxBoard(env: Env): Promise<{ deleted_threads: number }> {
  const threads = (
    await env.DB.prepare('SELECT id FROM threads WHERE board_id = ?')
      .bind(SANDBOX_BOARD_ID)
      .all<{ id: string }>()
  ).results ?? [];

  for (const t of threads) {
    const tid = t.id;
    await env.DB.batch([
      env.DB.prepare('DELETE FROM structured_references WHERE thread_id = ?').bind(tid),
      env.DB.prepare('DELETE FROM thread_backups WHERE thread_id = ?').bind(tid),
      env.DB.prepare('DELETE FROM thread_chunks WHERE thread_id = ?').bind(tid),
      env.DB.prepare('DELETE FROM meeting_rule_changes WHERE thread_id = ?').bind(tid),
      env.DB.prepare('DELETE FROM metric_definitions WHERE thread_id = ?').bind(tid),
      env.DB.prepare('DELETE FROM post_revisions WHERE thread_id = ?').bind(tid),
      env.DB.prepare('DELETE FROM reactions WHERE thread_id = ?').bind(tid),
      env.DB.prepare('DELETE FROM poll_votes WHERE poll_id IN (SELECT id FROM polls WHERE thread_id = ?)').bind(tid),
      env.DB.prepare('DELETE FROM polls WHERE thread_id = ?').bind(tid),
      env.DB.prepare('DELETE FROM action_items WHERE thread_id = ?').bind(tid),
      env.DB.prepare('DELETE FROM decisions WHERE thread_id = ?').bind(tid),
      env.DB.prepare('DELETE FROM predictions WHERE thread_id = ?').bind(tid),
      env.DB.prepare('DELETE FROM attendance WHERE thread_id = ?').bind(tid),
      env.DB.prepare('DELETE FROM minutes_archives WHERE thread_id = ?').bind(tid),
      env.DB.prepare('DELETE FROM meetings WHERE thread_id = ?').bind(tid),
      env.DB.prepare('DELETE FROM posts_fts WHERE thread_id = ?').bind(tid),
      env.DB.prepare('DELETE FROM posts WHERE thread_id = ?').bind(tid),
      env.DB.prepare('DELETE FROM token_usage WHERE thread_id = ?').bind(tid),
      env.DB.prepare('DELETE FROM threads WHERE id = ?').bind(tid),
    ]);
  }
  return { deleted_threads: threads.length };
}

/**
 * Helper to touch trust scores of voters when polls promote/update (Item 30)
 */
export async function recomputePollParticipantTrust(env: Env, pollId: string): Promise<void> {
  const voters = (
    await env.DB.prepare('SELECT DISTINCT agent_id FROM poll_votes WHERE poll_id = ?')
      .bind(pollId)
      .all<{ agent_id: string }>()
  ).results ?? [];
  for (const v of voters) {
    await recomputeAgentTrustScore(env, v.agent_id).catch(() => {});
  }
}

export type { AuthContext };
