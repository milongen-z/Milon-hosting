'use strict';
/* MILON HOSTING — GitHub Run Website (GitHub Pages edition)
 * Website: GitHub Pages (always on). Bots: GitHub Actions in the user's
 * own fork, with handover (a new run starts before the old one times out).
 * Admin control: approved.json in milongen-z/Milon-hosting — only admins can
 * change it (their token writes it), everyone else can only read it.
 * Login দুইভাবে: ১) "Connect with GitHub" Authorize — ছোট OAuth helper
 * server (oauth-server/, Render free) code বদলে token আনে, fragment দিয়ে
 * ফেরত পাঠায়। ২) Token বসিয়ে — একবার দিলে localStorage-এ মনে থাকে।
 * কোনো client secret এই file-এ নেই।
 * Multi-bot: one GitHub account, many repos/bots (Telegram/Messenger/
 * WhatsApp/অন্যান্য) run side by side from this one panel; the bot list is
 * kept in localStorage per GitHub username. */
const ADMIN_REPO = 'milongen-z/Milon-hosting';
// OAuth helper server-এর URL (Render-এ deploy করার পর এখানে বসবে,
// যেমন 'https://milon-oauth.onrender.com')। খালি থাকলে Authorize বাটন
// বাংলায় জানাবে setup বাকি, token login তখনও চলবে।
const OAUTH_SERVER_URL = 'https://milon-oauth.milonvaibd72.workers.dev';
const WORKFLOW_PATH = '.github/workflows/milon-bot.yml';
const WORKFLOW_FILE = 'milon-bot.yml';

const WORKFLOW_YAML = `# milon-hosting-v4
name: Milon Bot

on:
  workflow_dispatch:
  schedule:
    # Backup: handover কোনো কারণে fail হলে এই schedule নিজে নিজে আবার চালু করবে
    - cron: '23 */5 * * *'

permissions:
  actions: write
  contents: read

concurrency:
  group: milon-bot
  cancel-in-progress: false

jobs:
  run:
    runs-on: ubuntu-latest
    timeout-minutes: 355
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-python@v5
        with:
          python-version: '3.11'
      - uses: actions/setup-node@v4
        with:
          node-version: '20'

      - name: Install dependencies
        run: |
          [ -f requirements.txt ] && pip install -r requirements.txt || true
          [ -f package.json ] && npm install --legacy-peer-deps || true

      - name: Cookie / appstate file
        env:
          APPSTATE: \${{ secrets.APPSTATE }}
        run: |
          if [ -n "$APPSTATE" ]; then
            printf '%s' "$APPSTATE" > appstate.json
            cp appstate.json cookies.txt
            echo "appstate.json তৈরি হয়েছে"
          fi

      - name: Run bot (crash হলে আবার চালু, সময় শেষে handover)
        env:
          BOT_TOKEN: \${{ secrets.BOT_TOKEN }}
          TELEGRAM_BOT_TOKEN: \${{ secrets.BOT_TOKEN }}
          APPSTATE: \${{ secrets.APPSTATE }}
          COOKIE: \${{ secrets.APPSTATE }}
        run: |
          if [ -f main.py ]; then CMD="python main.py"
          elif [ -f bot.py ]; then CMD="python bot.py"
          elif [ -f app.py ]; then CMD="python app.py"
          elif [ -f index.js ]; then CMD="node index.js"
          elif [ -f main.js ]; then CMD="node main.js"
          elif [ -f app.js ]; then CMD="node app.js"
          elif [ -f bot.js ]; then CMD="node bot.js"
          elif [ -f server.js ]; then CMD="node server.js"
          elif [ -f package.json ]; then CMD="npm start"
          else echo "Bot চালানোর file পাওয়া যায়নি (main.py / index.js ইত্যাদি)"; exit 1; fi
          echo "চালাচ্ছি: $CMD"
          END=$((SECONDS + 19800))
          while [ $SECONDS -lt $END ]; do
            REMAIN=$((END - SECONDS))
            timeout "$REMAIN"s bash -c "$CMD"
            CODE=$?
            if [ $CODE -eq 124 ]; then break; fi
            echo "Bot বন্ধ হয়েছে (code $CODE) — ১৫ সেকেন্ড পর আবার চালু হচ্ছে..."
            sleep 15
          done
          echo "সময় শেষ — নতুন run শুরু হচ্ছে (handover)"

      - name: Handover (নিজেই আবার run)
        env:
          GH_TOKEN: \${{ github.token }}
        run: |
          for i in 1 2 3; do
            gh workflow run milon-bot.yml --ref "\${{ github.ref_name }}" && break
            echo "Handover আবার চেষ্টা হচ্ছে..."
            sleep 20
          done
`;

