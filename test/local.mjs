/**
 * Local logic tests — runs the real Worker fetch against an in-memory KV.
 * No cloud resources, no network. Run: node test/local.mjs
 */

import worker from '../src/index.js';

const API_TOKEN = 'test-token-please-ignore';
const ORIGIN = 'https://relay.example.test';

function makeEnv() {
  const store = new Map();
  return {
    store,
    env: {
      DECISIONS: {
        async get(key) { return store.has(key) ? store.get(key) : null; },
        async put(key, value) { store.set(key, value); },
        async delete(key) { store.delete(key); },
      },
      API_TOKEN,
      NTFY_TOPIC: '',          // no outbound notifications in local tests
      APP_ORIGIN: ORIGIN,
    },
  };
}

let passed = 0;
const failures = [];

function check(name, condition, detail = '') {
  if (condition) { passed += 1; return; }
  failures.push(`${name}${detail ? ` — ${detail}` : ''}`);
}

async function call(env, method, path, { body, form, auth, headers = {} } = {}) {
  const h = { ...headers };
  if (auth) h.Authorization = `Bearer ${auth}`;
  let payload;
  if (form) {
    h['Content-Type'] = 'application/x-www-form-urlencoded';
    // Array values must expand to repeated fields (URLSearchParams would collapse an array to "0,2")
    const entries = [];
    for (const [k, v] of Object.entries(form)) {
      if (Array.isArray(v)) for (const item of v) entries.push([k, String(item)]);
      else entries.push([k, String(v)]);
    }
    payload = new URLSearchParams(entries).toString();
  } else if (body !== undefined) {
    h['Content-Type'] = 'application/json';
    payload = JSON.stringify(body);
  }
  const req = new Request(`${ORIGIN}${path}`, { method, headers: h, body: payload });
  const res = await worker.fetch(req, env);
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* html */ }
  return { status: res.status, text, json, contentType: res.headers.get('Content-Type') || '' };
}

const SAMPLE = {
  sessionTitle: 'Mobile approval channel',
  question: 'How should we build this?',
  detail: 'A session on your computer needs your decision.',
  options: [
    { label: 'Option A · Notification only', description: 'Hooks + ntfy, about half a day.' },
    { label: 'Option B · Notification + decision page', description: 'Add a minimal page so you can see every option before choosing.' },
    { label: 'Option C · Add a quick approve/reject path', description: 'No page needed for binary choices.' },
  ],
  ttlSec: 600,
};

/* ── 1. Basic endpoints ─────────────────────────────── */
{
  const { env } = makeEnv();
  const health = await call(env, 'GET', '/healthz');
  check('healthz 200', health.status === 200 && health.json?.ok === true);

  const config = await call(env, 'GET', '/config.json');
  check('config.json exposes identity', config.status === 200 && config.json?.name === 'decision-relay');

  const root = await call(env, 'GET', '/');
  check('root path 404', root.status === 404);
}

/* ── 2. Create: auth & validation ────────────────────── */
{
  const { env } = makeEnv();
  const noAuth = await call(env, 'POST', '/api/decision', { body: SAMPLE });
  check('create without auth → 401', noAuth.status === 401, `got ${noAuth.status}`);

  const badAuth = await call(env, 'POST', '/api/decision', { body: SAMPLE, auth: 'wrong' });
  check('wrong token → 401', badAuth.status === 401);

  const noQuestion = await call(env, 'POST', '/api/decision', { auth: API_TOKEN, body: { options: SAMPLE.options } });
  check('missing question → 422', noQuestion.status === 422 && noQuestion.json?.details?.some((d) => d.includes('question')));

  const noOptions = await call(env, 'POST', '/api/decision', { auth: API_TOKEN, body: { question: 'x', options: [] } });
  check('0 options → 422', noOptions.status === 422);

  const tooMany = await call(env, 'POST', '/api/decision', {
    auth: API_TOKEN,
    body: { question: 'x', options: Array.from({ length: 9 }, (_, i) => ({ label: `o${i}` })) },
  });
  check('9 options → 422', tooMany.status === 422);

  const badTtl = await call(env, 'POST', '/api/decision', { auth: API_TOKEN, body: { ...SAMPLE, ttlSec: 10 } });
  check('ttlSec out of range → 422', badTtl.status === 422);
}

