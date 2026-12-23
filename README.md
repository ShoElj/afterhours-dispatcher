# AfterHours

**A voice AI dispatcher that answers the phone when the office is closed — and actually books the job before hanging up.**

Built for the Zyrelyx Global AI Hackathon and the [Twilio Voice AI Hackathon](https://twilio.devpost.com/) — Track 1: The Voice AI Agent.

> **Talk to it in a browser:** https://afterhours-kjkx.onrender.com/demo (Web Speech API, no phone number needed; Chrome or Edge)
> **Console:** https://afterhours-kjkx.onrender.com (live call feed + dispatch board)
> **Call it:** `+1 (___) ___-____` *(placeholder — add your Twilio number before submission)*
> **Watch:** `https://youtu.be/________` *(demo video, under 3 minutes)*
>
> Hosted on Render's free tier, which sleeps after 15 minutes idle — the first request can take up to a minute to wake it.

---

## The problem

A two-van plumbing shop misses roughly a third of its calls. The ones that hurt are after hours: a burst pipe at 11pm is a $400 job tonight and a $4,000 repipe next week if it goes to voicemail and the caller dials the next name on Google.

Existing options are bad in opposite directions. An answering service costs a monthly retainer and reads a script. An IVR ("press 1 for emergencies") is a menu, not a dispatcher — it cannot tell a dripping tap from a burst feed, cannot quote a dispatch fee, and cannot put anyone on the board.

AfterHours picks up, triages like a dispatcher, quotes the real published fee, checks the live board, books the visit, texts the confirmation, and hands a genuine emergency to a human — on one call.

## What it does on a call

1. **Triages urgency** from natural speech: emergency (burst, flooding, sparking, no heat below freezing) vs urgent vs routine.
2. **Applies safety rules first.** Report gas, fire or carbon monoxide and the server itself says "leave the building and call 911" without waiting for the model, so a slow or failed model cannot delay it. It never talks a caller through mains wiring or a gas line.
3. **Quotes real money.** Dispatch fee and typical repair range come from a tool call, never from the model's imagination — and every booking close states the dispatch fee if the caller has not heard it yet.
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
│   /ws  ── relay.ts ──► agent.ts ──► OpenAI Responses /  │
│          session state     │        Gemini or any       │
│          interrupts        │        OpenAI-compatible   │
│          silence watch     ▼        Chat Completions    │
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
│   /demo        → browser call page (Web Speech + WS)    │
└────────────────────────────────────────────────────────┘
```

Twilio handles the hard real-time parts — Deepgram transcription, TTS, interruption detection, semantic turn detection. This repo owns the conversation: the prompt, the tools, the state machine, and what happens when a caller goes quiet or cuts the agent off mid-sentence.

### The tools that do the work

| Tool | Why it exists |
| --- | --- |
| `find_appointments` | The model cannot invent availability. Emergencies skip the board and go straight to the on-call tech. |
| `book_appointment` | Writes the job, consumes the slot atomically, assigns a technician, and texts the confirmation in the same step. |
| `get_service_pricing` | Keeps money honest: published dispatch fee plus a range, never a firm total. |
| `send_confirmation_text` | Resends the SMS if the caller asks again — booking already sends the first one. |
| `lookup_my_appointments` | Returning-caller memory by phone number. |
| `transfer_to_oncall` | Ends the relay session with `handoffData`; the `<Connect>` action then dials a human. |

## Trying it locally

```bash
npm install
cp .env.example .env      # fill in what you have
npm run dev
```

With no LLM key, the server runs a **scripted mock brain** — same WebSocket protocol, same tools, zero cost — so you can test the plumbing before spending a token. With a key, it uses it automatically: `GEMINI_API_KEY` (free tier, OpenAI-compatible Chat Completions endpoint), `OPENAI_API_KEY` (Responses API), or `LLM_PROVIDER=compatible` with `LLM_BASE_URL` / `LLM_API_KEY` / `LLM_MODEL` for Groq, OpenRouter, etc.

```bash
npm run simulate                 # scripted 4-turn emergency call
npm run simulate "my breaker keeps tripping"
npm run selftest                 # dispatch-board + transcript checks, no network
npm run test                     # typecheck + selftest + browser-demo page checks
npm run eval                     # score the real model on nine calls (needs an LLM key)
```

`npm run eval` plays nine callers (burst pipe, corrected address, gas leak, discount pusher, prompt injection and more) through the real relay and scores what was said and what landed on the board. Add `--runs 3` to expose flakiness, `--pause 4000` for free-tier rate limits, and `--out docs/eval-results.md` to save the report. It refuses to score the mock brain.

Barge-in can be checked over a real socket too. Start the server with `MOCK_TOKEN_DELAY_MS=200 SILENCE_PROMPT_MS=30000`, then `npm run integration` — it interrupts the agent mid-sentence and asserts the turn is truncated, persisted, and the session keeps working. `npm run browser:integration` (same running mock server) drives the `/demo` WebSocket protocol: greeting, turn tokens, the scripted booking close with its dispatch-fee disclosure, prompt-abort barge-in, push-to-talk interrupt, and the oversized-frame guard.

Open <http://localhost:8080> for the console: live transcript, tool calls, job board, and booked value. Each agent bubble also shows how long its first word took and how long the full reply took. Open <http://localhost:8080/demo> to talk to the dispatcher out loud from Chrome or Edge — the page uses continuous browser speech recognition with a live interim transcript, streams each sentence to audio as it arrives (so Dana starts talking before the whole reply is finished), and speaks the same WebSocket protocol as Twilio. Hold **Space** or the **Hold to talk** button to interrupt her at any point and release to send; headphones give the cleanest microphone pickup, and the typed box works as a fallback when the mic is blocked. The **Try a caller** chips send a whole caller line with one click, and the status bar shows the voice selected for speech synthesis.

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
| `GEMINI_API_KEY` | Free-tier Gemini key from [AI Studio](https://aistudio.google.com/apikey). Used via Gemini's OpenAI-compatible Chat Completions endpoint. Absent (and no OpenAI key) → mock brain. |
| `GEMINI_MODEL` / `GEMINI_FALLBACK_MODELS` | Defaults to `gemini-2.5-flash` (with thinking off, see below), falling back to `gemini-3.5-flash-lite`, `gemini-3.1-flash-lite` on 404/429/503. |
| `GEMINI_THINKING_BUDGET` | Defaults to `0` on Gemini 2.5/3.1 models: skips the hidden thinking pass that added 4–5s per turn. Automatically omitted for models (like 3.5 Flash Lite) that reject the field. |
| `OPENAI_API_KEY` | OpenAI Responses API key (alternative to Gemini). |
| `OPENAI_MODEL` / `OPENAI_FALLBACK_MODELS` | Defaults to `gpt-5.4-mini`, with automatic fallback to `gpt-4o-mini`, `gpt-4.1-mini` if unavailable. |
| `LLM_PROVIDER` | `openai` \| `gemini` \| `compatible` \| `mock`. Unset → first available key wins (OpenAI, then Gemini, then mock). |
| `LLM_BASE_URL` / `LLM_API_KEY` / `LLM_MODEL` | Any other OpenAI-compatible Chat Completions provider when `LLM_PROVIDER=compatible`. |
| `MOCK_LLM` | Force the scripted brain even when a key is present. |
| `TWILIO_ACCOUNT_SID` / `TWILIO_AUTH_TOKEN` / `TWILIO_PHONE_NUMBER` | Needed for SMS and outbound demo calls. |
| `ONCALL_PHONE` | Where a transfer lands. |
| `VALIDATE_SIGNATURE` | Verifies `X-Twilio-Signature` on `/twiml`. Keep on. |
| `BUSINESS_TIMEZONE` | Time zone for the greeting, "today" and the dispatch board. Defaults to `America/New_York`. |
| `DB_PATH` | Point at a mounted volume in production so jobs survive redeploys. |
| `DEMO_ALLOWED_NUMBERS` | Comma-separated allowlist for `/api/call-me`. Empty means outbound demo calls are refused. |

## Deploying (Render, free)

The repo includes `render.yaml`, a Render Blueprint. In the Render dashboard choose **New → Blueprint**, connect `ShoElj/afterhours-dispatcher`, and set the secret env vars (`GEMINI_API_KEY`, and later `PUBLIC_URL`, `TWILIO_*`, `ONCALL_PHONE`). Or create a **Web Service** manually:

- Build command: `npm ci --include=dev && npm run build`
- Start command: `npm start`
- Health check path: `/health`
- `DB_PATH=/tmp/afterhours.db`

Render's free plan supports WebSockets, sleeps after 15 minutes idle (first request wakes it in about a minute), and has an ephemeral filesystem — so SQLite lives in `/tmp` and reseeds itself on boot or after a spin-down. That is fine for a demo; attach a paid disk and point `DB_PATH` at it if jobs must survive restarts. Railway works the same way (`railway.json` is included; mount a volume at `/data` and set `DB_PATH=/data/afterhours.db`).

## Abuse and cost control

The console has no login. Its job and call lists mask phone numbers and leave out addresses and issue details. Transcripts and the live feed still show what callers say, so the demo page asks for made-up details.

An endpoint that places calls for anyone is a toll-fraud magnet, so:

- `/api/call-me` is allowlist-only (`DEMO_ALLOWED_NUMBERS`), rate-limited to five calls per hour, and disabled entirely when no allowlist is set.
- Twilio request signatures are validated on `/twiml`; WebSocket sessions are checked too, with `STRICT_WS_AUTH=1` to reject instead of warn.
- Agent turns are capped at four tool steps, and a call with no caller speech gets one nudge and then a clean hangup rather than an open line.
- The public `/ws` endpoint is bounded for the open browser demo: 16 KB maximum frames, 80 concurrent sockets (8 per IP), 24 new connections per minute per IP, 12 caller turns per minute and 3 bookings per call, 120 messages per 10 seconds per socket, 40 caller turns per call, and 15 minutes maximum call duration. Prompts are capped at 2,000 characters server-side.

- `npm run resilience` attacks a local copy: malformed messages, call hijacking, forged IP headers, connection and message floods, and a model that freezes mid-sentence. It fails if the server dies or one visitor can block another.
- What it cannot cover: a large distributed flood, or many real callers using up the model provider's own rate limit.

## Repo layout

```
src/
  index.ts     fastify routes, TwiML, signature checks, dashboard API
  relay.ts     Conversation Relay session: turns, barge-in, silence, handoff
  agent.ts     OpenAI Responses + Chat Completions streaming, tool loop (+ mock brain)
  prompt.ts    dispatcher system prompt and per-call context
  tools.ts     tool schemas, execution and booking guards
  safety.ts    gas / fire / CO detection that speaks 911 without the model
  db.ts        node:sqlite dispatch board: techs, slots, jobs, calls, turns
  sms.ts       Twilio Messages wrapper
  privacy.ts   what the public console may see
  events.ts    in-process pub/sub feeding the console over SSE
public/
  dashboard.html  ops console, no build step
  demo.html       browser call demo using Web Speech API, no Twilio needed
scripts/
  simulate.ts              speaks the relay protocol at a local server
  selftest.ts              dispatch-board, safety, booking-guard and model-fallback checks
  resilience.mjs           tries to crash, hijack and exhaust a local server
  eval.ts                  scores the live model on nine scripted callers
  integration.ts           barge-in and session-recovery checks over a real socket
  demo-page-selftest.mjs   VM checks for the browser demo page state machine
  browser-integration.mjs  browser-relay protocol, fee disclosure and frame-limit checks
docs/
  demo-script.md  shot list for the under-3-minute video
  submission.md   Devpost copy, judge instructions, first-call checklist
  zyrelyx-submission.md  Zyrelyx Global AI Hackathon architecture + setup summary
```

## Design notes

- **The prompt asks; the code enforces.** The model cannot book without a name, address and callback number, book an address the caller has not heard read back, take a past window or another trade's window, turn a routine job into an emergency dispatch by forgetting the slot, or book the same visit twice on one call.
- **A rate limit is temporary.** A busy model is skipped for 60 seconds while a fallback answers, then the preferred model is tried again.
- **Interrupts are treated as real state, not noise.** When a caller barges in, the in-flight model stream is aborted and the transcript is truncated to exactly what was spoken. The model never continues a sentence the caller did not hear.
- **Silence is handled twice.** Most voice agents leave dead air after a failed turn; this one nudges once, then ends the call politely so a real caller is not left listening to nothing.
- **Reconnects keep the session.** `applicationReconnect="true"` plus a 15-second grace period means a dropped phone socket does not reset the conversation. A call that is still connected cannot be taken over.
- **Streaming everywhere.** Tokens go out as they arrive; the model is instructed to answer in twelve-word sentences, which matters more for perceived latency than any infrastructure tweak.

## License

MIT — see [LICENSE](LICENSE).
