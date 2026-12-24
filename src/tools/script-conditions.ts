import { ActionableError } from '../utils/errors.js';
import { unwrapBiDiValue } from '../utils/bidi-value.js';

export type WaitCondition =
  | { kind: 'expression'; expression: string }
  | {
      kind: 'selector';
      selector: string;
      state: 'attached' | 'visible' | 'hidden';
    }
  | { kind: 'text'; text: string; present: boolean }
  | { kind: 'url'; urlPattern: string };

const CONDITION_KEYS = ['expression', 'selector', 'text', 'urlPattern'] as const;
const SELECTOR_STATES = ['attached', 'visible', 'hidden'] as const;

type SelectorState = (typeof SELECTOR_STATES)[number];

function invalid(message: string): never {
  throw new ActionableError('INVALID_ARGUMENT', message, {
    fix: 'Pass exactly one non-empty selector, text, urlPattern, or expression, with only its supported modifiers.',
  });
}

function nonEmptyString(value: unknown, name: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    return invalid(`script.waitFor ${name} must be a non-empty string.`);
  }
  return value;
}

export function parseWaitCondition(args: Record<string, unknown>): WaitCondition {
  const presentKeys = CONDITION_KEYS.filter((key) => args[key] !== undefined);
  if (presentKeys.length !== 1) {
    return invalid('script.waitFor requires exactly one condition kind.');
  }
  const kind = presentKeys[0];
  if (args.state !== undefined && kind !== 'selector') {
    return invalid('script.waitFor state is valid only with selector.');
  }
  if (args.present !== undefined && kind !== 'text') {
    return invalid('script.waitFor present is valid only with text.');
  }

  if (kind === 'expression') {
    return { kind, expression: nonEmptyString(args.expression, kind) };
  }
  if (kind === 'selector') {
    const state = args.state ?? 'visible';
    if (typeof state !== 'string' || !SELECTOR_STATES.includes(state as SelectorState)) {
      return invalid('script.waitFor selector state must be attached, visible, or hidden.');
    }
    return {
      kind,
      selector: nonEmptyString(args.selector, kind),
      state: state as SelectorState,
    };
  }
  if (kind === 'text') {
    const present = args.present ?? true;
    if (typeof present !== 'boolean') {
      return invalid('script.waitFor text present must be a boolean.');
    }
    return { kind, text: nonEmptyString(args.text, kind), present };
  }
  if (kind === 'urlPattern') {
    return { kind: 'url', urlPattern: nonEmptyString(args.urlPattern, kind) };
  }
  return invalid('script.waitFor requires exactly one condition kind.');
}

export function conditionFunctionDeclaration(condition: WaitCondition): string {
  if (condition.kind === 'expression') {
    return `() => { try { return (${condition.expression}); } catch (e) { return { __error: String(e && e.message) }; } }`;
  }
  if (condition.kind === 'selector') {
    const selector = JSON.stringify(condition.selector);
    const state = JSON.stringify(condition.state);
    return `() => { try {
      const el = document.querySelector(${selector});
      const state = ${state};
      if (state === 'attached') return el !== null;
      const visible = () => {
        if (el === null || el.isConnected === false) return false;
        const view = document.defaultView;
        const style = view && view.getComputedStyle ? view.getComputedStyle(el) : null;
        if (style && (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse')) return false;
        if (typeof el.getClientRects === 'function' && el.getClientRects().length === 0) return false;
        const rect = el.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0;
      };
      return state === 'hidden' ? !visible() : visible();
    } catch (e) { return { __error: String(e && e.message) }; } }`;
  }
  if (condition.kind === 'text') {
    const text = JSON.stringify(condition.text);
    const present = JSON.stringify(condition.present);
    return `() => { try {
      const bodyText = document.body && typeof document.body.innerText === 'string' ? document.body.innerText : '';
      return bodyText.includes(${text}) === ${present};
    } catch (e) { return { __error: String(e && e.message) }; } }`;
  }
  const pattern = JSON.stringify(condition.urlPattern);
  return `() => { try { return location.href.includes(${pattern}); } catch (e) { return { __error: String(e && e.message) }; } }`;
}

export function isConditionResultTruthy(raw: unknown): boolean {
  if (raw !== null && typeof raw === 'object') {
    const record = raw as Record<string, unknown>;
    if (record.type === 'number' && (record.value === 'NaN' || record.value === '-0')) {
      return false;
    }
    if (record.type === 'bigint' && (record.value === '0' || record.value === 0)) {
      return false;
    }
  }
  return Boolean(unwrapBiDiValue(raw));
}
