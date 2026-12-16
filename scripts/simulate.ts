/**
 * End-to-end WebSocket simulator.
 *
 * Speaks the Conversation Relay protocol directly at a locally running server,
 * so you can exercise the agent, tools and dashboard without a phone, a
 * tunnel, or Twilio minutes. Run the server first, then:
 *
 *   npm run simulate
 *   npm run simulate "There's water everywhere under my sink"
 *
 * Point it at the deployed server instead of localhost with:
 *   WS_URL=wss://afterhours-kjkx.onrender.com/ws npm run simulate
 */
import WebSocket from 'ws';

const port = process.env.PORT ?? '8080';
const target = process.env.WS_URL ?? `ws://localhost:${port}/ws`;
const prompts = process.argv.slice(2);
const script =
  prompts.length > 0
    ? prompts
    : [
        "Hi, my kitchen is flooding, there's water everywhere under the sink.",
        'Yes, fourteen Elm Street. This number is fine.',
        'Yes please, text me.',
        'Thanks, bye.',
      ];

const ws = new WebSocket(target);
let sent = 0;

ws.on('open', () => {
  ws.send(
    JSON.stringify({
      type: 'setup',
      sessionId: 'VXsim',
      callSid: `CAsim${Date.now()}`,
      from: '+15550100000',
      to: '+15550100001',
      direction: 'inbound',
      callType: 'PSTN',
      connectionType: 'initial',
    }),
  );

  const next = () => {
    if (sent >= script.length) return;
    const text = script[sent]!;
    sent += 1;
    console.log(`\n\x1b[36mcaller:\x1b[0m ${text}`);
    setTimeout(() => {
      ws.send(JSON.stringify({ type: 'prompt', voicePrompt: text, last: true }));
    }, 400);
  };

  setTimeout(next, 500);
  ws.on('message', (data) => {
    const message = JSON.parse(data.toString()) as {
      type: string;
      token?: string;
      last?: boolean;
      handoffData?: string;
    };

    if (message.type === 'text') {
      process.stdout.write(message.token ?? '');
      if (message.last) {
        console.log('\n');
        setTimeout(next, 300);
      }
    }

    if (message.type === 'end') {
      console.log('\n\x1b[33m[end]\x1b[0m', message.handoffData);
      ws.close();
    }
  });
});

ws.on('close', () => {
  console.log('simulation complete');
  process.exit(0);
});

ws.on('error', (error) => {
  console.error('simulator error:', error.message);
  process.exit(1);
});
