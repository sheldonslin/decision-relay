/**
 * Page rendering — server-side, zero JS.
 * Submits via native form + radio/checkbox, so there is no "JS didn't load,
 * button does nothing" failure mode on iOS.
 */

const CSS = `
*,*::before,*::after{box-sizing:border-box}
[hidden]{display:none!important}
:root{
  --bg:#0B0C0E;--surface:#15171B;--surface-hi:#1B1E23;
  --line:#262A31;--line-hi:#333944;
  --text:#F1F2F4;--dim:#939AA4;--faint:#6A7078;
  --accent:#4D6BFE;--accent-soft:rgba(77,107,254,.11);
  --ok:#33C07A;--ok-soft:rgba(51,192,122,.12);
  --warn:#E5A13C;--warn-soft:rgba(229,161,60,.12);
  --r:16px;
}
@media (prefers-color-scheme:light){
  :root{
    --bg:#F6F7F9;--surface:#fff;--surface-hi:#F0F2F5;
    --line:#E3E6EB;--line-hi:#CFD5DE;
    --text:#14171C;--dim:#5C636D;--faint:#8A919B;
    --accent:#3B5BF5;--accent-soft:rgba(59,91,245,.07);
    --ok:#128A4E;--ok-soft:rgba(18,138,78,.08);
    --warn:#9A6414;--warn-soft:rgba(154,100,20,.09);
  }
}
html,body{margin:0;height:100%}
body{
  background:var(--bg);color:var(--text);
  font:400 16px/1.5 -apple-system,BlinkMacSystemFont,"SF Pro Text","Helvetica Neue","PingFang SC","Hiragino Sans GB",sans-serif;
  -webkit-font-smoothing:antialiased;text-rendering:optimizeLegibility;
}
.wrap{display:flex;flex-direction:column;min-height:100%}
.top{display:flex;align-items:center;gap:7px;padding:calc(14px + env(safe-area-inset-top)) 20px 12px;
  font-size:12.5px;color:var(--faint);letter-spacing:.01em}
.top .dot{width:6px;height:6px;border-radius:50%;background:var(--accent);flex:none}
.top .src{color:var(--dim);font-weight:600;letter-spacing:.04em}
.top .sess{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.top .time{margin-left:auto;flex:none;font-variant-numeric:tabular-nums}
main{flex:1;padding:6px 20px 0}
form{margin:0}
.q{margin:6px 0 0;font-size:23px;line-height:1.32;font-weight:640;letter-spacing:-.012em}
.detail{margin:10px 0 0;font-size:14px;line-height:1.6;color:var(--dim);white-space:pre-wrap}
.opts{display:flex;flex-direction:column;gap:9px;margin:22px 0 0}
.opt{display:flex;gap:12px;align-items:flex-start;width:100%;text-align:left;
  padding:15px 16px;border:1px solid var(--line);border-radius:var(--r);
  background:var(--surface);cursor:pointer;position:relative;
  transition:border-color .16s ease,background .16s ease,transform .1s ease;
  -webkit-tap-highlight-color:transparent}
.opt:active{transform:scale(.988)}
.opt input{position:absolute;opacity:0;width:1px;height:1px;pointer-events:none}
.mark{flex:none;width:20px;height:20px;margin-top:1px;border-radius:50%;
  border:1.5px solid var(--line-hi);position:relative;transition:border-color .16s ease}
.opt input[type=checkbox]~.mark{border-radius:6px}
.opt:has(input:checked){border-color:var(--accent);background:var(--accent-soft)}
.opt:has(input:checked) .mark{border-color:var(--accent)}
.opt:has(input:checked) .mark::after{content:"";position:absolute;inset:4px;border-radius:50%;background:var(--accent)}
.opt:has(input[type=checkbox]:checked) .mark::after{border-radius:2px}
.opt:has(input:focus-visible){outline:2px solid var(--accent);outline-offset:2px}
.body{display:flex;flex-direction:column;gap:5px;min-width:0}
.label{font-size:16px;font-weight:600;letter-spacing:-.005em}
.desc{font-size:13.5px;line-height:1.55;color:var(--dim)}
.bar{position:sticky;bottom:0;margin-top:26px;
  padding:14px 20px calc(16px + env(safe-area-inset-bottom));
  background:linear-gradient(to top,var(--bg) 62%,transparent)}
.submit{width:100%;height:50px;border:0;border-radius:14px;background:var(--accent);color:#fff;
  font:600 16px/1 inherit;letter-spacing:.01em;cursor:pointer;
  transition:opacity .16s ease,transform .1s ease}
.submit:active{transform:scale(.985)}
/* Submit is disabled until an option is picked OR free text is entered.
   Declarative :has() gating — no JS.
   Note: an earlier version only checked "no option picked", which silently blocked
   the "none of these, I'll write my own" path entirely. The textarea is tested with
   :placeholder-shown: only an empty box shows its placeholder. */
body:not(:has(.opt input:checked)):not(:has(.selfwrite:not(:placeholder-shown))) .submit{background:var(--surface-hi);color:var(--faint);pointer-events:none}
.hint{margin:9px 2px 0;font-size:12px;color:var(--faint);text-align:center}
/* Free text: always visible below the options — "none of these" is a common need, hiding it is the same as not having it. */
.selfwriteWrap{margin:20px 0 0;padding-top:16px;border-top:1px solid var(--line)}
.selfwriteHead{display:flex;align-items:baseline;gap:8px;margin:0 0 9px;font-size:13.5px;color:var(--dim)}
.selfwriteHead b{color:var(--text);font-size:14.5px;font-weight:640}
.selfwrite{width:100%;min-height:92px;max-height:40vh;resize:vertical;display:block;
  padding:13px 14px;border:1px solid var(--line);border-radius:var(--r);
  background:var(--surface);color:var(--text);font:400 16px/1.55 -apple-system,BlinkMacSystemFont,"SF Pro Text","PingFang SC",sans-serif;
  -webkit-appearance:none;appearance:none}
.selfwrite::placeholder{color:var(--faint)}
.selfwrite:focus{outline:none;border-color:var(--accent)}
.counter{margin-left:auto;font-size:11.5px;color:var(--faint);font-variant-numeric:tabular-nums}
.result{flex:1;display:flex;flex-direction:column;align-items:center;justify-content:center;
  text-align:center;padding:40px 32px calc(60px + env(safe-area-inset-bottom))}
.badge{width:60px;height:60px;border-radius:50%;display:grid;place-items:center;margin-bottom:20px}
.badge.ok{background:var(--ok-soft);color:var(--ok)}
.badge.warn{background:var(--warn-soft);color:var(--warn)}
.badge svg{width:30px;height:30px}
.result h2{margin:0;font-size:20px;font-weight:640;letter-spacing:-.01em}
.result p{margin:9px 0 0;font-size:14px;line-height:1.6;color:var(--dim);max-width:21em}
.chosen{margin-top:20px;padding:13px 16px;border-radius:12px;background:var(--surface);
  border:1px solid var(--line);font-size:14px;text-align:left;width:100%;max-width:22em}
.chosen .k{display:block;font-size:11.5px;color:var(--faint);letter-spacing:.05em;text-transform:uppercase;margin-bottom:5px}
.chosen .v{font-weight:600;white-space:pre-wrap}
.note{margin-top:14px;font-size:12.5px;color:var(--faint)}
`.trim();