/* ── 3. Page rendering ──────────────────────────────── */
let token;
{
  const { env } = makeEnv();
  const created = await call(env, 'POST', '/api/decision', { auth: API_TOKEN, body: SAMPLE });
  check('create succeeds 201', created.status === 201, `got ${created.status}`);
  token = created.json?.token;
  check('returns 48-hex token', typeof token === 'string' && /^[a-f0-9]{48}$/.test(token));
  check('returns page URL', created.json?.url === `${ORIGIN}/d/${token}`);

  const page = await call(env, 'GET', `/d/${token}`);
  check('decision page 200', page.status === 200);
  check('page contains question', page.text.includes('How should we build this?'));
  check('page contains detail', page.text.includes('A session on your computer needs your decision'));
  check('page contains all three option labels', SAMPLE.options.every((o) => page.text.includes(o.label)));
  check('page contains option description', page.text.includes('Add a minimal page so you can see every option before choosing.'));
  check('page uses native radio', page.text.includes('type="radio"') && page.text.includes('name="pick"'));
  check('page has no client-side JS', !/<script/i.test(page.text));
  check('page is noindex', page.text.includes('noindex'));
  check('page shows session title', page.text.includes('Mobile approval channel'));

  const missing = await call(env, 'GET', '/d/deadbeefdeadbeefdeadbeef');
  check('unknown token → 404', missing.status === 404);

  const badShape = await call(env, 'GET', '/d/not-a-token');
  check('malformed token → 404', badShape.status === 404 && !badShape.text.includes('How should we build'));
}

/* ── 4. Submit & read back ──────────────────────────── */
{
  const { env } = makeEnv();
  const created = await call(env, 'POST', '/api/decision', { auth: API_TOKEN, body: SAMPLE });
  const t = created.json.token;

  const noPick = await call(env, 'POST', `/d/${t}`, { form: {} });
  check('empty submit → 400', noPick.status === 400);
  check('empty submit does not consume the decision', (await call(env, 'GET', `/api/decision/${t}`, { auth: API_TOKEN })).json?.status === 'pending');

  const submitted = await call(env, 'POST', `/d/${t}`, { form: { pick: '1' } });
  check('submit succeeds 200', submitted.status === 200);
  check('result page echoes the chosen option', submitted.text.includes('Option B · Notification + decision page'));
  check('result page says Submitted', submitted.text.includes('Submitted'));

  const again = await call(env, 'POST', `/d/${t}`, { form: { pick: '0' } });
  check('duplicate submit → 409', again.status === 409);
  check('duplicate submit shows already-handled page', again.text.includes('already handled'));

  const read = await call(env, 'GET', `/api/decision/${t}`, { auth: API_TOKEN });
  check('read back status=answered', read.json?.status === 'answered');
  check('read back answer.selected=[1]', JSON.stringify(read.json?.answer?.selected) === '[1]');
  check('read back answer.via=web', read.json?.answer?.via === 'web');
  check('read back leaks nothing but the token', !JSON.stringify(read.json).includes(API_TOKEN));

  const readNoAuth = await call(env, 'GET', `/api/decision/${t}`);
  check('read back requires auth → 401', readNoAuth.status === 401);
}

/* Free-text regression: real Worker handler + in-memory KV, no notifications. */
for (const withPick of [false, true]) {
  const { env } = makeEnv();
  const created = await call(env, 'POST', '/api/decision', { auth: API_TOKEN, body: { ...SAMPLE, notify: false } });
  const path = `/d/${created.json.token}`;
  const page = await call(env, 'GET', path);
  check('free-text box visible with length limit', /<textarea[^>]*name="custom"[^>]*maxlength="200"/.test(page.text));
  check('submit gating includes free text', page.text.includes('.selfwrite:not(:placeholder-shown)'));
  const custom = 'None of these, my own take <script>test</script>';
  const sent = await call(env, 'POST', path, { form: { ...(withPick ? { pick: '1' } : {}), custom } });
  check('free text (with or without a pick) can submit', sent.status === 200);
  check('free text is echoed and escaped', sent.text.includes('&lt;script&gt;test&lt;/script&gt;'));
  if (withPick) check('option echoed alongside free text', sent.text.includes(SAMPLE.options[1].label));
  const state = await call(env, 'GET', `/api/decision/${created.json.token}`, { auth: API_TOKEN });
  check('free text stored verbatim', state.json?.answer?.custom === custom);
  check('pick and free text stored independently', JSON.stringify(state.json?.answer?.selected) === (withPick ? '[1]' : '[]'));
}
{
  const { env } = makeEnv();
  const created = await call(env, 'POST', '/api/decision', { auth: API_TOKEN, body: { ...SAMPLE, notify: false } });
  const token = created.json.token;
  const sent = await call(env, 'POST', `/d/${token}`, { form: { custom: '   ' } });
  check('whitespace-only cannot consume the decision', sent.status === 400);
  const state = await call(env, 'GET', `/api/decision/${token}`, { auth: API_TOKEN });
  check('still pending after blank submit', state.json?.status === 'pending');
}

/* ── 5. Expiry ──────────────────────────────────────── */
{
  const { store, env } = makeEnv();
  const created = await call(env, 'POST', '/api/decision', { auth: API_TOKEN, body: SAMPLE });
  const t = created.json.token;
  const key = `decision:${t}`;
  const rec = JSON.parse(store.get(key));
  rec.expiresAt = Date.now() - 1000;
  store.set(key, JSON.stringify(rec));

  const page = await call(env, 'GET', `/d/${t}`);
  check('expired page 410', page.status === 410);
  check('expired page copy', page.text.includes('already handled'));

  const late = await call(env, 'POST', `/d/${t}`, { form: { pick: '0' } });
  check('submit after expiry → 409', late.status === 409);
}

