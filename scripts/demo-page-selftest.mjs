import fs from 'node:fs';
import vm from 'node:vm';

const html = fs.readFileSync(new URL('../public/demo.html', import.meta.url), 'utf8');
const script = html.match(/<script>([\s\S]*)<\/script>/)[1];

class FakeElement {
  constructor(tag = 'DIV') {
    this.tagName = tag.toUpperCase();
    this.children = [];
    this.parent = null;
    this.textContent = '';
    this.disabled = false;
    this.value = '';
    this.scrollTop = 0;
    this.scrollHeight = 0;
    this.attributes = {};
    this._classes = new Set();
    this._listeners = {};
    this.classList = {
      add: (...cs) => cs.forEach((c) => this._classes.add(c)),
      remove: (...cs) => cs.forEach((c) => this._classes.delete(c)),
      contains: (c) => this._classes.has(c),
    };
  }
  get className() { return [...this._classes].join(' '); }
  set className(v) { this._classes = new Set(String(v).split(/\s+/).filter(Boolean)); }
  set innerHTML(v) {
    if (v === '') { for (const c of this.children) c.parent = null; this.children = []; }
  }
  get innerHTML() { return this.children.map((c) => c.textContent).join('|'); }
  appendChild(child) {
    child.parent = this;
    this.children.push(child);
    return child;
  }
  remove() {
    if (!this.parent) return;
    const i = this.parent.children.indexOf(this);
    if (i >= 0) this.parent.children.splice(i, 1);
    this.parent = null;
  }
  addEventListener(type, fn) { (this._listeners[type] ||= []).push(fn); }
  dispatch(type, ev = {}) {
    const event = { preventDefault() {}, ...ev };
    for (const fn of this._listeners[type] || []) fn(event);
    return event;
  }
  setAttribute(k, v) { this.attributes[k] = String(v); }
  getAttribute(k) { return this.attributes[k]; }
  setPointerCapture() {}
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitUntil(pred, timeout = 2000, every = 10) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (pred()) return true;
    await sleep(every);
  }
  return pred();
}

let failures = 0;
function check(name, ok, detail = '') {
  console.log(`${ok ? '  ok  ' : '  FAIL'}  ${name}${ok || detail === '' ? '' : ' :: ' + detail}`);
  if (!ok) failures += 1;
}

