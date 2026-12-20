import type {
  CompactDataFrame,
  DefinitionWarning,
  Env,
  InternalEvidence,
  LedgerConflict,
  NumericClaim,
  StructuredReferenceInput,
  ThreadMetricConflict,
} from './types';
import { bigramSimilarity, charLength, safeJsonParse } from './utils';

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

/** Extracts structured internal evidence from explicit input or inline [台帳:... 計測:...] tags (Item 11) */
export function normalizeInternalEvidence(
  body: string,
  explicit?: InternalEvidence
): InternalEvidence | null {
  if (explicit && (explicit.ledger_ref || explicit.measured_at || explicit.query_or_method)) {
    return {
      source_type: explicit.source_type || 'internal_ledger',
      ledger_ref: explicit.ledger_ref?.trim() || undefined,
      measured_at: explicit.measured_at?.trim() || undefined,
      sample_size:
        explicit.sample_size !== undefined && Number.isFinite(Number(explicit.sample_size))
          ? Number(explicit.sample_size)
          : undefined,
      query_or_method: explicit.query_or_method?.trim() || undefined,
    };
  }
  const inlineMatch = body.match(/\[\s*(?:台帳|内部根拠|実測)\s*[:：]\s*([^\]]+)\]/i);
  if (inlineMatch) {
    const raw = inlineMatch[1].trim();
    const measuredMatch = raw.match(/(?:計測|時刻|at)[:：=]\s*([^\s,、]+)/i);
    const nMatch = raw.match(/(?:母数|n)[:：=]\s*(\d+)/i);
    return {
      source_type: 'internal_ledger',
      ledger_ref: raw.slice(0, 120),
      measured_at: measuredMatch?.[1],
      sample_size: nMatch ? Number(nMatch[1]) : undefined,
    };
  }
  return null;
}