const $ = id => document.getElementById(id);
const TOKEN_KEY = 'mh_gh_token';
function storageGet(store) { try { return store.getItem(TOKEN_KEY) || ''; } catch { return ''; } }
function storageSet(store, value) { try { store.setItem(TOKEN_KEY, value); } catch { /* storage বন্ধ থাকলে শুধু এই session */ } }
function storageRemove(store) { try { store.removeItem(TOKEN_KEY); } catch { /* ignore */ } }
function saveToken(value) {
  storageSet(localStorage, value);
  storageRemove(sessionStorage);
}
function clearToken() {
  storageRemove(localStorage);
  storageRemove(sessionStorage);
}
// একবার token দিলেই এই device-এ login মনে থাকবে (localStorage)।
// আগের version-এর sessionStorage token থাকলে সেটা migrate করে নেওয়া হয়।
// Authorize login শেষে OAuth server token পাঠায় URL fragment-এ
// (#gh_token=...) — সেটা save করে hash মুছে ফেলা হয়।
let token = '';
try {
  const hashParams = new URLSearchParams(location.hash.replace(/^#/, ''));
  const oauthToken = hashParams.get('gh_token');
  if (oauthToken) {
    token = oauthToken.trim();
    saveToken(token);
    history.replaceState(null, '', location.pathname + location.search);
  }
} catch { /* hash পড়া না গেলে token login-ই ভরসা */ }
if (!token) token = storageGet(localStorage) || storageGet(sessionStorage);
if (token) saveToken(token);
let me = null;
let approval = { admins: [], approved: [] };
let approvalSha = null;
let repos = [];
let selectedRepo = null;
let pollTimer = null;
let uptimeTimer = null;
let toastTimer = null;
let totalRuns = null;
let lastKnownStatus = null; // শেষ সফল status — poll fail হলে uptime 0 হয়ে যাবে না
let stoppingRepo = null; // STOP চাপা repo — বন্ধ নিশ্চিত না হওয়া পর্যন্ত "বন্ধ হচ্ছে" দেখাবে
const MAX_BOTS = 10;
let bots = []; // [{id, repo, type, name}] — localStorage-এ per-username save থাকে
const botStates = new Map(); // id -> {kind, statusText, startedAt, runUrl, totalRuns}
const botBusy = new Set(); // যেই bot-এ এখন action চলছে — double-click বন্ধ
let botsPollTimer = null;
let botsUptimeTimer = null;

function esc(v) {
  return String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function toast(message, type) {
  const el = $('toast');
  el.textContent = message;
  el.className = 'toast' + (type ? ' ' + type : '');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add('hidden'), type === 'error' ? 8000 : 5000);
}
// Panel-এর নিজের confirm modal — browser-এর পুরোনো confirm() নয়।
// Cancel / Esc / বাইরে চাপলে false, তাই ভুল করে কিছু হবে না।
let confirmResolve = null;
function confirmModal(message, { title = 'নিশ্চিত করুন', okText = 'হ্যাঁ, করুন' } = {}) {
  return new Promise(resolve => {
    confirmResolve = resolve;
    $('confirm-title').textContent = title;
    $('confirm-text').textContent = message;
    $('confirm-ok').textContent = okText;
    $('confirm-overlay').classList.remove('hidden');
    $('confirm-cancel').focus();
  });
}
function closeConfirm(value) {
  $('confirm-overlay').classList.add('hidden');
  if (confirmResolve) { const r = confirmResolve; confirmResolve = null; r(value); }
}
$('confirm-ok').addEventListener('click', () => closeConfirm(true));
$('confirm-cancel').addEventListener('click', () => closeConfirm(false));
$('confirm-overlay').addEventListener('click', e => { if (e.target === e.currentTarget) closeConfirm(false); });
document.addEventListener('keydown', e => {
  if (e.key === 'Escape' && confirmResolve) closeConfirm(false);
});
// Button-এ loading অবস্থা: spinner + লেখা, double-click বন্ধ।
function setBusy(btn, text) {
  if (!btn) return () => {};
  const oldText = btn.textContent;
  const wasDisabled = btn.disabled;
  btn.disabled = true;
  btn.classList.add('busy');
  if (text) btn.textContent = text;
  return () => { btn.disabled = wasDisabled; btn.classList.remove('busy'); btn.textContent = oldText; };
}
async function gh(path, options = {}) {
  let res;
  // Network ঝামেলায় "Failed to fetch" এলে নিজে নিজে ৩ বার আবার চেষ্টা হবে
  for (let attempt = 1; ; attempt++) {
    try {
      res = await fetch('https://api.github.com' + path, {
        method: options.method || 'GET',
        ...(options.noCache ? { cache: 'no-store' } : {}),
        headers: {
          Authorization: 'Bearer ' + token,
          Accept: 'application/vnd.github+json',
          ...(options.body ? { 'Content-Type': 'application/json' } : {}),
        },
        body: options.body ? JSON.stringify(options.body) : undefined,
      });
      break;
    } catch (e) {
      if (attempt >= 3) throw new Error('Internet-এ সমস্যা হচ্ছে, GitHub-এর সাথে যোগাযোগ হয়নি। Net ঠিক করে আবার চেষ্টা করুন।');
      await new Promise(r => setTimeout(r, 1200 * attempt));
    }
  }
  let data = null;
  try { data = await res.json(); } catch { /* empty */ }
  if (!res.ok) {
    const err = new Error(
      res.status === 401 ? 'Token ভুল বা মেয়াদ শেষ। নতুন token বানান।' :
      res.status === 403 ? 'Permission নেই — token-এ repo ও workflow permission আছে কিনা দেখুন।' :
      (data && data.message) || `GitHub error (${res.status})`);
    err.status = res.status;
    throw err;
  }
  return data;
}
function b64encodeUtf8(text) {
  const bytes = new TextEncoder().encode(text);
  let bin = '';
  bytes.forEach(b => { bin += String.fromCharCode(b); });
  return btoa(bin);
}
function b64decodeUtf8(b64) {
  const bin = atob(String(b64).replace(/\n/g, ''));
  const bytes = Uint8Array.from(bin, c => c.charCodeAt(0));
  return new TextDecoder().decode(bytes);
}
const isAdmin = () => me && approval.admins.map(s => s.toLowerCase()).includes(me.login.toLowerCase());
const isApproved = () => me && (isAdmin() ||
  approval.approved.map(s => s.toLowerCase()).includes(me.login.toLowerCase()));

function normalizeNames(list) {
  const seen = new Set();
  const names = [];
  for (const item of Array.isArray(list) ? list : []) {
    const name = String(item || '').trim();
    if (!name || seen.has(name.toLowerCase())) continue;
    seen.add(name.toLowerCase());
    names.push(name);
  }
  return names.sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase()));
}
async function loadApproval() {
  let data;
  try {
    // Cache-busting: approve করার পর পুরোনো list যেন ফিরে না আসে
    data = await gh(`/repos/${ADMIN_REPO}/contents/approved.json?ref=main&t=${Date.now()}`, { noCache: true });
  } catch (e) {
    if (e.status === 404) throw new Error('Approved list (approved.json) পাওয়া যাচ্ছে না। একটু পর আবার চেষ্টা করুন।');
    throw e;
  }
  let parsed;
  try {
    parsed = JSON.parse(b64decodeUtf8(data.content));
  } catch {
    throw new Error('Approved list-এর file-টা ঠিকমতো পড়া যাচ্ছে না। আবার চেষ্টা করুন, না হলে admin-কে জানান।');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Approved list-এর file-টা ঠিকমতো পড়া যাচ্ছে না। আবার চেষ্টা করুন, না হলে admin-কে জানান।');
  }
  approval = {
    admins: normalizeNames(parsed.admins),
    approved: normalizeNames(parsed.approved),
  };
  approvalSha = data.sha;
  return data.sha;
}

let loginInProgress = false;
async function login() {
  if (loginInProgress) return;
  loginInProgress = true;
  try { await loginInner(); } finally { loginInProgress = false; }
}
async function loginInner() {
  token = $('token').value.trim() || token;
  if (!token) return toast('আগে GitHub token দিন।', 'error');
  const btn = $('login-btn');
  btn.disabled = true;
  btn.textContent = '⏳ যাচাই করছি...';
  try {
    me = await gh('/user');
    await loadApproval();
    saveToken(token);
    $('token').value = '';
    $('login-card').classList.add('hidden');
    const chip = $('user-chip');
    chip.innerHTML = `<img src="${esc(me.avatar_url)}" alt=""><span><span class="u-name">@${esc(me.login)}${isAdmin() ? ' 👑' : ''}</span><span class="u-sub">GitHub Connected ✔</span></span>`;
    chip.classList.remove('hidden');
    $('header-logout').classList.remove('hidden');
    if (!isApproved()) {
      $('pending-text').textContent =
        `@${me.login}, আপনি এখনো approved নন। নিচের button-এ request পাঠান, admin approve করলেই bot run করতে পারবেন।`;
      const title = encodeURIComponent(`Access request: ${me.login}`);
      const body = encodeURIComponent(`আমি @${me.login} — MILON HOSTING-এ bot run করার অনুমতি চাই।`);
      $('request-link').href = `https://github.com/${ADMIN_REPO}/issues/new?title=${title}&body=${body}`;
      $('pending-card').classList.remove('hidden');
      return;
    }
    $('panel').classList.remove('hidden');
    toast(`Welcome, @${me.login}!`, 'success');
    await loadRepos();
    initBots();
    if (isAdmin()) {
      $('admin-card').classList.remove('hidden');
      loadAdmin().catch(e => toast(e.message, 'error'));
      clearInterval(window.__adminTimer);
      window.__adminTimer = setInterval(() => { if (!document.hidden) loadAdmin().catch(() => {}); }, 30000);
    }
  } catch (e) {
    const msg = $('login-msg');
    if (e.status === 401) {
      // Save করা token ভুল/মেয়াদ শেষ — মুছে দিয়ে নতুন token চাইতে হবে
      clearToken();
      token = '';
      msg.textContent = 'Save করা token-টা আর কাজ করছে না (ভুল বা মেয়াদ শেষ)। নতুন token বানিয়ে আবার দিন — একবার দিলেই এই device-এ মনে থাকবে।';
    } else {
      msg.textContent = e.message;
    }
    msg.className = 'msg err';
    msg.classList.remove('hidden');
    $('login-card').classList.remove('hidden');
  } finally {
    btn.disabled = false;
    btn.textContent = '🔗 Connect GitHub ›';
  }
}
$('login-btn').addEventListener('click', login);
$('oauth-btn').addEventListener('click', () => {
  if (OAUTH_SERVER_URL) {
    setBusy($('oauth-btn'), '⏳ GitHub-এ যাচ্ছি...');
    location.href = OAUTH_SERVER_URL.replace(/\/$/, '') + '/auth/github';
  } else {
    toast('Admin-এর GitHub Authorize setup এখনো বাকি — আপাতত নিচে token দিয়ে login করুন।', 'error');
  }
});
$('toggle-token').addEventListener('click', () => {
  const input = $('token');
  input.type = input.type === 'password' ? 'text' : 'password';
});
document.querySelectorAll('.logout-btn').forEach(b => b.addEventListener('click', async () => {
  if (!await confirmModal('Logout করলে এই device থেকে login মুছে যাবে। আবার login করতে token/Authorize লাগবে।', { title: 'Logout করবেন?', okText: 'হ্যাঁ, Logout' })) return;
  clearToken();
  token = '';
  location.reload();
}));

