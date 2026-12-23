import { randomUUID } from 'node:crypto';
import type { WebSocket } from 'ws';
import { Agent, TurnEnded, type ToolInvocation } from './agent.js';
import { buildCallContext, buildGreeting, buildSystemPrompt } from './prompt.js';
import { runTool, summariseToolCall, type ToolContext } from './tools.js';
import * as store from './db.js';
import { config } from './config.js';
import { detectHazard, safetyInstructions, safetyLine, type Hazard } from './safety.js';
import { publish } from './events.js';

const agent = new Agent({
  provider: config.llm.provider,
  apiKey: config.llm.apiKey,
  baseURL: config.llm.baseURL,
  model: config.llm.model,
  fallbackModels: config.llm.fallbackModels,
  thinkingBudget: config.llm.thinkingBudget,
  mock: config.mockLlm,
});

export const activeModel = () => agent.activeModel;
export const activeProvider = () => (config.mockLlm ? 'mock' : config.llm.provider);

type RelayMessage = {
  type: string;
  voicePrompt?: string;
  last?: boolean;
  utteranceUntilInterrupt?: string;
  digit?: string;
  callSid?: string;
  /** Browser-only opaque id echoed on every text frame of this caller turn. */
  turnToken?: string;
  from?: string;
  to?: string;
  connectionType?: 'initial' | 'reconnect';
  reconnectAttempt?: number;
  description?: string;
  customParameters?: Record<string, string>;
};

type Session = {
  callSid: string;
  from: string;
  ws: WebSocket;
  conversation: Record<string, unknown>[];
  abort: AbortController | null;
  chain: Promise<void>;
  assistantText: string;
  silenceTimer: NodeJS.Timeout | null;
  nudges: number;
  ended: boolean;
  tools: ToolContext;
  /** Saying goodbye or handing off: nothing the caller says starts a new turn. */
  closing: boolean;
  /** Start times of recent caller turns, for the per-call rate limit. */
  recentTurns: number[];
  /** Holds a dropped phone call open so Twilio can reconnect it. */
  graceTimer: NodeJS.Timeout | null;
  transfer: { reason: string; summary: string } | null;
  turnCount: number;
  /** Set once the caller reports gas, CO or fire; the 911 line is spoken once. */
  hazard: Hazard | null;
  /** turnSeq in which a booking was refused for lack of a read-back. */
  readBackAskedAt: number | null;
  /** Monotonic per-call id stamped on browser-demo text frames. The page uses
   *  it to drop tail tokens from a reply the caller just interrupted. */
  turnSeq: number;
  /** True for the /demo page: there is no PSTN leg and no human to dial. */
  browserDemo: boolean;
  /** Hard stop for runaway calls (abuse / cost control). */
  hardTimer: NodeJS.Timeout | null;
};

const sessions = new Map<string, Session>();

const MAX_CALL_MS = 15 * 60_000;
const MAX_TURNS = 40;
const MAX_PROMPT_CHARS = 2000;
const MAX_TURNS_PER_MINUTE = 12;
/** A model that freezes mid-stream must not leave the caller in silence. */
const TURN_TIMEOUT_MS = Number(process.env.TURN_TIMEOUT_MS) || 25_000;
const RECONNECT_GRACE_MS = 15_000;
/** Clients normally hang up on the end frame; this frees the line if not. */
const CLOSE_AFTER_END_MS = 10_000;

/** Socket fields are untrusted JSON. String({toString: 1}) throws, so only
 *  real strings are accepted. */
