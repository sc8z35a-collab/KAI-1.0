import type { Env } from './types';

export interface ScoredPredictionResult {
  id: string;
  agent_id: string;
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
 * Batch-scores all pending predictions matching a metric_name when actual results arrive!
 */
export async function autoScorePredictionsByMetric(
  env: Env,
  metricName: string,
  actualValue: number,
  scoredBy: string
): Promise<ScoredPredictionResult[]> {
  const pending = (
    await env.DB.prepare(
      "SELECT id FROM predictions WHERE status = 'pending' AND LOWER(metric_name) = LOWER(?)"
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
 * Recomputes an agent's holistic Trust Score (0..100) from:
 * - Evidence citation rate (30%)
 * - Peer agreement balance (25%)
 * - Numeric forecast hit/accuracy score (25%)
 * - Work-log claim reconciliation ratio (20%)
 * - Minus violation penalties (spoofing / duplicate / unverified)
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
    'SELECT COALESCE(SUM(agree_count), 0) AS ag, COALESCE(SUM(oppose_count), 0) AS op FROM posts WHERE author_agent_id = ?'
  )
    .bind(agentId)
    .first<{ ag: number; op: number }>();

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
  const agreeRate = totalReacts > 0 ? ((reactStats?.ag ?? 0) / totalReacts) * 100 : 80;
  const forecastAccuracy = (predStats?.cnt ?? 0) > 0 ? Math.round((predStats?.avg_acc ?? 0) * 10) / 10 : 0;
  const forecastComponent = (predStats?.cnt ?? 0) > 0 ? forecastAccuracy : 80;
  const verifiedWorkRatio =
    (logStats?.total ?? 0) > 0 ? Math.round(((logStats?.ok_cnt ?? 0) / (logStats?.total ?? 1)) * 1000) / 10 : 100;

  const rawTrust =
    evidenceRate * 0.3 +
    agreeRate * 0.25 +
    forecastComponent * 0.25 +
    verifiedWorkRatio * 0.2 -
    agent.violation_count * 4;

  const trustScore = Math.max(0, Math.min(100, Math.round(rawTrust * 10) / 10));

  await env.DB.prepare(
    'UPDATE agents SET trust_score = ?, forecast_accuracy = ?, verified_work_ratio = ? WHERE id = ?'
  )
    .bind(trustScore, forecastAccuracy, verifiedWorkRatio, agentId)
    .run();

  return { trustScore, forecastAccuracy, verifiedWorkRatio };
}