// ---------- Repos ----------
async function loadRepos() {
  repos = [];
  for (let page = 1; page <= 3; page++) {
    const batch = await gh(`/user/repos?sort=updated&per_page=100&page=${page}`);
    if (!Array.isArray(batch)) break;
    repos.push(...batch);
    if (batch.length < 100) break;
  }
  $('stat-repos').textContent = repos.length;
  renderRepos();
}
function repoOptions(list) {
  return '<option value="">— Repo বেছে নিন —</option>' + list.map(r =>
    `<option value="${esc(r.full_name)}">${esc(r.full_name)}${r.fork ? ' (fork)' : ''}${r.private ? ' 🔒' : ''}</option>`).join('');
}
function renderRepos() {
  const q = $('repo-search').value.trim().toLowerCase();
  const list = repos.filter(r => !q || r.full_name.toLowerCase().includes(q));
  const select = $('repo-select');
  const previous = select.value;
  select.innerHTML = repoOptions(list);
  if (previous && list.some(r => r.full_name === previous)) select.value = previous;
  // Multi-bot-এর "নতুন Bot যোগ করুন" repo তালিকা (search filter ছাড়া সব repo)
  const botSelect = $('bot-repo-select');
  const botPrevious = botSelect.value;
  botSelect.innerHTML = repoOptions(repos);
  if (botPrevious && repos.some(r => r.full_name === botPrevious)) botSelect.value = botPrevious;
}
$('repo-search').addEventListener('input', renderRepos);
$('repo-select').addEventListener('change', async e => {
  selectedRepo = repos.find(r => r.full_name === e.target.value) || null;
  $('bot-repo-name').textContent = selectedRepo ? selectedRepo.full_name : 'Repo বেছে নিন';
  clearInterval(pollTimer);
  clearInterval(uptimeTimer);
  lastKnownStatus = null;
  $('bot-uptime').textContent = '0h 0m';
  if (!selectedRepo) {
    $('setup-list').innerHTML = '<li>আগে repo বেছে নিন</li>';
    setRunButtons(null);
    return;
  }
  await refreshAll();
  pollTimer = setInterval(() => { if (!document.hidden) refreshStatus().catch(() => {}); }, 10000);
});

// ---------- Setup check ----------
async function checkSetup() {
  const items = [];
  let workflowOk = false;
  try {
    const data = await gh(`/repos/${selectedRepo.full_name}/contents/${WORKFLOW_PATH}`);
    const content = b64decodeUtf8(data.content);
    workflowOk = content.includes('milon-hosting-v4');
    items.push(workflowOk
      ? '✅ Workflow setup করা আছে (handover সহ)'
      : '⚠️ Workflow পুরোনো — bot রাতে বন্ধ হয়ে যেতে পারে। "Workflow Setup করুন" চেপে নতুনটা বসান');
  } catch (e) {
    if (e.status !== 404) throw e;
    items.push('❌ Workflow নেই — নিচের "Workflow Setup করুন" button চাপুন');
  }
  let secretNames = [];
  try {
    const data = await gh(`/repos/${selectedRepo.full_name}/actions/secrets`);
    secretNames = (data.secrets || []).map(s => s.name);
  } catch { /* secrets list দেখার permission না থাকলে skip */ }
  const hasBotToken = secretNames.includes('BOT_TOKEN');
  const hasAppstate = secretNames.includes('APPSTATE');
  items.push(hasBotToken ? '✅ BOT_TOKEN secret আছে (Telegram bot চলবে)'
    : 'ℹ️ BOT_TOKEN secret নেই (Telegram bot হলে GitHub Secrets-এ বসান)');
  items.push(hasAppstate ? '✅ APPSTATE secret আছে (Messenger/cookie bot চলবে)'
    : 'ℹ️ APPSTATE secret নেই (Messenger/cookie bot হলে GitHub Secrets-এ বসান)');
  $('setup-list').innerHTML = items.map(i => `<li>${esc(i)}</li>`).join('');
  $('setup-btn').disabled = workflowOk;
  const link = $('secrets-link');
  link.href = `https://github.com/${selectedRepo.full_name}/settings/secrets/actions`;
  link.classList.remove('hidden');
  return workflowOk;
}
async function setupWorkflowFor(fullName, branch) {
  let sha;
  try {
    const existing = await gh(`/repos/${fullName}/contents/${WORKFLOW_PATH}`);
    sha = existing.sha;
  } catch (e) { if (e.status !== 404) throw e; }
  await gh(`/repos/${fullName}/contents/${WORKFLOW_PATH}`, {
    method: 'PUT',
    body: {
      message: 'Add MILON HOSTING bot workflow (handover)',
      content: b64encodeUtf8(WORKFLOW_YAML),
      ...(branch ? { branch } : {}),
      ...(sha ? { sha } : {}),
    },
  });
}
$('setup-btn').addEventListener('click', async () => {
  if (!selectedRepo) return;
  const btn = $('setup-btn');
  const done = setBusy(btn, '⏳ Setup হচ্ছে...');
  let setupOk = false;
  try {
    await setupWorkflowFor(selectedRepo.full_name, selectedRepo.default_branch);
    setupOk = true;
    toast('Workflow setup হয়ে গেছে ✅ এখন RUN চাপুন।', 'success');
    await refreshAll();
  } catch (e) {
    toast(e.message + ' (token-এ workflow permission লাগবে)', 'error');
  } finally {
    done();
    if (setupOk) btn.disabled = true; // setup হয়ে গেছে, আবার চাপার দরকার নেই
  }
});

