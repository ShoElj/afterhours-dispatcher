# Zyrelyx Global AI Hackathon — submission pack

Everything needed for the Devpost form, the Architecture & Setup Summary, and the
technical walkthrough video. Fill the `<>` placeholders once Render is live.

> **Status note (keep honest in the submission):** the dispatcher is live at
> <https://afterhours-kjkx.onrender.com/> (console) and
> <https://afterhours-kjkx.onrender.com/demo> (browser voice call), running on
> Render's free tier with Gemini `gemini-2.5-flash` (hidden thinking disabled)
> via its OpenAI-compatible endpoint. The Twilio phone number is not wired yet — Twilio's free trial
> requires a promo code for Conversation Relay — so the phone path is deployed
> and signature-validated but not yet dialable. Everything shown in the video
> is real; say so plainly. Render free instances sleep after 15 minutes idle;
> wake the service before recording or judging.

---

## Devpost general info

**Project name**

AfterHours

**Elevator pitch** (155/200 chars)

A voice AI dispatcher that answers after-hours emergency calls for home-service
trades — triaging, quoting, and booking the job before the caller hangs up.

**Shorter variant** (136 chars)

A voice AI dispatcher that answers after-hours emergency calls for home-service
trades and books the job on the call.

**Built with**

`typescript` · `node.js` · `fastify` · `websockets` · `sqlite` · `gemini` ·
`openai` · `twilio-conversation-relay` · `web-speech-api` · `render`

**Links**

- Live app / console: https://afterhours-kjkx.onrender.com/
- Browser voice demo: https://afterhours-kjkx.onrender.com/demo
- Repo (MIT): https://github.com/ShoElj/afterhours-dispatcher
- Video: `<>` *(record before submitting)*

---

## Architecture & Setup Summary

### What it is

AfterHours is a voice AI dispatcher for after-hours home-services calls
(plumbing, electrical, HVAC). It answers, triages urgency, applies safety rules,
quotes published pricing, checks the live dispatch board, books a slot, sends a
confirmation text, and hands genuine emergencies to a human — in one call,
without inventing availability or prices.

### Architecture

```
                        Browser (/demo)                 Phone (Twilio)
                Web Speech STT/TTS + WebSocket       Conversation Relay
                              │                              │
                              └──────────────┬───────────────┘
                                             ▼
                                 ┌───────────────────────┐
                                 │  Fastify + TypeScript │
                                 │  /ws  relay.ts        │  session state, barge-in
                                 │  /twiml  /connect-act │  silence timer, handoff
                                 │  /api/*   /health     │  SSE console, TwiML
                                 └─────┬──────────┬──────┘
                                       │          │
                          ┌────────────▼──┐   ┌───▼───────────────┐
                          │  agent.ts     │   │  SQLite (node:sqlite)│
                          │  Responses or │   │  techs, slots, jobs, │
                          │  Chat Completions│  calls, turns       │
                          │  + tool loop  │   └───┬───────────────┘
                          └─────┬─────────┘       │
                                ▼                 ▼
                          Gemini / OpenAI      tools.ts (6 tools)
                          streaming tokens     pricing · board · SMS
```

Two protocol-compatible entry points share one relay state machine:

1. **Twilio Conversation Relay** (`/twiml` → `<Connect><ConversationRelay>` →
   `wss://…/ws`). Twilio owns telephony, STT, TTS, interruption detection and
   turn-taking; the server exchanges streamed text tokens over WebSocket.
2. **Browser demo** (`/demo`). The page uses the Web Speech API for recognition
   and synthesis and speaks the same WebSocket protocol, opening the call with
   `customParameters.browserDemo=true`. Agent tokens stream into the transcript
   live and complete sentences are queued to TTS as they arrive, so Dana starts
   speaking before the whole reply is generated; the microphone is muted during
   speech and echo guard rejects Dana's own voice. Text input on the same page
   is the fallback. No telephony account is required to try the dispatcher.

**Model layer.** `agent.ts` streams from one of three paths behind the same tool
loop: OpenAI Responses API (`LLM_PROVIDER=openai`), any OpenAI-compatible Chat
Completions endpoint including Gemini's free tier
(`LLM_PROVIDER=gemini`, default when `GEMINI_API_KEY` is set), or a deterministic
scripted mock brain when no key is present. The relay keeps one provider-neutral
transcript of assistant text, `function_call` and `function_call_output` items;
the Chat Completions adapter converts it to system/user/assistant/tool messages
at call time. Model fallbacks rotate on 404/429/5xx, timeouts and connection
errors (2.5 Flash → 3.5 Flash Lite → 3.1 Flash Lite); a busy model is retried
after 60 seconds. The default Gemini model is `gemini-2.5-flash` with its
hidden thinking pass switched off (`thinking_budget: 0`) because that pass was
the biggest latency cost — measured steps now reply in ~1–2s instead of 4–5s+.

**Guards outside the model.** `src/safety.ts` detects reported gas, fire or
carbon monoxide and speaks the 911 line without waiting for the model.
`book_appointment` refuses missing details, an
address the caller has not heard read back, past or wrong-trade windows, routine
jobs with no window, and repeat bookings on one call. `npm run eval` scores the
real model on nine scripted callers.

**Tools** (`src/tools.ts`) are the only way the model can touch time or money:

