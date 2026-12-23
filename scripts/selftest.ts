/**
 * Dispatch-board self test. No network, no Twilio, no LLM.
 *   npx tsx scripts/selftest.ts
 */
import {
  recentJobs,
  bookJob,
  findSlots,
  jobById,
  jobsByPhone,
  normalizeTrade,
  normalizeUrgency,
  onCallTech,
  stats,
  PRICING,
} from '../src/db.js';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Agent, toChatMessages, toChatRequestMessages } from '../src/agent.js';
import { detectHazard } from '../src/safety.js';
import { addressWasReadBack } from '../src/relay.js';
import { maskPhone, publicEvent, publicJob } from '../src/privacy.js';
import { runTool, summariseToolCall, type ToolContext } from '../src/tools.js';

let failures = 0;

function check(name: string, condition: boolean, detail = ''): void {
  if (condition) {
    console.log(`  ok    ${name}`);
  } else {
    failures += 1;
    console.error(`  FAIL  ${name} ${detail}`);
  }
}

console.log('\ntriage vocabulary');
check('"plumber" maps to plumbing', normalizeTrade('plumber') === 'plumbing');
check('"A/C" maps to hvac', normalizeTrade('A/C unit') === 'hvac', String(normalizeTrade('A/C unit')));
check('"sparking outlet" maps to electrical', normalizeTrade('sparking outlet') === 'electrical');
check('"burst pipe" reads as emergency', normalizeUrgency('burst pipe, water everywhere') === 'emergency');
check('"next week" reads as routine', normalizeUrgency('sometime next week') === 'routine');

console.log('\ndispatch board');
const slots = findSlots('plumbing', 'routine', null);
check('routine search returns windows', slots.length > 0, `got ${slots.length}`);
check('windows carry a spoken form', Boolean(slots[0]?.window_spoken));
check('emergency search collapses to one on-call reply', findSlots('plumbing', 'emergency', null).length === 1);

const emergencyTech = onCallTech('hvac');
check('hvac has an on-call technician', Boolean(emergencyTech?.name));

console.log('\nbooking');
const chosen = slots[0]!;
const job = bookJob({
  callerName: 'Selftest Caller',
  callerPhone: '+15550199999',
  address: '1 Test Lane',
  trade: 'plumbing',
  issue: 'dripping tap',
  urgency: 'routine',
  slotId: chosen.slot_id,
});
check('booking returns an id', /^[A-Z0-9]{8}$/.test(job.id), job.id);
check('booking names a technician', job.tech_name.length > 0);
check('booking carries a job value', job.value_usd === PRICING.plumbing.dispatch + 315, String(job.value_usd));

const after = findSlots('plumbing', 'routine', null);
check('booked window disappears from availability', !after.some((s) => s.slot_id === chosen.slot_id));

let doubleBooked = false;
try {
  bookJob({
    callerName: 'Other',
    callerPhone: '+15550199998',
    address: '2 Test Lane',
    trade: 'plumbing',
    issue: 'same slot',
    urgency: 'routine',
    slotId: chosen.slot_id,
  });
  doubleBooked = true;
} catch {
  doubleBooked = false;
}
check('double booking the same window is refused', !doubleBooked);

const emergencyJob = bookJob({
  callerName: 'Urgent Caller',
  callerPhone: '+15550199997',
  address: '3 Test Lane',
  trade: 'electrical',
  issue: 'burning smell at the panel',
  urgency: 'emergency',
  slotId: null,
});
check('emergency booking ignores windows', emergencyJob.hour === null);
check('emergency booking still assigns a tech', emergencyJob.tech_name.length > 0);

console.log('\nlookups');
check('job can be fetched by id', jobById(job.id)?.id === job.id);
const byPhone = jobsByPhone('+15550199999');
check('caller history finds the job', byPhone.some((j) => j.id === job.id));
const s = stats();
check('stats count the new jobs', s.jobsTotal >= 2, JSON.stringify(s));

