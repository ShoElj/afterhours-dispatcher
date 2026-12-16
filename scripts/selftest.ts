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

console.log(failures === 0 ? '\nall checks passed\n' : `\n${failures} check(s) failed\n`);
process.exit(failures === 0 ? 0 : 1);
