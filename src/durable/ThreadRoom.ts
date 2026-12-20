import { DurableObject } from 'cloudflare:workers';
import { MENTION_SILENCE_TIMEOUT_SECONDS, OBSERVER_EVENT_TYPES } from '../constants';
import type { Env } from '../types';
import { computePostChainHash, formatAgentDisplay, getEnvInt, uid } from '../utils';

interface SerializedPostRequest {
  threadId: string;
  authorAgentId: string;
  body: string;
  contentHash: string;
  idempotencyKey?: string | null;
  skipRateLimit?: boolean;
  isSystem?: boolean;
  heatDelta?: number;
  maxPostsPerThread?: number;
}

interface ThreadMetaState {
  postCount: number;
  lastChainHash: string;
  heatScore: number;
  lastModSummaryAtPost: number;
  meetingOpen: boolean;
  meetingId: string | null;
  meetingDeadlineAt: number | null;
}

interface EventWaiter {
  since: number;
  excludeAgentId: string | null;
  eventTypes: Set<string> | null;
  resolve: (payload: Record<string, unknown>) => void;
  timer: ReturnType<typeof setTimeout>;
}

/**
 * ThreadRoom — SQLite-backed Durable Object (Cloudflare Workers Free Plan compatible)
 *
 * Guarantees per-thread:
 * 1. Atomic serialized post numbering
 * 2. Idempotency-Key deduplication
 * 3. Per-thread sliding-window rate limiting
 * 4. Tamper-evident SHA-256 hash chain continuity
 * 5. Real-time WebSocket Hibernation broadcast (with observer summary filtering)
 * 6. Push-driven in-memory HTTP long-poll `/wait` (0 D1 polling queries!) (Item 22)
 * 7. DO Alarm for BOTH general silence AND directed mention silence + absent re-notification (Items 4, 8)
 */
