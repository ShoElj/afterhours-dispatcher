import OpenAI from 'openai';
import { toolDefs } from './tools.js';

/** Thrown when a tool ends the call (human handoff) so the turn stops cleanly. */
export class TurnEnded extends Error {
  constructor() {
    super('turn ended by tool');
  }
}

export type ToolInvocation = {
  name: string;
  args: Record<string, unknown>;
};

export type TurnDeps = {
  onToken: (text: string) => void;
  onTool: (call: ToolInvocation) => Promise<{ stop?: boolean; output: unknown }>;
  signal: AbortSignal;
};

type Item = Record<string, unknown>;
type ChatMessage = Record<string, unknown>;

const MAX_TOOL_STEPS = 4;

/** How long a rate-limited or overloaded model is skipped before retrying it. */
const MODEL_COOLDOWN_MS = 60_000;
/** A caller will not wait longer than this for a provider to start answering. */
const MODEL_TIMEOUT_MS = 12_000;

type ModelCall = {
  call_id: string;
  name: string;
  arguments: string;
  /** Gemini thinking models attach a thought_signature here; it must be
   *  echoed back on the next request or the follow-up call is rejected. */
  extra_content?: Record<string, unknown>;
};

/**
 * The relay keeps one provider-neutral transcript: assistant text plus
 * `function_call` / `function_call_output` items. `openai` sends it to the
 * Responses API as-is; `chat` converts it to Chat Completions messages.
 */
export class Agent {
  private client: OpenAI | null;
  private modelIndex = 0;
  /** Model index → time it may be tried again (Infinity for a 404). */
  private readonly blockedUntil = new Map<number, number>();
  private readonly models: string[];
  private readonly provider: 'openai' | 'chat' | 'mock';
  private readonly thinkingBudget: number | null;

  constructor(
    private readonly opts: {
      provider: 'openai' | 'gemini' | 'compatible' | 'mock';
      apiKey: string;
      baseURL: string | null;
      model: string;
      fallbackModels: string[];
      mock: boolean;
      /** Gemini only: thinking budget (0 = off). Null leaves the model default. */
      thinkingBudget?: number | null;
    },
  ) {
    this.models = [opts.model, ...opts.fallbackModels].filter(Boolean);
    this.thinkingBudget = opts.thinkingBudget ?? null;

    if (opts.mock || opts.provider === 'mock') {
      this.provider = 'mock';
      this.client = null;
    } else if (opts.provider === 'openai') {
      this.provider = 'openai';
      this.client = new OpenAI({ apiKey: opts.apiKey, ...this.clientLimits() });
    } else {
      this.provider = 'chat';
      this.client = new OpenAI({
        apiKey: opts.apiKey,
        ...this.clientLimits(),
        ...(opts.baseURL ? { baseURL: opts.baseURL } : {}),
      });
    }
  }

  /** With a fallback available, switching model beats the SDK's own backoff,
   *  which would leave the caller in silence while it retries a 429. */
  private clientLimits(): { maxRetries: number; timeout: number } {
    return { maxRetries: this.models.length > 1 ? 0 : 1, timeout: MODEL_TIMEOUT_MS };
  }

  /** Models to try this step, preferred first. If all are cooling down, try
   *  them anyway: a likely failure is better than a certain one. */
  private candidates(): number[] {
    const all = this.models.map((_, index) => index);
    const ready = all.filter((index) => (this.blockedUntil.get(index) ?? 0) <= Date.now());
    return ready.length > 0 ? ready : all;
  }

  get activeModel(): string {
    return this.provider === 'mock' ? 'mock' : (this.models[this.modelIndex] ?? 'unknown');
  }

  async runTurn(conversation: Item[], instructions: string, deps: TurnDeps): Promise<void> {
    try {
      if (this.provider === 'mock') return await this.runMockTurn(conversation, deps);
      if (this.provider === 'openai') return await this.runOpenAiTurn(conversation, instructions, deps);
      return await this.runChatTurn(conversation, instructions, deps);
    } catch (error) {
      if (error instanceof TurnEnded) return;
      throw error;
    }
  }

  /* ---------------------------------------------------------------- *
   * OpenAI Responses API: streaming tokens + function_call items.
   * ---------------------------------------------------------------- */