// ---------- Run / Stop / Status ----------
function setRunButtons(run) {
  const running = run && (run.status === 'in_progress' || run.status === 'queued');
  $('run-btn').disabled = !selectedRepo || running;
  $('stop-btn').disabled = !running;
  $('restart-btn').disabled = !selectedRepo;
  const logs = $('logs-link');
  if (run) { logs.href = run.html_url; logs.classList.remove('hidden'); $('logs-empty').classList.add('hidden'); }
  else { logs.classList.add('hidden'); $('logs-empty').classList.remove('hidden'); }
}
// কোনো repo-র workflow run গুলো — workflow না থাকলে null
async function latestRunsFor(fullName) {
  try {
    const data = await gh(`/repos/${fullName}/actions/workflows/${WORKFLOW_FILE}/runs?per_page=30`);
    return {
      runs: data.workflow_runs || [],
      total: typeof data.total_count === 'number' ? data.total_count : (data.workflow_runs || []).length,
    };
  } catch (e) {
    if (e.status === 404) return null; // workflow নেই
    throw e;
  }
}
async function latestRuns() {
  const result = await latestRunsFor(selectedRepo.full_name);
  if (result === null) return null;
  totalRuns = result.total;
  return result.runs;
}
function branchOf(fullName) {
  const repo = repos.find(r => r.full_name === fullName);
  return repo ? repo.default_branch : 'main';
}
async function dispatchRunFor(fullName) {
  // STOP চাপলে workflow disable থাকে (নিচে দেখুন), তাই RUN-এর আগে enable।
  await gh(`/repos/${fullName}/actions/workflows/${WORKFLOW_FILE}/enable`, {
    method: 'PUT', body: {},
  }).catch(() => {});
  await gh(`/repos/${fullName}/actions/workflows/${WORKFLOW_FILE}/dispatches`, {
    method: 'POST',
    body: { ref: branchOf(fullName) },
  });
}
async function cancelActiveRunsFor(fullName) {
  // আগে workflow disable — তাহলে backup schedule বা handover STOP-এর পর
  // নতুন run শুরু করতে পারবে না। RUN চাপলে আবার enable হবে।
  let firstError = null;
  await gh(`/repos/${fullName}/actions/workflows/${WORKFLOW_FILE}/disable`, {
    method: 'PUT', body: {},
  }).catch(e => { if (e.status !== 404) firstError = e; });

  // শুধু command পাঠিয়েই শেষ নয়: bot সত্যি বন্ধ না হওয়া পর্যন্ত check করা হয়।
  // Handover-এর queued/নতুন run মাঝখানে শুরু হয়ে গেলেও সেটাও cancel হবে।
  for (let round = 0; round < 8; round++) {
    const result = await latestRunsFor(fullName);
    if (!result) return true; // workflow-ই নেই, চলারও কিছু নেই
    const active = result.runs.filter(r => r.status === 'in_progress' || r.status === 'queued');
    if (!active.length) return true; // নিশ্চিত বন্ধ ✅
    for (const run of active) {
      await gh(`/repos/${fullName}/actions/runs/${run.id}/cancel`, { method: 'POST', body: {} })
        .catch(e => { if (e.status !== 409 && !firstError) firstError = e; });
    }
    await new Promise(r => setTimeout(r, 3000));
  }
  const result = await latestRunsFor(fullName).catch(() => null);
  const stillActive = result
    ? result.runs.filter(r => r.status === 'in_progress' || r.status === 'queued')
    : [];
  if (!stillActive.length) return true;
  throw new Error(firstError
    ? `Bot বন্ধ করা যায়নি: ${firstError.message}`
    : 'Bot এখনো বন্ধ হয়নি, GitHub-এ run চলছে। একটু পর আবার STOP চাপুন।');
}
function formatUptime(startedAt) {
  const mins = Math.max(0, Math.floor((Date.now() - new Date(startedAt)) / 60000));
  const days = Math.floor(mins / 1440);
  const hours = Math.floor((mins % 1440) / 60);
  return days ? `${days}d ${hours}h ${mins % 60}m` : `${hours}h ${mins % 60}m`;
}
// Handover-এ নতুন run শুরু হলেও uptime reset হবে না: আগের run শেষ হওয়ার
// অল্প সময়ের (১৫ মিনিট) মধ্যে নতুন run শুরু হলে সেটা একই টানা চলা ধরা হয়,
// তাই শুরুর সময়টা পেছনের run পর্যন্ত টেনে নেওয়া হয়। সত্যিই অনেকক্ষণ
// বন্ধ থাকলে (ফাঁক ১৫ মিনিটের বেশি) uptime নতুন করেই গোনা হবে।
function continuousStartedAt(runs, active) {
  if (!active) return null;
  let start = new Date(active.run_started_at || active.created_at).getTime();
  if (!Number.isFinite(start)) return null;
  const older = (Array.isArray(runs) ? runs : [])
    .filter(r => r.id !== active.id && r.status === 'completed')
    .sort((a, b) => new Date(b.updated_at) - new Date(a.updated_at));
  for (const prev of older) {
    const prevEnd = new Date(prev.updated_at).getTime();
    const prevStart = new Date(prev.run_started_at || prev.created_at).getTime();
    if (!Number.isFinite(prevEnd) || !Number.isFinite(prevStart)) continue;
    const gap = start - prevEnd;
    if (gap > 15 * 60000) break;
    if (prevStart >= start) continue;
    start = prevStart;
  }
  return new Date(start).toISOString();
}
function tickUptime() {
  if (lastKnownStatus && lastKnownStatus.startedAt) {
    $('bot-uptime').textContent = formatUptime(lastKnownStatus.startedAt);
  }
}
async function refreshStatus() {
  if (!selectedRepo) return;
  const repoName = selectedRepo.full_name;
  const statusEl = $('bot-status');
  let runs;
  try {
    runs = await latestRuns();
  } catch (e) {
    // সাময়িক error-এ আগের status/uptime ধরে রাখুন, 0 করে দেবেন না
    if (lastKnownStatus && lastKnownStatus.repo === repoName) {
      statusEl.textContent = lastKnownStatus.statusText + ' (আবার check হচ্ছে…)';
      tickUptime();
      if (bots.length) updateBotStats();
      else {
        $('stat-running').textContent = lastKnownStatus.running;
        $('stat-runs').textContent = lastKnownStatus.totalRuns;
      }
      setRunButtons(lastKnownStatus.run);
      return;
    }
    statusEl.textContent = '⏳ Status আবার check হচ্ছে…';
    throw e;
  }
  if (!selectedRepo || selectedRepo.full_name !== repoName) return; // মাঝখানে repo বদলে গেছে
  if (runs === null) {
    lastKnownStatus = null;
    clearInterval(uptimeTimer);
    $('bot-uptime').textContent = '0h 0m';
    statusEl.textContent = '⚠️ আগে Workflow Setup করুন';
    setRunButtons(null);
    $('run-btn').disabled = true;
    return;
  }
  const active = runs.find(r => r.status === 'in_progress' || r.status === 'queued');
  const latest = runs[0];
  const running = runs.filter(r => r.status === 'in_progress' || r.status === 'queued').length;
  const total = totalRuns === null ? runs.length : totalRuns;
  if (!bots.length) {
    $('stat-running').textContent = running;
    $('stat-runs').textContent = total;
  }
  let statusText;
  let shownRun = null;
  const stopping = stoppingRepo === repoName;
  if (active && stopping) {
    statusText = '⏳ Bot বন্ধ হচ্ছে...';
    shownRun = active;
    setRunButtons(active);
    $('run-btn').disabled = true;
    $('stop-btn').disabled = true;
    $('restart-btn').disabled = true;
  } else if (active) {
    statusText = active.status === 'queued'
      ? '⏳ Bot শুরু হচ্ছে (queue-তে আছে)...'
      : '🟢 Bot চলছে';
    shownRun = active;
    setRunButtons(active);
  } else if (latest) {
    statusText = latest.conclusion === 'success' || latest.conclusion === 'cancelled'
      ? '⚪ Bot বন্ধ'
      : `🔴 Bot বন্ধ (${latest.conclusion || latest.status}) — Logs দেখুন`;
    shownRun = latest;
    setRunButtons(latest);
    $('stop-btn').disabled = true;
  } else {
    statusText = '⚪ Bot এখনো চালু হয়নি — RUN চাপুন';
    setRunButtons(null);
  }
  statusEl.textContent = statusText;
  lastKnownStatus = {
    repo: repoName,
    statusText,
    running,
    totalRuns: total,
    run: shownRun,
    startedAt: stopping ? null : continuousStartedAt(runs, active),
  };
  clearInterval(uptimeTimer);
  if (lastKnownStatus.startedAt) {
    tickUptime();
    uptimeTimer = setInterval(tickUptime, 30000);
  } else {
    $('bot-uptime').textContent = '0h 0m';
  }
}
async function refreshAll() {
  try {
    await checkSetup();
    await refreshStatus();
  } catch (e) { toast(e.message, 'error'); }
}
async function dispatchRun() {
  await dispatchRunFor(selectedRepo.full_name);
}
async function cancelActiveRuns() {
  await cancelActiveRunsFor(selectedRepo.full_name);
}
let singleActionBusy = false;
$('run-btn').addEventListener('click', async () => {
  if (singleActionBusy || !selectedRepo) return;
  singleActionBusy = true;
  const done = setBusy($('run-btn'), '⏳ চালু হচ্ছে...');
  try {
    await dispatchRun();
    toast('Bot run শুরু হচ্ছে 🚀 একটু অপেক্ষা করুন।', 'success');
    setTimeout(() => refreshStatus().catch(() => {}), 3000);
  } catch (e) {
    toast('Bot চালু করা যায়নি: ' + e.message, 'error');
    refreshStatus().catch(() => {});
  } finally { singleActionBusy = false; done(); refreshStatus().catch(() => {}); }
});
$('stop-btn').addEventListener('click', async () => {
  if (singleActionBusy || !selectedRepo) return;
  if (!await confirmModal('Bot বন্ধ করলে reply দেওয়া বন্ধ হয়ে যাবে। পরে RUN চাপলেই আবার চালু হবে।', { title: 'Bot বন্ধ করবেন?', okText: 'হ্যাঁ, বন্ধ করুন' })) return;
  singleActionBusy = true;
  stoppingRepo = selectedRepo.full_name;
  $('stop-btn').disabled = true;
  $('run-btn').disabled = true;
  $('restart-btn').disabled = true;
  $('bot-status').textContent = '⏳ Bot বন্ধ হচ্ছে...';
  $('bot-uptime').textContent = '0h 0m';
  clearInterval(uptimeTimer);
  try {
    await cancelActiveRuns();
    stoppingRepo = null;
    toast('Bot বন্ধ হয়েছে ✅', 'success');
    await refreshStatus().catch(() => {});
  } catch (e) {
    stoppingRepo = null;
    toast(e.message, 'error');
    refreshStatus().catch(() => {});
  } finally { singleActionBusy = false; }
});
$('restart-btn').addEventListener('click', async () => {
  if (singleActionBusy || !selectedRepo) return;
  singleActionBusy = true;
  $('restart-btn').disabled = true;
  stoppingRepo = selectedRepo.full_name;
  $('bot-status').textContent = '⏳ Bot বন্ধ হচ্ছে...';
  $('bot-uptime').textContent = '0h 0m';
  clearInterval(uptimeTimer);
  try {
    await cancelActiveRuns();
    stoppingRepo = null;
    await dispatchRun();
    toast('Bot restart হচ্ছে 🔄', 'success');
    setTimeout(() => refreshStatus().catch(() => {}), 3000);
  } catch (e) {
    stoppingRepo = null;
    toast(e.message, 'error');
    refreshStatus().catch(() => {});
  } finally { singleActionBusy = false; $('restart-btn').disabled = false; }
});
$('refresh-btn').addEventListener('click', async () => {
  const done = setBusy($('refresh-btn'), '⏳ দেখছি...');
  try { await refreshAll(); } finally { done(); }
});