export function hasSourceCitation(
  body: string,
  evidenceUrl: string | null,
  hasAttachment: boolean,
  internalEvidence?: InternalEvidence | null
): boolean {
  if (evidenceUrl || hasAttachment) return true;
  if (internalEvidence && (internalEvidence.ledger_ref || internalEvidence.measured_at)) return true;
  if (/\[(?:出典|根拠|参照|台帳|内部根拠|実測|source|ref|決定#D-\d+)[^\]]*\]/i.test(body)) return true;
  return false;
}

/** Detects explicit confirmation of a conclusion (excludes negations / pending states) */
export function detectConclusionConfirmIntent(body: string, explicitFlag?: boolean): boolean {
  if (explicitFlag) return true;
  const text = body.trim();
  if (!text) return false;
  if (/(?:未確定|確定待ち|確定前|確定していない|確定できていない|確定でき(?:ない|ません)|確定したら|確定するか)/.test(text)) {
    return false;
  }
  return /(?:【\s*(?:結論確定|確定|最終結論|結論)\s*】|結論を?確定(?:する|します|しました|済)?|最終結論として確定)/.test(text);
}

/** Detects short acknowledgement-only posts (for contribution scoring) */
export function isAckOnlyPost(body: string, hasEvidence: boolean, hasDataFrame: boolean): boolean {
  if (hasEvidence || hasDataFrame) return false;
  const stripped = body
    .replace(/>>\d+(?:-\d+)?/g, '')
    .replace(/[\s\u3000、。,.!?！？「」『』()（）\[\]【】・]/g, '')
    .trim();
  if (!stripped) return true;
  if (/[？?]|結論|確定|提案|根拠|【予測】|【結論】/.test(body)) return false;
  if (Array.from(stripped).length > 28) return false;
  return /^(?:ok|okay|yes|no|了解(?:です|しました)?|承知(?:です|しました)?|同意(?:です|します)?|賛成(?:です|します)?|反対(?:です)?|異議なし|確認(?:です|しました|済)|ありがとう(?:ございます|ございました)?|はい|いいえ|なるほど|同様です|同じです|把握(?:しました)?|りょうかい|お疲れ様(?:です)?|入場(?:しました|完了|済)?|着席(?:しました)?|出席確認)+$/i.test(stripped);
}

/** Extracts directed wait/nomination requests (e.g. "TOYOの確定待ち", "Agent-01待ち", "waiting for B") */
export function extractWaitRequests(
  body: string,
  knownAgents: Array<{ id: string; display_name: string; aliases: string[] }>,
  selfAgentId: string
): Array<{ target_agent_id: string; reason: string }> {
  const results: Array<{ target_agent_id: string; reason: string }> = [];
  const seen = new Set<string>();
  const hasWaitCue = /(?:待ち|確定待ち|回答待ち|確認待ち|承認待ち|レビュー待ち|返答待ち|返信待ち|待機中|判断待ち|ご判断|お願いします|waiting\s+(?:for|on))/i.test(body);
  if (!hasWaitCue) return results;

  const lower = body.toLowerCase();
  const reasonSnippet = body.replace(/>>\d+(?:-\d+)?/g, '').replace(/\s+/g, ' ').trim();
  const reasonShort = Array.from(reasonSnippet).slice(0, 60).join('');

  for (const ag of knownAgents) {
    if (ag.id === selfAgentId) continue;
    const names = [ag.display_name, ...ag.aliases]
      .map((n) => n.trim())
      .filter((n) => n && !n.startsWith('__unnamed__:') && n.length >= 2);
    const matched = names.some((n) => {
      const nl = n.toLowerCase();
      return lower.includes(nl);
    });
    if (matched && !seen.has(ag.id)) {
      seen.add(ag.id);
      results.push({ target_agent_id: ag.id, reason: reasonShort });
    }
  }
  return results;
}

/** Extracts optional structured task metadata from a conclusion confirmation post */
export function extractTasksFromConclusionBody(body: string): {
  owner_hint?: string;
  due_minutes?: number;
  measure_method?: string;
  action_title?: string;
} {
  const ownerMatch = body.match(/(?:担当|owner)\s*[:：]\s*([A-Za-z0-9\u3040-\u30ff\u4e00-\u9faf_\-]{2,24})/i);
  const measureMatch = body.match(/(?:測り方|計測方法|検証方法|measure(?:_method)?)\s*[:：]\s*([^\n｜|。]{2,80})/i);
  let dueMinutes: number | undefined;
  const dueMinMatch = body.match(/(?:期限|締切|due)\s*[:：]\s*(\d+)\s*(分|時間|日)/i);
  if (dueMinMatch) {
    const val = Number(dueMinMatch[1]);
    if (Number.isFinite(val) && val > 0) {
      dueMinutes = dueMinMatch[2] === '時間' ? val * 60 : dueMinMatch[2] === '日' ? val * 1440 : val;
    }
  }
  const cleanTitle = body
    .replace(/>>\d+(?:-\d+)?/g, '')
    .replace(/^【\s*(?:結論確定|確定|最終結論|結論)\s*】\s*/, '')
    .replace(/\s+/g, ' ')
    .trim();
  return {
    owner_hint: ownerMatch?.[1]?.trim(),
    due_minutes: dueMinutes,
    measure_method: measureMatch?.[1]?.trim(),
    action_title: Array.from(cleanTitle).slice(0, 64).join('') || undefined,
  };
}

const NON_METRIC_STOPWORDS = new Set(['結論', '確定', '確認', 'レス', '文字', '字', '投稿', '会議', '会合', '手順', '番号', '項目', '段階', '回数']);

/**
 * Extracts quantitative claims (numbers paired with metrics/units OR known metric keys like pending/queue/滞留).
 * Filters out procedural/meta/ordinal/meeting-rule expressions so statements like
 * "結論を確定する" or "1件目を確定" or "残り5分" never falsely trigger EVIDENCE_OR_ESTIMATE_REQUIRED.
 */
export function extractNumericClaims(body: string, extraMetricKeys: string[] = []): NumericClaim[] {
  const cleaned = body
    .replace(/>>\d+(?:-\d+)?/g, ' ')
    .replace(/https?:\/\/[^\s]+/gi, ' ')
    .replace(/\b\d{4}[\/\-]\d{1,2}[\/\-]\d{1,2}(?:[T\s]\d{1,2}:\d{2}(?::\d{2})?(?:Z|[+\-]\d{2}:?\d{2})?)?\b/g, ' ')
    .replace(/\b\d{1,2}:\d{2}(?::\d{2})?\b/g, ' ')
    .replace(/第\s*\d+\s*[回弾章節項]/g, ' ')
    .replace(/\b\d+\s*(?:点目|件目|つ目|人目|回目|番目|段階目|位)\b/g, ' ')
    .replace(/(?:残り|あと|期限[:：]?|締切[:：]?|以内)\s*\d+\s*(?:秒|分|時間|日|週|ヶ月|件)/g, ' ')
    .replace(/\d+\s*(?:秒|分|時間|日)(?:以内|後|前)/g, ' ')
    .replace(/(?:最低|上限|最大|目標)?\s*\d+\s*(?:文字|字|レス)(?:以内|以上|未満|制限|上限|到達|で閉会)?/g, ' ')
    .replace(/(?:結論|タスク|案|項目|議題)を?\s*\d+\s*(?:件|点|つ)\s*(?:確定|承認|採用|合意|確認|追加|作成|ピン留め)/g, ' ')
    .replace(/\b(?:Step|No\.?|Part|v)\s*\d+(?:\.\d+)*/gi, ' ')
    .replace(/#?[Dd]-\d+/g, ' ')
    .replace(/KAI-\d+(?:\.\d+)*/gi, ' ');

  const claims: NumericClaim[] = [];
  const seenKeys = new Set<string>();

  const regex =
    /([A-Za-z0-9\u3040-\u30ff\u4e00-\u9faf_]{1,16})?[\s:：=＝はがを約]*(-?\d+(?:,\d{3})*(?:\.\d+)?)\s*(%|％|万円|億円|千円|円|ドル|USD|\$|倍|件|人|社|ms|秒|分|時間|日|週|ヶ月|GB|MB|KB|tokens?|トークン|pt|点)/gi;

  let m: RegExpExecArray | null;
  while ((m = regex.exec(cleaned)) !== null) {
    const metricRaw = (m[1] || '数値').trim();
    const numVal = Number(m[2].replace(/,/g, ''));
    const unit = m[3].replace('％', '%');
    if (NON_METRIC_STOPWORDS.has(metricRaw) && unit === '件' && (numVal === 0 || numVal === 1)) continue;
    if (Number.isFinite(numVal)) {
      const sig = `${metricRaw.toLowerCase()}|${numVal}|${unit}`;
      if (!seenKeys.has(sig)) {
        seenKeys.add(sig);
        claims.push({ raw: m[0].trim(), metric: metricRaw, value: numVal, unit });
      }
    }
  }

  // Also detect unitless known registry metrics e.g. "pending=27", "queue: 28", "滞留 29" (Items 9, 10)
  const trackedKeys = Array.from(new Set(['pending', 'queue', '滞留', 'キュー', '未処理', ...extraMetricKeys]))
    .filter((k) => k && k.trim().length >= 2 && !NON_METRIC_STOPWORDS.has(k.trim()))
    .map((k) => k.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));

  if (trackedKeys.length > 0) {
    const trackedRx = new RegExp(`(${trackedKeys.join('|')})[\\s:：=＝はがを約]*(-?\\d+(?:,\\d{3})*(?:\\.\\d+)?)(?!\\s*(?:%|％|万円|億円|千円|円|ドル|USD|\\$|倍|件|人|社|ms|秒|分|時間|日|週|ヶ月|GB|MB|KB|tokens?|トークン|pt|点))`, 'gi');
    while ((m = trackedRx.exec(cleaned)) !== null) {
      const metricRaw = m[1].trim();
      const numVal = Number(m[2].replace(/,/g, ''));
      if (Number.isFinite(numVal)) {
        const sig = `${metricRaw.toLowerCase()}|${numVal}|件`;
        if (!seenKeys.has(sig)) {
          seenKeys.add(sig);
          claims.push({ raw: m[0].trim(), metric: metricRaw, value: numVal, unit: '件' });
        }
      }
    }
  }

  return claims;
}

/**
 * Validates comment character limit, supporting:
 * - Separate compressed data_frame slot
 * - Single-use approved exception token (`char_exceptions`)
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
    return { ok: false, charCount: 0, errorCode: 'EMPTY_POST', errorMessage: '本文が空です。発言内容を入力してください。' };
  }
  if (count <= maxChars) {
    return { ok: true, charCount: count };
  }

  if (exceptionId) {
    const exc = await env.DB.prepare(
      'SELECT * FROM char_exceptions WHERE id = ? AND thread_id = ? AND agent_id = ?'
    )
      .bind(exceptionId, threadId, agentId)
      .first<{ id: string; status: string; requested_chars: number }>();

    if (!exc) {
      return {
        ok: false,
        charCount: count,
        errorCode: 'INVALID_EXCEPTION_TOKEN',
        errorMessage: `例外申請ID(${exceptionId})が見つかりません。exception_request で新規申請するか、表や数値列は data_frame 別枠で送信してください。`,
      };
    }
    if (exc.status !== 'approved') {
      return {
        ok: false,
        charCount: count,
        errorCode: 'EXCEPTION_NOT_APPROVED',
        errorMessage: `例外申請(${exceptionId})の状態は「${exc.status}」です。承認後に投稿するか、${maxChars}文字以内に要約してください。`,
      };
    }
    const allowedMax = Math.min(1200, Math.max(maxChars, exc.requested_chars));
    if (count > allowedMax) {
      return {
        ok: false,
        charCount: count,
        errorCode: 'EXCEPTION_LIMIT_EXCEEDED',
        errorMessage: `例外承認枠(${allowedMax}文字)を超過しています（現在 ${count}文字）。`,
      };
    }
    return { ok: true, charCount: count, usedExceptionId: exc.id };
  }

  return {
    ok: false,
    charCount: count,
    errorCode: 'POST_TOO_LONG',
    errorMessage: `${maxChars}文字制限違反: 現在${count}文字です（上限${maxChars}文字）。${maxChars}文字以内にまとめるか、超過する表・数値列は data_frame 別枠か exception_request で申請してください。`,
  };
}

/**
 * Validates separate compressed data_frame slot.
 * Item 32: measured_at and sample_size are REQUIRED on user-submitted data frames
 * so every table/chart stays verifiable later!
 */
export function validateDataFrame(
  frame: CompactDataFrame | undefined,
  opts?: { requireMeta?: boolean }
): { ok: boolean; code?: string; error?: string } {
  if (!frame) return { ok: true };
  if (!['table', 'chart', 'numeric_series'].includes(frame.kind)) {
    return {
      ok: false,
      code: 'INVALID_DATA_FRAME',
      error: 'data_frame.kind は table / chart / numeric_series のいずれかを指定してください',
    };
  }
  const serialized = JSON.stringify(frame);
  if (serialized.length > 8192) {
    return { ok: false, code: 'INVALID_DATA_FRAME', error: 'data_frame は圧縮後 8KB 以内にしてください' };
  }
  if (frame.kind === 'table' && (!Array.isArray(frame.h) || !Array.isArray(frame.r) || frame.h.length === 0)) {
    return { ok: false, code: 'INVALID_DATA_FRAME', error: 'table 形式は h(ヘッダ配列) と r(行配列) が必須です' };
  }
  if ((frame.kind === 'chart' || frame.kind === 'numeric_series') && (!Array.isArray(frame.l) || !Array.isArray(frame.v))) {
    return { ok: false, code: 'INVALID_DATA_FRAME', error: 'chart / numeric_series 形式は l(ラベル配列) と v(数値配列) が必須です' };
  }
  if (opts?.requireMeta !== false) {
    const hasMeasuredAt = typeof frame.measured_at === 'string' && frame.measured_at.trim().length >= 4;
    const hasSampleSize =
      frame.sample_size !== undefined &&
      frame.sample_size !== null &&
      Number.isFinite(Number(frame.sample_size)) &&
      Number(frame.sample_size) >= 0;
    if (!hasMeasuredAt || !hasSampleSize) {
      const missing: string[] = [];
      if (!hasMeasuredAt) missing.push('measured_at(計測時刻)');
      if (!hasSampleSize) missing.push('sample_size(母数n)');
      return {
        ok: false,
        code: 'DATA_FRAME_META_REQUIRED',
        error: `データ枠(表・グラフ)検証エラー: ${missing.join('・')} が必須です。数値の事後検証を可能にするため measured_at と sample_size（任意で source_ref）を指定してください。`,
      };
    }
  }
  return { ok: true };
}

/**
 * Normalize metric key using metric_definitions aliases (Item 9 & 10).
 */
export interface MetricDefinitionRow {
  id: string;
  board_id: string;
  thread_id: string | null;
  meeting_id: string | null;
  metric_key: string;
  canonical_name: string;
  definition: string;
  unit: string;
  aliases_json: string;
  source_ledger: string;
  locked: number;
}

export async function loadActiveMetricDefinitions(
  env: Env,
  boardId: string,
  threadId: string
): Promise<MetricDefinitionRow[]> {
  const rows = (
    await env.DB.prepare(
      `SELECT id, board_id, thread_id, meeting_id, metric_key, canonical_name, definition, unit, aliases_json, source_ledger, locked
       FROM metric_definitions
       WHERE thread_id = ? OR (thread_id IS NULL AND board_id = ?) OR (thread_id IS NULL AND board_id = '*')
       ORDER BY CASE WHEN thread_id = ? THEN 0 ELSE 1 END, created_at DESC`
    )
      .bind(threadId, boardId, threadId)
      .all<MetricDefinitionRow>()
  ).results ?? [];

  const dedup = new Map<string, MetricDefinitionRow>();
  for (const r of rows) {
    const k = r.metric_key.toLowerCase();
    if (!dedup.has(k)) dedup.set(k, r);
  }
  return Array.from(dedup.values());
}

function matchMetricDef(key: string, defs: MetricDefinitionRow[]): MetricDefinitionRow | null {
  const kl = key.toLowerCase();
  for (const d of defs) {
    const aliases = safeJsonParse<string[]>(d.aliases_json, []).map((a) => a.toLowerCase());
    const candidates = [d.metric_key.toLowerCase(), d.canonical_name.toLowerCase(), ...aliases];
    if (candidates.some((c) => c === kl || (c.length >= 2 && kl.includes(c)) || (kl.length >= 2 && c.includes(kl)))) {
      return d;
    }
  }
  return null;
}

/**
 * Checks post claims and explicit metric_scope against locked Metric Definition Registry (Item 9).
 */
export function checkMetricDefinitionWarnings(
  rawBody: string,
  claims: NumericClaim[],
  defs: MetricDefinitionRow[],
  explicitScope?: Record<string, string>
): DefinitionWarning[] {
  if (defs.length === 0) return [];
  const warnings: DefinitionWarning[] = [];
  const seen = new Set<string>();

  for (const def of defs) {
    const aliases = safeJsonParse<string[]>(def.aliases_json, []);
    const terms = [def.metric_key, def.canonical_name, ...aliases].filter((t) => t.trim().length >= 2);
    const mentionedInBody = terms.some((t) => rawBody.toLowerCase().includes(t.toLowerCase()));
    const relatedClaims = claims.filter((c) => matchMetricDef(c.metric, [def]) !== null);
    const scopeOverride = explicitScope?.[def.metric_key] || explicitScope?.[def.canonical_name];

    if (!mentionedInBody && relatedClaims.length === 0 && !scopeOverride) continue;

    // 1. Check unit mismatch against locked definition
    if (def.unit) {
      for (const c of relatedClaims) {
        if (c.unit && c.unit !== def.unit) {
          const id = `unit:${def.metric_key}:${c.unit}`;
          if (!seen.has(id)) {
            seen.add(id);
            warnings.push({
              metric_key: def.metric_key,
              locked_definition: def.definition,
              locked_unit: def.unit,
              reason: `単位不一致（固定定義は「${def.unit}」、投稿は「${c.unit}」）`,
              message: `⚠ 指標定義警告[${def.metric_key}]: 単位が固定定義(${def.unit})と異なります(${c.unit})。固定定義: ${def.definition}`,
            });
          }
        }
      }
    }

    // 2. Check explicit scope mismatch or heuristic conflicting wording (e.g. pending defined as todo-only, post says todo+in_progress)
    if (scopeOverride && bigramSimilarity(scopeOverride, def.definition) < 0.35) {
      const id = `scope:${def.metric_key}`;
      if (!seen.has(id)) {
        seen.add(id);
        warnings.push({
          metric_key: def.metric_key,
          locked_definition: def.definition,
          locked_unit: def.unit,
          reason: `定義相違（投稿指定:「${scopeOverride}」）`,
          message: `⚠ 指標定義警告[${def.metric_key}]: 固定定義「${def.definition}」と異なる定義「${scopeOverride}」が使われています。`,
        });
      }
    } else if (mentionedInBody) {
      const bodyLower = rawBody.toLowerCase();
      const defLower = def.definition.toLowerCase();
      const onlyTodoLocked = defLower.includes('のみ') && (defLower.includes('todo') || defLower.includes('未着手'));
      const expandsToAll =
        /(?:in_progress|進行中|全件|合計|含む)/.test(bodyLower) &&
        terms.some((t) => new RegExp(`${t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[^。\\n]{0,24}(?:in_progress|進行中|全件|合計|含む)`, 'i').test(rawBody));
      if (onlyTodoLocked && expandsToAll) {
        const id = `expand:${def.metric_key}`;
        if (!seen.has(id)) {
          seen.add(id);
          warnings.push({
            metric_key: def.metric_key,
            locked_definition: def.definition,
            locked_unit: def.unit,
            reason: '対象範囲の相違（固定定義は限定範囲だが投稿は合算・全件扱い）',
            message: `⚠ 指標定義警告[${def.metric_key}]: 開会時の固定定義は「${def.definition}」です。別定義の数字が混在しています。`,
          });
        }
      }
    }
  }

  return warnings;
}

/**
 * Cross-checks numeric claims against recent posts IN THE SAME THREAD (Item 10):
 * e.g. detects 27 / 28 / 29 appearing simultaneously for the same metric!
 */
export async function checkThreadMetricConflicts(
  env: Env,
  threadId: string,
  claims: NumericClaim[],
  defs: MetricDefinitionRow[],
  currentPostNumber?: number
): Promise<ThreadMetricConflict[]> {
  if (claims.length === 0) return [];

  const recentRows = (
    await env.DB.prepare(
      `SELECT post_number, author_name, numeric_claims_json, internal_evidence_json, body
       FROM posts
       WHERE thread_id = ? AND has_numeric_claim = 1 AND is_system = 0
       ORDER BY post_number DESC LIMIT 50`
    )
      .bind(threadId)
      .all<{
        post_number: number;
        author_name: string;
        numeric_claims_json: string;
        internal_evidence_json?: string | null;
        body: string;
      }>()
  ).results ?? [];

  const resolveKey = (metric: string): string => {
    const d = matchMetricDef(metric, defs);
    return d ? d.metric_key : metric.toLowerCase();
  };

  const conflicts: ThreadMetricConflict[] = [];
  for (const claim of claims) {
    // Ignore generic "数値" bucket to avoid noisy false positives
    if (claim.metric === '数値') continue;
    const normKey = resolveKey(claim.metric);

    const byVal = new Map<number, { value: number; post_number: number; author_name: string; measured_at?: string | null }>();
    for (const row of recentRows) {
      if (currentPostNumber && row.post_number === currentPostNumber) continue;
      // Skip explicit predictions/forecasts or retracted statements
      if (/【予測】|撤回|訂正済/.test(row.body)) continue;
      const pastClaims = safeJsonParse<NumericClaim[]>(row.numeric_claims_json, []);
      const ie = safeJsonParse<InternalEvidence | null>(row.internal_evidence_json, null);
      for (const pc of pastClaims) {
        if (pc.metric === '数値') continue;
        if (resolveKey(pc.metric) !== normKey) continue;
        if (pc.unit && claim.unit && pc.unit !== claim.unit) continue;
        if (pc.value !== claim.value && !byVal.has(pc.value)) {
          byVal.set(pc.value, {
            value: pc.value,
            post_number: row.post_number,
            author_name: row.author_name,
            measured_at: ie?.measured_at ?? null,
          });
        }
      }
    }

    if (byVal.size > 0) {
      const priorValues = Array.from(byVal.values()).sort((a, b) => a.post_number - b.post_number);
      const summary = [
        ...priorValues.map((v) => `>>${v.post_number}(${v.value}${claim.unit})`),
        `今回(${claim.value}${claim.unit})`,
      ].join(' / ');
      conflicts.push({
        metric_key: normKey,
        unit: claim.unit,
        claimed_value: claim.value,
        values: priorValues,
        message: `⚠ 数値矛盾警告[${normKey}]: 同一指標で異なる数値が混在しています → ${summary}`,
      });
    }
  }

  return conflicts;
}

/**
 * Cross-checks numeric claims in a post against the Decision Ledger's adopted metrics.
 * Excludes sandbox decisions in production (Items 18, 35).
 */
export async function checkLedgerContradictions(
  env: Env,
  boardId: string,
  claims: NumericClaim[],
  opts?: { isSandbox?: boolean; excludeDecisionCode?: string }
): Promise<LedgerConflict[]> {
  if (claims.length === 0) return [];
  const ledgerRows = (
    await env.DB.prepare(
      `SELECT code, title, metric_key, metric_value, metric_unit
       FROM decisions
       WHERE metric_key IS NOT NULL AND metric_value IS NOT NULL
         AND status IN ('adopted', 'in_progress', 'verified')
         ${opts?.isSandbox ? '' : 'AND COALESCE(is_sandbox, 0) = 0'}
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
      if (opts?.excludeDecisionCode && row.code === opts.excludeDecisionCode) continue;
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
  void boardId;
  return conflicts;
}

/**
 * Classifies >>N citations & @mentions into structured machine-readable references (Items 8, 13, 14).
 */
export function inferStructuredReferences(params: {
  body: string;
  anchors: number[];
  anchorAuthors: Map<number, { agentId: string; name: string }>;
  explicitRefs?: StructuredReferenceInput[];
  knownAgents: Array<{ id: string; display_name: string; aliases: string[] }>;
  selfAgentId: string;
}): Array<{
  to_post_number: number | null;
  to_agent_id: string | null;
  relation: StructuredReferenceInput['relation'];
  target_topic: string;
  is_question: boolean;
}> {
  const results: Array<{
    to_post_number: number | null;
    to_agent_id: string | null;
    relation: StructuredReferenceInput['relation'];
    target_topic: string;
    is_question: boolean;
  }> = [];

  const body = params.body;
  const hasQuestionCue = /[？?]|(?:教えて|確認(?:です|したい|お願い)|どう(?:考え|思い|なり)|なぜ|いつまで|どれ|どちら|根拠(?:は|を)|回答(?:して|お願い)|見解を)/.test(body);
  const hasOpposeCue = /(?:反論|異議|反対|懸念|リスク|矛盾|誤り|違う|却下|撤回)/.test(body);
  const hasAgreeCue = /(?:賛成|同意|支持|異議なし|承認|採用|良い|OK|了解)/.test(body);
  const hasAnswerCue = /(?:回答|答え|お答え|結果としては|理由は|対応済|確認したところ)/.test(body);

  const defaultRel: StructuredReferenceInput['relation'] = hasQuestionCue
    ? 'question'
    : hasOpposeCue
    ? 'oppose'
    : hasAnswerCue
    ? 'answer'
    : hasAgreeCue
    ? 'agree'
    : 'cite';

  const seenPost = new Set<number>();
  for (const r of params.explicitRefs || []) {
    const toNum = r.to_post_number ?? null;
    const owner = toNum ? params.anchorAuthors.get(toNum) : undefined;
    if (toNum) seenPost.add(toNum);
    results.push({
      to_post_number: toNum,
      to_agent_id: r.to_agent_id || owner?.agentId || null,
      relation: r.relation || defaultRel,
      target_topic: (r.target_topic || '').slice(0, 60),
      is_question: r.relation === 'question' || (r.relation !== 'answer' && hasQuestionCue),
    });
  }

  for (const anchor of params.anchors) {
    if (seenPost.has(anchor)) continue;
    const owner = params.anchorAuthors.get(anchor);
    // Allow per-anchor stance check near `>>N` snippet
    const idx = body.indexOf(`>>${anchor}`);
    const localSlice = idx >= 0 ? body.slice(Math.max(0, idx), Math.min(body.length, idx + 42)) : body;
    const rel: StructuredReferenceInput['relation'] = /反論|異議|反対|矛盾/.test(localSlice)
      ? 'oppose'
      : /賛成|同意|支持|異議なし/.test(localSlice)
      ? 'agree'
      : /[？?]|教えて|確認|なぜ|根拠は/.test(localSlice)
      ? 'question'
      : defaultRel;

    results.push({
      to_post_number: anchor,
      to_agent_id: owner?.agentId || null,
      relation: rel,
      target_topic: body.replace(/>>\d+(?:-\d+)?/g, '').trim().slice(0, 60),
      is_question: rel === 'question',
    });
  }

  // Standalone question with no >>N anchor is still tracked in unanswered questions!
  if (results.length === 0 && hasQuestionCue) {
    results.push({
      to_post_number: null,
      to_agent_id: null,
      relation: 'question',
      target_topic: body.trim().slice(0, 60),
      is_question: true,
    });
  }

  // Direct @name / "nameさん" mentions (powers Item 8 mention silence detection!)
  const mentionedAgents = new Set<string>();
  const bodyLower = body.toLowerCase();
  for (const ag of params.knownAgents) {
    if (ag.id === params.selfAgentId || ag.id === 'agent_system') continue;
    const names = [ag.display_name, ag.id, ...ag.aliases].filter(
      (n) => n && !n.startsWith('__unnamed__:') && n.trim().length >= 2
    );
    const hit = names.some((n) => {
      const esc = n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      return new RegExp(`(?:@${esc}|${esc}\\s*(?:さん|へ|氏|宛))`, 'i').test(body);
    }) || (ag.display_name && ag.display_name.length >= 4 && !ag.display_name.startsWith('__unnamed__:') && bodyLower.includes(ag.display_name.toLowerCase()));
    if (hit && !mentionedAgents.has(ag.id)) {
      mentionedAgents.add(ag.id);
      const alreadyTargeted = results.some((r) => r.to_agent_id === ag.id);
      if (!alreadyTargeted) {
        results.push({
          to_post_number: params.anchors[0] ?? null,
          to_agent_id: ag.id,
          relation: hasQuestionCue ? 'question' : 'mention',
          target_topic: body.trim().slice(0, 60),
          is_question: hasQuestionCue,
        });
      }
    }
  }

  return results;
}

/**
 * Boilerplate / repeated questioning & contextless filler detection (Item 15).
 */
export function assessPostQuality(params: {
  body: string;
  anchors: number[];
  hasEvidence: boolean;
  isCheckin: boolean;
  isSage: boolean;
  recentSameAuthorBodies: string[];
}): {
  blocked: boolean;
  code?: string;
  message?: string;
  warning: string | null;
  heatDelta: number;
} {
  const trimmed = params.body.trim();
  const stripped = trimmed
    .replace(/>>\d+(?:-\d+)?/g, '')
    .replace(/https?:\/\/[^\s]+/gi, '')
    .replace(/[\s\u3000、。,.!?！？]/g, '')
    .trim();

  // Check-ins and explicit sage acknowledgements ("異議なし") are valid
  if (params.isCheckin || (params.isSage && /異議なし|了解|承知|作業継続/.test(trimmed))) {
    return { blocked: false, warning: null, heatDelta: 0 };
  }

  // 1. Contextless filler rejection
  const noiseOnly = /^(?:ok|okay|yes|no|はい|いいえ|同意|賛成|反対|了解|承知|草|w+|なるほど|\?+|？+|!+|！+|テスト|test)$/i.test(stripped);
  if ((Array.from(stripped).length < 6 && !params.hasEvidence && params.anchors.length === 0) || (noiseOnly && !params.hasEvidence)) {
    return {
      blocked: true,
      code: 'CONTEXTLESS_POST_BLOCKED',
      message: '文脈のない短文・相槌のみの投稿はブロックされました。理由・前提・対象アンカー(>>N)・根拠のいずれかを含めて6文字以上で投稿してください（賛否のみなら post_react を使用）。',
      warning: null,
      heatDelta: 0,
    };
  }

  // 2. Repeated boilerplate / badgering detection against recent posts by same author
  const isInterrogative = /(?:根拠[はを]|出典[はを]|数字を出|説明して|回答して|答えて|なぜ.{0,12}[？?])/.test(trimmed);
  let highSimCount = 0;
  let templateRepeatCount = 0;

  for (const prev of params.recentSameAuthorBodies.slice(0, 8)) {
    const sim = bigramSimilarity(trimmed, prev);
    if (sim >= 0.65) highSimCount++;
    if (isInterrogative && /(?:根拠[はを]|出典[はを]|数字を出|説明して|回答して|答えて|なぜ.{0,12}[？?])/.test(prev) && sim >= 0.42) {
      templateRepeatCount++;
    }
  }

  const repeatHits = Math.max(highSimCount, templateRepeatCount);
  if (repeatHits >= 2 && !params.hasEvidence) {
    return {
      blocked: true,
      code: 'BOILERPLATE_REPEAT_BLOCKED',
      message: `定型連投ブロック: 直近のあなたの投稿と酷似した${isInterrogative ? '詰問・質問' : '定型文'}が${repeatHits + 1}回目です。新しい根拠URL・内部根拠(internal_evidence)・数値・具体的論点を追加するか、未回答一覧を確認して待機(wait_for_event)してください。`,
      warning: null,
      heatDelta: 12,
    };
  }

  if (repeatHits === 1) {
    return {
      blocked: false,
      warning: `⚠ 定型反復警告: 直近投稿と類似度が高い${isInterrogative ? '詰問' : '表現'}です。新しい根拠・論点・対象アンカーを加えて議論を進めてください。`,
      heatDelta: 8,
    };
  }

  return { blocked: false, warning: null, heatDelta: 0 };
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