export function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function shell({ title, body, extraClass = '' }) {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="color-scheme" content="dark light">
<meta name="robots" content="noindex,nofollow">
<title>${escapeHtml(title)}</title>
<style>${CSS}</style>
</head>
<body><div class="wrap ${extraClass}">${body}</div></body>
</html>`;
}

function topBar(record) {
  const hhmm = record?.createdAt
    ? new Date(record.createdAt).toTimeString().slice(0, 5)
    : '';
  return `<header class="top">
  <span class="dot"></span><span class="src">Agent</span><span>·</span>
  <span class="sess">${escapeHtml(record?.sessionTitle || 'A session needs your decision')}</span>
  <span class="time">${escapeHtml(hhmm)}</span>
</header>`;
}

const CHECK_SVG = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6 9 17l-5-5"/></svg>`;
const CLOCK_SVG = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M12 7v5.5l3.5 2"/></svg>`;

export function renderAsk(record) {
  const multi = record.multiSelect === true;
  const inputType = multi ? 'checkbox' : 'radio';
  const options = (record.options || []).map((opt, i) => `
    <label class="opt">
      <input type="${inputType}" name="pick" value="${i}">
      <span class="mark"></span>
      <span class="body">
        <span class="label">${escapeHtml(opt.label)}</span>
        ${opt.description ? `<span class="desc">${escapeHtml(opt.description)}</span>` : ''}
      </span>
    </label>`).join('');

  return shell({
    title: 'Agent needs your decision',
    body: `${topBar(record)}
  <main>
    <form method="POST" id="f">
      <h1 class="q">${escapeHtml(record.question)}</h1>
      ${record.detail ? `<p class="detail">${escapeHtml(record.detail)}</p>` : ''}
      ${record.submitError ? '<p class="detail" style="color:var(--warn)">Pick an option, or write your own answer below.</p>' : ''}
      <div class="opts">${options}</div>
      <div class="selfwriteWrap">
        <p class="selfwriteHead"><b>None of these?</b><span>Write your own answer — with or without picking</span></p>
        <textarea class="selfwrite" name="custom" maxlength="200" rows="3"
          placeholder="Write your answer… (text alone is enough to submit)">${escapeHtml(record.custom || '')}</textarea>
        <span class="counter">200 chars max</span>
      </div>
    </form>
  </main>
  <footer class="bar">
    <button class="submit" type="submit" form="f">Submit${multi ? ' (multi-select)' : ''}</button>
    <p class="hint">One-time link · expires after submit</p>
  </footer>`,
  });
}

export function renderDone(record) {
  const picks = (record.answer?.selected || [])
    .map((i) => record.options?.[i]?.label)
    .filter(Boolean);
  const custom = record.answer?.custom;
  // Picks and free text can coexist (user multi-selected and added a note); show both —
  // showing only one makes the user think the other was lost.
  const text = [picks.length ? picks.join(', ') : '', custom].filter(Boolean).join('  +  ') || '(submitted)';
  return shell({
    title: 'Submitted',
    body: `${topBar(record)}
  <main class="result">
    <div class="badge ok">${CHECK_SVG}</div>
    <h2>Submitted — the agent has it</h2>
    <p>The session on your computer will continue. You can close this page.</p>
    <div class="chosen"><span class="k">Your answer</span><span class="v">${escapeHtml(text)}</span></div>
    <p class="note">Submitted at ${escapeHtml(new Date(record.answer?.answeredAt || Date.now()).toTimeString().slice(0, 5))}</p>
  </main>`,
  });
}

export function renderExpired(record) {
  return shell({
    title: 'Already handled',
    body: `${topBar(record)}
  <main class="result">
    <div class="badge warn">${CLOCK_SVG}</div>
    <h2>This one was already handled</h2>
    <p>You may have answered elsewhere, or it timed out and the agent continued with a default. The final result is in the agent session.</p>
  </main>`,
  });
}

export function renderError(status, message) {
  return shell({
    title: 'Link unavailable',
    body: `<header class="top"><span class="dot"></span><span class="src">Agent</span></header>
  <main class="result">
    <div class="badge warn">${CLOCK_SVG}</div>
    <h2>${escapeHtml(status)}</h2>
    <p>${escapeHtml(message)}</p>
  </main>`,
  });
}
