/**
 * decision-relay — Worker entry
 *
 * Human-in-the-loop approvals for AI agents. A CLI creates a decision, the user
 * answers on a server-rendered page (zero client-side JS), and the CLI reads the
 * answer back. Decisions live in KV under a one-time token (default TTL 6h).
 */

import { renderAsk, renderDone, renderExpired, renderError } from './page.js';

const PREFIX = 'decision:';
const DEFAULT_TTL_SEC = 6 * 3600;
const MAX_TTL_SEC = 24 * 3600;
const TOKEN_RE = /^[a-f0-9]{16,64}$/;

/* ── Helpers ──────────────────────────────────────────── */

const json = (body, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
});

const html = (body, status = 200) => new Response(body, {
  status,
  headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' },
});

function randomToken(bytes = 24) {
  const buf = new Uint8Array(bytes);
  crypto.getRandomValues(buf);
  return Array.from(buf, (b) => b.toString(16).padStart(2, '0')).join('');
}

/** Constant-time compare so token content doesn't leak through response timing. */
function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

function authorized(request, env) {
  const header = request.headers.get('Authorization') || '';
  const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
  return Boolean(env.API_TOKEN) && safeEqual(token, env.API_TOKEN);
}

const loadDecision = async (env, token) => {
  const raw = await env.DECISIONS.get(PREFIX + token);
  if (!raw) return null;
  try { return JSON.parse(raw); } catch { return null; }
};

const saveDecision = async (env, record) => {
  const ttl = Math.max(60, Math.floor((record.expiresAt - Date.now()) / 1000));
  await env.DECISIONS.put(PREFIX + record.token, JSON.stringify(record), { expirationTtl: ttl });
};

/* ── ntfy push (optional) ─────────────────────────────── */

async function pushNtfy(env, record, pageUrl) {
  if (!env.NTFY_TOPIC) return { pushed: false, reason: 'no-topic' };
  const payload = {
    topic: env.NTFY_TOPIC,
    title: record.notifyTitle || 'Agent needs your decision',
    message: record.question,
    priority: 4,
    tags: ['robot'],
    click: pageUrl,
    actions: [{ action: 'view', label: '📋 Open & choose', url: pageUrl, clear: false }],
  };
  try {
    const res = await fetch('https://ntfy.sh/', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(8000),
    });
    return { pushed: res.ok, status: res.status };
  } catch (error) {
    return { pushed: false, reason: String(error?.name || error) };
  }
}

/* ── Request validation ───────────────────────────────── */

function validateCreate(body) {
  const errors = [];
  const question = typeof body.question === 'string' ? body.question.trim() : '';
  if (!question) errors.push('question is required');
  if (question.length > 400) errors.push('question too long (>400)');

  const rawOptions = Array.isArray(body.options) ? body.options : [];
  if (rawOptions.length < 1 || rawOptions.length > 8) errors.push('options must have 1–8 items');
  const options = [];
  for (const [i, opt] of rawOptions.entries()) {
    const label = typeof opt?.label === 'string' ? opt.label.trim() : '';
    if (!label) { errors.push(`options[${i}].label is required`); continue; }
    if (label.length > 120) errors.push(`options[${i}].label too long (>120)`);
    const description = typeof opt?.description === 'string' ? opt.description.trim() : '';
    if (description.length > 500) errors.push(`options[${i}].description too long (>500)`);
    options.push({ label, description });
  }

  const detail = typeof body.detail === 'string' ? body.detail.trim() : '';
  if (detail.length > 1200) errors.push('detail too long (>1200)');

  const sessionTitle = typeof body.sessionTitle === 'string' ? body.sessionTitle.trim() : '';
  if (sessionTitle.length > 120) errors.push('sessionTitle too long (>120)');

  const ttl = Number.isFinite(body.ttlSec) ? Math.floor(body.ttlSec) : DEFAULT_TTL_SEC;
  if (ttl < 60 || ttl > MAX_TTL_SEC) errors.push(`ttlSec must be between 60 and ${MAX_TTL_SEC}`);

  return {
    errors,
    value: {
      question, options, detail, sessionTitle,
      multiSelect: body.multiSelect === true,
      ttlSec: ttl,
      notifyTitle: typeof body.notifyTitle === 'string' ? body.notifyTitle.trim().slice(0, 60) : '',
      // Off by default: ntfy.sh rate-limits Cloudflare's shared egress IPs (observed 429).
      // The CLI sends the push from its own IP; the Worker only serves the page and storage.
      notify: body.notify === true,
    },
  };
}

/* ── Route handlers ───────────────────────────────────── */