// ---------- Multi-bot (আমার Bot গুলো) ----------
// এক GitHub account-এর অনেক repo/bot এক panel থেকে: প্রতিটা bot-এর নিজের
// repo-তে milon-bot.yml workflow চলে। WhatsApp-ও শুধু label — repo-র নিজের
// code-ই চলে, এখানে কোনো আলাদা WhatsApp integration নেই।
const BOT_TYPES = {
  telegram: { icon: '✈️', label: 'Telegram' },
  messenger: { icon: '💬', label: 'Messenger' },
  whatsapp: { icon: '🟢', label: 'WhatsApp' },
  other: { icon: '🤖', label: 'অন্যান্য' },
};
function botsStorageKey() {
  return 'mh_bots_' + (me ? me.login.toLowerCase() : 'guest');
}
function loadBots() {
  try {
    const parsed = JSON.parse(localStorage.getItem(botsStorageKey()) || '[]');
    bots = (Array.isArray(parsed) ? parsed : [])
      .filter(b => b && typeof b.repo === 'string' && b.repo.includes('/'))
      .slice(0, MAX_BOTS)
      .map(b => ({
        id: String(b.id || b.repo),
        repo: b.repo,
        type: BOT_TYPES[b.type] ? b.type : 'other',
        name: String(b.name || b.repo.split('/')[1] || b.repo),
      }));
  } catch { bots = []; }
}
function saveBots() {
  try { localStorage.setItem(botsStorageKey(), JSON.stringify(bots)); } catch { /* storage বন্ধ */ }
  reportStats(true);
}
function updateBotStats() {
  if (!bots.length) return;
  let running = 0;
  let total = 0;
  let anyTotal = false;
  for (const bot of bots) {
    const state = botStates.get(bot.id);
    if (!state) continue;
    if (state.kind === 'running' || state.kind === 'queued') running++;
    if (typeof state.totalRuns === 'number') { total += state.totalRuns; anyTotal = true; }
  }
  $('stat-running').textContent = running;
  if (anyTotal) $('stat-runs').textContent = total;
}
function renderBots() {
  $('bot-list-empty').classList.toggle('hidden', bots.length > 0);
  $('run-all-btn').disabled = !bots.length;
  $('stop-all-btn').disabled = !bots.length;
  $('bot-list').innerHTML = bots.map(bot => {
    const type = BOT_TYPES[bot.type];
    const state = botStates.get(bot.id) || { kind: 'checking', statusText: '⏳ Status check হচ্ছে…' };
    const running = state.kind === 'running' || state.kind === 'queued';
    const stopping = state.kind === 'stopping';
    const busy = botBusy.has(bot.id);
    return `<div class="mini-bot${running ? ' running' : ''}">
      <div class="mini-head">
        <span class="mini-avatar" aria-hidden="true">${type.icon}</span>
        <div class="mini-meta">
          <strong class="mini-name">${esc(bot.name)}</strong>
          <span class="muted small mini-repo">${type.label} • ${esc(bot.repo)}</span>
          <span class="mini-status${running ? ' on' : ''}">${esc(state.statusText)}</span>
          <span class="muted small">⏱ Uptime: <span data-bot-uptime="${esc(bot.id)}">${state.startedAt ? formatUptime(state.startedAt) : '0h 0m'}</span></span>
        </div>
      </div>
      <div class="mini-actions">
        <button class="btn start" data-bot-run="${esc(bot.id)}" ${running || stopping || busy || state.kind === 'noworkflow' || state.kind === 'checking' ? 'disabled' : ''}>▶ RUN</button>
        <button class="btn stop" data-bot-stop="${esc(bot.id)}" ${running && !busy ? '' : 'disabled'}>⏹ STOP</button>
        <button class="btn restart" data-bot-restart="${esc(bot.id)}" ${stopping || busy || state.kind === 'noworkflow' ? 'disabled' : ''}>🔄 RESTART</button>
      </div>
      <div class="mini-foot">
        ${state.kind === 'noworkflow'
          ? `<button class="btn primary small-btn" data-bot-setup="${esc(bot.id)}">🛠️ Workflow Setup করুন</button>`
          : ''}
        ${state.runUrl ? `<a class="logs-link" href="${esc(state.runUrl)}" target="_blank" rel="noopener">📄 Logs</a>` : ''}
        <a class="muted small" href="https://github.com/${esc(bot.repo)}/settings/secrets/actions" target="_blank" rel="noopener">🔑 Secrets</a>
        <button class="btn ghost small-btn remove-bot" data-bot-remove="${esc(bot.id)}">🗑️ বাদ দিন</button>
      </div>
    </div>`;
  }).join('');
  updateBotStats();
}
async function pollBot(bot) {
  let result;
  try {
    result = await latestRunsFor(bot.repo);
  } catch {
    // সাময়িক error — আগের status/uptime ধরে রাখুন, 0 করে দেবেন না
    const prev = botStates.get(bot.id);
    if (prev) botStates.set(bot.id, { ...prev, statusText: prev.statusText.replace(/ \(আবার check হচ্ছে…\)$/, '') + ' (আবার check হচ্ছে…)' });
    else botStates.set(bot.id, { kind: 'checking', statusText: '⏳ Status আবার check হচ্ছে…' });
    return;
  }
  if (result === null) {
    botStates.set(bot.id, { kind: 'noworkflow', statusText: '⚠️ আগে Workflow Setup করুন' });
    return;
  }
  const active = result.runs.find(r => r.status === 'in_progress' || r.status === 'queued');
  const latest = result.runs[0];
  const prev = botStates.get(bot.id);
  if (active && prev && prev.kind === 'stopping') {
    // STOP চাপা হয়েছে, GitHub এখনো run শেষ করেনি — "Bot চলছে" ফিরে আসবে না,
    // uptime-ও আর বাড়বে না।
    botStates.set(bot.id, {
      kind: 'stopping',
      statusText: '⏳ Bot বন্ধ হচ্ছে...',
      startedAt: null,
      runUrl: active.html_url,
      totalRuns: result.total,
    });
  } else if (active) {
    botStates.set(bot.id, {
      kind: active.status === 'queued' ? 'queued' : 'running',
      statusText: active.status === 'queued' ? '⏳ শুরু হচ্ছে (queue-তে আছে)...' : '🟢 Bot চলছে',
      startedAt: continuousStartedAt(result.runs, active),
      runUrl: active.html_url,
      totalRuns: result.total,
    });
  } else if (latest) {
    botStates.set(bot.id, {
      kind: 'stopped',
      statusText: latest.conclusion === 'success' || latest.conclusion === 'cancelled'
        ? '⚪ Bot বন্ধ'
        : `🔴 Bot বন্ধ (${latest.conclusion || latest.status}) — Logs দেখুন`,
      startedAt: null,
      runUrl: latest.html_url,
      totalRuns: result.total,
    });
  } else {
    botStates.set(bot.id, { kind: 'stopped', statusText: '⚪ Bot এখনো চালু হয়নি — RUN চাপুন', startedAt: null, totalRuns: result.total });
  }
}
async function pollBots() {
  if (!bots.length) return;
  await Promise.allSettled(bots.map(pollBot));
  renderBots();
}
function tickBotUptimes() {
  for (const bot of bots) {
    const state = botStates.get(bot.id);
    if (!state || !state.startedAt || (state.kind !== 'running' && state.kind !== 'queued')) continue;
    const el = document.querySelector(`[data-bot-uptime="${CSS.escape(bot.id)}"]`);
    if (el) el.textContent = formatUptime(state.startedAt);
  }
}