function boot() {
  const ids = ['feed', 'status', 'dot', 'start', 'hangup', 'send', 'typed', 'hint', 'ptt', 'voice'];
  const els = {};
  for (const id of ids) els[id] = new FakeElement(id === 'typed' ? 'input' : id === 'ptt' || id === 'start' || id === 'hangup' || id === 'send' ? 'button' : 'div');
  els.hangup.disabled = true;
  els.send.disabled = true;
  els.ptt.disabled = true;
  const feed = els.feed;

  const chips = [
    'Water is pouring out from under my kitchen sink right now!',
    "My AC stopped cooling. I'd like to book a tune-up.",
    'My breaker keeps tripping and I need an electrician.',
    'I need to speak to a manager about my bill.',
  ].map((say) => {
    const el = new FakeElement('button');
    el.setAttribute('data-say', say);
    el.disabled = true;
    return el;
  });

  const doc = {
    activeElement: null,
    getElementById: (id) => els[id],
    createElement: (tag) => new FakeElement(tag),
    querySelectorAll: (selector) => (selector === '.chip' ? chips : []),
  };

  const recs = [];
  class FakeSpeechRecognition {
    constructor() {
      this.started = false;
      this.stopped = false;
      this.aborted = false;
      recs.push(this);
    }
    start() {
      if (this.started) {
        const e = new Error('recognition already started');
        e.name = 'InvalidStateError';
        throw e;
      }
      this.started = true;
      this.onstart?.({});
    }
    stop() { this.stopped = true; }
    abort() { this.aborted = true; }
    emitResults(results, resultIndex = 0) {
      const mapped = results.map((r) => {
        const alts = (r.alts || [{ t: r.t, c: r.c }]).map((a) => ({ transcript: a.t, confidence: a.c ?? 0.9 }));
        alts.isFinal = Boolean(r.final);
        return alts;
      });
      this.onresult?.({ resultIndex, results: mapped });
    }
    emitEnd() { this.onend?.({}); }
    emitError(error) { this.onerror?.({ error }); }
    emitSpeechEnd() { this.onspeechend?.({}); }
  }

  class FakeUtterance {
    constructor(text) {
      this.text = text;
      this.onend = null;
      this.onerror = null;
      this.voice = null;
      this.rate = 1;
      this.pitch = 1;
      this.volume = 1;
    }
  }
  const speech = {
    current: null,
    spoken: [],
    cancelled: 0,
    voices: [{ name: 'Google US English', lang: 'en-US' }],
    getVoices() { return this.voices; },
    onvoiceschanged: null,
    speak(u) { this.current = u; this.spoken.push(u.text); },
    cancel() {
      this.cancelled += 1;
      const u = this.current;
      this.current = null;
      if (u && u.onerror) u.onerror({ error: 'interrupted' });
    },
    finish() {
      const u = this.current;
      if (!u) throw new Error('nothing is speaking');
      this.current = null;
      if (u.onend) u.onend({});
    },
  };

  const sockets = [];
  class FakeWebSocket {
    static OPEN = 1;
    static CONNECTING = 0;
    static CLOSED = 3;
    constructor(url) {
      this.url = url;
      this.readyState = 0;
      this.sent = [];
      sockets.push(this);
    }
    send(data) {
      if (this.readyState !== 1) throw new Error('socket is not open');
      this.sent.push(JSON.parse(data));
    }
    close() {
      this.readyState = 3;
      this.onclose?.({});
    }
    serverOpen() {
      this.readyState = 1;
      this.onopen?.({});
    }
    sendFromServer(payload) {
      this.onmessage?.({ data: JSON.stringify(payload) });
    }
    prompts() { return this.sent.filter((m) => m.type === 'prompt'); }
    interrupts() { return this.sent.filter((m) => m.type === 'interrupt'); }
  }

  const winListeners = {};
  const window = {
    SpeechRecognition: FakeSpeechRecognition,
    webkitSpeechRecognition: undefined,
    speechSynthesis: speech,
    addEventListener(type, fn) { (winListeners[type] ||= []).push(fn); },
  };
  const bgSetTimeout = (fn, ms, ...args) => {
    const t = setTimeout(fn, ms, ...args);
    if (t && t.unref) t.unref();
    return t;
  };
  const context = vm.createContext({
    window,
    document: doc,
    speechSynthesis: speech,
    SpeechSynthesisUtterance: FakeUtterance,
    SpeechRecognition: FakeSpeechRecognition,
    WebSocket: FakeWebSocket,
    location: { protocol: 'http:', host: 'localhost:8080' },
    console,
    setTimeout: bgSetTimeout,
    clearTimeout,
  });
  vm.runInContext(script, context, { filename: 'demo-inline.js' });

  const key = (type, code = 'Space') => {
    const ev = { code, repeat: false, preventDefault() { ev.defaultPrevented = true; } };
    for (const fn of winListeners[type] || []) fn(ev);
    return ev;
  };
  const clickStart = () => {
    els.start.onclick();
    const sock = sockets[sockets.length - 1];
    sock.serverOpen();
    return sock;
  };
  const status = () => els.status.textContent;
  const bubbles = (cls) => feed.children.filter((c) => c.className.split(/\s+/).includes(cls));
  const lastBubble = (cls) => { const b = bubbles(cls); return b[b.length - 1]; };
  const pending = () => feed.children.find((c) => c.classList.contains('pending'));
  const type = (text) => { els.typed.value = text; els.send.onclick(); };
  return { els, feed, doc, recs, speech, sockets, chips, clickStart, key, status, bubbles, lastBubble, pending, type, context };
}

async function greetingAndAuto(env, line) {
  const sock = env.clickStart();
  sock.sendFromServer({ type: 'text', token: line, last: true, turnId: 1 });
  // Greeting is split into sentence utterances by the page.
  while (env.speech.current) env.speech.finish();
  await waitUntil(() => env.recs.length === 1, 600);
}

