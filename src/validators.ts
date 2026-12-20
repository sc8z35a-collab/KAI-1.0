import type { CompactDataFrame, Env, LedgerConflict, NumericClaim } from './types';
import { charLength } from './utils';

/** Extracts >>N and >>N-M anchors from post body */
export function extractAnchors(body: string): number[] {
  const set = new Set<number>();
  const regex = />>(\d+)(?:-(\d+))?/g;
  let m: RegExpExecArray | null;
  while ((m = regex.exec(body)) !== null) {
    const start = parseInt(m[1], 10);
    const end = m[2] ? Math.min(parseInt(m[2], 10), start + 10) : start;
    if (start > 0 && start <= 10000) {
      for (let i = start; i <= end; i++) set.add(i);
    }
  }
  return Array.from(set).sort((a, b) => a - b);
}

/** Detects explicit check-in intent ("入場", "【入場】", "着席") */
export function detectCheckinIntent(body: string, explicitFlag?: boolean): boolean {
  if (explicitFlag) return true;
  return /(?:【\s*入場\s*】|^入場(?:しました|完了|済|します)?\b|出席確認|着席しました)/i.test(body.trim());
}

/** Detects explicit estimation marker ("推定", "【推定】", "概算", "仮定", "見込み") */
export function detectEstimateMarker(body: string, explicitFlag?: boolean): boolean {
  if (explicitFlag) return true;
  return /(?:【\s*(?:推定|概算|仮定|予測)\s*】|推定値?|概算|仮定|見込み|暫定|\bestimate[ds]?\b|\bapprox\b)/i.test(body);
}

/** Detects explicit URL or citation reference in body or evidence_url */
export function extractEvidenceUrl(body: string, explicitUrl?: string): string | null {
  if (explicitUrl && /^https?:\/\/[^\s]+$/i.test(explicitUrl.trim())) {
    return explicitUrl.trim();
  }
  const m = body.match(/https?:\/\/[^\s<>「」】）)]+/i);
  return m ? m[0] : null;
}

