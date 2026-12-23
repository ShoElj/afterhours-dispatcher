/**
 * Tries to break the server. Starts its own copies on spare ports with the
 * mock brain (or a stalled fake model), so it never touches a real deployment.
 *   npm run resilience
 */
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import WebSocket from 'ws';

const dir = mkdtempSync(join(tmpdir(), 'afterhours-resilience-'));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let failures = 0;
const check = (name, ok, detail = '') => {
  if (!ok) failures += 1;
  console.log(`  ${ok ? 'ok   ' : 'FAIL '} ${name}${ok ? '' : ` ${detail}`}`);
};

async function startServer(port, env = {}) {
  const state = { exited: false, log: '' };
  const child = spawn('npx', ['tsx', 'src/index.ts'], {
    detached: true,
    env: {
      ...process.env, PORT: String(port), DB_PATH: join(dir, `${port}.db`), PUBLIC_URL: '',
      TWILIO_ACCOUNT_SID: '', TWILIO_AUTH_TOKEN: '', TWILIO_PHONE_NUMBER: '',
      MOCK_LLM: '1', RENDER: 'true', ...env,
    },
  });
  child.stdout.on('data', (d) => { state.log += d; });
  child.stderr.on('data', (d) => { state.log += d; });
  child.on('exit', () => { state.exited = true; });
  const http = `http://127.0.0.1:${port}`;
  const alive = async () => {
    try { return (await fetch(`${http}/health`, { signal: AbortSignal.timeout(3000) })).ok; } catch { return false; }
  };
  for (let i = 0; i < 60 && !(await alive()); i += 1) await sleep(200);
  const stop = () => { try { process.kill(-child.pid); } catch {} };
  return { state, http, ws: `ws://127.0.0.1:${port}/ws`, alive, stop };
}

let nextIp = 1;
/** Each caller gets its own address, as Cloudflare reports it in production. */
const freshIp = () => `203.0.113.${(nextIp += 1)}`;

function open(server, ip = freshIp(), headers = {}) {
  return new Promise((resolve) => {
    const socket = new WebSocket(server.ws, { headers: { 'cf-connecting-ip': ip, ...headers } });
    const client = { socket, frames: [], closed: null, send: (m) => socket.readyState === 1 && socket.send(typeof m === 'string' ? m : JSON.stringify(m)) };
    client.text = () => client.frames.filter((f) => f.type === 'text').map((f) => f.token).join('');
    socket.on('message', (d) => client.frames.push(JSON.parse(d)));
    socket.on('close', (code) => { client.closed = code; resolve(client); });
    socket.on('error', () => resolve(client));
    socket.on('open', () => setTimeout(() => resolve(client), 30));
  });
}
const setup = (callSid, extra = {}) => ({
  type: 'setup', callSid, from: '+15550100000', connectionType: 'initial',
  customParameters: { browserDemo: 'true' }, ...extra,
});
const say = (voicePrompt, extra = {}) => ({ type: 'prompt', voicePrompt, last: true, ...extra });
const until = async (test, ms = 5000) => {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(25)) if (await test()) return true;
  return false;
};

/* ---------------- one malformed message must not end the process -------- */
async function malformed() {
  console.log('\nmalformed messages');
  const evil = '{"toString":1,"valueOf":1}';
  const payloads = {
    'JSON null': ['null'],
    'JSON array and number': ['[]', '5', '""'],
    'not JSON': ['{{{', '\u0000\ud800'],
    'object as callSid': [`{"type":"setup","callSid":${evil}}`],
    'object as caller number': [`{"type":"setup","callSid":"CAm1","from":${evil}}`],
    'object as speech': [setup('CAm2'), `{"type":"prompt","last":true,"voicePrompt":${evil}}`],
    'object as turn token': [setup('CAm3'), `{"type":"prompt","last":true,"voicePrompt":"hi","turnToken":${evil}}`],
    'object as interrupt text': [setup('CAm4'), `{"type":"interrupt","utteranceUntilInterrupt":${evil}}`],
    'null parameters': ['{"type":"setup","callSid":null,"from":null,"customParameters":null}'],
    'speech before setup': [say('hello'), { type: 'interrupt' }, { type: 'dtmf', digit: '1' }],
  };
  let server = await startServer(8201);
  for (const [name, messages] of Object.entries(payloads)) {
    const c = await open(server);
    for (const m of messages) c.send(m);
    await sleep(150);
    c.socket.terminate();
    const ok = !server.state.exited && (await server.alive());
    check(`survives ${name}`, ok, 'SERVER DIED');
    if (!ok) { server.stop(); await sleep(300); server = await startServer(8201); }
  }
  for (const body of ['HandoffData=null', 'HandoffData=%7B', 'HandoffData=5']) {
    const r = await fetch(`${server.http}/connect-action`, { method: 'POST', body, headers: { 'content-type': 'application/x-www-form-urlencoded' } });
    check(`connect-action handles ${body}`, r.status === 200, String(r.status));
  }
  server.stop();
}

