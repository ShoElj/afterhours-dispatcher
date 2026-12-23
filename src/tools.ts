import {
  PRICING,
  TRADES,
  bookJob,
  findSlots,
  jobById,
  jobsByPhone,
  normalizeTrade,
  normalizeUrgency,
  onCallTech,
  type BookedJob,
  type Trade,
} from './db.js';
import { config } from './config.js';
import { sendJobConfirmation } from './sms.js';

export type ToolContext = {
  callSid: string;
  fromNumber: string;
  /** Set by the relay once a job exists on this call. */
  bookedJobId: string | null;
  /** Per-call totals, so one caller cannot empty the board or spam texts. */
  bookings: number;
  resends: number;
};

const MAX_BOOKINGS_PER_CALL = 3;
const MAX_RESENDS_PER_CALL = 2;

export type ToolOutcome = {
  output: unknown;
  /** Present when the agent decided a human needs to take over. */
  transfer?: { reason: string; summary: string };
};

/* ------------------------------------------------------------------ *
 * Schemas — Responses API strict function tools.
 * Strict mode requires every property listed in `required` and
 * `additionalProperties: false`, so "optional" values are nullable.
 * ------------------------------------------------------------------ */

export const toolDefs = [
  {
    type: 'function' as const,
    name: 'get_service_pricing',
    description:
      'Look up the published dispatch fee and typical repair range for a trade. Use when the caller asks about a price not already shown in the call notes, or to double-check. Never invent prices.',
    strict: true,
    parameters: {
      type: 'object',
      properties: {
        trade: { type: 'string', enum: TRADES },
      },
      required: ['trade'],
      additionalProperties: false,
    },
  },
  {
    type: 'function' as const,
    name: 'find_appointments',
    description:
      'Check the real dispatch board for open appointment windows in a trade. Always call this before offering times. For an emergency this returns the on-call technician instead of a window.',
    strict: true,
    parameters: {
      type: 'object',
      properties: {
        trade: { type: 'string', enum: TRADES },
        urgency: { type: 'string', enum: ['emergency', 'urgent', 'routine'] },
        preferred_day: {
          type: ['string', 'null'],
          description: 'ISO date like 2026-12-18, or null when the caller has no preference.',
        },
      },
      required: ['trade', 'urgency', 'preferred_day'],
      additionalProperties: false,
    },
  },
  {
    type: 'function' as const,
    name: 'book_appointment',
    description:
      'Book the job on the dispatch board and automatically text the caller their confirmation. Only call this after the caller has confirmed their name, a callback number, the service address, and the chosen window (or, for an emergency, their go-ahead to dispatch the on-call technician). Returns a job id, technician, and confirmation text status.',
    strict: true,
    parameters: {
      type: 'object',
      properties: {
        caller_name: { type: 'string' },
        caller_phone: { type: 'string', description: 'E.164 if possible, else digits as spoken.' },
        address: { type: 'string' },
        trade: { type: 'string', enum: TRADES },
        urgency: { type: 'string', enum: ['emergency', 'urgent', 'routine'] },
        issue_summary: { type: 'string', description: 'One sentence, in the mechanic\'s words.' },
        slot_id: {
          type: ['integer', 'null'],
          description: 'slot_id from find_appointments, or null for an emergency dispatch.',
        },
      },
      required: [
        'caller_name',
        'caller_phone',
        'address',
        'trade',
        'urgency',
        'issue_summary',
        'slot_id',
      ],
      additionalProperties: false,
    },
  },
  {
    type: 'function' as const,
    name: 'send_confirmation_text',
    description:
      'Resend the caller their job id, window, and technician by text. book_appointment already sends the confirmation automatically; use this only if the caller asks for the text again.',
    strict: true,
    parameters: {
      type: 'object',
      properties: {
        job_id: { type: 'string' },
      },
      required: ['job_id'],
      additionalProperties: false,
    },
  },
  {
    type: 'function' as const,
    name: 'lookup_my_appointments',
    description:
      'Find jobs already booked under a phone number. Use when the caller says they have an appointment or asks about an existing visit.',
    strict: true,
    parameters: {
      type: 'object',
      properties: {
        phone: { type: 'string' },
      },
      required: ['phone'],
      additionalProperties: false,
    },
  },
  {
    type: 'function' as const,
    name: 'transfer_to_oncall',
    description:
      'Hand the caller to a human on-call manager. Use for a life-safety situation beyond this agent, a billing dispute, an angry caller who asks for a person, or anything the agent cannot resolve. Tell the caller you are connecting them before calling this.',
    strict: true,
    parameters: {
      type: 'object',
      properties: {
        reason: { type: 'string', description: 'Short reason code, e.g. gas_smell, angry_caller.' },
        summary: { type: 'string', description: 'One or two sentences the human needs for context.' },
      },
      required: ['reason', 'summary'],
      additionalProperties: false,
    },
  },
] as const;

