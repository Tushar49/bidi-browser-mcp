import { describe, expect, it } from 'vitest';
import {
  conditionFunctionDeclaration,
  isConditionResultTruthy,
  parseWaitCondition,
} from '../../tools/script-conditions.js';

describe('parseWaitCondition', () => {
  it('parses constrained conditions and applies defaults', () => {
    expect(parseWaitCondition({ selector: '#ready' })).toEqual({
      kind: 'selector',
      selector: '#ready',
      state: 'visible',
    });
    expect(parseWaitCondition({ selector: '#gone', state: 'hidden' })).toEqual({
      kind: 'selector',
      selector: '#gone',
      state: 'hidden',
    });
    expect(parseWaitCondition({ text: 'Done' })).toEqual({
      kind: 'text',
      text: 'Done',
      present: true,
    });
    expect(parseWaitCondition({ text: 'Loading', present: false })).toEqual({
      kind: 'text',
      text: 'Loading',
      present: false,
    });
    expect(parseWaitCondition({ urlPattern: '/dashboard' })).toEqual({
      kind: 'url',
      urlPattern: '/dashboard',
    });
    expect(parseWaitCondition({ expression: 'window.ready' })).toEqual({
      kind: 'expression',
      expression: 'window.ready',
    });
  });

  it.each([
    ['missing', {}],
    ['multiple', { selector: '#a', text: 'A' }],
    ['blank selector', { selector: '  ' }],
    ['blank text', { text: '' }],
    ['blank URL', { urlPattern: ' ' }],
    ['blank expression', { expression: '\n\t' }],
    ['orphaned state', { state: 'visible' }],
    ['state on text', { text: 'A', state: 'visible' }],
    ['orphaned present', { present: true }],
    ['present on selector', { selector: '#a', present: true }],
    ['invalid state', { selector: '#a', state: 'gone' }],
    ['non-boolean present', { text: 'A', present: 'yes' }],
  ])('rejects %s without evaluation', (_name, args) => {
    expect(() => parseWaitCondition(args)).toThrowError(
      expect.objectContaining({ code: 'INVALID_ARGUMENT' })
    );
  });
});

function fakeElement(options: {
  connected?: boolean;
  display?: string;
  visibility?: string;
  clientRects?: readonly unknown[];
  width?: number;
  height?: number;
} = {}) {
  const {
    connected = true,
    display = 'block',
    visibility = 'visible',
    clientRects = [{}],
    width = 10,
    height = 10,
  } = options;
  return {
    isConnected: connected,
    getClientRects: () => [...clientRects],
    getBoundingClientRect: () => ({ width, height }),
    style: { display, visibility },
  };
}

function evaluateCondition(condition: ReturnType<typeof parseWaitCondition>, element: unknown) {
  const document = {
    body: { innerText: 'Ready now' },
    querySelector: () => element,
    defaultView: {
      getComputedStyle: (el: { style: unknown }) => el.style,
    },
  };
  const location = { href: 'https://example.test/dashboard?token=secret' };
  return new Function(
    'document',
    'location',
    `return (${conditionFunctionDeclaration(condition)})();`
  )(document, location);
}

describe('conditionFunctionDeclaration', () => {
  it('checks attached state without requiring visibility', () => {
    const condition = parseWaitCondition({ selector: '#a', state: 'attached' });
    expect(evaluateCondition(condition, fakeElement({ display: 'none' }))).toBe(true);
    expect(evaluateCondition(condition, null)).toBe(false);
  });

  it('requires layout, computed visibility, connection, and a nonzero box for visible', () => {
    const condition = parseWaitCondition({ selector: '#a', state: 'visible' });
    expect(evaluateCondition(condition, fakeElement())).toBe(true);
    expect(evaluateCondition(condition, null)).toBe(false);
    expect(evaluateCondition(condition, fakeElement({ display: 'none' }))).toBe(false);
    expect(evaluateCondition(condition, fakeElement({ visibility: 'hidden' }))).toBe(false);
    expect(evaluateCondition(condition, fakeElement({ visibility: 'collapse' }))).toBe(false);
    expect(evaluateCondition(condition, fakeElement({ connected: false }))).toBe(false);
    expect(evaluateCondition(condition, fakeElement({ clientRects: [] }))).toBe(false);
    expect(evaluateCondition(condition, fakeElement({ width: 0 }))).toBe(false);
    expect(evaluateCondition(condition, fakeElement({ height: 0 }))).toBe(false);
  });

  it('treats hidden as missing or invisible', () => {
    const condition = parseWaitCondition({ selector: '#a', state: 'hidden' });
    expect(evaluateCondition(condition, null)).toBe(true);
    expect(evaluateCondition(condition, fakeElement({ visibility: 'hidden' }))).toBe(true);
    expect(evaluateCondition(condition, fakeElement())).toBe(false);
  });

  it('returns only booleans for text and URL conditions', () => {
    expect(evaluateCondition(parseWaitCondition({ text: 'Ready' }), null)).toBe(true);
    expect(evaluateCondition(parseWaitCondition({ text: 'Missing' }), null)).toBe(false);
    expect(evaluateCondition(parseWaitCondition({ text: 'Missing', present: false }), null)).toBe(true);
    expect(evaluateCondition(parseWaitCondition({ urlPattern: '/dashboard' }), null)).toBe(true);
    expect(evaluateCondition(parseWaitCondition({ urlPattern: 'token=secret' }), null)).toBe(true);
  });

  it('embeds attacker-shaped strings as data, not source', () => {
    const selector = '"]); globalThis.pwned = true; //';
    const condition = parseWaitCondition({ selector, state: 'attached' });
    let seen: unknown;
    const document = {
      querySelector: (value: unknown) => {
        seen = value;
        return null;
      },
    };
    const globals = { pwned: false };
    const result = new Function(
      'document',
      'globalThis',
      `return (${conditionFunctionDeclaration(condition)})();`
    )(document, globals);
    expect(result).toBe(false);
    expect(seen).toBe(selector);
    expect(globals.pwned).toBe(false);
  });
});

describe('isConditionResultTruthy', () => {
  it.each([
    undefined,
    null,
    false,
    0,
    -0,
    Number.NaN,
    0n,
    '',
    { type: 'undefined' },
    { type: 'null' },
    { type: 'boolean', value: false },
    { type: 'number', value: 0 },
    { type: 'number', value: '-0' },
    { type: 'number', value: 'NaN' },
    { type: 'bigint', value: '0' },
    { type: 'string', value: '' },
  ])('treats %s as falsy', (value) => {
    expect(isConditionResultTruthy(value)).toBe(false);
  });

  it.each([
    true,
    1,
    -1,
    1n,
    '0',
    'NaN',
    '-0',
    [],
    {},
    { type: 'boolean', value: true },
    { type: 'number', value: 1 },
    { type: 'number', value: 'Infinity' },
    { type: 'bigint', value: '1' },
    { type: 'string', value: 'NaN' },
    { type: 'string', value: '-0' },
    { type: 'array', value: [] },
    { type: 'object', value: [] },
  ])('treats %s as truthy', (value) => {
    expect(isConditionResultTruthy(value)).toBe(true);
  });
});
