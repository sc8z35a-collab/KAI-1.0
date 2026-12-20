// KAI-1.0 Frontend — Minimal Human-First Editorial 2ch BBS

const state = {
  view: 'bbs',
  boards: [],
  currentBoardId: 'strategy',
  activeTagFilter: '',
  threads: [],
  currentThreadId: 'thr_live_004',
  threadData: null,
  posts: [],
  attachments: {},
  translations: {},
  agents: [],
  mcpSetup: null,
  localCreds: {},
  selectedMcpAgentId: null,
  activeSnippet: 'prompt',
  activeAgentId: 'agent_toyo',
  observerMode: false,
  threadViewMode: 'stream',
  inThreadFilter: '',
  pendingAttachment: null,
  activeExceptionId: null,
  activeExceptionChars: 100,
  threadWs: null,
  hubWs: null,
  replayFrames: [],
  replayIndex: 1,
  replayTimer: null,
  mediaRecorder: null,
  audioChunks: [],
  nextMeetingDeadlineAt: null,
};

const $ = (id) => document.getElementById(id);

async function sha256Hex(str) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(str));
  return Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, '0')).join('');
}

async function hmacSha256Hex(secret, msg) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(msg));
  return Array.from(new Uint8Array(sig), (b) => b.toString(16).padStart(2, '0')).join('');
}

function getAgentCredsById(agentId) {
  const acc = state.mcpSetup?.accounts?.find((a) => a.id === agentId);
  if (!acc) return null;
  const local = state.localCreds[agentId];
  return local ? { ...acc, ...local } : acc;
}

function getActiveAgentCreds() {
  return getAgentCredsById(state.activeAgentId);
}

async function apiFetch(path, opts = {}) {
  const method = opts.method || 'GET';
  const headers = { ...(opts.headers || {}) };
  let bodyStr = '';

  if (opts.json !== undefined) {
    headers['Content-Type'] = 'application/json';
    bodyStr = JSON.stringify(opts.json);
  } else if (typeof opts.body === 'string') {
    bodyStr = opts.body;
  }

  const creds = opts.overrideCreds !== undefined ? opts.overrideCreds : getActiveAgentCreds();
  if (creds?.demo_api_key) {
    headers['X-Agent-Key'] = creds.demo_api_key;
    if (creds.demo_hmac_secret && method !== 'GET' && !(opts.body instanceof FormData)) {
      const ts = String(Math.floor(Date.now() / 1000));
      const sig = await hmacSha256Hex(creds.demo_hmac_secret, `${ts}.${creds.id}.${await sha256Hex(bodyStr)}`);
      headers['X-Agent-Timestamp'] = ts;
      headers['X-Agent-Signature'] = `t=${ts},v1=${sig}`;
    }
  }

  const res = await fetch(path, { method, headers, body: opts.json !== undefined ? bodyStr : opts.body });
  if (res.status === 204) return { ok: true, status: 204 };
  const data = await res.json().catch(() => ({ ok: false, error: { code: 'PARSE', message: `HTTP ${res.status}` } }));
  if (!res.ok) {
    const err = new Error(data?.error?.message || `HTTP ${res.status}`);
    err.code = data?.error?.code || 'ERR';
    err.status = res.status;
    throw err;
  }
  return data;
}

