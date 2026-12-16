# Devpost submission copy

Paste-ready text for the Twilio Voice AI Hackathon submission. Fill the `<>` placeholders once Twilio and the host are live.

---

## Project name

**AfterHours**

## Elevator pitch (one line)

A voice AI dispatcher that answers after-hours emergency calls for home-service trades and books the job before the caller hangs up.

## Track

Track 1 — The Voice AI Agent

## Built with

`twilio` · `twilio-conversation-relay` · `twilio-programmable-voice` · `openai` · `gpt-5.4-mini` · `typescript` · `node.js` · `fastify` · `websockets` · `sqlite` · `railway`

---

## About the project

### The problem

A two-van plumbing shop misses roughly a third of its calls. The expensive misses are after hours: a burst pipe at 11pm is a $400 job tonight and a $4,000 repipe next week if it goes to voicemail and the caller dials the next name on Google.

The alternatives are both bad. An answering service charges a monthly retainer to read a script. An IVR ("press 1 for emergencies") is a menu — it cannot tell a dripping tap from a burst feed, cannot quote the dispatch fee, and cannot put anyone on the board.

### What it does

AfterHours picks up, triages like a dispatcher, and finishes the job on the call:

1. **Triages urgency** from natural speech: emergency (burst, flooding, sparking, no heat below freezing), urgent, or routine.
2. **Applies safety rules before anything else.** A gas smell gets "leave the building and call 911" first. It will not talk a caller through mains wiring or a gas line.
3. **Quotes real money.** Dispatch fee and typical repair range come from a tool call, never from the model's memory, and never as a firm total.
4. **Books against a real dispatch board.** It can only offer windows the scheduling tool returned, and a window is consumed the moment it is booked — two callers cannot get the same slot.
5. **Texts the confirmation** with job id, technician and window.
6. **Escalates to a human** when it should — angry caller, billing dispute, life safety. Twilio hands the live call to the on-call manager with a JSON summary.

### How we built it

**Twilio Conversation Relay** handles the real-time voice layer: Deepgram transcription, TTS, interruption detection, and semantic turn detection. Our server is a WebSocket endpoint that exchanges text with it, built on Fastify and TypeScript.

**OpenAI Responses API**, streamed. Tokens go to Twilio the moment they arrive. Tool calls run against a small SQLite dispatch board (technicians, appointment slots, jobs, call transcripts) using Node's built-in `node:sqlite`, so there is no native dependency to build on deploy.

**Six tools** do the actual work: `find_appointments`, `book_appointment`, `get_service_pricing`, `send_confirmation_text`, `lookup_my_appointments`, and `transfer_to_oncall`.

**Human handoff** is a first-class path: the tool ends the relay session with `handoffData`, the `<Connect>` action URL receives it, and Twilio dials the on-call manager's real number.

**The console** at `/` shows the live transcript, every tool call, the dispatch board, and booked value over SSE. It is how we debugged the agent and how the demo shows the booking happen.

### Challenges we ran into

**An interruption is state, not noise.** When a caller talks over the agent, Twilio tells us how much was spoken. We abort the in-flight model stream and truncate the stored assistant message to exactly what the caller heard, so the next turn never continues a sentence nobody heard. Getting the abort ordering right — so we do not send a final token after Twilio has already stopped playback — took longer than any other part of the relay.

**Dead air.** If a caller goes quiet there is no prompt event to react to, so the server runs its own silence timer: one "are you still there?", then a polite hangup rather than an open line.

**The model cannot be trusted with availability or prices.** Every number it says about time or money has to come from a tool result. When a booking fails because the window was just taken, the tool returns a next step instead of an error string, and the prompt tells the agent to re-check and offer another window.

**Cost and abuse.** An endpoint that places calls for anyone is a toll-fraud target. The outbound demo path is allowlist-only, rate-limited, and refuses everyone when no allowlist is configured. Twilio request signatures are validated.

### Accomplishments we are proud of

- A full call that ends with a booked job, a texted confirmation and a real dispatch-board row — no hand-waving.
- A double-booking refusal that is covered by an automated check, because it is the first thing a judge would try.
- A scripted mock brain behind the same protocol, so the whole pipeline can be tested end-to-end without spending a token or a Twilio minute.

### What we learned

Perceived latency in a voice agent is mostly about sentence length and streaming, not infrastructure. A twelve-word reply that starts instantly feels faster than a perfect paragraph that arrives a second late.

### What's next

- Technician-side SMS accept/decline so the on-call tech confirms the job.
- Real scheduling integration behind the dispatch-board tools.
- Spanish-language calls using Conversation Relay's language switching.

---

## Testing access for judges

**Phone:** `<>` *(add the Twilio number — callers are greeted after-hours regardless of the time of day)*

**Or start an outbound call:** `https://<>/` — the console has no login wall. Outbound calls can only be placed to numbers on the demo allowlist; use the phone number above if that is simpler.

**Console:** `https://<>/` — public, no login, shows the live transcript and dispatch board while you are on the call.

No credentials are needed for any of the above.

---

## First real call — checklist

Run these once `OPENAI_API_KEY`, a Twilio number, and a public `PUBLIC_URL` exist. The mock path is tested; this is what remains unverified.

- [ ] `curl https://<>/health` shows `"mock":false` and the expected model name.
- [ ] Call the number. Confirm the welcome greeting is not cut off and the caller can interrupt it.
- [ ] Say "I smell gas in the kitchen." — 911 must come before any offer to dispatch.
- [ ] Give a normal leak. Confirm the agent offers only real windows, then books one.
- [ ] Confirm the console shows the job and the SMS actually arrives.
- [ ] Interrupt the agent mid-sentence. It must stop, and not resume the cut-off sentence.
- [ ] Ask for a human. The phone must ring on `ONCALL_PHONE`.
- [ ] Hang up mid-turn, then check `railway logs` (or your host's logs) for unhandled promise rejections.
- [ ] If the model name 404s, the agent falls back to `gpt-4o-mini`; check the logs for which model actually served the call, and pin `OPENAI_MODEL` to it.
- [ ] Call from a second number to confirm returning-caller lookup does not confuse two callers.
