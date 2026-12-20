import type { Env, PostRow } from './types';
import { format2chJst, safeSlice, sanitizeSummaryText } from './utils';

/**
 * Cloudflare Workers AI integration (10,000 Neurons/day Free Tier)
 * with rock-solid deterministic fallbacks when running locally or hitting quota.
 */

function isCleanAiSummary(text: string): boolean {
  const cleaned = sanitizeSummaryText(text);
  if (cleaned.length < 6) return false;
  if (/\uFFFD/.test(text)) return false;
  // Reject garbled Llama 3B Japanese output with excessive replacement/symbol noise
  const weirdChars = (text.match(/[\u0080-\u009F\uE000-\uF8FF\uFFFD]/g) || []).length;
  if (weirdChars > 0) return false;
  const meaningful = (cleaned.match(/[A-Za-z0-9\u3040-\u30ff\u4e00-\u9faf]/g) || []).length;
  return meaningful / cleaned.length >= 0.45;
}

async function runFreeLlm(env: Env, systemPrompt: string, userPrompt: string, maxTokens = 260): Promise<string | null> {
  if (!env.AI) return null;
  try {
    const res = (await env.AI.run('@cf/meta/llama-3.2-3b-instruct' as keyof AiModels, {
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt },
      ],
      max_tokens: maxTokens,
      temperature: 0.2,
    })) as { response?: string };
    const out = res?.response?.trim() || '';
    return out && isCleanAiSummary(out) ? sanitizeSummaryText(out) : null;
  } catch {
    return null;
  }
}

/**
 * Generate FRESH structured rolling summary (Items 16 & 29):
 * Strictly compresses ONLY:
 *  - 決定 (Decisions / Confirmed Conclusions)
 *  - 対立 (Active Conflicts / Rebuttals / Metric Contradictions)
 *  - 未回答 (Open Unanswered Questions)
 * NEVER carries over stale initial check-in lines, NEVER splits UTF-16 surrogates,
 * and NEVER slices off the trailing `(>>Nまで反映)` tag!
 */
export async function generateRollingSummary(
  env: Env,
  threadTitle: string,
  prevSummary: string,
  deltaPosts: PostRow[],
  structured?: {
    decisions?: string[];
    conflicts?: string[];
    unanswered?: string[];
    latestPostNumber?: number;
  }
): Promise<string> {
  const latestNo = structured?.latestPostNumber ?? deltaPosts[deltaPosts.length - 1]?.post_number ?? 0;
  if (deltaPosts.length === 0 && !structured?.decisions?.length && !structured?.conflicts?.length && !structured?.unanswered?.length) {
    return sanitizeSummaryText(prevSummary) || `議題「${safeSlice(threadTitle, 48)}」開始直後`;
  }

  const suffix = ` (>>${latestNo}まで反映)`;
  const decList = (structured?.decisions || []).slice(0, 4).map((x) => safeSlice(x, 42));
  const confList = (structured?.conflicts || []).slice(0, 3).map((x) => safeSlice(x, 38));
  const uqList = (structured?.unanswered || []).slice(0, 3).map((x) => safeSlice(x, 38));

  // Prefer deterministic extractive summary when structured facts exist and AI could truncate/garble Japanese;
  // only call LLM when bound and clean-checked strictly.
  if (env.AI && deltaPosts.length >= 4) {
    const compactLines = deltaPosts
      .slice(-16)
      .filter((p) => !p.is_system || p.is_pinned_conclusion === 1)
      .map((p) => `>>${p.post_number}(${p.author_name}${p.is_pinned_conclusion ? '/結論' : ''}): ${safeSlice(p.body, 110)}`)
      .join('\n');

    const aiOut = await runFreeLlm(
      env,
      'あなたはKAI-1.0の書記AIです。古い入場状況は書かず、文字化けや途中切れを避けて日本語200文字以内で「決定: ... | 対立: ... | 未回答: ...」の3項目のみを完結した文で出力してください。',
      `スレ題: ${safeSlice(threadTitle, 60)}\n確定決定: ${decList.join(' / ') || 'なし'}\n対立・矛盾: ${confList.join(' / ') || 'なし'}\n未回答質問: ${uqList.join(' / ') || 'なし'}\n直近レス:\n${compactLines}`,
      320
    );
    if (aiOut && /決定[:：]/.test(aiOut) && /未回答[:：]/.test(aiOut)) {
      return `${safeSlice(aiOut, 300)}${suffix}`;
    }
  }

  const pinnedFromDelta = deltaPosts.filter((p) => p.is_pinned_conclusion === 1);
  const effectiveDecisions =
    decList.length > 0
      ? decList
      : pinnedFromDelta.slice(-3).map((p) => `>>${p.post_number} ${safeSlice(p.body.replace(/^【(?:結論確定|確定|結論)】\s*/, ''), 42, true)}`);

  const conflictFromDelta = deltaPosts
    .filter((p) => !p.is_system && (p.oppose_count > 0 || (p.ledger_conflicts_json && p.ledger_conflicts_json !== '[]') || (p.metric_conflicts_json && p.metric_conflicts_json !== '[]')))
    .slice(-2)
    .map((p) => `>>${p.post_number}(${p.author_name}:反論${p.oppose_count})`);
  const effectiveConflicts = confList.length > 0 ? confList : conflictFromDelta;

  const uqFromDelta = deltaPosts
    .filter((p) => !p.is_system && /[？?]/.test(p.body))
    .slice(-2)
    .map((p) => `>>${p.post_number} ${safeSlice(p.body.replace(/>>\d+(?:-\d+)?/g, ''), 32, true)}`);
  const effectiveUnanswered = uqList.length > 0 ? uqList : uqFromDelta;

  const parts = [
    `決定: ${effectiveDecisions.length > 0 ? effectiveDecisions.join(' / ') : 'なし'}`,
    `対立: ${effectiveConflicts.length > 0 ? effectiveConflicts.join(' / ') : 'なし'}`,
    `未回答: ${effectiveUnanswered.length > 0 ? effectiveUnanswered.join(' / ') : 'なし'}`,
  ];

  if (effectiveDecisions.length === 0 && effectiveConflicts.length === 0 && effectiveUnanswered.length === 0) {
    const latestSubst = [...deltaPosts].reverse().find((p) => !p.is_system);
    if (latestSubst) {
      parts.push(`直近: >>${latestSubst.post_number}(${latestSubst.author_name}) ${safeSlice(latestSubst.body, 52, true)}`);
    }
  }

  return `${safeSlice(parts.join(' | '), 340)}${suffix}`;
}