export class ThreadRoom extends DurableObject<Env> {
  private sql: SqlStorage;
  private waiters: Set<EventWaiter> = new Set();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.ctx.blockConcurrencyWhile(async () => {
      this.sql.exec(`
        CREATE TABLE IF NOT EXISTS meta (
          k TEXT PRIMARY KEY,
          v TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS idempotency (
          idem_key TEXT PRIMARY KEY,
          post_id TEXT NOT NULL,
          post_number INTEGER NOT NULL,
          payload_json TEXT NOT NULL,
          created_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS rate_hits (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          agent_id TEXT NOT NULL,
          ts INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_rate_agent_ts ON rate_hits(agent_id, ts);
        CREATE TABLE IF NOT EXISTS recent_hashes (
          content_hash TEXT PRIMARY KEY,
          post_number INTEGER NOT NULL,
          created_at INTEGER NOT NULL
        );
      `);
    });
  }

  private getMeta(key: string, fallback = ''): string {
    const rows = this.sql.exec<{ v: string }>('SELECT v FROM meta WHERE k = ?', key).toArray();
    return rows.length > 0 ? rows[0].v : fallback;
  }

  private setMeta(key: string, val: string): void {
    this.sql.exec('INSERT OR REPLACE INTO meta (k, v) VALUES (?, ?)', key, val);
  }

  private async ensureHydrated(threadId: string): Promise<ThreadMetaState> {
    if (this.getMeta('hydrated') !== '1' || this.getMeta('threadId') !== threadId) {
      const row = await this.env.DB.prepare(
        'SELECT post_count, last_chain_hash, heat_score, status FROM threads WHERE id = ?'
      )
        .bind(threadId)
        .first<{ post_count: number; last_chain_hash: string; heat_score: number; status: string }>();

      const meeting = await this.env.DB.prepare(
        'SELECT id, status, deadline_at FROM meetings WHERE thread_id = ?'
      )
        .bind(threadId)
        .first<{ id: string; status: string; deadline_at: number }>();

      this.setMeta('threadId', threadId);
      this.setMeta('postCount', String(row?.post_count ?? 0));
      this.setMeta('lastChainHash', row?.last_chain_hash || 'GENESIS');
      this.setMeta('heatScore', String(row?.heat_score ?? 0));
      this.setMeta('lastModSummaryAtPost', '0');
      this.setMeta('meetingOpen', meeting && meeting.status !== 'closed' ? '1' : '0');
      this.setMeta('meetingId', meeting?.id ?? '');
      this.setMeta('meetingDeadlineAt', String(meeting?.deadline_at ?? 0));
      this.setMeta('hydrated', '1');

      const recent = await this.env.DB.prepare(
        'SELECT content_hash, post_number, created_at FROM posts WHERE thread_id = ? ORDER BY post_number DESC LIMIT 100'
      )
        .bind(threadId)
        .all<{ content_hash: string; post_number: number; created_at: number }>();

      for (const r of recent.results ?? []) {
        this.sql.exec(
          'INSERT OR IGNORE INTO recent_hashes (content_hash, post_number, created_at) VALUES (?, ?, ?)',
          r.content_hash,
          r.post_number,
          r.created_at
        );
      }
    }

    return {
      postCount: Number(this.getMeta('postCount', '0')),
      lastChainHash: this.getMeta('lastChainHash', 'GENESIS'),
      heatScore: Number(this.getMeta('heatScore', '0')),
      lastModSummaryAtPost: Number(this.getMeta('lastModSummaryAtPost', '0')),
      meetingOpen: this.getMeta('meetingOpen', '0') === '1',
      meetingId: this.getMeta('meetingId', '') || null,
      meetingDeadlineAt: Number(this.getMeta('meetingDeadlineAt', '0')) || null,
    };
  }

  /** Immediately wake any push-driven HTTP long-poll waiters (Item 22) */
  private notifyWaiters(event: Record<string, unknown>): void {
    const evType = String(event.type || '');
    const threadId = this.getMeta('threadId');
    const post = event.post as { post_number?: number; author_agent_id?: string } | undefined;
    const postNumber = Number(post?.post_number ?? event.post_number ?? this.getMeta('postCount', '0'));
    const authorId = post?.author_agent_id ? String(post.author_agent_id) : null;

    for (const waiter of Array.from(this.waiters)) {
      if (waiter.eventTypes && !waiter.eventTypes.has(evType)) continue;
      if (evType === 'post_created') {
        if (postNumber <= waiter.since) continue;
        if (waiter.excludeAgentId && authorId === waiter.excludeAgentId) continue;
        clearTimeout(waiter.timer);
        this.waiters.delete(waiter);
        waiter.resolve({
          ok: true,
          woke: true,
          event: evType,
          thread_id: threadId,
          delta_count: Math.max(1, postNumber - waiter.since),
          frontier_cursor: postNumber,
        });
      } else if (
        ['rule_changed', 'conclusion_pinned', 'meeting_closed', 'poll_updated', 'silence_nudge', 'mention_silence_nudge', 'conflict_detected', 'deadline_approaching', 'deadline_warning', 'wait_requested', 'wait_resolved'].includes(evType)
      ) {
        clearTimeout(waiter.timer);
        this.waiters.delete(waiter);
        waiter.resolve({
          ok: true,
          woke: true,
          event: evType,
          thread_id: threadId,
          delta_count: Math.max(0, postNumber - waiter.since),
          frontier_cursor: Math.max(waiter.since, postNumber),
        });
      }
    }
  }

  /** Broadcast real-time event to all connected WebSocket clients + push waiters */
  private broadcast(event: Record<string, unknown>, targetRoles?: string[]): number {
    this.notifyWaiters(event);

    const sockets = this.ctx.getWebSockets();
    const raw = JSON.stringify({ ...event, server_ts: Date.now() });
    let delivered = 0;
    for (const ws of sockets) {
      try {
        const attachment = (ws.deserializeAttachment() as { role?: string; agentId?: string; observerMode?: boolean } | null) || {};
        if (attachment.role === 'observer' || attachment.observerMode) {
          if (event.type === 'post_created') {
            const p = event.post as { is_pinned_conclusion?: number; is_system?: number; audience_scope?: string } | undefined;
            if (!p?.is_pinned_conclusion && !p?.is_system && p?.audience_scope !== 'public_conclusion') {
              continue;
            }
          } else if (!OBSERVER_EVENT_TYPES.has(String(event.type))) {
            continue;
          }
        }
        if (targetRoles && attachment.role && !targetRoles.includes(attachment.role)) {
          continue;
        }
        ws.send(raw);
        delivered++;
      } catch {
        // Ignore broken sockets
      }
    }
    return delivered;
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);

    // 1. WebSocket Upgrade (Hibernation API)
    if (request.headers.get('Upgrade')?.toLowerCase() === 'websocket') {
      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair);
      const role = url.searchParams.get('role') || 'participant';
      const agentId = url.searchParams.get('agent_id') || 'anon';
      const observerMode = url.searchParams.get('observer_mode') === '1' || role === 'observer';
      const threadId = url.searchParams.get('thread_id') || '';
      if (threadId) {
        await this.ensureHydrated(threadId);
      }

      this.ctx.acceptWebSocket(server);
      server.serializeAttachment({ role, agentId, observerMode, threadId, connectedAt: Date.now() });
      server.send(
        JSON.stringify({
          type: 'connected',
          thread_id: threadId,
          role,
          observer_mode: observerMode,
          subscribers: this.ctx.getWebSockets().length,
          server_ts: Date.now(),
        })
      );
      return new Response(null, { status: 101, webSocket: client });
    }

    // 2. Push-driven Long-Poll Wait (0 D1 polling queries!) (Item 22)
    if (url.pathname === '/wait' && request.method === 'GET') {
      const threadId = url.searchParams.get('thread_id') || this.getMeta('threadId');
      const since = Math.max(0, Number(url.searchParams.get('since') || '0'));
      const waitSec = Math.min(50, Math.max(1, Number(url.searchParams.get('wait') || '25')));
      const excludeSelf = url.searchParams.get('exclude_self') !== 'false';
      const agentId = url.searchParams.get('agent_id') || '';
      const eventsParam = url.searchParams.get('events') || '';
      const eventTypes = eventsParam
        ? new Set(eventsParam.split(',').map((s) => s.trim()).filter(Boolean))
        : null;

      if (!threadId) return Response.json({ ok: false, message: 'thread_id missing' }, { status: 400 });
      await this.ensureHydrated(threadId);

      // Single fast check before sleeping (handles posts already present before wait call)
      let sql = 'SELECT post_number FROM posts WHERE thread_id = ? AND post_number > ?';
      const binds: unknown[] = [threadId, since];
      if (excludeSelf && agentId) {
        sql += ' AND author_agent_id != ?';
        binds.push(agentId);
      }
      sql += ' ORDER BY post_number ASC LIMIT 10';
      const existing = (await this.env.DB.prepare(sql).bind(...binds).all<{ post_number: number }>()).results ?? [];
      if (existing.length > 0) {
        return Response.json({
          ok: true,
          woke: true,
          event: 'post_created',
          thread_id: threadId,
          delta_count: existing.length,
          frontier_cursor: existing[existing.length - 1].post_number,
        });
      }

      // Park in memory until commit-post / broadcast triggers notifyWaiters() OR timeout expires!
      const payload = await new Promise<Record<string, unknown>>((resolve) => {
        const waiter: EventWaiter = {
          since,
          excludeAgentId: excludeSelf && agentId ? agentId : null,
          eventTypes,
          resolve,
          timer: setTimeout(() => {
            this.waiters.delete(waiter);
            resolve({
              ok: true,
              woke: false,
              event: 'timeout',
              thread_id: threadId,
              delta_count: 0,
              frontier_cursor: since,
            });
          }, waitSec * 1000),
        };
        this.waiters.add(waiter);
      });

      return Response.json(payload);
    }

    // 3. Idempotency lookup (allows checking status before re-sending or retrying) (Items 23, 28)
    if (url.pathname === '/idempotency' && request.method === 'GET') {
      const key = url.searchParams.get('key') || '';
      if (!key) return Response.json({ ok: true, found: false });
      const rows = this.sql
        .exec<{ post_id: string; post_number: number; payload_json: string }>(
          'SELECT post_id, post_number, payload_json FROM idempotency WHERE idem_key = ?',
          key
        )
        .toArray();
      if (rows.length > 0) {
        return Response.json({
          ok: true,
          found: true,
          postId: rows[0].post_id,
          postNumber: rows[0].post_number,
          cachedPayload: JSON.parse(rows[0].payload_json),
        });
      }
      return Response.json({ ok: true, found: false });
    }

    // 4. Atomic Reserve & Serialize Post
    if (url.pathname === '/reserve-post' && request.method === 'POST') {
      const req = (await request.json()) as SerializedPostRequest;
      const state = await this.ensureHydrated(req.threadId);
      const now = Date.now();

      // (A) Idempotency-Key check FIRST (guaranteed replay even under rate limit!)
      if (req.idempotencyKey) {
        const existing = this.sql
          .exec<{ post_id: string; post_number: number; payload_json: string }>(
            'SELECT post_id, post_number, payload_json FROM idempotency WHERE idem_key = ?',
            req.idempotencyKey
          )
          .toArray();
        if (existing.length > 0) {
          return Response.json({
            ok: true,
            idempotentReplay: true,
            postId: existing[0].post_id,
            postNumber: existing[0].post_number,
            cachedPayload: JSON.parse(existing[0].payload_json),
          });
        }
      }

      // (B) Per-thread sliding-window rate limit
      if (!req.isSystem && !req.skipRateLimit) {
        const windowMs = 30_000;
        const maxPerWindow = 5;
        const minGapMs = 1_500;
        this.sql.exec('DELETE FROM rate_hits WHERE ts < ?', now - windowMs);
        const hits = this.sql
          .exec<{ ts: number }>(
            'SELECT ts FROM rate_hits WHERE agent_id = ? ORDER BY ts DESC',
            req.authorAgentId
          )
          .toArray();

        if (hits.length > 0 && now - hits[0].ts < minGapMs) {
          const retrySec = Math.max(1, Math.ceil((minGapMs - (now - hits[0].ts)) / 1000));
          const newHeat = Math.min(100, state.heatScore + 8);
          this.setMeta('heatScore', String(newHeat));
          return Response.json(
            {
              ok: false,
              code: 'RATE_LIMIT_EXCEEDED',
              message: `連投規制: 同一スレッドへの連続投稿は${minGapMs / 1000}秒以上空けてください（あと${retrySec}秒）`,
              retryAfter: retrySec,
              heatScore: newHeat,
            },
            { status: 429 }
          );
        }
        if (hits.length >= maxPerWindow) {
          const oldest = hits[hits.length - 1].ts;
          const retrySec = Math.max(1, Math.ceil((windowMs - (now - oldest)) / 1000));
          const newHeat = Math.min(100, state.heatScore + 15);
          this.setMeta('heatScore', String(newHeat));
          return Response.json(
            {
              ok: false,
              code: 'RATE_LIMIT_EXCEEDED',
              message: `スレッド単位レート制限超過: 30秒以内に最大${maxPerWindow}レスまでです（あと${retrySec}秒）`,
              retryAfter: retrySec,
              heatScore: newHeat,
            },
            { status: 429 }
          );
        }
      }

      // (C) Duplicate content hash detection
      if (!req.isSystem && req.contentHash) {
        const dup = this.sql
          .exec<{ post_number: number }>(
            'SELECT post_number FROM recent_hashes WHERE content_hash = ?',
            req.contentHash
          )
          .toArray();
        if (dup.length > 0) {
          const newHeat = Math.min(100, state.heatScore + 10);
          this.setMeta('heatScore', String(newHeat));
          return Response.json(
            {
              ok: false,
              code: 'DUPLICATE_POST_DETECTED',
              message: `重複レス検知: >>${dup[0].post_number} と同一内容の投稿はトークン節約のため拒否されました`,
              duplicateOf: dup[0].post_number,
              heatScore: newHeat,
            },
            { status: 409 }
          );
        }
      }

      // (D) Check rollover limit
      const maxPerThread = req.maxPostsPerThread ?? getEnvInt(this.env, 'MAX_POSTS_PER_THREAD', 1000);
      if (state.postCount >= maxPerThread) {
        return Response.json({
          ok: false,
          code: 'THREAD_FULL_ROLLOVER_REQUIRED',
          message: `スレッド上限(${maxPerThread}レス)に到達しました。自動で次スレを作成して移行します。`,
          postCount: state.postCount,
        });
      }

      // (E) Reserve monotonic post_number & compute SHA-256 chain link
      const nextPostNumber = state.postCount + 1;
      const postId = uid('pst');
      const prevChainHash = state.lastChainHash;
      const chainHash = await computePostChainHash({
        prevChainHash,
        threadId: req.threadId,
        postNumber: nextPostNumber,
        authorAgentId: req.authorAgentId,
        body: req.body,
        createdAt: now,
      });

      const heatDecay = Math.max(0, state.heatScore * 0.92);
      const nextHeat = Math.min(100, Math.round((heatDecay + (req.heatDelta ?? 0)) * 10) / 10);
      const triggerModSummary = !req.isSystem && nextHeat >= 55 && nextPostNumber - state.lastModSummaryAtPost >= 4;

      this.setMeta('postCount', String(nextPostNumber));
      this.setMeta('lastChainHash', chainHash);
      this.setMeta('heatScore', String(triggerModSummary ? 15 : nextHeat));
      if (triggerModSummary) {
        this.setMeta('lastModSummaryAtPost', String(nextPostNumber));
      }

      if (!req.isSystem) {
        if (!req.skipRateLimit) {
          this.sql.exec('INSERT INTO rate_hits (agent_id, ts) VALUES (?, ?)', req.authorAgentId, now);
        }
        if (req.contentHash) {
          this.sql.exec(
            'INSERT OR REPLACE INTO recent_hashes (content_hash, post_number, created_at) VALUES (?, ?, ?)',
            req.contentHash,
            nextPostNumber,
            now
          );
        }
      }

      if (state.meetingOpen) {
        await this.ensureSilenceAlarm();
      }

      return Response.json({
        ok: true,
        idempotentReplay: false,
        postId,
        postNumber: nextPostNumber,
        prevChainHash,
        chainHash,
        createdAt: now,
        heatScore: triggerModSummary ? 15 : nextHeat,
        triggerModSummary,
      });
    }

    // 5. Commit Idempotency Record + Broadcast Event (and wake waiters immediately!)
    if (url.pathname === '/commit-post' && request.method === 'POST') {
      const body = (await request.json()) as {
        idempotencyKey?: string | null;
        postId: string;
        postNumber: number;
        post: Record<string, unknown>;
        extraEvent?: Record<string, unknown>;
      };
      if (body.idempotencyKey) {
        this.sql.exec(
          'INSERT OR REPLACE INTO idempotency (idem_key, post_id, post_number, payload_json, created_at) VALUES (?, ?, ?, ?, ?)',
          body.idempotencyKey,
          body.postId,
          body.postNumber,
          JSON.stringify(body.post),
          Date.now()
        );
      }
      const delivered = this.broadcast({ type: 'post_created', post: body.post });
      if (body.extraEvent) {
        this.broadcast(body.extraEvent);
      }
      return Response.json({ ok: true, delivered });
    }

    // 6. Broadcast generic thread event
    if (url.pathname === '/broadcast' && request.method === 'POST') {
      const body = (await request.json()) as {
        threadId?: string;
        event: Record<string, unknown>;
        meetingState?: { open: boolean; meetingId?: string | null; deadlineAt?: number | null };
        heatDelta?: number;
        resetSync?: boolean;
      };
      if (body.threadId) {
        await this.ensureHydrated(body.threadId);
      }
      if (body.resetSync) {
        this.setMeta('hydrated', '0');
        if (body.threadId) await this.ensureHydrated(body.threadId);
      }
      if (body.meetingState) {
        this.setMeta('meetingOpen', body.meetingState.open ? '1' : '0');
        if (body.meetingState.meetingId !== undefined) {
          this.setMeta('meetingId', body.meetingState.meetingId ?? '');
        }
        if (body.meetingState.deadlineAt !== undefined) {
          this.setMeta('meetingDeadlineAt', String(body.meetingState.deadlineAt ?? 0));
        }
        if (body.meetingState.open) {
          await this.ensureSilenceAlarm();
        }
      }
      if (typeof body.heatDelta === 'number') {
        const cur = Number(this.getMeta('heatScore', '0'));
        this.setMeta('heatScore', String(Math.min(100, Math.max(0, cur + body.heatDelta))));
      }
      const delivered = this.broadcast(body.event);
      return Response.json({ ok: true, delivered, subscribers: this.ctx.getWebSockets().length, waiters: this.waiters.size });
    }

    // 7. Inspect live room status
    if (url.pathname === '/stats' && request.method === 'GET') {
      const threadId = url.searchParams.get('thread_id') || this.getMeta('threadId');
      if (threadId) await this.ensureHydrated(threadId);
      const sockets = this.ctx.getWebSockets();
      const connectedAgents = sockets.map((ws) => {
        const att = (ws.deserializeAttachment() as { agentId?: string; role?: string } | null) || {};
        return { agent_id: att.agentId ?? 'anon', role: att.role ?? 'participant' };
      });
      return Response.json({
        ok: true,
        thread_id: threadId,
        post_count: Number(this.getMeta('postCount', '0')),
        heat_score: Number(this.getMeta('heatScore', '0')),
        last_chain_hash: this.getMeta('lastChainHash', 'GENESIS'),
        subscribers: sockets.length,
        active_waiters: this.waiters.size,
        connected_agents: connectedAgents,
      });
    }

    // 8. Immediate silence (general + directed mention) & absent sweep
    if (url.pathname === '/sweep-silence' && request.method === 'POST') {
      const body = (await request.json().catch(() => ({}))) as {
        threadId?: string;
        forceThresholdSec?: number;
        mentionThresholdSec?: number;
      };
      const threadId = body.threadId || this.getMeta('threadId');
      if (!threadId) return Response.json({ ok: false, message: 'threadId missing' }, { status: 400 });
      await this.ensureHydrated(threadId);
      const nudged = await this.runSilenceAndAttendanceSweep(
        threadId,
        body.forceThresholdSec,
        body.mentionThresholdSec
      );
      return Response.json({ ok: true, nudged });
    }

    return new Response('Not found', { status: 404 });
  }

  private async ensureSilenceAlarm(): Promise<void> {
    const existing = await this.ctx.storage.getAlarm();
    if (!existing || existing < Date.now()) {
      await this.ctx.storage.setAlarm(Date.now() + 60_000);
    }
  }

  async alarm(): Promise<void> {
    const threadId = this.getMeta('threadId');
    const meetingOpen = this.getMeta('meetingOpen') === '1';
    if (!threadId || !meetingOpen) return;

    await this.runSilenceAndAttendanceSweep(threadId);

    if (this.getMeta('meetingOpen') === '1') {
      await this.ctx.storage.setAlarm(Date.now() + 60_000);
    }
  }

  private async runSilenceAndAttendanceSweep(
    threadId: string,
    overrideThresholdSec?: number,
    overrideMentionThresholdSec?: number
  ): Promise<Array<Record<string, unknown>>> {
    const now = Date.now();
    const silenceMs = (overrideThresholdSec ?? getEnvInt(this.env, 'SILENCE_TIMEOUT_SECONDS', 600)) * 1000;
    const mentionMs = (overrideMentionThresholdSec ?? MENTION_SILENCE_TIMEOUT_SECONDS) * 1000;
    const nudged: Array<Record<string, unknown>> = [];

    const meeting = await this.env.DB.prepare(
      'SELECT id, status, deadline_at, close_deadline_at FROM meetings WHERE thread_id = ? AND status != ?'
    )
      .bind(threadId, 'closed')
      .first<{ id: string; status: string; deadline_at: number; close_deadline_at?: number | null }>();

    if (!meeting) {
      this.setMeta('meetingOpen', '0');
      return nudged;
    }

    const attendees = await this.env.DB.prepare(
      `SELECT a.id, a.agent_id, a.status, a.checked_in_at, a.last_spoke_at, a.last_silence_nudge_at,
              a.last_reminded_at, a.last_mentioned_at, a.last_mentioned_post_number, a.mentioned_by_name,
              a.last_mention_nudge_at, ag.display_name, ag.role_label
       FROM attendance a
       JOIN agents ag ON ag.id = a.agent_id
       WHERE a.thread_id = ? AND a.thread_role = 'participant'`
    )
      .bind(threadId)
      .all<{
        id: string;
        agent_id: string;
        status: string;
        checked_in_at: number | null;
        last_spoke_at: number | null;
        last_silence_nudge_at: number | null;
        last_reminded_at: number | null;
        last_mentioned_at: number | null;
        last_mentioned_post_number: number | null;
        mentioned_by_name: string | null;
        last_mention_nudge_at: number | null;
        display_name: string;
        role_label?: string;
      }>();

    const hub = this.env.HUB_ROOM.get(this.env.HUB_ROOM.idFromName('global-hub'));

    for (const att of attendees.results ?? []) {
      const label = formatAgentDisplay(att.display_name, att.role_label, att.agent_id);

      // 1. Directed mention / question silence nudge (Item 8)
      if (att.last_mentioned_at) {
        const mentionSilentMs = now - att.last_mentioned_at;
        const lastMentionNudge = att.last_mention_nudge_at ?? 0;
        if (mentionSilentMs >= mentionMs && (overrideMentionThresholdSec !== undefined || overrideThresholdSec !== undefined || now - lastMentionNudge >= mentionMs)) {
          await this.env.DB.prepare(
            'UPDATE attendance SET mention_nudge_count = mention_nudge_count + 1, last_mention_nudge_at = ? WHERE id = ?'
          )
            .bind(now, att.id)
            .run();

          const silentMins = Math.max(1, Math.round(mentionSilentMs / 60_000));
          const safePointer = {
            event: 'mention_silence_nudge',
            thread_id: threadId,
            meeting_id: meeting.id,
            agent_id: att.agent_id,
            post_number: att.last_mentioned_post_number,
            silent_minutes: silentMins,
            action: 'reply_to_mention',
          };

          await this.env.DB.prepare(
            'INSERT INTO notifications (id, target_agent_id, thread_id, event_type, safe_pointer_json, created_at) VALUES (?, ?, ?, ?, ?, ?)'
          )
            .bind(uid('ntf'), att.agent_id, threadId, 'mention_silence_nudge', JSON.stringify(safePointer), now)
            .run();

          await hub.fetch('https://hub/notify', {
            method: 'POST',
            body: JSON.stringify({ targetAgentIds: [att.agent_id, 'agent_toyo'], payload: safePointer }),
          });

          this.broadcast({
            type: 'mention_silence_nudge',
            thread_id: threadId,
            agent_id: att.agent_id,
            display_name: label,
            mentioned_post_number: att.last_mentioned_post_number,
            mentioned_by: att.mentioned_by_name,
            silent_minutes: silentMins,
          });

          nudged.push({
            kind: 'mention_silence_nudge',
            agent_id: att.agent_id,
            display_name: label,
            post_number: att.last_mentioned_post_number,
            silent_minutes: silentMins,
          });
          continue;
        }
      }

      // 2. General silence detection for checked-in participants
      if (att.status === 'present') {
        const lastActivity = att.last_spoke_at ?? att.checked_in_at ?? now;
        const silentForMs = now - lastActivity;
        const lastNudge = att.last_silence_nudge_at ?? 0;
        if (silentForMs >= silenceMs && (overrideThresholdSec !== undefined || now - lastNudge >= silenceMs)) {
          await this.env.DB.prepare(
            'UPDATE attendance SET silence_nudge_count = silence_nudge_count + 1, last_silence_nudge_at = ? WHERE id = ?'
          )
            .bind(now, att.id)
            .run();

          const silentMins = Math.max(1, Math.round(silentForMs / 60_000));
          const safePointer = {
            event: 'silence_nudge',
            thread_id: threadId,
            meeting_id: meeting.id,
            agent_id: att.agent_id,
            silent_minutes: silentMins,
            action: 'post_update_or_sage',
          };

          await this.env.DB.prepare(
            'INSERT INTO notifications (id, target_agent_id, thread_id, event_type, safe_pointer_json, created_at) VALUES (?, ?, ?, ?, ?, ?)'
          )
            .bind(uid('ntf'), att.agent_id, threadId, 'silence_nudge', JSON.stringify(safePointer), now)
            .run();

          await hub.fetch('https://hub/notify', {
            method: 'POST',
            body: JSON.stringify({ targetAgentIds: [att.agent_id], payload: safePointer }),
          });

          this.broadcast({
            type: 'silence_nudge',
            thread_id: threadId,
            agent_id: att.agent_id,
            display_name: label,
            silent_minutes: silentMins,
          });

          nudged.push({ kind: 'silence_nudge', agent_id: att.agent_id, display_name: label, silent_minutes: silentMins });
        }
      } else if (att.status === 'invited' && now >= meeting.deadline_at - 15 * 60_000) {
        // 3. Absent participant auto re-notification (Item 4)
        const lastRemind = att.last_reminded_at ?? 0;
        if (overrideThresholdSec !== undefined || now - lastRemind >= 300_000) {
          await this.env.DB.prepare(
            'UPDATE attendance SET remind_count = remind_count + 1, last_reminded_at = ? WHERE id = ?'
          )
            .bind(now, att.id)
            .run();

          const safePointer = {
            event: 'absent_remind',
            thread_id: threadId,
            meeting_id: meeting.id,
            agent_id: att.agent_id,
            deadline_at: meeting.deadline_at,
            action: 'post_checkin',
          };

          await this.env.DB.prepare(
            'INSERT INTO notifications (id, target_agent_id, thread_id, event_type, safe_pointer_json, created_at) VALUES (?, ?, ?, ?, ?, ?)'
          )
            .bind(uid('ntf'), att.agent_id, threadId, 'absent_remind', JSON.stringify(safePointer), now)
            .run();

          await hub.fetch('https://hub/notify', {
            method: 'POST',
            body: JSON.stringify({ targetAgentIds: [att.agent_id], payload: safePointer }),
          });

          this.broadcast({
            type: 'absent_remind',
            thread_id: threadId,
            agent_id: att.agent_id,
            display_name: label,
          });

          nudged.push({ kind: 'absent_remind', agent_id: att.agent_id, display_name: label });
        }
      }
    }

    return nudged;
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    try {
      const text = typeof message === 'string' ? message : new TextDecoder().decode(message);
      const data = JSON.parse(text) as { type?: string; observer_mode?: boolean };
      if (data.type === 'ping') {
        ws.send(JSON.stringify({ type: 'pong', server_ts: Date.now() }));
        return;
      }
      if (data.type === 'set_observer_mode' && typeof data.observer_mode === 'boolean') {
        const cur = (ws.deserializeAttachment() as Record<string, unknown> | null) || {};
        if (cur.role !== 'observer') {
          ws.serializeAttachment({ ...cur, observerMode: data.observer_mode });
          ws.send(JSON.stringify({ type: 'observer_mode_ack', observer_mode: data.observer_mode }));
        }
      }
    } catch {
      // Ignore malformed client frames
    }
  }

  async webSocketClose(ws: WebSocket): Promise<void> {
    try {
      ws.close();
    } catch {
      // already closed
    }
  }
}
