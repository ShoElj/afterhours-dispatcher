import Fastify, { type FastifyRequest } from 'fastify';
import websocket from '@fastify/websocket';
import formbody from '@fastify/formbody';
import twilio from 'twilio';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

import { maskPhone, publicEvent, publicJob } from './privacy.js';
import { config, llmLabel, twilioConfigured, wsUrl } from './config.js';
import * as store from './db.js';
import { subscribe } from './events.js';
import { buildGreeting } from './prompt.js';
import { activeModel, activeProvider, handleRelayClose, handleRelayMessage, hasSession, sessionCount } from './relay.js';

const here = dirname(fileURLToPath(import.meta.url));
const dashboardPath = join(here, '..', 'public', 'dashboard.html');
const demoPath = join(here, '..', 'public', 'demo.html');

const app = Fastify({ logger: false, trustProxy: true });

// Last resort. Known bad input is handled where it arrives; if something
// unforeseen slips through, one broken call must not hang up all the others.
process.on('uncaughtException', (error) => console.error('[process] uncaught exception', error));
process.on('unhandledRejection', (error) => console.error('[process] unhandled rejection', error));

/** The visitor's address. X-Forwarded-For can be forged by the visitor, so on
 *  Render use the header its Cloudflare edge overwrites. */
function clientIp(request: FastifyRequest): string {
  const edge = process.env.RENDER ? request.headers['cf-connecting-ip'] : undefined;
  return (typeof edge === 'string' && edge) || request.ip || 'unknown';
}

await app.register(formbody);
await app.register(websocket, { options: { maxPayload: 16 * 1024 } });

/* ------------------------------------------------------------------ *
 * TwiML
 * ------------------------------------------------------------------ */

