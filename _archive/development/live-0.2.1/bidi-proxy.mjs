import { WebSocket, WebSocketServer } from 'ws';

/** Local-only acceptance proxy: preserve text frames and record BiDi commands. */
export async function startBiDiProxy(host, managedEndpoint) {
  const methods = [];
  const setFiles = [];
  const sockets = new Set();
  const server = new WebSocketServer({ host, port: 0 });
  server.on('connection', (socket) => {
    sockets.add(socket);
    const upstream = new WebSocket(managedEndpoint);
    sockets.add(upstream);
    const pending = [];
    socket.on('message', (data, isBinary) => {
      try {
        const message = JSON.parse(String(data));
        if (message.method) methods.push(message.method);
        if (process.env.PROXY_DEBUG === '1') console.error('proxy command', message.method);
        if (message.method === 'input.setFiles') setFiles.push(message.params);
      } catch {
        // Forward malformed frames unchanged.
      }
      if (upstream.readyState === WebSocket.OPEN) upstream.send(data, { binary: isBinary });
      else pending.push({ data, isBinary });
    });
    upstream.on('open', () => {
      for (const { data, isBinary } of pending.splice(0)) upstream.send(data, { binary: isBinary });
    });
    upstream.on('message', (data, isBinary) => socket.send(data, { binary: isBinary }));
    socket.on('close', () => upstream.close());
    upstream.on('close', () => socket.close());
    socket.on('error', () => upstream.close());
    upstream.on('error', () => socket.close());
  });
  await new Promise((resolve) => server.once('listening', resolve));
  return {
    endpoint: `ws://${host}:${server.address().port}/session`,
    methods,
    setFiles,
    async close() {
      for (const socket of sockets) socket.terminate();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}