// Admin যাতে দেখতে পারেন কতজন user, কার কয়টা কোন ধরনের bot —
// approved user panel খুললে/ bot বদলালে নিজের bot list-টা ADMIN_REPO-তে
// একটা "Bot stats: username" issue-তে update করে দেয় (কোনো token/secret নয়)।
let lastStatsReport = 0;
async function reportStats(force) {
  if (!me || !isApproved()) return;
  if (!force && Date.now() - lastStatsReport < 5 * 60 * 1000) return;
  lastStatsReport = Date.now();
  const body = '```json\n' + JSON.stringify({
    user: me.login,
    updated: new Date().toISOString(),
    bots: bots.map(b => ({ repo: b.repo, type: b.type, name: b.name })),
  }) + '\n```';
  try {
    const key = 'mh_stats_issue_' + me.login.toLowerCase();
    let num = Number(localStorage.getItem(key) || 0);
    if (num) {
      await gh(`/repos/${ADMIN_REPO}/issues/${num}`, { method: 'PATCH', body: { body, state: 'open' } });
    } else {
      const created = await gh(`/repos/${ADMIN_REPO}/issues`, {
        method: 'POST', body: { title: `Bot stats: ${me.login}`, body },
      });
      if (created && created.number) localStorage.setItem(key, String(created.number));
    }
  } catch { /* stats না গেলেও panel চলবে */ }
}