async function testGreetingAndAutoFlow() {
  console.log('\ngreeting → auto-listen → interim endpoint → mic waits for full turn');
  const env = boot();
  check('voice indicator names the selected speech voice', env.els.voice.textContent === 'voice: Google US English', env.els.voice.textContent);
  check('chips start disabled', env.chips.length === 4 && env.chips.every((c) => c.disabled));
  const sock = env.clickStart();
  check('chips enable when a call starts', env.chips.every((c) => !c.disabled));
  check('start silently warms up speech synthesis', env.speech.spoken.length === 1 && env.speech.spoken[0] === '.' && env.speech.current?.volume === 0, JSON.stringify(env.speech.spoken));
  const setup = sock.sent[0];
  check('setup asks for browser demo', setup?.type === 'setup' && setup.customParameters?.browserDemo === 'true');

  sock.sendFromServer({ type: 'text', token: 'Thanks for calling. ', last: false, turnId: 1 });
  check('first streamed sentence starts TTS immediately', env.speech.current?.text === 'Thanks for calling.', env.speech.current?.text);
  sock.sendFromServer({ type: 'text', token: 'What is going on?', last: true, turnId: 1 });
  check('second sentence is queued while first speaks', env.speech.current?.text === 'Thanks for calling.');
  env.speech.finish();
  check('queued second sentence now speaks', env.speech.current?.text === 'What is going on?');
  await sleep(220);
  check('mic stays closed while TTS still playing', env.recs.length === 0);
  env.speech.finish();
  check('greeting bubble is complete', env.lastBubble('agent')?.textContent === 'Thanks for calling. What is going on?');
  await waitUntil(() => env.recs.length === 1, 600);
  const r0 = env.recs[0];
  check('auto recognition starts after TTS ends', Boolean(r0?.started));
  check('recognition is continuous + interim + alternatives', r0?.continuous === true && r0?.interimResults === true && r0?.maxAlternatives === 3);
  check('recognition starts with en-NG', r0?.lang === 'en-NG', r0?.lang);
  check('status is listening', env.status() === 'listening…', env.status());

  r0.emitResults([{ final: false, alts: [{ t: 'my pipe', c: 0.82 }, { t: 'my pipes', c: 0.4 }] }]);
  check('interim transcript appears in a pending caller bubble', env.pending()?.textContent === 'my pipe', env.pending()?.textContent);
  await sleep(300);
  check('interim text is not sent before endpointing', sock.prompts().length === 0);

  r0.emitSpeechEnd();
  r0.emitResults([
    { final: true, alts: [{ t: 'My pipe burst.', c: 0.9 }] },
    { final: false, alts: [{ t: 'under the sink', c: 0.7 }] },
  ]);
  check('final + interim are joined in the pending bubble', env.pending()?.textContent === 'My pipe burst. under the sink', env.pending()?.textContent);
  const sent = await waitUntil(() => sock.prompts().length === 1, 1100);
  const prompt = sock.prompts()[0];
  check('endpoint sends the consolidated transcript after a short pause', sent && prompt?.voicePrompt === 'My pipe burst. under the sink', JSON.stringify(prompt));
  check('prompt carries a browser turnToken', prompt?.last === true && prompt?.turnToken === 't1');
  check('recognition is dropped when the turn is sent', r0.aborted === true);
  check('caller bubble is finalized (no longer pending)', env.pending() === undefined && env.lastBubble('caller')?.textContent === 'My pipe burst. under the sink');
  check('status shows thinking', env.status() === 'thinking…', env.status());

  await sleep(230);
  check('mic does not reopen while the agent is thinking', env.recs.length === 1);

  // Stale frames from old/superseded turns must be ignored.
  sock.sendFromServer({ type: 'text', token: 'stale old reply', last: true, turnId: 2, turnToken: 't0' });
  sock.sendFromServer({ type: 'text', token: 'late greeting', last: true, turnId: 2 });
  check('stale tokened reply is ignored', env.lastBubble('agent')?.textContent === 'Thanks for calling. What is going on?');
  check('untokened server line is ignored while a caller turn is waiting', env.speech.current === null);

  sock.sendFromServer({ type: 'text', token: 'Got it. ', last: false, turnId: 3, turnToken: 't1' });
  check('new reply speaks its first sentence', env.speech.current?.text === 'Got it.');
  env.speech.finish();
  await sleep(260);
  check('mic stays closed after TTS drains while the turn is still streaming', env.recs.length === 1 && env.status() === 'thinking…', env.status());
  sock.sendFromServer({ type: 'text', token: 'Is water pouring out right now?', last: true, turnId: 3, turnToken: 't1' });
  check('tail sentence speaks when the stream ends', env.speech.current?.text === 'Is water pouring out right now?');
  check('agent bubble has the full reply', env.lastBubble('agent')?.textContent === 'Got it. Is water pouring out right now?');
  env.speech.finish();
  await waitUntil(() => env.recs.length === 2, 500);
  check('mic reopens only after the whole turn is done and spoken', env.recs.length === 2 && env.status() === 'listening…', env.status());

  // Echo guard drops Dana's own words and reopens the mic.
  env.recs[1].emitResults([{ final: true, alts: [{ t: 'Got it. Is water pouring out right now?', c: 0.95 }] }]);
  env.recs[1].emitEnd();
  check('agent echo is not sent as caller text', sock.prompts().length === 1, JSON.stringify(sock.prompts()));
  check('echo produces a system notice and hint update', env.feed.children.some((c) => c.className === 'sys' && /ignored echo/.test(c.textContent)) && /Echo detected/.test(env.els.hint.textContent));
  await waitUntil(() => env.recs.length === 3, 700);
  check('mic reopens after dropping an echo', env.recs.length === 3, `recs=${env.recs.length}`);

  env.els.hangup.onclick();
  check('hangup marks the call ended', env.status() === 'ended' && env.els.start.disabled === false && env.els.hangup.disabled === true);
}

