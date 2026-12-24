import type { BiDiEvent } from '../types.js';

export const MAX_PROJECTED_URL_LENGTH = 2_048;
export const MAX_SENSITIVE_STRING_LENGTH = 16_384;
export const MAX_SENSITIVE_PARAMS_LENGTH = 65_536;

export interface ProjectedNetworkEvent {
  readonly method: string;
  readonly params: Record<string, unknown>;
  readonly truncated?: true;
  readonly observedChars?: number;
}

/** Origin + pathname only. Non-HTTP URLs and parse failures fail closed. */
export function sanitizeNetworkUrl(value: unknown): string | null {
  if (typeof value !== 'string') {
    return null;
  }
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    return `${parsed.origin}${parsed.pathname}`.slice(0, MAX_PROJECTED_URL_LENGTH);
  } catch {
    return null;
  }
}

/** Project before a network event can reach a sink or a retained buffer. */
export function projectNetworkEvent(
  event: BiDiEvent,
  allowSensitiveOutput = false
): ProjectedNetworkEvent {
  if (allowSensitiveOutput) {
    const observedChars = serializedNetworkParamChars(event.params);
    const cloned = cloneWithin(event.params, MAX_SENSITIVE_PARAMS_LENGTH);
    return {
      method: event.method,
      params: (cloned?.value ?? {}) as Record<string, unknown>,
      ...(cloned?.truncated === true ? { truncated: true as const } : {}),
      observedChars,
    };
  }

  const sourceRequest = asObject(event.params.request);
  const sourceResponse = asObject(event.params.response);
  const rawUrl = sourceRequest?.url ?? event.params.url;
  const request: Record<string, unknown> = {
    ...(typeof sourceRequest?.request === 'string' ? { request: sourceRequest.request } : {}),
    ...(typeof sourceRequest?.method === 'string' ? { method: sourceRequest.method } : {}),
    url: sanitizeNetworkUrl(rawUrl),
  };
  const params: Record<string, unknown> = {
    ...(typeof event.params.context === 'string' ? { context: event.params.context } : {}),
    ...(typeof event.params.navigation === 'string' ? { navigation: event.params.navigation } : {}),
    request,
    ...(typeof sourceResponse?.status === 'number'
      ? { response: { status: sourceResponse.status } }
      : {}),
  };
  return { method: event.method, params };
}

function asObject(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

/** JSON string length in UTF-16 code units without creating an escaped copy. */
function jsonStringChars(value: string): number {
  let chars = 2;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code === 0x22 || code === 0x5c || code === 0x08 || code === 0x09 || code === 0x0a || code === 0x0c || code === 0x0d) {
      chars += 2;
    } else if (code <= 0x1f) {
      chars += 6;
    } else if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        chars += 2;
        index += 1;
      } else {
        chars += 6;
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      chars += 6;
    } else {
      chars += 1;
    }
  }
  return chars;
}

/** Match JSON length without materializing raw objects or escaped strings. */
export function serializedNetworkParamChars(value: unknown): number {
  if (value === null) {
    return 4;
  }
  if (Array.isArray(value)) {
    let chars = 2;
    for (let index = 0; index < value.length; index += 1) {
      if (index > 0) {
        chars += 1;
      }
      const item = value[index];
      chars += item === undefined || typeof item === 'function' || typeof item === 'symbol'
        ? 4
        : serializedNetworkParamChars(item);
    }
    return chars;
  }
  if (typeof value === 'object') {
    let chars = 2;
    let count = 0;
    for (const [key, item] of Object.entries(value)) {
      if (item === undefined || typeof item === 'function' || typeof item === 'symbol') {
        continue;
      }
      if (count > 0) {
        chars += 1;
      }
      count += 1;
      chars += jsonStringChars(key) + 1 + serializedNetworkParamChars(item);
    }
    return chars;
  }
  if (typeof value === 'string') {
    return jsonStringChars(value);
  }
  if (typeof value === 'undefined' || typeof value === 'function' || typeof value === 'symbol') {
    return 0;
  }
  return JSON.stringify(value).length;
}

interface CloneResult {
  readonly value: unknown;
  readonly chars: number;
  readonly truncated: boolean;
}

/** Clone in traversal order without ever retaining a second unbounded copy. */
function cloneWithin(value: unknown, budget: number): CloneResult | undefined {
  if (value === null) {
    return budget >= 4 ? { value: null, chars: 4, truncated: false } : undefined;
  }
  if (typeof value === 'string') {
    const capped = value.slice(0, MAX_SENSITIVE_STRING_LENGTH);
    const fullChars = JSON.stringify(capped).length;
    if (fullChars <= budget) {
      return {
        value: capped,
        chars: fullChars,
        truncated: capped.length !== value.length,
      };
    }
    let low = 0;
    let high = capped.length;
    while (low < high) {
      const middle = Math.ceil((low + high) / 2);
      if (JSON.stringify(capped.slice(0, middle)).length <= budget) {
        low = middle;
      } else {
        high = middle - 1;
      }
    }
    const truncated = capped.slice(0, low);
    const chars = JSON.stringify(truncated).length;
    return chars <= budget
      ? { value: truncated, chars, truncated: true }
      : undefined;
  }
  if (typeof value === 'number' || typeof value === 'boolean') {
    const serialized = JSON.stringify(value);
    return serialized.length <= budget
      ? { value, chars: serialized.length, truncated: false }
      : undefined;
  }
  if (Array.isArray(value)) {
    if (budget < 2) {
      return undefined;
    }
    const cloned: unknown[] = [];
    let chars = 2;
    let truncated = false;
    for (const item of value) {
      const separator = cloned.length === 0 ? 0 : 1;
      const child = cloneWithin(item, budget - chars - separator);
      if (child === undefined) {
        truncated = true;
        continue;
      }
      cloned.push(child.value);
      chars += separator + child.chars;
      truncated ||= child.truncated;
    }
    return { value: cloned, chars, truncated };
  }
  if (typeof value === 'object') {
    if (budget < 2) {
      return undefined;
    }
    const cloned: Record<string, unknown> = {};
    let chars = 2;
    let count = 0;
    let truncated = false;
    for (const [key, item] of Object.entries(value)) {
      const separator = count === 0 ? 0 : 1;
      const keyChars = JSON.stringify(key).length + 1 + separator;
      const child = cloneWithin(item, budget - chars - keyChars);
      if (child === undefined) {
        truncated = true;
        continue;
      }
      Object.defineProperty(cloned, key, {
        value: child.value,
        enumerable: true,
        configurable: true,
        writable: true,
      });
      count += 1;
      chars += keyChars + child.chars;
      truncated ||= child.truncated;
    }
    return { value: cloned, chars, truncated };
  }
  return undefined;
}
