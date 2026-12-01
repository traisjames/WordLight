#!/usr/bin/env node
/**
 * test-readers.js — security harness for what an audience device can do
 * =====================================================================
 *
 * A reader (an audience phone or tablet) needs no login. It chooses its own ID,
 * in the address it connects with, and it can ask the server for anything a
 * public page can. Anyone on the venue network can write a program that
 * pretends to be one. This harness starts the REAL server.js on a throwaway
 * loopback port and checks that such a device cannot:
 *
 *   - read the script        GET /api/state needs the admin login, and a reader
 *                            is only ever sent the few lines it shows
 *   - fill the server up     IDs are cut to MAX_READER_ID_LENGTH characters and
 *                            copied (a cut-down string can keep the whole
 *                            original alive in memory), and no more than
 *                            MAX_UNIQUE_READER_IDS of them are remembered
 *   - forge a log row        IDs are cut down to printable ASCII, so an ID with
 *                            a line break can't start a new row in the CSV
 *                            session log, and a cell that a spreadsheet would
 *                            read as a formula (it starts with = + - or @) is
 *                            marked as text
 *
 * and that ordinary readers (every kind of ID, renamed devices, no ID at all)
 * are still counted, and still sent their captions.
 *
 *   node test-readers.js                    test ../server.js
 *   node test-readers.js path/to/server.js  test another copy (the rest of the
 *                                           project must be around it)
 *   node test-readers.js --quick            skip the memory test
 *
 * Exit code 0 = all clear, 1 = at least one check failed, 2 = could not run.
 *
 * Nothing real is touched. The server gets its own ports, a throwaway admin
 * password, no .env (it is started in an empty folder), no certificates and an
 * empty Scripts folder, and listens on the loopback address only (see
 * server-probe.js). The script it is given is made up, and never printed.
 */

const fs     = require('fs');
const os     = require('os');
const net    = require('net');
const dgram  = require('dgram');
const path   = require('path');
const crypto = require('crypto');
const { fork } = require('child_process');

let WebSocket;
try {
  WebSocket = require('ws');
} catch {
  console.error("This test needs the 'ws' package, which comes with socket.io.");
  console.error('Run "npm install" in the project folder first.');
  process.exit(2);
}

// ── What to test ──────────────────────────────────────────────────────────
const args   = process.argv.slice(2);
const QUICK  = args.includes('--quick');
const SERVER = path.resolve(args.find(a => !a.startsWith('--')) || path.join(__dirname, '..', 'server.js'));
const PROBE  = path.join(__dirname, 'server-probe.js');
if (!fs.existsSync(SERVER)) {
  console.error(`Could not find ${SERVER}`);
  process.exit(2);
}

// Read the server's own limits and kinds of reader rather than hardcoding
// them, so this harness can't drift out of sync with what the server enforces.
const SRC = fs.readFileSync(SERVER, 'utf8');
function limit(name) {
  const m = SRC.match(new RegExp(name + '\\s*=\\s*([\\d_]+)'));
  return m ? parseInt(m[1].replace(/_/g, ''), 10) : null;
}
const MAX_ID_LENGTH = limit('MAX_READER_ID_LENGTH');
const MAX_IDS       = limit('MAX_UNIQUE_READER_IDS');
const MAX_LINES     = limit('MAX_SCRIPT_LINES');
const MAX_LINE      = limit('MAX_LINE_LENGTH');
// The socket's own size limit in bytes. The server sets it to 10 * 1024 * 1024;
// socket.io's default, which is what an unset limit means, is 1 MB.
const BUFFER_BYTES  = ((SRC.match(/maxHttpBufferSize:\s*([\d\s*]+\d)/) || [])[1] || '1048576')
                        .split('*').reduce((bytes, part) => bytes * parseInt(part, 10), 1);
const prefixList    = (SRC.match(/READER_PREFIXES\s*=\s*\[([^\]]*)\]/) || [])[1] || '';
const PREFIXES      = (prefixList.match(/'[^']+'/g) || []).map(s => s.slice(1, -1));
if (PREFIXES.length === 0) {
  console.error('Could not read READER_PREFIXES out of server.js.');
  process.exit(2);
}

// How big the flood in the memory test is. Before the fix, a wave of this many
// readers with 12,000-character IDs left about 12 MB behind; after it, well
// under 1 MB. The limit sits between the two.
const WAVE     = 1000;
const LIMIT_MB = 4;

const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));

// ── A throwaway server ────────────────────────────────────────────────────
const running = [];            // every server started, so none is left behind

