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

const MAX_TOOL_STEPS = 4;

export class Agent {
  private client: OpenAI | null;
  private modelIndex = 0;
  private readonly models: string[];

  constructor(
    private readonly opts: {
      apiKey: string;
      model: string;
      fallbackModels: string[];
      mock: boolean;
    },
  ) {
    this.models = [opts.model, ...opts.fallbackModels];
    this.client = opts.mock ? null : new OpenAI({ apiKey: opts.apiKey });
  }

  get activeModel(): string {
    return this.models[this.modelIndex] ?? 'mock';
  }

  async runTurn(conversation: Item[], instructions: string, deps: TurnDeps): Promise<void> {
    if (!this.client) return this.runMockTurn(conversation, deps);

    try {
      await this.runModelTurn(conversation, instructions, deps);
    } catch (error) {
      if (error instanceof TurnEnded) return;
      throw error;
    }
  }

  /* ---------------------------------------------------------------- *
   * Real model: streaming Responses API with tool loop.
   * ---------------------------------------------------------------- */

  private async runModelTurn(
    conversation: Item[],
    instructions: string,
    deps: TurnDeps,
  ): Promise<void> {
    for (let step = 0; step < MAX_TOOL_STEPS; step += 1) {
      if (deps.signal.aborted) return;

      const stream = await this.createStream(conversation, instructions, deps.signal);
      if (!stream) return;

      let spoken = '';
      const calls: { call_id: string; name: string; arguments: string }[] = [];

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

      // Keep the transcript faithful: what the caller actually heard, then any
      // tool calls, then their results.
      if (spoken.trim()) conversation.push({ role: 'assistant', content: spoken });
      if (calls.length === 0) return;

      for (const call of calls) {
        conversation.push({
          type: 'function_call',
          call_id: call.call_id,
          name: call.name,
          arguments: call.arguments,
        });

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

        if (result.stop) throw new TurnEnded();
      }
    }

    console.warn('[agent] hit max tool steps, ending turn');
  }

  /** Rotates through configured models once if the default is unavailable. */
  private async createStream(
    conversation: Item[],
    instructions: string,
    signal: AbortSignal,
  ): Promise<AsyncIterable<unknown> | null> {
    for (let attempt = this.modelIndex; attempt < this.models.length; attempt += 1) {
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
        const status = (error as { status?: number }).status;
        const message = error instanceof Error ? error.message : String(error);
        const retryable = status === 404 || /model/i.test(message);
        console.error(`[agent] ${model} failed (${status ?? 'no status'}): ${message}`);
        if (!retryable || attempt === this.models.length - 1) throw error;
      }
    }
    return null;
  }

  /* ---------------------------------------------------------------- *
   * Mock brain: scripted, deterministic, zero cost. Exercises the real
   * tool pipeline so the WebSocket wiring can be tested offline.
   * ---------------------------------------------------------------- */

  private async runMockTurn(conversation: Item[], deps: TurnDeps): Promise<void> {
    const lastOutput = (prefix: string) =>
      [...conversation]
        .reverse()
        .find((item) => item.type === 'function_call' && item.name === prefix);

    const outputFor = (name: string): Record<string, any> | null => {
      const call = lastOutput(name);
      if (!call) return null;
      const callId = call.call_id;
      const result = conversation.find(
        (item) => item.type === 'function_call_output' && item.call_id === callId,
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
        return;
      }
      // Word-by-word pacing so barge-in can be exercised over a real socket.
      for (const word of text.split(/(?<= )/)) {
        if (deps.signal.aborted) return;
        deps.onToken(word);
        await new Promise((resolve) => setTimeout(resolve, delayMs));
      }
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
      await say(`I can have ${tech} at your place within ninety minutes.`);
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
      const booked = result.output as any;
      await say(booked?.booked ? `You're booked, job ${booked.job_id}. ${booked.technician} is on the way.` : 'That did not go through.');
      return;
    }

    await say('That is everything on my side. Thanks for calling.');
    await deps.onTool({ name: 'send_confirmation_text', args: { job_id: '' } });
  }
}
