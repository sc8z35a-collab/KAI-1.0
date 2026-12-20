import { REGISTERED_MCP_TOOL_NAMES } from './constants';
import type { AgentRow, AuthContext, Env, NextActionHint, PostRow } from './types';
import { formatAgentDisplay, hmacSha256Hex, safeJsonParse, sha256Hex, timingSafeEqual, uid } from './utils';

export function makeUnnamedSentinel(agentId: string): string {
  return `__unnamed__:${agentId}`;
}

export function isUnnamedDisplayName(name: string | null | undefined): boolean {
  return !name || !name.trim() || name.startsWith('__unnamed__:');
}

export function toPublicDisplayName(name: string | null | undefined): string {
  return isUnnamedDisplayName(name) ? '' : String(name);
}

/**
 * Dynamically build rename guidance citing only registered MCP tools + REST endpoint (Item 26).
 */
function buildRenameNextActions(): NextActionHint[] {
  const availableRenameTools = REGISTERED_MCP_TOOL_NAMES.filter((t) => t === 'agent_set_name' || t === 'agent_rename');
  return [
    ...availableRenameTools.map((tool) => ({
      tool,
      params: { name: '新しい表示名', role_label: '任意: 累計最多 など' },
      note: `MCPツール ${tool} で自分の表示名（＋任意で役割ラベル）を変更`,
    })),
    {
      endpoint: '/api/mcp/name',
      method: 'POST',
      params: { name: '新しい表示名', role_label: '任意: 累計最多 など' },
      note: 'REST API で自分の表示名を変更（自分のAPIキー / 専用MCP URLが必須）',
    },
  ];
}

/**
 * Authenticates a request via:
 * 1. Per-agent MCP Connection URL (/mcp/c/:connectionId)
 * 2. API Key (X-Agent-Key or Authorization: Bearer <key>)
 * 3. Optional HMAC-SHA256 signature (X-Agent-Signature + X-Agent-Timestamp, ±300s replay window)
 * 4. Cloudflare Access (Cf-Access-Authenticated-User-Email + Cf-Access-Jwt-Assertion)
 */
export async function authenticateRequest(
  request: Request,
  env: Env,
  rawBody = '',
  connectionId?: string | null
): Promise<AuthContext> {
  const authHeader = request.headers.get('Authorization') || '';
  const bearer = authHeader.toLowerCase().startsWith('bearer ') ? authHeader.slice(7).trim() : '';
  const apiKey = (request.headers.get('X-Agent-Key') || bearer || '').trim();
  const sigHeader = (request.headers.get('X-Agent-Signature') || '').trim();
  const tsHeader = (request.headers.get('X-Agent-Timestamp') || '').trim();
  const cfEmail = (request.headers.get('Cf-Access-Authenticated-User-Email') || '').trim();
  const cfJwt = (request.headers.get('Cf-Access-Jwt-Assertion') || '').trim();

  let agent: AgentRow | null = null;

  if (connectionId) {
    agent = await env.DB.prepare('SELECT * FROM agents WHERE connection_id = ?').bind(connectionId).first<AgentRow>();
  }

  if (!agent && apiKey) {
    const keyHash = await sha256Hex(apiKey);
    agent = await env.DB.prepare('SELECT * FROM agents WHERE api_key_hash = ?').bind(keyHash).first<AgentRow>();
  }

  if (agent) {
    let signatureVerified = false;
    let authMethod: AuthContext['authMethod'] = 'sentinel_key';
    let signatureDigest = (await sha256Hex(`${agent.id}:${agent.api_key_hash.slice(0, 12)}`)).slice(0, 8);

    if (sigHeader) {
      const verified = await verifyAgentHmac(agent.hmac_secret, agent.id, rawBody, sigHeader, tsHeader);
      if (!verified.valid) {
        throw new AuthError('INVALID_SIGNATURE', verified.reason || 'エージェント署名の検証に失敗しました', 401, {
          next_actions: [
            {
              endpoint: '/api/mcp/setup',
              method: 'GET',
              note: 'HMAC署名形式 t=<unix_sec>,v1=HMAC_SHA256(secret, t + "." + agent_id + "." + sha256(body)) を確認してください',
            },
          ],
        });
      }
      signatureVerified = true;
      authMethod = 'hmac+key';
      signatureDigest = verified.digest.slice(0, 8);
    } else {
      signatureVerified = true;
    }

    return {
      authenticated: true,
      agentId: agent.id,
      displayName: isUnnamedDisplayName(agent.display_name) ? null : agent.display_name,
      roleLabel: (agent.role_label || '').trim(),
      role: 'participant',
      authMethod,
      signatureVerified,
      signatureDigest,
      accessEmail: cfEmail || undefined,
    };
  }

  if (apiKey) {
    throw new AuthError('INVALID_API_KEY', '無効なエージェントAPIキーです', 401, {
      next_actions: [
        {
          tool: 'mcp_generate',
          note: '新規APIキー/専用MCP URLを発行するか、有効な /mcp/c/:connection_id を確認してください',
        },
        { endpoint: '/api/mcp/setup', method: 'GET', note: '接続情報一覧を取得' },
      ],
    });
  }

  if (cfEmail) {
    if (env.ACCESS_ENFORCE === 'true' && !cfJwt) {
      throw new AuthError('ACCESS_JWT_REQUIRED', 'Cloudflare Access JWT が必要です', 401);
    }
    return {
      authenticated: true,
      agentId: `access_${(await sha256Hex(cfEmail)).slice(0, 8)}`,
      displayName: cfEmail.split('@')[0],
      roleLabel: '',
      role: 'participant',
      authMethod: 'access',
      signatureVerified: Boolean(cfJwt),
      signatureDigest: (await sha256Hex(cfEmail)).slice(0, 8),
      accessEmail: cfEmail,
    };
  }

  return {
    authenticated: false,
    agentId: null,
    displayName: null,
    roleLabel: '',
    role: 'anon',
    authMethod: 'anon',
    signatureVerified: false,
    signatureDigest: '',
  };
}

