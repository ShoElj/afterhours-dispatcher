import 'dotenv/config';

function num(value: string | undefined, fallback: number): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function bool(value: string | undefined, fallback: boolean): boolean {
  if (value === undefined || value === '') return fallback;
  return value === '1' || value.toLowerCase() === 'true';
}

function optionalInt(value: string | undefined): number | null {
  if (value === undefined || value.trim() === '') return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function trimSlash(value: string): string {
  return value.replace(/\/+$/, '');
}

function list(value: string | undefined, fallback: string): string[] {
  return (value || fallback)
    .split(',')
    .map((m) => m.trim())
    .filter(Boolean);
}

const publicUrl = trimSlash(process.env.PUBLIC_URL ?? '');

/* ------------------------------------------------------------------ *
 * LLM provider selection
 *
 *   LLM_PROVIDER=openai      → OpenAI Responses API (default if OPENAI_API_KEY)
 *   LLM_PROVIDER=gemini      → Gemini via its OpenAI-compatible endpoint
 *   LLM_PROVIDER=compatible  → any OpenAI-compatible Chat Completions API
 *   LLM_PROVIDER=mock        → scripted brain, no network
 *
 * Without an explicit LLM_PROVIDER: OpenAI key wins, then Gemini, else mock.
 * ------------------------------------------------------------------ */

const GEMINI_BASE_URL =
  'https://generativelanguage.googleapis.com/v1beta/openai/';

type Provider = 'openai' | 'gemini' | 'compatible' | 'mock';

const openaiKey = process.env.OPENAI_API_KEY ?? '';
const geminiKey = process.env.GEMINI_API_KEY ?? '';

function resolveLlm(): {
  provider: Provider;
  apiKey: string;
  baseURL: string | null;
  model: string;
  fallbackModels: string[];
  /** Gemini only: 0 disables "thinking" so voice replies start quickly. */
  thinkingBudget: number | null;
} {
  const requested = (process.env.LLM_PROVIDER ?? '').toLowerCase().trim();
  const provider = (
    requested ||
    (openaiKey ? 'openai' : geminiKey ? 'gemini' : 'mock')
  ) as Provider;

  switch (provider) {
    case 'openai':
      return {
        provider,
        apiKey: openaiKey,
        baseURL: null,
        model: process.env.OPENAI_MODEL || 'gpt-5.4-mini',
        fallbackModels: list(process.env.OPENAI_FALLBACK_MODELS, 'gpt-4o-mini,gpt-4.1-mini'),
        thinkingBudget: null,
      };
    case 'gemini':
      return {
        provider,
        apiKey: geminiKey,
        baseURL: process.env.GEMINI_BASE_URL || GEMINI_BASE_URL,
        // Measured on a live call: 3.5-flash-lite answered in ~1–3s per turn
        // vs 5s+ for 2.5-flash (its hidden thinking pass is the difference).
        model: process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite',
        fallbackModels: list(process.env.GEMINI_FALLBACK_MODELS, 'gemini-3.1-flash-lite,gemini-2.5-flash'),
        // Latency on a phone call matters more than deep reasoning. Gemini
        // "thinking" added 4–5s to every turn on 2.5 Flash; budget 0 removes
        // most of that wait (3.5 Flash Lite rejects the field, so it is omitted).
        thinkingBudget: optionalInt(process.env.GEMINI_THINKING_BUDGET) ?? 0,
      };
    case 'compatible':
      return {
        provider,
        apiKey: process.env.LLM_API_KEY ?? '',
        baseURL: process.env.LLM_BASE_URL || null,
        model: process.env.LLM_MODEL || '',
        fallbackModels: list(process.env.LLM_FALLBACK_MODELS, ''),
        thinkingBudget: null,
      };
    default:
      return { provider: 'mock', apiKey: '', baseURL: null, model: 'mock', fallbackModels: [], thinkingBudget: null };
  }
}

const llm = resolveLlm();

export const config = {
  port: num(process.env.PORT, 8080),

  /** Public origin Twilio reaches, e.g. https://afterhours.up.railway.app */
  publicUrl,

  business: {
    name: process.env.BUSINESS_NAME || 'Northline Home Services',
    agentName: process.env.AGENT_NAME || 'Dana',
    onCallPhone: process.env.ONCALL_PHONE || '',
  },

  llm,

  /** The scripted brain: explicit MOCK_LLM=1, or simply no provider key. */
  mockLlm: bool(process.env.MOCK_LLM, false) || llm.provider === 'mock',

  twilio: {
    accountSid: process.env.TWILIO_ACCOUNT_SID ?? '',
    authToken: process.env.TWILIO_AUTH_TOKEN ?? '',
    fromNumber: process.env.TWILIO_PHONE_NUMBER ?? '',
  },

  validateSignature: bool(process.env.VALIDATE_SIGNATURE, true),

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

export const llmLabel = (): string => {
  if (config.mockLlm) return 'MOCK (scripted, no API calls)';
  const base = config.llm.baseURL ? ` @ ${config.llm.baseURL}` : '';
  return `${config.llm.model} via ${config.llm.provider}${base}`;
};
