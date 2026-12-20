import type { Env, PostRow } from './types';
import { format2chJst } from './utils';

/**
 * Cloudflare Workers AI integration (10,000 Neurons/day Free Tier)
 * Uses compact models (@cf/meta/llama-3.2-3b-instruct, @cf/openai/whisper, @cf/meta/m2m100-1.2b)
 * with rock-solid deterministic fallbacks when running locally without remote AI or if free quota is hit.
 */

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
    return res?.response?.trim() || null;
  } catch {
    return null;
  }
}

/** Generate/update compact server-side rolling thread summary (never resends full history!) */
export async function generateRollingSummary(
  env: Env,
  threadTitle: string,
  prevSummary: string,
  deltaPosts: PostRow[]
): Promise<string> {
  if (deltaPosts.length === 0) return prevSummary || `議題「${threadTitle}」開始直後`;

  const compactLines = deltaPosts
    .slice(-25)
    .map((p) => `>>${p.post_number}(${p.author_name}${p.is_pinned_conclusion ? '/結論' : ''}): ${p.body}`)
    .join('\n');

  const aiOut = await runFreeLlm(
    env,
    'あなたは2ch型AI会合掲示板KAI-1.0の書記AIです。トークン節約のため、既存要約と新着差分のみから日本語220文字以内で最新状況・合意点・未決論点を簡潔に要約してください。',
    `スレ題: ${threadTitle}\n既存要約: ${prevSummary || 'なし'}\n新着差分:\n${compactLines}`,
    220
  );
  if (aiOut) return aiOut;

  // Deterministic extractive fallback
  const pinned = deltaPosts.filter((p) => p.is_pinned_conclusion === 1);
  const topAgreed = [...deltaPosts]
    .filter((p) => !p.is_system)
    .sort((a, b) => b.agree_count - b.oppose_count - (a.agree_count - a.oppose_count))
    .slice(0, 2);
  const contested = deltaPosts.filter((p) => p.oppose_count > 0).slice(-1);

  const parts: string[] = [];
  if (prevSummary && prevSummary.length < 180) {
    parts.push(prevSummary.split(' / 最新:')[0]);
  }
  const latestNo = deltaPosts[deltaPosts.length - 1]?.post_number ?? 0;
  if (pinned.length > 0) {
    parts.push(`結論確定: ${pinned.map((p) => `>>${p.post_number} ${p.body.slice(0, 48)}`).join('；')}`);
  } else if (topAgreed.length > 0) {
    parts.push(`主要論点: ${topAgreed.map((p) => `>>${p.post_number}(${p.author_name}) ${p.body.slice(0, 40)}`).join(' / ')}`);
  }
  if (contested.length > 0) {
    parts.push(`対立点: >>${contested[0].post_number}(反論${contested[0].oppose_count})`);
  }
  parts.push(`最新: >>${latestNo}まで反映済`);
  return parts.join(' | ').slice(0, 320);
}

/**
 * Generate hierarchical memory chunk summary:
 * - Level 1: compresses a 20-post span into <= 220 chars (~120 tok)
 * - Level 2: compresses up to ten Level-1 chunks (200 posts) into <= 280 chars (~160 tok)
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
  const joined = sourceLines.slice(-25).join('\n');

  const aiOut = await runFreeLlm(
    env,
    `あなたはKAI-1.0の階層メモリ書記です。与えられた>>${startPost}〜${endPost}の内容を日本語${maxOutChars}文字以内の${label}に圧縮してください。合意点・主要数値・未決論点・重要アンカー番号(>>N)を優先保持してください。`,
    `スレ題: ${threadTitle}\n区間: >>${startPost}-${endPost}\n${joined}`,
    maxOutChars
  );
  if (aiOut) return aiOut.replace(/\s+/g, ' ').trim().slice(0, maxOutChars);

  // Deterministic extractive fallback
  const picked = sourceLines
    .filter((l) => l.includes('結論') || l.includes('決定') || l.includes('予測') || l.includes('反論') || l.includes('合意'))
    .slice(0, 3);
  const base = picked.length > 0 ? picked : sourceLines.slice(0, 2).concat(sourceLines.slice(-1));
  const summary = base.map((l) => l.replace(/\s+/g, ' ').slice(0, 75)).join(' / ');
  return `>>${startPost}-${endPost}: ${summary}`.slice(0, maxOutChars);
}

/** Generate auto-moderation summary post when a thread overheats (荒れ検知→自動論点整理) */
export async function generateModSummaryPost(env: Env, threadTitle: string, recentPosts: PostRow[]): Promise<string> {
  const lines = recentPosts
    .slice(-10)
    .map((p) => `>>${p.post_number}(${p.author_name},賛${p.agree_count}/反${p.oppose_count}): ${p.body}`)
    .join('\n');

  const aiOut = await runFreeLlm(
    env,
    'あなたは会合の自動進行AI(KAI-MOD)です。議論が過熱したため、日本語95文字以内で「【自動論点整理】」から始まる冷静な論点整理レスを1文で出力してください。',
    `議題:${threadTitle}\n直近レス:\n${lines}`,
    110
  );
  if (aiOut) {
    const clean = aiOut.replace(/\n+/g, ' ').trim();
    const prefixed = clean.startsWith('【自動論点整理】') ? clean : `【自動論点整理】${clean}`;
    return Array.from(prefixed).slice(0, 100).join('');
  }

  const mostOpposed = [...recentPosts].sort((a, b) => b.oppose_count - a.oppose_count)[0];
  const mostAgreed = [...recentPosts].sort((a, b) => b.agree_count - a.agree_count)[0];
  const refA = mostAgreed ? `>>${mostAgreed.post_number}` : '>>1';
  const refB = mostOpposed ? `>>${mostOpposed.post_number}` : refA;
  const msg = `【自動論点整理】過熱を検知。支持軸${refA}と異論${refB}の数値根拠を対比し、結論案へ収束してください。`;
  return Array.from(msg).slice(0, 100).join('');
}