  private async runOpenAiTurn(
    conversation: Item[],
    instructions: string,
    deps: TurnDeps,
  ): Promise<void> {
    for (let step = 0; step < MAX_TOOL_STEPS; step += 1) {
      if (deps.signal.aborted) return;

      const stream = await this.createResponsesStream(conversation, instructions, deps.signal);
      if (!stream) return;

      let spoken = '';
      const calls: ModelCall[] = [];

      for await (const event of stream as AsyncIterable<Record<string, any>>) {
        if (deps.signal.aborted) return;

        if (event.type === 'response.output_text.delta' && typeof event.delta === 'string') {
          spoken += event.delta;
          deps.onToken(event.delta);
        }

        if (event.type === 'response.output_item.done' && event.item?.type === 'function_call') {
          calls.push({
            call_id: String(event.item.call_id),
            name: String(event.item.name),
            arguments: String(event.item.arguments ?? '{}'),
          });
        }

        if (event.type === 'error') {
          throw new Error(String(event.message ?? 'model error'));
        }
      }

      if (spoken.trim()) conversation.push({ role: 'assistant', content: spoken });
      if (calls.length === 0) return;
      if (await this.runCalls(calls, conversation, deps)) throw new TurnEnded();
    }

    console.warn('[agent] hit max tool steps, ending turn');
  }

  /** Tries each configured model in order, skipping any still cooling down. */
  private async createResponsesStream(
    conversation: Item[],
    instructions: string,
    signal: AbortSignal,
  ): Promise<AsyncIterable<unknown> | null> {
    const candidates = this.candidates();
    for (const [position, attempt] of candidates.entries()) {
      const model = this.models[attempt]!;
      try {
        const stream = await this.client!.responses.create(
          {
            model,
            instructions,
            input: conversation as never,
            tools: toolDefs as never,
            stream: true,
          },
          { signal },
        );
        this.modelIndex = attempt;
        return stream as unknown as AsyncIterable<unknown>;
      } catch (error) {
        if (!this.shouldRotate(error, attempt, candidates[position + 1])) throw error;
      }
    }
    return null;
  }

  /* ---------------------------------------------------------------- *
   * Chat Completions: Gemini's OpenAI-compatible endpoint and any
   * other OpenAI-compatible provider. Same tool loop, different wire.
   * ---------------------------------------------------------------- */

  private async runChatTurn(
    conversation: Item[],
    instructions: string,
    deps: TurnDeps,
  ): Promise<void> {
    for (let step = 0; step < MAX_TOOL_STEPS; step += 1) {
      if (deps.signal.aborted) return;

      const stepStart = Date.now();
      const stream = await this.createChatStream(conversation, instructions, deps.signal);
      if (!stream) return;

      let spoken = '';
      const partial = new Map<number, ModelCall>();
      let implicitIndex = -1;

      // OpenAI streams indexed fragments; Gemini's OpenAI-compatible endpoint
      // omits `index` and sends each complete tool call as its own delta, with
      // several calls in one response. Resolve both shapes to distinct slots.
      const slotFor = (part: {
        index?: number;
        id?: string;
        function?: { name?: string };
      }): number => {
        if (typeof part.index === 'number') return part.index;
        if (part.id) {
          for (const [i, call] of partial) if (call.call_id === part.id) return i;
          return partial.size;
        }
        const current = implicitIndex >= 0 ? partial.get(implicitIndex) : undefined;
        if (current && !part.function?.name) return implicitIndex;
        if (current && !current.name) return implicitIndex;
        return partial.size;
      };

      for await (const raw of stream as AsyncIterable<Record<string, any>>) {
        if (deps.signal.aborted) return;

        // Check errors before the delta check: a mid-stream error frame has no
        // `choices`, and skipping it would end the turn with silence.
        if (raw.error) {
          throw new Error(String(raw.error.message ?? 'model error'));
        }

        const delta = raw.choices?.[0]?.delta as
          | {
              content?: string | null;
              tool_calls?: {
                index?: number;
                id?: string;
                extra_content?: Record<string, unknown>;
                function?: { name?: string; arguments?: string };
              }[];
            }
          | undefined;
        if (!delta) continue;

        if (typeof delta.content === 'string' && delta.content.length > 0) {
          spoken += delta.content;
          deps.onToken(delta.content);
        }

        if (Array.isArray(delta.tool_calls)) {
          for (const part of delta.tool_calls) {
            const index = slotFor(part);
            implicitIndex = index;
            const entry = partial.get(index) ?? { call_id: '', name: '', arguments: '' };
            if (part.id) entry.call_id = part.id;
            if (part.extra_content) entry.extra_content = part.extra_content;
            if (part.function?.name) entry.name += part.function.name;
            if (part.function?.arguments) entry.arguments += part.function.arguments;
            partial.set(index, entry);
          }
        }

      }

      if (spoken.trim()) conversation.push({ role: 'assistant', content: spoken });

      const calls = [...partial.entries()]
        .sort(([a], [b]) => a - b)
        .map(([index, call]) => ({
          ...call,
          call_id: call.call_id || `call_${step}_${index}_${Date.now()}`,
          arguments: call.arguments || '{}',
        }));

      if (process.env.DEBUG_LLM === '1') {
        const did = calls.map((call) => call.name).join(',') || (spoken.trim() ? 'text' : 'empty');
        console.log(`[llm] step ${step + 1} ${Date.now() - stepStart}ms -> ${did}`);
      }

      if (calls.length === 0) return;
      if (await this.runCalls(calls, conversation, deps)) throw new TurnEnded();
    }

    console.warn('[agent] hit max tool steps, ending turn');
  }

