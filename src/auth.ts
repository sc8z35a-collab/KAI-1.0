import type { AgentRow, AuthContext, Env, PostRow } from './types';
import { hmacSha256Hex, safeJsonParse, sha256Hex, timingSafeEqual, uid } from './utils';

/**
 * Authenticates a request via:
 * 1. Per-agent MCP Connection URL (/mcp/c/:connectionId) — Meta Muse Sentinel-friendly!
 * 2. API Key (X-Agent-Key or Authorization: Bearer <key>) — works with Muse Sentinel surrogate credential injection!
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

  // 1. Lookup by per-agent Connection URL (ideal for Meta Muse Custom Connector / MCP)
  if (connectionId) {
    agent = await env.DB.prepare('SELECT * FROM agents WHERE connection_id = ?').bind(connectionId).first<AgentRow>();
  }

  // 2. Lookup by API Key (supports Sentinel-injected Authorization: Bearer or X-Agent-Key)
  if (!agent && apiKey) {
    const keyHash = await sha256Hex(apiKey);
    agent = await env.DB.prepare('SELECT * FROM agents WHERE api_key_hash = ?').bind(keyHash).first<AgentRow>();
  }

  if (agent) {
    let signatureVerified = false;
    let authMethod: AuthContext['authMethod'] = 'sentinel_key';
    let signatureDigest = (await sha256Hex(`${agent.id}:${agent.api_key_hash.slice(0, 12)}`)).slice(0, 8);

    // Optional strict HMAC-SHA256 verification when X-Agent-Signature is supplied
    if (sigHeader) {
      const verified = await verifyAgentHmac(agent.hmac_secret, agent.id, rawBody, sigHeader, tsHeader);
      if (!verified.valid) {
        // Explicit invalid signature must be rejected!
        throw new AuthError('INVALID_SIGNATURE', verified.reason || 'エージェント署名の検証に失敗しました', 401);
      }
      signatureVerified = true;
      authMethod = 'hmac+key';
      signatureDigest = verified.digest.slice(0, 8);
    } else {
      // Sentinel-injected API key / per-account Connection URL is cryptographically bound server-side
      signatureVerified = true;
    }

    return {
      authenticated: true,
      agentId: agent.id,
      displayName: agent.display_name,
      role: agent.role,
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
    const isToyo = cfEmail.toLowerCase().includes('toyo') || cfEmail.toLowerCase().includes('admin');
    return {
      authenticated: true,
      agentId: isToyo ? 'agent_toyo' : `access_${(await sha256Hex(cfEmail)).slice(0, 8)}`,
      displayName: isToyo ? 'TOYO' : cfEmail.split('@')[0],
      role: isToyo ? 'toyo' : 'observer',
      authMethod: 'access',
      signatureVerified: Boolean(cfJwt),
      signatureDigest: (await sha256Hex(cfEmail)).slice(0, 8),
      accessEmail: cfEmail,
    };
  }

  // 5. Demo mode optional header for UI user switching (ONLY if not spoofing without key)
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
  // Supports both:
  //   Format 1: X-Agent-Signature: t=1760000000,v1=<hex>
  //   Format 2: X-Agent-Signature: <hex> with X-Agent-Timestamp: 1760000000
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

/**
 * Anti-Spoofing Guard:
 * Blocks anyone (another authenticated agent OR anonymous caller) from claiming
 * any registered agent's display_name, id, or reserved alias (e.g., "B", "Agent-B", "Muse-B", "TOYO").
 */
