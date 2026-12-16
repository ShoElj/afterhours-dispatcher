/**
 * Protocol-level checks against a running server. Unlike selftest.ts this talks
 * to the real WebSocket endpoint and asserts on real relay behaviour.
 *
 * Start the server with pacing enabled first:
 *   $env:MOCK_LLM=1; $env:MOCK_TOKEN_DELAY_MS=200; $env:SILENCE_PROMPT_MS=30000; npm run dev
 * then:
 *   npx tsx scripts/integration.ts
 */
import WebSocket from 'ws';

const port = process.env.PORT ?? '8080';
const base = `http://localhost:${port}`;
const callSid = `CAint${Date.now()}`;

let failures = 0;
function check(name: string, ok: boolean, detail = ''): void {
  if (ok) console.log(`  ok    ${name}`);
  else {
    failures += 1;
    console.error(`  FAIL  ${name} ${detail}`);
  }
}

type Message = { type: string; token?: string; last?: boolean; handoffData?: string };
const inbox: Message[] = [];
const waiters: (() => void)[] = [];

const ws = new WebSocket(`ws://localhost:${port}/ws`);
ws.on('message', (data) => {
  inbox.push(JSON.parse(data.toString()) as Message);
  for (const wake of waiters.splice(0)) wake();
});

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(predicate: () => boolean, timeoutMs = 8000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise<void>((resolve) => {
      waiters.push(resolve);
      setTimeout(resolve, 100);
    });
  }
  return predicate();
}

const spoken = () => inbox.filter((m) => m.type === 'text' && m.token).map((m) => m.token!).join('');
const closedTurns = () => inbox.filter((m) => m.type === 'text' && m.last === true).length;

async function main(): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve());
    ws.once('error', reject);
  });

  ws.send(
    JSON.stringify({
      type: 'setup',
      callSid,
      from: '+15550100042',
      to: '+15550100001',
      direction: 'inbound',
      connectionType: 'initial',
    }),
  );

  console.log('\nbarge-in');
  ws.send(JSON.stringify({ type: 'prompt', voicePrompt: 'My sink is leaking badly.', last: true }));

  const gotFirstToken = await waitFor(() => spoken().length > 0, 5000);
  check('agent starts speaking', gotFirstToken);

  const firstToken = inbox.find((m) => m.type === 'text' && m.token)?.token ?? '';
  const turnsBeforeInterrupt = closedTurns();
  const spokenBeforeInterrupt = spoken();

  ws.send(JSON.stringify({ type: 'interrupt', utteranceUntilInterrupt: firstToken.trim() }));

  await sleep(1200);
  check('no turn is closed after the caller cuts in', closedTurns() === turnsBeforeInterrupt);
  check('agent stops mid-sentence', spoken().length <= spokenBeforeInterrupt.length + 40);

  const transcriptResponse = await fetch(`${base}/api/calls/${callSid}`);
  const transcript = (await transcriptResponse.json()) as { role: string; text: string }[];
  const agentTurn = transcript.filter((t) => t.role === 'agent').at(-1);
  check('interrupted turn is persisted', Boolean(agentTurn));
  check('persisted text is marked interrupted', Boolean(agentTurn?.text.includes('[interrupted]')), agentTurn?.text ?? '');
  check('persisted text is truncated at the cut point', Boolean(agentTurn && agentTurn.text.length < 200), agentTurn?.text ?? '');

  console.log('\nsession survives');
  const turnsBefore = closedTurns();
  ws.send(JSON.stringify({ type: 'prompt', voicePrompt: 'Sorry — yes, send someone tonight.', last: true }));
  const recovered = await waitFor(() => closedTurns() > turnsBefore, 8000);
  check('a new turn completes after the interrupt', recovered);

  console.log('\nprotocol hygiene');
  const unknown = inbox.filter((m) => !['text', 'end', 'error'].includes(m.type));
  check('server sends only protocol message types', unknown.length === 0, JSON.stringify(unknown.slice(0, 2)));

  ws.close();
  await browserDemoCheck();

  console.log(failures === 0 ? '\nall integration checks passed\n' : `\n${failures} check(s) failed\n`);
  process.exit(failures === 0 ? 0 : 1);
}

/** The /demo page has no TwiML welcomeGreeting, so the server must open the
 *  call itself when the setup message carries customParameters.browserDemo. */
async function browserDemoCheck(): Promise<void> {
  console.log('\nbrowser demo greeting');
  const demo = new WebSocket(`ws://localhost:${port}/ws`);
  const messages: Message[] = [];
  await new Promise<void>((resolve, reject) => {
    demo.once('open', () => resolve());
    demo.once('error', reject);
  });
  demo.on('message', (data) => messages.push(JSON.parse(data.toString()) as Message));
  demo.send(
    JSON.stringify({
      type: 'setup',
      callSid: `CAweb${Date.now()}`,
      from: '+15550123456',
      to: '+15550100001',
      direction: 'inbound',
      connectionType: 'initial',
      customParameters: { browserDemo: 'true' },
    }),
  );
  const greeted = await waitFor(() => messages.some((m) => m.type === 'text' && m.last === true), 4000);
  const greeting = messages.map((m) => m.token ?? '').join('');
  check('browser demo receives a welcome greeting', greeted && /Thanks for calling/.test(greeting), greeting);
  demo.close();
}

main().catch((error) => {
  console.error('integration run failed:', error);
  process.exit(1);
});