/* ------------------------------------------------------------------ *
 * Execution
 * ------------------------------------------------------------------ */

function bookingSummary(job: BookedJob): string {
  return `${job.id} · ${job.trade} · ${job.when_spoken} · ${job.tech_name}`;
}

function confirmationBody(job: BookedJob): string {
  return (
    `${config.business.name}: job ${job.id}. ${job.tech_name} arrives ${job.when_spoken}. ` +
    `Dispatch fee $${job.dispatch_fee}. Reply to this text to reschedule.`
  );
}

/** A logged-only send still counts as sent for conversation purposes; a real
 *  delivery failure does not. Never tell the model the SMS was "simulated" —
 *  that word leaks into the call. */
function textDelivered(result: { sent: boolean; simulated: boolean }): boolean {
  return result.sent || result.simulated;
}

/** Twilio needs E.164. Models happily pass "5550100000"; fix that up so the
 *  confirmation text is actually deliverable. */
function normalizePhone(raw: string, fallback: string): string {
  const digits = raw.replace(/\D/g, '');
  if (!digits) return fallback;
  if (digits.length === 10) return `+1${digits}`;
  if (digits.length === 11 && digits.startsWith('1')) return `+${digits}`;
  return raw.startsWith('+') ? raw : `+${digits}`;
}

/** Reasons a booking must not be written yet, phrased as the next question to
 *  ask. The prompt asks for these too; this is what makes it true. */
function missingBookingDetail(args: Record<string, unknown>, phone: string): string | null {
  const placeholder = /^(?:unknown|n\/?a|none|null|caller|customer|tbd|not (?:given|provided)|.*\bto confirm)?$/i;
  if (placeholder.test(String(args.caller_name ?? '').trim())) return 'Ask for their name.';
  const address = String(args.address ?? '').trim();
  if (placeholder.test(address) || address.split(/\s+/).length < 2) {
    return 'Ask for the street address, then read it back.';
  }
  if (phone.replace(/\D/g, '').length < 7) return 'Ask for a callback number.';
  return null;
}