/* ---------------- callers must not reach each other's calls ------------- */
async function isolation() {
  console.log('\ncall isolation');
  const server = await startServer(8202, { MOCK_TOKEN_DELAY_MS: '20' });
  const victim = await open(server);
  victim.send(setup('CAvictim'));
  await until(() => victim.text().includes('What'));
  const before = victim.frames.length;
  const attacker = await open(server);
  attacker.send(say('book it now', { callSid: 'CAvictim' }));
  await sleep(500);
  check("cannot speak into someone else's call", victim.frames.length === before);
  attacker.send(setup('CAvictim', { connectionType: 'reconnect' }));
  await sleep(200);
  const heard = attacker.frames.length;
  victim.send(say('my sink is leaking'));
  check('victim still gets their own answer', await until(() => victim.text().includes('ninety minutes')));
  check('attacker hears none of it', !attacker.frames.slice(heard).some((f) => /ninety/.test(f.token ?? '')));

  const again = await open(server);
  again.send(setup('CAvictim'));
  again.send(say('tampering with the record'));
  await sleep(300);
  const transcript = await (await fetch(`${server.http}/api/calls/CAvictim`)).text();
  check("cannot write into someone else's transcript", !transcript.includes('tampering'));

  // Twilio reconnects the same phone call on a new socket after a network drop.
  const phone = { customParameters: {} };
  const first = await open(server);
  first.send(setup('CAphone', phone));
  first.send(say('my kitchen is flooding'));
  await until(() => first.text().includes('ninety minutes'));
  await sleep(300);
  first.socket.terminate();
  await sleep(200);
  const second = await open(server);
  second.send(setup('CAphone', { ...phone, connectionType: 'reconnect' }));
  await sleep(100);
  second.send(say('yes go ahead'));
  check('a dropped phone call resumes where it left off', await until(() => /booked/i.test(second.text())), second.text());
  server.stop();
}

/* ---------------- one visitor must not use up the demo ------------------ */
async function exhaustion() {
  console.log('\nresource exhaustion');
  const server = await startServer(8203);
  const spoofed = [];
  for (let i = 0; i < 90; i += 1) spoofed.push(open(server, '198.51.100.7', { 'x-forwarded-for': `10.9.${i}.1` }));
  const hogs = await Promise.all(spoofed);
  const held = hogs.filter((c) => c.closed === null).length;
  check('one address cannot hold every line, even with forged headers', held <= 8, `held ${held}`);
  const judge = await open(server);
  judge.send(setup('CAjudge'));
  check('another caller still gets through', await until(() => judge.text().length > 0, 1500), 'demo was full');
  judge.socket.terminate();
  check('a silent connection that never starts a call is dropped', await until(() => hogs.every((c) => c.closed !== null), 13_000));

  const spam = await open(server);
  for (let i = 0; i < 60; i += 1) spam.send(setup(`CAspam${i}`));
  await sleep(300);
  const { sessions } = await (await fetch(`${server.http}/health`)).json();
  check('repeated setup opens one call, not sixty', sessions <= 1, `sessions ${sessions}`);
  spam.socket.terminate();

  const flood = await open(server);
  flood.send(setup('CAflood'));
  for (let i = 0; i < 100; i += 1) flood.send(say(`question ${i}`));
  await sleep(1500);
  const calls = await (await fetch(`${server.http}/api/calls/CAflood`)).json();
  const turns = calls.filter((t) => t.role === 'caller').length;
  check('a burst of speech is not all sent to the model', turns <= 15, `${turns} turns`);
  check('the caller is told to slow down', /slow|moment/i.test(flood.text()));
  flood.socket.terminate();

  const streams = [];
  const aborts = [];
  for (let i = 0; i < 150; i += 1) {
    const a = new AbortController(); aborts.push(a);
    streams.push(fetch(`${server.http}/api/events`, { signal: a.signal, headers: { 'cf-connecting-ip': '198.51.100.8' } }).catch(() => null));
  }
  const statuses = await Promise.all(streams);
  const accepted = statuses.filter((r) => r?.status === 200).length;
  check('console streams are capped per address', accepted <= 10, `accepted ${accepted}`);
  aborts.forEach((a) => a.abort());

  const started = Date.now();
  const slow = await open(server);
  slow.send(setup('CAregex'));
  for (const text of [`no${' '.repeat(1900)}x smell gas`, 'no a '.repeat(390) + 'fire', 'smell '.repeat(330), 'gas line is '.repeat(160)]) slow.send(say(text));
  await server.alive();
  check('hostile text does not stall the server', Date.now() - started < 1500, `${Date.now() - started}ms`);
  check('server is healthy after all of it', await server.alive());
  server.stop();
}

/* ---------------- a stalled model must not strand the caller ------------ */
async function stalledModel() {
  console.log('\nstalled model');
  const fake = createServer((req, res) => {
    req.resume();
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'Let me ' } }] })}\n\n`); // then nothing
  });
  await new Promise((resolve) => fake.listen(8299, '127.0.0.1', resolve));
  const server = await startServer(8204, {
    MOCK_LLM: '', LLM_PROVIDER: 'compatible', LLM_BASE_URL: 'http://127.0.0.1:8299/v1',
    LLM_API_KEY: 'x', LLM_MODEL: 'stalls', TURN_TIMEOUT_MS: '3000',
  });
  const c = await open(server);
  c.send(setup('CAstall'));
  await sleep(100);
  c.send(say('my sink is leaking'));
  check('caller gets an answer when the model freezes mid-sentence', await until(() => /snag/.test(c.text()), 6000), c.text());
  server.stop();
  fake.closeAllConnections();
  fake.close();
}

await Promise.all([malformed(), isolation(), exhaustion(), stalledModel()]);
rmSync(dir, { recursive: true, force: true });
console.log(failures === 0 ? '\nall resilience checks passed\n' : `\n${failures} resilience check(s) failed\n`);
process.exit(failures === 0 ? 0 : 1);