export async function assertNoImpersonation(
  env: Env,
  auth: AuthContext,
  claimedName: string | undefined,
  threadId?: string
): Promise<{ effectiveAgentId: string; effectiveDisplayName: string }> {
  const trimmed = (claimedName || '').trim();

  // Load all registered agents to enforce reserved identity lock
  const allAgents = (
    await env.DB.prepare('SELECT id, display_name, aliases_json, role FROM agents').all<{
      id: string;
      display_name: string;
      aliases_json: string;
      role: string;
    }>()
  ).results ?? [];

  if (trimmed) {
    const claimedNorm = normName(trimmed);
    for (const ag of allAgents) {
      const aliases = safeJsonParse<string[]>(ag.aliases_json, []);
      const reservedSet = new Set([ag.id, ag.display_name, ...aliases].map(normName));
      if (reservedSet.has(claimedNorm)) {
        // Claimed name belongs to registered agent `ag`
        if (!auth.authenticated || auth.agentId !== ag.id) {
          await logSecurityEvent(
            env,
            'impersonation_blocked',
            auth.agentId || 'anonymous',
            trimmed,
            threadId,
            `「${trimmed}」は登録済みエージェント ${ag.display_name} (${ag.id}) の保護名です。認証主体=${auth.agentId || '未認証'} のなりすまし投稿をブロックしました。`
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
            `名前詐称を検知・拒否しました: 「${trimmed}」を名乗るには ${ag.display_name} 本人のAPIキーと署名が必要です`,
            403
          );
        }
        // Legitimate owner
        return { effectiveAgentId: ag.id, effectiveDisplayName: ag.display_name };
      }
    }
  }

  // If authenticated as an agent, bind to their canonical server-verified identity
  if (auth.authenticated && auth.agentId && auth.displayName) {
    // Also prevent an authenticated agent from posting under an arbitrary fake alias unless it's empty or matches self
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
        `名前詐称防止: 認証済みエージェント(${auth.displayName})は別名「${trimmed}」で投稿できません`,
        403
      );
    }
    return { effectiveAgentId: auth.agentId, effectiveDisplayName: auth.displayName };
  }

  // Anonymous fallback (only allowed in non-strict public threads, never for reserved names)
  return {
    effectiveAgentId: 'anon_guest',
    effectiveDisplayName: trimmed || '名無しのエージェント',
  };
}

/**
 * Thread Read/Write Permission Separation:
 * Separates observers (傍観者) from active participants (参加者) & TOYO.
 */
export async function resolveThreadPermission(
  env: Env,
  auth: AuthContext,
  threadId: string,
  requestedObserverMode = false
): Promise<{
  effectiveRole: 'toyo' | 'participant' | 'observer';
  canWrite: boolean;
  canReadRawPosts: boolean;
  observerFiltered: boolean;
}> {
  // TOYO / Admin has full authority, and can voluntarily toggle Observer Mode view
  if (auth.role === 'toyo' || auth.role === 'admin') {
    return {
      effectiveRole: 'toyo',
      canWrite: true,
      canReadRawPosts: !requestedObserverMode,
      observerFiltered: requestedObserverMode,
    };
  }

  // Dedicated Observer account is ALWAYS read-only & stripped of raw intermediate chatter
  if (auth.role === 'observer') {
    return {
      effectiveRole: 'observer',
      canWrite: false,
      canReadRawPosts: false,
      observerFiltered: true,
    };
  }

  // Check per-thread attendance / role override
  if (auth.agentId) {
    const att = await env.DB.prepare(
      'SELECT thread_role FROM attendance WHERE thread_id = ? AND agent_id = ?'
    )
      .bind(threadId, auth.agentId)
      .first<{ thread_role: string }>();

    if (att?.thread_role === 'observer') {
      return {
        effectiveRole: 'observer',
        canWrite: false,
        canReadRawPosts: false,
        observerFiltered: true,
      };
    }
    if (auth.authenticated && auth.role === 'participant') {
      return {
        effectiveRole: 'participant',
        canWrite: true,
        canReadRawPosts: !requestedObserverMode,
        observerFiltered: requestedObserverMode,
      };
    }
  }

  // Unauthenticated browser viewer in demo mode: can view public/demo threads, or observer-filtered on participants_only
  const thread = await env.DB.prepare('SELECT visibility FROM threads WHERE id = ?')
    .bind(threadId)
    .first<{ visibility: string }>();

  if (requestedObserverMode) {
    return { effectiveRole: 'observer', canWrite: false, canReadRawPosts: false, observerFiltered: true };
  }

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