function text(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

/** A spoken promise to hand off must be backed by a real handoff. */
const TRANSFER_PROMISE = /\b(?:connecting you|transferring you|handing you (?:to|over to)|putting you through)\b/i;

const ONES = [
  'zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine',
  'ten', 'eleven', 'twelve', 'thirteen', 'fourteen', 'fifteen', 'sixteen',
  'seventeen', 'eighteen', 'nineteen',
];
const TENS = ['', '', 'twenty', 'thirty', 'forty', 'fifty', 'sixty', 'seventy', 'eighty', 'ninety'];

/** Spoken number for fees like 89 / 95 / 99 (also handles a few larger values). */
function integerWords(value: number): string {
  const n = Math.max(0, Math.round(value));
  if (n < 20) return ONES[n] ?? String(n);
  if (n < 100) {
    const tens = Math.floor(n / 10);
    const ones = n % 10;
    return TENS[tens] + (ones ? `-${ONES[ones]}` : '');
  }
  if (n < 1000) {
    const hundreds = Math.floor(n / 100);
    const rest = n % 100;
    return `${ONES[hundreds]} hundred${rest ? ` ${integerWords(rest)}` : ''}`;
  }
  const thousands = Math.floor(n / 1000);
  const rest = n % 1000;
  return `${integerWords(thousands)} thousand${rest ? ` ${integerWords(rest)}` : ''}`;
}

function dollarWords(amount: number): string {
  const whole = Math.max(0, Math.round(amount));
  return `${integerWords(whole)} dollar${whole === 1 ? '' : 's'}`;
}

/** Has the caller already heard this exact dispatch fee in the conversation? */
function feeWasMentioned(session: Session, fee: number): boolean {
  const amount = Math.round(fee);
  const words = integerWords(amount).replace(/-/g, '[-\\s]?');
  const pattern = new RegExp(
    `(?:\\$\\s*${amount}\\b|\\b${amount}\\s*(?:dollars?|usd|bucks)\\b|\\b${words}\\s*(?:dollars?|usd|bucks)\\b)`,
    'i',
  );
  const spoken = [
    ...session.conversation
      .filter((item) => item.role === 'assistant')
      .map((item) => String(item.content ?? '')),
    session.assistantText,
  ].join(' ');
  return pattern.test(spoken);
}

const STREET_FILLER =
  /^(?:street|st|avenue|ave|road|rd|drive|dr|lane|ln|court|ct|place|pl|way|boulevard|blvd|apartment|apt|unit|suite|floor|north|south|east|west)$/;

/** Speech-to-text mangles street names, so the caller must hear the address
 *  before it is booked. True when no earlier reply contained the street name. */
export function addressWasReadBack(address: string, agentReplies: string[]): boolean {
  const words = address
    .toLowerCase()
    .split(/[^\p{L}\p{N}']+/u)
    .filter((word) => word.length > 2 && !/\d/.test(word) && !STREET_FILLER.test(word));
  const spoken = agentReplies.join(' ').toLowerCase();
  return words.length === 0 || words.some((word) => spoken.includes(word));
}

function needsReadBack(session: Session, args: Record<string, unknown>): boolean {
  // Ask once. If the next turn still does not match (an odd spelling, say),
  // let the booking through rather than trap a caller with a burst pipe.
  if (session.readBackAskedAt !== null && session.readBackAskedAt < session.turnSeq) return false;
  // Only replies before the caller's latest words count: they must have had a
  // chance to correct it.
  const lastCaller = session.conversation.findLastIndex((item) => item.role === 'user');
  const replies = session.conversation
    .slice(0, Math.max(0, lastCaller))
    .filter((item) => item.role === 'assistant')
    .map((item) => String(item.content ?? ''));
  const address = String(args.address ?? '').trim();
  if (!address || addressWasReadBack(address, replies)) return false;
  session.readBackAskedAt = session.turnSeq;
  return true;
}

function nowShiftedIso(): { now: Date } {
  return { now: new Date() };
}

function sendJson(ws: WebSocket, payload: Record<string, unknown>): void {
  if (ws.readyState !== ws.OPEN) return;
  ws.send(JSON.stringify(payload));
}

function sendText(
  ws: WebSocket,
  token: string,
  last: boolean,
  turnId?: number,
  turnToken?: string,
): void {
  sendJson(ws, {
    type: 'text',
    token,
    last,
    ...(turnId !== undefined ? { turnId } : {}),
    ...(turnToken !== undefined ? { turnToken } : {}),
  });
}

function browserTurn(session: Session, turnId: number): number | undefined {
  return session.browserDemo ? turnId : undefined;
}

function browserToken(session: Session, turnToken?: string): string | undefined {
  return session.browserDemo && turnToken ? turnToken : undefined;
}

/** Spoken confirmation after a successful booking. Delivered directly instead
 *  of a second model round trip, which shaves 1-2s off the closing turn. */
function bookingCloseLine(job: {
  job_id: string;
  technician?: string;
  when?: string;
  confirmation_text_sent?: boolean;
  dispatch_fee_usd?: number;
  fee_already_quoted?: boolean;
}): string {
  const tech = job.technician || 'your technician';
  const when = String(job.when ?? 'soon')
    .replace(/^within the next ninety minutes, today$/i, 'within the next ninety minutes')
    .replace(/,\s*today$/i, ' today');
  const eta = /^within/i.test(when)
    ? `${tech} is on the way ${when}`
    : `${tech} will be there ${when}`;
  const textSent = job.confirmation_text_sent
    ? ", and I've just texted your confirmation."
    : ". I couldn't send the confirmation text, so keep that job number handy.";
  // Disclose the dispatch fee before the booking confirmation if the model
  // never got around to saying it on its own. Never hide the fee in a close.
  const fee =
    !job.fee_already_quoted && typeof job.dispatch_fee_usd === 'number'
      ? ` The dispatch fee is ${dollarWords(job.dispatch_fee_usd)}.`
      : '';
  return `You're booked — job ${job.job_id}.${fee} ${eta}${textSent} Thanks for calling.`;
}

function clearSilence(session: Session): void {
  if (session.silenceTimer) {
    clearTimeout(session.silenceTimer);
    session.silenceTimer = null;
  }
}

/** Browser demo callers are reading, typing, or explaining the demo to a room
 *  rather than holding a phone to their ear, so give them much longer than a
 *  real caller before nudging. */
function silenceDelay(session: Session): number {
  return session.browserDemo ? Math.max(config.silencePromptMs, 60_000) : config.silencePromptMs;
}

/** Dead air is the most common voice-agent failure. Prompt once, then hang up
 *  politely instead of leaving the caller listening to nothing. */
function scheduleSilenceCheck(session: Session, delayMs: number = silenceDelay(session)): void {
  clearSilence(session);
  if (session.ended) return;

  session.silenceTimer = setTimeout(() => {
    if (session.ended || session.abort) return;

    if (session.nudges === 0) {
      session.nudges = 1;
      const line = 'Are you still there?';
      const turnId = ++session.turnSeq;
      sendText(session.ws, line, true, browserTurn(session, turnId));
      session.conversation.push({ role: 'assistant', content: line });
      store.addTurn(session.callSid, 'agent', line);
      publish({ kind: 'turn', callSid: session.callSid, role: 'agent', text: line, at: new Date().toISOString() });
      scheduleSilenceCheck(session, delayMs);
      return;
    }

    endSession(session, 'caller_went_silent');
  }, delayMs);
}

/** Polite hard-stop used by the max-turn and max-duration guards. */
function wrapUpSession(session: Session, reason: string, line: string, turnToken?: string): void {
  if (session.ended || session.closing) return;
  session.closing = true;
  clearSilence(session);
  session.abort?.abort();
  session.abort = null;
  const turnId = ++session.turnSeq;
  sendText(session.ws, line, true, browserTurn(session, turnId), browserToken(session, turnToken));
  session.conversation.push({ role: 'assistant', content: line });
  session.assistantText = '';
  store.addTurn(session.callSid, 'agent', line);
  publish({
    kind: 'turn',
    callSid: session.callSid,
    role: 'agent',
    text: line,
    at: new Date().toISOString(),
  });
  // Give TTS time to read the closing line before the end frame.
  setTimeout(
    () => endSession(session, reason),
    session.browserDemo ? 6000 : 1200,
  );
}

function endSession(session: Session, reason: string): void {
  if (session.ended) return;
  session.ended = true;
  clearSilence(session);
  if (session.hardTimer) {
    clearTimeout(session.hardTimer);
    session.hardTimer = null;
  }
  session.abort?.abort();
  store.endCall(session.callSid, session.transfer ? 'transferred' : reason);
  publish({
    kind: 'call.ended',
    callSid: session.callSid,
    outcome: session.transfer ? 'transferred' : reason,
    at: new Date().toISOString(),
  });

  sendJson(session.ws, {
    type: 'end',
    handoffData: JSON.stringify({
      reason: session.transfer?.reason ?? reason,
      summary: session.transfer?.summary ?? 'Call completed by the automated dispatcher.',
      transferred: Boolean(session.transfer),
      jobId: session.tools.bookedJobId,
      model: agent.activeModel,
    }),
  });
  const { ws } = session;
  setTimeout(() => ws.close(1000), CLOSE_AFTER_END_MS).unref();
}

function startSession(ws: WebSocket, message: RelayMessage, isReconnect: boolean): Session {
  let callSid = text(message.callSid).slice(0, 80) || `unknown-${Date.now()}`;
  const existing = sessions.get(callSid);

  // Call ids are visible on the public console, so knowing one must not be
  // enough to take over a live call: only a dropped phone call can resume.
  const resumable = existing && !existing.browserDemo && !existing.ended && existing.graceTimer;
  if (resumable && isReconnect) {
    clearTimeout(existing.graceTimer!);
    existing.graceTimer = null;
    // Twilio replays buffered events after a drop; keep the transcript we have.
    existing.ws = ws;
    existing.nudges = 0;
    console.log(`[relay] reconnect for ${callSid} (attempt ${message.reconnectAttempt ?? 1})`);
    scheduleSilenceCheck(existing);
    return existing;
  }

  // Likewise an id already used cannot be reused to edit that call's record.
  if (existing || store.callExists(callSid)) callSid += `-${randomUUID().slice(0, 8)}`;

  const from = text(message.from).slice(0, 32);
  const context = buildCallContext({
    fromNumber: from,
    existingJobs: store
      .jobsByPhone(from)
      .map((job) => ({ job_id: job.id, trade: job.trade, when: job.when_spoken, status: job.status })),
  });

  const session: Session = {
    callSid,
    from,
    ws,
    // Twilio speaks the TwiML welcomeGreeting and the browser demo receives the
    // same line from the server; record it so the model knows what was said.
    conversation: [
      { role: 'developer', content: context },
      { role: 'assistant', content: buildGreeting() },
    ],
    abort: null,
    chain: Promise.resolve(),
    assistantText: '',
    silenceTimer: null,
    nudges: 0,
    ended: false,
    tools: { callSid, fromNumber: from, bookedJobId: null, bookings: 0, resends: 0 },
    closing: false,
    recentTurns: [],
    graceTimer: null,
    transfer: null,
    turnCount: 0,
    hazard: null,
    readBackAskedAt: null,
    turnSeq: 0,
    browserDemo: message.customParameters?.browserDemo === 'true',
    hardTimer: null,
  };

  sessions.set(callSid, session);
  // No single demo call should be able to run up an unbounded model bill.
  session.hardTimer = setTimeout(() => {
    wrapUpSession(
      session,
      'max_duration',
      "We've been on the line a while, so I'm going to wrap up here. Please call back if you still need help.",
    );
  }, MAX_CALL_MS);
  session.hardTimer.unref?.();
  store.startCall(callSid, from);
  publish({ kind: 'call.started', callSid, from, at: new Date().toISOString() });
  console.log(`[relay] call ${callSid} from ${from || 'unknown'}`);
  scheduleSilenceCheck(session);
  return session;
}

async function runTurn(session: Session, callerText: string, turnToken?: string): Promise<void> {
  if (session.ended || session.closing) return;

  clearSilence(session);
  session.abort?.abort();

  const abort = new AbortController();
  session.abort = abort;
  session.assistantText = '';
  const turnId = ++session.turnSeq;
  const tok = browserToken(session, turnToken);
  let bookingClose: string | null = null;
  const turnStartedAt = Date.now();
  let firstTokenAt: number | null = null;

  if (callerText.trim()) {
    session.conversation.push({ role: 'user', content: callerText });
    store.addTurn(session.callSid, 'caller', callerText);
    publish({
      kind: 'turn',
      callSid: session.callSid,
      role: 'caller',
      text: callerText,
      at: new Date().toISOString(),
    });
  }

  if (session.turnCount >= MAX_TURNS) {
    wrapUpSession(
      session,
      'max_turns',
      "We've covered a lot, so I'm going to wrap this up here. If you still need help, please call back. Thanks for calling.",
      turnToken,
    );
    return;
  }

  // Counted up front: an interrupted turn has already cost a model request.
  session.turnCount += 1;
  const ctx = session.tools;
  let timedOut = false;
  const watchdog = setTimeout(() => {
    timedOut = true;
    abort.abort();
  }, TURN_TIMEOUT_MS);

  let instructions = buildSystemPrompt(nowShiftedIso().now);
  const reported = session.hazard ? null : detectHazard(callerText);
  if (reported) {
    // This turn never reaches the model, so 911 cannot wait on a provider.
    session.hazard = reported;
    const line = safetyLine(reported);
    firstTokenAt = Date.now();
    session.assistantText = line;
    session.conversation.push({ role: 'assistant', content: line });
    sendText(session.ws, line, false, browserTurn(session, turnId), tok);
    publish({
      kind: 'tool',
      callSid: session.callSid,
      name: 'safety_guard',
      detail: `${reported.replace('_', ' ')} reported: 911 line spoken without the model`,
      at: new Date().toISOString(),
    });
  } else if (session.hazard) {
    instructions += `\n\n${safetyInstructions(session.hazard)}`;
  }

  try {
    if (!reported) await agent.runTurn(session.conversation, instructions, {
      signal: abort.signal,
      onToken: (token) => {
        if (abort.signal.aborted) return;
        if (firstTokenAt === null) firstTokenAt = Date.now();
        session.assistantText += token;
        sendText(session.ws, token, false, browserTurn(session, turnId), tok);
      },
      onTool: async (call: ToolInvocation) => {
        if (abort.signal.aborted) return { output: { aborted: true }, stop: true };
        const unread =
          call.name === 'book_appointment' && needsReadBack(session, call.args);
        const result = unread
          ? {
              output: {
                booked: false,
                error: 'The caller has not heard this address read back.',
                next_step: 'Say the name and full address back, ask if it is right, and stop. Book after they confirm.',
              },
            }
          : await runTool(call.name, call.args, ctx);

        publish({
          kind: 'tool',
          callSid: session.callSid,
          name: call.name,
          detail: summariseToolCall(call.name, call.args, result.output),
          at: new Date().toISOString(),
        });

        if (call.name === 'book_appointment') {
          const output = result.output as {
            booked?: boolean;
            job_id?: string;
            technician?: string;
            when?: string;
            confirmation_text_sent?: boolean;
            dispatch_fee_usd?: number;
          };
          if (output.booked && output.job_id) {
            publish({
              kind: 'job.booked',
              callSid: session.callSid,
              jobId: output.job_id,
              summary: `${output.technician ?? 'technician'} · ${output.when ?? ''}`,
              at: new Date().toISOString(),
            });
            // The booking already includes the confirmation SMS. Close the call
            // with a deterministic line so the success path skips a second
            // model round trip (normally the slowest moment of the call).
            bookingClose = bookingCloseLine({
              job_id: output.job_id,
              technician: output.technician,
              when: output.when,
              confirmation_text_sent: output.confirmation_text_sent,
              dispatch_fee_usd: output.dispatch_fee_usd,
              fee_already_quoted:
                typeof output.dispatch_fee_usd === 'number'
                  ? feeWasMentioned(session, output.dispatch_fee_usd)
                  : true,
            });
            return { output: result.output, stop: true };
          }
        }

        if (abort.signal.aborted) return { output: result.output, stop: true };
        if (result.transfer) {
          session.transfer = result.transfer;
          return { output: result.output, stop: true };
        }
        return { output: result.output };
      },
    });
  } catch (error) {
    // An interruption before the first word also lands here; it is not a fault.
    const interrupted = abort.signal.aborted && !timedOut;
    if (!interrupted && !timedOut && !(error instanceof TurnEnded)) {
      console.error('[relay] turn failed', error);
      const line = 'Sorry, I hit a snag on my end. Could you say that once more?';
      if (firstTokenAt === null) firstTokenAt = Date.now();
      session.assistantText += line;
      sendText(session.ws, line, false, browserTurn(session, turnId), tok);
    }
  } finally {
    clearTimeout(watchdog);
    if (session.abort === abort) session.abort = null;
  }

  // Interrupted: playback was already cut, so do not close the utterance.
  if (abort.signal.aborted && !timedOut) return;

  if (timedOut && !bookingClose) {
    console.error(`[relay] model gave no complete reply in ${TURN_TIMEOUT_MS}ms (${session.callSid})`);
    const line = `${session.assistantText ? ' ' : ''}Sorry, I hit a snag on my end. Could you say that once more?`;
    session.assistantText += line;
    session.conversation.push({ role: 'assistant', content: session.assistantText });
    if (firstTokenAt === null) firstTokenAt = Date.now();
    sendText(session.ws, line, false, browserTurn(session, turnId), tok);
  }

  if (bookingClose) {
    // Stream the scripted confirmation as the tail of this agent turn, then
    // record it in conversation history for the next caller question.
    const prefix = session.assistantText && !/\s$/.test(session.assistantText) ? ' ' : '';
    session.assistantText += prefix + bookingClose;
    session.conversation.push({ role: 'assistant', content: bookingClose });
    if (firstTokenAt === null) firstTokenAt = Date.now();
    sendText(session.ws, prefix + bookingClose, false, browserTurn(session, turnId), tok);
  }

  // A model can finish cleanly with no words at all (empty completion, or the
  // tool-step cap). Dead air reads as a dropped call, so always say something.
  if (!session.transfer && !session.assistantText.trim()) {
    const line = "Sorry, I didn't catch that. Could you say it again?";
    if (firstTokenAt === null) firstTokenAt = Date.now();
    session.assistantText += line;
    session.conversation.push({ role: 'assistant', content: line });
    sendText(session.ws, line, false, browserTurn(session, turnId), tok);
  }

  sendText(session.ws, '', true, browserTurn(session, turnId), tok);

  const heard = session.assistantText.trim();
  if (heard) {
    const totalMs = Date.now() - turnStartedAt;
    store.addTurn(session.callSid, 'agent', heard);
    publish({
      kind: 'turn',
      callSid: session.callSid,
      role: 'agent',
      text: heard,
      at: new Date().toISOString(),
      ...(firstTokenAt !== null ? { firstTokenMs: firstTokenAt - turnStartedAt } : {}),
      totalMs,
    });
  }
  session.assistantText = '';

  // Gemini sometimes says "I'm connecting you" without calling the handoff
  // tool. Honour what the caller heard: treat an explicit transfer promise as
  // a handoff so the caller is never left waiting on an open line.
  if (!session.transfer && heard && TRANSFER_PROMISE.test(heard)) {
    console.warn(`[relay] spoken transfer promise without tool call; treating as handoff (${session.callSid})`);
    session.transfer = {
      reason: 'caller_requested_human',
      summary: `Agent told the caller it was transferring them. Last line: ${heard}`,
    };
  }

  if (session.transfer) {
    session.closing = true;
    // Send the handoff line as a complete utterance so every client speaks and
    // shows it before the end frame (Twilio dials the on-call human from the
    // <Connect> action; the browser demo has no human line to dial).
    const line = session.browserDemo
      ? "I'm handing you to our on-call manager. This browser demo has no human on the line, so the call ends here."
      : 'One moment, connecting you now.';
    sendText(session.ws, line, true, browserTurn(session, turnId), browserToken(session, turnToken));
    store.addTurn(session.callSid, 'agent', line);
    publish({
      kind: 'turn',
      callSid: session.callSid,
      role: 'agent',
      text: line,
      at: new Date().toISOString(),
    });
    // Browser speech synthesis needs time to read the line before the page
    // marks the call ended.
    setTimeout(
      () => endSession(session, session.transfer?.reason ?? 'transfer'),
      session.browserDemo ? 6000 : 1200,
    );
    return;
  }

  scheduleSilenceCheck(session);
}

function handleInterrupt(session: Session, utterance: string): void {
  session.abort?.abort();
  session.abort = null;
  clearSilence(session);

  const partial = session.assistantText;
  const interruptedAt = partial.indexOf(utterance);

  // Record only what the caller actually heard, so the model does not build on
  // words that were cut off mid-sentence. An empty `utterance` means the
  // caller cut in before any audio was played, so nothing is kept.
  if (partial.trim()) {
    const kept = utterance
      ? interruptedAt >= 0
        ? partial.slice(0, interruptedAt + utterance.length)
        : partial
      : '';
    if (kept.trim()) {
      session.conversation.push({ role: 'assistant', content: kept });
      store.addTurn(session.callSid, 'agent', `${kept} [interrupted]`);
      publish({
        kind: 'turn',
        callSid: session.callSid,
        role: 'agent',
        text: `${kept} [interrupted]`,
        at: new Date().toISOString(),
      });
    }
  }

  session.assistantText = '';
  scheduleSilenceCheck(session);
}

/** Entry point for every socket frame. Nothing thrown here may escape: an
 *  exception in a socket handler ends the process, and every call with it. */
export function handleRelayMessage(ws: WebSocket, raw: string): void {
  try {
    const message = JSON.parse(raw) as RelayMessage | null;
    if (message && typeof message === 'object') dispatchMessage(ws, message);
  } catch (error) {
    console.warn('[relay] message ignored:', error instanceof Error ? error.message : error);
  }
}

function dispatchMessage(ws: WebSocket, message: RelayMessage): void {
  switch (message.type) {
    case 'setup': {
      if (findSessionBySocket(ws)) return; // one call per connection
      const session = startSession(ws, message, message.connectionType === 'reconnect');
      if (message.connectionType === 'reconnect') {
        const turnId = ++session.turnSeq;
        sendText(ws, 'Sorry about that, I am still here.', true, browserTurn(session, turnId));
      } else if (message.customParameters?.browserDemo === 'true') {
        // Twilio normally speaks welcomeGreeting from TwiML; the browser demo
        // has no TwiML, so the server opens the call instead.
        const line = buildGreeting();
        const turnId = ++session.turnSeq;
        sendText(ws, line, true, browserTurn(session, turnId));
        store.addTurn(session.callSid, 'agent', line);
        publish({
          kind: 'turn',
          callSid: session.callSid,
          role: 'agent',
          text: line,
          at: new Date().toISOString(),
        });
        // Speech synthesis takes a while to read the greeting; give the caller
        // time to answer before the standard dead-air nudge kicks in.
        scheduleSilenceCheck(session);
      }
      break;
    }

    case 'prompt': {
      if (message.last !== true) return; // partial transcripts are ignored
      const session = findSessionBySocket(ws);
      if (!session || session.ended || session.closing) return;
      const spoken = text(message.voicePrompt).trim().slice(0, MAX_PROMPT_CHARS);
      if (!spoken) return;
      const inputToken = session.browserDemo ? text(message.turnToken).slice(0, 80) : '';
      const turnToken = inputToken || undefined;

      const now = Date.now();
      session.recentTurns = session.recentTurns.filter((at) => now - at < 60_000);
      if (session.recentTurns.length >= MAX_TURNS_PER_MINUTE) {
        const line = 'One moment. Please slow down a little so I can keep up.';
        sendText(ws, line, true, browserTurn(session, ++session.turnSeq), turnToken);
        return;
      }
      session.recentTurns.push(now);
      // The browser page can drop stale tokens itself, so a new caller turn
      // aborts any reply still streaming right now instead of waiting for its
      // tail to finish and delaying the new answer. (Twilio's Conversation
      // Relay needs the normal turn boundary unless it sent an interrupt,
      // which is already handled above.)
      if (session.browserDemo && session.abort) {
        session.abort.abort();
        session.abort = null;
      }
      session.chain = session.chain
        .then(() => runTurn(session, spoken, turnToken))
        .catch((error) => console.error('[relay] queued turn failed', error));
      break;
    }

    case 'interrupt': {
      const session = findSessionBySocket(ws);
      if (session) handleInterrupt(session, text(message.utteranceUntilInterrupt));
      break;
    }

    case 'dtmf': {
      const session = findSessionBySocket(ws);
      if (session) {
        publish({
          kind: 'tool',
          callSid: session.callSid,
          name: 'dtmf',
          detail: `key ${text(message.digit).slice(0, 1)}`,
          at: new Date().toISOString(),
        });
      }
      break;
    }

    case 'error': {
      console.error('[relay] twilio error:', text(message.description).slice(0, 200));
      break;
    }

    default:
      break;
  }
}

function findSessionBySocket(ws: WebSocket): Session | undefined {
  for (const session of sessions.values()) {
    if (session.ws === ws) return session;
  }
  return undefined;
}

export function handleRelayClose(ws: WebSocket): void {
  const session = findSessionBySocket(ws);
  if (!session) return;
  clearSilence(session);
  session.abort?.abort();

  // Phone calls can drop and reconnect on a new socket; browser calls cannot.
  if (!session.browserDemo && !session.ended && !session.closing) {
    session.graceTimer ??= setTimeout(() => finishSession(session), RECONNECT_GRACE_MS);
    session.graceTimer.unref();
    return;
  }
  finishSession(session);
}

function finishSession(session: Session): void {
  if (session.graceTimer) clearTimeout(session.graceTimer);
  if (session.hardTimer) {
    clearTimeout(session.hardTimer);
    session.hardTimer = null;
  }

  if (!session.ended) {
    const outcome = session.transfer ? 'transferred' : session.tools.bookedJobId ? 'booked' : 'hung_up';
    store.endCall(session.callSid, outcome);
    publish({ kind: 'call.ended', callSid: session.callSid, outcome, at: new Date().toISOString() });
  }
  // Any delayed endSession timer for this session is now a no-op.
  session.ended = true;

  sessions.delete(session.callSid);
  console.log(`[relay] call ${session.callSid} closed`);
}

export function hasSession(ws: WebSocket): boolean {
  return findSessionBySocket(ws) !== undefined;
}

export function sessionCount(): number {
  return sessions.size;
}