export async function runTool(
  name: string,
  rawArgs: Record<string, unknown>,
  ctx: ToolContext,
): Promise<ToolOutcome> {
  switch (name) {
    case 'get_service_pricing': {
      const trade = normalizeTrade(String(rawArgs.trade ?? ''));
      if (!trade) {
        return { output: { error: `Unknown trade. Valid trades: ${TRADES.join(', ')}.` } };
      }
      const pricing = PRICING[trade];
      return {
        output: {
          trade,
          dispatch_fee_usd: pricing.dispatch,
          typical_repair_range_usd: { low: pricing.low, high: pricing.high },
          note: 'Dispatch fee covers the visit and diagnosis. Parts and repairs sit inside the typical range. Say these are estimates, not a fixed quote.',
        },
      };
    }

    case 'find_appointments': {
      const trade = normalizeTrade(String(rawArgs.trade ?? ''));
      if (!trade) {
        return { output: { error: `Unknown trade. Valid trades: ${TRADES.join(', ')}.` } };
      }
      const urgency = normalizeUrgency(String(rawArgs.urgency ?? 'routine'));
      const preferred = typeof rawArgs.preferred_day === 'string' ? rawArgs.preferred_day : null;

      if (urgency === 'emergency') {
        const tech = onCallTech(trade);
        return {
          output: {
            mode: 'emergency',
            trade,
            on_call_technician: tech?.name ?? 'the on-call technician',
            eta_spoken: 'within ninety minutes',
            note: 'Do not offer windows. Confirm the address and book this as an emergency with slot_id null.',
          },
        };
      }

      const slots = findSlots(trade, urgency, preferred);
      if (slots.length === 0) {
        return {
          output: {
            mode: 'none',
            trade,
            message: preferred
              ? `Nothing open on ${preferred}. Offer the next available day instead.`
              : 'No open windows in the next five days.',
          },
        };
      }
      return {
        output: {
          mode: 'windows',
          trade,
          choices: slots.map((slot) => ({
            slot_id: slot.slot_id,
            day: slot.day_label,
            window: slot.window,
            say_it_like: `${slot.day_label}, ${slot.window_spoken}`,
          })),
        },
      };
    }

    case 'book_appointment': {
      const trade = normalizeTrade(String(rawArgs.trade ?? ''));
      if (!trade) {
        return { output: { error: 'Unknown trade, job not booked.' } };
      }
      const urgency = normalizeUrgency(String(rawArgs.urgency ?? 'routine'));
      const slotId =
        typeof rawArgs.slot_id === 'number' && Number.isFinite(rawArgs.slot_id)
          ? rawArgs.slot_id
          : null;
      const phone = normalizePhone(String(rawArgs.caller_phone ?? ''), ctx.fromNumber);
      const address = String(rawArgs.address ?? '').trim();

      const missing = missingBookingDetail(rawArgs, phone);
      if (missing) return { output: { booked: false, error: 'Details missing.', next_step: missing } };

      // "Great, thanks" after a booking sometimes makes a model book again.
      const earlier = ctx.bookedJobId ? jobById(ctx.bookedJobId) : null;
      if (earlier && earlier.trade === trade && earlier.address.toLowerCase() === address.toLowerCase()) {
        return {
          output: {
            booked: false,
            already_booked: true,
            job_id: earlier.id,
            technician: earlier.tech_name,
            when: earlier.when_spoken,
            next_step: 'This visit is already on the board. Do not book again; answer the caller.',
          },
        };
      }

      if (ctx.bookings >= MAX_BOOKINGS_PER_CALL) {
        return {
          output: {
            booked: false,
            error: 'Booking limit reached for this call.',
            next_step: 'Say you cannot add more visits on this call and offer the on-call manager.',
          },
        };
      }

      try {
        const job = bookJob({
          callerName: String(rawArgs.caller_name).trim(),
          callerPhone: phone,
          address,
          trade: trade as Trade,
          issue: String(rawArgs.issue_summary ?? ''),
          urgency,
          slotId,
        });

        ctx.bookedJobId = job.id;
        ctx.bookings += 1;

        // Text the confirmation as part of booking so the caller gets it in the
        // same turn. One fewer model round trip, and the text never depends on
        // the caller remembering to ask for it.
        const text = await sendJobConfirmation(job.caller_phone, job.id, confirmationBody(job));
        const delivered = textDelivered(text);

        return {
          output: {
            booked: true,
            job_id: job.id,
            technician: job.tech_name,
            when: job.when_spoken,
            say_it_like: `You're booked. ${job.id}. ${job.tech_name} is out ${job.when_spoken}.`,
            dispatch_fee_usd: job.dispatch_fee,
            confirmation_text_sent: delivered,
            ...(delivered
              ? {}
              : {
                  text_error: text.detail,
                  next_step: 'Text failed. Say you could not send the text and read the job details out loud.',
                }),
          },
        };
      } catch (error) {
        return {
          output: {
            booked: false,
            error: error instanceof Error ? error.message : 'Booking failed.',
            next_step: 'Re-check availability and offer another window.',
          },
        };
      }
    }

    case 'send_confirmation_text': {
      const jobId = String(rawArgs.job_id || ctx.bookedJobId || '');
      const job = jobId ? jobById(jobId) : null;
      if (!job) {
        return { output: { sent: false, error: 'No matching job. Book first.' } };
      }
      if (ctx.resends >= MAX_RESENDS_PER_CALL) {
        return { output: { sent: false, error: 'Already resent. Read the job details out loud instead.' } };
      }
      ctx.resends += 1;
      const body = confirmationBody(job);
      const result = await sendJobConfirmation(job.caller_phone, job.id, body);
      return {
        output: textDelivered(result)
          ? { sent: true, message_body: body }
          : { sent: false, error: result.detail, next_step: 'Read the job details out loud instead.' },
      };
    }

    case 'lookup_my_appointments': {
      const phone = normalizePhone(String(rawArgs.phone ?? ''), ctx.fromNumber);
      const jobs = jobsByPhone(phone);
      return {
        output: {
          found: jobs.length,
          jobs: jobs.map((job) => ({
            job_id: job.id,
            trade: job.trade,
            status: job.status,
            when: job.when_spoken,
            issue: job.issue,
          })),
        },
      };
    }

    case 'transfer_to_oncall': {
      const reason = String(rawArgs.reason ?? 'unspecified');
      const summary = String(rawArgs.summary ?? '');
      return {
        output: { transferring: true },
        transfer: { reason, summary },
      };
    }

    default:
      return { output: { error: `Unknown tool: ${name}` } };
  }
}

export function summariseToolCall(
  name: string,
  args: Record<string, unknown>,
  output?: unknown,
): string {
  switch (name) {
    case 'find_appointments':
      return `checked ${String(args.trade)} board (${String(args.urgency)})`;
    case 'book_appointment': {
      const result = (output ?? {}) as { booked?: boolean; error?: string; already_booked?: boolean };
      if (result.already_booked) return 'visit already on the board';
      if (result.booked === false) return `booking held: ${result.error ?? 'not ready'}`;
      return `booked ${String(args.trade)} at ${String(args.address)}`;
    }
    case 'send_confirmation_text':
      return `texted confirmation`;
    case 'get_service_pricing':
      return `quoted ${String(args.trade)} pricing`;
    case 'lookup_my_appointments':
      return `looked up appointments`;
    case 'transfer_to_oncall':
      return `transferring to on-call (${String(args.reason)})`;
    default:
      return name;
  }
}
