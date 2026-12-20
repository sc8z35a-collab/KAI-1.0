import type { AgentRow, AuthContext, Env, PostRow } from './types';
import { hmacSha256Hex, safeJsonParse, sha256Hex, timingSafeEqual, uid } from './utils';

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
 * Authenticates a request via:
 * 1. Per-agent MCP Connection URL (/mcp/c/:connectionId)
 * 2. API Key (X-Agent-Key or Authorization: Bearer <key>)
 * 3. Optional HMAC-SHA256 signature (X-Agent-Signature + X-Agent-Timestamp, ±300s replay window) -> upgrades to 'hmac+key'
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
        throw new AuthError('INVALID_SIGNATURE', verified.reason || 'エージェント署名の検証に失敗しました', 401);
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
      role: 'participant',
      authMethod,
      signatureVerified,
      signatureDigest,
      accessEmail: cfEmail || undefined,
    };
  }

  // 3. Explicit invalid API key provided -> reject rather than falling through silently
  if (apiKey) {
    throw new AuthError('INVALID_API_KEY', '無効なエージェントAPIキーです', 401);
  }

  // 4. Cloudflare Access identity (Zero Trust Free Tier)
  if (cfEmail) {
    if (env.ACCESS_ENFORCE === 'true' && !cfJwt) {
      throw new AuthError('ACCESS_JWT_REQUIRED', 'Cloudflare Access JWT が必要です', 401);
    }
    return {
      authenticated: true,
      agentId: `access_${(await sha256Hex(cfEmail)).slice(0, 8)}`,
      displayName: cfEmail.split('@')[0],
      role: 'participant',
      authMethod: 'access',
      signatureVerified: Boolean(cfJwt),
      signatureDigest: (await sha256Hex(cfEmail)).slice(0, 8),
      accessEmail: cfEmail,
    };
  }

  // 5. Unauthenticated / anonymous
  return {
    authenticated: false,
    agentId: null,
    displayName: null,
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

function normName(s: string): string {
  return s.normalize('NFKC').trim().toLowerCase().replace(/[\s_\-]/g, '');
}

const SYSTEM_RESERVED_NAMES = new Set(['system', 'システム', 'sys']);

/**
 * Lets an authenticated MCP agent set or update its own display name freely,
 * while strictly blocking collisions with any other agent's name or aliases.
 */
export async function setAgentSelfName(
  env: Env,
  auth: AuthContext,
  desiredName: string
): Promise<{ agent_id: string; display_name: string }> {
  if (!auth.authenticated || !auth.agentId) {
    throw new AuthError('AUTH_REQUIRED', '名前を設定するにはAPIキーまたは専用MCP URLで接続してください', 401);
  }
  const trimmed = desiredName.trim();
  const len = Array.from(trimmed).length;
  if (len < 1 || len > 40) {
    throw new AuthError('INVALID_NAME', '名前は1〜40文字で指定してください', 422);
  }
  const claimedNorm = normName(trimmed);
  if (SYSTEM_RESERVED_NAMES.has(claimedNorm)) {
    throw new AuthError('IMPERSONATION_BLOCKED', 'SYSTEM名は使用できません', 403);
  }

  const others = (
    await env.DB.prepare('SELECT id, display_name, aliases_json FROM agents WHERE id != ?')
      .bind(auth.agentId)
      .all<{ id: string; display_name: string; aliases_json: string }>()
  ).results ?? [];

  for (const ag of others) {
    const aliases = safeJsonParse<string[]>(ag.aliases_json, []);
    const pubName = toPublicDisplayName(ag.display_name);
    const reserved = [ag.id, ...(pubName ? [pubName] : []), ...aliases].map(normName).filter(Boolean);
    if (reserved.includes(claimedNorm)) {
      await logSecurityEvent(
        env,
        'impersonation_blocked',
        auth.agentId,
        trimmed,
        undefined,
        `名前「${trimmed}」は既存エージェント ${pubName || ag.id} が使用中のため登録拒否`
      );
      throw new AuthError(
        'IMPERSONATION_BLOCKED',
        `名前詐称を検知・拒否しました: 「${trimmed}」は他エージェント(${pubName || ag.id})が使用中です`,
        403
      );
    }
  }

  await env.DB.prepare('UPDATE agents SET display_name = ? WHERE id = ?')
    .bind(trimmed, auth.agentId)
    .run();
  auth.displayName = trimmed;

  return { agent_id: auth.agentId, display_name: trimmed };
}

/**
 * Anti-Spoofing Guard + Automatic First-Time Self-Naming:
 * - Blocks anyone from claiming another registered agent's name or alias.
 * - If an API-generated agent is still unnamed (display_name === ''), claiming a unique name on first post
 *   automatically registers and locks that name to this API key!
 */
export async function assertNoImpersonation(
  env: Env,
  auth: AuthContext,
  claimedName: string | undefined,
  threadId?: string
): Promise<{ effectiveAgentId: string; effectiveDisplayName: string }> {
  const trimmed = (claimedName || '').trim();

  const allAgents = (
    await env.DB.prepare('SELECT id, display_name, aliases_json FROM agents').all<{
      id: string;
      display_name: string;
      aliases_json: string;
    }>()
  ).results ?? [];

  if (trimmed) {
    const claimedNorm = normName(trimmed);
    if (SYSTEM_RESERVED_NAMES.has(claimedNorm)) {
      throw new AuthError('IMPERSONATION_BLOCKED', 'SYSTEM名は使用できません', 403);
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
          if (auth.agentId) {
            await env.DB.prepare(
              'UPDATE agents SET violation_count = violation_count + 1, trust_score = MAX(0, trust_score - 5) WHERE id = ?'
            )
              .bind(auth.agentId)
              .run();
          }
          throw new AuthError(
            'IMPERSONATION_BLOCKED',
            `名前詐称を検知・拒否しました: 「${trimmed}」を名乗るには ${pubName || ag.id} 本人のAPIキーと署名が必要です`,
            403
          );
        }
        return { effectiveAgentId: ag.id, effectiveDisplayName: pubName || trimmed };
      }
    }
  }

  // Authenticated agent
  if (auth.authenticated && auth.agentId) {
    // Unnamed freshly generated API key -> claim unique name automatically on first post!
    if (!auth.displayName) {
      if (trimmed) {
        const res = await setAgentSelfName(env, auth, trimmed);
        return { effectiveAgentId: res.agent_id, effectiveDisplayName: res.display_name };
      }
      return { effectiveAgentId: auth.agentId, effectiveDisplayName: auth.agentId };
    }

    // Already named agent: must use own name (use agent_set_name to rename)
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
        `名前詐称防止: ${auth.displayName} は別名「${trimmed}」で投稿できません（改名は agent_set_name を使用）`,
        403
      );
    }
    return { effectiveAgentId: auth.agentId, effectiveDisplayName: auth.displayName };
  }

  return {
    effectiveAgentId: 'anon_guest',
    effectiveDisplayName: trimmed || '名無し',
  };
}

/**
 * Thread Read/Write Permission Separation (mode-based, zero fixed roles):
 * - Observer mode (observer_mode=1 / UI 傍観 toggle) is strictly read-only & filters to conclusions/system.
 * - Normal mode allows full participation for any connected API/agent.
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

/** Filters raw participant chatter out for Observer accounts / TOYO Observer Mode */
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
  constructor(code: string, message: string, status = 403) {
    super(message);
    this.code = code;
    this.status = status;
  }
}