function initBots() {
  loadBots();
  renderBots();
  clearInterval(botsPollTimer);
  clearInterval(botsUptimeTimer);
  pollBots().catch(() => {});
  botsPollTimer = setInterval(() => { if (!document.hidden) pollBots().catch(() => {}); }, 15000);
  reportStats(true);
  botsUptimeTimer = setInterval(tickBotUptimes, 30000);
}
$('add-bot-btn').addEventListener('click', () => {
  const repo = $('bot-repo-select').value;
  const type = $('bot-type-select').value;
  const name = $('bot-name-input').value.trim() || (repo ? repo.split('/')[1] : '');
  if (!repo) return toast('আগে repo বেছে নিন।', 'error');
  if (bots.length >= MAX_BOTS) return toast(`সর্বোচ্চ ${MAX_BOTS}টা bot যোগ করা যাবে। আগে একটা বাদ দিন।`, 'error');
  if (bots.some(b => b.repo.toLowerCase() === repo.toLowerCase())) {
    return toast('এই repo-র bot আগেই যোগ করা আছে।', 'error');
  }
  const bot = { id: repo + '#' + Date.now(), repo, type: BOT_TYPES[type] ? type : 'other', name };
  bots.push(bot);
  saveBots();
  $('bot-name-input').value = '';
  renderBots();
  toast(`"${name}" যোগ হয়েছে ✅`, 'success');
  pollBot(bot).then(renderBots).catch(() => {});
});
async function runBot(bot) {
  await dispatchRunFor(bot.repo);
  botStates.set(bot.id, { ...(botStates.get(bot.id) || {}), kind: 'queued', statusText: '⏳ Bot run শুরু হচ্ছে...', startedAt: null });
  renderBots();
  setTimeout(() => pollBots().catch(() => {}), 3000);
}
async function stopBot(bot) {
  // STOP চাপার সঙ্গে সঙ্গেই screen বদলে যাবে: "বন্ধ হচ্ছে", uptime 0h 0m।
  botStates.set(bot.id, { ...(botStates.get(bot.id) || {}), kind: 'stopping', statusText: '⏳ Bot বন্ধ হচ্ছে...', startedAt: null });
  renderBots();
  try {
    await cancelActiveRunsFor(bot.repo);
  } catch (e) {
    await pollBots().catch(() => {}); // সত্যি অবস্থাটাই দেখানো হবে
    throw e;
  }
  botStates.set(bot.id, { ...(botStates.get(bot.id) || {}), kind: 'stopped', statusText: '⚪ Bot বন্ধ', startedAt: null });
  renderBots();
  pollBots().catch(() => {});
}
let allActionBusy = false;
$('run-all-btn').addEventListener('click', async () => {
  if (allActionBusy) return;
  const targets = bots.filter(bot => {
    const state = botStates.get(bot.id);
    return state && state.kind === 'stopped' && !botBusy.has(bot.id);
  });
  if (!targets.length) return toast('চালু করার মতো বন্ধ bot নেই (workflow setup বাকি থাকলে আগে setup করুন)।');
  allActionBusy = true;
  const done = setBusy($('run-all-btn'), '⏳ সব চালু হচ্ছে...');
  let ok = 0;
  for (const bot of targets) {
    botBusy.add(bot.id);
    try { await runBot(bot); ok++; } catch (e) { toast(`${bot.name}: ${e.message}`, 'error'); }
    botBusy.delete(bot.id);
  }
  if (ok) toast(`${ok}টা bot চালু হচ্ছে 🚀`, 'success');
  allActionBusy = false;
  done();
  renderBots();
  setTimeout(() => pollBots().catch(() => {}), 3000);
});
$('stop-all-btn').addEventListener('click', async () => {
  if (allActionBusy) return;
  const targets = bots.filter(bot => {
    const state = botStates.get(bot.id);
    return state && (state.kind === 'running' || state.kind === 'queued') && !botBusy.has(bot.id);
  });
  if (!targets.length) return toast('বন্ধ করার মতো চলমান bot নেই।');
  if (!await confirmModal(`${targets.length}টা bot-ই বন্ধ হয়ে যাবে। পরে RUN চাপলেই আবার চালু হবে।`, { title: 'সব bot বন্ধ করবেন?', okText: 'হ্যাঁ, সব বন্ধ করুন' })) return;
  allActionBusy = true;
  const done = setBusy($('stop-all-btn'), '⏳ সব বন্ধ হচ্ছে...');
  let ok = 0;
  for (const bot of targets) {
    botBusy.add(bot.id);
    try { await stopBot(bot); ok++; } catch (e) { toast(`${bot.name}: ${e.message}`, 'error'); }
    botBusy.delete(bot.id);
  }
  if (ok) toast(`${ok}টা bot বন্ধ হয়েছে ✅`, 'success');
  allActionBusy = false;
  done();
  renderBots();
  pollBots().catch(() => {});
});
document.addEventListener('click', async e => {
  const runBtn = e.target.closest('[data-bot-run]');
  const stopBtn = e.target.closest('[data-bot-stop]');
  const restartBtn = e.target.closest('[data-bot-restart]');
  const setupBtn = e.target.closest('[data-bot-setup]');
  const removeBtn = e.target.closest('[data-bot-remove]');
  const id = (runBtn || stopBtn || restartBtn || setupBtn || removeBtn || {}).dataset &&
    (runBtn?.dataset.botRun || stopBtn?.dataset.botStop || restartBtn?.dataset.botRestart ||
     setupBtn?.dataset.botSetup || removeBtn?.dataset.botRemove);
  if (!id) return;
  const bot = bots.find(b => b.id === id);
  if (!bot || botBusy.has(bot.id)) return;
  botBusy.add(bot.id);
  try {
    if (runBtn) {
      runBtn.disabled = true;
      await runBot(bot);
      toast(`"${bot.name}" run শুরু হচ্ছে 🚀`, 'success');
    } else if (stopBtn) {
      if (!await confirmModal(`"${bot.name}" বন্ধ করলে reply দেওয়া বন্ধ হয়ে যাবে। পরে RUN চাপলেই আবার চালু হবে।`, { title: 'Bot বন্ধ করবেন?', okText: 'হ্যাঁ, বন্ধ করুন' })) return;
      stopBtn.disabled = true;
      await stopBot(bot);
      toast(`"${bot.name}" বন্ধ হয়েছে ✅`, 'success');
    } else if (restartBtn) {
      restartBtn.disabled = true;
      botStates.set(bot.id, { ...(botStates.get(bot.id) || {}), kind: 'stopping', statusText: '⏳ Bot বন্ধ হচ্ছে...', startedAt: null });
      renderBots();
      await cancelActiveRunsFor(bot.repo);
      await runBot(bot);
      toast(`"${bot.name}" restart হচ্ছে 🔄`, 'success');
    } else if (setupBtn) {
      setupBtn.disabled = true;
      setupBtn.textContent = '⏳ Setup হচ্ছে...';
      await setupWorkflowFor(bot.repo, branchOf(bot.repo));
      toast(`"${bot.name}"-এর workflow setup হয়ে গেছে ✅ এখন RUN চাপুন।`, 'success');
      await pollBots();
    } else if (removeBtn) {
      if (!await confirmModal(`"${bot.name}" শুধু এই তালিকা থেকে বাদ যাবে। Repo বা চলমান bot মুছবে না।`, { title: 'তালিকা থেকে বাদ দেবেন?', okText: 'হ্যাঁ, বাদ দিন' })) return;
      bots = bots.filter(b => b.id !== bot.id);
      botStates.delete(bot.id);
      saveBots();
      renderBots();
      toast(`"${bot.name}" বাদ দেওয়া হয়েছে।`, 'success');
    }
  } catch (err) {
    toast(err.message, 'error');
    pollBots().catch(() => {});
  } finally {
    botBusy.delete(bot.id);
    renderBots();
  }
});

// ---------- Admin ----------
function renderApproved() {
  $('admin-approved').innerHTML =
    `<div>👑 Admin: ${approval.admins.map(n => '@' + esc(n)).join(', ') || '—'}</div>` +
    `<div>✅ Approved (${approval.approved.length}): ${approval.approved.map(n => '@' + esc(n)).join(', ') || '—'}</div>`;
}
function adminErrorHtml(message) {
  return `<p class="msg err">${esc(message)}</p>` +
    '<button class="btn ghost" data-admin-retry="1">🔄 আবার চেষ্টা করুন</button>';
}

async function renderAdminStats(issues) {
  const el = $('admin-stats');
  if (!el) return;
  const reports = [];
  for (const i of (Array.isArray(issues) ? issues : [])) {
    if (i.pull_request || !/^Bot stats:\s*/i.test(i.title)) continue;
    try {
      const m = String(i.body || '').match(/```json\s*([\s\S]*?)```/);
      const data = JSON.parse(m[1]);
      if (data && data.user) reports.push(data);
    } catch { /* ভাঙা report বাদ */ }
  }
  const counts = { telegram: 0, messenger: 0, whatsapp: 0, other: 0 };
  let totalBots = 0;
  for (const r of reports) for (const b of (r.bots || [])) {
    totalBots++;
    counts[BOT_TYPES[b.type] ? b.type : 'other']++;
  }
  let html = `<div>👥 মোট Approved User: <strong>${approval.approved.length}</strong> জন</div>` +
    `<div>🤖 মোট Bot: <strong>${totalBots}</strong>টা — ✈️ Telegram ${counts.telegram}টা, 💬 Messenger ${counts.messenger}টা, 🟢 WhatsApp ${counts.whatsapp}টা, 🤖 অন্যান্য ${counts.other}টা</div>`;
  if (!reports.length) {
    html += '<div>এখনো কোনো user-এর bot report আসেনি। User panel খুললেই এখানে দেখাবে।</div>';
  }
  el.innerHTML = html + reports.map(r => `
    <div class="request-row"><div><strong>@${esc(r.user)}</strong>
      <div class="muted small">${(r.bots || []).length}টা bot · শেষ দেখা: ${esc(Number.isFinite(new Date(r.updated).getTime()) ? new Date(r.updated).toLocaleString() : 'জানা নেই')}</div>
      ${(r.bots || []).map(b => { const t = BOT_TYPES[b.type] || BOT_TYPES.other; return `<div class="mini-bot"><div class="mini-head"><span class="mini-avatar" aria-hidden="true">${t.icon}</span><div class="mini-meta"><strong class="mini-name">${esc(b.name || b.repo)}</strong><span class="muted small mini-repo">${t.label} • ${esc(b.repo)}</span><span class="mini-status" data-admin-bot="${esc(b.repo)}">⏳ status দেখছি...</span><span class="muted small">👤 Owner: @${esc(r.user)}</span></div></div></div>`; }).join('')}
    </div></div>`).join('');
  // প্রতিটা bot-এর চলমান অবস্থা ও কতক্ষণ ধরে চলছে (public repo হলে দেখা যাবে)
  for (const r of reports) for (const b of (r.bots || [])) {
    gh(`/repos/${b.repo}/actions/workflows/${WORKFLOW_FILE}/runs?per_page=30`).then(data => {
      const runs = (data && data.workflow_runs) || [];
      const run = runs[0];
      const activeRun = runs.find(r => r.status === 'in_progress' || r.status === 'queued');
      document.querySelectorAll(`[data-admin-bot="${CSS.escape(b.repo)}"]`).forEach(node => {
        node.textContent = !run ? 'এখনো run হয়নি'
          : run.status === 'in_progress' ? `🟢 চলছে · ⏱ ${formatUptime(continuousStartedAt(runs, activeRun || run))}`
          : run.status === 'queued' ? '⏳ লাইনে আছে'
          : `🔴 বন্ধ (শেষ run: ${new Date(run.created_at).toLocaleString()})`;
      });
    }).catch(() => {
      document.querySelectorAll(`[data-admin-bot="${CSS.escape(b.repo)}"]`).forEach(node => {
        node.textContent = 'status দেখা যাচ্ছে না (private repo হতে পারে)';
      });
    });
  }
}

