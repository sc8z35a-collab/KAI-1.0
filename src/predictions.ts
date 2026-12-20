import type { Env, NumericClaim } from './types';
import { jstDayKey, safeJsonParse, uid } from './utils';

export interface ScoredPredictionResult {
  id: string;
  agent_id: string;
  thread_id: string;
  metric_name: string;
  predicted_value: number;
  actual_value: number;
  unit: string;
  error_pct: number;
  accuracy_score: number;
  verdict: 'hit' | 'near' | 'miss';
}

export function evaluateForecast(
  predicted: number,
  actual: number,
  tolerancePct = 10
): { errorPct: number; accuracyScore: number; verdict: 'hit' | 'near' | 'miss' } {
  const denom = Math.max(Math.abs(actual), Math.abs(predicted), 1e-6);
  const relErr = (Math.abs(actual - predicted) / denom) * 100;
  const errorPct = Math.round(relErr * 10) / 10;
  const accuracyScore = Math.max(0, Math.round((100 - relErr) * 10) / 10);
  const verdict: 'hit' | 'near' | 'miss' =
    relErr <= tolerancePct ? 'hit' : relErr <= tolerancePct * 2.5 ? 'near' : 'miss';
  return { errorPct, accuracyScore, verdict };
}

/**
 * Resolves and scores a single prediction by ID and recalculates the agent's forecast accuracy & trust score.
 */
export async function scorePredictionById(
  env: Env,
  predictionId: string,
  actualValue: number,
  scoredBy: string
): Promise<ScoredPredictionResult | null> {
  const pred = await env.DB.prepare('SELECT * FROM predictions WHERE id = ?')
    .bind(predictionId)
    .first<{
      id: string;
      thread_id: string;
      agent_id: string;
      metric_name: string;
      predicted_value: number;
      unit: string;
      tolerance_pct: number;
    }>();
  if (!pred) return null;

  const { errorPct, accuracyScore, verdict } = evaluateForecast(
    pred.predicted_value,
    actualValue,
    pred.tolerance_pct || 10
  );
  const now = Date.now();

  await env.DB.prepare(
    `UPDATE predictions
     SET status = 'scored', actual_value = ?, error_pct = ?, accuracy_score = ?, verdict = ?, scored_by = ?, scored_at = ?
     WHERE id = ?`
  )
    .bind(actualValue, errorPct, accuracyScore, verdict, scoredBy, now, predictionId)
    .run();

  await recomputeAgentTrustScore(env, pred.agent_id);

  return {
    id: pred.id,
    thread_id: pred.thread_id,
    agent_id: pred.agent_id,
    metric_name: pred.metric_name,
    predicted_value: pred.predicted_value,
    actual_value: actualValue,
    unit: pred.unit,
    error_pct: errorPct,
    accuracy_score: accuracyScore,
    verdict,
  };
}

/**
 * Record an actual measurement into `metric_actuals` AND auto-score matching pending/awaiting predictions (Item 12).
 */
