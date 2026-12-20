import { DurableObject } from 'cloudflare:workers';
import type { Env } from '../types';
import { computePostChainHash, getEnvInt, uid } from '../utils';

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

/**
 * ThreadRoom — SQLite-backed Durable Object (100% Cloudflare Workers Free Plan compatible!)
 *
 * Guarantees per-thread:
 * 1. Atomic serialized post numbering (zero race conditions between concurrent Muse accounts)
 * 2. Idempotency-Key deduplication (same network retry never creates double posts)
 * 3. Per-thread sliding-window rate limiting (anti-spam / 連投荒らし防止)
 * 4. Tamper-evident SHA-256 hash chain continuity
 * 5. Real-time WebSocket Hibernation broadcast (0 GB-s idle billing on Free Tier!)
 * 6. Durable Object Alarm for 10-minute silence detection & absent-agent reminders
 */
export class ThreadRoom extends DurableObject<Env> {
  private sql: SqlStorage;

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

      // Hydrate recent hashes from D1 for duplicate check continuity after hibernation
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

  /** Broadcast real-time event to all connected WebSocket clients (browsers + Muse/AI listeners) */
  private broadcast(event: Record<string, unknown>, targetRoles?: string[]): number {
    const sockets = this.ctx.getWebSockets();
    const raw = JSON.stringify({ ...event, server_ts: Date.now() });
    let delivered = 0;
    for (const ws of sockets) {
      try {
        const attachment = (ws.deserializeAttachment() as { role?: string; agentId?: string; observerMode?: boolean } | null) || {};
        // Role-based WebSocket read isolation: observers only receive public conclusions/summaries/system events
        if (attachment.role === 'observer' || attachment.observerMode) {
          const allowedObserverEvents = new Set([
            'conclusion_pinned',
            'meeting_opened',
            'meeting_closed',
            'summary_updated',
            'decision_added',
            'poll_updated',
            'checklist_updated',
            'presence_update',
            'mod_summary',
            'subthread_aggregated',
          ]);
          if (event.type === 'post_created') {
            const p = event.post as { is_pinned_conclusion?: number; is_system?: number; audience_scope?: string } | undefined;
            if (!p?.is_pinned_conclusion && !p?.is_system && p?.audience_scope !== 'public_conclusion') {
              continue;
            }
          } else if (!allowedObserverEvents.has(String(event.type))) {
            continue;
          }
        }
        if (targetRoles && attachment.role && !targetRoles.includes(attachment.role)) {
          continue;
        }
        ws.send(raw);
        delivered++;
      } catch {
        // Ignore broken sockets; hibernation runtime cleans them up
      }
    }
    return delivered;
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);

    // 1. WebSocket Upgrade (Hibernation API — Free Tier friendly)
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

    // 2. Internal RPC: Reserve & Serialize Post (Atomic Sequence + Idempotency + Rate Limit + Hash Chain + Duplicate Check)
    if (url.pathname === '/reserve-post' && request.method === 'POST') {
      const req = (await request.json()) as SerializedPostRequest;
      const state = await this.ensureHydrated(req.threadId);
      const now = Date.now();

      // (A) Idempotency-Key check — returns cached original post on retry without double-posting!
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

      // (B) Per-thread sliding-window rate limit (anti-spam / 連投荒らし防止)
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

      // (C) Duplicate content hash detection (skip for system notices)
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

      // (D) Check 1000-post rollover limit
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

      // Commit DO state atomically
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

      // Keep alarm alive if meeting is open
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

    // 3. Commit Idempotency Record + Broadcast Event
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

    // 4. Broadcast generic thread event (reaction, pin, poll, checklist, meeting_open/close, mod_summary)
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
      return Response.json({ ok: true, delivered, subscribers: this.ctx.getWebSockets().length });
    }

    // 5. Inspect live room status (subscriber count, heat score, chain head)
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
        connected_agents: connectedAgents,
      });
    }

    // 6. Trigger immediate silence & deadline sweep (also called automatically by DO alarm)
    if (url.pathname === '/sweep-silence' && request.method === 'POST') {
      const body = (await request.json().catch(() => ({}))) as { threadId?: string; forceThresholdSec?: number };
      const threadId = body.threadId || this.getMeta('threadId');
      if (!threadId) return Response.json({ ok: false, message: 'threadId missing' }, { status: 400 });
      await this.ensureHydrated(threadId);
      const nudged = await this.runSilenceAndAttendanceSweep(threadId, body.forceThresholdSec);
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

  /**
   * Durable Object Alarm:
   * - Detects participants silent for >= 10 minutes (600s) and nudges them via HubRoom + notification queue
   * - Detects absent (invited, not checked in) agents past meeting deadline and re-notifies them
   */
  async alarm(): Promise<void> {
    const threadId = this.getMeta('threadId');
    const meetingOpen = this.getMeta('meetingOpen') === '1';
    if (!threadId || !meetingOpen) return;

    await this.runSilenceAndAttendanceSweep(threadId);

    // Re-arm alarm every 60s while meeting remains open
    if (this.getMeta('meetingOpen') === '1') {
      await this.ctx.storage.setAlarm(Date.now() + 60_000);
    }
  }

  private async runSilenceAndAttendanceSweep(threadId: string, overrideThresholdSec?: number): Promise<Array<Record<string, unknown>>> {
    const now = Date.now();
    const silenceMs = (overrideThresholdSec ?? getEnvInt(this.env, 'SILENCE_TIMEOUT_SECONDS', 600)) * 1000;
    const nudged: Array<Record<string, unknown>> = [];

    const meeting = await this.env.DB.prepare(
      'SELECT id, status, deadline_at FROM meetings WHERE thread_id = ? AND status != ?'
    )
      .bind(threadId, 'closed')
      .first<{ id: string; status: string; deadline_at: number }>();

    if (!meeting) {
      this.setMeta('meetingOpen', '0');
      return nudged;
    }

    // 1. Check present participants silent >= 10 minutes
    const attendees = await this.env.DB.prepare(
      `SELECT a.id, a.agent_id, a.status, a.checked_in_at, a.last_spoke_at, a.last_silence_nudge_at, a.last_reminded_at, ag.display_name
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
        display_name: string;
      }>();

    const hub = this.env.HUB_ROOM.get(this.env.HUB_ROOM.idFromName('global-hub'));

    for (const att of attendees.results ?? []) {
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
            display_name: att.display_name,
            silent_minutes: silentMins,
          });

          nudged.push({ kind: 'silence_nudge', agent_id: att.agent_id, display_name: att.display_name, silent_minutes: silentMins });
        }
      } else if (att.status === 'invited' && now >= meeting.deadline_at - 120_000) {
        // 2. Absent participant reminder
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
            display_name: att.display_name,
          });

          nudged.push({ kind: 'absent_remind', agent_id: att.agent_id, display_name: att.display_name });
        }
      }
    }

    return nudged;
  }

  /** WebSocket Hibernation handlers */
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
        // True observer role cannot upgrade out of observer mode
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
