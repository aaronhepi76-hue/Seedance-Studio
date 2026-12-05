/**
 * Prototype-pollution-hardened {{...}} template interpolator and recursive-descent
 * boolean/comparison expression evaluator. ZERO eval / ZERO new Function.
 */

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export class UnsafeTemplatePathError extends Error {
  public readonly key: string;
  constructor(key: string) {
    super(`Blocked access to forbidden property "${key}" in workflow template expression.`);
    this.name = 'UnsafeTemplatePathError';
    this.key = key;
  }
}

export class ExpressionSyntaxError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ExpressionSyntaxError';
  }
}

type TokenType =
  | 'OR'
  | 'AND'
  | 'EQ'
  | 'NEQ'
  | 'LT'
  | 'LTE'
  | 'GT'
  | 'GTE'
  | 'NOT'
  | 'LPAREN'
  | 'RPAREN'
  | 'STRING'
  | 'NUMBER'
  | 'BOOLEAN'
  | 'NULL'
  | 'IDENT'
  | 'EOF';

interface Token {
  type: TokenType;
  value: string;
}

function tokenize(expr: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  const len = expr.length;

  while (i < len) {
    const ch = expr[i]!;
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }
    if (ch === '|' && expr[i + 1] === '|') {
      tokens.push({ type: 'OR', value: '||' });
      i += 2;
      continue;
    }
    if (ch === '&' && expr[i + 1] === '&') {
      tokens.push({ type: 'AND', value: '&&' });
      i += 2;
      continue;
    }
    if (ch === '=' && expr[i + 1] === '=') {
      tokens.push({ type: 'EQ', value: '==' });
      i += 2;
      continue;
    }
    if (ch === '!' && expr[i + 1] === '=') {
      tokens.push({ type: 'NEQ', value: '!=' });
      i += 2;
      continue;
    }
    if (ch === '<' && expr[i + 1] === '=') {
      tokens.push({ type: 'LTE', value: '<=' });
      i += 2;
      continue;
    }
    if (ch === '>' && expr[i + 1] === '=') {
      tokens.push({ type: 'GTE', value: '>=' });
      i += 2;
      continue;
    }
    if (ch === '<') {
      tokens.push({ type: 'LT', value: '<' });
      i += 1;
      continue;
    }
    if (ch === '>') {
      tokens.push({ type: 'GT', value: '>' });
      i += 1;
      continue;
    }
    if (ch === '!') {
      tokens.push({ type: 'NOT', value: '!' });
      i += 1;
      continue;
    }
    if (ch === '(') {
      tokens.push({ type: 'LPAREN', value: '(' });
      i += 1;
      continue;
    }
    if (ch === ')') {
      tokens.push({ type: 'RPAREN', value: ')' });
      i += 1;
      continue;
    }
    if (ch === "'" || ch === '"') {
      const quote = ch;
      i += 1;
      let str = '';
      while (i < len && expr[i] !== quote) {
        if (expr[i] === '\\' && i + 1 < len) {
          i += 1;
          str += expr[i]!;
        } else {
          str += expr[i]!;
        }
        i += 1;
      }
      if (i >= len) {
        throw new ExpressionSyntaxError('Unterminated string literal in workflow expression');
      }
      i += 1; // closing quote
      tokens.push({ type: 'STRING', value: str });
      continue;
    }
    if (/[0-9]/.test(ch) || (ch === '-' && /[0-9]/.test(expr[i + 1] ?? ''))) {
      const start = i;
      if (ch === '-') i += 1;
      while (i < len && /[0-9.]/.test(expr[i]!)) i += 1;
      tokens.push({ type: 'NUMBER', value: expr.slice(start, i) });
      continue;
    }
    if (/[A-Za-z_$]/.test(ch)) {
      const start = i;
      while (i < len) {
        const cur = expr[i]!;
        if (cur === '[') {
          i += 1;
          if (i < len && (expr[i] === "'" || expr[i] === '"')) {
            const q = expr[i]!;
            i += 1;
            while (i < len && expr[i] !== q) {
              if (expr[i] === '\\' && i + 1 < len) {
                i += 2;
              } else {
                i += 1;
              }
            }
            if (i >= len) {
              throw new ExpressionSyntaxError(
                `Unterminated quoted bracket key in expression "${expr}"`
              );
            }
            i += 1; // closing quote
            if (i >= len || expr[i] !== ']') {
              throw new ExpressionSyntaxError(
                `Expected closing "]" after quoted key in expression "${expr}"`
              );
            }
            i += 1; // closing bracket
            continue;
          }
          while (i < len && expr[i] !== ']') {
            if (!/[0-9]/.test(expr[i]!)) {
              throw new ExpressionSyntaxError(
                `Invalid bracket accessor character "${expr[i]}" in expression "${expr}"`
              );
            }
            i += 1;
          }
          if (i >= len || expr[i] !== ']') {
            throw new ExpressionSyntaxError(`Unterminated "[" in expression "${expr}"`);
          }
          i += 1; // closing bracket
          continue;
        }
        if (/[A-Za-z0-9_$.-]/.test(cur)) {
          i += 1;
          continue;
        }
        break;
      }
      const word = expr.slice(start, i);
      if (word === 'true' || word === 'false') {
        tokens.push({ type: 'BOOLEAN', value: word });
      } else if (word === 'null') {
        tokens.push({ type: 'NULL', value: word });
      } else {
        tokens.push({ type: 'IDENT', value: word });
      }
      continue;
    }
    throw new ExpressionSyntaxError(`Unexpected character "${ch}" in expression "${expr}"`);
  }

  tokens.push({ type: 'EOF', value: '' });
  return tokens;
}

