import { request as httpRequest } from 'node:http';
import { WebSocket } from 'ws';

/**
 * Protocol-level probes for the discovery listing. Both are read-only by
 * construction:
 * - the HTTP fingerprint sends one GET and reads the answer;
 * - the BiDi handshake sends `session.status`, which never creates a session,
 *   so probing cannot take Firefox's single-session slot (verified live
 *   against a browser that already holds one).
 *
 * Chromium is deliberately NOT probed at the WebSocket level: its browser
 * endpoint may require the user to approve a new debugging client
 * ("Allow remote debugging?"), and the handshake blocks until that is
 * granted — a listing must never pop that dialog or hang on it.
 */

/** What an HTTP server on a candidate port answered with. */
export interface HttpFingerprint {
  readonly answered: boolean;
  readonly status?: number;
  readonly server?: string;
  readonly body?: string;
}

/** Plain node:http GET — undici's fetch has proven flaky to loopback servers. */
export async function fingerprintHttpPort(
  port: number,
  timeoutMs = 1500
): Promise<HttpFingerprint> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (fingerprint: HttpFingerprint): void => {
      if (settled) {
        return;
      }
      settled = true;
      request.destroy();
      resolve(fingerprint);
    };
    const request = httpRequest(
      { host: '127.0.0.1', port, path: '/', method: 'GET', timeout: timeoutMs },
      (response) => {
        const chunks: Buffer[] = [];
        response.on('data', (chunk: Buffer) => chunks.push(chunk));
        response.on('end', () =>
          finish({
            answered: true,
            status: response.statusCode,
            server: Array.isArray(response.headers.server)
              ? response.headers.server[0]
              : response.headers.server,
            body: Buffer.concat(chunks).toString('utf8').slice(0, 4096),
          })
        );
        response.on('error', () => finish({ answered: false }));
      }
    );
    request.on('timeout', () => finish({ answered: false }));
    request.on('error', () => finish({ answered: false }));
    request.end();
  });
}

/**
 * Firefox's Remote Agent serves its httpd.js index page at `/` — a stable
 * protocol fingerprint that separates a live Firefox from Chromium's DevTools
 * server (which answers 404 on every HTTP path since the `/json` endpoints
 * were removed).
 */
export function isFirefoxAgentFingerprint(fingerprint: HttpFingerprint): boolean {
  if (!fingerprint.answered) {
    return false;
  }
  if (fingerprint.server === 'httpd.js') {
    return true;
  }
  return fingerprint.status === 200 && (fingerprint.body?.includes('httpd.js') ?? false);
}

export interface BiDiHandshakeResult {
  /** The endpoint answered a WebDriver BiDi command. */
  readonly ok: boolean;
  /** `session.status` verdict; absent when the handshake never got that far. */
  readonly ready?: boolean;
  /** Why the handshake failed; absent on success. */
  readonly error?: string;
}

/**
 * Real WebDriver BiDi handshake: open the socket, send `session.status`, read
 * the reply, close. This is what "connectable" means for a Firefox-family
 * endpoint — a TCP port being open proves nothing about the protocol.
 */
export async function probeBiDiHandshake(
  endpoint: string,
  timeoutMs = 1500
): Promise<BiDiHandshakeResult> {
  return new Promise((resolve) => {
    let settled = false;
    const socket = new WebSocket(endpoint, { handshakeTimeout: timeoutMs });
    const finish = (result: BiDiHandshakeResult): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      socket.removeAllListeners();
      // ws emits the handshake-abort 'error' asynchronously; never leave the
      // socket without a listener or the process crashes.
      socket.on('error', () => {});
      try {
        socket.terminate();
      } catch {
        // The socket never opened; nothing to tear down.
      }
      resolve(result);
    };
    const timer = setTimeout(
      () => finish({ ok: false, error: 'handshake timed out' }),
      timeoutMs
    );

    socket.on(
      'unexpected-response',
      (_request: unknown, response: { statusCode?: number }) => {
        finish({ ok: false, error: `HTTP ${response.statusCode ?? '?'}` });
      }
    );
    socket.on('error', (error: Error) => finish({ ok: false, error: error.message }));
    socket.on('open', () => {
      socket.send(JSON.stringify({ id: 1, method: 'session.status', params: {} }));
    });
    socket.on('message', (data: unknown) => {
      const raw = Buffer.isBuffer(data)
        ? data
        : Array.isArray(data)
          ? Buffer.concat(data as Buffer[])
          : Buffer.from(data as ArrayBuffer);
      let parsed: {
        type?: string;
        id?: number;
        result?: { ready?: boolean };
        error?: string;
      };
      try {
        parsed = JSON.parse(raw.toString('utf8'));
      } catch {
        finish({ ok: false, error: 'non-JSON reply' });
        return;
      }
      if (parsed.id !== 1) {
        return; // Not the reply to our handshake command.
      }
      if (parsed.type === 'success') {
        finish({ ok: true, ready: parsed.result?.ready === true });
      } else if (parsed.type === 'error') {
        finish({ ok: true, ready: false, error: parsed.error ?? 'BiDi error' });
      } else {
        finish({ ok: false, error: 'not a WebDriver BiDi reply' });
      }
    });
  });
}
