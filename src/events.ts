import { EventEmitter } from 'node:events';

export type DispatcherEvent =
  | { kind: 'call.started'; callSid: string; from: string; at: string }
  | { kind: 'call.ended'; callSid: string; outcome: string; at: string }
  | {
      kind: 'turn';
      callSid: string;
      role: 'caller' | 'agent';
      text: string;
      at: string;
      /** Time from turn start to first streamed token (agent turns only). */
      firstTokenMs?: number;
      /** Time from turn start until the final token was sent. */
      totalMs?: number;
    }
  | { kind: 'tool'; callSid: string; name: string; detail: string; at: string }
  | { kind: 'job.booked'; callSid: string; jobId: string; summary: string; at: string };

/** Fan-out for the live dashboard. In-memory only: a single Railway instance
 *  is the demo target, and a dropped dashboard just reconnects. */
const bus = new EventEmitter();
bus.setMaxListeners(120); // console streams are capped at 100 in index.ts

export function publish(event: DispatcherEvent): void {
  bus.emit('event', event);
}

export function subscribe(listener: (event: DispatcherEvent) => void): () => void {
  bus.on('event', listener);
  return () => bus.off('event', listener);
}