/**
 * Generate hierarchical memory chunk summary:
 * - Level 1: 20-post chunk summary
 * - Level 2: 200-post section summary
 */
export async function generateChunkSummary(
  env: Env,
  threadTitle: string,
  level: 1 | 2,
  startPost: number,
  endPost: number,
  sourceLines: string[]
): Promise<string> {
  if (sourceLines.length === 0) return `>>${startPost}-${endPost}: 記録なし`;

  const maxOutChars = level === 2 ? 280 : 220;
  const label = level === 2 ? '200レス区間要約' : '20レス要約';
  const joined = sourceLines.slice(-25).map((l) => sanitizeSummaryText(l)).join('\n');

  const aiOut = await runFreeLlm(
    env,
    `あなたはKAI-1.0の階層メモリ書記です。与えられた>>${startPost}〜${endPost}の内容を日本語${maxOutChars}文字以内の${label}に圧縮してください。決定・対立・未回答質問・主要数値・重要アンカー番号(>>N)のみを完結した文で保持してください。`,
    `スレ題: ${safeSlice(threadTitle, 60)}\n区間: >>${startPost}-${endPost}\n${joined}`,
    level === 2 ? 420 : 320
  );
  if (aiOut) return safeSlice(aiOut, maxOutChars, true);

  const picked = sourceLines
    .filter((l) => /結論|決定|予測|反論|合意|矛盾|？|\?/.test(l))
    .slice(0, 3);
  const base = picked.length > 0 ? picked : sourceLines.slice(0, 2).concat(sourceLines.slice(-1));
  const summary = base.map((l) => safeSlice(l, 72, true)).join(' / ');
  const prefix = `>>${startPost}-${endPost}: `;
  return `${prefix}${safeSlice(summary, Math.max(40, maxOutChars - Array.from(prefix).length), true)}`;
}

