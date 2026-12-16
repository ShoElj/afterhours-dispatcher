# AfterHours

**A voice AI dispatcher that answers the phone when the office is closed — and actually books the job before hanging up.**

Built for the [Twilio Voice AI Hackathon](https://twilio.devpost.com/) — Track 1: The Voice AI Agent.

> **Call it:** `+1 (___) ___-____` *(placeholder — add your Twilio number before submission)*
> **Watch:** `https://youtu.be/________` *(demo video, under 3 minutes)*
> **Console:** `https://______.up.railway.app` (live call feed + dispatch board)

---

## The problem

A two-van plumbing shop misses roughly a third of its calls. The ones that hurt are after hours: a burst pipe at 11pm is a $400 job tonight and a $4,000 repipe next week if it goes to voicemail and the caller dials the next name on Google.

Existing options are bad in opposite directions. An answering service costs a monthly retainer and reads a script. An IVR ("press 1 for emergencies") is a menu, not a dispatcher — it cannot tell a dripping tap from a burst feed, cannot quote a dispatch fee, and cannot put anyone on the board.

AfterHours picks up, triages like a dispatcher, quotes the real published fee, checks the live board, books the visit, texts the confirmation, and hands a genuine emergency to a human — on one call.

## What it does on a call

1. **Triages urgency** from natural speech: emergency (burst, flooding, sparking, no heat below freezing) vs urgent vs routine.
2. **Applies safety rules first.** A gas smell gets "leave the building and call 911" before anything else. It never talks a caller through mains wiring or a gas line.
3. **Quotes real money.** Dispatch fee and typical repair range come from a tool call, never from the model's imagination.
4. **Books against a real dispatch board.** It can only offer windows that `find_appointments` returned, and a window is marked taken the moment it is booked — two callers cannot get the same slot.
5. **Texts the confirmation** with job id, technician and window.
6. **Escalates to a human** when it should: angry caller, billing dispute, life safety. Twilio transfers the live call to the on-call manager, with a JSON summary of what happened.
7. **Remembers returning callers.** The caller's number is looked up before the first word, so "I have an appointment Thursday" resolves without asking them to repeat themselves.

## Architecture

```
   caller's phone
        │  PSTN
        ▼
┌─────────────────────────┐
│  Twilio Programmable    │  <Connect><ConversationRelay>
│  Voice + a Twilio number│  /twiml  → TwiML
└───────────┬─────────────┘
            │  WSS  (Twilio owns STT, TTS, barge-in, turn-taking)
            ▼
┌────────────────────────────────────────────────────────┐
│  AfterHours server (Node 24+, Fastify)                 │
│                                                        │
│   /ws  ── relay.ts ──► agent.ts ──► OpenAI Responses    │
│          session state     │        (streamed tokens)  │
│          interrupts        │                            │
│          silence watch     ▼                            │
│                        tools.ts                         │
│                     ┌──────┴───────┐                   │
│                     │ SQLite board │  jobs, slots,      │
│                     │  (node:sqlite)│  techs, calls     │
│                     └──────┬───────┘                   │
│                            │                            │
│                     sms.ts └──► Twilio Messages API     │
│                                                        │
│   /connect-action ◄── handoffData ── human transfer     │
│   /            → ops console (live transcript, board)   │
└────────────────────────────────────────────────────────┘
```

Twilio handles the hard real-time parts — Deepgram transcription, TTS, interruption detection, semantic turn detection. This repo owns the conversation: the prompt, the tools, the state machine, and what happens when a caller goes quiet or cuts the agent off mid-sentence.

### The four tools that do the work

| Tool | Why it exists |
| --- | --- |
| `find_appointments` | The model cannot invent availability. Emergencies skip the board and go straight to the on-call tech. |
| `book_appointment` | Writes the job, consumes the slot atomically, assigns a technician, returns what to say out loud. |
| `get_service_pricing` | Keeps money honest: published dispatch fee plus a range, never a firm total. |
| `send_confirmation_text` | Closes the loop with an SMS the caller can reply to. |
| `transfer_to_oncall` | Ends the relay session with `handoffData`; the `<Connect>` action then dials a human. |

## Trying it locally

```bash
npm install
cp .env.example .env      # fill in what you have
npm run dev
```

With no `OPENAI_API_KEY`, the server runs a **scripted mock brain** — same WebSocket protocol, same tools, zero cost — so you can test the plumbing before spending a token:

```bash
npm run simulate                 # scripted 4-turn emergency call
npm run simulate "my breaker keeps tripping"
npm run selftest                 # dispatch-board logic, 19 checks, no network
```

Barge-in can be checked over a real socket too. Start the server with `MOCK_TOKEN_DELAY_MS=200 SILENCE_PROMPT_MS=30000`, then `npm run integration` — it interrupts the agent mid-sentence and asserts the turn is truncated, persisted, and the session keeps working.

Open <http://localhost:8080> for the console: live transcript, tool calls, job board, and booked value.

## Wiring it to a phone number

1. **Twilio account + credit.** Free trials cannot use Conversation Relay. Request the hackathon promo code, then redeem it under **Billing → Add more funds → Promo code**.
2. **Buy a voice-capable number** (Console → Phone Numbers).
3. **Expose the server.** Railway gives you a public `https://` origin; Conversation Relay needs the matching `wss://` URL. Set `PUBLIC_URL` to that origin.
4. **Point the number at the server.** Voice configuration → *A call comes in* → Webhook → `https://<your-origin>/twiml`, HTTP POST.
5. Call it, then watch the console at `https://<your-origin>/` light up.

### Environment

| Variable | Purpose |
| --- | --- |
| `PUBLIC_URL` | Public origin, no trailing slash. Drives both the TwiML action URL and the `wss://` relay URL. |
| `OPENAI_API_KEY` | Model key. Absent → mock brain. |
| `OPENAI_MODEL` | Defaults to `gpt-5.4-mini`, with automatic fallback to `gpt-4o-mini`, `gpt-4.1-mini` if unavailable. |
| `TWILIO_ACCOUNT_SID` / `TWILIO_AUTH_TOKEN` / `TWILIO_PHONE_NUMBER` | Needed for SMS and outbound demo calls. |
| `ONCALL_PHONE` | Where a transfer lands. |
| `VALIDATE_SIGNATURE` | Verifies `X-Twilio-Signature` on `/twiml`. Keep on. |
| `DB_PATH` | Point at a mounted volume in production so jobs survive redeploys. |
| `DEMO_ALLOWED_NUMBERS` | Comma-separated allowlist for `/api/call-me`. Empty means outbound demo calls are refused. |

## Deploying (Railway)

```bash
railway init
railway add --service afterhours     # or create the service in the dashboard
railway volume add --mount-path /data
railway variables --set DB_PATH=/data/afterhours.db \
                  --set PUBLIC_URL=https://<domain> \
                  --set OPENAI_API_KEY=... \
                  --set TWILIO_ACCOUNT_SID=... \
                  --set TWILIO_AUTH_TOKEN=... \
                  --set TWILIO_PHONE_NUMBER=... \
                  --set ONCALL_PHONE=...
railway up
```

`railway.json` builds with `npm ci && npm run build` and health-checks `/health`.

## Abuse and cost control

An endpoint that places calls for anyone is a toll-fraud magnet, so:

- `/api/call-me` is allowlist-only (`DEMO_ALLOWED_NUMBERS`), rate-limited to five calls per hour, and disabled entirely when no allowlist is set.
- Twilio request signatures are validated on `/twiml`; WebSocket sessions are checked too, with `STRICT_WS_AUTH=1` to reject instead of warn.
- Agent turns are capped at four tool steps, and a call with no caller speech gets one nudge and then a clean hangup rather than an open line.

## Repo layout

```
src/
  index.ts     fastify routes, TwiML, signature checks, dashboard API
  relay.ts     Conversation Relay session: turns, barge-in, silence, handoff
  agent.ts     OpenAI Responses streaming + tool loop (+ mock brain)
  prompt.ts    dispatcher system prompt and per-call context
  tools.ts     tool schemas and execution
  db.ts        node:sqlite dispatch board: techs, slots, jobs, calls, turns
  sms.ts       Twilio Messages wrapper
  events.ts    in-process pub/sub feeding the console over SSE
public/
  dashboard.html  ops console, no build step
scripts/
  simulate.ts     speaks the relay protocol at a local server
  selftest.ts     dispatch-board checks
  integration.ts  barge-in and session-recovery checks over a real socket
docs/
  demo-script.md  shot list for the under-3-minute video
  submission.md   Devpost copy, judge instructions, first-call checklist
```

## Design notes

- **Interrupts are treated as real state, not noise.** When a caller barges in, the in-flight model stream is aborted and the transcript is truncated to exactly what was spoken. The model never continues a sentence the caller did not hear.
- **Silence is handled twice.** Most voice agents leave dead air after a failed turn; this one nudges once, then ends the call politely so a real caller is not left listening to nothing.
- **Reconnects keep the session.** `applicationReconnect="true"` plus a `callSid`-keyed session means a dropped socket does not reset the conversation.
- **Streaming everywhere.** Tokens go out as they arrive; the model is instructed to answer in twelve-word sentences, which matters more for perceived latency than any infrastructure tweak.

## License

MIT — see [LICENSE](LICENSE).