export function resolvePath(pathExpr: string, scope: Record<string, unknown>): unknown {
  // Split dotted & bracket paths like steps.parse.output.scenes[0].sceneId
  const segments: string[] = [];
  const regex = /([^.[\]]+)|\[(\d+|'[^']*'|"[^"]*")\]/g;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(pathExpr)) !== null) {
    if (match[1] !== undefined) {
      segments.push(match[1]);
    } else if (match[2] !== undefined) {
      const raw = match[2];
      if ((raw.startsWith("'") && raw.endsWith("'")) || (raw.startsWith('"') && raw.endsWith('"'))) {
        segments.push(raw.slice(1, -1));
      } else {
        segments.push(raw);
      }
    }
  }

  let current: unknown = scope;
  for (const seg of segments) {
    if (FORBIDDEN_KEYS.has(seg)) {
      throw new UnsafeTemplatePathError(seg);
    }
    if (current === null || current === undefined) return undefined;
    if (typeof current === 'string' && seg === 'length') {
      current = current.length;
      continue;
    }
    if (Array.isArray(current)) {
      if (seg === 'length') {
        current = current.length;
        continue;
      }
      const idx = Number.parseInt(seg, 10);
      if (!Number.isNaN(idx) && idx >= 0 && idx < current.length) {
        current = current[idx];
      } else {
        return undefined;
      }
      continue;
    }
    if (typeof current === 'object') {
      const rec = current as Record<string, unknown>;
      if (Object.prototype.hasOwnProperty.call(rec, seg)) {
        current = rec[seg];
      } else {
        return undefined;
      }
      continue;
    }
    return undefined;
  }

  return current;
}

/**
 * Evaluates a workflow expression (bare or wrapped in {{ ... }}) using a pure recursive-descent parser.
 */