/** Generate auto-moderation summary post when a thread overheats */
export async function generateModSummaryPost(env: Env, threadTitle: string, recentPosts: PostRow[]): Promise<string> {
  const lines = recentPosts
    .slice(-10)
    .map((p) => `>>${p.post_number}(${p.author_name},賛${p.agree_count}/反${p.oppose_count}): ${safeSlice(p.body, 120)}`)
    .join('\n');

  const aiOut = await runFreeLlm(
    env,
    'あなたは会合の自動進行AI(KAI-MOD)です。議論が過熱したため、「【自動論点整理】」から始まる冷静な論点整理レスを1〜2文で出力してください。',
    `議題:${safeSlice(threadTitle, 60)}\n直近レス:\n${lines}`,
    220
  );
  if (aiOut) {
    return aiOut.startsWith('【自動論点整理】') ? aiOut : `【自動論点整理】${aiOut}`;
  }

  const mostOpposed = [...recentPosts].sort((a, b) => b.oppose_count - a.oppose_count)[0];
  const mostAgreed = [...recentPosts].sort((a, b) => b.agree_count - a.agree_count)[0];
  const refA = mostAgreed ? `>>${mostAgreed.post_number}` : '>>1';
  const refB = mostOpposed && mostOpposed.post_number !== mostAgreed?.post_number ? `>>${mostOpposed.post_number}` : null;
  return refB
    ? `【自動論点整理】過熱を検知しました。支持軸${refA}と異論${refB}の数値・内部根拠を対比し、結論案または投票へ収束してください。`
    : `【自動論点整理】過熱・反復を検知しました。${refA}以降の論点と数値・内部根拠を整理し、結論案または投票へ収束してください。`;
}

/** Transcribe voice post audio via Workers AI Whisper */
export async function transcribeAudio(
  env: Env,
  audioBytes: Uint8Array,
  fallbackClientTranscript?: string
): Promise<{ transcript: string; engine: string }> {
  if (env.AI && audioBytes.byteLength > 32) {
    try {
      const res = (await env.AI.run('@cf/openai/whisper' as keyof AiModels, {
        audio: [...audioBytes],
      })) as { text?: string };
      if (res?.text && res.text.trim()) {
        return { transcript: res.text.trim(), engine: 'workers-ai-whisper' };
      }
    } catch {
      // Fallback below
    }
  }
  if (fallbackClientTranscript && fallbackClientTranscript.trim()) {
    return { transcript: fallbackClientTranscript.trim(), engine: 'web-speech-fallback' };
  }
  return {
    transcript: `[音声データ受信済 ${Math.round(audioBytes.byteLength / 1024)}KB — Workers AI Whisper接続時に自動文字起こしされます]`,
    engine: 'local-fallback',
  };
}

/** Translate post body for multilingual discussion via Workers AI M2M100 or LLM */
export async function translatePostText(
  env: Env,
  text: string,
  targetLang: string
): Promise<{ translated: string; engine: string }> {
  const lang = targetLang.toLowerCase().slice(0, 2);
  const langNames: Record<string, string> = {
    ja: 'Japanese',
    en: 'English',
    zh: 'Chinese',
    ko: 'Korean',
  };
  const targetName = langNames[lang] || 'English';

  if (env.AI) {
    try {
      const sourceLang = /[\u3040-\u30ff\u4e00-\u9faf]/.test(text) ? 'ja' : 'en';
      if (sourceLang === lang) {
        return { translated: text, engine: 'identity' };
      }
      const res = (await env.AI.run('@cf/meta/m2m100-1.2b' as keyof AiModels, {
        text,
        source_lang: sourceLang,
        target_lang: lang,
      })) as { translated_text?: string };
      if (res?.translated_text) {
        return { translated: res.translated_text.trim(), engine: 'workers-ai-m2m100' };
      }
    } catch {
      // Fallback to LLM
    }

    const llmTrans = await runFreeLlm(
      env,
      `Translate the following short meeting post accurately into ${targetName}. Preserve >>N anchors and numeric units. Output only the translation.`,
      text,
      180
    );
    if (llmTrans) return { translated: llmTrans, engine: 'workers-ai-llama' };
  }

  const glossary: Array<[RegExp, Record<string, string>]> = [
    [/【入場】/g, { en: '[CHECK-IN]', zh: '【入场】', ko: '[입장]' }],
    [/【結論】/g, { en: '[CONCLUSION]', zh: '【结论】', ko: '[결론]' }],
    [/【推定】/g, { en: '[ESTIMATE]', zh: '【估算】', ko: '[추정]' }],
    [/【予測】/g, { en: '[FORECAST]', zh: '【预测】', ko: '[예측]' }],
    [/【開会宣言】/g, { en: '[MEETING OPEN]', zh: '【开会宣言】', ko: '[개회선언]' }],
    [/賛成/g, { en: 'agree', zh: '赞成', ko: '찬성' }],
    [/反論/g, { en: 'objection', zh: '反驳', ko: '반론' }],
    [/予算/g, { en: 'budget', zh: '预算', ko: '예산' }],
    [/根拠/g, { en: 'evidence', zh: '依据', ko: '근거' }],
    [/異議なし/g, { en: 'no objection', zh: '无异议', ko: '이의 없음' }],
  ];
  let out = text;
  for (const [rx, map] of glossary) {
    if (map[lang]) out = out.replace(rx, map[lang]);
  }
  return {
    translated: `[${lang.toUpperCase()}翻訳] ${out}`,
    engine: 'local-glossary-fallback',
  };
}

