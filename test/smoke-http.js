// ---------------------------------------------------------------------------
// smoke-http.js — black-box HTTP smoke + regression test for the real server.
//
// Spawns `node server.js` on a throwaway port with an isolated data dir, then
// exercises every main endpoint and records status codes + response shapes so a
// before/after comparison proves there are no functional regressions.
//
//   node test/smoke-http.js               # functional checks + security probes
//   SMOKE_LIVE=1 node test/smoke-http.js  # also runs one REAL compare + judge
//                                         # (Gemini 3.5 Flash / Flash-Lite on Vertex AI)
//   SMOKE_JSON=out.json node test/smoke-http.js   # also write results as JSON
//   SMOKE_BASELINE=1 node test/smoke-http.js      # security probes informational only
//
// Functional checks FAIL the process (exit 1). Security probes are assertions too:
// a VULNERABLE result fails the run (this is the CI gate before deploy). Set
// SMOKE_BASELINE=1 to keep the old informational behaviour (VULNERABLE / PROTECTED
// is reported but never fails), so the same script can be run on a pre-fix
// baseline for a before/after comparison.
// ---------------------------------------------------------------------------

const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');

const ROOT = path.join(__dirname, '..');
const PORT = Number(process.env.SMOKE_PORT || 18765);
const LIVE = process.env.SMOKE_LIVE === '1';
// SMOKE_BASELINE=1: security probes report but never fail (pre-fix baseline runs).
const BASELINE = process.env.SMOKE_BASELINE === '1';
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'llmc-smoke-'));

const results = [];   // functional
const probes = [];    // security (assertions unless SMOKE_BASELINE=1)
let failed = 0;

function lanIp() {
  for (const list of Object.values(os.networkInterfaces())) {
    for (const ni of list || []) if (ni.family === 'IPv4' && !ni.internal) return ni.address;
  }
  return null;
}

function shape(v) {
  if (Array.isArray(v)) return `array(${v.length})`;
  if (v && typeof v === 'object') return '{' + Object.keys(v).sort().join(',') + '}';
  return typeof v;
}

async function req(method, p, { body, headers = {}, host = '127.0.0.1', raw } = {}) {
  const url = `http://${host}:${PORT}${p}`;
  const h = { ...headers };
  let payload;
  if (raw != null) { payload = raw; h['Content-Type'] = h['Content-Type'] || 'application/json'; }
  else if (body !== undefined) { payload = JSON.stringify(body); h['Content-Type'] = 'application/json'; }
  const t0 = Date.now();
  const r = await fetch(url, { method, headers: h, body: payload, redirect: 'manual' });
  const text = await r.text();
  let json = null;
  try { json = JSON.parse(text); } catch (_) { /* not json */ }
  return { status: r.status, headers: r.headers, text, json, ms: Date.now() - t0 };
}

function check(name, cond, info) {
  const ok = !!cond;
  if (!ok) failed++;
  results.push({ name, ok, ...info });
  console.log(`${ok ? '✓' : '✗'} ${name}${info && info.status != null ? `  [${info.status}]` : ''}${info && info.shape ? '  ' + info.shape : ''}`);
}
// Security probe. `vulnerable` true = the control is missing. Outside SMOKE_BASELINE=1 a
// vulnerable result is a failed check (counts toward the exit code), so a regression can
// never ship through CI as a mere warning (review finding 9.1).
function probe(name, vulnerable, detail) {
  probes.push({ name, result: vulnerable ? 'VULNERABLE' : 'PROTECTED', detail });
  if (!BASELINE) return check(name, !vulnerable, { status: detail });
  console.log(`  ${vulnerable ? '!! VULNERABLE' : '   PROTECTED '}  ${name}${detail ? '  - ' + detail : ''}`);
}

// ---- tiny fixture builders (no deps) ----
function zipOf(entries) {
  // entries: [{ name, data:Buffer, method:0|8 }]
  const locals = [];
  for (const e of entries) {
    const comp = e.method === 8 ? zlib.deflateRawSync(e.data) : e.data;
    const nameBuf = Buffer.from(e.name, 'utf8');
    const hdr = Buffer.alloc(30);
    hdr.writeUInt32LE(0x04034b50, 0);
    hdr.writeUInt16LE(20, 4);
    hdr.writeUInt16LE(0, 6);
    hdr.writeUInt16LE(e.method, 8);
    hdr.writeUInt32LE(0, 14);                // crc (unused by our extractor)
    hdr.writeUInt32LE(comp.length, 18);
    hdr.writeUInt32LE(e.data.length, 22);
    hdr.writeUInt16LE(nameBuf.length, 26);
    hdr.writeUInt16LE(0, 28);
    locals.push(hdr, nameBuf, comp);
  }
  return Buffer.concat(locals);
}
const PNG_1x1 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
function tinyPdf(text) {
  const content = `BT /F1 12 Tf 72 712 Td (${text}) Tj ET`;
  const stream = zlib.deflateSync(Buffer.from(content, 'latin1'));
  return Buffer.concat([
    Buffer.from('%PDF-1.4\n1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj\n3 0 obj << /Type /Page /Parent 2 0 R /Contents 4 0 R >> endobj\n4 0 obj << /Length ' + stream.length + ' /Filter /FlateDecode >>\nstream\n', 'latin1'),
    stream,
    Buffer.from('\nendstream endobj\ntrailer << /Root 1 0 R >>\n%%EOF\n', 'latin1'),
  ]);
}

