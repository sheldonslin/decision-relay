# decision-relay

**Human-in-the-loop approvals for AI agents.** When a local agent hits a decision point, a CLI pushes the question to your phone. You answer on a server-rendered page with zero client-side JS. The CLI polls and hands the answer back to the agent.

[![CI](https://github.com/sheldonslin/decision-relay/actions/workflows/ci.yml/badge.svg)](https://github.com/sheldonslin/decision-relay/actions/workflows/ci.yml)

![Decision page on a phone, before and after submit](docs/decision-page.png)

## Why

Agents stall when they need a human. Chat UIs are heavy on mobile. This is the lightest loop that works: one Cloudflare Worker, one KV namespace, one Node script, no dependencies.

```
CLI on your machine                         Worker + KV                    your phone
──────────────────                          ───────────                    ──────────
POST /api/decision  ─────────────────────▶  store decision (one-time token)
push notification ──────────────────────────────────────────────────────▶  tap
                                            ◀──────────────────────────── GET /d/<token>
                                            ◀──────────────────────────── POST /d/<token>
GET /api/decision/<token>  ◀──────────────  status: answered
agent continues
```

## What's in here

| Piece | File | Notes |
|---|---|---|
| Worker (API + page) | `src/index.js` | ~270 lines, no frameworks |
| Page renderer | `src/page.js` | Server-rendered HTML, zero JS, native form submit |
| CLI | `scripts/ask.mjs` | create → push → poll → JSON on stdout |
| Tests | `test/local.mjs` | 70 assertions, in-memory KV, no network, < 1 s |

**Engineering details worth a look**

- **Validation** — every field is type-checked, trimmed and length-bounded; bad input returns `422` with a per-field error list, not a generic `400`.
- **Auth** — Bearer token compared in constant time; the page itself is authorised by a 48-hex one-time token in the URL.
- **Edge cases covered by tests** — empty submit doesn't consume the decision (`400`, still `pending`); duplicate submit → `409` with the same "already handled" page as a timeout; out-of-range and non-numeric picks are filtered; single-select with multiple picks keeps only the first; expiry → `410`; `/decider` is not mistaken for the `/decide` prefix.
- **XSS** — every interpolated string goes through one `escapeHtml`; there is a test that posts `<script>` and `<img onerror>` and asserts the escaped output.
- **Zero-JS UI** — the submit button is gated with CSS `:has()` / `:placeholder-shown`, so there is no "JS didn't load, button does nothing" failure mode on a phone.
- **Path-prefix mounting** — the same Worker serves a root domain and `/decide/*`; the prefix is stripped before routing and there is a test for the near-miss case.

## Quick start

```bash
git clone https://github.com/sheldonslin/decision-relay
cd decision-relay
npm test            # → 70 passed, 0 failed
```

No `npm install` needed — zero runtime dependencies.

### Deploy

```bash
npx wrangler kv namespace create DECISIONS     # paste the id into wrangler.jsonc
npx wrangler secret put API_TOKEN              # any long random string
npx wrangler deploy
```

### Use the CLI

```bash
mkdir -p ~/.config/decision-relay
cat > ~/.config/decision-relay/secrets.json <<'EOF'
{ "API_TOKEN": "<the secret you set>", "origin": "https://your-worker.example.com" }
EOF

node scripts/ask.mjs \
  --title "Nightly deploy" \
  --question "Deploy to production now or wait for morning?" \
  --option "Deploy now|Fixes the outage; riskier" \
  --option "Wait|Safer; outage continues" \
  --detail "All tests green. 2 of 3 reviewers approved." \
  --timeout 900
```

Output is one JSON document on stdout:

```json
{ "status": "answered", "selected": [0], "labels": ["Deploy now"], "custom": "", "url": "https://…/d/…", "notified": true }
```

Exit code `0` when answered, `2` on timeout / expiry, `64` on usage error. Or pipe a full JSON document via `--stdin`.

## API

| Method | Path | Auth | Purpose |
|---|---|---|---|
| `POST` | `/api/decision` | Bearer | Create a decision → `{ token, url, expiresAt }` |
| `GET` | `/api/decision/:token` | Bearer | Read status / answer |
| `GET` | `/d/:token` | one-time token | Render the page |
| `POST` | `/d/:token` | one-time token | Submit the answer (form fields `pick[]`, `custom`) |
| `GET` | `/healthz` | — | Liveness |

## Design notes

These are production lessons, not theory — each one was a real failure.

**The notification is sent by the CLI, not the Worker.** ntfy.sh rate-limits Cloudflare's shared egress IPs; pushes from the Worker returned `429`. The Worker owns page + storage; the CLI pushes from its own IP. (Worker-side push still exists behind `notify: true` for setups where it works.)

**A 200 is not success.** Bark's gateway returns HTTP 200 with an error `code` in the body. Checking `res.ok` alone would report failures as successes — the body `code` is verified.

**Entry-point detection must use `pathToFileURL`.** When a project path contains non-ASCII characters or spaces, `import.meta.url` is percent-encoded while `process.argv[1]` is raw. A direct string comparison never matches and `main()` silently never runs — exit 0, no output.

**Free text is always visible.** An earlier version only gated the submit button on "an option is picked", which silently blocked the "none of these, I'll write my own" path entirely. The textarea is now part of the gate and has its own regression tests.

## Layout

```
src/index.js        Worker: routing, validation, KV, auth
src/page.js         HTML rendering (ask / done / expired / error)
scripts/ask.mjs     CLI: create → push → poll → JSON
test/local.mjs      70-assertion suite against the real Worker + in-memory KV
wrangler.jsonc      deploy config (placeholder ids)
```