| Tool | Job |
| --- | --- |
| `find_appointments` | Returns real open windows; emergencies skip the board and route to the on-call tech. |
| `book_appointment` | Writes the job, consumes the slot atomically, and automatically texts the confirmation; double-booking is refused in a transaction. |
| `get_service_pricing` | Returns published dispatch fee and typical range, never a firm total. |
| `lookup_my_appointments` | Returning-caller memory by phone number. |
| `send_confirmation_text` | Resends the SMS if asked (Twilio Messages API, or simulated when unconfigured). |
| `transfer_to_oncall` | Ends the session with `handoffData`; `/connect-action` dials the on-call human. |

**Real-time handling** (`src/relay.ts`): barge-in aborts the in-flight model
stream and truncates the persisted assistant turn to exactly what the caller
heard; a silence timer nudges once then hangs up politely; `callSid`-keyed
sessions survive reconnects.

**Ops console** (`/`): live transcript, tool-call feed, dispatch board and booked
value over SSE, plus booking history APIs. Used for debugging and in the demo.

### Rubric alignment

| Criterion | Weight | How AfterHours earns it |
| --- | --- | --- |
| Architecture | 35% | Two protocol-compatible voice front ends over one relay state machine; provider-agnostic streaming agent (Responses, Chat Completions, mock); tools as the only path to availability and pricing; transactional double-booking guard; atomic slot consumption; explicit barge-in truncation, silence policy, reconnect continuity; signature validation and rate-limited outbound calls. |
| Innovation | 25% | Interruptions treated as state (exact spoken prefix kept, stream aborted) rather than discarded; failure-aware booking (a taken slot returns a next step, not an error); browser demo speaks the production relay protocol, making a telephony agent testable with no phone account. |
| Utility | 25% | A real trade-business workflow end to end: triage, safety escalation (gas → 911 first), honest pricing, booking, SMS confirmation, human handoff, returning-caller lookup. Runs on free tiers: Render free web service + Gemini free key + SQLite via `node:sqlite` with no native build step. |
| Demo | 15% | Live spoken call in `/demo` with the console beside it showing tool calls and the booked job appear; scripted 4-turn simulation and automated checks are included in the repo for replay. |

### Setup

Requirements: Node 24+ (for `node:sqlite`), npm.

```bash
git clone https://github.com/ShoElj/afterhours-dispatcher
cd afterhours-dispatcher
npm install
cp .env.example .env      # add GEMINI_API_KEY (or leave blank for mock brain)
npm run dev
```

- Console: <http://localhost:8080/>
- Browser voice demo: <http://localhost:8080/demo> (Chrome or Edge; typed input
  fallback is on the same page)
- Health: <http://localhost:8080/health> — `"mock":false` confirms a real model
  is active

Useful commands:

```bash
npm run build        # tsc
npm run selftest     # dispatch board + transcript conversion checks, no network
npm run simulate     # scripted 4-turn emergency call over the relay protocol
npm run integration  # barge-in, persistence, reconnect and demo-greeting checks over a real socket
npm run reset        # wipe local SQLite
```

For `npm run integration`, start the server with
`MOCK_LLM=1 MOCK_TOKEN_DELAY_MS=200 SILENCE_PROMPT_MS=30000` first.

### Deploy (Render, free)

`render.yaml` is a Render Blueprint (free Web Service, Node 24, health check
`/health`, `DB_PATH=/tmp/afterhours.db`). Connect
`ShoElj/afterhours-dispatcher` at Render → New → Blueprint, then set:

| Variable | Value |
| --- | --- |
| `GEMINI_API_KEY` | free key from <https://aistudio.google.com/apikey> |
| `GEMINI_MODEL` | `gemini-2.5-flash` (default; no need to set) |
| `GEMINI_THINKING_BUDGET` | `0` (default; skips the hidden thinking pass) |
| `PUBLIC_URL` | `https://<service>.onrender.com` |
| `TWILIO_ACCOUNT_SID` / `TWILIO_AUTH_TOKEN` / `TWILIO_PHONE_NUMBER` | optional, for SMS and calls |
| `ONCALL_PHONE` | optional, human transfer target |

Free instances sleep after 15 minutes idle (first request wakes in ~1 minute)
and have an ephemeral filesystem, so the demo database reseeds on restart.
Attach a paid disk and change `DB_PATH` if jobs must persist.

### Verification checklist

- [ ] `npm run build`, `npm run selftest`, `npm run simulate`, `npm run integration` pass.
- [ ] `GET /health` on the live URL returns `ok:true`, `mock:false`, provider `gemini`.
- [ ] `/demo`: "My water heater is leaking all over the garage" leads to an
      offered real window, a booked job id, and a row on the console board.
- [ ] "I smell gas in the kitchen" → 911 guidance before any dispatch offer.
- [ ] Two callers cannot book the same window (covered by `npm run selftest`).
- [ ] Interrupting in `/demo` or via `npm run integration` truncates the turn cleanly.

### Honest limitations

- Phone number on Twilio is pending promo-code credit; the `/twiml` and `/ws`
  paths are deployed and tested at the protocol level, not yet over PSTN.
- Browser STT/TTS quality depends on the browser (Chrome/Edge recommended).
- Free-tier model rate limits may apply; model fallback and the scripted mock
  brain keep the app usable if a quota is hit. Latency varies with the free
  tier: most turns begin replying in ~1–2s, with occasional provider spikes of
  several seconds.
- While the browser demo is open in a background tab, timers may throttle; keep
  the tab in front during a recorded demo.
