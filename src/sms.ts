import twilio from 'twilio';
import { config, twilioConfigured } from './config.js';

let client: ReturnType<typeof twilio> | null = null;
if (twilioConfigured) {
  client = twilio(config.twilio.accountSid, config.twilio.authToken);
}

export type SmsResult = {
  sent: boolean;
  /** True when the message was only logged because Twilio creds are absent. */
  simulated: boolean;
  detail: string;
};

/** Text the caller their job details. Failure is not fatal to the call —
 *  the agent is told it failed and offers to read the details out loud. */
export async function sendJobConfirmation(
  to: string,
  jobId: string,
  body: string,
): Promise<SmsResult> {
  if (!client) {
    console.log(`[sms] simulated -> ${to}: ${body}`);
    return { sent: false, simulated: true, detail: 'SMS is not configured on this server.' };
  }

  try {
    const message = await client.messages.create({
      to,
      from: config.twilio.fromNumber,
      body,
    });
    console.log(`[sms] sent ${message.sid} to ${to} (job ${jobId})`);
    return { sent: true, simulated: false, detail: `Sent to ${to}.` };
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    console.error('[sms] failed', detail);
    return { sent: false, simulated: false, detail };
  }
}