  private async createChatStream(
    conversation: Item[],
    instructions: string,
    signal: AbortSignal,
  ): Promise<AsyncIterable<unknown> | null> {
    const messages: ChatMessage[] = toChatRequestMessages(instructions, conversation);
    const tools = toolDefs.map((tool) => ({
      type: 'function' as const,
      function: {
        name: tool.name,
        description: tool.description,
        parameters: tool.parameters,
      },
    }));

    const candidates = this.candidates();
    for (const [position, attempt] of candidates.entries()) {
      const model = this.models[attempt]!;
      try {
        // Gemini's OpenAI-compatible endpoint accepts google.thinking_config
        // through extra_body; 0 skips the hidden reasoning pass (seconds on a
        // live call). Only sent for Gemini, never for generic compatible APIs.
        const body = {
          model,
          messages: messages as never,
          tools: tools as never,
          stream: true,
          ...(this.opts.provider === 'gemini' &&
          this.thinkingBudget !== null &&
          /^gemini-(2\.5|3\.1)-/.test(model)
            ? { extra_body: { google: { thinking_config: { thinking_budget: this.thinkingBudget } } } }
            : {}),
        };
        const stream = await this.client!.chat.completions.create(body as never, { signal });
        this.modelIndex = attempt;
        return stream as unknown as AsyncIterable<unknown>;
      } catch (error) {
        if (!this.shouldRotate(error, attempt, candidates[position + 1])) throw error;
      }
    }
    return null;
  }

  /* ---------------------------------------------------------------- *
   * Shared tool execution
   * ---------------------------------------------------------------- */

  /** Returns true when a tool ended the call (human handoff). */
  private async runCalls(calls: ModelCall[], conversation: Item[], deps: TurnDeps): Promise<boolean> {
    // Record every call before any result so a parallel batch (Gemini happily
    // requests pricing and availability together) stays one assistant message
    // followed by its tool results — the shape Chat Completions expects.
    for (const call of calls) {
      conversation.push({
        type: 'function_call',
        call_id: call.call_id,
        name: call.name,
        arguments: call.arguments,
        ...(call.extra_content ? { extra_content: call.extra_content } : {}),
      });
    }

    let stop = false;
    for (const call of calls) {
      let args: Record<string, unknown> = {};
      try {
        args = JSON.parse(call.arguments) as Record<string, unknown>;
      } catch {
        args = {};
      }

      const result = await deps.onTool({ name: call.name, args });
      conversation.push({
        type: 'function_call_output',
        call_id: call.call_id,
        output: JSON.stringify(result.output ?? {}),
      });

      if (result.stop) stop = true;
    }
    return stop;
  }

  /** Retry on the next configured model when the current one is missing,
   *  rate-limited, or overloaded. */
  private shouldRotate(error: unknown, attempt: number, next: number | undefined): boolean {
    const status = (error as { status?: number }).status;
    const message = error instanceof Error ? error.message : String(error);
    const model = this.models[attempt];
    const retryable =
      error instanceof OpenAI.APIConnectionError ||
      status === 404 ||
      status === 429 ||
      (status !== undefined && status >= 500) ||
      /model|not found|quota|rate.?limit|unavailable|overloaded/i.test(message);

    if (retryable) {
      this.blockedUntil.set(attempt, status === 404 ? Infinity : Date.now() + MODEL_COOLDOWN_MS);
    }
    if (!retryable || next === undefined) {
      console.error(`[agent] ${model} failed (${status ?? 'no status'}): ${message}`);
      return false;
    }
    console.warn(`[agent] ${model} unavailable (${status ?? 'err'}), trying ${this.models[next]}`);
    return true;
  }

  /* ---------------------------------------------------------------- *
   * Mock brain: scripted, deterministic, zero cost. Exercises the real
   * tool pipeline so the WebSocket wiring can be tested offline.
   * ---------------------------------------------------------------- */