async function testPushToTalk() {
  console.log('\npush-to-talk: interrupt, record, release, stale-frame gating, carry across engine restart');
  const env = boot();
  const sock = env.clickStart();
  sock.sendFromServer({ type: 'text', token: 'Welcome to Northline. I am Dana. ', last: false, turnId: 1 });
  check('greeting starts speaking', env.speech.current?.text === 'Welcome to Northline.');
  check('second sentence is still queued while streaming', env.speech.spoken.filter((t) => t !== '.').length === 1);

  env.key('keydown', 'Space');
  const interrupt = sock.interrupts()[0];
  check('pressing Space sends an interrupt with the spoken prefix', interrupt?.utteranceUntilInterrupt === 'Welcome to Northline. ', JSON.stringify(interrupt));
  check('PTT cancels TTS immediately', env.speech.current === null);
  check('PTT button shows active state', env.els.ptt.classList.contains('active') && env.els.ptt.textContent === 'Listening… release to send');
  check('interrupted partial reply stays visible', env.lastBubble('agent')?.textContent === 'Welcome to Northline. I am Dana.');
  await waitUntil(() => env.recs.length === 1, 400);
  const ptt1 = env.recs[0];
  check('PTT opens a recognizer while held', Boolean(ptt1?.started) && env.status() === 'listening — release to send', env.status());

  // Frames from the old turn arriving during the hold must be ignored.
  sock.sendFromServer({ type: 'text', token: 'Welcome tail from old turn', last: true, turnId: 1 });
  sock.sendFromServer({ type: 'text', token: 'late old line', last: true, turnId: 2 });
  check('agent frames during PTT hold are ignored', env.speech.current === null && env.lastBubble('agent')?.textContent === 'Welcome to Northline. I am Dana.');

  ptt1.emitResults([{ final: false, alts: [{ t: 'actually no water yet', c: 0.8 }] }]);
  check('PTT shows live caller words in pending bubble', env.pending()?.textContent === 'actually no water yet');
  env.key('keyup', 'Space');
  check('releasing Space asks the recognizer to flush', ptt1.stopped === true);
  check('PTT button returns to idle label', !env.els.ptt.classList.contains('active') && env.els.ptt.textContent === 'Hold to talk — or hold Space');
  // Let the fake engine deliver its final result + end after stop().
  await sleep(20);
  ptt1.emitResults([{ final: true, alts: [{ t: 'actually no water yet', c: 0.9 }] }]);
  ptt1.emitEnd();
  const prompt1 = sock.prompts()[0];
  check('release sends the PTT transcript once as a caller turn', sock.prompts().length === 1 && prompt1?.voicePrompt === 'actually no water yet', JSON.stringify(prompt1));
  check('PTT turn carries a fresh turnToken', prompt1?.turnToken === 't1' && prompt1?.last === true);
  check('pending bubble is finalized after PTT release', env.pending() === undefined && env.lastBubble('caller')?.textContent === 'actually no water yet');

  // Stale frames arriving after release must still be dropped by token.
  sock.sendFromServer({ type: 'text', token: 'old tail', last: true, turnId: 4, turnToken: 't0' });
  check('superseded tokened frame is dropped after PTT release', env.lastBubble('agent')?.textContent === 'Welcome to Northline. I am Dana.');

  sock.sendFromServer({ type: 'text', token: 'Okay, that helps. ', last: false, turnId: 5, turnToken: 't1' });
  sock.sendFromServer({ type: 'text', token: 'Is any water leaking now?', last: true, turnId: 5, turnToken: 't1' });
  check('reply to the PTT turn speaks', env.speech.current?.text === 'Okay, that helps.');
  env.speech.finish();
  env.speech.finish();
  await waitUntil(() => env.recs.length === 2, 600);
  check('auto-listen returns after the PTT turn finishes', env.recs.length === 2 && env.status() === 'listening…');

  // PTT with an engine auto-restart mid-hold: words heard before the restart survive.
  env.key('keydown', 'Space');
  await waitUntil(() => env.recs.length === 3, 400);
  const pttA = env.recs[2];
  check('PTT recognizer opens again', Boolean(pttA?.started));
  check('PTT interrupts the auto-listen recognizer', env.recs[1].aborted === true);
  pttA.emitResults([{ final: true, alts: [{ t: 'my name is', c: 0.9 }] }]);
  check('partial PTT words are visible', env.pending()?.textContent === 'my name is');
  pttA.emitEnd(); // engine stops mid-hold
  await waitUntil(() => env.recs.length === 4, 500);
  const pttB = env.recs[3];
  check('engine restart keeps PTT words visible while held', Boolean(pttB?.started) && env.pending()?.textContent === 'my name is', env.pending()?.textContent);
  pttB.emitResults([{ final: false, alts: [{ t: 'Ada', c: 0.8 }] }]);
  check('restarted session appends new words to carried words', env.pending()?.textContent === 'my name is Ada', env.pending()?.textContent);
  env.key('keyup', 'Space');
  // Do not call emitEnd: the page's own release timeout must flush.
  const sent2 = await waitUntil(() => sock.prompts().length === 2, 600);
  const prompt2 = sock.prompts()[1];
  check('PTT release timeout flushes the carried transcript', sent2 && prompt2?.voicePrompt === 'my name is Ada', JSON.stringify(prompt2));
  check('second PTT turn gets a new turnToken', prompt2?.turnToken === 't2');

  // PTT while thinking (no tokens yet) asks the server to abort with an empty utterance.
  env.els.hangup.onclick();
}