function freePort(udp) {
  return new Promise((resolve, reject) => {
    const s = udp ? dgram.createSocket('udp4') : net.createServer();
    s.once('error', reject);
    const listening = () => {
      const port = s.address().port;
      s.close(() => resolve(port));
    };
    if (udp) s.bind(0, '127.0.0.1', listening);
    else     s.listen(0, '127.0.0.1', listening);
  });
}

const tail = (text) => text.trim().split('\n').slice(-12).join('\n');

async function startServer({ cap } = {}) {
  const port    = await freePort(false);
  const oscPort = await freePort(true);
  const home    = fs.mkdtempSync(path.join(os.tmpdir(), 'wordlight-readers-'));
  const secret  = (bytes) => crypto.randomBytes(bytes).toString('hex');
  const srv = {
    port, home, output: '',
    adminPassword:  secret(12),
    editorPassword: secret(12),
  };
  const env = {
    PATH: process.env.PATH, HOME: home,
    PORT: String(port), HTTPS_ENABLED: 'false', OSC_PORT: String(oscPort),
    ADMIN_USERNAME: 'admin',   ADMIN_PASSWORD:  srv.adminPassword,
    EDITOR_USERNAME: 'editor', EDITOR_PASSWORD: srv.editorPassword,
    SESSION_SECRET: secret(16),
    SCRIPTS_DIR: path.join(home, 'Scripts'),
    CONVERTER_URL: 'off',
  };
  if (cap) env.WL_TEST_READER_CAP = String(cap);

  // Started in the empty folder, so dotenv finds no .env to read.
  srv.child = fork(SERVER, [], { cwd: home, env, silent: true, execArgv: ['--expose-gc', '--require', PROBE] });
  srv.child.stdout.on('data', d => { srv.output += d; });
  srv.child.stderr.on('data', d => { srv.output += d; });
  srv.exited = new Promise(resolve => srv.child.once('exit', resolve));
  srv.alive  = () => srv.child.exitCode === null && srv.child.signalCode === null;
  running.push(srv);

  srv.heap = () => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('the server did not report its memory')), 30000);
    const onMessage = (m) => {
      if (m && m.wlProbe === 'heap') {
        clearTimeout(timer);
        srv.child.off('message', onMessage);
        resolve(m.heapUsed);
      }
    };
    srv.child.on('message', onMessage);
    srv.child.send({ wlProbe: 'heap' });
  });

  srv.stop = async () => {
    if (srv.alive()) {
      srv.child.kill('SIGTERM');
      await Promise.race([srv.exited, sleep(3000)]);
    }
    if (srv.alive()) srv.child.kill('SIGKILL');
    fs.rmSync(home, { recursive: true, force: true });
  };

  const began = Date.now();
  for (;;) {
    if (!srv.alive()) throw new Error('the test server stopped while starting:\n' + tail(srv.output));
    try { if ((await fetch(`http://127.0.0.1:${port}/reader`)).ok) break; } catch { /* not up yet */ }
    if (Date.now() - began > 20000) throw new Error('the test server did not start in 20 seconds:\n' + tail(srv.output));
    await sleep(150);
  }
  return srv;
}

// Whatever happens, no test server is left running and no folder left behind.
process.on('exit', () => {
  for (const srv of running) {
    try { srv.child.kill('SIGKILL'); } catch { /* already gone */ }
    try { fs.rmSync(srv.home, { recursive: true, force: true }); } catch { /* already gone */ }
  }
});
process.on('SIGINT', () => process.exit(130));

// ── Talking to it ─────────────────────────────────────────────────────────
// An answer that never arrives counts as status 0, so a server that has died
// shows up as failed checks rather than as a crash of the harness.
async function request(srv, route, { method = 'GET', cookie } = {}) {
  try {
    const res = await fetch(`http://127.0.0.1:${srv.port}${route}`, { method, headers: cookie ? { Cookie: cookie } : {} });
    return { status: res.status, text: await res.text() };
  } catch {
    return { status: 0, text: '' };
  }
}
function json(response) {
  try { return JSON.parse(response.text); } catch { return null; }
}

// The cookie string for a login, or '' when it was refused.
async function login(srv, username, password) {
  const res = await fetch(`http://127.0.0.1:${srv.port}/login`, {
    method: 'POST', redirect: 'manual',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ username, password }),
  });
  return res.headers.getSetCookie().map(c => c.split(';')[0]).join('; ');
}

// Raw Engine.IO / Socket.IO frames: "0" open, "40" connect, "42[...]" event,
// "43<id>[...]" acknowledgement, "2" and "3" ping and pong. Written by hand so
// the test needs nothing but 'ws', and can send what a real client never would.

