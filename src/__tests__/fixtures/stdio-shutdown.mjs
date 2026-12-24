import { main } from '../../../dist/bin.js';

process.on('message', () => process.emit('SIGINT'));

await main([], {
  createServer: () => ({
    server: {
      connect: async () => undefined,
      close: () => new Promise(() => {}),
    },
    session: {
      shutdown: () => new Promise(() => {}),
    },
  }),
  createTransport: () => ({
    close: () => new Promise(() => {}),
  }),
});