function xmlEscape(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function conversationRelayTwiml(): string {
  const attrs: Record<string, string> = {
    url: wsUrl,
    welcomeGreeting: buildGreeting(),
    welcomeGreetingInterruptible: 'speech',
    language: 'en-US',
    transcriptionProvider: 'Deepgram',
    turnDetection: 'true',
    speechTimeout: 'auto',
    interruptSensitivity: 'medium',
    interruptible: 'speech',
    dtmfDetection: 'false',
    hints:
      'plumbing, leak, burst pipe, water heater, shutoff valve, sewage, sump pump, ' +
      'breaker, outlet, fuse box, no power, furnace, no heat, air conditioning, thermostat, ' +
      'Northline, dispatch, appointment',
    applicationReconnect: 'true',
  };

  // Optional voice overrides. Left unset we inherit Twilio's defaults, which is
  // the safest thing to do before you have listened to candidates.
  if (process.env.TTS_PROVIDER) attrs.ttsProvider = process.env.TTS_PROVIDER;
  if (process.env.TTS_VOICE) attrs.voice = process.env.TTS_VOICE;

  const rendered = Object.entries(attrs)
    .map(([key, value]) => `${key}="${xmlEscape(value)}"`)
    .join(' ');

  const action = config.publicUrl ? ` action="${xmlEscape(`${config.publicUrl}/connect-action`)}"` : '';

  return `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Connect${action}>
    <ConversationRelay ${rendered} />
  </Connect>
</Response>`;
}

/* ------------------------------------------------------------------ *
 * Request authentication
 * ------------------------------------------------------------------ */

type Body = Record<string, string> | undefined;

function signatureValid(url: string, body: Body, signature: string | undefined): boolean {
  if (!config.validateSignature) return true;
  if (!config.twilio.authToken || !config.publicUrl) return true; // nothing to check against
  if (!signature) return false;
  try {
    return twilio.validateRequest(config.twilio.authToken, signature, url, body ?? {});
  } catch {
    return false;
  }
}

app.all('/twiml', async (request, reply) => {
  const signature = request.headers['x-twilio-signature'];
  const ok = signatureValid(
    `${config.publicUrl}${request.url}`,
    request.body as Body,
    typeof signature === 'string' ? signature : undefined,
  );

  if (!ok) {
    console.warn('[http] rejected unauthenticated /twiml');
    return reply.code(403).send('Forbidden');
  }

  return reply.type('text/xml').send(conversationRelayTwiml());
});

/** Called when Conversation Relay hands control back (transfer, silence, hangup). */
app.all('/connect-action', async (request, reply) => {
  const body = (request.body ?? {}) as Record<string, string>;
  const signature = request.headers['x-twilio-signature'];
  if (!signatureValid(`${config.publicUrl}${request.url}`, body, typeof signature === 'string' ? signature : undefined)) {
    return reply.code(403).send('Forbidden');
  }
  const handoffRaw = body.HandoffData ?? body.handoffData ?? body.handoff_data ?? '';
  let handoff: { reason?: string; summary?: string; jobId?: string } = {};
  try {
    handoff = ((handoffRaw && JSON.parse(handoffRaw)) || {}) as typeof handoff;
  } catch {
    handoff = { reason: 'unparsed' };
  }

  console.log('[http] connect-action', JSON.stringify(handoff));
  const wantsHuman = handoff.reason !== 'caller_went_silent' && handoff.reason !== 'hangup';

  // Never hand the manager's number to a request nobody could verify.
  const verifiable = Boolean(config.twilio.authToken && config.publicUrl) || !config.validateSignature;
  if (wantsHuman && verifiable && config.business.onCallPhone) {
    return reply.type('text/xml').send(`<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Say voice="Polly.Joanna">Connecting you to our on-call manager now.</Say>
  <Dial timeout="30">${xmlEscape(config.business.onCallPhone)}</Dial>
  <Say voice="Polly.Joanna">No one picked up just now. Please call back in a few minutes.</Say>
</Response>`);
  }

  return reply.type('text/xml').send(`<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Say voice="Polly.Joanna">Thanks for calling ${xmlEscape(config.business.name)}. Take care.</Say>
  <Hangup />
</Response>`);
});

/* ------------------------------------------------------------------ *
 * WebSocket: Conversation Relay + browser demo
 * ------------------------------------------------------------------ */

const WS_MAX_FRAME_BYTES = 16 * 1024;
const WS_MAX_SOCKETS = 80;
const WS_MAX_SOCKETS_PER_IP = 8;
const WS_MAX_CONNECTS_PER_IP = 24;
const WS_SETUP_DEADLINE_MS = 10_000;
const WS_PING_MS = 30_000;
const WS_CONNECT_WINDOW_MS = 60_000;
const WS_MAX_MESSAGES = 120;
const WS_MESSAGE_WINDOW_MS = 10_000;

const wsConnectsByIp = new Map<string, number[]>();
const socketsByIp = new Map<string, number>();
let activeSockets = 0;

function allowWsConnect(ip: string): boolean {
  const now = Date.now();
  const recent = (wsConnectsByIp.get(ip) ?? []).filter((at) => now - at < WS_CONNECT_WINDOW_MS);
  if (recent.length >= WS_MAX_CONNECTS_PER_IP) {
    wsConnectsByIp.set(ip, recent);
    return false;
  }
  recent.push(now);
  wsConnectsByIp.set(ip, recent);
  // Bound memory if someone sprays random addresses through a proxy.
  if (wsConnectsByIp.size > 2000) {
    for (const [key, times] of wsConnectsByIp) {
      if (times.length === 0 || now - times[times.length - 1]! >= WS_CONNECT_WINDOW_MS) {
        wsConnectsByIp.delete(key);
      }
    }
  }
  return true;
}

app.register(async (instance) => {
  instance.get('/ws', { websocket: true }, (socket, request) => {
    // First, because a rejected socket can still emit an error.
    socket.on('error', (error: Error) => console.error('[ws] socket error', error.message));
    const ip = clientIp(request);
    const openForIp = socketsByIp.get(ip) ?? 0;
    if (activeSockets >= WS_MAX_SOCKETS || openForIp >= WS_MAX_SOCKETS_PER_IP) {
      console.warn('[ws] connection rejected: server busy');
      socket.close(1013, 'busy');
      return;
    }
    if (!allowWsConnect(ip)) {
      console.warn('[ws] connection rejected: rate limit');
      socket.close(1013, 'rate limited');
      return;
    }

    const signature = request.headers['x-twilio-signature'];
    const wsUrlForCheck = `${config.publicUrl.replace(/^http/, 'ws')}${request.url}`;
    const ok = signatureValid(
      wsUrlForCheck,
      undefined,
      typeof signature === 'string' ? signature : undefined,
    );

    if (!ok) {
      console.warn('[ws] signature check failed');
      if (process.env.STRICT_WS_AUTH === '1') {
        socket.close(1008, 'unauthorized');
        return;
      }
    }

    activeSockets += 1;
    socketsByIp.set(ip, openForIp + 1);
    // Idle and dead connections must not occupy a line a caller needs.
    const setupDeadline = setTimeout(() => {
      if (!hasSession(socket)) socket.close(1008, 'no call started');
    }, WS_SETUP_DEADLINE_MS);
    let answered = true;
    socket.on('pong', () => { answered = true; });
    const pinger = setInterval(() => {
      if (!answered) return socket.terminate();
      answered = false;
      socket.ping();
    }, WS_PING_MS);
    let released = false;
    let msgWindowStart = Date.now();
    let msgCount = 0;

    socket.on('message', (data: Buffer) => {
      const raw = data.toString();
      if (Buffer.byteLength(raw, 'utf8') > WS_MAX_FRAME_BYTES) {
        socket.close(1009, 'message too large');
        return;
      }
      const now = Date.now();
      if (now - msgWindowStart > WS_MESSAGE_WINDOW_MS) {
        msgWindowStart = now;
        msgCount = 0;
      }
      msgCount += 1;
      if (msgCount > WS_MAX_MESSAGES) {
        socket.close(1008, 'message rate limit');
        return;
      }
      handleRelayMessage(socket, raw);
    });
    socket.on('close', () => {
      if (!released) {
        released = true;
        activeSockets -= 1;
        const left = (socketsByIp.get(ip) ?? 1) - 1;
        if (left > 0) socketsByIp.set(ip, left);
        else socketsByIp.delete(ip);
        clearTimeout(setupDeadline);
        clearInterval(pinger);
      }
      handleRelayClose(socket);
    });
  });
});

/* ------------------------------------------------------------------ *
 * Dashboard API
 * ------------------------------------------------------------------ */

app.get('/health', async () => ({
  ok: true,
  model: activeModel(),
  provider: activeProvider(),
  mock: config.mockLlm,
  commit: (process.env.RENDER_GIT_COMMIT ?? '').slice(0, 7) || 'local',
  sessions: sessionCount(),
  twilio: twilioConfigured,
  publicUrl: config.publicUrl || null,
}));

app.get('/api/stats', async () => store.stats());
app.get('/api/jobs', async () => store.recentJobs(25).map(publicJob));
app.get('/api/calls', async () =>
  store.recentCalls(15).map((call) => ({ ...call, from_number: maskPhone(call.from_number) })),
);
app.get('/api/calls/:sid', async (request, reply) => {
  const { sid } = request.params as { sid: string };
  return reply.send(store.transcript(sid));
});

const STREAMS_MAX = 100;
const STREAMS_MAX_PER_IP = 10;
const STREAM_MAX_BACKLOG_BYTES = 1024 * 1024;
const streamsByIp = new Map<string, number>();
let activeStreams = 0;

app.get('/api/events', (request, reply) => {
  const ip = clientIp(request);
  const openForIp = streamsByIp.get(ip) ?? 0;
  if (activeStreams >= STREAMS_MAX || openForIp >= STREAMS_MAX_PER_IP) {
    void reply.code(429).send({ error: 'Too many open consoles.' });
    return;
  }
  activeStreams += 1;
  streamsByIp.set(ip, openForIp + 1);
  reply.hijack();
  reply.raw.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });

  const send = (payload: unknown) => {
    // A viewer that stopped reading would otherwise buffer in memory forever.
    if (reply.raw.writableLength > STREAM_MAX_BACKLOG_BYTES) return void reply.raw.destroy();
    reply.raw.write(`data: ${JSON.stringify(payload)}\n\n`);
  };
  send({ kind: 'hello', model: activeModel() });

  const unsubscribe = subscribe((event) => send(publicEvent(event)));
  const heartbeat = setInterval(() => reply.raw.write(': ping\n\n'), 20_000);

  reply.raw.on('error', () => reply.raw.destroy());
  reply.raw.on('close', () => {
    activeStreams -= 1;
    const left = (streamsByIp.get(ip) ?? 1) - 1;
    if (left > 0) streamsByIp.set(ip, left);
    else streamsByIp.delete(ip);
    clearInterval(heartbeat);
    unsubscribe();
  });
});