/* ── 6. Multi-select ────────────────────────────────── */
{
  const { env } = makeEnv();
  const created = await call(env, 'POST', '/api/decision', {
    auth: API_TOKEN, body: { ...SAMPLE, multiSelect: true },
  });
  const t = created.json.token;
  const page = await call(env, 'GET', `/d/${t}`);
  check('multi-select uses checkbox', page.text.includes('type="checkbox"'));

  const submitted = await call(env, 'POST', `/d/${t}`, { form: { pick: ['0', '2'] } });
  check('multi-select submits', submitted.status === 200);
  check('multi-select echoes both', submitted.text.includes('Option A · Notification only') && submitted.text.includes('Option C · Add a quick approve/reject path'));
}

/* ── 7. Single-select keeps one / escaping ───────────── */
{
  const { env } = makeEnv();
  const created = await call(env, 'POST', '/api/decision', {
    auth: API_TOKEN, body: { ...SAMPLE, multiSelect: false },
  });
  const t = created.json.token;
  await call(env, 'POST', `/d/${t}`, { form: { pick: ['0', '2'] } });
  const read = await call(env, 'GET', `/api/decision/${t}`, { auth: API_TOKEN });
  check('single-select keeps only the first pick', JSON.stringify(read.json?.answer?.selected) === '[0]');
}

{
  const { env } = makeEnv();
  const created = await call(env, 'POST', '/api/decision', {
    auth: API_TOKEN,
    body: {
      question: '<script>alert(1)</script> Which one?',
      options: [{ label: '<img src=x onerror=alert(1)>', description: 'Has "quotes" and & ampersand' }],
    },
  });
  const t = created.json.token;
  const page = await call(env, 'GET', `/d/${t}`);
  check('question is escaped', !page.text.includes('<script>alert(1)</script>') && page.text.includes('&lt;script&gt;'));
  check('option is escaped', !page.text.includes('onerror=alert(1)>') && page.text.includes('&lt;img'));
  check('quotes and ampersand are escaped', page.text.includes('&quot;quotes&quot;') && page.text.includes('&amp;'));
}

/* ── 8. Out-of-range picks are filtered ─────────────── */
{
  const { env } = makeEnv();
  const created = await call(env, 'POST', '/api/decision', { auth: API_TOKEN, body: SAMPLE });
  const t = created.json.token;
  const bad = await call(env, 'POST', `/d/${t}`, { form: { pick: ['99', '-1', 'abc'] } });
  check('out-of-range picks filtered → 400', bad.status === 400);
}

/* ── 9. /decide prefix routing (mounted under a path prefix) ── */
{
  const { env } = makeEnv();
  const health = await call(env, 'GET', '/decide/healthz');
  check('healthz 200 under prefix', health.status === 200 && health.json?.ok === true);

  const config = await call(env, 'GET', '/decide/config.json');
  check('config.json 200 under prefix', config.status === 200 && config.json?.name === 'decision-relay');

  const bare = await call(env, 'GET', '/decide');
  check('bare /decide equals /', bare.status === 404 && bare.text.includes('Nothing here'));

  const created = await call(env, 'POST', '/decide/api/decision', { auth: API_TOKEN, body: SAMPLE });
  check('create under prefix 201', created.status === 201 && !!created.json?.token);
  const t = created.json.token;

  const read = await call(env, 'GET', `/decide/api/decision/${t}`, { auth: API_TOKEN });
  check('read under prefix', read.status === 200 && read.json?.status === 'pending');

  const page = await call(env, 'GET', `/decide/d/${t}`);
  check('page 200 under prefix', page.status === 200 && page.contentType.includes('text/html'));

  const submit = await call(env, 'POST', `/decide/d/${t}`, { form: { pick: ['1'] } });
  check('submit under prefix', submit.status === 200 && submit.text.includes('Submitted') === true);

  const after = await call(env, 'GET', `/decide/api/decision/${t}`, { auth: API_TOKEN });
  check('answer readable under prefix', after.json?.status === 'answered' && after.json?.answer?.selected?.[0] === 1);

  const noFalseStrip = await call(env, 'GET', '/decider/healthz');
  check('/decider is not falsely stripped', noFalseStrip.status === 404);
}

/* ── Result ─────────────────────────────────────────── */
console.log(`\n${passed} passed, ${failures.length} failed`);
if (failures.length) {
  console.log('\nFailures:');
  for (const f of failures) console.log(`  ✗ ${f}`);
  process.exit(1);
}
console.log('✅ all passed');
