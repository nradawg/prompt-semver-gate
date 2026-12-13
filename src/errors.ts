/**
 * Every refusal in this module carries a machine-readable code plus a full sentence
 * explaining what went wrong, why it matters, and what to do. The codes exist because
 * a release gate is usually wired into CI, and CI needs to tell "your template does not
 * parse" apart from "your edit is a major bump" without string matching.
 */
export type PromptGateErrorCode =
  | 'TEMPLATE_SYNTAX'
  | 'TEMPLATE_UNBALANCED'
  | 'CONTRACT_INVALID'
  | 'BINDING_INVALID'
  | 'PATH_LIMIT'
  | 'VERSION_INVALID'
  | 'FILE_INVALID'
  | 'USAGE';

export class PromptGateError extends Error {
  readonly code: PromptGateErrorCode;

  constructor(code: PromptGateErrorCode, message: string) {
    super(message);
    this.name = 'PromptGateError';
    this.code = code;
    // Subclassing Error across the ES2022 downlevel targets that consumers may compile to
    // can break instanceof, and callers are expected to branch on the error type in a
    // release gate, so the prototype is restored explicitly.
    Object.setPrototypeOf(this, PromptGateError.prototype);
  }
}

export function positionOf(source: string, offset: number): { line: number; column: number } {
  let line = 1;
  let column = 1;
  const stop = Math.min(Math.max(offset, 0), source.length);
  for (let i = 0; i < stop; i++) {
    if (source[i] === '\n') {
      line += 1;
      column = 1;
    } else {
      column += 1;
    }
  }
  return { line, column };
}

/** Renders a source offset as "line 3, column 12" for error messages. */
export function at(source: string, offset: number): string {
  const p = positionOf(source, offset);
  return `line ${p.line}, column ${p.column}`;
}

/**
 * Quotes a fragment for an error or a verdict message with whitespace made visible.
 * Whitespace is the whole point of several verdicts in this module, so a message that
 * prints a raw newline and lets the reader guess would defeat the classification.
 */
export function quote(text: string, limit = 48): string {
  const clipped = text.length > limit ? `${text.slice(0, limit)}...` : text;
  const escaped = clipped
    .replace(/\\/g, '\\\\')
    .replace(/\n/g, '\\n')
    .replace(/\r/g, '\\r')
    .replace(/\t/g, '\\t')
    .replace(/"/g, '\\"');
  return `"${escaped}"`;
}