export async function recordMetricActualAndScore(
  env: Env,
  params: {
    metricName: string;
    actualValue: number;
    unit?: string;
    sourceRef?: string;
    measuredAt?: string;
    recordedBy: string;
    threadId?: string | null;
  }
): Promise<{ actual_id: string; scored: ScoredPredictionResult[] }> {
  const now = Date.now();
  const actualId = uid('actl');
  await env.DB.prepare(
    `INSERT INTO metric_actuals (id, metric_name, actual_value, unit, source_ref, measured_at, recorded_by, thread_id, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
  )
    .bind(
      actualId,
      params.metricName.trim(),
      params.actualValue,
      params.unit || '',
      params.sourceRef || '',
      params.measuredAt || new Date(now).toISOString(),
      params.recordedBy,
      params.threadId ?? null,
      now
    )
    .run();

  const scored = await autoScorePredictionsByMetric(env, params.metricName, params.actualValue, params.recordedBy);
  return { actual_id: actualId, scored };
}

/**
 * Batch-scores all pending/awaiting_actual predictions matching a metric_name when actual results arrive!
 */
export async function autoScorePredictionsByMetric(
  env: Env,
  metricName: string,
  actualValue: number,
  scoredBy: string
): Promise<ScoredPredictionResult[]> {
  const pending = (
    await env.DB.prepare(
      "SELECT id FROM predictions WHERE status IN ('pending', 'awaiting_actual') AND LOWER(metric_name) = LOWER(?)"
    )
      .bind(metricName.trim())
      .all<{ id: string }>()
  ).results ?? [];

  const scored: ScoredPredictionResult[] = [];
  for (const row of pending) {
    const r = await scorePredictionById(env, row.id, actualValue, scoredBy);
    if (r) scored.push(r);
  }
  return scored;
}

/**
 * Automatically checks due predictions (target_date <= today JST), matches them against:
 *  1. `metric_actuals` table
 *  2. `work_logs.metrics_json`
 *  3. Verified posts (`evidence_url` or `internal_evidence_json`) with matching numeric claims
 * Scores matched predictions and marks unmatched overdue ones as `awaiting_actual` with notification (Item 12).
 */
export async function autoScoreDuePredictions(env: Env): Promise<{
  checked: number;
  scored: ScoredPredictionResult[];
  awaiting_actual: number;
}> {
  const today = jstDayKey();
  const now = Date.now();
  const dueRows = (
    await env.DB.prepare(
      `SELECT id, thread_id, agent_id, metric_name, predicted_value, unit, target_date, status
       FROM predictions
       WHERE status = 'pending' AND target_date IS NOT NULL AND target_date <= ?
       ORDER BY target_date ASC LIMIT 50`
    )
      .bind(today)
      .all<{
        id: string;
        thread_id: string;
        agent_id: string;
        metric_name: string;
        predicted_value: number;
        unit: string;
        target_date: string;
        status: string;
      }>()
  ).results ?? [];

  const scored: ScoredPredictionResult[] = [];
  let awaiting = 0;

  for (const p of dueRows) {
    let matchedActual: { value: number; source: string } | null = null;

    // 1. Check metric_actuals
    const actualRow = await env.DB.prepare(
      'SELECT actual_value, source_ref FROM metric_actuals WHERE LOWER(metric_name) = LOWER(?) ORDER BY created_at DESC LIMIT 1'
    )
      .bind(p.metric_name)
      .first<{ actual_value: number; source_ref: string }>();
    if (actualRow) {
      matchedActual = { value: actualRow.actual_value, source: `metric_actuals:${actualRow.source_ref || 'recorded'}` };
    }

    // 2. Check work_logs.metrics_json
    if (!matchedActual) {
      const logs = (
        await env.DB.prepare(
          "SELECT id, metrics_json FROM work_logs WHERE metrics_json != '{}' ORDER BY created_at DESC LIMIT 30"
        ).all<{ id: string; metrics_json: string }>()
      ).results ?? [];
      for (const lg of logs) {
        const metrics = safeJsonParse<Record<string, unknown>>(lg.metrics_json, {});
        for (const [k, v] of Object.entries(metrics)) {
          if (k.toLowerCase() === p.metric_name.toLowerCase() && Number.isFinite(Number(v))) {
            matchedActual = { value: Number(v), source: `work_log:${lg.id}` };
            break;
          }
        }
        if (matchedActual) break;
      }
    }

    // 3. Check verified posts with numeric claims
    if (!matchedActual) {
      const posts = (
        await env.DB.prepare(
          `SELECT post_number, numeric_claims_json, body
           FROM posts
           WHERE thread_id = ? AND has_numeric_claim = 1 AND is_estimate = 0
             AND (evidence_url IS NOT NULL OR internal_evidence_json IS NOT NULL)
           ORDER BY post_number DESC LIMIT 40`
        )
          .bind(p.thread_id)
          .all<{ post_number: number; numeric_claims_json: string; body: string }>()
      ).results ?? [];
      for (const po of posts) {
        if (/【予測】/.test(po.body)) continue;
        const claims = safeJsonParse<NumericClaim[]>(po.numeric_claims_json, []);
        const hit = claims.find(
          (c) =>
            c.metric.toLowerCase() === p.metric_name.toLowerCase() ||
            (c.metric.length >= 2 && p.metric_name.toLowerCase().includes(c.metric.toLowerCase()))
        );
        if (hit) {
          matchedActual = { value: hit.value, source: `post:>>${po.post_number}` };
          break;
        }
      }
    }

    if (matchedActual) {
      const res = await scorePredictionById(env, p.id, matchedActual.value, `AUTO(${matchedActual.source})`);
      if (res) {
        scored.push(res);
        await env.DB.prepare(
          'INSERT INTO notifications (id, target_agent_id, thread_id, event_type, safe_pointer_json, created_at) VALUES (?,?,?,?,?,?)'
        )
          .bind(
            uid('ntf'),
            p.agent_id,
            p.thread_id,
            'prediction_scored',
            JSON.stringify({
              event: 'prediction_scored',
              prediction_id: p.id,
              metric_name: p.metric_name,
              verdict: res.verdict,
              accuracy_score: res.accuracy_score,
            }),
            now
          )
          .run();
      }
    } else {
      await env.DB.prepare("UPDATE predictions SET status = 'awaiting_actual' WHERE id = ?").bind(p.id).run();
      await env.DB.prepare(
        'INSERT INTO notifications (id, target_agent_id, thread_id, event_type, safe_pointer_json, created_at) VALUES (?,?,?,?,?,?)'
      )
        .bind(
          uid('ntf'),
          p.agent_id,
          p.thread_id,
          'prediction_due',
          JSON.stringify({
            event: 'prediction_due',
            prediction_id: p.id,
            metric_name: p.metric_name,
            target_date: p.target_date,
          }),
          now
        )
        .run();
      awaiting++;
    }
  }

  return { checked: dueRows.length, scored, awaiting_actual: awaiting };
}

/**
 * Recomputes an agent's holistic Trust Score (0..100) from:
 * - Evidence citation rate (25%)
 * - Peer agreement balance from live reactions & votes (25%)
 * - Numeric forecast hit/accuracy score (25%)
 * - Work-log claim reconciliation ratio (25%)
 * - Minus violation penalties (sandbox posts excluded!) (Items 30, 35)
 */
export async function recomputeAgentTrustScore(env: Env, agentId: string): Promise<{
  trustScore: number;
  forecastAccuracy: number;
  verifiedWorkRatio: number;
}> {
  const agent = await env.DB.prepare(
    'SELECT total_posts, evidence_posts, violation_count FROM agents WHERE id = ?'
  )
    .bind(agentId)
    .first<{ total_posts: number; evidence_posts: number; violation_count: number }>();

  if (!agent) return { trustScore: 80, forecastAccuracy: 0, verifiedWorkRatio: 100 };

  const reactStats = await env.DB.prepare(
    `SELECT COALESCE(SUM(p.agree_count), 0) AS ag, COALESCE(SUM(p.oppose_count), 0) AS op
     FROM posts p
     JOIN boards b ON b.id = p.board_id
     WHERE p.author_agent_id = ? AND COALESCE(b.is_sandbox, 0) = 0`
  )
    .bind(agentId)
    .first<{ ag: number; op: number }>();

  const pollStats = await env.DB.prepare(
    `SELECT COUNT(*) AS votes FROM poll_votes pv
     JOIN polls pl ON pl.id = pv.poll_id
     JOIN threads t ON t.id = pl.thread_id
     JOIN boards b ON b.id = t.board_id
     WHERE pv.agent_id = ? AND COALESCE(b.is_sandbox, 0) = 0`
  )
    .bind(agentId)
    .first<{ votes: number }>();

  const predStats = await env.DB.prepare(
    "SELECT COUNT(*) AS cnt, COALESCE(AVG(accuracy_score), 0) AS avg_acc FROM predictions WHERE agent_id = ? AND status = 'scored'"
  )
    .bind(agentId)
    .first<{ cnt: number; avg_acc: number }>();

  const logStats = await env.DB.prepare(
    `SELECT COUNT(*) AS total,
            SUM(CASE WHEN reconciliation_status = 'verified' THEN 1 ELSE 0 END) AS ok_cnt
     FROM work_logs WHERE agent_id = ?`
  )
    .bind(agentId)
    .first<{ total: number; ok_cnt: number }>();

  const evidenceRate = agent.total_posts > 0 ? (agent.evidence_posts / agent.total_posts) * 100 : 80;
  const totalReacts = (reactStats?.ag ?? 0) + (reactStats?.op ?? 0);
  const reactRate = totalReacts > 0 ? ((reactStats?.ag ?? 0) / totalReacts) * 100 : 80;
  // Slight bonus for active constructive poll participation (capped inside 0..100)
  const agreeRate = Math.min(100, reactRate + Math.min(6, (pollStats?.votes ?? 0) * 2));
  const forecastAccuracy = (predStats?.cnt ?? 0) > 0 ? Math.round((predStats?.avg_acc ?? 0) * 10) / 10 : 0;
  const forecastComponent = (predStats?.cnt ?? 0) > 0 ? forecastAccuracy : 80;
  const verifiedWorkRatio =
    (logStats?.total ?? 0) > 0 ? Math.round(((logStats?.ok_cnt ?? 0) / (logStats?.total ?? 1)) * 1000) / 10 : 100;

  const rawTrust =
    evidenceRate * 0.25 +
    agreeRate * 0.25 +
    forecastComponent * 0.25 +
    verifiedWorkRatio * 0.25 -
    agent.violation_count * 4;

  const trustScore = Math.max(0, Math.min(100, Math.round(rawTrust * 10) / 10));

  await env.DB.prepare(
    'UPDATE agents SET trust_score = ?, forecast_accuracy = ?, verified_work_ratio = ? WHERE id = ?'
  )
    .bind(trustScore, forecastAccuracy, verifiedWorkRatio, agentId)
    .run();

  return { trustScore, forecastAccuracy, verifiedWorkRatio };
}