/* ------------------------------------------------------------------ *
 * "Call me" — lets a judge trigger an outbound call from the browser.
 * Guarded: allowlist only, plus a coarse rate limit. An open endpoint that
 * dials arbitrary numbers is a toll-fraud magnet.
 * ------------------------------------------------------------------ */

let client: ReturnType<typeof twilio> | null = twilioConfigured
  ? twilio(config.twilio.accountSid, config.twilio.authToken)
  : null;

const callLog: number[] = [];

app.post('/api/call-me', async (request, reply) => {
  if (!client || !config.publicUrl) {
    return reply.code(503).send({ error: 'Outbound calling is not configured on this server.' });
  }

  const body = (request.body ?? {}) as { to?: string };
  const to = String(body.to ?? '').replace(/[^\d+]/g, '');
  const allowed = (process.env.DEMO_ALLOWED_NUMBERS ?? '')
    .split(',')
    .map((n) => n.trim())
    .filter(Boolean);

  if (!/^\+\d{8,15}$/.test(to)) {
    return reply.code(400).send({ error: 'Send { to: "+15551234567" }.' });
  }
  if (!allowed.includes(to)) {
    return reply.code(403).send({ error: 'That number is not on this demo allowlist.' });
  }

  const recent = callLog.filter((at) => Date.now() - at < 3_600_000);
  callLog.length = 0;
  callLog.push(...recent);
  if (recent.length >= 5) {
    return reply.code(429).send({ error: 'Demo call limit reached. Try again in an hour.' });
  }

  try {
    const call = await client.calls.create({ to, from: config.twilio.fromNumber, url: `${config.publicUrl}/twiml` });
    callLog.push(Date.now());
    return { queued: true, sid: call.sid };
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    console.error('[call-me] failed', detail);
    return reply.code(502).send({ error: detail });
  }
});