console.log('\ntranscript conversion for chat providers');
const chat = toChatMessages([
  { role: 'developer', content: 'caller is on +15550000000' },
  { role: 'user', content: 'my sink is leaking' },
  { role: 'assistant', content: 'Let me check the board.' },
  {
    type: 'function_call',
    call_id: 'c1',
    name: 'find_appointments',
    arguments: '{"trade":"plumbing"}',
    extra_content: { google: { thought_signature: 'sig-abc' } },
  },
  { type: 'function_call_output', call_id: 'c1', output: '{"choices":[]}' },
  { role: 'assistant', content: 'Booked.' },
]) as any[];
check('developer context becomes a system message', chat[0]?.role === 'system');
check('assistant text and tool call share one message', chat[2]?.role === 'assistant' && chat[2]?.content === 'Let me check the board.' && chat[2]?.tool_calls?.[0]?.function?.name === 'find_appointments');
check('Gemini thought_signature is preserved on the tool call', chat[2]?.tool_calls?.[0]?.extra_content?.google?.thought_signature === 'sig-abc');
check('tool result becomes a tool message', chat[3]?.role === 'tool' && chat[3]?.tool_call_id === 'c1');
check('no duplicate assistant message after a tool call', chat.length === 5, JSON.stringify(chat.length));
check('final assistant text survives', chat[4]?.content === 'Booked.');

const parallel = toChatMessages([
  { type: 'function_call', call_id: 'p1', name: 'get_service_pricing', arguments: '{}', extra_content: { google: { thought_signature: 's1' } } },
  { type: 'function_call', call_id: 'p2', name: 'find_appointments', arguments: '{}' },
  { type: 'function_call_output', call_id: 'p1', output: '{}' },
  { type: 'function_call_output', call_id: 'p2', output: '{}' },
]) as any[];
check('parallel tool calls share one assistant message', parallel[0]?.tool_calls?.length === 2 && parallel[0]?.tool_calls?.[0]?.function?.name === 'get_service_pricing');
check('signature stays on the first call only', parallel[0]?.tool_calls?.[0]?.extra_content?.google?.thought_signature === 's1' && parallel[0]?.tool_calls?.[1]?.extra_content === undefined);
check('parallel tool results follow as separate tool messages', parallel.length === 3 && parallel[1]?.tool_call_id === 'p1' && parallel[2]?.tool_call_id === 'p2');

console.log('\nchat request keeps one system message (Gemini drops the first otherwise)');
const chatRequest = toChatRequestMessages('MAIN DISPATCHER PROMPT', [
  { role: 'developer', content: 'CALLER CONTEXT: +15550100000' },
  { role: 'assistant', content: 'Thanks for calling Northline.' },
  { role: 'user', content: 'my sink is leaking' },
]) as any[];
check('exactly one system message is sent', chatRequest.filter((m) => m.role === 'system').length === 1 && chatRequest[0]?.role === 'system');
check('main prompt and caller context are merged into it', String(chatRequest[0]?.content).includes('MAIN DISPATCHER PROMPT') && String(chatRequest[0]?.content).includes('CALLER CONTEXT: +15550100000'));
check('prior greeting and caller turn follow in order', chatRequest.length === 3 && chatRequest[1]?.role === 'assistant' && chatRequest[2]?.role === 'user');

console.log('\nlife-safety detection');
for (const line of [
  'I smell gas in the kitchen',
  "there's a gas smell in my basement",
  'I think I have a gas leak',
  'it smells like rotten eggs in here',
  'my outlet is on fire',
  "there's smoke coming out of the panel",
  "No, it's bad, I smell gas",
  'my carbon monoxide alarm is going off',
]) check(`hazard: "${line}"`, detectHazard(line) !== null);
for (const line of [
  "I don't smell gas, there's just no hot water",
  'no gas smell or anything',
  "there's no smoke, it just tripped",
  'my gas water heater is leaking water',
  'can you replace my smoke detector',
  'the carbon monoxide detector is chirping, it needs a battery',
  'my gas bill is too high',
]) check(`not a hazard: "${line}"`, detectHazard(line) === null, String(detectHazard(line)));

console.log('\nbooking guards (what the model cannot talk its way past)');
const ctx: ToolContext = { callSid: 'CAselftest', fromNumber: '+15550199996', bookedJobId: null, bookings: 0, resends: 0 };
const request = {
  caller_name: 'Guard Caller', caller_phone: '', address: '5 Test Lane', trade: 'plumbing',
  urgency: 'routine', issue_summary: 'slow drain', slot_id: null as number | null,
};
const attempt = async (overrides: Partial<typeof request>) =>
  (await runTool('book_appointment', { ...request, ...overrides }, ctx)).output as Record<string, unknown>;