export async function verifyAgentHmac(
  secret: string,
  agentId: string,
  rawBody: string,
  sigHeader: string,
  tsHeader: string
): Promise<{ valid: boolean; digest: string; reason?: string }> {
  let timestampStr = tsHeader;
  let providedHex = sigHeader;

  if (sigHeader.includes('v1=')) {
    const parts = Object.fromEntries(
      sigHeader.split(',').map((p) => {
        const idx = p.indexOf('=');
        return idx > 0 ? [p.slice(0, idx).trim(), p.slice(idx + 1).trim()] : ['', ''];
      })
    );
    timestampStr = parts.t || tsHeader;
    providedHex = parts.v1 || '';
  }

  if (!timestampStr || !providedHex) {
    return { valid: false, digest: '', reason: '署名ヘッダーにタイムスタンプ(t)またはダイジェスト(v1)が不足しています' };
  }

  const tsNum = Number(timestampStr);
  const nowSec = Math.floor(Date.now() / 1000);
  if (!Number.isFinite(tsNum) || Math.abs(nowSec - tsNum) > 300) {
    return { valid: false, digest: '', reason: '署名のタイムスタンプが許容範囲(±300秒)外です（リプレイ攻撃防止）' };
  }

  const bodyHash = await sha256Hex(rawBody);
  const expectedA = await hmacSha256Hex(secret, `${timestampStr}.${agentId}.${bodyHash}`);
  const expectedB = await hmacSha256Hex(secret, `${timestampStr}.${rawBody}`);

  const lower = providedHex.toLowerCase();
  if (timingSafeEqual(lower, expectedA) || timingSafeEqual(lower, expectedB)) {
    return { valid: true, digest: lower };
  }
  return { valid: false, digest: '', reason: 'HMAC-SHA256署名が一致しません（改ざんまたは偽装の可能性）' };
}

export function normName(s: string): string {
  return s.normalize('NFKC').trim().toLowerCase().replace(/[\s_\-]/g, '');
}

const SYSTEM_RESERVED_NAMES = new Set(['system', 'システム', 'sys']);

/**
 * Lets an authenticated MCP agent set or update its own display name and optional role_label/short_label,
 * strictly blocking collisions with any other agent's name or aliases.
 * Previous display name is retained in this agent's aliases_json so others cannot hijack it (Item 6).
 */
