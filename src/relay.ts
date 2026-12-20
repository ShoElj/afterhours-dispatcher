import type { WebSocket } from 'ws';
import { Agent, TurnEnded, type ToolInvocation } from './agent.js';
import { buildCallContext, buildGreeting, buildSystemPrompt } from './prompt.js';
import { runTool, summariseToolCall, type ToolContext } from './tools.js';
import * as store from './db.js';
import { config } from './config.js';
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
  bookedJobId: string | null;
  transfer: { reason: string; summary: string } | null;
  turnCount: number;
  /** Monotonic per-call id stamped on browser-demo text frames. The page uses
   *  it to drop tail tokens from a reply the caller just interrupted. */
  turnSeq: number;
  /** True for the /demo page: there is no PSTN leg and no human to dial. */
  browserDemo: boolean;
};

const sessions = new Map<string, Session>();

/** A spoken promise to hand off must be backed by a real handoff. */
const TRANSFER_PROMISE = /\b(?:connecting you|transferring you|handing you (?:to|over to)|putting you through)\b/i;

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
  return `You're booked — job ${job.job_id}. ${eta}${textSent} Thanks for calling.`;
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

function endSession(session: Session, reason: string): void {
  if (session.ended) return;
  session.ended = true;
  clearSilence(session);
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
      jobId: session.bookedJobId,
      model: agent.activeModel,
    }),
  });
}

function startSession(ws: WebSocket, message: RelayMessage, isReconnect: boolean): Session {
  const callSid = String(message.callSid ?? `unknown-${Date.now()}`);
  const existing = sessions.get(callSid);

  if (existing && isReconnect) {
    // Twilio replays buffered events after a drop; keep the transcript we have.
    existing.ws = ws;
    existing.nudges = 0;
    existing.ended = false;
    console.log(`[relay] reconnect for ${callSid} (attempt ${message.reconnectAttempt ?? 1})`);
    scheduleSilenceCheck(existing);
    return existing;
  }

  const from = String(message.from ?? '');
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
    bookedJobId: null,
    transfer: null,
    turnCount: 0,
    turnSeq: 0,
    browserDemo: message.customParameters?.browserDemo === 'true',
  };

  sessions.set(callSid, session);
  store.startCall(callSid, from);
  publish({ kind: 'call.started', callSid, from, at: new Date().toISOString() });
  console.log(`[relay] call ${callSid} from ${from || 'unknown'}`);
  scheduleSilenceCheck(session);
  return session;
}

async function runTurn(session: Session, callerText: string, turnToken?: string): Promise<void> {
  if (session.ended) return;

  clearSilence(session);
  session.abort?.abort();

  const abort = new AbortController();
  session.abort = abort;
  session.assistantText = '';
  const turnId = ++session.turnSeq;
  const tok = browserToken(session, turnToken);
  let bookingClose: string | null = null;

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

  const ctx: ToolContext = {
    callSid: session.callSid,
    fromNumber: session.from,
    bookedJobId: session.bookedJobId,
  };

  try {
    await agent.runTurn(session.conversation, buildSystemPrompt(nowShiftedIso().now), {
      signal: abort.signal,
      onToken: (token) => {
        if (abort.signal.aborted) return;
        session.assistantText += token;
        sendText(session.ws, token, false, browserTurn(session, turnId), tok);
      },
      onTool: async (call: ToolInvocation) => {
        if (abort.signal.aborted) return { output: { aborted: true }, stop: true };
        const result = await runTool(call.name, call.args, ctx);
        session.bookedJobId = ctx.bookedJobId;

        publish({
          kind: 'tool',
          callSid: session.callSid,
          name: call.name,
          detail: summariseToolCall(call.name, call.args),
          at: new Date().toISOString(),
        });

        if (call.name === 'book_appointment') {
          const output = result.output as {
            booked?: boolean;
            job_id?: string;
            technician?: string;
            when?: string;
            confirmation_text_sent?: boolean;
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
    if (!(error instanceof TurnEnded)) {
      console.error('[relay] turn failed', error);
      const line = 'Sorry, I hit a snag on my end. Could you say that once more?';
      session.assistantText += line;
      sendText(session.ws, line, false, browserTurn(session, turnId), tok);
    }
  } finally {
    if (session.abort === abort) session.abort = null;
  }

  // Interrupted: playback was already cut, so do not close the utterance.
  if (abort.signal.aborted) return;

  if (bookingClose) {
    // Stream the scripted confirmation as the tail of this agent turn, then
    // record it in conversation history for the next caller question.
    const prefix = session.assistantText && !/\s$/.test(session.assistantText) ? ' ' : '';
    session.assistantText += prefix + bookingClose;
    session.conversation.push({ role: 'assistant', content: bookingClose });
    sendText(session.ws, prefix + bookingClose, false, browserTurn(session, turnId), tok);
  }

  sendText(session.ws, '', true, browserTurn(session, turnId), tok);

  const heard = session.assistantText.trim();
  if (heard) {
    store.addTurn(session.callSid, 'agent', heard);
    publish({
      kind: 'turn',
      callSid: session.callSid,
      role: 'agent',
      text: heard,
      at: new Date().toISOString(),
    });
  }
  session.assistantText = '';
  session.turnCount += 1;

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

export function handleRelayMessage(ws: WebSocket, raw: string): void {
  let message: RelayMessage;
  try {
    message = JSON.parse(raw) as RelayMessage;
  } catch {
    console.warn('[relay] unparseable message');
    return;
  }

  switch (message.type) {
    case 'setup': {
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
      const session = sessions.get(String(message.callSid ?? '')) ?? findSessionBySocket(ws);
      if (!session) return;
      const text = String(message.voicePrompt ?? '').trim();
      if (!text) return;
      // The browser page can drop stale tokens itself, so a new caller turn
      // aborts any reply still streaming right now instead of waiting for its
      // tail to finish and delaying the new answer. (Twilio's Conversation
      // Relay needs the normal turn boundary unless it sent an interrupt,
      // which is already handled above.)
      if (session.browserDemo && session.abort) {
        session.abort.abort();
        session.abort = null;
      }
      const inputToken = session.browserDemo ? String(message.turnToken ?? '').slice(0, 80) : '';
      const turnToken = inputToken || undefined;
      session.chain = session.chain
        .then(() => runTurn(session, text, turnToken))
        .catch((error) => console.error('[relay] queued turn failed', error));
      break;
    }

    case 'interrupt': {
      const session = findSessionBySocket(ws);
      if (session) handleInterrupt(session, String(message.utteranceUntilInterrupt ?? ''));
      break;
    }

    case 'dtmf': {
      const session = findSessionBySocket(ws);
      if (session) {
        publish({
          kind: 'tool',
          callSid: session.callSid,
          name: 'dtmf',
          detail: `key ${message.digit}`,
          at: new Date().toISOString(),
        });
      }
      break;
    }

    case 'error': {
      console.error('[relay] twilio error:', message.description);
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

  if (!session.ended) {
    const outcome = session.transfer ? 'transferred' : session.bookedJobId ? 'booked' : 'hung_up';
    store.endCall(session.callSid, outcome);
    publish({ kind: 'call.ended', callSid: session.callSid, outcome, at: new Date().toISOString() });
  }

  sessions.delete(session.callSid);
  console.log(`[relay] call ${session.callSid} closed`);
}

export function sessionCount(): number {
  return sessions.size;
}
