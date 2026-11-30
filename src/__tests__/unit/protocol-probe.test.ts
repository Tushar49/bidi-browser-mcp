import { afterAll, describe, expect, it } from 'vitest';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  fingerprintHttpPort,
  isFirefoxAgentFingerprint,
  probeBiDiHandshake,
} from '../../connection/protocol-probe.js';
import { MockBiDiServer } from '../mocks/bidi-server.js';

type HttpHandler = (request: IncomingMessage, response: ServerResponse) => void;

interface TestServer {
  readonly port: number;
  close(): Promise<void>;
}

async function listenHttp(
  handler: HttpHandler,
  onUpgrade?: (request: IncomingMessage, socket: import('node:net').Socket) => void
): Promise<TestServer> {
  const server = createServer(handler);
  if (onUpgrade !== undefined) {
    server.on('upgrade', onUpgrade);
  }
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  return {
    port: (server.address() as AddressInfo).port,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

describe('isFirefoxAgentFingerprint', () => {
  it('recognizes the httpd.js index page and server header', () => {
    expect(
      isFirefoxAgentFingerprint({
        answered: true,
        status: 200,
        server: 'httpd.js',
        body: '<h1>httpd.js</h1>',
      })
    ).toBe(true);
    expect(
      isFirefoxAgentFingerprint({ answered: true, status: 200, body: 'httpd.js is up' })
    ).toBe(true);
  });

  it('rejects Chromium-style answers and silence', () => {
    expect(
      isFirefoxAgentFingerprint({ answered: true, status: 404, body: '' })
    ).toBe(false);
    expect(
      isFirefoxAgentFingerprint({ answered: true, status: 200, body: '{"Browser":"Chrome/1"}' })
    ).toBe(false);
    expect(isFirefoxAgentFingerprint({ answered: false })).toBe(false);
  });
});

describe('fingerprintHttpPort', () => {
  let server: TestServer | undefined;

  afterAll(async () => {
    await server?.close();
  });

  it('reads status, server header, and body', async () => {
    server = await listenHttp((_request, response) => {
      response.writeHead(200, { server: 'httpd.js' });
      response.end('<h1>httpd.js</h1>');
    });
    const fingerprint = await fingerprintHttpPort(server.port);
    expect(fingerprint).toMatchObject({ answered: true, status: 200, server: 'httpd.js' });
    expect(fingerprint.body).toContain('httpd.js');
  });

  it('reports an answer even when the path 404s (modern Chromium)', async () => {
    server = await listenHttp((_request, response) => {
      response.writeHead(404, { 'content-type': 'text/html' });
      response.end();
    });
    const fingerprint = await fingerprintHttpPort(server.port);
    expect(fingerprint.answered).toBe(true);
    expect(fingerprint.status).toBe(404);
    expect(isFirefoxAgentFingerprint(fingerprint)).toBe(false);
  });

  it('reports silence for a port with no listener', async () => {
    const fingerprint = await fingerprintHttpPort(1, 500);
    expect(fingerprint.answered).toBe(false);
  });
});

describe('probeBiDiHandshake', () => {
  let server: MockBiDiServer | undefined;

  afterAll(async () => {
    await server?.stop();
  });

  it('answers ok and ready against a BiDi endpoint', async () => {
    server = new MockBiDiServer();
    const url = await server.start();
    await expect(probeBiDiHandshake(url)).resolves.toMatchObject({
      ok: true,
      ready: true,
    });
  });

  it('reports a BiDi error reply as ok-but-not-ready', async () => {
    server = new MockBiDiServer();
    const url = await server.start();
    server.on('session.status', () => {
      throw new Error('remote end is shutting down');
    });
    const result = await probeBiDiHandshake(url);
    expect(result.ok).toBe(true);
    expect(result.ready).toBe(false);
    expect(result.error).toBe('invalid argument');
  });

  it('surfaces a non-BiDi HTTP answer as a failed handshake', async () => {
    const http = await listenHttp(
      () => undefined,
      (_request, socket) => {
        socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
        socket.destroy();
      }
    );
    try {
      const result = await probeBiDiHandshake(`ws://127.0.0.1:${http.port}/session`);
      expect(result.ok).toBe(false);
      expect(result.error).toContain('403');
    } finally {
      await http.close();
    }
  });

  it('fails against a plain HTTP server that never upgrades', async () => {
    const http = await listenHttp((_request, response) => {
      response.writeHead(404);
      response.end();
    });
    try {
      const result = await probeBiDiHandshake(`ws://127.0.0.1:${http.port}/session`, 500);
      expect(result.ok).toBe(false);
    } finally {
      await http.close();
    }
  });
});