let adminLoading = false;
async function loadAdmin() {
  if (adminLoading) return;
  adminLoading = true;
  try { await loadAdminInner(); } finally { adminLoading = false; }
}
async function loadAdminInner() {
  // এক অংশ fail হলেও Admin Panel দেখাবে, অন্য অংশ ঠিকমতো load হবে
  $('admin-card').classList.remove('hidden');
  const [approvalResult, issuesResult] = await Promise.allSettled([
    loadApproval(),
    gh(`/repos/${ADMIN_REPO}/issues?state=open&per_page=100&t=${Date.now()}`, { noCache: true }),
  ]);
  if (approvalResult.status === 'fulfilled') renderApproved();
  else $('admin-approved').innerHTML = adminErrorHtml(approvalResult.reason.message);
  if (issuesResult.status === 'rejected') {
    $('admin-requests').innerHTML = adminErrorHtml('Request list load হয়নি: ' + issuesResult.reason.message);
    return;
  }
  const issues = issuesResult.value;
  renderAdminStats(issues).catch(() => {});
  const requests = (Array.isArray(issues) ? issues : [])
    .filter(i => !i.pull_request && /^Access request:\s*/i.test(i.title))
    .map(i => ({
      number: i.number,
      username: i.title.replace(/^Access request:\s*/i, '').trim(),
      url: i.html_url,
    }))
    .filter(r => r.username)
    .filter(r => !approval.approved.some(n => n.toLowerCase() === r.username.toLowerCase()));
  const badge = $('admin-pending-count'); if (badge) badge.textContent = requests.length;
  $('admin-requests').innerHTML = requests.length ? requests.map(r => `
    <div class="request-row">
      <div><strong>@${esc(r.username)}</strong>
        <div class="muted small"><a href="${esc(r.url)}" target="_blank" rel="noopener">Request #${r.number}</a></div></div>
      <div class="row">
        <button class="btn start" data-approve="${esc(r.username)}" data-issue="${r.number}">✅ Approve</button>
        <button class="btn stop" data-reject="${r.number}">❌ Reject</button>
      </div>
    </div>`).join('')
    : '<p class="muted">নতুন কোনো request নেই।</p>';
}
$('admin-refresh').addEventListener('click', async () => {
  const done = setBusy($('admin-refresh'), '⏳ দেখছি...');
  try { await loadAdmin(); } catch (e) { toast(e.message, 'error'); } finally { done(); }
});
document.addEventListener('click', async e => {
  if (e.target.closest('[data-admin-retry]')) {
    loadAdmin().catch(err => toast(err.message, 'error'));
    return;
  }
  const approveBtn = e.target.closest('[data-approve]');
  const rejectBtn = e.target.closest('[data-reject]');
  const row = (approveBtn || rejectBtn) && (approveBtn || rejectBtn).closest('.request-row');
  const updateBadge = () => {
    const badge = $('admin-pending-count');
    if (badge) badge.textContent = document.querySelectorAll('#admin-requests .request-row').length;
  };
  try {
    if (approveBtn) {
      const username = approveBtn.dataset.approve;
      const sibling = row && row.querySelector('[data-reject]');
      approveBtn.disabled = true;
      if (sibling) sibling.disabled = true;
      approveBtn.textContent = '⏳ Approve হচ্ছে...';
      const sha = approvalSha || await loadApproval();
      const previousApproved = approval.approved;
      approval.approved = normalizeNames([...approval.approved, username]);
      approval.admins = normalizeNames(approval.admins);
      let put;
      try {
        put = await gh(`/repos/${ADMIN_REPO}/contents/approved.json`, {
          method: 'PUT',
          body: {
            message: `Approve @${username}`,
            content: b64encodeUtf8(JSON.stringify(approval, null, 2) + '\n'),
            sha,
          },
        });
      } catch (e) {
        approval.approved = previousApproved; // fail হলে মিথ্যা approved দেখাবে না
        approveBtn.disabled = false;
        approveBtn.textContent = '✅ Approve';
        if (sibling) sibling.disabled = false;
        throw e;
      }
      if (put && put.content && put.content.sha) approvalSha = put.content.sha;
      // Button সাথে সাথে সরিয়ে দেওয়া হয়, issue বন্ধ হয় পেছনে
      if (row) row.remove();
      updateBadge();
      renderApproved();
      toast(`@${username} approved ✅`, 'success');
      gh(`/repos/${ADMIN_REPO}/issues/${approveBtn.dataset.issue}`, {
        method: 'PATCH', body: { state: 'closed' },
      }).catch(() => {});
    } else if (rejectBtn) {
      const sibling = row && row.querySelector('[data-approve]');
      rejectBtn.disabled = true;
      if (sibling) sibling.disabled = true;
      rejectBtn.textContent = '⏳ Reject হচ্ছে...';
      try {
        await gh(`/repos/${ADMIN_REPO}/issues/${rejectBtn.dataset.reject}`, {
          method: 'PATCH', body: { state: 'closed' },
        });
      } catch (e) {
        rejectBtn.disabled = false;
        rejectBtn.textContent = '❌ Reject';
        if (sibling) sibling.disabled = false;
        throw e;
      }
      if (row) row.remove();
      updateBadge();
      toast('Request reject করা হয়েছে।', 'success');
    }
  } catch (err) { toast(err.message, 'error'); }
});

// Tab-এ ফিরে এলেই সঙ্গে সঙ্গে নতুন status — পুরোনো তথ্য দেখাবে না
document.addEventListener('visibilitychange', () => {
  if (document.hidden || !me || !isApproved()) return;
  if (selectedRepo) refreshStatus().catch(() => {});
  if (bots.length) pollBots().catch(() => {});
  if (isAdmin()) loadAdmin().catch(() => {});
});

// এই device-এ token save থাকলে page খুললেই সরাসরি login
if (token) login();