// Joins as an audience reader. Resolves once the server has pushed the reader
// its state (or after `wait` ms, or when the connection fails). `idQuery` is
// the part of the address that carries the ID, e.g. '&readerId=WEBR-abc'.
function joinReader(srv, idQuery, { keepOpen = false, wait = 4000 } = {}) {
  return new Promise((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${srv.port}/socket.io/?EIO=4&transport=websocket&type=reader${idQuery}`,
                             { perMessageDeflate: false });
    let state = null, done = false;
    const timer = setTimeout(() => finish(), wait);
    function finish(extra) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (!keepOpen) ws.close();
      resolve({ ws, state, ...extra });
    }
    ws.on('message', (data) => {
      const text = data.toString();
      if (text[0] === '0') ws.send('40');
      else if (text === '2') ws.send('3');
      else if (text.startsWith('42["state-update",')) { state = JSON.parse(text.slice(2))[1]; finish(); }
    });
    ws.on('unexpected-response', (req, res) => finish({ refused: res.statusCode }));
    ws.on('error', () => finish());
    ws.on('close', () => finish());
  });
}

// Loads a script through a controller socket (the admin login's cookie is what
// lets it in). Resolves with the server's acknowledgement.
function loadScript(srv, cookie, lines, currentIndex) {
  return new Promise((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${srv.port}/socket.io/?EIO=4&transport=websocket&type=controller`,
                             { headers: { Cookie: cookie }, perMessageDeflate: false });
    let done = false;
    const timer = setTimeout(() => finish({ ok: false, error: 'no answer in 8 seconds' }), 8000);
    function finish(ack) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      ws.close();
      resolve(ack);
    }
    ws.on('message', (data) => {
      const text = data.toString();
      if (text[0] === '0') ws.send('40');
      else if (text === '2') ws.send('3');
      else if (text.startsWith('44')) finish({ ok: false, error: 'the controller socket was refused' });
      else if (text.startsWith('40')) ws.send('421' + JSON.stringify(['load-script', { lines, currentIndex }]));
      else if (text.startsWith('431')) finish(JSON.parse(text.slice(3))[0]);
    });
    ws.on('unexpected-response', (req, res) => finish({ ok: false, error: `HTTP ${res.statusCode}` }));
    ws.on('error', () => finish({ ok: false, error: 'connection failed' }));
  });
}

