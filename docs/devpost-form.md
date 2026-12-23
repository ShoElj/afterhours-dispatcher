# Devpost form, ready to paste

Copy each part into the matching box. Nothing here is submitted until you press Submit on Devpost.

## Project name

AfterHours

## Elevator pitch (200 characters max)

A voice AI dispatcher that answers emergency repair calls when the office is closed. It gives safety advice, quotes the real fee and books the job before the caller hangs up.

## About the project

Paste everything between the lines.

---

## Inspiration

When a pipe bursts at 11pm, the customer calls a plumber. If the office is closed they get voicemail, so they hang up and call the next name on the list. The shop loses the job and the customer still has water on the floor.

I wanted something that picks up that call and finishes it, not another menu that says press 1 for emergencies.

## What it does

AfterHours is a dispatcher called Dana. You talk to her in your browser and she handles the call from start to end:

1. She works out what is wrong and how urgent it is.
2. If you report gas, fire or carbon monoxide, the first thing you hear is to get out and call 911.
3. She quotes the published dispatch fee and does not make up a total.
4. She reads your address back so you can correct it.
5. She books a real open window, or sends the on-call technician if it is an emergency.
6. If you ask for a person, she hands the call over.

There is also a live console that shows the conversation, each action she takes and the job landing on the board.

## How I built it

The server is TypeScript on Node.js with Fastify and WebSockets. Gemini 2.5 Flash handles the conversation and SQLite holds the technicians, windows and jobs. The browser demo uses the Web Speech API to listen and speak. It runs on Render.

The model can only touch time and money through six tools. It cannot offer a window the board did not return, and prices come from one published list.

The browser demo uses the same message format as Twilio Conversation Relay, so the same server is built to answer a real phone line later.

I used Claude Code as a coding assistant for parts of the build, testing and documentation.

## Challenges I ran into

**A prompt is only a request.** I told the model to always read the address back. In testing, a backup model booked a job without doing it. So the important rules moved into code. Now the server refuses a booking if the caller has not heard the address, and it says the 911 line itself without waiting for the model.

**Interruptions.** People talk over each other on calls. When you cut Dana off, the server stops the reply and keeps only the part you heard, so she does not carry on from a sentence you missed.

**Speed.** The model was spending 4 to 5 seconds thinking before each reply. Turning that off and speaking each sentence as it arrives made the call feel much more normal.

**Keeping it alive.** I tested ways to break the server and found that one bad message could crash it. That is fixed, and there is now a test that attacks a local copy to make sure it stays fixed.

## Accomplishments that I'm proud of

- The call ends with a booked job, not a promise that someone will call back.
- Two callers cannot book the same window.
- Nine scripted callers test the real model, including a gas leak, a corrected address, someone pushing for a discount and someone trying to trick it. The latest run passed 72 out of 72 checks. The report is in the repo.
- You can try it in your browser with no sign up.

## What I learned

Use the model for the conversation and use code for the rules. If something must always happen, it should not depend on the model remembering it.

I also learned that on a voice call a short reply that starts quickly is better than a perfect one that comes late.

## What's next for AfterHours

- Connect a real phone number and real text messages. The code for both is there but not connected yet, so texts are simulated in this demo.
- Let the technician accept or decline a job by text.
- Connect to the scheduling software shops already use.
- Support more languages.

---

## Built with

Add these one at a time:

typescript, node.js, fastify, websockets, gemini, sqlite, web-speech-api, render

Leave out Twilio and OpenAI as tags unless you want to explain them. The code supports both, but the live demo uses neither.

## Try it out links

- https://afterhours-kjkx.onrender.com/demo
- https://afterhours-kjkx.onrender.com
- https://github.com/ShoElj/afterhours-dispatcher

## Image gallery

Upload in this order (all are 3:2):

1. `docs/images/console-booking.png`: "The console after Dana books an emergency call"
2. `docs/images/demo-call.png`: "The same call in the browser demo"
3. `docs/images/safety-line.png`: "A gas leak gets the 911 line first"

## Video

Paste the YouTube or Vimeo link once it is recorded. Script: `docs/demo-script.md`.

## Testing instructions (if the form asks)

Open https://afterhours-kjkx.onrender.com/demo in Chrome or Edge and press Start call. No login is needed. The first load can take about a minute because the free server sleeps when idle. Allow the microphone, or type in the box if you prefer. Please use a made-up name and address because calls show on a public console.

Things to try:

1. "I smell gas in my kitchen."
2. "A pipe burst under my sink." Give an address, then correct it when she reads it back.
3. Ask her to waive the fee.
4. Hold Space and cut her off while she is talking.

If she says "I hit a snag", the free model limit was reached. Wait a minute and try again.

## Check before you submit

- [ ] Read the official rules for: video length, team size, eligibility, and whether a project entered in another hackathon is allowed. The README says this is also for the Twilio Voice AI Hackathon.
- [ ] Check if the rules ask you to say which AI tools you used. The line under "How I built it" covers it.
- [ ] Add team members, if any. The text says "I", so change it to "we" for a team.
- [ ] Video plays in a private window.
- [ ] Press **Submit**, not only Save. Deadline: Thu 31 Dec, 4:45 PM Lagos time.