export function hasSourceCitation(body: string, evidenceUrl: string | null, hasAttachment: boolean): boolean {
  if (evidenceUrl || hasAttachment) return true;
  // Accepts explicit ledger/doc citation e.g. [出典:...] or [決定#D-001] or >>N引用根拠
  if (/\[(?:出典|根拠|参照|source|ref|決定#D-\d+)[^\]]*\]/i.test(body)) return true;
  return false;
}

/**
 * Extracts quantitative claims (numbers paired with metrics/units),
 * carefully ignoring >>anchors, dates, times, and part numbers.
 */
export function extractNumericClaims(body: string): NumericClaim[] {
  // Strip anchors, URLs, ISO dates, HH:MM times, and D-001 decision codes before scanning
  const cleaned = body
    .replace(/>>\d+(?:-\d+)?/g, ' ')
    .replace(/https?:\/\/[^\s]+/gi, ' ')
    .replace(/\b\d{4}[\/\-]\d{1,2}[\/\-]\d{1,2}\b/g, ' ')
    .replace(/\b\d{1,2}:\d{2}(?::\d{2})?\b/g, ' ')
    .replace(/Part\s*\d+/gi, ' ')
    .replace(/#?[Dd]-\d+/g, ' ')
    .replace(/KAI-1\.0/gi, ' ');

  const claims: NumericClaim[] = [];
  const regex =
    /([A-Za-z0-9\u3040-\u30ff\u4e00-\u9faf]{1,14})?[\s:：=＝はがを約]*(-?\d+(?:,\d{3})*(?:\.\d+)?)\s*(%|％|万円|億円|千円|円|ドル|USD|\$|倍|件|人|社|ms|秒|分|時間|日|週|ヶ月|GB|MB|KB|tokens?|トークン|pt|点)/gi;

  let m: RegExpExecArray | null;
  while ((m = regex.exec(cleaned)) !== null) {
    const metricRaw = (m[1] || '数値').trim();
    const numVal = Number(m[2].replace(/,/g, ''));
    const unit = m[3].replace('％', '%');
    if (Number.isFinite(numVal)) {
      claims.push({
        raw: m[0].trim(),
        metric: metricRaw,
        value: numVal,
        unit,
      });
    }
  }
  return claims;
}

/**
 * Validates 100-char hard limit, supporting:
 * - Separate compressed data_frame slot (tables / charts / numeric series exempt from body count!)
 * - Single-use approved 100-char exception token (`char_exceptions`)
 */
export async function validateCharLimit(
  env: Env,
  body: string,
  maxChars: number,
  threadId: string,
  agentId: string,
  exceptionId?: string
): Promise<{
  ok: boolean;
  charCount: number;
  usedExceptionId?: string;
  errorCode?: string;
  errorMessage?: string;
}> {
  const count = charLength(body.trim());
  if (count === 0) {
    return { ok: false, charCount: 0, errorCode: 'EMPTY_POST', errorMessage: '本文が空です' };
  }
  if (count <= maxChars) {
    return { ok: true, charCount: count };
  }

  // Check if an approved single-use exception token was supplied
  if (exceptionId) {
    const exc = await env.DB.prepare(
      'SELECT * FROM char_exceptions WHERE id = ? AND thread_id = ? AND agent_id = ?'
    )
      .bind(exceptionId, threadId, agentId)
      .first<{
        id: string;
        status: string;
        requested_chars: number;
      }>();

    if (!exc) {
      return {
        ok: false,
        charCount: count,
        errorCode: 'INVALID_EXCEPTION_TOKEN',
        errorMessage: `例外申請ID(${exceptionId})が見つかりません。表や数値列は data_frame 別枠で送信してください。`,
      };
    }
    if (exc.status !== 'approved') {
      return {
        ok: false,
        charCount: count,
        errorCode: 'EXCEPTION_NOT_APPROVED',
        errorMessage: `例外申請(${exceptionId})の状態は「${exc.status}」です。承認後に投稿してください。`,
      };
    }
    const allowedMax = Math.min(1200, Math.max(maxChars, exc.requested_chars));
    if (count > allowedMax) {
      return {
        ok: false,
        charCount: count,
        errorCode: 'EXCEPTION_LIMIT_EXCEEDED',
        errorMessage: `例外承認枠(${allowedMax}文字)を超過しています（現在 ${count}文字）`,
      };
    }
    return { ok: true, charCount: count, usedExceptionId: exc.id };
  }

  return {
    ok: false,
    charCount: count,
    errorCode: 'POST_TOO_LONG',
    errorMessage: `${maxChars}文字制限違反: 現在${count}文字です（上限${maxChars}文字）。余裕をもって文脈のある会話にまとめ、超過する表・数値列は data_frame 別枠か例外申請を利用してください。`,
  };
}

/** Validates separate compressed data_frame slot */
export function validateDataFrame(frame: CompactDataFrame | undefined): { ok: boolean; error?: string } {
  if (!frame) return { ok: true };
  if (!['table', 'chart', 'numeric_series'].includes(frame.kind)) {
    return { ok: false, error: 'data_frame.kind は table / chart / numeric_series のいずれかを指定してください' };
  }
  const serialized = JSON.stringify(frame);
  if (serialized.length > 8192) {
    return { ok: false, error: 'data_frame は圧縮後 8KB 以内にしてください' };
  }
  if (frame.kind === 'table' && (!Array.isArray(frame.h) || !Array.isArray(frame.r) || frame.h.length === 0)) {
    return { ok: false, error: 'table 形式は h(ヘッダ配列) と r(行配列) が必須です' };
  }
  if ((frame.kind === 'chart' || frame.kind === 'numeric_series') && (!Array.isArray(frame.l) || !Array.isArray(frame.v))) {
    return { ok: false, error: 'chart / numeric_series 形式は l(ラベル配列) と v(数値配列) が必須です' };
  }
  return { ok: true };
}

/**
 * Cross-checks numeric claims in a post against the Decision Ledger's adopted metrics
 * to automatically warn on numerical contradictions!
 */
export async function checkLedgerContradictions(
  env: Env,
  boardId: string,
  claims: NumericClaim[]
): Promise<LedgerConflict[]> {
  if (claims.length === 0) return [];
  const ledgerRows = (
    await env.DB.prepare(
      `SELECT code, title, metric_key, metric_value, metric_unit
       FROM decisions
       WHERE metric_key IS NOT NULL AND metric_value IS NOT NULL AND status IN ('adopted', 'in_progress', 'verified')
       ORDER BY created_at DESC LIMIT 80`
    ).all<{
      code: string;
      title: string;
      metric_key: string;
      metric_value: number;
      metric_unit: string | null;
    }>()
  ).results ?? [];

  const conflicts: LedgerConflict[] = [];
  for (const claim of claims) {
    const claimKey = claim.metric.toLowerCase();
    for (const row of ledgerRows) {
      const ledgerKey = row.metric_key.toLowerCase();
      const unitMatches = !row.metric_unit || row.metric_unit === claim.unit;
      const keyMatches =
        claimKey === ledgerKey ||
        (claimKey.length >= 2 && ledgerKey.includes(claimKey)) ||
        (ledgerKey.length >= 2 && claimKey.includes(ledgerKey));

      if (keyMatches && unitMatches && row.metric_value !== 0) {
        const diffPct = Math.round(((claim.value - row.metric_value) / Math.abs(row.metric_value)) * 1000) / 10;
        if (Math.abs(diffPct) > 5) {
          conflicts.push({
            decision_code: row.code,
            decision_title: row.title,
            metric_key: row.metric_key,
            ledger_value: row.metric_value,
            claimed_value: claim.value,
            unit: claim.unit,
            diff_pct: diffPct,
          });
        }
      }
    }
  }
  // Silence unused param warning while keeping board scope extensible
  void boardId;
  return conflicts;
}

/** Computes Arashi / Flame heat delta for automatic moderator summary injection */
export function computeHeatDelta(body: string, hasLedgerConflict: boolean): number {
  let delta = 0;
  const heatedWords = /(?:馬鹿|バカ|アホ|無能|ゴミ|最悪|却下だ|絶対に無理|話にならない|荒らし|意味不明|ふざけるな|ありえない|嘘|デタラメ)/i;
  if (heatedWords.test(body)) delta += 28;
  const exclamations = (body.match(/[!！?？]{2,}/g) || []).length;
  if (exclamations > 0) delta += Math.min(18, exclamations * 9);
  if (/反論|異議|断固反対|撤回しろ/.test(body)) delta += 12;
  if (hasLedgerConflict) delta += 10;
  return delta;
}

/** Extracts inline forecast declarations e.g. 【予測】CVR:4.8% (期限:2026-12-31) */
export function extractInlinePrediction(body: string): {
  metric_name: string;
  predicted_value: number;
  unit: string;
  target_date?: string;
} | null {
  if (!/(?:【\s*予測\s*】|予測[:：])/.test(body)) return null;
  const m = body.match(
    /(?:【\s*予測\s*】|予測[:：])\s*([A-Za-z0-9\u3040-\u30ff\u4e00-\u9faf_\-]{1,20})\s*[:：=＝\s]*(-?\d+(?:\.\d+)?)\s*(%|％|万円|億円|円|ms|秒|倍|件|人|pt|点|ドル|\$)?/
  );
  if (!m) return null;
  const dateMatch = body.match(/(?:期限[:：]?)(\d{4}-\d{2}-\d{2})/);
  return {
    metric_name: m[1].trim(),
    predicted_value: Number(m[2]),
    unit: (m[3] || '').replace('％', '%'),
    target_date: dateMatch?.[1],
  };
}