// Connects as the given kind of socket (with a login cookie, if any), sends one
// event, and resolves with what happened: { connected, refused, ack, closed }.
//   refused  the server's reason, when it turned the connection away
//   ack      the server's answer to the event
//   closed   the server closed the connection before the test was done with it
// `data` can be anything, including what a real client never sends; undefined
// sends the event with no argument at all. With ack = false the event goes out without asking for an answer (the handlers for
// update-index and the like don't give one) and the function waits `wait` ms for
// the server to act on it. With no `event` it only connects.
function sendEvent(srv, { type, cookie, event, data, ack = true, wait = 1500 }) {
  return new Promise((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${srv.port}/socket.io/?EIO=4&transport=websocket&type=${type}`,
                             { headers: cookie ? { Cookie: cookie } : {}, perMessageDeflate: false });
    const result = { connected: false, refused: null, ack: undefined, closed: false };
    let done = false, sent = false;
    const timer = setTimeout(() => finish(), 10000);
    function finish() {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { ws.close(); } catch { /* already closed */ }
      resolve(result);
    }
    ws.on('message', (raw) => {
      const text = raw.toString();
      if (text[0] === '0') ws.send('40');
      else if (text === '2') ws.send('3');
      else if (text.startsWith('44')) {
        try { result.refused = JSON.parse(text.slice(2)).message; } catch { result.refused = text; }
        finish();
      } else if (text.startsWith('40') && !sent) {
        sent = true;
        result.connected = true;
        if (!event) return finish();
        ws.send((ack ? '421' : '42') + JSON.stringify(data === undefined ? [event] : [event, data]));
        if (!ack) setTimeout(finish, wait);
      } else if (text.startsWith('431')) {
        result.ack = JSON.parse(text.slice(3))[0];
        finish();
      }
    });
    ws.on('unexpected-response', (req, res) => { result.refused = 'HTTP ' + res.statusCode; finish(); });
    ws.on('close', () => { if (!done) result.closed = true; finish(); });
    ws.on('error', () => finish());
  });
}

// ── Checks ────────────────────────────────────────────────────────────────
let checks = 0, failed = 0;

function section(title) { console.log('\n' + title); }

function check(ok, label, detail) {
  checks++;
  if (!ok) failed++;
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${label}${detail ? `  (${detail})` : ''}`);
  return ok;
}

const idQuery = (id) => '&readerId=' + encodeURIComponent(id);
const MB      = 1024 * 1024;

async function main() {
  console.log(`Testing ${SERVER}`);
  const srv   = await startServer();
  const admin = await login(srv, 'admin', srv.adminPassword);
  const log   = async () => json(await request(srv, '/api/log', { cookie: admin }));
  const reset = () => request(srv, '/api/log/reset', { method: 'POST', cookie: admin });
  const open  = [];                                    // sockets to close between sections
  const join  = async (id, keep) => {
    const r = await joinReader(srv, idQuery(id), { keepOpen: keep });
    if (keep) open.push(r.ws);
    return r;
  };
  const closeAll = () => { open.splice(0).forEach(ws => ws.close()); };

  // A made-up script. One line, far from the one on show, carries a marker, so
  // "nothing of the script came back" can be checked without printing any of it.
  const MARK  = 'wl-' + crypto.randomBytes(6).toString('hex');
  const LINES = 400, CURRENT = 5;
  const lines = Array.from({ length: LINES }, (_, i) =>
    i === 300 ? `${MARK} is a long way from the line on show` : `Test line ${i} ${'lorem ipsum '.repeat(10)}`);
  const ack = await loadScript(srv, admin, lines, CURRENT);
  if (!ack || ack.ok !== true) throw new Error('could not load the test script: ' + (ack && ack.error));

  // ── 1. The script ───────────────────────────────────────────────────────
  section('GET /api/state: the whole script');
  const anon = await request(srv, '/api/state');
  check(anon.status === 401, 'refused without a login', `HTTP ${anon.status}`);
  check(!anon.text.includes(MARK), 'nothing of the script is in the answer', `${anon.text.length} bytes`);
  const editor = await login(srv, 'editor', srv.editorPassword);
  const edit   = await request(srv, '/api/state', { cookie: editor });
  check(edit.status === 401 && !edit.text.includes(MARK), 'refused for the editor login too', `HTTP ${edit.status}`);
  const full = await request(srv, '/api/state', { cookie: admin });
  const state = json(full);
  check(full.status === 200 && state && Array.isArray(state.lines) && state.lines.length === LINES,
        'the admin login still gets the full state', `HTTP ${full.status}`);

  const first   = await join('WEBR-' + crypto.randomUUID());
  const payload = first.state;
  check(!!payload && typeof payload.current === 'string' && payload.current.startsWith(`Test line ${CURRENT} `),
        'a reader is sent the current line as soon as it connects');
  const sent = payload ? JSON.stringify(payload) : '';
  check(!!payload && !('lines' in payload) && !sent.includes(MARK),
        'and only the few lines it shows, not the script', `${sent.length} bytes`);

  // ── 1b. A bad script is refused ─────────────────────────────────────────
  // What the load-script handler checks, tried from outside: every way a script
  // can be wrong, then the edges of what is allowed. The messages the server
  // answers with hold numbers only, so they are shown. `watcher` is a reader
  // that counts every update the server pushes to the readers.
  section('A script that should be refused (sent as the controller)');
  check(MAX_LINES !== null && MAX_LINE !== null, 'server.js sets limits on a script (MAX_SCRIPT_LINES, MAX_LINE_LENGTH)');
  const maxLines = MAX_LINES || 20000, maxLine = MAX_LINE || 5000;
  const watcher  = await joinReader(srv, '', { keepOpen: true });
  let pushes = 0;
  watcher.ws.on('message', (data) => { if (data.toString().startsWith('42["state-update"')) pushes++; });
  const asController = { type: 'controller', cookie: admin };
  const sendScript   = (from, data) => sendEvent(srv, { ...from, event: 'load-script', data });
  const refusedWith  = (r, pattern) => !!r.ack && r.ack.ok === false && typeof r.ack.error === 'string' &&
                                       (!pattern || pattern.test(r.ack.error));
  const outcome      = (r) => r.ack ? (r.ack.error || `accepted, ${r.ack.lines} lines`) : (r.closed ? 'connection closed' : 'no answer');

  const tooMany = await sendScript(asController, { lines: Array(maxLines + 1).fill('x'), currentIndex: 0 });
  check(refusedWith(tooMany), `${(maxLines + 1).toLocaleString()} lines is refused, with a message`, outcome(tooMany));
  const tooLong = await sendScript(asController, { lines: ['ok', 'x'.repeat(maxLine + 1), 'ok'], currentIndex: 0 });
  check(refusedWith(tooLong, /Line 2\b/), `a line of ${(maxLine + 1).toLocaleString()} characters is refused, and the message names it`, outcome(tooLong));
  const notText = [5, null, {}, ['a'], true];
  let notTextRefused = 0;
  for (const entry of notText) {
    if (refusedWith(await sendScript(asController, { lines: ['ok', entry, 'ok'], currentIndex: 0 }), /Line 2\b/)) notTextRefused++;
  }
  check(notTextRefused === notText.length, 'an entry that is not text (a number, null, an object, a list, true) is refused',
        `${notTextRefused} of ${notText.length}`);
  const malformed = [null, {}, { lines: 'abc' }, { lines: { length: 3 } }, 'abc', 42];
  let malformedRefused = 0;
  for (const data of malformed) if (refusedWith(await sendScript(asController, data))) malformedRefused++;
  check(malformedRefused === malformed.length, 'something that is not a list of lines is refused',
        `${malformedRefused} of ${malformed.length}`);
  const fromReader = await sendScript({ type: 'reader' }, { lines: ['x'], currentIndex: 0 });
  check(refusedWith(fromReader), "a script sent from a reader's socket is refused", outcome(fromReader));
  // Valid by every rule above, and still too big for the socket itself.
  const longLine = 'x'.repeat(maxLine - 10);
  const tooBig   = await sendScript(asController, { lines: Array(Math.ceil((BUFFER_BYTES + MB) / longLine.length)).fill(longLine), currentIndex: 0 });
  check(!(tooBig.ack && tooBig.ack.ok === true), `a script over the socket's size limit (${Math.round(BUFFER_BYTES / MB)} MB) is not accepted`,
        tooBig.ack ? outcome(tooBig) : 'the server closed the connection');
  const kept = json(await request(srv, '/api/state', { cookie: admin })) || {};
  check(Array.isArray(kept.lines) && kept.lines.length === LINES && typeof kept.lines[300] === 'string' &&
        kept.lines[300].includes(MARK) && kept.currentIndex === CURRENT,
        'none of them replaced the script on show');
  check(pushes === 0, 'and the readers were sent nothing', `${pushes} updates`);
  // The edges: exactly the limit is fine.
  const atLines = await sendScript(asController, { lines: Array(maxLines).fill('x'), currentIndex: 0 });
  check(!!atLines.ack && atLines.ack.ok === true && atLines.ack.lines === maxLines,
        `exactly ${maxLines.toLocaleString()} lines is accepted`, outcome(atLines));
  const atLine = await sendScript(asController, { lines: ['x'.repeat(maxLine)], currentIndex: 0 });
  check(!!atLine.ack && atLine.ack.ok === true, `a line of exactly ${maxLine.toLocaleString()} characters is accepted`, outcome(atLine));
  await loadScript(srv, admin, lines, CURRENT);                      // the test script goes back
  if (!check(srv.alive(), 'the server is still running')) return;

  // ── 1c. Who may be a controller, and who may move the show ──────────────
  // A socket says what kind it is in its address. Only the admin login may be a
  // controller (or the logging page), and the events that move the show do
  // nothing when a reader sends them. The last check is the control: the same
  // event from the real controller does move the line, so the others could have
  // noticed if it had.
  section('Sockets: who may be a controller, and who may move the show');
  const gate = [
    ['a controller socket with no login',         { type: 'controller' }],
    ['a controller socket with the editor login', { type: 'controller', cookie: editor }],
    ['a logging socket with no login',            { type: 'logging' }],
    ['a socket of a kind that does not exist',    { type: 'projector' }],
  ];
  for (const [what, who] of gate) {
    const r = await sendEvent(srv, who);
    check(!r.connected && !!r.refused, `${what} is refused`, r.refused || 'it connected');
  }
  check((await sendEvent(srv, asController)).connected, 'a controller socket with the admin login is let in');

  pushes = 0;
  const attempts = [
    ['update-index',     { currentIndex: CURRENT + 90 }],
    ['update-live-text', { liveText: 'a reader typed this' }],
    ['set-intermission', { intermission: true }],
  ];
  for (const [event, data] of attempts) {
    for (const sent of [data, null]) await sendEvent(srv, { type: 'reader', event, data: sent, ack: false, wait: 300 });
  }
  const unmoved = json(await request(srv, '/api/state', { cookie: admin })) || {};
  check(unmoved.currentIndex === CURRENT, 'a reader cannot move the line on show', `line ${unmoved.currentIndex}`);
  check(unmoved.liveText === '', 'a reader cannot put up live text');
  check(unmoved.intermission === false, 'a reader cannot start the intermission');
  check(pushes === 0, 'and the other readers were sent nothing', `${pushes} updates`);
  const paused  = await sendEvent(srv, { type: 'reader', event: 'converter-pause',  data: null });
  const resumed = await sendEvent(srv, { type: 'reader', event: 'converter-resume', data: null });
  // (With no converter set up the server would say no anyway, for a different
  // reason, so the answer has to be the one for "you are not the controller".)
  check(refusedWith(paused, /Only the controller/) && refusedWith(resumed, /Only the controller/),
        'a reader cannot pause or resume the Script Converter',
        `${outcome(paused)} / ${outcome(resumed)}`);
  if (!check(srv.alive(), 'the server is still running, whatever they were sent')) return;
  await sendEvent(srv, { ...asController, event: 'update-index', data: { currentIndex: CURRENT + 1 }, ack: false, wait: 400 });
  const moved = json(await request(srv, '/api/state', { cookie: admin })) || {};
  check(moved.currentIndex === CURRENT + 1 && pushes > 0, 'the same event from the controller does move the line, and the readers are told',
        `line ${moved.currentIndex}, ${pushes} updates`);
  await sendEvent(srv, { ...asController, event: 'update-index', data: { currentIndex: CURRENT }, ack: false, wait: 400 });
  watcher.ws.close();

  // ── 2. Ordinary readers ─────────────────────────────────────────────────
  section('Readers with ordinary IDs');
  await reset();
  const ids = [...PREFIXES.map(p => p + crypto.randomUUID()), 'Other-' + crypto.randomUUID()];
  for (const id of ids) await join(id, true);
  const counted = await log();
  check(counted && counted.uniqueReaders === ids.length,
        `all ${PREFIXES.length} kinds of ID, and one with no known prefix, are counted`,
        counted ? `${counted.uniqueReaders} of ${ids.length}` : 'no answer');
  check(counted && PREFIXES.every(p => counted.breakdown[p] === 1) && counted.breakdown.other === 1,
        'each is counted under its own kind');
  const backstage = PREFIXES.filter(p => p.endsWith('B-')).length;
  const conn = json(await request(srv, '/api/connections')) || {};
  check(conn.backstage === backstage, 'the backstage kinds join the backstage room', `${conn.backstage} of ${backstage}`);
  check(conn.readers === ids.length - backstage, 'and the audience count leaves them out', `${conn.readers} of ${ids.length - backstage}`);
  closeAll();

  // Renamed devices. The apps let the user type a name after the prefix, limited
  // to printable ASCII there; the server drops anything else, so a name with
  // accents, an emoji or Japanese is left with its ASCII part.
  const names   = ['iOSR-Front Desk iPad & more', 'ANDR-Pixel 7 (Lobby)', 'iOSR-Stage Left #2'];
  const foreign = 'iOSR-Café ☕ 日本';
  for (const name of [...names, foreign]) await join(name);
  const named   = names.length + 1;
  const renamed = await log();
  check(renamed && renamed.uniqueReaders === ids.length + named,
        'renamed devices (spaces, &, #, brackets, even with non-ASCII letters) are counted',
        renamed ? `${renamed.uniqueReaders} of ${ids.length + named}` : 'no answer');

  // ── 3. IDs that are not text ────────────────────────────────────────────
  section('Readers with no usable ID');
  const odd = [
    ['no ID at all', ''],
    ['an empty ID',  '&readerId='],
  ];
  const before = await log();
  for (const [what, query] of odd) {
    const r = await joinReader(srv, query);
    check(!!r.state, `${what}: still sent its captions`);
  }
  const after = await log();
  check(after && before && after.uniqueReaders === before.uniqueReaders, 'none of them is counted as a unique reader');
  check(after && before && after.totalSessions === before.totalSessions + odd.length, 'but each is counted as a session');
  if (!check(srv.alive(), 'the server is still running')) return;

  // ── 4. Hostile IDs ──────────────────────────────────────────────────────
  section('Readers with hostile IDs');
  const hostile = 'ANDR-bad\r\nFORGED-ROW\u0000\u001b[31m\u0007\u007fend';
  const long    = 'ANDR-long-' + 'x'.repeat(10000);
  check(!!(await join(hostile)).state, 'a line break and other control characters in an ID: still sent its captions');
  check(!!(await join(long)).state,    'an ID of 10,000 characters: still sent its captions');
  // Anything outside printable ASCII is dropped from an ID: control characters,
  // Unicode line and paragraph separators, characters that flip the direction of
  // text, zero-width characters and emoji. (Built from code points, so that this
  // file stays plain ASCII.)
  const junk        = String.fromCodePoint(0x85, 0x2028, 0x2029, 0x202e, 0x200b, 0x1f600);
  const unicodeJunk = 'ANDR-uni' + junk + 'end';
  check(!!(await join(unicodeJunk)).state,
        'line separators, text-direction marks and an emoji in an ID: still sent its captions');
  // A spreadsheet reads a cell that starts with = + - or @ as a FORMULA, and the
  // log is opened in a spreadsheet. Also tried: a space first, a " first (a
  // quoted cell is unquoted before it is read), and the classic command one.
  const formulas = ['=1+1', '+1+1', '-2+3', '@SUM(1+1)', ' =1+1', '"=1+1"',
                    '=HYPERLINK("http://example.invalid/","x")', "=cmd|' /C calc'!A0"];
  let answered = 0;
  for (const id of formulas) if ((await join(id)).state) answered++;
  check(answered === formulas.length, 'IDs that start with =, +, - or @: still sent their captions',
        `${answered} of ${formulas.length}`);
  // The ID twice: socket.io keeps the last one (some versions made it a list,
  // which is not text), so all that can be asked is that it counts at most once.
  const beforeTwice = await log();
  const twice = await joinReader(srv, '&readerId=ANDR-twice-a&readerId=ANDR-twice-b');
  const afterTwice = await log();
  check(!!twice.state, 'the ID sent twice: still sent its captions');
  check(afterTwice && beforeTwice && afterTwice.uniqueReaders - beforeTwice.uniqueReaders <= 1,
        'and counted as one reader at most');
  if (!check(srv.alive(), 'the server is still running')) return;

  // ── 5. The CSV session log ──────────────────────────────────────────────
  section('The CSV session log');
  const readers = ((await log()) || {}).uniqueReaders;  // each ID connected once, so one row each
  const csv     = await request(srv, '/api/log/export', { cookie: admin });
  check(csv.status === 200, 'can be downloaded', `HTTP ${csv.status}`);
  const all     = csv.text.split('\r\n');
  const rows    = all.slice(all.indexOf('Timestamp,Reader ID') + 1);
  const shape   = /^\d{4}-\d\d-\d\dT[\d:.]+Z,[\x20-\x7e]+$/;
  check(csv.status === 200 && readers >= ids.length + named + 2 &&
        rows.length === readers && rows.every(r => shape.test(r)),
        'every row is a timestamp and one line of printable ASCII, one row to a reader',
        `${rows.length} rows for ${readers} readers`);
  check(csv.status === 200 && !/[^\x20-\x7e]/.test(csv.text.replace(/\r\n/g, '')),
        'only printable ASCII reached the log, besides the line breaks between rows');

  // What a spreadsheet makes of a cell: the quotes taken off, each "" read as ".
  const cellOf = (row) => {
    let cell = row.slice(row.indexOf(',') + 1);
    if (cell.length > 1 && cell.startsWith('"') && cell.endsWith('"')) cell = cell.slice(1, -1).replace(/""/g, '"');
    return cell;
  };
  const isFormula = (cell) => /^(\s*[=+\-@]|[\t\r])/.test(cell);
  // The ID with its commas gone (the log drops them), and a leading ' allowed:
  // that is how a cell is marked as text.
  const cells = formulas.map(id => rows.map(cellOf).find(c => c.replace(/^'/, '') === id.replace(/,/g, '')));
  check(csv.status === 200 && cells.every(c => c !== undefined),
        'IDs that start with =, +, - or @ are still there to read in the log',
        `${cells.filter(c => c !== undefined).length} of ${formulas.length}`);
  const live = cells.filter(c => c === undefined || isFormula(c)).length;
  check(csv.status === 200 && live === 0,
        'and a spreadsheet reads each of them as text, never as a formula',
        `${live} of ${formulas.length} would run as a formula`);
  const stored = (rows.find(r => r.includes(',ANDR-long-')) || ',').split(',')[1];
  const wanted = MAX_ID_LENGTH === null ? 64 : MAX_ID_LENGTH;
  check(MAX_ID_LENGTH !== null && stored.length > 0 && stored.length <= wanted,
        `an ID of 10,000 characters is kept to ${wanted} at most`, `${stored.length} characters kept`);
  check(names.every(n => rows.some(r => r.endsWith(',' + n))),
        'renamed devices are written out intact');
  const cellsOut = rows.map(cellOf);
  check(cellsOut.includes(foreign.replace(/[^\x20-\x7e]/g, '')),
        'a name with accents, an emoji and Japanese keeps only its ASCII characters');
  check(cellsOut.includes('ANDR-uniend'),
        'so does an ID with line separators, text-direction marks and an emoji in it');
  closeAll();

  // ── 6. Memory ───────────────────────────────────────────────────────────
  if (QUICK) {
    console.log('\nMemory: skipped (--quick)');
  } else {
    section('Memory: what a flood of readers leaves behind');
    const floods = [
      [`${WAVE} readers with IDs of 12,000 characters`,
       (i) => `&readerId=ANDR-w1-${i}-` + 'x'.repeat(12000)],
      [`${WAVE} readers with normal IDs in very long addresses`,
       (i) => `&readerId=ANDR-w2-${i}-${crypto.randomUUID()}&junk=` + 'x'.repeat(12000)],
    ];
    for (const [label, query] of floods) {
      const start = await srv.heap();
      let connected = 0;
      for (let i = 0; i < WAVE; i += 100) {
        const batch = await Promise.all(Array.from({ length: Math.min(100, WAVE - i) }, (_, k) =>
          joinReader(srv, query(i + k), { wait: 8000 })));
        connected += batch.filter(r => r.state).length;
      }
      await sleep(1500);                               // let the server see them leave
      const grown = ((await srv.heap()) - start) / MB;
      check(connected >= WAVE * 0.95, `${label} connected`, `${connected} of ${WAVE}`);
      check(grown < LIMIT_MB, `${label}: the server holds on to little afterwards`,
            `live memory grew ${grown.toFixed(1)} MB, limit ${LIMIT_MB} MB`);
    }
  }

  await srv.stop();

  // ── 6b. Events with no data in them ─────────────────────────────────────
  // The controller is trusted, but an event with nothing in it (no data at all,
  // or null) must be ignored, not take the server down: each handler reads a
  // field of what it was sent, an uncaught throw stops the server, and the script
  // and the line on show live in its memory only. Each event is sent to a server
  // of its own (a fresh one whenever the last was stopped), so that one which does
  // take the server down can't end the run for the checks that come after.
  section('A logged-in controller that sends an event with no data');
  let lone = null;
  for (const event of ['update-index', 'update-live-text', 'set-intermission']) {
    if (!lone || !lone.alive()) lone = await startServer();
    const cookie = await login(lone, 'admin', lone.adminPassword);
    const before = JSON.stringify(json(await request(lone, '/api/state', { cookie })));
    for (const data of [undefined, null]) await sendEvent(lone, { type: 'controller', cookie, event, data, ack: false, wait: 400 });
    const after = JSON.stringify(json(await request(lone, '/api/state', { cookie })));
    check(lone.alive() && before !== 'null' && after === before,
          `${event} with no data is ignored, and the server keeps running`);
  }
  await lone.stop();

  // ── 7. The limit on remembered IDs ──────────────────────────────────────
  section('The limit on remembered IDs (the server is started with it lowered to 5)');
  if (MAX_IDS === null) {
    check(false, 'server.js has a limit on the IDs it remembers (MAX_UNIQUE_READER_IDS)');
    return;
  }
  const capped = await startServer({ cap: 5 });
  const cookie = await login(capped, 'admin', capped.adminPassword);
  const count  = async () => json(await request(capped, '/api/log', { cookie })) || {};
  const warnings = async () => { await sleep(300); return (capped.output.match(/\[readers\]/g) || []).length; };
  const visit = async (n, tag) => {
    const got = [];
    for (let i = 0; i < n; i++) got.push((await joinReader(capped, idQuery(`ANDR-${tag}-${i}`))).state);
    return got;
  };

  await request(capped, '/api/log/reset', { method: 'POST', cookie });
  const got = await visit(9, 'a');
  const c1  = await count();
  check(c1.uniqueReaders === 5, 'readers past the limit are not remembered', `${c1.uniqueReaders} of 9 counted, limit 5`);
  check(got.every(Boolean) && c1.totalSessions === 9, 'but all 9 are sent their captions and counted as sessions');
  check(await warnings() === 1, 'one warning is logged, not one for every reader');

  await request(capped, '/api/log/reset', { method: 'POST', cookie });
  check((await count()).uniqueReaders === 0, 'Reset clears the count');
  await visit(7, 'b');
  check((await count()).uniqueReaders === 5, 'and new IDs are remembered again');
  check(await warnings() === 2, 'with a warning again when the limit is reached again');
  await capped.stop();
}

main().then(() => finish(), (err) => {
  console.error('\nCould not finish: ' + err.message);
  return finish(2);
});

async function finish(code) {
  await Promise.all(running.map(s => s.stop().catch(() => {})));
  if (code === undefined) {
    console.log('');
    console.log(failed === 0 ? `PASS — all ${checks} checks passed.` : `FAIL — ${failed} of ${checks} checks failed.`);
    code = failed === 0 ? 0 : 1;
  }
  process.exit(code);
}

// Don't hang for ever if something stops answering.
setTimeout(() => { console.error('\nGave up after 5 minutes.'); process.exit(2); }, 300000).unref();