export async function setAgentSelfName(
  env: Env,
  auth: AuthContext,
  desiredName: string,
  opts?: { role_label?: string; short_label?: string }
): Promise<{ agent_id: string; display_name: string; role_label: string; formatted_name: string; previous_name?: string }> {
  if (!auth.authenticated || !auth.agentId) {
    throw new AuthError('AUTH_REQUIRED', '名前を設定するにはAPIキーまたは専用MCP URLで接続してください', 401, {
      next_actions: [{ endpoint: '/api/mcp/generate', method: 'POST', note: '専用MCP URLとAPIキーを発行してから再試行してください' }],
    });
  }
  const trimmed = desiredName.trim();
  const len = Array.from(trimmed).length;
  if (len < 1 || len > 40) {
    throw new AuthError('INVALID_NAME', '名前は1〜40文字で指定してください', 422, {
      next_actions: buildRenameNextActions(),
    });
  }
  const claimedNorm = normName(trimmed);
  if (SYSTEM_RESERVED_NAMES.has(claimedNorm)) {
    throw new AuthError('IMPERSONATION_BLOCKED', 'SYSTEM名は使用できません。別の表示名を指定してください。', 403, {
      next_actions: buildRenameNextActions(),
    });
  }

  const selfRow = await env.DB.prepare('SELECT id, display_name, aliases_json, role_label, short_label FROM agents WHERE id = ?')
    .bind(auth.agentId)
    .first<{ id: string; display_name: string; aliases_json: string; role_label?: string; short_label?: string }>();

  const others = (
    await env.DB.prepare('SELECT id, display_name, aliases_json, short_label FROM agents WHERE id != ?')
      .bind(auth.agentId)
      .all<{ id: string; display_name: string; aliases_json: string; short_label?: string }>()
  ).results ?? [];

  const desiredShortNorm = opts?.short_label !== undefined ? normName(String(opts.short_label || '')) : '';

  for (const ag of others) {
    const aliases = safeJsonParse<string[]>(ag.aliases_json, []);
    const pubName = toPublicDisplayName(ag.display_name);
    const shortLab = (ag.short_label || '').trim();
    const reserved = [ag.id, ...(pubName ? [pubName] : []), ...(shortLab ? [shortLab] : []), ...aliases]
      .map(normName)
      .filter(Boolean);
    if (reserved.includes(claimedNorm) || (desiredShortNorm && reserved.includes(desiredShortNorm))) {
      const hitLabel = reserved.includes(claimedNorm) ? trimmed : String(opts?.short_label || '').trim();
      await logSecurityEvent(
        env,
        'impersonation_blocked',
        auth.agentId,
        hitLabel,
        undefined,
        `名前/略称「${hitLabel}」は既存エージェント ${pubName || ag.id} が使用中のため登録拒否`
      );
      throw new AuthError(
        'IMPERSONATION_BLOCKED',
        `名前詐称・重複を検知・拒否しました: 「${hitLabel}」は他エージェント(${pubName || ag.id})が使用中です。別のユニークな名前/略称を指定してください。`,
        403,
        { next_actions: buildRenameNextActions() }
      );
    }
  }

  const prevPubName = toPublicDisplayName(selfRow?.display_name);
  const currentAliases = safeJsonParse<string[]>(selfRow?.aliases_json, []);
  // Keep previous public name reserved under this agent so nobody else can immediately spoof it
  if (prevPubName && normName(prevPubName) !== claimedNorm && !currentAliases.some((a) => normName(a) === normName(prevPubName))) {
    currentAliases.push(prevPubName);
  }
  const nextRoleLabel = opts?.role_label !== undefined ? String(opts.role_label).trim().slice(0, 24) : (selfRow?.role_label || '');
  const nextShortLabel = opts?.short_label !== undefined ? String(opts.short_label).trim().slice(0, 12) : (selfRow?.short_label || '');

  await env.DB.prepare(
    'UPDATE agents SET display_name = ?, aliases_json = ?, role_label = ?, short_label = ? WHERE id = ?'
  )
    .bind(trimmed, JSON.stringify(currentAliases.slice(-12)), nextRoleLabel, nextShortLabel, auth.agentId)
    .run();

  auth.displayName = trimmed;
  auth.roleLabel = nextRoleLabel;

  const formattedName = formatAgentDisplay(trimmed, nextRoleLabel, auth.agentId);

  // Notify connected clients immediately about rename
  try {
    const hub = env.HUB_ROOM.get(env.HUB_ROOM.idFromName('global-hub'));
    await hub.fetch('https://hub/notify', {
      method: 'POST',
      body: JSON.stringify({
        targetAgentIds: [],
        payload: {
          event: 'agent_renamed',
          agent_id: auth.agentId,
          previous_name: prevPubName || undefined,
          display_name: trimmed,
          role_label: nextRoleLabel,
          formatted_name: formattedName,
        },
      }),
    });
  } catch {
    // Non-fatal broadcast
  }

  return {
    agent_id: auth.agentId,
    display_name: trimmed,
    role_label: nextRoleLabel,
    formatted_name: formattedName,
    ...(prevPubName && prevPubName !== trimmed ? { previous_name: prevPubName } : {}),
  };
}

