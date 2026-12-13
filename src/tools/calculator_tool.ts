import { BaseTool, type BaseToolConfig } from "./base";
import type { ToolResult } from "../schema/types";

/**
 * CalculatorTool — evaluates mathematical expressions safely.
 * Supports arithmetic, basic math functions, and constants.
 *
 * @example
 * const calc = new CalculatorTool()
 * const result = await calc.run("(2 + 3) * 4 / 2")
 * // "10"
 */
const MATH_FUNCTIONS: Record<string, (...args: number[]) => number> = {
  abs: Math.abs,
  ceil: Math.ceil,
  floor: Math.floor,
  round: Math.round,
  sqrt: Math.sqrt,
  pow: Math.pow,
  log: Math.log,
  log2: Math.log2,
  log10: Math.log10,
  sin: Math.sin,
  cos: Math.cos,
  tan: Math.tan,
  min: Math.min,
  max: Math.max
};

const MATH_CONSTANTS: Record<string, number> = {
  PI: Math.PI,
  E: Math.E
};

type Token =
  | { type: "number"; value: number }
  | { type: "ident"; value: string }
  | { type: "op"; value: string }
  | { type: "lparen" }
  | { type: "rparen" }
  | { type: "comma" };

function tokenize(expression: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  while (i < expression.length) {
    const ch = expression[i]!;
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    if ((ch >= "0" && ch <= "9") || (ch === "." && i + 1 < expression.length && expression[i + 1]! >= "0" && expression[i + 1]! <= "9")) {
      const match = /^(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?/.exec(expression.slice(i));
      if (!match) throw new Error(`Invalid number at position ${i}`);
      const value = Number(match[0]);
      if (!Number.isFinite(value)) throw new Error(`Number out of range: ${match[0]}`);
      tokens.push({ type: "number", value });
      i += match[0].length;
      continue;
    }
    if (/[A-Za-z_]/.test(ch)) {
      const match = /^[A-Za-z_][A-Za-z0-9_.]*/.exec(expression.slice(i));
      if (!match) throw new Error(`Invalid identifier at position ${i}`);
      tokens.push({ type: "ident", value: match[0] });
      i += match[0].length;
      continue;
    }
    if (ch === "*" && expression[i + 1] === "*") {
      tokens.push({ type: "op", value: "**" });
      i += 2;
      continue;
    }
    if ("+-*/%^".includes(ch)) {
      tokens.push({ type: "op", value: ch === "^" ? "**" : ch });
      i++;
      continue;
    }
    if (ch === "(") {
      tokens.push({ type: "lparen" });
      i++;
      continue;
    }
    if (ch === ")") {
      tokens.push({ type: "rparen" });
      i++;
      continue;
    }
    if (ch === ",") {
      tokens.push({ type: "comma" });
      i++;
      continue;
    }
    throw new Error(`Unexpected character "${ch}" at position ${i}`);
  }
  return tokens;
}

export function evaluateMathExpression(expression: string): number {
  const cleaned = expression.trim();
  if (!cleaned || cleaned.length > 2000) {
    throw new Error("Invalid expression");
  }
  const tokens = tokenize(cleaned);
  let pos = 0;
  let depth = 0;
  const MAX_DEPTH = 64;

  const peek = (): Token | undefined => tokens[pos];
  const consume = (): Token => {
    const token = tokens[pos++];
    if (!token) throw new Error("Unexpected end of expression");
    return token;
  };

  function parseExpression(): number {
    let left = parseTerm();
    while (peek()?.type === "op" && (peek() as { type: "op"; value: string }).value.match(/^[+-]$/)) {
      const op = (consume() as { type: "op"; value: string }).value;
      const right = parseTerm();
      left = op === "+" ? left + right : left - right;
    }
    return left;
  }

  function parseTerm(): number {
    let left = parseUnary();
    while (peek()?.type === "op" && ["*", "/", "%"].includes((peek() as { type: "op"; value: string }).value)) {
      const op = (consume() as { type: "op"; value: string }).value;
      const right = parseUnary();
      if (op === "*") left *= right;
      else if (op === "/") left /= right;
      else left %= right;
    }
    return left;
  }

  function parseUnary(): number {
    if (peek()?.type === "op" && ((peek() as { type: "op"; value: string }).value === "+" || (peek() as { type: "op"; value: string }).value === "-")) {
      const op = (consume() as { type: "op"; value: string }).value;
      const value = parseUnary();
      return op === "-" ? -value : value;
    }
    return parsePower();
  }

  function parsePower(): number {
    const base = parsePrimary();
    if (peek()?.type === "op" && (peek() as { type: "op"; value: string }).value === "**") {
      consume();
      const exponent = parseUnary();
      return Math.pow(base, exponent);
    }
    return base;
  }

  function parsePrimary(): number {
    if (++depth > MAX_DEPTH) throw new Error("Expression nesting too deep");
    try {
      const token = peek();
      if (!token) throw new Error("Unexpected end of expression");
      if (token.type === "number") {
        consume();
        return token.value;
      }
      if (token.type === "lparen") {
        consume();
        const value = parseExpression();
        if (peek()?.type !== "rparen") throw new Error("Missing closing parenthesis");
        consume();
        return value;
      }
      if (token.type === "ident") {
        consume();
        const name = token.value.startsWith("Math.") ? token.value.slice(5) : token.value;
        if (peek()?.type === "lparen") {
          const fn = Object.prototype.hasOwnProperty.call(MATH_FUNCTIONS, name) ? MATH_FUNCTIONS[name] : undefined;
          if (!fn) throw new Error(`Unsupported function: ${token.value}`);
          consume();
          const args: number[] = [];
          if (peek()?.type !== "rparen") {
            args.push(parseExpression());
            while (peek()?.type === "comma") {
              consume();
              args.push(parseExpression());
            }
          }
          if (peek()?.type !== "rparen") throw new Error("Missing closing parenthesis");
          consume();
          return fn(...args);
        }
        if (Object.prototype.hasOwnProperty.call(MATH_CONSTANTS, name)) {
          return MATH_CONSTANTS[name]!;
        }
        throw new Error(`Unsupported identifier: ${token.value}`);
      }
      throw new Error("Unexpected token in expression");
    } finally {
      depth--;
    }
  }

  const result = parseExpression();
  if (pos < tokens.length) {
    throw new Error("Unexpected trailing tokens in expression");
  }
  return result;
}

export class CalculatorTool extends BaseTool {
  name = "calculator";
  description =
    "Useful for evaluating mathematical expressions. Input should be a valid math expression. " +
    "Supports: +, -, *, /, **, %, parentheses, Math.sqrt(), Math.abs(), Math.pow(), Math.PI, Math.E, " +
    "Math.floor(), Math.ceil(), Math.round(), Math.log(), Math.sin(), Math.cos(), Math.tan().";

  constructor(config: BaseToolConfig = {}) {
    super(config);
  }

  async call(input: string): Promise<ToolResult> {
    const cleaned = input.trim();
    if (!cleaned) {
      return {
        output: "Error: empty or invalid expression",
        error: "Invalid expression"
      };
    }

    try {
      const result = evaluateMathExpression(cleaned);

      if (typeof result !== "number" || !isFinite(result)) {
        return {
          output: `Result is not a finite number: ${String(result)}`,
          error: "Non-finite result"
        };
      }

      // Format result: remove trailing zeros for cleanliness
      const formatted =
        Number.isInteger(result)
          ? result.toString()
          : parseFloat(result.toFixed(10)).toString();

      return { output: formatted };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return {
        output: `Error evaluating expression: ${message}`,
        error: message
      };
    }
  }
}
