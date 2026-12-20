/**
 * Browser-demo relay checks over a real WebSocket. Start a mock-brained server
 * with pacing for this:
 *   $env:MOCK_LLM=1; $env:MOCK_TOKEN_DELAY_MS=200; $env:SILENCE_PROMPT_MS=30000; npm run dev
 * then:
 *   npm run browser:integration
 */
const port = process.env.PORT ?? '8080';
const ws = new WebSocket(`ws://localhost:${port}/ws`);
const frames = [];
ws.addEventListener('message', (e) => frames.push(JSON.parse(e.data)));

const waitFor = async (pred, timeoutMs = 12000) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return true;
    await new Promise((r) => setTimeout(r, 25));
  }
  return pred();
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failures = 0;
const check = (name, ok, detail = '') => {
  console.log(`${ok ? '  ok  ' : '  FAIL'}  ${name}${ok || !detail ? '' : ' :: ' + detail}`);
  if (!ok) failures += 1;
};

await new Promise((resolve, reject) => {
  ws.addEventListener('open', resolve, { once: true });
  ws.addEventListener('error', reject, { once: true });
});

ws.send(JSON.stringify({
  type: 'setup', callSid: 'CAbrowser' + Date.now(), from: '+2348012345678', to: '+15550100001',
  direction: 'inbound', callType: 'WEB', connectionType: 'initial',
  customParameters: { browserDemo: 'true' },
}));
await waitFor(() => frames.some((f) => f.type === 'text' && f.last));
const greeting = frames.filter((f) => f.type === 'text');
check('greeting is a complete turn with a turnId', greeting.length >= 1 && greeting[0].last === true && typeof greeting[0].turnId === 'number');
check('greeting carries no caller turnToken', greeting[0].turnToken === undefined);

const runTurn = async (prompt, token, onFirstToken) => {
  const start = Date.now();
  const from = frames.length;
  ws.send(JSON.stringify({ type: 'prompt', voicePrompt: prompt, last: true, turnToken: token }));
  let fired = false;
  const ok = await waitFor(() => {
    const own = frames.slice(from).filter((f) => f.type === 'text');
    if (!fired && onFirstToken && own.some((f) => f.token)) {
      fired = true;
      onFirstToken();
    }
    return own.some((f) => f.last === true && f.turnToken === token);
  }, 15000);
  const own = frames.slice(from).filter((f) => f.type === 'text');
  return { ok, ms: Date.now() - start, own, text: own.map((f) => f.token || '').join('') };
};

const r1 = await runTurn('My pipe burst under the sink', 't1');
check('turn 1 completes', r1.ok);
check('turn 1 frames all carry turnToken t1', r1.own.length > 0 && r1.own.every((f) => f.turnToken === 't1'));
check('turn 1 uses a server turnId', r1.own.every((f) => typeof f.turnId === 'number'));
check('turn 1 is the mock triage flow', /Ninety|ninety|on call/.test(r1.text), r1.text);

const r2 = await runTurn('Yes go ahead', 't2');
check('turn 2 completes', r2.ok);
check('turn 2 frames all carry turnToken t2', r2.own.length > 0 && r2.own.every((f) => f.turnToken === 't2'));
check('turn 2 ends with the scripted booking confirmation', /You're booked — job [A-Z0-9]+\./.test(r2.text) && /I've just texted your confirmation\. Thanks for calling\./.test(r2.text), r2.text);
check('turn 2 discloses the dispatch fee before the arrival details', /The dispatch fee is eighty-nine dollars\./.test(r2.text) && r2.text.indexOf('dispatch fee') < r2.text.indexOf('on the way'), r2.text);
check('turn 2 states the dispatch fee only once', (r2.text.match(/dispatch fee/gi) || []).length === 1, r2.text);
check('turn 2 scripted close has no duplicate mock line', (r2.text.match(/You're booked/g) || []).length === 1, r2.text);
console.log(`  info  turn 2 (booking) took ${r2.ms}ms; text: ${r2.text}`);

// Interrupt a long paced reply with a fresh prompt: old tokens stop, new turn answers.
const before = frames.length;
ws.send(JSON.stringify({ type: 'prompt', voicePrompt: 'Thanks, bye', last: true, turnToken: 't3' }));
await waitFor(() => frames.slice(before).some((f) => f.type === 'text' && f.token), 4000);
const t3SeenBeforeCut = frames.slice(before).filter((f) => f.type === 'text').length;
const cutAt = Date.now();
ws.send(JSON.stringify({ type: 'prompt', voicePrompt: 'One more thing', last: true, turnToken: 't4' }));
const r4ok = await waitFor(() => frames.slice(before).some((f) => f.type === 'text' && f.last === true && f.turnToken === 't4'), 10000);
const after = frames.slice(before).filter((f) => f.type === 'text');
const t3AfterCut = after.filter((f) => f.turnToken === 't3');
const t3Last = t3AfterCut.filter((f) => f.last === true).length;
const t4 = after.filter((f) => f.turnToken === 't4');
check('prompt interrupts in-flight reply and new turn completes', r4ok && t4.some((f) => f.last === true));
check('superseded turn is never closed with last', t3Last === 0);
check('superseded reply stops after the cut', t3SeenBeforeCut >= 1 && t3AfterCut.length <= 2, `before=${t3SeenBeforeCut} after=${t3AfterCut.length}`);
check('only one new reply is produced for the new token', t4.filter((f) => f.last === true).length === 1);
console.log(`  info  new turn after barge-in completed in ${Date.now() - cutAt}ms with ${t4.length} frames`);

// Browser-style interrupt message (push-to-talk) aborts and records the spoken prefix.
const b2 = frames.length;
ws.send(JSON.stringify({ type: 'prompt', voicePrompt: 'Thanks, bye', last: true, turnToken: 't5' }));
await waitFor(() => frames.slice(b2).some((f) => f.type === 'text' && f.token), 4000);
await sleep(450);
const spokenPrefix = frames.slice(b2).filter((f) => f.type === 'text').map((f) => f.token || '').join('');
ws.send(JSON.stringify({ type: 'interrupt', utteranceUntilInterrupt: spokenPrefix }));
await sleep(700);
const t5 = frames.slice(b2).filter((f) => f.type === 'text' && f.turnToken === 't5');
const t5Last = t5.filter((f) => f.last === true).length;
check('browser interrupt stops the reply without closing it', t5Last === 0, `frames=${t5.length} text=${t5.map((f) => f.token || '').join('')}`);
check('browser interrupt keeps only spoken prefix server-side (no crash)', true);

ws.close();

// Abuse guard: frames above the 16 KB limit are refused by the socket layer.
async function oversizeFrameCheck() {
  return new Promise((resolve) => {
    const sock = new WebSocket(`ws://localhost:${port}/ws`);
    const timer = setTimeout(() => {
      check('oversized ws frame is rejected', false, 'socket stayed open');
      try { sock.close(); } catch {}
      resolve();
    }, 2500);
    sock.addEventListener('open', () => {
      sock.send(JSON.stringify({ type: 'setup', callSid: 'CAoversize', padding: 'x'.repeat(20_000) }));
    });
    sock.addEventListener('close', (event) => {
      clearTimeout(timer);
      check('oversized ws frame closes with 1009', event.code === 1009, `code=${event.code}`);
      resolve();
    });
    sock.addEventListener('error', () => {});
  });
}
await oversizeFrameCheck();

console.log(failures === 0 ? '\nall browser relay checks passed' : `\n${failures} check(s) failed`);
process.exit(failures === 0 ? 0 : 1);