async function handleCreate(request, env) {
  if (!authorized(request, env)) return json({ error: 'unauthorized' }, 401);

  let body;
  try { body = await request.json(); } catch { return json({ error: 'invalid-json' }, 400); }

  const { errors, value } = validateCreate(body || {});
  if (errors.length) return json({ error: 'invalid-request', details: errors }, 422);

  const now = Date.now();
  const record = {
    token: randomToken(),
    question: value.question,
    detail: value.detail,
    options: value.options,
    multiSelect: value.multiSelect,
    sessionTitle: value.sessionTitle,
    notifyTitle: value.notifyTitle,
    createdAt: now,
    expiresAt: now + value.ttlSec * 1000,
    status: 'pending',
    answer: null,
  };
  await saveDecision(env, record);

  const origin = env.APP_ORIGIN || new URL(request.url).origin;
  const pageUrl = `${origin.replace(/\/$/, '')}/d/${record.token}`;

  const notify = value.notify ? await pushNtfy(env, record, pageUrl) : { pushed: false, reason: 'disabled' };

  return json({
    token: record.token,
    url: pageUrl,
    expiresAt: record.expiresAt,
    notified: notify.pushed === true,
    ...(notify.pushed ? {} : { notifyDetail: notify.reason || `http-${notify.status}` }),
  }, 201);
}

async function handleRead(env, token) {
  const record = await loadDecision(env, token);
  if (!record) return json({ error: 'not-found' }, 404);
  const expired = record.status === 'pending' && Date.now() > record.expiresAt;
  return json({
    token: record.token,
    status: expired ? 'expired' : record.status,
    question: record.question,
    options: record.options.map((o) => o.label),
    answer: record.answer,
    createdAt: record.createdAt,
    expiresAt: record.expiresAt,
  });
}

async function handlePageGet(env, token) {
  const record = await loadDecision(env, token);
  if (!record) return html(renderError('Link not found', 'This link may have expired or been cleaned up.'), 404);
  if (record.status === 'answered') return html(renderDone(record));
  if (Date.now() > record.expiresAt) {
    record.status = 'expired';
    return html(renderExpired(record), 410);
  }
  return html(renderAsk(record));
}

async function handlePagePost(request, env, token) {
  const record = await loadDecision(env, token);
  if (!record) return html(renderError('Link not found', 'This link may have expired or been cleaned up.'), 404);

  // Check expiry before status; duplicate submits and timeouts both land on the same "already handled" page.
  if (record.status !== 'pending' || Date.now() > record.expiresAt) {
    if (record.status === 'pending') record.status = 'expired';
    return html(renderExpired(record), 409);
  }

  let form;
  try { form = await request.formData(); } catch { form = null; }
  const picks = (form?.getAll('pick') || [])
    .map((v) => Number.parseInt(String(v), 10))
    .filter((n) => Number.isInteger(n) && n >= 0 && n < record.options.length);
  const selected = [...new Set(picks)].sort((a, b) => a - b);
  const custom = String(form?.get('custom') || '').trim().slice(0, 200);

  if (selected.length === 0 && !custom) {
    // Empty submit: re-render the form, don't consume the decision.
    return html(renderAsk({ ...record, submitError: true }), 400);
  }
  if (!record.multiSelect && selected.length > 1) selected.length = 1;

  record.status = 'answered';
  record.answer = { selected, custom, answeredAt: Date.now(), via: 'web' };
  await saveDecision(env, record);

  return html(renderDone(record));
}

/* ── Entry ────────────────────────────────────────────── */

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    // Mounted both at a root domain and under a path prefix (/decide/*).
    // Strip the prefix and route identically; APP_ORIGIN decides which link form is returned.
    let pathname = url.pathname;
    if (pathname === '/decide') pathname = '/';
    else if (pathname.startsWith('/decide/')) pathname = pathname.slice('/decide'.length);
    const method = request.method;

    if (pathname === '/healthz') return json({ ok: true, ts: Date.now() });

    if (pathname === '/config.json') {
      return json({
        name: 'decision-relay',
        version: '1.0.0',
        description: 'Human-in-the-loop decisions for AI agents: push a question to the user\'s phone, read the answer back',
        auth: { create: 'Bearer API_TOKEN', read: 'Bearer API_TOKEN', page: 'one-time token in URL' },
        endpoints: {
          create: 'POST /api/decision',
          read: 'GET /api/decision/:token',
          page: 'GET|POST /d/:token',
          health: 'GET /healthz',
        },
      });
    }

    if (pathname === '/api/decision' && method === 'POST') return handleCreate(request, env);

    const apiMatch = pathname.match(/^\/api\/decision\/([a-f0-9]{16,64})$/);
    if (apiMatch) {
      if (!authorized(request, env)) return json({ error: 'unauthorized' }, 401);
      if (method !== 'GET') return json({ error: 'method-not-allowed' }, 405);
      return handleRead(env, apiMatch[1]);
    }

    const pageMatch = pathname.match(/^\/d\/([a-f0-9]{16,64})$/);
    if (pageMatch && TOKEN_RE.test(pageMatch[1])) {
      if (method === 'GET') return handlePageGet(env, pageMatch[1]);
      if (method === 'POST') return handlePagePost(request, env, pageMatch[1]);
      return html(renderError('Method not allowed', 'This link only supports opening and submitting.'), 405);
    }

    if (pathname === '/') {
      return html(renderError('Nothing here', 'This is the decision-relay backend. Page links are delivered with the notification.'), 404);
    }

    return html(renderError('404', 'This address does not exist.'), 404);
  },
};