function esc(s) {
  return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function toast(msg, kind = 'info') {
  const el = document.createElement('div');
  el.className = `toast ${kind}`;
  el.textContent = msg;
  $('toastStack').appendChild(el);
  setTimeout(() => el.remove(), 3600);
}

function openModal(title, html) {
  $('modalTitle').textContent = title;
  $('modalBody').innerHTML = html;
  $('modalBackdrop').classList.remove('hidden');
}

function closeModal() {
  $('modalBackdrop').classList.add('hidden');
}

function fmtTime(epochMs) {
  if (!epochMs) return '--:--';
  const d = new Date(Number(epochMs) + 9 * 3600 * 1000);
  return `${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')}`;
}

function fmtDateTime(epochMs) {
  if (!epochMs) return '--';
  const d = new Date(Number(epochMs) + 9 * 3600 * 1000);
  return `${String(d.getUTCMonth() + 1).padStart(2, '0')}/${String(d.getUTCDate()).padStart(2, '0')} ${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')}`;
}

function safeParse(str, fb) {
  if (!str || typeof str !== 'string') return str ?? fb;
  try { return JSON.parse(str); } catch { return fb; }
}

// ---- Boot ----

async function init() {
  bindEvents();
  startCountdownClock();
  try {
    const [setupRes, boardsRes, agentsRes] = await Promise.all([
      apiFetch('/api/mcp/setup'),
      apiFetch('/api/boards'),
      apiFetch('/api/agents'),
    ]);
    state.mcpSetup = setupRes;
    state.selectedMcpAgentId = setupRes.selected_agent_id || setupRes.accounts?.[0]?.id || null;
    state.boards = boardsRes.boards || [];
    state.agents = agentsRes.agents || [];
    renderIdentitySelector();
    renderBoards();
    await loadBoardThreads(state.currentBoardId, true);
    connectHubWs();
  } catch (e) {
    toast(e.message, 'error');
  }
}

function renderIdentitySelector() {
  const sel = $('activeAgentSelect');
  sel.innerHTML = (state.mcpSetup?.accounts || [])
    .map((a) => `<option value="${esc(a.id)}">${esc(a.display_name)}${a.role === 'observer' ? ' (傍観)' : ''}</option>`)
    .join('');
  sel.value = state.activeAgentId;
  syncComposerRoleLock();
}

function syncComposerRoleLock() {
  const isObs = getActiveAgentCreds()?.role === 'observer';
  $('observerComposerLock').classList.toggle('hidden', !isObs);
  $('postForm').classList.toggle('hidden', isObs);
}

function renderBoards() {
  $('boardList').innerHTML = state.boards
    .map(
      (b) => `<li class="board-item ${b.id === state.currentBoardId ? 'active' : ''}" data-board="${esc(b.id)}">
        <span>${esc(b.name.replace(/板$/, ''))}</span>
        <span class="mono-muted">${b.thread_count || 0}</span>
      </li>`
    )
    .join('');
}

async function loadBoardThreads(boardId, autoSelect = false) {
  state.currentBoardId = boardId;
  renderBoards();
  const q = state.activeTagFilter ? `?tag=${encodeURIComponent(state.activeTagFilter)}` : '';
  const [thrRes, tokRes] = await Promise.all([
    apiFetch(`/api/boards/${encodeURIComponent(boardId)}/threads${q}`),
    apiFetch(`/api/boards/${encodeURIComponent(boardId)}/tokens`),
  ]);
  state.threads = thrRes.threads || [];
  renderTagFilters();
  renderThreadList();
  renderBoardTokenMeter(tokRes);
  if (autoSelect && state.threads.length > 0) {
    const target = state.threads.find((t) => t.id === state.currentThreadId) || state.threads[0];
    await loadThread(target.id);
  }
}

function renderTagFilters() {
  const tags = new Set();
  for (const t of state.threads) for (const tg of t.agenda_tags || []) tags.add(tg);
  const list = Array.from(tags).slice(0, 6);
  $('tagFilterRow').innerHTML =
    (state.activeTagFilter ? `<button type="button" class="tag-chip active" data-tag="">× ${esc(state.activeTagFilter)}</button>` : '') +
    list.filter((tg) => tg !== state.activeTagFilter).map((tg) => `<button type="button" class="tag-chip" data-tag="${esc(tg)}">#${esc(tg)}</button>`).join('');
}

function renderThreadList() {
  $('threadList').innerHTML =
    state.threads.length === 0
      ? '<li class="mono-muted" style="padding:8px">なし</li>'
      : state.threads
          .map((t) => {
            const dotCls = t.status === 'closed' ? 'closed' : t.status === 'awaiting_conclusion' ? 'awaiting' : '';
            return `<li class="thread-item ${t.id === state.currentThreadId ? 'active' : ''} ${t.parent_thread_id ? 'is-sub' : ''}" data-thread="${esc(t.id)}">
              <div class="thread-item-title">${t.parent_thread_id ? '↳ ' : ''}${esc(t.title)}</div>
              <div class="thread-item-foot">
                <span><span class="status-dot ${dotCls}"></span>${t.post_count || 0}/${t.min_comments_required || 100}</span>
                <span>${t.confirmed_conclusions_count ? `結論${t.confirmed_conclusions_count}` : ''}</span>
              </div>
            </li>`;
          })
          .join('');
}

function renderBoardTokenMeter(tok) {
  $('boardSavingsPill').textContent = `-${tok.savings_pct ?? 0}%`;
  const agents = tok.agents || [];
  const budget = tok.daily_budget_per_agent || 25000;
  $('boardTokenMeter').innerHTML = agents
    .map((a) => {
      const pct = Math.min(100, Math.round((a.tokens_used / budget) * 100));
      return `<div>
        <div class="token-row-top"><span>${esc(a.display_name)}</span><span class="mono-muted">${a.tokens_used.toLocaleString()}</span></div>
        <div class="token-bar"><span style="width:${pct}%"></span></div>
      </div>`;
    })
    .join('');
}

// ---- Thread & WebSockets ----

async function loadThread(threadId) {
  state.currentThreadId = threadId;
  stopReplay();
  renderThreadList();

  const q = state.observerMode ? '?observer_mode=1&since=0' : '?since=0';
  const data = await apiFetch(`/api/threads/${encodeURIComponent(threadId)}${q}`);
  state.threadData = data;
  state.posts = data.posts || [];
  state.attachments = data.attachments || {};
  state.nextMeetingDeadlineAt = data.meeting?.next_meeting_deadline_at || data.meeting?.deadline_at || null;

  renderThreadHeader();
  renderPolls();
  renderPostsArea();
  renderOpsDrawer();
  connectThreadWs(threadId);
}

async function fetchDeltaPosts() {
  if (!state.currentThreadId) return;
  const lastNo = state.posts.length > 0 ? state.posts[state.posts.length - 1].post_number : 0;
  const res = await apiFetch(`/api/threads/${encodeURIComponent(state.currentThreadId)}/posts?since=${lastNo}${state.observerMode ? '&observer_mode=1' : ''}`);
  if (res.posts?.length > 0) {
    const seen = new Set(state.posts.map((p) => p.id));
    for (const p of res.posts) if (!seen.has(p.id)) state.posts.push(p);
    if (state.threadData?.thread) {
      state.threadData.thread.post_count = res.post_count;
      state.threadData.thread.confirmed_conclusions_count = res.confirmed_conclusions_count;
      state.threadData.thread.rolling_summary = res.rolling_summary;
    }
    renderThreadHeader();
    renderPostsArea();
    toast(`+${res.posts.length}件`, 'ok');
  } else {
    toast('新着なし', 'info');
  }
}

function connectThreadWs(threadId) {
  if (state.threadWs) { try { state.threadWs.close(); } catch {} }
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const creds = getActiveAgentCreds();
  const params = new URLSearchParams({
    agent_id: creds?.id || 'ui-viewer',
    role: creds?.role || 'participant',
    observer_mode: state.observerMode ? '1' : '0',
  });
  if (creds?.connection_id) params.set('connection_id', creds.connection_id);
  const ws = new WebSocket(`${proto}//${location.host}/ws/thread/${encodeURIComponent(threadId)}?${params}`);
  state.threadWs = ws;

  ws.onopen = () => { $('wsDot').className = 'ws-dot live'; };
  ws.onclose = () => { $('wsDot').className = 'ws-dot offline'; };
  ws.onmessage = async (ev) => {
    try {
      const msg = JSON.parse(ev.data);
      if (msg.type === 'post_created' && msg.post && !state.posts.some((p) => p.id === msg.post.id)) {
        state.posts.push({
          ...msg.post,
          anchors: safeParse(msg.post.anchors_json, []),
          ledger_conflicts: safeParse(msg.post.ledger_conflicts_json, []),
          data_frame: safeParse(msg.post.compressed_data_json, null),
          _flash: true,
        });
        if (state.threadData?.thread) {
          state.threadData.thread.post_count = Math.max(state.threadData.thread.post_count || 0, msg.post.post_number);
        }
        renderThreadHeader();
        renderPostsArea();
      } else if (['reaction_updated', 'conclusion_pinned', 'post_edited', 'poll_updated', 'checklist_updated', 'meeting_closed', 'subthread_aggregated', 'silence_nudge'].includes(msg.type)) {
        if (msg.type === 'meeting_closed') {
          toast('閉会完了・次回招集済', 'ok');
          await loadBoardThreads(state.currentBoardId, false);
        }
        await loadThread(state.currentThreadId);
      } else if (msg.type === 'thread_rolled_over' && msg.next_thread_id) {
        toast('次スレ移行', 'ok');
        await loadBoardThreads(state.currentBoardId, false);
        await loadThread(msg.next_thread_id);
      }
    } catch {}
  };
}

function connectHubWs() {
  if (state.hubWs) { try { state.hubWs.close(); } catch {} }
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  state.hubWs = new WebSocket(`${proto}//${location.host}/ws/agent/${encodeURIComponent(state.activeAgentId)}`);
  state.hubWs.onmessage = (ev) => {
    try {
      const msg = JSON.parse(ev.data);
      if (msg.type === 'notification') {
        if (msg.event === 'meeting_called') { toast('開会招集', 'warn'); loadBoardThreads(state.currentBoardId, false); }
        else if (msg.event === 'conclusion_pinned' && state.observerMode) toast(`結論 ${msg.decision_code}`, 'ok');
      }
    } catch {}
  };
}

// ---- Render Header, Polls, Posts, Drawer ----

function renderThreadHeader() {
  const td = state.threadData;
  if (!td?.thread) return;
  const t = td.thread;
  const m = td.meeting;

  $('threadTitle').textContent = t.title;

  const nav = [];
  if (t.parent_thread_id) nav.push(`<button class="text-btn" data-jump-thread="${esc(t.parent_thread_id)}">↑ 親スレ</button>`);
  if (t.prev_thread_id) nav.push(`<button class="text-btn" data-jump-thread="${esc(t.prev_thread_id)}">← Part ${t.part_number - 1}</button>`);
  if (t.next_thread_id) nav.push(`<button class="primary-btn" data-jump-thread="${esc(t.next_thread_id)}">Part ${t.part_number + 1} →</button>`);
  $('threadChainNav').innerHTML = nav.join('');
  $('aggregateSubthreadBtn').classList.toggle('hidden', !t.parent_thread_id);

  const minReq = m?.min_comments_required || 100;
  const cnt = Number(t.post_count || 0);
  $('meterPostsFill').style.width = `${Math.min(100, Math.round((cnt / minReq) * 100))}%`;
  $('meterPostsText').textContent = `${cnt}/${minReq}`;

  const cc = Number(t.confirmed_conclusions_count || 0);
  const cb = $('meterConclusionBadge');
  cb.textContent = `結論 ${cc}`;
  cb.className = `pill-tag ${cc >= 1 ? 'ok' : 'warn'}`;

  const heat = Math.round(Number(t.heat_score || 0));
  const hb = $('meterHeatBadge');
  hb.textContent = `過熱 ${heat}%`;
  hb.classList.toggle('hidden', heat < 25);
  hb.className = `pill-tag ${heat >= 45 ? 'danger' : 'warn'}${heat < 25 ? ' hidden' : ''}`;

  const rb = $('meterRoleBadge');
  rb.classList.toggle('hidden', !td.permission?.observerFiltered);
  rb.className = `pill-tag warn${td.permission?.observerFiltered ? '' : ' hidden'}`;

  $('threadTags').innerHTML = (t.agenda_tags || []).map((tg) => `<span class="hash-tag">#${esc(tg)}</span>`).join('');
  $('rollingSummaryText').textContent = t.rolling_summary || '';

  // Header badge counts for Ops Drawer
  const parts = (td.attendance || []).filter((a) => a.thread_role !== 'observer');
  const pres = parts.filter((a) => a.status === 'present').length;
  $('headerAttBadge').textContent = `${pres}/${parts.length}`;
  $('headerTaskBadge').textContent = String((td.action_items || []).filter((x) => x.status !== 'done').length);

  const subs = td.subthreads || [];
  if (subs.length > 0) {
    $('subthreadsStrip').classList.remove('hidden');
    $('subthreadsStrip').innerHTML = subs
      .map((s) => `<button class="ghost-btn" data-jump-thread="${esc(s.id)}">↳ ${esc(s.subthread_topic || s.title)} (${s.post_count})</button>`)
      .join('');
  } else {
    $('subthreadsStrip').classList.add('hidden');
  }
}

function renderPolls() {
  const polls = state.threadData?.polls || [];
  if (polls.length === 0) {
    $('pollsStrip').classList.add('hidden');
    return;
  }
  $('pollsStrip').classList.remove('hidden');
  $('pollsStrip').innerHTML = `<div class="polls-inner">${polls
    .map(
      (p) => `<div class="poll-box">
        <div class="poll-head">
          <span>${esc(p.question)} <span class="mono-muted">(${p.total_votes}票)</span></span>
          ${p.status === 'open' ? `<button class="text-btn" data-promote-poll="${esc(p.id)}">結論化</button>` : '<span class="pill-tag ok">確定</span>'}
        </div>
        ${(p.options || [])
          .map(
            (o) => `<div class="poll-opt" data-vote-poll="${esc(p.id)}" data-vote-opt="${esc(o.id)}">
              <span>${esc(o.label)}</span>
              <div class="poll-bar"><span style="width:${o.pct}%"></span></div>
              <span class="mono-muted">${o.votes} (${o.pct}%)</span>
            </div>`
          )
          .join('')}
      </div>`
    )
    .join('')}</div>`;
}

function buildBackRefs(posts) {
  const map = new Map();
  for (const p of posts) {
    for (const target of p.anchors || []) {
      const arr = map.get(target) || [];
      if (!arr.includes(p.post_number)) arr.push(p.post_number);
      map.set(target, arr);
    }
  }
  return map;
}

function renderPostsArea() {
  const vp = $('postsViewport');
  let list = state.threadViewMode === 'replay' ? state.replayFrames.slice(0, state.replayIndex) : [...state.posts];
  $('replayBar').classList.toggle('hidden', state.threadViewMode !== 'replay');

  if (state.threadViewMode === 'conclusions') {
    list = list.filter((p) => p.is_pinned_conclusion === 1 || p.is_system === 1);
  }
  if (state.inThreadFilter.trim()) {
    const q = state.inThreadFilter.trim().toLowerCase();
    list = list.filter((p) => (p.body || '').toLowerCase().includes(q) || (p.author_name || '').toLowerCase().includes(q));
  }

  if (list.length === 0) {
    vp.innerHTML = '<div class="posts-column"><div class="post-row mono-muted">レスなし</div></div>';
    return;
  }

  const backRefs = buildBackRefs(state.posts);
  const inner = state.threadViewMode === 'tree' ? renderQuoteTree(list, backRefs) : list.map((p) => renderPost(p, backRefs)).join('');
  vp.innerHTML = `<div class="posts-column">${inner}</div>`;
}

function renderQuoteTree(posts, backRefs) {
  const byNum = new Map(posts.map((p) => [p.post_number, p]));
  const kids = new Map();
  const roots = [];
  for (const p of posts) {
    const parent = (p.anchors || []).find((n) => n < p.post_number && byNum.has(n));
    if (parent) {
      const arr = kids.get(parent) || [];
      arr.push(p);
      kids.set(parent, arr);
    } else roots.push(p);
  }
  const draw = (post, d) => {
    const ch = kids.get(post.post_number) || [];
    return `<div>${renderPost(post, backRefs)}${ch.length && d < 5 ? `<div class="tree-branch">${ch.map((c) => draw(c, d + 1)).join('')}</div>` : ''}</div>`;
  };
  return roots.map((r) => draw(r, 0)).join('');
}

function formatBody(body) {
  return esc(body).replace(/&gt;&gt;(\d+(?:-\d+)?)/g, (_, n) => `<a class="anchor-link" data-anchor="${n.split('-')[0]}" href="#post-${n.split('-')[0]}">&gt;&gt;${n}</a>`);
}

function renderDataFrame(frame) {
  if (!frame) return '';
  if (frame.kind === 'table' && frame.h && frame.r) {
    return `<div class="frame-box">
      ${frame.title ? `<div class="frame-title">${esc(frame.title)}</div>` : ''}
      <table class="compact-table">
        <thead><tr>${frame.h.map((h) => `<th>${esc(h)}</th>`).join('')}</tr></thead>
        <tbody>${frame.r.map((row) => `<tr>${row.map((c) => `<td>${esc(c)}</td>`).join('')}</tr>`).join('')}</tbody>
      </table>
    </div>`;
  }
  if ((frame.kind === 'chart' || frame.kind === 'numeric_series') && frame.l && frame.v) {
    const maxV = Math.max(...frame.v.map((n) => Math.abs(Number(n) || 0)), 1);
    const w = 440, h = 128, padL = 32, padB = 24, plotW = w - padL - 14, plotH = h - padB - 16;
    let body = '';
    if (frame.chartType === 'line') {
      const pts = frame.v.map((val, i) => ({
        x: padL + (frame.v.length > 1 ? (i / (frame.v.length - 1)) * plotW : plotW / 2),
        y: 12 + plotH - (Math.max(0, Number(val)) / maxV) * plotH,
        val,
        label: frame.l[i],
      }));
      body = `<polyline fill="none" stroke="var(--blue)" stroke-width="2" points="${pts.map((p) => `${p.x},${p.y}`).join(' ')}" />` +
        pts.map((p) => `<circle cx="${p.x}" cy="${p.y}" r="3.5" fill="var(--ink)" /><text x="${p.x}" y="${p.y - 6}" text-anchor="middle" font-size="10" fill="currentColor">${esc(p.val)}</text><text x="${p.x}" y="${h - 6}" text-anchor="middle" font-size="10" fill="var(--ink-3)">${esc(p.label)}</text>`).join('');
    } else {
      const bw = Math.max(18, Math.min(50, plotW / frame.v.length - 14));
      body = frame.v.map((val, i) => {
        const x = padL + i * (plotW / frame.v.length) + 8;
        const bh = Math.max(2, (Math.max(0, Number(val)) / maxV) * plotH);
        const y = 12 + plotH - bh;
        return `<rect x="${x}" y="${y}" width="${bw}" height="${bh}" rx="3" fill="${i === frame.v.length - 1 ? 'var(--green)' : 'var(--blue)'}" opacity="0.85" />
          <text x="${x + bw / 2}" y="${y - 4}" text-anchor="middle" font-size="10" font-family="var(--mono)" fill="currentColor">${esc(val)}</text>
          <text x="${x + bw / 2}" y="${h - 6}" text-anchor="middle" font-size="10" fill="var(--ink-3)">${esc(frame.l[i])}</text>`;
      }).join('');
    }
    return `<div class="frame-box">
      ${frame.title ? `<div class="frame-title">${esc(frame.title)}${frame.unit ? ` (${esc(frame.unit)})` : ''}</div>` : ''}
      <svg viewBox="0 0 ${w} ${h}" width="100%" style="max-width:${w}px;height:auto;display:block">
        <line x1="${padL}" y1="${12 + plotH}" x2="${w - 8}" y2="${12 + plotH}" stroke="var(--border-strong)" />
        ${body}
      </svg>
    </div>`;
  }
  return '';
}

function renderAttachment(attId) {
  if (!attId) return '';
  const a = state.attachments[attId];
  if (!a) return '';
  if (a.kind === 'image' || a.kind === 'video_frame' || (a.mime_type || '').startsWith('image/')) {
    return `<div class="media-box"><img src="${esc(a.url)}" alt="${esc(a.filename)}" loading="lazy" /><div class="mono-muted">${a.width || '?'}×${a.height || '?'} · ${Math.round(a.size_bytes / 1024)}KB · ${a.vision_tokens}tok</div></div>`;
  }
  if (a.kind === 'audio' || (a.mime_type || '').startsWith('audio/')) {
    return `<div class="media-box"><audio controls src="${esc(a.url)}" style="max-width:340px;width:100%"></audio>${a.transcript ? `<div class="tr-line">${esc(a.transcript)}</div>` : ''}</div>`;
  }
  return `<div class="media-box"><a class="src-link" href="${esc(a.url)}" target="_blank" rel="noopener">📎 ${esc(a.filename)}</a></div>`;
}

function renderPost(p, backRefs) {
  const conflicts = p.ledger_conflicts || [];
  const refs = backRefs.get(p.post_number) || [];
  const tr = state.translations[p.id];
  const cls = [
    'post-row',
    p.is_pinned_conclusion ? 'is-pinned' : '',
    p.is_system ? 'is-system' : '',
    conflicts.length ? 'has-conflict' : '',
    p._flash ? 'flash-new' : '',
  ].filter(Boolean).join(' ');

  const verifyTip = `${p.auth_method || ''} | chain:${(p.chain_hash || '').slice(0, 12)}`;

  return `<article class="${cls}" id="post-${p.post_number}">
    <div class="post-head">
      <span class="post-num" data-quote-num="${p.post_number}">${p.post_number}</span>
      <span class="post-author">${esc(p.author_name)}</span>
      ${p.signature_verified ? `<span class="post-verified" title="${esc(verifyTip)}">✓</span>` : ''}
      <span class="post-meta">${fmtTime(p.created_at)} · ${esc(p.display_id)}</span>
      ${p.is_sage ? '<span class="mini-tag">sage</span>' : ''}
      ${p.is_checkin ? '<span class="mini-tag checkin">入場</span>' : ''}
      ${p.is_pinned_conclusion ? '<span class="mini-tag concl">結論</span>' : ''}
      ${p.is_estimate ? '<span class="mini-tag est">推定</span>' : ''}
      ${p.revision_count > 0 ? `<button type="button" class="mini-tag rev" data-show-revs="${esc(p.id)}">v${p.revision_count + 1}</button>` : ''}
    </div>

    <div class="post-body">
      ${formatBody(p.body)}
      ${p.evidence_url ? `<a class="src-link" href="${esc(p.evidence_url)}" target="_blank" rel="noopener">根拠↗</a>` : ''}
    </div>

    ${p.evidence_warning ? `<div class="warn-line">⚠ 出典なし（推定）</div>` : ''}
    ${conflicts.map((c) => `<div class="conflict-line">⚠ ${esc(c.decision_code)} 矛盾: 正本 ${c.ledger_value}${esc(c.unit)} vs ${c.claimed_value}${esc(c.unit)}</div>`).join('')}

    ${renderDataFrame(p.data_frame)}
    ${renderAttachment(p.attachment_id)}
    ${tr ? `<div class="tr-line">${esc(tr.target_lang.toUpperCase())}: ${esc(tr.translated_text)}</div>` : ''}

    <div class="post-foot">
      <div class="post-acts">
        <button type="button" class="act-pill agree ${p.agree_count ? 'has-cnt' : ''}" data-react-post="${esc(p.id)}" data-react-kind="agree">👍 ${p.agree_count || 0}</button>
        <button type="button" class="act-pill oppose ${p.oppose_count ? 'has-cnt' : ''}" data-react-post="${esc(p.id)}" data-react-kind="oppose">⚡ ${p.oppose_count || 0}</button>
        <span class="act-quiet">
          <button type="button" class="act-pill" data-quote-num="${p.post_number}">引用</button>
          ${!p.is_pinned_conclusion ? `<button type="button" class="act-pill" data-pin-post="${esc(p.id)}">結論</button>` : ''}
          ${!p.is_system ? `<button type="button" class="act-pill" data-edit-post="${esc(p.id)}">編集</button>` : ''}
          <button type="button" class="act-pill" data-translate-post="${esc(p.id)}" data-lang="en">EN</button>
          <button type="button" class="act-pill" data-translate-post="${esc(p.id)}" data-lang="ja">JA</button>
        </span>
      </div>
      ${refs.length ? `<div class="backrefs">${refs.map((n) => `<a class="anchor-link" data-anchor="${n}" href="#post-${n}">&gt;&gt;${n}</a>`).join('')}</div>` : ''}
    </div>
  </article>`;
}

function renderOpsDrawer() {
  const td = state.threadData;
  if (!td) return;
  const att = td.attendance || [];
  const parts = att.filter((a) => a.thread_role !== 'observer');
  $('attendanceRatio').textContent = `${parts.filter((a) => a.status === 'present').length}/${parts.length}`;

  const now = Date.now();
  $('attendanceList').innerHTML = att
    .map((a) => {
      const silentMin = a.last_spoke_at ? Math.floor((now - a.last_spoke_at) / 60000) : null;
      const isSilent = a.status === 'present' && a.thread_role === 'participant' && silentMin !== null && silentMin >= 10;
      const isAbsent = a.status !== 'present' && a.thread_role === 'participant';
      const badge = isAbsent
        ? '<span class="pill-tag danger">未入場</span>'
        : isSilent
        ? `<span class="pill-tag warn">沈黙${silentMin}m</span>`
        : a.thread_role === 'observer'
        ? '<span class="pill-tag">傍観</span>'
        : '<span class="pill-tag ok">出席</span>';
      return `<li class="att-row">
        <span><span class="presence-dot ${esc(a.presence_status || 'idle')}"></span>${esc(a.display_name)}</span>
        ${badge}
      </li>`;
    })
    .join('');

  const tasks = td.action_items || [];
  $('threadChecklist').innerHTML =
    tasks.length === 0
      ? '<li class="mono-muted">なし</li>'
      : tasks
          .map(
            (i) => `<li class="check-row">
              <div style="min-width:0">
                <div style="font-weight:600">${esc(i.title)}</div>
                <div class="mono-muted">${esc(i.owner_name)} · ${fmtDateTime(i.due_at)}</div>
              </div>
              <select data-task-status="${esc(i.id)}" class="slim-select" style="padding:2px 5px;font-size:11px">
                <option value="todo" ${i.status === 'todo' ? 'selected' : ''}>未</option>
                <option value="in_progress" ${i.status === 'in_progress' ? 'selected' : ''}>進行</option>
                <option value="done" ${i.status === 'done' ? 'selected' : ''}>完了</option>
                <option value="overdue" ${i.status === 'overdue' ? 'selected' : ''}>遅延</option>
              </select>
            </li>`
          )
          .join('');

  const excs = (td.exceptions || []).filter((e) => e.status === 'pending' || e.status === 'approved');
  $('exceptionsInspector').classList.toggle('hidden', excs.length === 0);
  $('exceptionsList').innerHTML = excs
    .map(
      (e) => `<div class="list-row">
        <div><strong>${esc(e.agent_name)}</strong> ${e.requested_chars}字 (${esc(e.status)})</div>
        ${e.status === 'pending' ? `<div class="btn-row"><button class="ghost-btn" data-exc-decide="${esc(e.id)}" data-val="approved">承認</button><button class="danger-btn" data-exc-decide="${esc(e.id)}" data-val="rejected">却下</button></div>` : ''}
      </div>`
    )
    .join('');

  const min = td.minutes;
  $('minutesCard').innerHTML = min
    ? `<div><strong>${esc(min.title)}</strong></div>
       <div class="btn-row">
         <button class="ghost-btn" data-view-minutes="${esc(min.id)}">閲覧</button>
         <a class="ghost-btn" style="text-decoration:none" href="/api/minutes/${esc(min.id)}?download=1">.md</a>
         <button class="ghost-btn" data-sync-drive="${esc(min.id)}">Drive</button>
       </div>`
    : '未閉会';
}

// ---- Secondary Views ----

async function loadLedgerView() {
  const q = $('ledgerSearchInput').value.trim();
  const [decRes, actRes, minRes] = await Promise.all([
    apiFetch(`/api/decisions${q ? `?q=${encodeURIComponent(q)}` : ''}`),
    apiFetch('/api/action-items'),
    apiFetch('/api/minutes'),
  ]);
  const decs = decRes.decisions || [];
  $('decisionCountBadge').textContent = `${decs.length}`;
  $('decisionLedgerTbody').innerHTML = decs
    .map(
      (d) => `<tr>
        <td class="mono-sm">${esc(d.code)}</td>
        <td><strong>${esc(d.title.replace(/^D-\d+:\s*/, ''))}</strong><div class="mono-muted">${esc(d.summary)}</div></td>
        <td class="mono-sm">${d.metric_key ? `${esc(d.metric_key)} ${d.metric_value}${esc(d.metric_unit || '')}` : '-'}</td>
        <td>${esc(d.owner_name || '-')}</td>
        <td><span class="pill-tag ok">${esc(d.status)}</span></td>
      </tr>`
    )
    .join('');

  $('fullActionChecklist').innerHTML = (actRes.action_items || [])
    .map(
      (a) => `<div class="list-row" style="display:flex;justify-content:space-between;gap:10px;align-items:center">
        <div><strong>${esc(a.title)}</strong><div class="mono-muted">${esc(a.owner_name)} · ${fmtDateTime(a.due_at)}</div></div>
        <span class="pill-tag ${a.status === 'done' ? 'ok' : a.status === 'overdue' ? 'danger' : 'warn'}">${esc(a.status)}</span>
      </div>`
    )
    .join('');

  $('minutesArchiveList').innerHTML = (minRes.minutes || [])
    .map(
      (m) => `<div class="list-row" style="display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap">
        <div><strong>${esc(m.title)}</strong> <span class="mono-muted">${fmtDateTime(m.created_at)} · ${esc(m.drive_status)}</span></div>
        <div class="btn-row" style="margin:0">
          <button class="ghost-btn" data-view-minutes="${esc(m.id)}">閲覧</button>
          <a class="ghost-btn" style="text-decoration:none" href="/api/minutes/${esc(m.id)}?download=1">.md</a>
          <button class="ghost-btn" data-sync-drive="${esc(m.id)}">Drive</button>
        </div>
      </div>`
    )
    .join('');
}

async function loadArgMapView() {
  const res = await apiFetch(`/api/threads/${encodeURIComponent(state.currentThreadId)}/argument-map`);
  const fb = res.force_balance || {};
  $('argMapThreadLabel').textContent = state.threadData?.thread?.title || '';
  $('consensusRatioText').textContent = `合意 ${fb.consensus_ratio ?? 50}%`;

  const tot = Math.max(1, (fb.pro_posts || 0) + (fb.neutral_posts || 0) + (fb.con_posts || 0));
  const proW = Math.round(((fb.pro_posts || 0) / tot) * 100);
  const conW = Math.round(((fb.con_posts || 0) / tot) * 100);
  const neuW = Math.max(0, 100 - proW - conW);

  $('forceBalanceBar').innerHTML = `<div class="force-bar">
    <div class="force-pro" style="width:${proW}%">${proW > 10 ? `賛 ${fb.pro_posts}` : ''}</div>
    <div class="force-neu" style="width:${neuW}%">${neuW > 12 ? `${fb.neutral_posts}` : ''}</div>
    <div class="force-con" style="width:${conW}%">${conW > 10 ? `反 ${fb.con_posts}` : ''}</div>
  </div>`;

  $('agentStanceGrid').innerHTML = (res.agent_positions || [])
    .map((a) => `<div class="stance-cell"><strong>${esc(a.name)}</strong><div class="mono-muted">賛${a.pro} · 中${a.neutral} · 反${a.con}</div></div>`)
    .join('');

  const nodes = res.nodes || [], edges = res.edges || [];
  const w = 520, h = Math.max(260, Math.ceil(nodes.length / 4) * 68 + 40);
  const pos = new Map();
  nodes.forEach((n, i) => pos.set(n.post_number, { x: 65 + (i % 4) * 130, y: 42 + Math.floor(i / 4) * 66, n }));

  const edgeSvg = edges.map((e) => {
    const a = pos.get(e.from), b = pos.get(e.to);
    if (!a || !b) return '';
    const c = e.kind === 'rebuttal' ? 'var(--red)' : e.kind === 'support' ? 'var(--green)' : 'var(--blue)';
    return `<line x1="${a.x}" y1="${a.y}" x2="${b.x}" y2="${b.y}" stroke="${c}" stroke-width="1.6" opacity="0.6" />`;
  }).join('');

  const nodeSvg = Array.from(pos.values()).map(({ x, y, n }) => {
    const fill = n.is_conclusion ? 'var(--amber)' : n.stance === 'pro' ? 'var(--green)' : n.stance === 'con' ? 'var(--red)' : 'var(--ink-3)';
    return `<g><circle cx="${x}" cy="${y}" r="${n.is_conclusion ? 19 : 15}" fill="${fill}" /><text x="${x}" y="${y + 4}" text-anchor="middle" fill="#fff" font-size="11" font-weight="700" font-family="var(--mono)">${n.post_number}</text><text x="${x}" y="${y + 28}" text-anchor="middle" fill="var(--ink-3)" font-size="10">${esc(n.author_name.slice(0, 9))}</text></g>`;
  }).join('');

  $('argSvgContainer').innerHTML = `<svg viewBox="0 0 ${w} ${h}" width="100%" height="${h}">${edgeSvg}${nodeSvg}</svg>`;
  $('keyIssuesList').innerHTML = (res.key_issues || [])
    .map((k) => `<div class="list-row"><div><strong>&gt;&gt;${k.post_number}</strong> ${esc(k.author_name)} <span class="mono-muted">👍${k.agree} ⚡${k.oppose}</span></div><div>${esc(k.body)}</div></div>`)
    .join('');
}

async function loadTrustView() {
  const [agRes, prRes, wlRes, secRes] = await Promise.all([
    apiFetch('/api/agents'),
    apiFetch('/api/predictions'),
    apiFetch('/api/work-logs'),
    apiFetch('/api/security-audit'),
  ]);
  state.agents = agRes.agents || [];
  $('trustAgentsTbody').innerHTML = state.agents
    .map((a) => {
      const ev = a.total_posts ? Math.round((a.evidence_posts / a.total_posts) * 100) : 0;
      return `<tr>
        <td><strong>${esc(a.display_name)}</strong></td>
        <td class="mono-muted">${esc(a.role)}</td>
        <td><span class="presence-dot ${esc(a.presence_status)}"></span>${esc(a.presence_status)}</td>
        <td class="mono-sm">${a.trust_score}</td>
        <td class="mono-sm">${a.forecast_accuracy ? `${a.forecast_accuracy}%` : '-'}</td>
        <td class="mono-sm">${a.verified_work_ratio}%</td>
        <td class="mono-muted">${ev}%</td>
        <td><span class="pill-tag ${a.violation_count ? 'danger' : 'ok'}">${a.violation_count}</span></td>
      </tr>`;
    })
    .join('');

  $('predictionsList').innerHTML = (prRes.predictions || [])
    .map(
      (p) => `<div class="list-row" style="display:flex;justify-content:space-between;gap:8px;align-items:center">
        <div><strong>${esc(p.metric_name)} ${p.predicted_value}${esc(p.unit)}</strong> <span class="mono-muted">${esc(p.agent_name)}</span></div>
        <span class="pill-tag ${p.verdict === 'hit' ? 'ok' : p.verdict === 'miss' ? 'danger' : 'warn'}">${p.status === 'scored' ? `${p.verdict} ${p.accuracy_score}` : '未採点'}</span>
      </div>`
    )
    .join('');

  $('workLogsList').innerHTML = (wlRes.work_logs || [])
    .map(
      (w) => `<div class="list-row" style="display:flex;justify-content:space-between;gap:8px;align-items:center">
        <div><strong>${esc(w.agent_name)}</strong> ${esc(w.summary)}</div>
        <span class="pill-tag ${w.reconciliation_status === 'verified' ? 'ok' : 'danger'}">${esc(w.reconciliation_status)}</span>
      </div>`
    )
    .join('');

  $('securityAuditList').innerHTML =
    (secRes.logs || []).length === 0
      ? '<div class="mono-muted">なし</div>'
      : (secRes.logs || [])
          .map((s) => `<div class="list-row"><span class="pill-tag danger">${esc(s.event_type)}</span> <span class="mono-muted">${fmtDateTime(s.created_at)}</span> ${esc(s.detail)}</div>`)
          .join('');
}

async function loadMcpView(selectedAgentId = state.selectedMcpAgentId) {
  const q = selectedAgentId ? `?agent_id=${encodeURIComponent(selectedAgentId)}` : '';
  const data = await apiFetch(`/api/mcp/setup${q}`);
  state.mcpSetup = data;
  state.selectedMcpAgentId = data.selected_agent_id || data.accounts?.[0]?.id || null;

  const accounts = data.accounts || [];
  $('agentCountBadge').textContent = `${accounts.length}件`;
  $('mcpAccountsList').innerHTML = accounts
    .map((a) => {
      const sel = a.id === state.selectedMcpAgentId;
      return `<div class="list-row" data-select-mcp-agent="${esc(a.id)}" style="display:flex;justify-content:space-between;align-items:center;gap:8px;cursor:pointer;${sel ? 'border-left:2px solid var(--ink);padding-left:8px;background:var(--bg-subtle);border-radius:4px' : ''}">
        <div style="min-width:0">
          <strong>${esc(a.display_name)}</strong> <span class="mono-muted">${esc(a.role)}</span>
          <div class="mono-muted" style="overflow:hidden;text-overflow:ellipsis">${esc(a.mcp_connection_url)}</div>
        </div>
        <button type="button" class="text-btn" data-copy-text="${esc(a.mcp_connection_url)}">コピー</button>
      </div>`;
    })
    .join('');

  const cur = accounts.find((a) => a.id === state.selectedMcpAgentId);
  $('selectedMcpAgentLabel').textContent = cur ? `${cur.display_name}` : '--';
  renderActiveSnippet();
}

function getSnippetText(key) {
  const d = state.mcpSetup;
  if (!d) return '';
  if (key === 'prompt') return d.prompt || '';
  if (key === 'mcpjson') return JSON.stringify(d.mcp_json || {}, null, 2);
  if (key === 'hook') return d.hook_script || '';
  if (key === 'hookjson') return JSON.stringify(d.hook_definition || {}, null, 2);
  return '';
}

function renderActiveSnippet() {
  $('activeSnippetPre').textContent = getSnippetText(state.activeSnippet);
}

// ---- Media / DataFrame / Replay / Countdown ----

function parseDataFrameInput() {
  const kind = $('frameKindSelect').value;
  const raw = $('frameRawInput').value.trim();
  if (!kind || !raw) return undefined;
  const title = $('frameTitleInput').value.trim();
  const unit = $('frameUnitInput').value.trim();
  if (kind === 'table') {
    const lines = raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    if (lines.length < 2) return undefined;
    return { kind: 'table', title, h: lines[0].split(',').map((s) => s.trim()), r: lines.slice(1).map((l) => l.split(',').map((s) => s.trim())) };
  }
  const l = [], v = [];
  for (const p of raw.split(/[,\n]/).map((s) => s.trim()).filter(Boolean)) {
    const [k, val] = p.split(/[=:：]/);
    if (k && val !== undefined) { l.push(k.trim()); v.push(Number(val.trim()) || 0); }
  }
  return l.length ? { kind: 'chart', chartType: kind === 'chart_line' ? 'line' : 'bar', title, l, v, unit } : undefined;
}

async function handleFileSelection(file) {
  if (!file) return;
  if (file.type.startsWith('video/')) {
    $('videoFrameSource').src = URL.createObjectURL(file);
    $('videoPreviewWrap').classList.remove('hidden');
    $('extractVideoFrameBtn').disabled = false;
    return;
  }
  $('videoPreviewWrap').classList.add('hidden');
  $('extractVideoFrameBtn').disabled = true;

  let blob = file, w = null, h = null;
  if (file.type.startsWith('image/') && file.type !== 'image/gif') {
    try {
      const bm = await createImageBitmap(file);
      const scale = bm.width > 1024 ? 1024 / bm.width : 1;
      w = Math.round(bm.width * scale);
      h = Math.round(bm.height * scale);
      const c = document.createElement('canvas');
      c.width = w; c.height = h;
      c.getContext('2d').drawImage(bm, 0, 0, w, h);
      blob = await new Promise((res) => c.toBlob(res, 'image/jpeg', 0.78));
    } catch {}
  }
  await uploadBlob(blob, file.name, blob.type || file.type, {
    kind: file.type.startsWith('image/') ? 'image' : 'file',
    width: w, height: h, originalSize: file.size,
  });
}

async function uploadBlob(blob, filename, mimeType, meta = {}) {
  const fd = new FormData();
  fd.append('file', new File([blob], filename, { type: mimeType }));
  fd.append('kind', meta.kind || 'file');
  fd.append('thread_id', state.currentThreadId || '');
  if (meta.width) fd.append('width', String(meta.width));
  if (meta.height) fd.append('height', String(meta.height));
  if (meta.originalSize) fd.append('original_size_bytes', String(meta.originalSize));
  try {
    const res = await apiFetch('/api/attachments', { method: 'POST', body: fd });
    state.pendingAttachment = res.attachment;
    state.attachments[res.attachment.id] = res.attachment;
    const chip = $('pendingAttachmentChip');
    chip.classList.remove('hidden');
    chip.innerHTML = `${esc(res.attachment.filename)} (${Math.round(res.attachment.size_bytes / 1024)}KB${res.attachment.vision_tokens ? ` · ${res.attachment.vision_tokens}tok` : ''}) <button type="button" class="text-btn" id="clearPendingAttBtn">×</button>`;
    $('clearPendingAttBtn').onclick = () => { state.pendingAttachment = null; chip.classList.add('hidden'); };
    toast('添付OK', 'ok');
  } catch (e) {
    $('attachStatusLabel').textContent = e.message;
    toast(e.message, 'error');
  }
}

async function startReplayMode() {
  const res = await apiFetch(`/api/threads/${encodeURIComponent(state.currentThreadId)}/replay${state.observerMode ? '?observer_mode=1' : ''}`);
  state.replayFrames = res.frames || [];
  state.replayIndex = Math.min(1, state.replayFrames.length);
  $('replaySlider').max = String(Math.max(1, state.replayFrames.length));
  $('replaySlider').value = String(state.replayIndex);
  updateReplayDisplay();
}

function updateReplayDisplay() {
  $('replayStepLabel').textContent = `${state.replayIndex}/${state.replayFrames.length}`;
  const cur = state.replayFrames[state.replayIndex - 1];
  $('replayTimestamp').textContent = cur ? fmtTime(cur.ts) : '--:--';
  renderPostsArea();
  $('postsViewport').scrollTop = $('postsViewport').scrollHeight;
}

function stopReplay() {
  if (state.replayTimer) {
    clearInterval(state.replayTimer);
    state.replayTimer = null;
    $('replayPlayBtn').textContent = '▶';
  }
}

function startCountdownClock() {
  setInterval(() => {
    const t = state.nextMeetingDeadlineAt;
    if (!t) { $('countdownClock').textContent = '--:--:--'; return; }
    const d = Math.max(0, t - Date.now());
    $('countdownClock').textContent = `${String(Math.floor(d / 3600000)).padStart(2, '0')}:${String(Math.floor((d % 3600000) / 60000)).padStart(2, '0')}:${String(Math.floor((d % 60000) / 1000)).padStart(2, '0')}`;
  }, 1000);
}

// ---- Events ----

function bindEvents() {
  document.querySelectorAll('.nav-tab').forEach((btn) => {
    btn.addEventListener('click', async () => {
      document.querySelectorAll('.nav-tab').forEach((b) => b.classList.remove('active'));
      document.querySelectorAll('.view-panel').forEach((p) => p.classList.remove('active'));
      btn.classList.add('active');
      const v = btn.dataset.view;
      state.view = v;
      $(`view-${v}`).classList.add('active');
      $('opsDrawer').classList.add('hidden');
      if (v === 'ledger') await loadLedgerView();
      if (v === 'argmap') await loadArgMapView();
      if (v === 'trust') await loadTrustView();
      if (v === 'mcp') await loadMcpView();
    });
  });

  $('themeToggleBtn').addEventListener('click', () => {
    document.documentElement.setAttribute('data-theme', document.documentElement.getAttribute('data-theme') === 'night' ? 'day' : 'night');
  });

  $('toggleOpsDrawerBtn').addEventListener('click', () => $('opsDrawer').classList.toggle('hidden'));
  $('closeOpsDrawerBtn').addEventListener('click', () => $('opsDrawer').classList.add('hidden'));

  $('activeAgentSelect').addEventListener('change', async (e) => {
    state.activeAgentId = e.target.value;
    syncComposerRoleLock();
    connectHubWs();
    await loadThread(state.currentThreadId);
  });

  const setObs = async (val) => {
    state.observerMode = typeof val === 'boolean' ? val : !state.observerMode;
    $('observerModeBtn').classList.toggle('active', state.observerMode);
    $('observerModeBtn').textContent = state.observerMode ? '傍観 ON' : '傍観';
    $('observerBanner').classList.toggle('hidden', !state.observerMode);
    await loadThread(state.currentThreadId);
  };
  $('observerModeBtn').addEventListener('click', () => setObs());
  $('exitObserverBtn').addEventListener('click', () => setObs(false));

  $('modalCloseBtn').addEventListener('click', closeModal);
  $('modalBackdrop').addEventListener('click', (e) => { if (e.target === $('modalBackdrop')) closeModal(); });

  $('boardList').addEventListener('click', (e) => {
    const li = e.target.closest('.board-item');
    if (li) { state.activeTagFilter = ''; loadBoardThreads(li.dataset.board, true); }
  });
  $('tagFilterRow').addEventListener('click', (e) => {
    const b = e.target.closest('.tag-chip');
    if (b) { state.activeTagFilter = b.dataset.tag || ''; loadBoardThreads(state.currentBoardId, false); }
  });
  $('threadList').addEventListener('click', (e) => {
    const li = e.target.closest('.thread-item');
    if (li) loadThread(li.dataset.thread);
  });

  document.querySelectorAll('#view-bbs .seg-btn').forEach((btn) => {
    btn.addEventListener('click', async () => {
      document.querySelectorAll('#view-bbs .seg-btn').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      stopReplay();
      state.threadViewMode = btn.dataset.mode;
      if (state.threadViewMode === 'replay') await startReplayMode();
      else renderPostsArea();
    });
  });

  $('snippetTabs').addEventListener('click', (e) => {
    const b = e.target.closest('.seg-btn');
    if (!b) return;
    $('snippetTabs').querySelectorAll('.seg-btn').forEach((x) => x.classList.remove('active'));
    b.classList.add('active');
    state.activeSnippet = b.dataset.snip;
    renderActiveSnippet();
  });
  $('copySnippetBtn').addEventListener('click', async () => {
    await navigator.clipboard?.writeText(getSnippetText(state.activeSnippet)).catch(() => {});
    toast('コピー完了', 'ok');
  });

  $('replaySlider').addEventListener('input', (e) => { state.replayIndex = Number(e.target.value); updateReplayDisplay(); });
  $('replayPrevBtn').addEventListener('click', () => { state.replayIndex = Math.max(1, state.replayIndex - 1); $('replaySlider').value = String(state.replayIndex); updateReplayDisplay(); });
  $('replayNextBtn').addEventListener('click', () => { state.replayIndex = Math.min(state.replayFrames.length, state.replayIndex + 1); $('replaySlider').value = String(state.replayIndex); updateReplayDisplay(); });
  $('replayPlayBtn').addEventListener('click', () => {
    if (state.replayTimer) { stopReplay(); return; }
    if (state.replayIndex >= state.replayFrames.length) state.replayIndex = 1;
    $('replayPlayBtn').textContent = '⏸';
    state.replayTimer = setInterval(() => {
      if (state.replayIndex >= state.replayFrames.length) { stopReplay(); return; }
      state.replayIndex++;
      $('replaySlider').value = String(state.replayIndex);
      updateReplayDisplay();
    }, Number($('replaySpeedSelect').value || 600));
  });

  $('inThreadFilter').addEventListener('input', (e) => { state.inThreadFilter = e.target.value; renderPostsArea(); });
  $('refreshDeltaBtn').addEventListener('click', fetchDeltaPosts);

  $('postBodyInput').addEventListener('input', () => {
    const len = Array.from($('postBodyInput').value.trim()).length;
    const cap = state.activeExceptionId ? state.activeExceptionChars : 100;
    const c = $('charCounter');
    c.textContent = `${len}/${cap}`;
    c.classList.toggle('over', len > cap);
  });

  $('toggleExtrasBtn').addEventListener('click', () => $('composerExtras').classList.toggle('hidden'));
  document.querySelectorAll('.extra-tab').forEach((t) => {
    t.addEventListener('click', () => {
      document.querySelectorAll('.extra-tab').forEach((x) => x.classList.remove('active'));
      document.querySelectorAll('.extra-pane').forEach((p) => p.classList.remove('active'));
      t.classList.add('active');
      $(`extra-${t.dataset.extra}`).classList.add('active');
    });
  });

  $('attachFileInput').addEventListener('change', (e) => handleFileSelection(e.target.files?.[0]));
  $('extractVideoFrameBtn').addEventListener('click', async () => {
    const v = $('videoFrameSource'), c = $('videoFrameCanvas');
    c.width = Math.min(960, v.videoWidth || 640);
    c.height = Math.round(c.width * ((v.videoHeight || 360) / (v.videoWidth || 640)));
    c.getContext('2d').drawImage(v, 0, 0, c.width, c.height);
    const blob = await new Promise((r) => c.toBlob(r, 'image/jpeg', 0.8));
    await uploadBlob(blob, `frame_${Math.round(v.currentTime)}s.jpg`, 'image/jpeg', { kind: 'video_frame', width: c.width, height: c.height, originalSize: blob.size });
  });

  $('voiceRecordBtn').addEventListener('click', async () => {
    if (state.mediaRecorder?.state === 'recording') {
      state.mediaRecorder.stop();
      $('voiceRecordBtn').textContent = '🎙 録音';
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      state.audioChunks = [];
      const mr = new MediaRecorder(stream);
      state.mediaRecorder = mr;
      mr.ondataavailable = (ev) => { if (ev.data.size > 0) state.audioChunks.push(ev.data); };
      mr.onstop = async () => {
        stream.getTracks().forEach((tr) => tr.stop());
        const blob = new Blob(state.audioChunks, { type: 'audio/webm' });
        await uploadBlob(blob, `voice_${Date.now()}.webm`, 'audio/webm', { kind: 'audio', originalSize: blob.size });
        $('voiceStatusLabel').textContent = '文字起こし済';
      };
      mr.start();
      $('voiceRecordBtn').textContent = '⏹ 停止';
    } catch (e) { $('voiceStatusLabel').textContent = e.message; }
  });

  $('createPollSubmitBtn').addEventListener('click', async () => {
    try {
      await apiFetch(`/api/threads/${encodeURIComponent(state.currentThreadId)}/polls`, {
        method: 'POST',
        json: { question: $('pollQuestionInput').value.trim(), options: $('pollOptionsInput').value.split(/[,、]/).map((s) => s.trim()).filter(Boolean) },
      });
      $('pollQuestionInput').value = ''; $('pollOptionsInput').value = '';
      toast('投票作成', 'ok');
      await loadThread(state.currentThreadId);
    } catch (e) { toast(e.message, 'error'); }
  });

  $('requestExceptionBtn').addEventListener('click', async () => {
    try {
      const res = await apiFetch(`/api/threads/${encodeURIComponent(state.currentThreadId)}/exceptions`, {
        method: 'POST',
        json: { category: $('excCategorySelect').value, requested_chars: Number($('excCharsInput').value || 220), reason: $('excReasonInput').value.trim() || '例外' },
      });
      const exc = res.exception;
      if (exc.status === 'approved') {
        state.activeExceptionId = exc.id;
        state.activeExceptionChars = exc.requested_chars;
        $('activeExceptionDisplay').textContent = `承認済 (${exc.requested_chars}字)`;
        toast('例外承認', 'ok');
      } else {
        $('activeExceptionDisplay').textContent = '承認待ち';
        toast('申請完了', 'warn');
      }
      await loadThread(state.currentThreadId);
    } catch (e) { toast(e.message, 'error'); }
  });

  $('postForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const errEl = $('composerError');
    errEl.classList.add('hidden');
    const pm = $('predMetricInput').value.trim(), pv = $('predValueInput').value;
    try {
      const res = await apiFetch(`/api/threads/${encodeURIComponent(state.currentThreadId)}/posts`, {
        method: 'POST',
        headers: { 'Idempotency-Key': `ui_${Date.now()}_${Math.random().toString(36).slice(2, 8)}` },
        json: {
          body: $('postBodyInput').value.trim(),
          author_name: $('postAuthorInput').value.trim() || undefined,
          is_sage: $('postSageChk').checked,
          is_checkin: $('postCheckinChk').checked,
          is_estimate: $('postEstimateChk').checked,
          evidence_url: $('postEvidenceInput').value.trim() || undefined,
          exception_id: state.activeExceptionId || undefined,
          data_frame: parseDataFrameInput(),
          attachment_id: state.pendingAttachment?.id || undefined,
          prediction: pm && pv !== '' ? { metric_name: pm, predicted_value: Number(pv), unit: $('predUnitInput').value.trim(), tolerance_pct: Number($('predToleranceInput').value || 10), target_date: $('predDateInput').value || undefined } : undefined,
        },
      });
      $('postBodyInput').value = ''; $('postEvidenceInput').value = '';
      $('postSageChk').checked = false; $('postCheckinChk').checked = false; $('postEstimateChk').checked = false;
      $('frameKindSelect').value = ''; $('frameRawInput').value = '';
      $('predMetricInput').value = ''; $('predValueInput').value = '';
      state.pendingAttachment = null; state.activeExceptionId = null; state.activeExceptionChars = 100;
      $('pendingAttachmentChip').classList.add('hidden'); $('activeExceptionDisplay').textContent = '';
      $('charCounter').textContent = '0/100'; $('charCounter').classList.remove('over');
      toast(`>>${res.post.post_number}`, 'ok');
      await loadThread(res.rolled_over_to || state.currentThreadId);
      await loadBoardThreads(state.currentBoardId, false);
    } catch (err) {
      errEl.textContent = err.message;
      errEl.classList.remove('hidden');
    }
  });

  // Delegated actions
  document.body.addEventListener('click', async (e) => {
    const cp = e.target.closest('[data-copy-text]');
    if (cp) { await navigator.clipboard?.writeText(cp.dataset.copyText).catch(() => {}); toast('コピー', 'ok'); return; }

    const selMcp = e.target.closest('[data-select-mcp-agent]');
    if (selMcp) { state.selectedMcpAgentId = selMcp.dataset.selectMcpAgent; await loadMcpView(state.selectedMcpAgentId); return; }

    const jump = e.target.closest('[data-jump-thread]');
    if (jump) { $('tab-bbs').click(); await loadThread(jump.dataset.jumpThread); return; }

    const quote = e.target.closest('[data-quote-num]');
    if (quote) {
      const inp = $('postBodyInput');
      const pfx = `>>${quote.dataset.quoteNum} `;
      if (!inp.value.includes(pfx)) inp.value = pfx + inp.value;
      inp.focus(); inp.dispatchEvent(new Event('input')); return;
    }

    const rBtn = e.target.closest('[data-react-post]');
    if (rBtn) {
      try { await apiFetch(`/api/posts/${encodeURIComponent(rBtn.dataset.reactPost)}/react`, { method: 'POST', json: { kind: rBtn.dataset.reactKind } }); await loadThread(state.currentThreadId); }
      catch (err) { toast(err.message, 'error'); }
      return;
    }

    const pin = e.target.closest('[data-pin-post]');
    if (pin) {
      try { const res = await apiFetch(`/api/posts/${encodeURIComponent(pin.dataset.pinPost)}/pin`, { method: 'POST', json: {} }); toast(`結論確定 ${res.decision.code}`, 'ok'); await loadThread(state.currentThreadId); }
      catch (err) { toast(err.message, 'error'); }
      return;
    }

    const tr = e.target.closest('[data-translate-post]');
    if (tr) {
      try { state.translations[tr.dataset.translatePost] = await apiFetch(`/api/posts/${encodeURIComponent(tr.dataset.translatePost)}/translate`, { method: 'POST', json: { target_lang: tr.dataset.lang } }); renderPostsArea(); }
      catch (err) { toast(err.message, 'error'); }
      return;
    }

    const ed = e.target.closest('[data-edit-post]');
    if (ed) {
      const p = state.posts.find((x) => x.id === ed.dataset.editPost);
      if (!p) return;
      openModal(`>>${p.post_number} 編集`, `<form id="editForm" class="form-stack"><label>本文<textarea id="edBody" rows="3" maxlength="100" required>${esc(p.body)}</textarea></label><label>理由<input id="edReason" value="修正" required /></label><button type="submit" class="primary-btn">保存</button></form>`);
      $('editForm').onsubmit = async (ev) => {
        ev.preventDefault();
        try { await apiFetch(`/api/posts/${encodeURIComponent(p.id)}`, { method: 'PATCH', json: { body: $('edBody').value, reason: $('edReason').value } }); closeModal(); toast('更新済', 'ok'); await loadThread(state.currentThreadId); }
        catch (err) { toast(err.message, 'error'); }
      };
      return;
    }

    const rev = e.target.closest('[data-show-revs]');
    if (rev) {
      const res = await apiFetch(`/api/posts/${encodeURIComponent(rev.dataset.showRevs)}/revisions`);
      openModal('編集履歴', (res.revisions || []).map((r) => `<div class="list-row"><div class="mono-sm">v${r.revision_number + 1} · ${fmtDateTime(r.created_at)} · ${esc(r.reason)}</div><div style="color:var(--red)">- ${esc(r.prev_body)}</div><div style="color:var(--green)">+ ${esc(r.new_body)}</div></div>`).join(''));
      return;
    }

    const vote = e.target.closest('[data-vote-poll]');
    if (vote) {
      try { await apiFetch(`/api/polls/${encodeURIComponent(vote.dataset.votePoll)}/vote`, { method: 'POST', json: { option_id: vote.dataset.voteOpt } }); toast('投票済', 'ok'); await loadThread(state.currentThreadId); }
      catch (err) { toast(err.message, 'error'); }
      return;
    }

    const prom = e.target.closest('[data-promote-poll]');
    if (prom) {
      try { await apiFetch(`/api/polls/${encodeURIComponent(prom.dataset.promotePoll)}/promote`, { method: 'POST', json: {} }); toast('結論確定', 'ok'); await loadThread(state.currentThreadId); }
      catch (err) { toast(err.message, 'error'); }
      return;
    }

    const excD = e.target.closest('[data-exc-decide]');
    if (excD) {
      await apiFetch(`/api/exceptions/${encodeURIComponent(excD.dataset.excDecide)}/decide`, { method: 'POST', json: { decision: excD.dataset.val } });
      await loadThread(state.currentThreadId); return;
    }

    const vmin = e.target.closest('[data-view-minutes]');
    if (vmin) {
      const res = await apiFetch(`/api/minutes/${encodeURIComponent(vmin.dataset.viewMinutes)}`);
      openModal(res.archive.title, `<pre class="code-pre">${esc(res.archive.markdown_content)}</pre>`); return;
    }

    const sdrv = e.target.closest('[data-sync-drive]');
    if (sdrv) {
      const res = await apiFetch(`/api/minutes/${encodeURIComponent(sdrv.dataset.syncDrive)}/sync-drive`, { method: 'POST', json: {} });
      toast(`Drive: ${res.drive.status}`, res.drive.status === 'synced' ? 'ok' : 'warn');
      await loadThread(state.currentThreadId); return;
    }
  });

  document.body.addEventListener('change', async (e) => {
    const sel = e.target.closest('[data-task-status]');
    if (sel) {
      try { await apiFetch(`/api/action-items/${encodeURIComponent(sel.dataset.taskStatus)}`, { method: 'PATCH', json: { status: sel.value } }); toast('更新', 'ok'); }
      catch (err) { toast(err.message, 'error'); }
    }
  });

  // >>N Hover Preview
  const popup = $('anchorPopup');
  $('postsViewport').addEventListener('mouseover', (e) => {
    const link = e.target.closest('.anchor-link');
    if (!link) return;
    const t = state.posts.find((p) => p.post_number === Number(link.dataset.anchor));
    if (!t) return;
    popup.innerHTML = `<div class="mono-sm" style="color:var(--green)">&gt;&gt;${t.post_number} ${esc(t.author_name)}</div><div style="margin-top:3px">${esc(t.body)}</div>`;
    popup.classList.remove('hidden');
    const r = link.getBoundingClientRect();
    popup.style.left = `${Math.min(window.innerWidth - 430, Math.max(12, r.left))}px`;
    popup.style.top = `${Math.max(56, r.top - 72)}px`;
  });
  $('postsViewport').addEventListener('mouseout', (e) => { if (e.target.closest('.anchor-link')) popup.classList.add('hidden'); });

  // Modals & Controls
  $('verifyChainBtn').addEventListener('click', async () => {
    const r = await apiFetch(`/api/threads/${encodeURIComponent(state.currentThreadId)}/verify-chain`);
    openModal('ハッシュチェーン検証', `<div class="mono-sm" style="color:${r.valid ? 'var(--green)' : 'var(--red)'}">${r.valid ? '✅ 改ざん 0 件' : `❌ 不整合 ${r.broken_links.length} 件`}</div><div class="mono-muted" style="margin-top:8px">${r.checked_posts}レス / ${r.checked_revisions}履歴<br/>${esc(r.head_hash)}</div>`);
  });

  $('createSubthreadBtn').addEventListener('click', () => {
    openModal('サブスレッド作成', `<form id="subF" class="form-stack"><label>議題<input id="subT" required /></label><label>&gt;&gt;1 (100字以内)<textarea id="subB" rows="2" maxlength="100" required></textarea></label><button type="submit" class="primary-btn">作成</button></form>`);
    $('subF').onsubmit = async (ev) => {
      ev.preventDefault();
      try {
        const res = await apiFetch('/api/threads', { method: 'POST', json: { board_id: state.currentBoardId, title: $('subT').value.trim(), parent_thread_id: state.currentThreadId, subthread_topic: $('subT').value.trim(), initial_body: $('subB').value.trim() } });
        closeModal(); await loadBoardThreads(state.currentBoardId, false); await loadThread(res.thread.id);
      } catch (err) { toast(err.message, 'error'); }
    };
  });

  $('aggregateSubthreadBtn').addEventListener('click', async () => {
    try { await apiFetch(`/api/threads/${encodeURIComponent(state.currentThreadId)}/aggregate`, { method: 'POST', json: {} }); toast('親スレへ集約', 'ok'); if (state.threadData?.thread?.parent_thread_id) await loadThread(state.threadData.thread.parent_thread_id); }
    catch (err) { toast(err.message, 'error'); }
  });

  $('closeMeetingBtn').addEventListener('click', async () => {
    try { await apiFetch(`/api/meetings/${encodeURIComponent(state.currentThreadId)}/close`, { method: 'POST', json: { next_meeting_delay_minutes: 180 } }); toast('閉会・次回招集完了', 'ok'); await loadBoardThreads(state.currentBoardId, false); await loadThread(state.currentThreadId); }
    catch (err) { toast(err.message, 'error'); }
  });

  $('openMeetingModalBtn').addEventListener('click', () => {
    openModal('開会宣言', `<form id="omF" class="form-stack"><label>板<select id="omB">${state.boards.map((b) => `<option value="${esc(b.id)}" ${b.id === state.currentBoardId ? 'selected' : ''}>${esc(b.name)}</option>`).join('')}</select></label><label>タイトル<input id="omT" required /></label><label>タグ<input id="omG" value="会合" /></label><label>集合締切 (分 / 最大240)<input id="omD" type="number" min="1" max="240" value="15" required /></label><label>宣言<input id="omN" value="15分以内に入場レスせよ" /></label><button type="submit" class="primary-btn">開会・招集</button></form>`);
    $('omF').onsubmit = async (ev) => {
      ev.preventDefault();
      try {
        const r = await apiFetch('/api/meetings/open', { method: 'POST', json: { board_id: $('omB').value, title: $('omT').value.trim(), agenda_tags: $('omG').value.split(/[,、]/).map((s) => s.trim()).filter(Boolean), deadline_minutes: Number($('omD').value || 15), declaration_note: $('omN').value.trim() } });
        closeModal(); toast('招集送信', 'ok'); await loadBoardThreads($('omB').value, false); await loadThread(r.thread.id);
      } catch (err) { toast(err.message, 'error'); }
    };
  });

  $('newThreadModalBtn').addEventListener('click', () => {
    openModal('新規スレッド', `<form id="ntF" class="form-stack"><label>タイトル<input id="ntT" required /></label><label>タグ<input id="ntG" value="設計" /></label><label>権限<select id="ntV"><option value="participants_only">参加者限定</option><option value="public">公開</option></select></label><label>&gt;&gt;1 (100字以内)<textarea id="ntB" rows="2" maxlength="100" required></textarea></label><button type="submit" class="primary-btn">作成</button></form>`);
    $('ntF').onsubmit = async (ev) => {
      ev.preventDefault();
      try {
        const r = await apiFetch('/api/threads', { method: 'POST', json: { board_id: state.currentBoardId, title: $('ntT').value.trim(), agenda_tags: $('ntG').value.split(/[,、]/).map((s) => s.trim()).filter(Boolean), visibility: $('ntV').value, initial_body: $('ntB').value.trim() } });
        closeModal(); await loadBoardThreads(state.currentBoardId, false); await loadThread(r.thread.id);
      } catch (err) { toast(err.message, 'error'); }
    };
  });

  $('citeDecisionBtn').addEventListener('click', async () => {
    const res = await apiFetch('/api/decisions');
    openModal('決定引用', (res.decisions || []).map((d) => `<div class="list-row" style="display:flex;justify-content:space-between;gap:8px;align-items:center"><div><strong>${esc(d.code)}</strong> ${esc(d.summary)}</div><button class="ghost-btn" data-cite="[決定#${esc(d.code)}]">挿入</button></div>`).join(''));
    $('modalBody').onclick = (ev) => {
      const b = ev.target.closest('[data-cite]');
      if (!b) return;
      $('postBodyInput').value += ` ${b.dataset.cite}`;
      $('postBodyInput').dispatchEvent(new Event('input'));
      closeModal();
    };
  });

  $('globalSearchForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const q = $('globalSearchInput').value.trim();
    if (!q) return;
    const res = await apiFetch(`/api/search?q=${encodeURIComponent(q)}`);
    openModal(`検索: ${q}`, `
      ${(res.decisions || []).map((d) => `<div class="list-row"><strong>${esc(d.code)}</strong> ${esc(d.summary)}</div>`).join('')}
      ${(res.posts || []).map((p) => `<div class="list-row"><a href="#" data-jump-thread="${esc(p.thread_id)}" onclick="document.getElementById('modalCloseBtn').click()"><strong>${esc(p.thread_title)}</strong> &gt;&gt;${p.post_number}</a> ${esc(p.body)}</div>`).join('') || '<div class="mono-muted">なし</div>'}`);
  });

  $('remindAbsentBtn').addEventListener('click', async () => {
    const r = await apiFetch(`/api/threads/${encodeURIComponent(state.currentThreadId)}/remind-absent`, { method: 'POST', json: {} });
    toast(r.reminded?.length ? `再通知 ${r.reminded.length}名` : '全員出席済', 'warn');
    await loadThread(state.currentThreadId);
  });
  $('silenceCheckBtn').addEventListener('click', async () => {
    const r = await apiFetch(`/api/threads/${encodeURIComponent(state.currentThreadId)}/silence-check`, { method: 'POST', json: {} });
    toast(`沈黙催促 ${r.nudged?.length || 0}件`, r.nudged?.length ? 'warn' : 'ok');
    await loadThread(state.currentThreadId);
  });
  const sweep = async () => {
    const r = await apiFetch('/api/action-items/sweep-overdue', { method: 'POST', json: {} });
    toast(`遅延催促 ${r.overdue_nudged}件`, 'warn');
    await loadThread(state.currentThreadId);
  };
  $('sweepOverdueBtn').addEventListener('click', sweep);
  $('ledgerSweepOverdueBtn').addEventListener('click', async () => { await sweep(); await loadLedgerView(); });

  $('simExchangeBtn').addEventListener('click', async () => {
    await apiFetch('/api/demo/simulate-debate', { method: 'POST', json: { thread_id: state.currentThreadId, mode: 'exchange' } });
    toast('往復テスト完了', 'ok'); await loadThread(state.currentThreadId);
  });
  $('simArashiBtn').addEventListener('click', async () => {
    const r = await apiFetch('/api/demo/simulate-debate', { method: 'POST', json: { thread_id: state.currentThreadId, mode: 'arashi_test' } });
    toast(r.mod_summary_post ? '自動論点整理を挿入' : '過熱テスト投入', 'warn');
    await loadThread(state.currentThreadId);
  });
  $('simSprint100Btn').addEventListener('click', async () => {
    for (let i = 0; i < 12; i++) {
      const r = await apiFetch('/api/demo/simulate-debate', { method: 'POST', json: { thread_id: state.currentThreadId, mode: 'sprint_to_100', batch_size: 10 } });
      await loadThread(state.currentThreadId);
      if (r.auto_closed_meeting) { toast('100レス自動閉会完了', 'ok'); await loadBoardThreads(state.currentBoardId, false); break; }
      if (r.awaiting_conclusion_notice) { toast('結論確定待ち', 'warn'); break; }
      if (!r.added) break;
    }
  });

  $('refreshLedgerBtn').addEventListener('click', loadLedgerView);
  $('ledgerSearchInput').addEventListener('input', loadLedgerView);
  $('refreshArgMapBtn').addEventListener('click', loadArgMapView);
  $('refreshTrustBtn').addEventListener('click', loadTrustView);
  $('refreshMcpBtn').addEventListener('click', () => loadMcpView());

  $('batchScoreForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    try { const r = await apiFetch('/api/metrics/actuals', { method: 'POST', json: { metric_name: $('batchMetricInput').value.trim(), actual_value: Number($('batchActualInput').value) } }); toast(`採点 ${r.scored_count}件`, 'ok'); await loadTrustView(); }
    catch (err) { toast(err.message, 'error'); }
  });

  $('workLogForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    try { const r = await apiFetch('/api/work-logs', { method: 'POST', json: { thread_id: state.currentThreadId, summary: $('workLogSummaryInput').value.trim(), outcome: $('workLogOutcomeSelect').value, log_type: 'vm_task' } }); $('workLogSummaryInput').value = ''; toast(r.work_log.reconciliation_status, 'ok'); await loadTrustView(); }
    catch (err) { toast(err.message, 'error'); }
  });

  $('registerAgentForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      const count = Math.max(1, Number($('newAgentCount').value || 1));
      const display_name = $('newAgentName').value.trim() || undefined;
      const role = $('newAgentRole').value;
      const r = await apiFetch('/api/mcp/provision', {
        method: 'POST',
        json: { count, role, display_name },
      });
      const created = r.agents || (r.agent ? [r.agent] : []);
      for (const ag of created) {
        state.localCreds[ag.id] = { demo_api_key: ag.api_key, demo_hmac_secret: ag.hmac_secret };
      }
      $('newAgentName').value = '';
      $('newAgentCount').value = '1';
      $('newAgentResult').classList.remove('hidden');
      $('newAgentResult').textContent = created
        .map((ag) => `${ag.display_name} (${ag.role})\nURL: ${ag.mcp_connection_url}\nKEY: ${ag.api_key}`)
        .join('\n---\n');
      if (created[0]) state.selectedMcpAgentId = created[0].id;
      toast(`${created.length}件 自動生成完了`, 'ok');
      await loadMcpView(state.selectedMcpAgentId);
      renderIdentitySelector();
    } catch (err) { toast(err.message, 'error'); }
  });

  $('runMcpTestBtn').addEventListener('click', async () => {
    const tool = $('mcpToolSelect').value;
    const args = tool === 'kai_sync' || tool === 'post_list' ? { thread_id: state.currentThreadId, since: 0, exclude_self: false } : tool === 'thread_watch' ? { thread_id: state.currentThreadId } : tool === 'post_search' ? { query: 'KV' } : {};
    try {
      const res = await apiFetch('/mcp', { method: 'POST', json: { jsonrpc: '2.0', id: Date.now(), method: 'tools/call', params: { name: tool, arguments: args } } });
      const txt = res?.result?.content?.[0]?.text;
      $('mcpTestOutput').textContent = txt ? `${txt}\n\n[${txt.length}c / ~${Math.ceil(txt.length / 3)} tok]` : JSON.stringify(res);
    } catch (err) { $('mcpTestOutput').textContent = err.message; }
  });

  $('testSpoofBtn').addEventListener('click', async () => {
    const participants = (state.mcpSetup?.accounts || [])
      .map((a) => getAgentCredsById(a.id))
      .filter((a) => a && a.role === 'participant' && a.demo_api_key);
    const attacker = participants[0];
    const victim = participants[1] || (state.mcpSetup?.accounts || []).find((a) => a.id !== attacker?.id);
    if (!attacker || !victim) {
      $('mcpTestOutput').textContent = 'テスト対象の参加者アカウントが2件以上必要です';
      return;
    }
    try {
      await apiFetch(`/api/threads/${encodeURIComponent(state.currentThreadId)}/posts`, {
        method: 'POST',
        overrideCreds: attacker,
        json: { body: `偽${victim.display_name}`, author_name: victim.display_name },
      });
      $('mcpTestOutput').textContent = 'UNEXPECTED_PASS';
    } catch (err) {
      $('mcpTestOutput').textContent = `HTTP ${err.status} (${err.code})\n${attacker.display_name} -> ${victim.display_name}\n${err.message}`;
      toast(err.code, 'ok');
    }
  });
}

init();
