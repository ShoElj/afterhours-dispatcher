/**
 * Dispatch-board self test. No network, no Twilio, no LLM.
 *   npx tsx scripts/selftest.ts
 */
import {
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
import { toChatMessages, toChatRequestMessages } from '../src/agent.js';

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
const request = toChatRequestMessages('MAIN DISPATCHER PROMPT', [
  { role: 'developer', content: 'CALLER CONTEXT: +15550100000' },
  { role: 'assistant', content: 'Thanks for calling Northline.' },
  { role: 'user', content: 'my sink is leaking' },
]) as any[];
check('exactly one system message is sent', request.filter((m) => m.role === 'system').length === 1 && request[0]?.role === 'system');
check('main prompt and caller context are merged into it', String(request[0]?.content).includes('MAIN DISPATCHER PROMPT') && String(request[0]?.content).includes('CALLER CONTEXT: +15550100000'));
check('prior greeting and caller turn follow in order', request.length === 3 && request[1]?.role === 'assistant' && request[2]?.role === 'user');

console.log(failures === 0 ? '\nall checks passed\n' : `\n${failures} check(s) failed\n`);
process.exit(failures === 0 ? 0 : 1);
