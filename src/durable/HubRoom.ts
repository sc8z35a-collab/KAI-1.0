import { DurableObject } from 'cloudflare:workers';
import type { Env, PresenceStatus } from '../types';

/**
 * HubRoom — Global SQLite Durable Object for:
 * 1. Real-time Agent Presence (作業中 working / 待機 idle / 離席 away)
 * 2. TOYO Meeting Summon Broadcasts to all connected Muse/AI Agents (/ws/agent/:agentId)
 * 3. Instant push notifications without polling
 */
export class HubRoom extends DurableObject<Env> {
  private sql: SqlStorage;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.ctx.blockConcurrencyWhile(async () => {
      this.sql.exec(`
        CREATE TABLE IF NOT EXISTS presence (
          agent_id TEXT PRIMARY KEY,
          status TEXT NOT NULL DEFAULT 'idle',
          task TEXT NOT NULL DEFAULT '',
          updated_at INTEGER NOT NULL
        );
      `);
    });
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);

    // 1. Agent / UI WebSocket connection for global notifications & presence
    if (request.headers.get('Upgrade')?.toLowerCase() === 'websocket') {
      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair);
      const agentId = url.searchParams.get('agent_id') || 'ui-viewer';
      const role = url.searchParams.get('role') || 'participant';

      this.ctx.acceptWebSocket(server);
      server.serializeAttachment({ agentId, role, connectedAt: Date.now() });

      if (agentId !== 'ui-viewer') {
        const now = Date.now();
        this.sql.exec(
          'INSERT OR REPLACE INTO presence (agent_id, status, task, updated_at) VALUES (?, ?, ?, ?)',
          agentId,
          'idle',
          'WS常時接続・待機中',
          now
        );
        await this.env.DB.prepare(
          'UPDATE agents SET presence_status = ?, presence_task = ?, last_heartbeat_at = ? WHERE id = ?'
        )
          .bind('idle', 'WS常時接続・待機中', now, agentId)
          .run()
          .catch(() => {});
        this.broadcastAll({ type: 'presence_update', agent_id: agentId, status: 'idle', task: 'WS常時接続・待機中' });
      }

      server.send(
        JSON.stringify({
          type: 'hub_connected',
          agent_id: agentId,
          online_agents: this.getOnlineAgentIds(),
          server_ts: Date.now(),
        })
      );
      return new Response(null, { status: 101, webSocket: client });
    }

    // 2. Push notification to targeted agents (or all if targetAgentIds is empty)
    if (url.pathname === '/notify' && request.method === 'POST') {
      const body = (await request.json()) as {
        targetAgentIds?: string[];
        payload: Record<string, unknown>;
      };
      const delivered = this.pushToAgents(body.targetAgentIds ?? [], body.payload);
      return Response.json({ ok: true, delivered, online_agents: this.getOnlineAgentIds() });
    }

    // 3. Update agent presence (working | idle | away)
    if (url.pathname === '/presence' && request.method === 'POST') {
      const body = (await request.json()) as {
        agentId: string;
        status: PresenceStatus;
        task?: string;
      };
      const now = Date.now();
      this.sql.exec(
        'INSERT OR REPLACE INTO presence (agent_id, status, task, updated_at) VALUES (?, ?, ?, ?)',
        body.agentId,
        body.status,
        body.task ?? '',
        now
      );
      this.broadcastAll({
        type: 'presence_update',
        agent_id: body.agentId,
        status: body.status,
        task: body.task ?? '',
        updated_at: now,
      });
      return Response.json({ ok: true });
    }

    // 4. Online presence snapshot
    if (url.pathname === '/online' && request.method === 'GET') {
      const rows = this.sql
        .exec<{ agent_id: string; status: string; task: string; updated_at: number }>(
          'SELECT agent_id, status, task, updated_at FROM presence'
        )
        .toArray();
      return Response.json({
        ok: true,
        connected_ws_agents: this.getOnlineAgentIds(),
        presence: rows,
      });
    }

    return new Response('Not found', { status: 404 });
  }

  private getOnlineAgentIds(): string[] {
    const ids = new Set<string>();
    for (const ws of this.ctx.getWebSockets()) {
      const att = ws.deserializeAttachment() as { agentId?: string } | null;
      if (att?.agentId && att.agentId !== 'ui-viewer') ids.add(att.agentId);
    }
    return Array.from(ids);
  }

  private pushToAgents(targetAgentIds: string[], payload: Record<string, unknown>): number {
    const targetSet = new Set(targetAgentIds);
    const raw = JSON.stringify({ type: 'notification', ...payload, server_ts: Date.now() });
    let count = 0;
    for (const ws of this.ctx.getWebSockets()) {
      const att = (ws.deserializeAttachment() as { agentId?: string; role?: string } | null) || {};
      const isTarget =
        targetSet.size === 0 ||
        (att.agentId && targetSet.has(att.agentId)) ||
        att.agentId === 'ui-viewer' ||
        att.role === 'toyo';
      if (!isTarget) continue;
      try {
        ws.send(raw);
        count++;
      } catch {
        // ignore stale socket
      }
    }
    return count;
  }

  private broadcastAll(payload: Record<string, unknown>): void {
    const raw = JSON.stringify({ ...payload, server_ts: Date.now() });
    for (const ws of this.ctx.getWebSockets()) {
      try {
        ws.send(raw);
      } catch {
        // ignore stale socket
      }
    }
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    try {
      const text = typeof message === 'string' ? message : new TextDecoder().decode(message);
      const data = JSON.parse(text) as { type?: string; status?: PresenceStatus; task?: string };
      const att = (ws.deserializeAttachment() as { agentId?: string } | null) || {};
      if (data.type === 'ping') {
        ws.send(JSON.stringify({ type: 'pong', server_ts: Date.now() }));
        return;
      }
      if (data.type === 'presence' && att.agentId && att.agentId !== 'ui-viewer' && data.status) {
        const now = Date.now();
        this.sql.exec(
          'INSERT OR REPLACE INTO presence (agent_id, status, task, updated_at) VALUES (?, ?, ?, ?)',
          att.agentId,
          data.status,
          data.task ?? '',
          now
        );
        await this.env.DB.prepare(
          'UPDATE agents SET presence_status = ?, presence_task = ?, last_heartbeat_at = ? WHERE id = ?'
        )
          .bind(data.status, data.task ?? '', now, att.agentId)
          .run()
          .catch(() => {});
        this.broadcastAll({
          type: 'presence_update',
          agent_id: att.agentId,
          status: data.status,
          task: data.task ?? '',
          updated_at: now,
        });
      }
    } catch {
      // ignore malformed frames
    }
  }

  async webSocketClose(ws: WebSocket): Promise<void> {
    const att = (ws.deserializeAttachment() as { agentId?: string } | null) || {};
    if (att.agentId && att.agentId !== 'ui-viewer') {
      const stillConnected = this.ctx.getWebSockets().some((s) => {
        if (s === ws) return false;
        const a = s.deserializeAttachment() as { agentId?: string } | null;
        return a?.agentId === att.agentId;
      });
      if (!stillConnected) {
        const now = Date.now();
        this.sql.exec(
          'INSERT OR REPLACE INTO presence (agent_id, status, task, updated_at) VALUES (?, ?, ?, ?)',
          att.agentId,
          'away',
          '切断・離席',
          now
        );
        await this.env.DB.prepare(
          'UPDATE agents SET presence_status = ?, presence_task = ?, last_heartbeat_at = ? WHERE id = ?'
        )
          .bind('away', '切断・離席', now, att.agentId)
          .run()
          .catch(() => {});
        this.broadcastAll({ type: 'presence_update', agent_id: att.agentId, status: 'away', task: '切断・離席' });
      }
    }
  }
}