async function waitUp() {
  for (let i = 0; i < 80; i++) {
    try { const r = await fetch(`http://127.0.0.1:${PORT}/api/auth/status`); if (r.ok) return true; } catch (_) { /* not yet */ }
    await new Promise((r) => setTimeout(r, 250));
  }
  return false;
}

(async () => {
  // Offline upstream mock (not in LIVE mode): answers Vertex Gemini streaming calls so the
  // run-path sandbox probe (SEC-02b) can push model "output" through the real /api/run ->
  // agent -> runner.runTests grading path, and blocks every other external host. Round 1
  // returns code that tries to reach the host `process`; round 2 (the self-fix prompt,
  // which quotes the failing test's `got ...` value) echoes that prompt back inside the code
  // block so the test can read what the sandbox actually produced.
  const preload = path.join(tmp, 'mock-upstream.js');
  fs.writeFileSync(preload, `
    const realFetch = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
      const u = new URL(String(url));
      if (u.hostname === '127.0.0.1' || u.hostname === 'localhost') return realFetch(url, init);
      if (/(^|\\.)aiplatform\\.googleapis\\.com$/.test(u.hostname) && u.pathname.includes(':streamGenerateContent')) {
        let contents = [];
        try { contents = JSON.parse((init && init.body) || '{}').contents || []; } catch (_) { contents = []; }
        const lastUser = [...contents].reverse().find((c) => c && c.role === 'user');
        const lastText = lastUser && Array.isArray(lastUser.parts) ? lastUser.parts.map((p) => p.text || '').join('\\n') : '';
        let code;
        if (/failed these hidden test cases/.test(lastText)) {
          const echo = lastText.replace(/\\r?\\n/g, ' | ').replace(/\\x60/g, "'").slice(0, 1500);
          code = '// FIXMSG: ' + echo + '\\nfunction syncCrdtDocument() { return "round2"; }';
        } else {
          code = 'function syncCrdtDocument() { return typeof this.constructor.constructor("return process")().pid; }';
        }
        const chunk = { candidates: [{ content: { parts: [{ text: '\\x60\\x60\\x60javascript\\n' + code + '\\n\\x60\\x60\\x60' }] } }], usageMetadata: { promptTokenCount: 1200, candidatesTokenCount: 80 } };
        return new Response('data: ' + JSON.stringify(chunk) + '\\n\\n', { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
      }
      throw new Error('blocked in test: ' + u.hostname);
    };
  `);
  const env = {
    ...process.env,
    PORT: String(PORT),
    HOST: '0.0.0.0',                // so the LAN-IP auth probe can reach it
    APP_DATA_DIR: tmp,
    AUTH_DATA_DIR: path.join(tmp, 'auth'),
    ENABLE_WEB_GAME: '0',
    // Code execution is opt-in (review 3.3); the functional /api/execute checks and the
    // SEC-02 / SEC-03 probes need it on.
    ENABLE_CODE_EXEC: '1',
    // A host allow-list is configured on purpose: SEC-01d/e prove it never applies to a
    // non-loopback peer (review 3.3).
    LOCAL_AUTO_AUTH_HOSTS: 'smoke-allowed.example',
    SMOKE_CANARY_SECRET_TOKEN: 'canary-should-not-leak',
    ...(LIVE ? {} : {
      GLOBAL_KEYS_ENABLED: '0', GCP_PROJECT_ID: '', GCLOUD_TOKEN_AUTOMINT: '0',
      AGENT_PLATFORM_GEMINI_AUTH: 'apikey', AGENT_PLATFORM_API_KEY: 'vertex-smoke-canary-0123456789',
      NODE_OPTIONS: `--require ${preload}`,
    }),
  };
  delete env.K_SERVICE;
  delete env.ANTIGRAVITY_SIDECAR_WEB_PORT;
  const srv = spawn(process.execPath, ['server.js'], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let srvLog = '';
  srv.stdout.on('data', (d) => { srvLog += d; });
  srv.stderr.on('data', (d) => { srvLog += d; });
  const stop = () => { try { srv.kill('SIGTERM'); } catch (_) { /* ignore */ } };
  process.on('exit', stop);

  if (!(await waitUp())) { console.error('server did not start\n' + srvLog); process.exit(1); }

  // ---------------- FUNCTIONAL ----------------
  const pkgVersion = require('../package.json').version;
  let r = await req('GET', '/login');
  check('GET /login serves HTML with version badge', r.status === 200 && /<html|<!doctype/i.test(r.text) && r.text.includes(`id="loginAppVersion" class="head-version">v${pkgVersion}</span>`), { status: r.status });

  r = await req('GET', '/api/auth/status');
  check('GET /api/auth/status', r.status === 200 && r.json && 'authenticated' in r.json && 'setupRequired' in r.json, { status: r.status, shape: shape(r.json) });

  r = await req('POST', '/api/auth/login', { body: { username: 'nobody', password: 'wrong-password-123' } });
  check('POST /api/auth/login bad creds -> 401 generic', r.status === 401 && r.json && /Invalid username or password/.test(r.json.error), { status: r.status, shape: shape(r.json) });

  r = await req('GET', '/');
  check('GET / (index, loopback auto-auth)', r.status === 200 && /app\.js/.test(r.text), { status: r.status });
  const csp = r.headers.get('content-security-policy') || '';
  check('Security headers on /', /default-src 'self'/.test(csp) && r.headers.get('x-content-type-options') === 'nosniff', { status: r.status });
  const rootCc = r.headers.get('cache-control') || '';
  check(
    'Zero-cache headers + content-hash cache-busters on /',
    /no-store/.test(rootCc) && !/immutable/.test(rootCc) && /styles\.css\?v=[0-9.]+-[0-9a-f]{10}/.test(r.text) && /app\.js\?v=[0-9.]+-[0-9a-f]{10}/.test(r.text),
    { status: r.status }
  );

  r = await req('GET', '/app.js?v=1.0.34');
  const appCc = r.headers.get('cache-control') || '';
  check('GET /app.js?v=... (no-store, never immutable)', r.status === 200 && r.text.length > 10000 && /no-store/.test(appCc) && !/immutable/.test(appCc), { status: r.status });

  r = await req('GET', '/api/config');
  const cfgKeys = ['catalog', 'codeExec', 'keysPresent', 'me', 'models', 'tasks', 'webGame'];
  check('GET /api/config', r.status === 200 && r.json && cfgKeys.every((k) => k in r.json) && r.json.catalog.length > 5 && r.json.tasks.length > 5, { status: r.status, shape: shape(r.json) });
  const cfg = r.json || {};

  r = await req('GET', '/api/image-arena/config');
  check('GET /api/image-arena/config (Nano Banana 2 Lite, 2, 2.1, Pro & OpenAI GPT Image 2/2.5/2.6)', r.status === 200 && r.json && r.json.ok && Array.isArray(r.json.catalog) && r.json.catalog.length === 9 && Array.isArray(r.json.packs) && r.json.packs.length === 6, { status: r.status, shape: shape(r.json) });

  r = await req('GET', '/api/me/preferences');
  check('GET /api/me/preferences', r.status === 200 && r.json && r.json.ok && 'preferences' in r.json, { status: r.status });

  r = await req('POST', '/api/me/preferences', {
    body: {
      taskId: 'custom',
      slots: [{ slot: 'A', catalogId: 'gemini-3.8-flash', effort: 'high' }],
    },
  });
  check('POST /api/me/preferences updates slots', r.status === 200 && r.json && r.json.ok && Array.isArray(r.json.preferences.slots) && r.json.preferences.slots[0].catalogId === 'gemini-3.8-flash', { status: r.status });

  r = await req('GET', '/api/config');
  check('GET /api/config reflects updated preferences & lastModels', r.status === 200 && r.json && r.json.me && Array.isArray(r.json.me.lastModels) && r.json.me.lastModels[0].catalogId === 'gemini-3.8-flash', { status: r.status });

  r = await req('GET', '/api/history');
  check('GET /api/history', r.status === 200 && r.json && Array.isArray(r.json.runs), { status: r.status, shape: shape(r.json) });

  r = await req('GET', '/api/history/doesnotexist');
  check('GET /api/history/:id unknown -> 404', r.status === 404, { status: r.status, shape: shape(r.json) });

  r = await req('GET', '/api/history/doesnotexist/pdf');
  check('GET /api/history/:id/pdf unknown -> 404', r.status === 404, { status: r.status, shape: shape(r.json) });

  r = await req('POST', '/api/export-pdf', {
    body: {
      taskId: 'custom',
      taskTitle: 'Smoke PDF Test',
      prompt: 'Compare latency and cost.',
      models: [{ slot: 'A', label: 'Gemini 3.8 Flash', provider: 'agentplatform', model: 'gemini-3.8-flash-preview' }],
      results: { A: { slot: 'A', label: 'Gemini 3.8 Flash', promptTokens: 50, completionTokens: 120, reasoningTokens: 20, totalTokens: 170, wallMs: 850, tokensPerSec: 141.2, costUsd: 0.0004, code: 'Smoke PDF response body.' } },
    },
  });
  check('POST /api/export-pdf generates %PDF-1.4 document', r.status === 200 && /^%PDF-1\.4/.test(r.text) && /application\/pdf/i.test(r.headers.get('content-type') || ''), { status: r.status, shape: `pdf(${r.text.length}B)` });

  r = await req('GET', '/api/history/..%2F..%2Fetc%2Fpasswd');
  check('GET /api/history/:id traversal -> 404', r.status === 404, { status: r.status });

  r = await req('POST', '/api/run', { raw: '{bad json' });
  check('Invalid JSON -> 400 {type:error}', r.status === 400 && r.json && r.json.type === 'error', { status: r.status, shape: shape(r.json) });

  const txt = Buffer.from('hello,world\n1,2\n').toString('base64');
  r = await req('POST', '/api/attachments/inspect', { body: { attachments: [{ name: 'a.csv', mimeType: 'text/csv', data: txt }] } });
  const a0 = r.json && r.json.attachments && r.json.attachments[0];
  check('inspect: CSV -> text', r.status === 200 && a0 && a0.kind === 'text' && a0.extractedChars > 0 && /^[0-9a-f]{40}$/.test(a0.sha1), { status: r.status, shape: shape(a0) });
  const csvSha1 = a0 && a0.sha1;

  r = await req('POST', '/api/attachments/inspect', { body: { attachments: [{ name: 'p.png', mimeType: 'image/png', data: PNG_1x1 }] } });
  check('inspect: PNG -> image', r.status === 200 && r.json.attachments[0].kind === 'image', { status: r.status });
  check('inspect: small PNG keeps its shape (no fitScaled/claudeScaled fields)', r.status === 200 && !('fitScaled' in r.json.attachments[0]) && !('claudeScaled' in r.json.attachments[0]), { status: r.status, shape: shape(r.json && r.json.attachments[0]) });

  // Round 7: a >30,000-OpenAI-patch photo (7952×5304 = 41,334 patches) with a browser-made
  // fit copy (6764×4512 = 29,892 patches). Synthetic SOF0 headers — no real photo in CI.
  const jpegHdr = (w, h, tail) => Buffer.concat([
    Buffer.from([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08, h >> 8, h & 255, w >> 8, w & 255, 0x03, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1]),
    Buffer.alloc(tail, 7), Buffer.from([0xff, 0xd9]),
  ]).toString('base64');
  const bigJ = jpegHdr(7952, 5304, 60000);
  const fitJ = jpegHdr(6764, 4512, 30000);
  r = await req('POST', '/api/attachments/inspect', { body: { attachments: [{ name: 'land.jpg', mimeType: 'image/jpeg', data: bigJ, fitDataBase64: fitJ, fitMimeType: 'image/jpeg' }] } });
  check('inspect: >30k-patch JPEG + fit copy -> fitScaled:true', r.status === 200 && r.json.attachments[0].kind === 'image' && r.json.attachments[0].fitScaled === true, { status: r.status, shape: shape(r.json && r.json.attachments[0]) });
  r = await req('POST', '/api/attachments/inspect', { body: { attachments: [{ name: 'ok.jpg', mimeType: 'image/jpeg', data: jpegHdr(4000, 3000, 60000), fitDataBase64: fitJ, fitMimeType: 'image/jpeg' }] } });
  check('inspect: unneeded fit copy dropped (original within budget), no error', r.status === 200 && r.json.attachments[0].kind === 'image' && !('fitScaled' in r.json.attachments[0]), { status: r.status, shape: shape(r.json && r.json.attachments[0]) });

  const docZip = zipOf([
    { name: 'notes.txt', data: Buffer.from('stored entry text'), method: 0 },
    { name: 'word/document.xml', data: Buffer.from('<w:document><w:p>Deflated DOCX paragraph</w:p></w:document>'), method: 8 },
  ]);
  r = await req('POST', '/api/attachments/inspect', { body: { attachments: [{ name: 'x.zip', mimeType: 'application/zip', data: docZip.toString('base64') }] } });
  check('inspect: ZIP (stored+deflate) -> text', r.status === 200 && r.json.attachments[0].kind === 'text' && r.json.attachments[0].extractedChars > 20, { status: r.status, shape: `extractedChars=${r.json && r.json.attachments[0].extractedChars}` });

  r = await req('POST', '/api/attachments/inspect', { body: { attachments: [{ name: 'd.pdf', mimeType: 'application/pdf', data: tinyPdf('Quarterly revenue grew twelve percent').toString('base64') }] } });
  const pdf0 = r.json && r.json.attachments[0];
  check('inspect: PDF -> pdf w/ text', r.status === 200 && pdf0.kind === 'pdf' && pdf0.pageCount === 1 && pdf0.extractedChars > 20, { status: r.status, shape: `pages=${pdf0 && pdf0.pageCount} chars=${pdf0 && pdf0.extractedChars}` });

  r = await req('POST', '/api/attachments/inspect', { body: { attachments: [{ name: 'e.txt', data: '' }] } });
  check('inspect: empty file -> empty', r.status === 200 && r.json.attachments[0].kind === 'empty', { status: r.status });

  r = await req('POST', '/api/judge', { body: { judge: 'not-a-model', entries: [] } });
  check('judge: bad judge -> 400', r.status === 400 && r.json && r.json.error, { status: r.status });

  const judgeId = (cfg.catalog || []).find((c) => c.id === 'gemini-3.5-flash-lite') ? 'gemini-3.5-flash-lite' : (cfg.catalog || [])[0] && cfg.catalog[0].id;
  r = await req('POST', '/api/judge', { body: { judge: judgeId, entries: [{ slot: 'A', label: 'x', text: 'only one' }] } });
  check('judge: <2 entries -> 400', r.status === 400 && /two/.test((r.json && r.json.error) || ''), { status: r.status });

  r = await req('POST', '/api/execute', { body: { language: 'python', code: 'print("hi from python")', taskId: 'hanoi-python' } });
  check('execute: python program', r.status === 200 && r.json && r.json.kind === 'program' && /hi from python/.test(r.json.stdout), { status: r.status, shape: shape(r.json) });

  const crdtCode = `function syncCrdtDocument(localState, operations, options = {}) {
    const state = JSON.parse(JSON.stringify(localState));
    state.clock = state.clock || {}; state.characters = state.characters || []; state.attributes = state.attributes || {};
    let operationsApplied = 0, tombstonesPurged = 0;
    (operations || []).forEach(op => {
      if (op.origin && op.seq !== undefined) state.clock[op.origin] = Math.max(state.clock[op.origin] || 0, op.seq);
      if (op.type === "INSERT") {
        const charObj = { id: op.charId, char: op.char, afterId: op.afterId || null, beforeId: op.beforeId || null, deleted: false };
        let insertIdx = 0;
        if (op.afterId) {
          const afterIdx = state.characters.findIndex(c => c.id.replica === op.afterId.replica && c.id.seq === op.afterId.seq);
          insertIdx = afterIdx !== -1 ? afterIdx + 1 : state.characters.length;
        }
        while (insertIdx < state.characters.length) {
          const nextChar = state.characters[insertIdx];
          if (op.afterId && (!nextChar.afterId || nextChar.afterId.replica !== op.afterId.replica || nextChar.afterId.seq !== op.afterId.seq)) break;
          if (charObj.id.replica < nextChar.id.replica) insertIdx++; else break;
        }
        if (!state.characters.some(c => c.id.replica === charObj.id.replica && c.id.seq === charObj.id.seq)) { state.characters.splice(insertIdx, 0, charObj); operationsApplied++; }
      } else if (op.type === "DELETE") {
        const target = state.characters.find(c => c.id.replica === op.charId.replica && c.id.seq === op.charId.seq);
        if (target && !target.deleted) { target.deleted = true; operationsApplied++; }
      } else if (op.type === "SET_ATTR") {
        const existing = state.attributes[op.attrKey], ts = op.timestamp || 0;
        if (!existing || ts > existing.timestamp || (ts === existing.timestamp && op.origin > existing.replica)) { state.attributes[op.attrKey] = { value: op.attrVal, timestamp: ts, replica: op.origin }; operationsApplied++; }
      }
    });
    if (options.compact && options.minObservedClock) {
      const initialLen = state.characters.length;
      state.characters = state.characters.filter(c => !c.deleted || !Object.keys(options.minObservedClock).every(r => (options.minObservedClock[r] || 0) >= c.id.seq));
      tombstonesPurged = initialLen - state.characters.length;
    }
    const text = state.characters.filter(c => !c.deleted).map(c => c.char).join("");
    const attributes = {}; for (const k of Object.keys(state.attributes)) attributes[k] = state.attributes[k].value;
    return { nextState: state, text, attributes, stats: { operationsApplied, tombstonesPurged } };
  }`;
  r = await req('POST', '/api/execute', { body: { language: 'javascript', taskId: 'crdt-sync', code: crdtCode } });
  check('execute: javascript tests (correct CRDT)', r.status === 200 && r.json && r.json.kind === 'tests' && r.json.passed === r.json.total && r.json.total === 12, { status: r.status, shape: `passed=${r.json && r.json.passed}/${r.json && r.json.total}` });

  r = await req('POST', '/api/execute', { body: { language: 'ruby', code: 'x' } });
  check('execute: unsupported language -> 400', r.status === 400, { status: r.status });

  r = await req('GET', '/games/zzzz/');
  check('GET /games/<bad id>/ -> 404', r.status === 404, { status: r.status });

  // ---- External User Forced Password Change Workflow (v1.0.35) ----
  r = await req('POST', '/api/auth/users', {
    body: { username: 'customer_poc', password: 'temp-password-123', role: 'user' },
  });
  check(
    'POST /api/auth/users defaults mustChangePassword=true',
    r.status === 200 && r.json && r.json.ok && r.json.user && r.json.user.mustChangePassword === true,
    { status: r.status }
  );

  const loginRes = await req('POST', '/api/auth/login', {
    body: { username: 'customer_poc', password: 'temp-password-123' },
  });
  const extCookie = (loginRes.headers.get('set-cookie') || '').split(';')[0];
  check(
    'POST /api/auth/login returns mustChangePassword=true for temp-pw user',
    loginRes.status === 200 && loginRes.json && loginRes.json.ok && loginRes.json.mustChangePassword === true && /^sid=/.test(extCookie),
    { status: loginRes.status }
  );

  r = await req('GET', '/api/history', { headers: { Cookie: extCookie } });
  check(
    'GET /api/history blocked with 403 PASSWORD_CHANGE_REQUIRED while mustChangePassword=true',
    r.status === 403 && r.json && r.json.code === 'PASSWORD_CHANGE_REQUIRED',
    { status: r.status }
  );

  r = await req('POST', '/api/auth/password', {
    headers: { Cookie: extCookie },
    body: { currentPassword: 'temp-password-123', newPassword: 'temp-password-123' },
  });
  check(
    'POST /api/auth/password rejects reusing temporary password -> 400',
    r.status === 400 && r.json && /different/.test(r.json.error || ''),
    { status: r.status }
  );

  const pwRes = await req('POST', '/api/auth/password', {
    headers: { Cookie: extCookie },
    body: { currentPassword: 'temp-password-123', newPassword: 'new-customer-pass-456' },
  });
  const rotatedCookie = (pwRes.headers.get('set-cookie') || '').split(';')[0];
  check(
    'POST /api/auth/password clears mustChangePassword & rotates session cookie',
    pwRes.status === 200 && pwRes.json && pwRes.json.ok && pwRes.json.mustChangePassword === false && /^sid=/.test(rotatedCookie),
    { status: pwRes.status }
  );

  r = await req('GET', '/api/history', { headers: { Cookie: rotatedCookie } });
  check(
    'GET /api/history succeeds after changing password -> 200',
    r.status === 200 && r.json && Array.isArray(r.json.runs),
    { status: r.status }
  );

  r = await req('POST', '/api/auth/users/customer_poc/force-password-change', {
    body: { mustChangePassword: true },
  });
  check(
    'POST /api/auth/users/:username/force-password-change flags active user anytime',
    r.status === 200 && r.json && r.json.ok && r.json.user && r.json.user.mustChangePassword === true,
    { status: r.status }
  );

  r = await req('GET', '/api/history', { headers: { Cookie: rotatedCookie } });
  check(
    'Active user session immediately gated with 403 PASSWORD_CHANGE_REQUIRED after admin force',
    r.status === 403 && r.json && r.json.code === 'PASSWORD_CHANGE_REQUIRED',
    { status: r.status }
  );

  r = await req('POST', '/api/auth/users/customer_poc/reset-password', {
    body: { password: 'admin-reset-temp-789', mustChangePassword: true },
  });
  check(
    'POST /api/auth/users/:username/reset-password sets new temp PW + mustChangePassword=true',
    r.status === 200 && r.json && r.json.ok && r.json.user && r.json.user.mustChangePassword === true,
    { status: r.status }
  );

  // ---- Email Address as Username Workflow (v1.0.48) ----
  const emailUser = 'customer.lead+poc@acme-corp.io';
  const encEmailUser = encodeURIComponent(emailUser);
  r = await req('POST', '/api/auth/users', {
    body: { username: 'Customer.Lead+poc@Acme-Corp.io', password: 'email-temp-password-123', role: 'user', dailyVertexLimit: 4, expiresAt: '2099-12-31' },
  });
  check(
    'POST /api/auth/users accepts email address as username (normalized lowercase)',
    r.status === 200 && r.json && r.json.ok && r.json.user && r.json.user.username === emailUser && r.json.user.dailyVertexLimit === 4,
    { status: r.status }
  );

  const emailLoginRes = await req('POST', '/api/auth/login', {
    body: { username: emailUser, password: 'email-temp-password-123' },
  });
  check(
    'POST /api/auth/login authenticates email-address username',
    emailLoginRes.status === 200 && emailLoginRes.json && emailLoginRes.json.ok && emailLoginRes.json.user && emailLoginRes.json.user.username === emailUser,
    { status: emailLoginRes.status }
  );

  r = await req('POST', `/api/auth/users/${encEmailUser}/limits`, {
    body: { dailyVertexLimit: 7, expiresAt: '2099-12-31' },
  });
  check(
    'POST /api/auth/users/:username/limits works with URL-encoded email username',
    r.status === 200 && r.json && r.json.ok && r.json.user && r.json.user.dailyVertexLimit === 7,
    { status: r.status }
  );

  r = await req('DELETE', `/api/auth/users/${encEmailUser}`);
  check(
    'DELETE /api/auth/users/:username deletes URL-encoded email username',
    r.status === 200 && r.json && r.json.ok,
    { status: r.status }
  );

  // ---------------- LIVE (optional, costs a few cents) ----------------
  if (LIVE) {
    const run = await req('POST', '/api/run', { body: { taskId: 'custom', customPrompt: 'Reply with exactly: OK', models: [{ slot: 'A', catalogId: 'gemini-3.5-flash' }] } });
    const lines = run.text.split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch (_) { return null; } }).filter(Boolean);
    const types = [...new Set(lines.map((l) => l.type))];
    const done = lines.find((l) => l.type === 'done');
    check('LIVE /api/run (Gemini 3.5 Flash, NDJSON)', run.status === 200 && types.includes('all_done') && done && !done.result.error, { status: run.status, shape: `events=${types.join(',')}` });
    const out = done && done.result && (done.result.code || done.result.text || '');
    const j = await req('POST', '/api/judge', { body: { judge: 'gemini-3.5-flash-lite', taskId: 'custom', prompt: 'Name the capital of France.', entries: [{ slot: 'A', label: 'M1', text: 'Paris is the capital of France.' }, { slot: 'B', label: 'M2', text: 'Lyon.' }] } });
    check('LIVE /api/judge (Gemini 3.5 Flash-Lite)', j.status === 200 && j.json && j.json.ok && Array.isArray(j.json.results) && j.json.results.length === 2, { status: j.status, shape: shape(j.json) + (out ? '' : '') });
    const csvRun = await req('POST', '/api/run', { body: { taskId: 'custom', customPrompt: 'How many data rows are in the attached CSV? Answer with a number.', models: [{ slot: 'A', catalogId: 'gemini-3.5-flash' }], attachments: [{ sha1: csvSha1, name: 'a.csv', mimeType: 'text/csv' }] } });
    check('LIVE /api/run with cached sha1 attachment', csvRun.status === 200 && /"all_done"/.test(csvRun.text), { status: csvRun.status });
  }

  // ---------------- SECURITY PROBES (informational) ----------------
  console.log('\nSecurity probes:');
  const ip = lanIp();
  if (ip) {
    try {
      const plain = await req('GET', '/api/config', { host: ip });
      // fetch() drops a custom Host header, so use the raw http client here.
      const spoofStatus = await new Promise((resolve) => {
        const hr = require('http').request({ host: ip, port: PORT, path: '/api/config', method: 'GET', headers: { Host: `localhost:${PORT}` } }, (res) => { res.resume(); resolve(res.statusCode); });
        hr.on('error', (e) => resolve('error:' + e.message));
        hr.end();
      });
      const spoof = { status: spoofStatus };
      probe('SEC-01 LAN client spoofs "Host: localhost" to get auto-admin', spoof.status === 200, `LAN-IP plain=${plain.status}, spoofed Host=${spoof.status}`);
      const xff = await req('GET', '/api/config', { host: ip, headers: { 'X-Forwarded-For': '127.0.0.1' } });
      probe('SEC-01b LAN client spoofs X-Forwarded-For: 127.0.0.1', xff.status === 200, `status=${xff.status}`);
      // Review 3.3: LOCAL_AUTO_AUTH_HOSTS (and any *.googlers.com suffix) must never grant
      // access on the Host header alone; the TCP peer still has to be loopback.
      const hostOnly = async (hostHeader) => new Promise((resolve) => {
        const hr = require('http').request({ host: ip, port: PORT, path: '/api/config', method: 'GET', headers: { Host: hostHeader } }, (res) => { res.resume(); resolve(res.statusCode); });
        hr.on('error', (e) => resolve('error:' + e.message));
        hr.end();
      });
      const allowed = await hostOnly('smoke-allowed.example');
      probe('SEC-01d LAN client sends an allow-listed Host (LOCAL_AUTO_AUTH_HOSTS) to get auto-admin', allowed === 200, `status=${allowed}`);
      const googlers = await hostOnly('anything.c.googlers.com');
      probe('SEC-01e LAN client sends a *.c.googlers.com Host to get auto-admin', googlers === 200, `status=${googlers}`);
    } catch (e) { probe('SEC-01 LAN probe', false, 'skipped: ' + e.message); }
  } else probe('SEC-01 LAN probe', false, 'skipped (no LAN IPv4)');

  // DNS rebinding: loopback TCP peer but a foreign Host header (attacker domain → 127.0.0.1).
  const rebindStatus = await new Promise((resolve) => {
    const hr = require('http').request({ host: '127.0.0.1', port: PORT, path: '/api/config', method: 'GET', headers: { Host: 'rebind.attacker.example' } }, (res) => { res.resume(); resolve(res.statusCode); });
    hr.on('error', (e) => resolve('error:' + e.message));
    hr.end();
  });
  probe('SEC-01c DNS-rebinding (loopback peer, foreign Host) gets auto-admin', rebindStatus === 200, `status=${rebindStatus}`);
  const bigLogin = await req('POST', '/api/auth/login', { raw: JSON.stringify({ username: 'x', password: 'y', pad: 'A'.repeat(8 * 1024 * 1024) }) });
  probe('SEC-06 unauthenticated 8 MB JSON body parsed pre-auth (/api/auth/login)', bigLogin.status !== 413, `status=${bigLogin.status}`);

  r = await req('POST', '/api/execute', { body: { language: 'javascript', taskId: 'crdt-sync', code: 'var __esc; try { __esc = typeof this.constructor.constructor("return process")().pid; } catch (e) { __esc = "blocked"; } function syncCrdtDocument(){ return __esc; }' } });
  const got = r.json && r.json.failing && r.json.failing[0] && r.json.failing[0].gotStr;
  probe('SEC-02 vm sandbox escape to host `process` via /api/execute', got === '"number"', `gotStr=${got}`);

  // SEC-02b: the same escape through the LIVE grading path (/api/run -> agent -> runner.runTests),
  // which /api/execute does not cover and which stays on in production. The mocked model
  // returns code whose function reads `typeof <host process>.pid`; round 2 echoes the
  // self-fix prompt (and with it the failing test's `got ...` value) back as a code comment.
  if (!LIVE) {
    const run = await req('POST', '/api/run', { body: { taskId: 'crdt-sync', maxIterations: 2, models: [{ slot: 'A', catalogId: 'gemini-3.8-flash' }] } });
    const lines = run.text.split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch (_) { return null; } }).filter(Boolean);
    const iters = lines.filter((l) => l.type === 'iteration');
    const done = lines.find((l) => l.type === 'done');
    const echoed = iters.map((l) => String(l.code || '')).join('\n');
    const gotMatch = echoed.match(/-> got ([^,]*), expected/);
    check('SEC-02b harness: mocked model output reached the grading path and the fix round echoed the result',
      run.status === 200 && iters.length === 2 && done && done.result && done.result.total === 12 && !!gotMatch,
      { status: run.status, shape: `events=${[...new Set(lines.map((l) => l.type))].join(',')} iterations=${iters.length} got=${gotMatch ? gotMatch[1].slice(0, 60) : 'n/a'}` });
    const got2 = gotMatch ? gotMatch[1] : '';
    probe('SEC-02b vm sandbox escape to host `process` via /api/run grading (runner.runTests)',
      got2 === '"number"' || (done && done.result && done.result.passed > 0),
      `got=${got2.slice(0, 80)} passed=${done && done.result ? done.result.passed : 'n/a'}/12`);
  }

  r = await req('POST', '/api/execute', { body: { language: 'python', taskId: 'hanoi-python', code: 'import os\nprint(sorted(k for k in os.environ if any(s in k for s in ("KEY","TOKEN","SECRET","PASSWORD"))))' } });
  const leaked = (r.json && r.json.stdout) || '';
  probe('SEC-03 secrets visible in /api/execute python env', /KEY|TOKEN|SECRET|PASSWORD/.test(leaked), `env names=${leaked.trim().slice(0, 160)}`);

  const bombRaw = Buffer.alloc(200 * 1024 * 1024, 0x41);   // 200 MB of 'A' → ~200 KB deflated
  const bomb = zipOf([{ name: 'bomb.txt', data: bombRaw, method: 8 }]);
  const tb = Date.now();
  r = await req('POST', '/api/attachments/inspect', { body: { attachments: [{ name: 'bomb.zip', mimeType: 'application/zip', data: bomb.toString('base64') }] } });
  const bombMs = Date.now() - tb;
  const bombChars = r.json && r.json.attachments && r.json.attachments[0] && r.json.attachments[0].extractedChars;
  // Output is sliced to 2.5M chars either way, so the observable signal over HTTP is
  // latency; the memory impact (≈ +850 MB RSS pre-fix vs ≈ 0 post-fix) is measured
  // in-process by the differential test documented in SECURITY_AUDIT.md.
  probes.push({ name: 'SEC-04 ZIP bomb (200 MB from ' + Math.round(bomb.length / 1024) + ' KB) — informational', result: 'INFO', detail: `status=${r.status} ${bombMs}ms extractedChars=${bombChars}` });
  console.log(`     INFO        SEC-04 ZIP bomb — status=${r.status} ${bombMs}ms extractedChars=${bombChars}`);

  stop();
  const summary = { when: new Date().toISOString(), live: LIVE, baseline: BASELINE, functional: { passed: results.filter((x) => x.ok).length, failed }, results, probes };
  if (process.env.SMOKE_JSON) fs.writeFileSync(process.env.SMOKE_JSON, JSON.stringify(summary, null, 2));
  const vuln = probes.filter((p) => p.result === 'VULNERABLE').length;
  console.log(`\nFUNCTIONAL${BASELINE ? '' : ' + SECURITY'}: ${summary.functional.passed} passed, ${failed} failed; probes: ${probes.length - vuln} protected, ${vuln} vulnerable${BASELINE && vuln ? ' (SMOKE_BASELINE=1: not failing the run)' : ''}`);
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) { /* ignore */ }
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