check('routine job without a window is refused', (await attempt({})).booked === false);
check('missing name is refused', (await attempt({ urgency: 'emergency', caller_name: 'Unknown' })).booked === false);
check('missing address is refused', (await attempt({ urgency: 'emergency', address: '' })).booked === false);
const hvacSlot = findSlots('hvac', 'routine', null)[0]!;
check("another trade's window is refused", (await attempt({ slot_id: hvacSlot.slot_id })).booked === false);
check('refused window stays open', findSlots('hvac', 'routine', null)[0]?.slot_id === hvacSlot.slot_id);
const first = await attempt({ urgency: 'emergency' });
check('complete emergency books', first.booked === true, JSON.stringify(first));
const again = await attempt({ urgency: 'emergency' });
check('same visit is not booked twice on one call', again.booked === false && again.job_id === first.job_id);

await attempt({ urgency: 'emergency', address: '6 Test Lane' });
await attempt({ urgency: 'emergency', address: '7 Test Lane' });
check('one call cannot flood the board', (await attempt({ urgency: 'emergency', address: '8 Test Lane' })).booked === false);

check('console never calls a refused booking booked', !/^booked/.test(summariseToolCall('book_appointment', request, { booked: false, error: 'Details missing.' })) && /^booked/.test(summariseToolCall('book_appointment', request, { booked: true })));

console.log('\npublic console privacy');
const exposed = JSON.stringify(recentJobs(100).map(publicJob));
check('job list has no phone, address or issue', !/555019999|Test Lane|dripping tap|caller_phone|address|issue/.test(exposed));
check('phone numbers are masked', maskPhone('+15550199999') === '•••9999' && maskPhone('') === '');
check('live call event hides the number', !JSON.stringify(publicEvent({ kind: 'call.started', callSid: 'x', from: '+15550199999', at: '' })).includes('5550199'));
check('withheld number matches no jobs', jobsByPhone('').length === 0);

console.log('\naddress read-back');
check('unheard address is caught', !addressWasReadBack('16 Arwen Drive', ['May I have your name, please?', 'Which street?']));
check('spoken address passes', addressWasReadBack('16 Arwen Drive', ['I have you at sixteen Arwen Drive. Is that right?']));

console.log('\nboard over time');
const later = new Date();
later.setDate(later.getDate() + 30);
check('board refills on a long-running server', findSlots('plumbing', 'routine', null, later).length > 0);
const lateDay = new Date(later);
lateDay.setHours(17, 0, 0, 0);
const lateIso = `${lateDay.getFullYear()}-${String(lateDay.getMonth() + 1).padStart(2, '0')}-${String(lateDay.getDate()).padStart(2, '0')}`;
check('past windows are not offered', findSlots('plumbing', 'routine', lateIso, lateDay).length === 0);

console.log('\nmodel fallback');
{
  const asked: string[] = [];
  let primaryUp = false;
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      const { model } = JSON.parse(body) as { model: string };
      asked.push(model);
      if (model === 'primary' && !primaryUp) {
        res.writeHead(429, { 'content-type': 'application/json' }).end('{"error":{"message":"quota"}}');
        return;
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(`data: ${JSON.stringify({ choices: [{ delta: { content: model } }] })}\n\ndata: [DONE]\n\n`);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const agent = new Agent({
    provider: 'compatible', apiKey: 'test', mock: false, model: 'primary', fallbackModels: ['backup'],
    baseURL: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
  });
  const turn = async () => {
    let text = '';
    await agent.runTurn([{ role: 'user', content: 'hi' }], 'x', {
      onToken: (token) => { text += token; },
      onTool: async () => ({ output: {} }),
      signal: new AbortController().signal,
    });
    return text;
  };
  check('rate-limited model falls back at once', (await turn()) === 'backup' && asked.join() === 'primary,backup', asked.join());
  check('cooling-down model is skipped', (await turn()) === 'backup' && asked.length === 3, asked.join());
  primaryUp = true;
  const realNow = Date.now;
  Date.now = () => realNow() + 61_000;
  check('preferred model returns after the cooldown', (await turn()) === 'primary', asked.join());
  Date.now = realNow;
  server.close();
}

console.log(failures === 0 ? '\nall checks passed\n' : `\n${failures} check(s) failed\n`);
process.exit(failures === 0 ? 0 : 1);
