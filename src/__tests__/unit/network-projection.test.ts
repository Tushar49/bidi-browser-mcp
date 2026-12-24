import { describe, expect, it, vi } from 'vitest';
import { projectNetworkEvent, serializedNetworkParamChars } from '../../connection/network-projection.js';
import { ok, toToolResult } from '../../utils/result.js';
import type { BiDiEvent } from '../../types.js';

const RAW_URL = 'https://user:pass@example.test/path?token=secret#fragment';

function networkEvent(method: string, params: Record<string, unknown>): BiDiEvent {
  return { type: 'event', method, params };
}

describe('network event projection', () => {
  it('retains only bounded metadata and strips sensitive values by default', () => {
    const projected = projectNetworkEvent(networkEvent('network.responseCompleted', {
      context: 'context-1',
      navigation: 'navigation-1',
      request: {
        request: 'request-1',
        method: 'POST',
        url: RAW_URL,
        headers: {
          Cookie: 'cookie-secret',
          Authorization: 'authorization-secret',
          'Proxy-Authorization': 'proxy-secret',
        },
        cookies: [{ name: 'session', value: 'cookie-secret' }],
        postData: { text: 'post-secret' },
      },
      response: {
        status: 201,
        url: RAW_URL,
        headers: { Authorization: 'authorization-secret' },
        body: { text: 'response-secret' },
      },
      errorText: 'raw-error-secret',
    }));

    expect(projected).toEqual({
      method: 'network.responseCompleted',
      params: {
        context: 'context-1',
        navigation: 'navigation-1',
        request: {
          request: 'request-1',
          method: 'POST',
          url: 'https://example.test/path',
        },
        response: { status: 201 },
      },
    });
    const output = JSON.stringify(projected);
    for (const sentinel of [
      'user:pass',
      'token=secret',
      'fragment',
      'cookie-secret',
      'authorization-secret',
      'proxy-secret',
      'post-secret',
      'response-secret',
      'raw-error-secret',
    ]) {
      expect(output).not.toContain(sentinel);
    }
  });

  it('drops raw fetch error text while retaining the event method for classification', () => {
    const projected = projectNetworkEvent(networkEvent('network.fetchError', {
      context: 'context-1',
      request: { request: 'request-1', method: 'GET', url: RAW_URL },
      errorText: 'token=secret raw failure',
    }));
    expect(projected.method).toBe('network.fetchError');
    expect(projected.params).toEqual({
      context: 'context-1',
      request: { request: 'request-1', method: 'GET', url: 'https://example.test/path' },
    });
    expect(JSON.stringify(projected)).not.toContain('raw failure');
  });

  it('caps sanitized URLs and returns null for invalid URLs without raw fallback', () => {
    const longPath = `/${'a'.repeat(3_000)}`;
    const longUrl = projectNetworkEvent(networkEvent('network.beforeRequestSent', {
      request: { url: `https://example.test${longPath}?token=secret` },
    }));
    const invalid = projectNetworkEvent(networkEvent('network.beforeRequestSent', {
      request: { url: 'not a url?token=secret' },
    }));

    const projectedLong = longUrl.params.request as Record<string, unknown>;
    expect(typeof projectedLong.url).toBe('string');
    expect((projectedLong.url as string).length).toBeLessThanOrEqual(2_048);
    expect(projectedLong.url).not.toContain('token');
    expect((invalid.params.request as Record<string, unknown>).url).toBeNull();
    expect(JSON.stringify(invalid)).not.toContain('not a url');
  });

  it('bounds sensitive deep clones per string and per event with truncation metadata', () => {
    const params = {
      context: 'context-1',
      request: {
        request: 'request-1',
        method: 'POST',
        url: RAW_URL,
        postData: { text: `${'x'.repeat(16_384)}PER_STRING_SENTINEL` },
      },
      responseBody: `${'y'.repeat(65_536)}EVENT_SENTINEL`,
    };
    const raw = networkEvent('network.beforeRequestSent', params);
    const projected = projectNetworkEvent(raw, true);
    const serializedParams = JSON.stringify(projected.params);
    const mcp = toToolResult(ok('events', { events: [{ ...projected, receivedAt: 0 }] }), 1_000_000, 'full');

    expect(serializedParams.length).toBeLessThanOrEqual(65_536);
    expect(projected.truncated).toBe(true);
    expect(projected.observedChars).toBe(JSON.stringify(params).length);
    expect(serializedParams).not.toContain('PER_STRING_SENTINEL');
    expect(serializedParams).not.toContain('EVENT_SENTINEL');
    expect(mcp.content[0].type === 'text' ? mcp.content[0].text.length : 0).toBeLessThan(70_000);
    expect(JSON.stringify(mcp.structuredContent)).not.toContain('EVENT_SENTINEL');
    expect(projected.params.request).not.toBe(params.request);
    expect(((projected.params.request as Record<string, unknown>).postData as Record<string, unknown>).text).toHaveLength(16_384);
  });

  it('matches JSON length for escapes and lone surrogates without escaped copies', () => {
    const params = { text: '"\\\n\u0001\ud800\udc00' };
    const projected = projectNetworkEvent(networkEvent('network.beforeRequestSent', params), true);
    expect(projected.observedChars).toBe(JSON.stringify(params).length);
  });

  it('counts oversized nested params without serializing the whole raw event', () => {
    const params = {
      request: {
        request: 'r1',
        method: 'POST',
        url: RAW_URL,
        nested: [{ body: 'x'.repeat(70_000) }, { token: 'secret' }],
      },
    };
    const original = JSON.stringify;
    const calls: unknown[] = [];
    const spy = vi.spyOn(JSON, 'stringify').mockImplementation((value, replacer, space) => {
      calls.push(value);
      return original(value, replacer, space);
    });
    try {
      expect(serializedNetworkParamChars(params)).toBe(original(params).length);
      expect(calls).not.toContain(params);
      expect(calls).not.toContain('x'.repeat(70_000));
      expect(calls).not.toContain('nested');
    } finally {
      spy.mockRestore();
    }
    const projected = projectNetworkEvent(networkEvent('network.beforeRequestSent', params), true);
    expect(projected.observedChars).toBe(original(params).length);
    expect(JSON.stringify(projected.params).length).toBeLessThanOrEqual(65_536);
  });
});