async function testPttWhileThinking() {
  console.log('\npush-to-talk while the model is still thinking');
  const env = boot();
  const sock = env.clickStart();
  sock.sendFromServer({ type: 'text', token: 'Hello there, what is going on?', last: true, turnId: 1 });
  while (env.speech.current) env.speech.finish();
  await waitUntil(() => env.recs.length === 1, 600);
  env.recs[0].emitSpeechEnd();
  env.recs[0].emitResults([{ final: true, alts: [{ t: 'my heater is dead', c: 0.9 }] }]);
  await waitUntil(() => sock.prompts().length === 1, 1000);
  check('caller turn is waiting on the model', sock.prompts().length === 1 && env.status() === 'thinking…');
  env.key('keydown', 'Space');
  check('PTT while thinking interrupts with empty utterance', sock.interrupts().length === 1 && sock.interrupts()[0].utteranceUntilInterrupt === '', JSON.stringify(sock.interrupts()));
  check('PTT takes the status immediately', env.status() === 'listening — release to send' && env.els.ptt.classList.contains('active'));
  env.key('keyup', 'Space'); // released before any recognizer ever opened (within 80ms)
  await waitUntil(() => env.recs.length === 2, 500);
  check('empty quick PTT release reopens auto listening', env.recs.length === 2 && env.status() === 'listening…', `recs=${env.recs.length} status=${env.status()}`);
  check('no empty prompt was sent', sock.prompts().length === 1);
  // Late response to the abandoned turn (old token) must not be spoken.
  sock.sendFromServer({ type: 'text', token: 'Late old answer', last: true, turnId: 2, turnToken: 't1' });
  check('late tokened answer to the abandoned turn is dropped', env.speech.current === null && env.lastBubble('agent')?.textContent === 'Hello there, what is going on?');
  // Server-initiated nudge is still accepted when idle.
  sock.sendFromServer({ type: 'text', token: 'Are you still there?', last: true, turnId: 3 });
  check('untokened nudge is accepted when idle', env.speech.current?.text === 'Are you still there?');
  env.speech.finish();
  await waitUntil(() => env.recs.length === 3, 600);
  check('mic reopens after the nudge is spoken', env.recs.length === 3);
  env.els.hangup.onclick();
}

