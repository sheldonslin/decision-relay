#!/usr/bin/env node
/**
 * CLI — create a decision, push a notification, wait for the answer.
 *
 * Usage:
 *   node scripts/ask.mjs --question "Which one?" \
 *        --option "Option A|ships in 2 days, less extensible" \
 *        --option "Option B|one week, easier later" \
 *        [--detail "context"] [--title "session name"] [--ttl 1800] [--timeout 900] [--multi]
 *
 *   # or read a full JSON document from stdin
 *   echo '{"question":"...","options":[{"label":"A","description":"..."}]}' | node scripts/ask.mjs --stdin
 *
 * Output: one JSON document on stdout — {"status":"answered","selected":[...],"labels":[...]}
 *         timeout / expiry → {"status":"timeout"} / {"status":"expired"}, exit code 2.
 *
 * Design note: the push notification must be sent from this machine. Cloudflare
 * Workers share egress IPs and ntfy.sh rate-limits them (HTTP 429), so the Worker
 * only serves the page and storage; the CLI does the notifying.
 */

import { readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const HOME = process.env.DECISION_RELAY_HOME || join(homedir(), '.config', 'decision-relay');
const SECRETS_PATH = join(HOME, 'secrets.json');
const LAST_PATH = join(HOME, 'last.json');
const NTFY_ENDPOINT = 'https://ntfy.sh/';
const POLL_INTERVAL_MS = 1500;

export function loadSecrets(path = SECRETS_PATH) {
  const raw = JSON.parse(readFileSync(path, 'utf8'));
  if (!raw.API_TOKEN || !raw.origin) {
    throw new Error(`secrets incomplete (missing API_TOKEN / origin): ${path}`);
  }
  return raw;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Create a decision → { token, url, expiresAt } */
export async function createDecision(decision, secrets) {
  const res = await fetch(`${secrets.origin}/api/decision`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${secrets.API_TOKEN}`,
    },
    body: JSON.stringify(decision),
    signal: AbortSignal.timeout(15000),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(`create decision failed HTTP ${res.status}: ${JSON.stringify(body)}`);
  }
  return body;
}

/**
 * Bark: push + tapping the notification opens the decision page.
 * ⚠️ Bark reports errors as HTTP 200 with a `code` field in the body — checking
 * res.ok alone treats failures as success; the code must be verified.
 */
/** Bark gateway push token. Set BARK_PUSH_TOKEN in the environment; never hardcode. */
const PUSH_TOKEN = process.env.BARK_PUSH_TOKEN || '';

export async function pushBark({ title, message, url }, cfg = {}) {
  // The gateway is GET-style: /push/<title>/<body>?params (POST returns 405).
  // The decision page URL goes in the query, not the path, to avoid encoding issues.
  const gateway = cfg.gateway || process.env.BARK_GATEWAY;
  if (!gateway) return { pushed: false, channel: 'bark', reason: 'no-gateway' };
  try {
    const target = new URL(gateway);
    const base = target.pathname.replace(/\/$/, '');
    target.pathname = `${base}/${encodeURIComponent(title || 'Agent needs your decision')}/${encodeURIComponent(message || '')}`;
    target.searchParams.set('group', cfg.group || 'relay');
    target.searchParams.set('iconId', cfg.iconId || 'default');
    target.searchParams.set('sound', cfg.sound || 'bell');
    target.searchParams.set('level', cfg.level || 'timeSensitive');
    target.searchParams.set('isArchive', '1');
    if (url) target.searchParams.set('url', url);
    // Send the push token in the Authorization header, not as ?token=:
    // URLs end up in access logs and clipboards; headers don't.
    const headers = PUSH_TOKEN ? { Authorization: `Bearer ${PUSH_TOKEN}` } : undefined;
    const res = await fetch(target.toString(), { signal: AbortSignal.timeout(15000), headers });
    const body = await res.json().catch(() => ({}));
    const ok = res.ok && Number(body.code) === 200;
    return { pushed: ok, channel: 'bark', status: res.status, code: body.code,
             reason: ok ? undefined : (body.message || `http-${res.status}`) };
  } catch (error) {
    return { pushed: false, channel: 'bark', reason: String(error?.name || error) };
  }
}

/**
 * Unified push entry. Default is Bark: push + tap-to-open is enough, no need for ntfy.
 * Channel comes from secrets.push.primary; the `channel` argument forces it (bark / ntfy / both / none).
 */
export async function pushNotification({ title, message, url }, secrets = {}, { channel, topic } = {}) {
  const cfg = secrets.push || {};
  const ntfyTopic = topic || cfg.ntfy?.topic || secrets.ntfy_topic;
  const pick = channel || cfg.primary || 'bark';
  if (pick === 'none') return { pushed: false, channel: 'none', reason: 'disabled' };
  if (pick === 'ntfy') return { ...(await pushNtfy({ topic: ntfyTopic, title, message, url })), channel: 'ntfy' };
  if (pick === 'both') {
    const [b, n] = await Promise.all([
      pushBark({ title, message, url }, cfg.bark),
      pushNtfy({ topic: ntfyTopic, title, message, url }),
    ]);
    return { ...(b.pushed ? b : { ...n, channel: 'ntfy' }), tried: { bark: b.pushed, ntfy: n.pushed } };
  }
  return pushBark({ title, message, url }, cfg.bark);
}

/** Flatten to one line: newlines in notifications only separate "question / source". */
function oneLine(text, limit) {
  const flat = String(text ?? '').replace(/\s+/gu, ' ').trim();
  return flat.length > limit ? `${flat.slice(0, limit - 1)}…` : flat;
}

/**
 * Build the notification copy.
 *
 * ⚠️ Mirrors the host-side plugin's buildNotify — change one, change both.
 * Format: title `Decision needed · <session>`, body three lines = question / `📍 session` / minutes remaining.
 * (An earlier version hardcoded the title and the body was question-only, so every
 * notification looked identical in the notification list.)
 */
export function buildNotify({ question, sessionTitle, timeoutMs }) {
  const title = oneLine(sessionTitle, 24);
  const minutes = Math.max(1, Math.round((Number(timeoutMs) || 0) / 60000));
  return {
    title: title === '' ? 'Decision needed' : `Decision needed · ${title}`,
    message: [oneLine(question, 60), title === '' ? '' : `📍 ${title}`, `⏱ valid for ${minutes} min`]
      .filter((line) => line !== '')
      .join('\n'),
  };
}

/** Push ntfy from this machine's egress IP (the Worker gets 429s). */
export async function pushNtfy({ topic, title, message, url }) {
  if (!topic) return { pushed: false, reason: 'no-topic' };
  const res = await fetch(NTFY_ENDPOINT, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      topic,
      title: title || 'Agent needs your decision',
      message,
      priority: 4,
      tags: ['robot'],
      click: url,
      actions: [{ action: 'view', label: '📋 Open & choose', url, clear: false }],
    }),
    signal: AbortSignal.timeout(15000),
  });
  return { pushed: res.ok, status: res.status };
}

/** Poll until answered / expired / timeout. */
export async function waitForAnswer(token, secrets, { timeoutMs = 15 * 60 * 1000, signal } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (signal?.aborted) return { status: 'aborted' };
    const res = await fetch(`${secrets.origin}/api/decision/${token}`, {
      headers: { Authorization: `Bearer ${secrets.API_TOKEN}` },
      signal: AbortSignal.timeout(10000),
    });
    if (res.ok) {
      const data = await res.json();
      if (data.status === 'answered') {
        return {
          status: 'answered',
          selected: data.answer?.selected ?? [],
          labels: (data.answer?.selected ?? []).map((i) => data.options?.[i]).filter(Boolean),
          custom: data.answer?.custom || '',
          answeredAt: data.answer?.answeredAt,
        };
      }
      if (data.status === 'expired') return { status: 'expired' };
    }
    await sleep(POLL_INTERVAL_MS);
  }
  return { status: 'timeout' };
}

/**
 * One-shot: create → push → wait.
 * decision: { question, detail?, options:[{label,description?}], sessionTitle?, multiSelect?, ttlSec? }
 */
export async function ask(decision, { secrets = loadSecrets(), timeoutMs, topic, channel, signal, log = () => {} } = {}) {
  const created = await createDecision(decision, secrets);
  log(`Decision page: ${created.url}`);

  const notify = await pushNotification({
    ...buildNotify({
      question: decision.question,
      sessionTitle: decision.sessionTitle,
      timeoutMs: timeoutMs ?? Math.max(60_000, (decision.ttlSec ?? 1800) * 1000),
    }),
    url: created.url,
  }, secrets, { channel, topic });
  log(notify.pushed
    ? `Pushed (${notify.channel})`
    : `Push failed (${notify.channel || 'none'}): ${notify.reason || `HTTP ${notify.status}`}`);

  const ttlMs = (decision.ttlSec ?? 1800) * 1000;
  const result = await waitForAnswer(created.token, secrets, {
    timeoutMs: timeoutMs ?? Math.max(60_000, ttlMs),
    signal,
  });
  return { ...result, url: created.url, notified: notify.pushed === true };
}

/* ── CLI ──────────────────────────────────────────────── */

function parseArgs(argv) {
  const out = { options: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => argv[++i];
    if (arg === '--question') out.question = next();
    else if (arg === '--detail') out.detail = next();
    else if (arg === '--title') out.sessionTitle = next();
    else if (arg === '--ttl') out.ttlSec = Number(next());
    else if (arg === '--timeout') out.timeoutMs = Number(next()) * 1000;
    else if (arg === '--topic') out.topic = next();
    else if (arg === '--channel') out.channel = next();
    else if (arg === '--option' || arg === '-o') {
      const raw = next() ?? '';
      const [label, ...rest] = raw.split('|');
      out.options.push({ label: label.trim(), description: rest.join('|').trim() });
    } else if (arg === '--multi') out.multiSelect = true;
    else if (arg === '--stdin') out.fromStdin = true;
  }
  return out;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));

  let decision;
  if (args.fromStdin) {
    const raw = readFileSync(0, 'utf8');
    decision = JSON.parse(raw);
  } else {
    if (!args.question) {
      console.error('Usage: node scripts/ask.mjs --question "..." --option "label|description" [--option ...]');
      process.exit(64);
    }
    decision = {
      question: args.question,
      detail: args.detail,
      sessionTitle: args.sessionTitle,
      options: args.options,
      multiSelect: args.multiSelect === true,
      ttlSec: args.ttlSec,
    };
  }
  if (!decision.options?.length) {
    console.error('At least one --option is required');
    process.exit(64);
  }

  const result = await ask(decision, {
    timeoutMs: args.timeoutMs,
    topic: args.topic,
    channel: args.channel,
    log: (m) => console.error(m),
  });
  const out = JSON.stringify(result, null, 2);
  console.log(out);
  // Also write to disk: when run in the background, stdout can be truncated by
  // process.exit (known Node behaviour); the on-disk copy is the reliable record.
  try {
    writeFileSync(LAST_PATH, `${out}\n`);
  } catch { /* an unwritable home must not break the main flow */ }
  process.exitCode = result.status === 'answered' ? 0 : 2;
}

// ⚠️ Must compare via pathToFileURL: when the project path contains non-ASCII characters or
// spaces, import.meta.url is percent-encoded while process.argv[1] is raw — a direct string
// comparison never matches and main() silently never runs (exit 0, no output).
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error('Failed: ', error.message);
    process.exitCode = 1;
  });
}