/* ------------------------------------------------------------------ *
 * Dashboard page
 * ------------------------------------------------------------------ */

app.get('/', async (_request, reply) => {
  try {
    const html = readFileSync(dashboardPath, 'utf8');
    return reply.type('text/html').send(html);
  } catch {
    return reply
      .type('text/html')
      .send('<h1>Dashboard asset missing</h1><p>public/dashboard.html not found.</p>');
  }
});

/** Browser voice demo: Web Speech API on the client, same relay protocol
 *  on the server. Lets anyone talk to the dispatcher with no telephony. */
app.get('/demo', async (_request, reply) => {
  try {
    const html = readFileSync(demoPath, 'utf8');
    return reply.type('text/html').send(html);
  } catch {
    return reply.type('text/html').send('<h1>Demo asset missing</h1>');
  }
});

/* ------------------------------------------------------------------ *
 * Boot
 * ------------------------------------------------------------------ */

await app.listen({ port: config.port, host: '0.0.0.0' });

console.log(`
  AfterHours dispatcher
  ---------------------
  listening      http://localhost:${config.port}
  relay ws       ${wsUrl}
  brain          ${llmLabel()}
  twilio         ${twilioConfigured ? `number ${config.twilio.fromNumber}` : 'not configured (SMS simulated)'}
  signature      ${config.validateSignature ? 'on' : 'OFF'}
`);

if (!config.publicUrl) {
  console.warn('  ! PUBLIC_URL is empty. Twilio needs a public wss:// address. Set it before dialling.\n');
}
if (config.mockLlm && !process.env.MOCK_LLM) {
  console.warn('  ! No LLM key found (OPENAI_API_KEY or GEMINI_API_KEY) — running the scripted mock brain.\n');
}