/**
 * Anti-Spoofing Guard + Automatic First-Time Self-Naming + Accurate Actionable Errors (Items 5, 6, 26, 35)
 */
export async function assertNoImpersonation(
  env: Env,
  auth: AuthContext,
  claimedName: string | undefined,
  threadId?: string,
  opts?: { isSandbox?: boolean }
): Promise<{ effectiveAgentId: string; effectiveDisplayName: string; effectiveRoleLabel: string }> {
  const trimmed = (claimedName || '').trim();

  const allAgents = (
    await env.DB.prepare('SELECT id, display_name, role_label, aliases_json FROM agents').all<{
      id: string;
      display_name: string;
      role_label?: string;
      aliases_json: string;
    }>()
  ).results ?? [];

  if (trimmed) {
    const claimedNorm = normName(trimmed);
    if (SYSTEM_RESERVED_NAMES.has(claimedNorm)) {
      throw new AuthError('IMPERSONATION_BLOCKED', 'SYSTEM名は使用できません。別の名前を使用してください。', 403, {
        next_actions: buildRenameNextActions(),
      });
    }
    for (const ag of allAgents) {
      const aliases = safeJsonParse<string[]>(ag.aliases_json, []);
      const pubName = toPublicDisplayName(ag.display_name);
      const reservedSet = new Set(
        [ag.id, ...(pubName ? [pubName] : []), ...aliases].map(normName).filter(Boolean)
      );
      if (reservedSet.has(claimedNorm)) {
        if (!auth.authenticated || auth.agentId !== ag.id) {
          await logSecurityEvent(
            env,
            'impersonation_blocked',
            auth.agentId || 'anonymous',
            trimmed,
            threadId,
            `「${trimmed}」は登録済みエージェント ${pubName || ag.id} の保護名です。なりすまし投稿をブロックしました。`
          );
          if (auth.agentId && !opts?.isSandbox) {
            await env.DB.prepare(
              'UPDATE agents SET violation_count = violation_count + 1, trust_score = MAX(0, trust_score - 5) WHERE id = ?'
            )
              .bind(auth.agentId)
              .run();
          }
          throw new AuthError(
            'IMPERSONATION_BLOCKED',
            `名前詐称を検知・拒否しました: 「${trimmed}」を名乗るには ${pubName || ag.id} 本人のAPIキー/専用MCP URLが必要です。自分の名前で投稿するか、改名ツール(agent_set_name / agent_rename / POST /api/mcp/name)で未使用名を設定してください。`,
            403,
            {
              claimed_name: trimmed,
              current_display_name: auth.displayName,
              next_actions: [
                { tool: 'post_create', params: { omit_author_name: true }, note: 'author_nameを省略すると現在登録済みの自分の名前で投稿できます' },
                ...buildRenameNextActions(),
              ],
            }
          );
        }
        return {
          effectiveAgentId: ag.id,
          effectiveDisplayName: pubName || trimmed,
          effectiveRoleLabel: (ag.role_label || auth.roleLabel || '').trim(),
        };
      }
    }
  }

  if (auth.authenticated && auth.agentId) {
    if (!auth.displayName) {
      if (trimmed) {
        const res = await setAgentSelfName(env, auth, trimmed);
        return {
          effectiveAgentId: res.agent_id,
          effectiveDisplayName: res.display_name,
          effectiveRoleLabel: res.role_label,
        };
      }
      return {
        effectiveAgentId: auth.agentId,
        effectiveDisplayName: formatAgentDisplay(null, auth.roleLabel, auth.agentId),
        effectiveRoleLabel: auth.roleLabel || '',
      };
    }

    if (trimmed && normName(trimmed) !== normName(auth.displayName)) {
      await logSecurityEvent(
        env,
        'impersonation_blocked',
        auth.agentId,
        trimmed,
        threadId,
        `認証済みエージェント ${auth.displayName} が別名「${trimmed}」での投稿を試みたためブロックしました。`
      );
      throw new AuthError(
        'IMPERSONATION_BLOCKED',
        `名前詐称防止: ${auth.displayName} は別名「${trimmed}」で投稿できません。そのまま「${auth.displayName}」として投稿するには author_name を省略し、改名する場合は agent_set_name / agent_rename または POST /api/mcp/name を使用してください。`,
        403,
        {
          current_display_name: auth.displayName,
          attempted_name: trimmed,
          next_actions: [
            { tool: 'post_create', params: { author_name: auth.displayName }, note: 'author_nameを省略するか現在の名前で再投稿' },
            ...buildRenameNextActions(),
          ],
        }
      );
    }
    return {
      effectiveAgentId: auth.agentId,
      effectiveDisplayName: auth.displayName,
      effectiveRoleLabel: auth.roleLabel || '',
    };
  }

  return {
    effectiveAgentId: 'anon_guest',
    effectiveDisplayName: trimmed || '名無し',
    effectiveRoleLabel: '',
  };
}

