import { spawn } from 'node:child_process';

export class McpClient {
  constructor(repoRoot, env, child) {
    this.child = child ?? spawn(process.execPath, [`${repoRoot}/dist/bin.js`], {
      cwd: repoRoot,
      env: { ...process.env, ...env },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.buffer = '';
    this.nextId = 1;
    this.pending = new Map();
    this.onMessage = undefined;
    this.child.stdout.on('data', (chunk) => this.#onData(String(chunk)));
    this.child.stderr.on('data', (chunk) => {
      if (process.env.MCP_DEBUG === '1') console.error(String(chunk));
    });
    this.child.on('exit', () => {
      for (const { reject } of this.pending.values()) {
        reject(new Error('MCP server exited before responding'));
      }
      this.pending.clear();
    });
  }

  #onData(chunk) {
    this.buffer += chunk;
    for (;;) {
      const newline = this.buffer.indexOf('\n');
      if (newline < 0) return;
      const line = this.buffer.slice(0, newline).trim();
      this.buffer = this.buffer.slice(newline + 1);
      if (line === '') continue;
      const message = JSON.parse(line);
      this.onMessage?.(message);
      if (message.id === undefined || !this.pending.has(message.id)) continue;
      const pending = this.pending.get(message.id);
      this.pending.delete(message.id);
      clearTimeout(pending.timer);
      pending.signal?.removeEventListener('abort', pending.onAbort);
      if (message.error) pending.reject(new Error(JSON.stringify(message.error)));
      else pending.resolve(message.result);
    }
  }

  async request(method, params = {}, timeoutMs = 30_000, options = {}) {
    const signal = options.signal;
    if (signal?.aborted) {
      throw new Error('CANCELLED');
    }
    const id = this.nextId++;
    const promise = new Promise((resolve, reject) => {
      const onAbort = () => {
        this.child.stdin.write(JSON.stringify({
          jsonrpc: '2.0',
          method: 'notifications/cancelled',
          params: { requestId: id, reason: 'operator cancelled' },
        }) + '\n');
        this.pending.delete(id);
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        reject(new Error('CANCELLED'));
      };
      const timer = setTimeout(() => {
        this.pending.delete(id);
        signal?.removeEventListener('abort', onAbort);
        reject(new Error(`MCP request timed out: ${method}`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer, onAbort, signal });
      signal?.addEventListener('abort', onAbort, { once: true });
    });
    this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    return promise;
  }

  async initialize() {
    await this.request('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: '0.2.1-live-acceptance', version: '0.1.0' },
    });
    this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
  }

  async callTool(name, args, timeoutMs, options = {}) {
    try {
      const result = await this.request('tools/call', { name, arguments: args }, timeoutMs, options);
      if (result.structuredContent) return result.structuredContent;
      return JSON.parse(result.content[0].text);
    } catch (error) {
      throw new Error(`${name}.${args.action ?? 'unknown'}: ${error.message}`);
    }
  }

  async close() {
    if (this.child.exitCode !== null || this.child.signalCode !== null) {
      return { forced: false, exitCode: this.child.exitCode, signalCode: this.child.signalCode };
    }
    let forced = false;
    this.child.stdin.end();
    await new Promise((resolve) => {
      const timer = setTimeout(() => {
        forced = true;
        this.child.kill('SIGKILL');
      }, 5_000);
      this.child.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
    });
    return { forced, exitCode: this.child.exitCode, signalCode: this.child.signalCode };
  }
}