  private async runMockTurn(conversation: Item[], deps: TurnDeps): Promise<void> {
    const lastOutput = (name: string) =>
      [...conversation]
        .reverse()
        .find((item) => item.type === 'function_call' && item.name === name);

    const outputFor = (name: string): Record<string, any> | null => {
      const call = lastOutput(name);
      if (!call) return null;
      const result = conversation.find(
        (item) => item.type === 'function_call_output' && item.call_id === call.call_id,
      );
      if (!result) return null;
      try {
        return JSON.parse(String(result.output));
      } catch {
        return null;
      }
    };

    const say = async (text: string) => {
      const delayMs = Number(process.env.MOCK_TOKEN_DELAY_MS ?? 0);
      if (!delayMs) {
        deps.onToken(text);
        conversation.push({ role: 'assistant', content: text });
        return;
      }
      // Word-by-word pacing so barge-in can be exercised over a real socket.
      for (const word of text.split(/(?<= )/)) {
        if (deps.signal.aborted) return;
        deps.onToken(word);
        await new Promise((resolve) => setTimeout(resolve, delayMs));
      }
      // Same record the real providers keep; the read-back guard relies on it.
      if (!deps.signal.aborted) conversation.push({ role: 'assistant', content: text });
    };

    if (!outputFor('find_appointments')) {
      await say('Plumbing emergency, got it. Let me check who is on call. ');
      const result = await deps.onTool({
        name: 'find_appointments',
        args: { trade: 'plumbing', urgency: 'emergency', preferred_day: null },
      });
      conversation.push({ type: 'function_call', call_id: 'mock-1', name: 'find_appointments', arguments: '{}' });
      conversation.push({ type: 'function_call_output', call_id: 'mock-1', output: JSON.stringify(result.output) });
      const tech = (result.output as any)?.on_call_technician ?? 'our on-call plumber';
      await say(`I can have ${tech} at 14 Elm Street within ninety minutes. Is that address right?`);
      return;
    }

    if (!outputFor('book_appointment')) {
      const result = await deps.onTool({
        name: 'book_appointment',
        args: {
          caller_name: 'Test Caller',
          caller_phone: '+15550100000',
          address: '14 Elm Street',
          trade: 'plumbing',
          urgency: 'emergency',
          issue_summary: 'burst pipe under the kitchen sink',
          slot_id: null,
        },
      });
      conversation.push({ type: 'function_call', call_id: 'mock-2', name: 'book_appointment', arguments: '{}' });
      conversation.push({ type: 'function_call_output', call_id: 'mock-2', output: JSON.stringify(result.output) });
      // The relay closes a successful booking itself with a fixed confirmation.
      if (result.stop) return;
      const booked = result.output as any;
      await say(booked?.booked ? `You're booked, job ${booked.job_id}. ${booked.technician} is on the way.` : 'That did not go through.');
      return;
    }

    await say('That is everything on my side. Thanks for calling.');
    await deps.onTool({ name: 'send_confirmation_text', args: { job_id: '' } });
  }
}

/* ------------------------------------------------------------------ *
 * Transcript conversion: relay items → Chat Completions messages
 * ------------------------------------------------------------------ */

/**
 * Build the Chat Completions request messages. Gemini's OpenAI-compatible
 * endpoint ignores the FIRST system message when several are sent (we saw it
 * drop the entire dispatcher prompt and invent another company name), so the
 * main prompt and the leading developer/caller-context items are merged into
 * a single system message.
 */
export function toChatRequestMessages(instructions: string, conversation: Item[]): ChatMessage[] {
  const history = toChatMessages(conversation);
  const systemParts = [instructions];
  while (history.length > 0 && history[0]?.role === 'system') {
    const part = history.shift()!;
    if (typeof part.content === 'string' && part.content.trim()) systemParts.push(part.content);
  }
  return [{ role: 'system', content: systemParts.join('\n\n') }, ...history];
}

export function toChatMessages(conversation: Item[]): ChatMessage[] {
  const messages: ChatMessage[] = [];
  let pendingCalls: Record<string, unknown>[] = [];

  const flushCalls = () => {
    if (pendingCalls.length === 0) return;
    const last = messages[messages.length - 1];
    // Assistant spoke, then called tools: one assistant message carries both.
    if (last && last.role === 'assistant') {
      last.tool_calls = pendingCalls;
      if (last.content === undefined) last.content = null;
    } else {
      messages.push({ role: 'assistant', content: null, tool_calls: pendingCalls });
    }
    pendingCalls = [];
  };

  for (const item of conversation) {
    if (item.type === 'function_call') {
      pendingCalls.push({
        id: String(item.call_id),
        type: 'function',
        function: { name: String(item.name), arguments: String(item.arguments ?? '{}') },
        ...(item.extra_content ? { extra_content: item.extra_content } : {}),
      });
      continue;
    }
    if (item.type === 'function_call_output') {
      flushCalls();
      messages.push({
        role: 'tool',
        tool_call_id: String(item.call_id),
        content: String(item.output ?? ''),
      });
      continue;
    }
    if (typeof item.role === 'string' && typeof item.content === 'string') {
      flushCalls();
      messages.push({
        role: item.role === 'developer' ? 'system' : item.role,
        content: item.content,
      });
    }
  }
  flushCalls();
  return messages;
}