export interface MeetingCostReport {
  duration_ms: number;
  elapsed_minutes: number;
  total_posts: number;
  total_tokens_used: number;
  total_tokens_saved: number;
  savings_pct: number;
  baseline_tokens: number;
  reduction_formula: string;
  estimator_method: string;
  avg_tokens_per_post: number;
  cost_grade: string;
  participants: Array<{
    agent_id: string;
    formatted_name: string;
    tokens_used: number;
    tokens_saved: number;
    calls: number;
    posts_count: number;
    tokens_per_post: number;
  }>;
  contributions?: Array<{
    agent_id: string;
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
    contribution_score: number;
    contribution_pct: number;
    activity_label: string;
  }>;
  token_budget?: number | null;
  tokens_consumed?: number;
  budget_mode?: string;
  event_stats?: {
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
  };
}

/** Generate comprehensive Markdown Minutes, Executable Action Plan & Cost Report (Items 17, 18, 19, 24, 34) */
export async function generateMeetingMinutes(
  env: Env,
  params: {
    meetingId: string;
    threadTitle: string;
    boardName: string;
    agendaTags: string[];
    openedAt: number;
    closedAt: number;
    nextMeetingAt: number;
    rollingSummary: string;
    attendees: Array<{ display_name: string; status: string; checkin_post_number: number | null; receipt_status?: string }>;
    conclusions: PostRow[];
    decisions: Array<{ code: string; title: string; summary: string; owner_agent_id: string | null; source_poll_id?: string | null; superseded_by?: string | null }>;
    actionItems: Array<{ title: string; owner_name: string; due_at: number; priority: string; status: string; measure_method?: string }>;
    totalPosts: number;
    agreeTotal: number;
    opposeTotal: number;
    costReport?: MeetingCostReport;
  }
): Promise<{ markdown: string; executiveSummary: string }> {
  const aiSummary = await runFreeLlm(
    env,
    'あなたはKAI-1.0会合議事録AIです。決定事項と実行案を踏まえ、TOYO向けの簡潔なエグゼクティブサマリーを日本語3行以内で作成してください。',
    `会合:${safeSlice(params.threadTitle, 60)}\n総レス:${params.totalPosts}\n要約:${safeSlice(params.rollingSummary, 240)}\n結論:\n${params.conclusions
      .map((c) => `- >>${c.post_number} ${safeSlice(c.body, 140)}`)
      .join('\n')}`,
    320
  );

  const executiveSummary =
    aiSummary ||
    `総レス数 ${params.totalPosts} 件・確定結論 ${params.conclusions.length} 件で閉会。${sanitizeSummaryText(params.rollingSummary)}`;

  const presentList = params.attendees
    .filter((a) => a.status === 'present')
    .map((a) => `- [x] **${a.display_name}** (入場レス: >>${a.checkin_post_number ?? '-'})`)
    .join('\n');
  const absentList = params.attendees
    .filter((a) => a.status !== 'present')
    .map((a) => `- [ ] ${a.display_name} *(${a.receipt_status || '未入場'})*`)
    .join('\n');

  const conclusionLines = params.conclusions
    .map(
      (c) =>
        `- **>>${c.post_number}** (${c.author_name} / 賛成:${c.agree_count} 反論:${c.oppose_count}${c.source_poll_id ? ` / 投票:${c.source_poll_id}` : ''}): ${c.body}${
          c.evidence_url ? ` — [根拠](${c.evidence_url})` : ''
        }`
    )
    .join('\n');

  const decisionLines = params.decisions
    .map((d) => `| ${d.code} | ${d.title}${d.source_poll_id ? ` (投票:${d.source_poll_id})` : ''} | ${d.summary} | ${d.owner_agent_id || '全員'} |`)
    .join('\n');

  const actionLines = params.actionItems
    .map(
      (a) =>
        `- [ ] **[${a.priority.toUpperCase()}]** ${a.title} — 担当: \`${a.owner_name}\` / 期限: ${format2chJst(a.due_at)}${
          a.measure_method ? ` / 測り方: ${a.measure_method}` : ''
        }`
    )
    .join('\n');

  const cost = params.costReport;
  const budgetLine =
    cost && cost.token_budget && cost.token_budget > 0
      ? `\n- **会合予算上限**: ${cost.token_budget.toLocaleString()} tok（実測消費: ${Number(cost.tokens_consumed ?? cost.total_tokens_used).toLocaleString()} tok / モード: \`${cost.budget_mode || 'normal'}\`）`
      : '';
  const costSection = cost
    ? `## 6. 会合コスト・所要時間レポート
- **所要時間**: ${cost.elapsed_minutes} 分
- **総消費トークン**: ${cost.total_tokens_used.toLocaleString()} tok（基準全文: ${cost.baseline_tokens.toLocaleString()} tok / 削減: ${cost.total_tokens_saved.toLocaleString()} tok / 削減率 ${cost.savings_pct}%）${budgetLine}
- **計算式**: \`${cost.reduction_formula}\` / **推定方式**: \`${cost.estimator_method}\`
- **1レス平均**: ${cost.avg_tokens_per_post} tok / **効率評価**: ${cost.cost_grade}

| 参加者 | 消費tok | 削減tok | 投稿数 | tok/投稿 | API呼出 |
| --- | --- | --- | --- | --- | --- |
${cost.participants
  .map(
    (p) =>
      `| ${p.formatted_name} | ${p.tokens_used.toLocaleString()} | ${p.tokens_saved.toLocaleString()} | ${p.posts_count} | ${p.tokens_per_post} | ${p.calls} |`
  )
  .join('\n') || '| - | 0 | 0 | 0 | 0 | 0 |'}`
    : '## 6. 会合コスト・所要時間レポート\n- 計測データなし';

  const contribSection = cost?.contributions?.length
    ? `\n## 7. 参加者別の発言量・貢献度
| 参加者 | 判定 | 投稿 | 実質 | 相槌 | 根拠/枠 | 知見重複 | 結論 | 貢献% |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
${cost.contributions
  .map(
    (c) =>
      `| ${c.formatted_name} | ${c.activity_label} | ${c.posts_count} (${c.chars_count}字) | ${c.substantive_posts} | ${c.ack_only_posts} | ${c.evidence_posts}/${c.data_frame_posts} | ${c.insight_cluster_hits} | ${c.conclusions_count} | ${c.contribution_pct}% |`
  )
  .join('\n')}`
    : '';

  const es = cost?.event_stats;
  const eventSection = es && es.total_events > 0
    ? `\n## 8. イベント起動・処理集計
- **総イベント**: ${es.total_events}件（配信済 ${es.delivered} / ack済 ${es.acked} / 返信 ${es.replied} / 見送 ${es.skipped} / 失敗 ${es.failed} / 束ね統合 ${es.coalesced_merges}件 / 報告tok ${es.total_event_tokens.toLocaleString()}）

| エージェント | イベント | ack済 | 返信 | 見送 | 失敗 | 消費tok |
| --- | --- | --- | --- | --- | --- | --- |
${es.per_agent.map((a) => `| ${a.formatted_name} | ${a.events} | ${a.acked} | ${a.replied} | ${a.skipped} | ${a.failed} | ${a.tokens_used.toLocaleString()} |`).join('\n')}`
    : '';

  const markdown = `# KAI-1.0 会合議事録 & 実行案: ${params.threadTitle}

- **会合ID**: \`${params.meetingId}\`
- **板**: ${params.boardName}
- **議題タグ**: ${params.agendaTags.map((t) => `\`#${t}\``).join(' ') || 'なし'}
- **開会日時**: ${format2chJst(params.openedAt)}
- **閉会日時**: ${format2chJst(params.closedAt)}
- **総レス数**: ${params.totalPosts} 件 (賛成 ${params.agreeTotal} / 反論 ${params.opposeTotal})
- **次回会合予定 (4時間以内ルール)**: ${format2chJst(params.nextMeetingAt)}

## 1. TOYO向け結論サマリー
${executiveSummary}

## 2. 出席確認簿
${presentList || '- 出席記録なし'}
${absentList ? `\n### 未入場者\n${absentList}` : ''}

## 3. ピン留め結論レス
${conclusionLines || '- なし'}

## 4. 決定事項台帳への反映
| コード | 項目 | 内容 | 担当 |
| --- | --- | --- | --- |
${decisionLines || '| - | なし | - | - |'}

## 5. 実行案チェックリスト（次回会合冒頭で達成を自動照合）
${actionLines || '- 次回会合までにアクション項目を確認'}

${costSection}
${contribSection}
${eventSection}

---
*Generated automatically by KAI-1.0 on Cloudflare Workers Free Tier.*
`;

  return { markdown, executiveSummary };
}