export function evaluateExpression(
  rawExpr: string,
  scope: Record<string, unknown>
): unknown {
  let expr = rawExpr.trim();
  const wrapped = expr.match(/^\{\{\s*([\s\S]+?)\s*\}\}$/);
  if (wrapped) {
    expr = wrapped[1]!.trim();
  }
  if (!expr) return undefined;

  const tokens = tokenize(expr);
  let pos = 0;

  const peek = () => tokens[pos]!;
  const consume = () => tokens[pos++]!;

  const parseOr = (): unknown => {
    let left = parseAnd();
    while (peek().type === 'OR') {
      consume();
      const right = parseAnd();
      left = Boolean(left) || Boolean(right);
    }
    return left;
  };

  const parseAnd = (): unknown => {
    let left = parseEq();
    while (peek().type === 'AND') {
      consume();
      const right = parseEq();
      left = Boolean(left) && Boolean(right);
    }
    return left;
  };

  const parseEq = (): unknown => {
    let left = parseRel();
    while (peek().type === 'EQ' || peek().type === 'NEQ') {
      const op = consume().type;
      const right = parseRel();
      left = op === 'EQ' ? left === right : left !== right;
    }
    return left;
  };

  const parseRel = (): unknown => {
    let left = parseUnary();
    while (
      peek().type === 'LT' ||
      peek().type === 'LTE' ||
      peek().type === 'GT' ||
      peek().type === 'GTE'
    ) {
      const op = consume().type;
      const right = parseUnary();
      const lNum = Number(left);
      const rNum = Number(right);
      if (op === 'LT') left = lNum < rNum;
      else if (op === 'LTE') left = lNum <= rNum;
      else if (op === 'GT') left = lNum > rNum;
      else left = lNum >= rNum;
    }
    return left;
  };

  const parseUnary = (): unknown => {
    if (peek().type === 'NOT') {
      consume();
      return !Boolean(parseUnary());
    }
    return parsePrimary();
  };

  const parsePrimary = (): unknown => {
    const tok = peek();
    if (tok.type === 'LPAREN') {
      consume();
      const val = parseOr();
      if (peek().type !== 'RPAREN') {
        throw new ExpressionSyntaxError(`Expected ")" in expression "${expr}"`);
      }
      consume();
      return val;
    }
    if (tok.type === 'STRING') {
      consume();
      return tok.value;
    }
    if (tok.type === 'NUMBER') {
      consume();
      return Number(tok.value);
    }
    if (tok.type === 'BOOLEAN') {
      consume();
      return tok.value === 'true';
    }
    if (tok.type === 'NULL') {
      consume();
      return null;
    }
    if (tok.type === 'IDENT') {
      consume();
      return resolvePath(tok.value, scope);
    }
    throw new ExpressionSyntaxError(
      `Unexpected token "${tok.value || tok.type}" in expression "${expr}"`
    );
  };

  const result = parseOr();
  if (peek().type !== 'EOF') {
    throw new ExpressionSyntaxError(
      `Unexpected trailing token "${peek().value}" in expression "${expr}"`
    );
  }
  return result;
}

/**
 * Recursively resolves {{...}} templates inside strings, arrays, and plain objects.
 * Single-mustache strings preserve their native JS type (array, object, number, boolean, null).
 */
export function resolveTemplateValue(
  value: unknown,
  scope: Record<string, unknown>
): unknown {
  if (typeof value === 'string') {
    const exactMatch = value.match(/^\{\{\s*([^{}]+?)\s*\}\}$/);
    if (exactMatch) {
      return evaluateExpression(exactMatch[1]!, scope);
    }
    if (!value.includes('{{')) return value;
    return value.replace(/\{\{\s*([^{}]+?)\s*\}\}/g, (_m, inner: string) => {
      const resolved = evaluateExpression(inner, scope);
      if (resolved === null || resolved === undefined) return '';
      return typeof resolved === 'object' ? JSON.stringify(resolved) : String(resolved);
    });
  }

  if (Array.isArray(value)) {
    return value.map((item) => resolveTemplateValue(item, scope));
  }

  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (FORBIDDEN_KEYS.has(k)) continue;
      out[k] = resolveTemplateValue(v, scope);
    }
    return out;
  }

  return value;
}