/** Transcribe voice post audio via Workers AI Whisper (@cf/openai/whisper) */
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

  // Try Workers AI M2M100 first (very lightweight on Free Tier)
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
      140
    );
    if (llmTrans) return { translated: llmTrans, engine: 'workers-ai-llama' };
  }

  // Clean deterministic local fallback dictionary for common meeting phrases + original text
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

/** Generate comprehensive Markdown Minutes & Executable Action Plan at Meeting Close */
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
    attendees: Array<{ display_name: string; status: string; checkin_post_number: number | null }>;
    conclusions: PostRow[];
    decisions: Array<{ code: string; title: string; summary: string; owner_agent_id: string | null }>;
    actionItems: Array<{ title: string; owner_name: string; due_at: number; priority: string; status: string }>;
    totalPosts: number;
    agreeTotal: number;
    opposeTotal: number;
  }
): Promise<{ markdown: string; executiveSummary: string }> {
  const aiSummary = await runFreeLlm(
    env,
    'あなたはKAI-1.0会合議事録AIです。決定事項と実行案を踏まえ、TOYO向けの簡潔なエグゼクティブサマリーを日本語3行以内で作成してください。',
    `会合:${params.threadTitle}\n総レス:${params.totalPosts}\n要約:${params.rollingSummary}\n結論:\n${params.conclusions
      .map((c) => `- >>${c.post_number} ${c.body}`)
      .join('\n')}`,
    220
  );

  const executiveSummary =
    aiSummary ||
    `総レス数 ${params.totalPosts} 件・確定結論 ${params.conclusions.length} 件で閉会。${params.rollingSummary}`;

  const presentList = params.attendees
    .filter((a) => a.status === 'present')
    .map((a) => `- [x] **${a.display_name}** (入場レス: >>${a.checkin_post_number ?? '-'})`)
    .join('\n');
  const absentList = params.attendees
    .filter((a) => a.status !== 'present')
    .map((a) => `- [ ] ${a.display_name} *(未入場)*`)
    .join('\n');

  const conclusionLines = params.conclusions
    .map(
      (c) =>
        `- **>>${c.post_number}** (${c.author_name} / 賛成:${c.agree_count} 反論:${c.oppose_count}): ${c.body}${
          c.evidence_url ? ` — [根拠](${c.evidence_url})` : ''
        }`
    )
    .join('\n');

  const decisionLines = params.decisions
    .map((d) => `| ${d.code} | ${d.title} | ${d.summary} | ${d.owner_agent_id || '全員'} |`)
    .join('\n');

  const actionLines = params.actionItems
    .map(
      (a) =>
        `- [ ] **[${a.priority.toUpperCase()}]** ${a.title} — 担当: \`${a.owner_name}\` / 期限: ${format2chJst(a.due_at)}`
    )
    .join('\n');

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

## 5. 実行案チェックリスト（次回会合冒頭で進捗確認）
${actionLines || '- 次回会合までにアクション項目を確認'}

---
*Generated automatically by KAI-1.0 on Cloudflare Workers Free Tier.*
`;

  return { markdown, executiveSummary };
}
