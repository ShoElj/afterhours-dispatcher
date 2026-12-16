import 'dotenv/config';

function num(value: string | undefined, fallback: number): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function bool(value: string | undefined, fallback: boolean): boolean {
  if (value === undefined || value === '') return fallback;
  return value === '1' || value.toLowerCase() === 'true';
}

function trimSlash(value: string): string {
  return value.replace(/\/+$/, '');
}

const publicUrl = trimSlash(process.env.PUBLIC_URL ?? '');

export const config = {
  port: num(process.env.PORT, 8080),

  /** Public origin Twilio reaches, e.g. https://afterhours.up.railway.app */
  publicUrl,

  business: {
    name: process.env.BUSINESS_NAME || 'Northline Home Services',
    agentName: process.env.AGENT_NAME || 'Dana',
    onCallPhone: process.env.ONCALL_PHONE || '',
  },

  openai: {
    apiKey: process.env.OPENAI_API_KEY ?? '',
    model: process.env.OPENAI_MODEL || 'gpt-5.4-mini',
    fallbackModels: (process.env.OPENAI_FALLBACK_MODELS || 'gpt-4o-mini,gpt-4.1-mini')
      .split(',')
      .map((m) => m.trim())
      .filter(Boolean),
  },

  twilio: {
    accountSid: process.env.TWILIO_ACCOUNT_SID ?? '',
    authToken: process.env.TWILIO_AUTH_TOKEN ?? '',
    fromNumber: process.env.TWILIO_PHONE_NUMBER ?? '',
  },

  validateSignature: bool(process.env.VALIDATE_SIGNATURE, true),

  /** The scripted brain. Auto-enabled when there is no API key so the
   *  WebSocket plumbing can be exercised without spending anything. */
  mockLlm: bool(process.env.MOCK_LLM, false) || !process.env.OPENAI_API_KEY,

  dbPath: process.env.DB_PATH || 'data/afterhours.db',

  silencePromptMs: num(process.env.SILENCE_PROMPT_MS, 12_000),
} as const;

/** wss://host/ws — derived from PUBLIC_URL, falling back to localhost. */
export const wsUrl = (() => {
  const origin = config.publicUrl || `http://localhost:${config.port}`;
  return `${origin.replace(/^http/, 'ws')}/ws`;
})();

export const twilioConfigured = Boolean(
  config.twilio.accountSid && config.twilio.authToken && config.twilio.fromNumber,
);
