# Demo video — shot list

Judges are told to score the call working in the **first 10–15 seconds**, and they are not required to watch past 3:00. So this is not a product tour with a call in the middle. It opens mid-call, on an emergency, and never cuts away from a working line.

Target length: **2:40**. Hard ceiling: 2:59.

---

## Before you record

- Phone on a stand, speakerphone on, dialled into the Twilio number — the caller's voice has to be audible, and a real handset reads as real.
- Record the laptop screen (the console at `/`) and the phone in the same frame, or picture-in-picture. Judges need to see the board update as the caller talks.
- Record system audio **and** room audio. If room audio is poor, use Twilio call recording and mux it — but never fake it.
- Rehearse the call three times off-camera. The transcript is the product; stumbles are the only thing that makes it look unfinished.
- Reset the board (`npm run reset`, restart) so the console starts empty and the numbers you show are this call's.
- Set `ONCALL_PHONE` to a number you can answer, so the handoff at 1:55 actually connects to a human.
- Do one full dress rehearsal with the real model, not the mock. The mock is for plumbing, not for performance.

---

## 0:00 – 0:15 · Cold open, mid-emergency

**On screen:** the phone already connected, caller mid-sentence. No logo, no title card, no "hey guys".

> **Caller:** "—water's coming out from under the sink and it's spreading across the floor."
>
> **Agent:** "Okay, that's a burst supply line. Do you know where your main shutoff is?"

Do not start with "Hi, I'm building an AI dispatcher for a hackathon." That sentence has cost more hackathon prizes than any bug.

## 0:15 – 0:50 · Triage and safety, uninterrupted

Let the agent handle the real messy version: the caller interrupts, changes their mind about urgency, mentions a baby in the house.

> **Caller:** "It's under the sink — no wait, it's coming from behind the dishwasher too."
>
> **Agent:** "Understood. Get the shutoff first, then I'll get someone out tonight."

**Why this beat:** the Design score asks whether the call feels natural. One unscripted interruption, handled without breaking, is worth more than a feature list.

## 0:50 – 1:25 · It books, for real

Agent calls the availability tool, offers two windows, caller picks one, agent confirms the address, books.

**On screen:** the console's dispatch board gets the job row at the moment of booking, with a technician name and value. That is the proof it is not a chatbot.

> **Agent:** "I've got Marcus Bell, tonight within ninety minutes. Job four-four-one-C-C-seven. I'm texting you the details now."

**Cut to:** the SMS arriving on the phone. Hold on it for two full seconds. Cheap to shoot, and it converts "the agent said it would" into "it did".

## 1:25 – 1:55 · The two hard moments

**(a) Barge-in.** Caller cuts the agent off mid-sentence and asks something different. Agent stops, answers the new thing. Do not narrate this — let it be visible.

**(b) Human handoff.** Second, short call: caller is angry about a bill and demands a person.

> **Agent:** "That's fair. I'm connecting you to our on-call manager now."

**On screen:** the phone rings on your other handset. The transfer is real, not a promise.

## 1:55 – 2:20 · The console, once, briefly

Three sentences maximum, over a slow pan:

> "Every call lands here — transcript, tool calls, the job it wrote. The agent can only offer windows the board returns, so two callers can't get the same slot."

If you show a slide, show one diagram: phone → Conversation Relay → server → tools → dispatch board. Nothing else.

## 2:20 – 2:40 · Who it's for, then stop

> "A two-van plumbing shop misses a third of its calls. The after-hours ones are the expensive ones. This picks up at 11pm, triages like a dispatcher, quotes the real fee, and puts a technician on the board before the caller hangs up. It's live right now at this number — call it."

End on the number on screen. No outro music, no "thanks for watching".

---

## Things that will sink the video

- A 20-second logo intro. You have 15 seconds of attention; spend them on the call.
- Reading the architecture before showing a call.
- The mock brain on camera. It sounds like a mock.
- Cutting away from the phone while the agent talks — the caller's face is the proof.
- Dead air while something loads. If a step is slow, cut it, don't wait on it.
- Over 3:00. Judges are told they don't have to watch past it.

## Narration, if you want any

Keep it under 90 words total, and never talk over the agent's voice. The call is the argument; narration is captions.