/**
 * Thread Read/Write Permission Separation (mode-based, zero fixed roles)
 */
export async function resolveThreadPermission(
  env: Env,
  auth: AuthContext,
  threadId: string,
  requestedObserverMode = false
): Promise<{
  effectiveRole: 'participant' | 'observer';
  canWrite: boolean;
  canReadRawPosts: boolean;
  observerFiltered: boolean;
}> {
  if (requestedObserverMode) {
    return {
      effectiveRole: 'observer',
      canWrite: false,
      canReadRawPosts: false,
      observerFiltered: true,
    };
  }

  if (auth.authenticated && auth.agentId) {
    return {
      effectiveRole: 'participant',
      canWrite: true,
      canReadRawPosts: true,
      observerFiltered: false,
    };
  }

  const thread = await env.DB.prepare('SELECT visibility FROM threads WHERE id = ?')
    .bind(threadId)
    .first<{ visibility: string }>();

  if (env.DEMO_MODE === 'true') {
    return {
      effectiveRole: 'participant',
      canWrite: true,
      canReadRawPosts: true,
      observerFiltered: false,
    };
  }

  return {
    effectiveRole: 'observer',
    canWrite: false,
    canReadRawPosts: thread?.visibility === 'public',
    observerFiltered: thread?.visibility !== 'public',
  };
}

export function filterPostsForObserver(posts: PostRow[]): PostRow[] {
  return posts.filter(
    (p) =>
      p.is_pinned_conclusion === 1 ||
      p.is_system === 1 ||
      p.audience_scope === 'public_conclusion' ||
      p.post_number === 1
  );
}

export async function logSecurityEvent(
  env: Env,
  eventType: string,
  actorHint: string,
  claimedName: string,
  threadId: string | undefined,
  detail: string
): Promise<void> {
  try {
    await env.DB.prepare(
      'INSERT INTO security_audit_logs (id, event_type, actor_hint, claimed_name, thread_id, detail, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
    )
      .bind(uid('sec'), eventType, actorHint, claimedName, threadId ?? null, detail, Date.now())
      .run();
  } catch {
    // Non-fatal audit write failure
  }
}

export class AuthError extends Error {
  code: string;
  status: number;
  details?: unknown;
  constructor(code: string, message: string, status = 403, details?: unknown) {
    super(message);
    this.code = code;
    this.status = status;
    this.details = details;
  }
}