async function testLanguageFallbackAndBlockedMic() {
  console.log('\nlanguage fallback, engine end recovery, blocked mic and typed fallback');
  const env = boot();
  const sock = env.clickStart();
  sock.sendFromServer({ type: 'text', token: 'Hi there, what is going on?', last: true, turnId: 1 });
  while (env.speech.current) env.speech.finish();
  await waitUntil(() => env.recs.length === 1, 600);
  const r0 = env.recs[0];
  check('first language attempted is en-NG', r0.lang === 'en-NG');

  r0.emitError('language-not-supported');
  await waitUntil(() => env.recs.length === 2, 500);
  const r1 = env.recs[1];
  check('unsupported language falls back to en-GB', r1?.lang === 'en-GB', r1?.lang);
  check('detached recognizer was aborted', r0.aborted === true);

  // Engine ending without speech should restart automatically.
  r1.emitEnd();
  await waitUntil(() => env.recs.length === 3, 600);
  const r2 = env.recs[2];
  check('engine self-end reopens recognition', Boolean(r2?.started) && r2.lang === 'en-GB');
  await sleep(220);
  check('mic stays open without spurious prompts', sock.prompts().length === 0);

  // Missing permission: block mic, disable PTT, keep typed fallback.
  r2.emitError('not-allowed');
  check('not-allowed blocks the mic and disables PTT', env.els.ptt.disabled === true && env.status() === 'type below' && /Microphone blocked/.test(env.els.hint.textContent));
  await sleep(250);
  check('no restart attempts after mic is blocked', env.recs.length === 3);
  env.type('the kitchen sink is leaking');
  check('typed fallback still sends a prompt', sock.prompts().length === 1 && sock.prompts()[0].voicePrompt === 'the kitchen sink is leaking');

  // A fresh call resets and allows PTT again if recognition is available.
  env.els.hangup.onclick();
  env.els.start.onclick();
  check('starting a new call re-enables PTT when supported', env.els.ptt.disabled === false);
  env.els.hangup.onclick();
}

async function testGreetingRaceAndServerNudge() {
  console.log('\nlate greeting race, unknown token and server-initiated lines');
  const env = boot();
  const sock = env.clickStart();
  // Caller submits before the greeting frame arrives.
  env.type('my toilet is overflowing');
  check('typed prompt is sent right away', sock.prompts().length === 1 && sock.prompts()[0].turnToken === 't1');
  sock.sendFromServer({ type: 'text', token: 'Late greeting from the server', last: true, turnId: 1 });
  check('late untokened greeting is ignored while awaiting our reply', env.speech.current === null && env.bubbles('agent').length === 0);
  sock.sendFromServer({ type: 'text', token: 'Got it, how urgent is it?', last: true, turnId: 2, turnToken: 't1' });
  check('matching reply is accepted', env.speech.current?.text === 'Got it, how urgent is it?');
  env.speech.finish();
  await waitUntil(() => env.recs.length === 1, 600);
  check('auto-listen opens after the reply', env.recs.length === 1);
  // Simulate a server nudge while auto-listen is open.
  sock.sendFromServer({ type: 'text', token: 'Are you still there?', last: true, turnId: 3 });
  check('nudge interrupts listening and speaks', env.speech.current?.text === 'Are you still there?' && env.recs[0].aborted === true);
  check('nudge bubble is shown', env.lastBubble('agent')?.textContent === 'Are you still there?');
  env.speech.finish();
  await waitUntil(() => env.recs.length === 2, 600);
  check('mic reopens after nudge', env.recs.length === 2);
  env.els.hangup.onclick();
}

