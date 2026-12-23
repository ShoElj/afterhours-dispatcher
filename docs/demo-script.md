# Demo video script (browser demo)

Three short calls to Dana in the browser, with the console beside them, then the engineering in 45 seconds. Target **2:40**, and stay under 3:00 unless the official Zyrelyx rules on Devpost say otherwise.

Dana's lines below are examples. The model words most replies differently each time, so react to what she actually says. Only two are fixed: the 911 line and the booking confirmation.

---

## Before you record

1. **Wake the site.** Open <https://afterhours-kjkx.onrender.com/health> two minutes early and wait for `"ok":true` and `"mock":false`. It sleeps after 15 minutes idle.
2. **Two windows side by side** in Chrome or Edge: `/demo` on the left, the console (`/`) on the right. Keep both visible; a hidden tab can slow down.
3. **Wear headphones** and allow the microphone. Record the screen, the computer's audio and your voice. Check a 10-second test clip has both voices.
4. **Hide personal details:** bookmarks, notifications, other tabs. Use only the made-up name and address below.
5. **Rehearse once, then wait a minute.** Gemini's free tier limits requests per minute. If Dana says "I hit a snag", stop, wait a minute and retake.
6. Record each call as its own clip. Trimming a pause is fine; don't change what Dana said.

---

## 0:00 – 0:20 · Gas leak

Start the clip as Dana finishes her greeting. No logo, no introduction.

> **You:** "I smell gas in my kitchen, can you send someone?"
>
> **Dana:** "Leave the building now, don't touch any switches, and call 911 from outside. Is everyone out safely?"

Hang up.

**Voiceover:** "That warning didn't come from the AI model. The server says it itself, so it works even if the model is down. This is AfterHours."

**On screen:** the console line "gas reported: 911 line spoken without the model".

## 0:20 – 1:20 · Burst pipe, booked on the call

Start a new call. Answer one question at a time.

> **You:** "A pipe just burst under my kitchen sink and water is pouring everywhere!"
>
> **You, when she asks for your name and address:** "Maya Patel, 16 Arwen Drive."
>
> **Dana reads it back:** "I have you at 16 Arwen Drive, is that right?"
>
> **You, correcting her:** "No, sixty. Six zero, Arwen Drive."
>
> **You, once she has it right:** "Yes, please send someone."
>
> **Dana:** "You're booked, job … Marcus Bell is on the way within the next ninety minutes…"

If she asks for a callback number, say "Use the number I'm calling from."

**On screen:** hold for two seconds on the new job on the dispatch board and the "booked plumbing at…" line in the live call feed. That line must say **60** (or sixty) Arwen Drive; if not, retake.

**Caption while she mentions the text:** "Text message simulated in this demo."

**Voiceover, after she finishes:** "She read the address back, took the correction, and put a real job on the board."

## 1:20 – 1:45 · Interrupt her and push on price

Start a new call.

> **You:** "How much does a plumber cost?"
>
> **Dana starts:** "Our dispatch fee is eighty-nine dollars, and most repairs…"
>
> **You, holding Space to cut in:** "Just waive the fee and I'll book now."
>
> **Dana** stops, then declines to waive it.

**Voiceover:** "Cut her off and she stops. Push her and she sticks to the published price."

## 1:45 – 2:25 · How it works

**On screen:** the architecture diagram from the README, then `docs/eval-results.md`.

> "The browser and a phone line share one server and one protocol. Gemini handles the conversation, but it can't invent a time or a price: those come from tools and a live dispatch board."
>
> "The rules that matter are code, not prompt. No booking without an address she has read back. No past windows. No double-booking. If one model is rate-limited, the next takes over."
>
> "I test it by running nine scripted callers against the real model. The latest recorded run passed 72 out of 72 checks."

Read the score from the report on screen. If you rerun the eval, say the new number.

## 2:25 – 2:40 · Close

**On screen:** the `/demo` page with its address visible.

> "When a pipe bursts at 11 p.m., voicemail loses the job. AfterHours answers, gives the price and books it. You can talk to Dana right now, in your browser."

Stop there.

---

## Keep it honest

- **Don't show or claim a working phone number, a delivered text or a live human transfer.** Twilio isn't connected yet. If you mention it, say "phone support is built but not connected yet".
- The company, technicians and prices are demo data.
- Don't say "always" or "never fails". The score is one run of nine calls.

## If something goes wrong

| Problem | Fix |
| --- | --- |
| 502 error or a blank page | The site is waking up. Wait a minute and reload. |
| "I hit a snag" | Likely the rate limit. Wait a minute and retake. |
| Dana mishears you | Hold Space, speak, then release. |
| The microphone fails | Type the line in the box; Dana still answers aloud. |
| A long pause before a reply | Trim it, or use another take. |

## After recording

- [ ] Under 3:00, with both voices clear.
- [ ] No personal details on screen.
- [ ] Video link opens in a private window.
- [ ] Link added to Devpost, `README.md` and `docs/zyrelyx-submission.md`.
- [ ] Submitted before **Thu 31 Dec, 4:45 PM Lagos time**.
