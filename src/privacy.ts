import type { DashboardJob } from './db.js';
import type { DispatcherEvent } from './events.js';

/* The console has no login, so everything it serves is public. */

/** "+15550100000" → "•••0000". */
export function maskPhone(phone: string): string {
  const digits = phone.replace(/\D/g, '');
  return digits.length >= 7 ? `•••${digits.slice(-4)}` : digits ? '•••' : '';
}

/** An allowlist, so a column added to jobs later stays private by default. */
export function publicJob(job: DashboardJob) {
  return {
    id: job.id,
    caller_name: job.caller_name,
    trade: job.trade,
    urgency: job.urgency,
    value_usd: job.value_usd,
    status: job.status,
    created_at: job.created_at,
    tech_name: job.tech_name,
    when_human: job.when_human,
  };
}

export function publicEvent(event: DispatcherEvent): DispatcherEvent {
  return event.kind === 'call.started' ? { ...event, from: maskPhone(event.from) } : event;
}