async function testNewPromptAbortsCurrentLocally() {
  console.log('\ntyped prompt while Dana is speaking cuts her off and awaits only the new token');
  const env = boot();
  const sock = env.clickStart();
  sock.sendFromServer({ type: 'text', token: 'First line. Second line still speaking.', last: true, turnId: 1 });
  check('first sentence speaks', env.speech.current?.text === 'First line.');
  env.type('wait, I have a question');
  check('typed input cancels TTS immediately', env.speech.current === null && sock.prompts().length === 1);
  const prompt = sock.prompts()[0];
  check('typed prompt gets a token', prompt.turnToken === 't1' && prompt.voicePrompt === 'wait, I have a question');
  check('agent bubble keeps only displayed text', env.lastBubble('agent')?.textContent === 'First line. Second line still speaking.');
  env.speech.cancelled > 0 && check('speech synthesis was cancelled', env.speech.cancelled >= 1);
  // Old token reply must be ignored; new token reply accepted.
  sock.sendFromServer({ type: 'text', token: 'old reply that nobody should hear', last: true, turnId: 2, turnToken: 't0' });
  check('old-token reply is ignored after typed interruption', env.speech.current === null);
  sock.sendFromServer({ type: 'text', token: 'Of course, go ahead.', last: true, turnId: 3, turnToken: 't1' });
  check('new-token reply is spoken', env.speech.current?.text === 'Of course, go ahead.');
  env.els.hangup.onclick();
}

async function testOneTapChipsAndVoiceIndicator() {
  console.log('\none-tap caller chips and voice indicator');
  const env = boot();
  const sock = env.clickStart();
  sock.sendFromServer({ type: 'text', token: 'What is going on tonight?', last: true, turnId: 1 });
  env.speech.finish();
  await waitUntil(() => env.recs.length === 1, 600);

  env.chips[0].dispatch('click');
  const first = sock.prompts()[0];
  check('chip sends its caller line', sock.prompts().length === 1 && first?.voicePrompt === 'Water is pouring out from under my kitchen sink right now!', JSON.stringify(first));
  check('chip prompt uses the next browser turnToken', first?.turnToken === 't1' && first?.last === true);
  check('chip line appears as a finalized caller bubble', env.lastBubble('caller')?.textContent === 'Water is pouring out from under my kitchen sink right now!' && env.pending() === undefined);
  check('mic closes and status thinks after a chip', env.status() === 'thinking…' && env.recs[0].aborted === true);

  env.speech.voices = [{ name: 'Samantha', lang: 'en-US' }];
  env.speech.onvoiceschanged?.();
  check('voice indicator updates when voices load', env.els.voice.textContent === 'voice: Samantha' && /Samantha/.test(env.els.voice.title), env.els.voice.textContent);

  env.chips[3].dispatch('click');
  check('another chip sends a new turn token', sock.prompts().length === 2 && sock.prompts()[1].turnToken === 't2' && /manager/.test(sock.prompts()[1].voicePrompt), JSON.stringify(sock.prompts()[1]));
  env.els.hangup.onclick();
  check('chips disable when the call ends', env.chips.every((c) => c.disabled));
  env.chips[0].dispatch('click');
  check('inactive chip clicks send nothing', sock.prompts().length === 2);
}

function testMarkupAndAccessibility() {
  console.log('\nmarkup and accessibility hooks');
  check('caller input has an accessible name', /<input[^>]*id="typed"[^>]*aria-label="Caller message"/.test(html));
  check('status is a polite live region', /id="status"[^>]*role="status"[^>]*aria-live="polite"/.test(html));
  check('transcript feed is a labelled log', /<div[^>]*class="feed"[^>]*role="log"[^>]*aria-label="Call transcript"/.test(html));
  check('example chips are grouped with four buttons', /id="chips"[^>]*role="group"/.test(html) && (html.match(/class="chip"/g) || []).length === 4);
  check('callers are asked for made-up details', /please use a made-up name, number and address/.test(html));
  check('voice indicator exists in the status bar', /id="voice"/.test(html));
}

await testGreetingAndAutoFlow();
await testPushToTalk();
await testPttWhileThinking();
await testLanguageFallbackAndBlockedMic();
await testGreetingRaceAndServerNudge();
await testNewPromptAbortsCurrentLocally();
await testOneTapChipsAndVoiceIndicator();
testMarkupAndAccessibility();

console.log(failures === 0 ? '\nall demo page checks passed' : `\n${failures} demo page check(s) failed`);
process.exit(failures === 0 ? 0 : 1);
