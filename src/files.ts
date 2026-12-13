/**
 * Reads the shapes prompts actually have on disk into a PromptSpec. Nothing here touches the
 * file system: the caller passes the text and the file name, so the same code serves the CLI,
 * a test, and a caller that got the previous version out of `git show`.
 *
 * Four shapes are accepted, and each is recognised by something the file states rather than
 * by a guess about its contents:
 *
 * - a `.json` file with a string `source`: this module's own PromptSpec, optionally with a
 *   `version`,
 * - a `.json` file with a `system` field: an Anthropic Messages request, where the system
 *   prompt is a string or a list of text blocks,
 * - a `.json` file with a `messages` list: an OpenAI style request, where the system prompt is
 *   the one message with the role "system" or "developer",
 * - any other file: the template text itself, byte for byte.
 */
import { PromptGateError, quote } from './errors.js';
import type { PromptSpec, VariableDecl } from './template.js';

export type PromptFileShape = 'spec' | 'anthropic-request' | 'openai-request' | 'text';

export interface PromptFile {
  readonly spec: PromptSpec;
  readonly shape: PromptFileShape;
  /** The released version the file says it is. Only a spec file can carry one. */
  readonly version?: string;
  /** The tool definitions of a request file, as parsed. Carried so a caller can see they changed; never classified. */
  readonly tools?: unknown;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function refuse(filename: string, message: string): never {
  throw new PromptGateError('FILE_INVALID', `The prompt file ${quote(filename, 96)} ${message}`);
}

/** Joins the text blocks of a system prompt or message content exactly as written. */
function textOf(content: unknown, filename: string, what: string): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    let out = '';
    for (const block of content) {
      if (!isRecord(block) || block['type'] !== 'text' || typeof block['text'] !== 'string') {
        refuse(
          filename,
          `has ${what} containing a block that is not text. Only text can be classified, because an image or a document block has no template to walk. Remove the block from the file passed to the gate, or classify the text blocks on their own.`,
        );
      }
      out += block['text'];
    }
    return out;
  }
  return refuse(filename, `has ${what} that is neither a string nor a list of text blocks.`);
}

function variablesOf(
  declared: unknown,
  fallback: readonly VariableDecl[] | undefined,
  filename: string,
): readonly VariableDecl[] {
  if (declared === undefined) return fallback ?? [];
  if (!Array.isArray(declared)) {
    refuse(filename, 'has a "variables" field that is not a list. Declare each variable as { "name": ..., "required": ... }.');
  }
  return declared as readonly VariableDecl[];
}

/**
 * Turns the text of a prompt file into a PromptSpec.
 *
 * `variables` is the contract to use when the file does not declare one itself, which is every
 * shape except a spec file with its own `variables`. It is never inferred from the template:
 * whether a variable is required or optional with a default is what decides the verdict, and
 * the template alone does not say which.
 */
export function parsePromptFile(text: string, filename: string, variables?: readonly VariableDecl[]): PromptFile {
  if (!filename.toLowerCase().endsWith('.json')) {
    return { spec: { source: text, variables: variables ?? [] }, shape: 'text' };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    refuse(filename, `is not valid JSON (${(error as Error).message}). A template kept as plain text needs a name that does not end in ".json".`);
  }
  if (!isRecord(parsed)) {
    refuse(filename, 'is JSON but not an object. Expected a prompt spec with a "source", or a request with a "system" or "messages" field.');
  }

  if (typeof parsed['source'] === 'string') {
    const version = parsed['version'];
    if (version !== undefined && typeof version !== 'string') {
      refuse(filename, 'has a "version" that is not a string. Write it as "major.minor.patch", for example "1.4.2".');
    }
    return {
      spec: { source: parsed['source'], variables: variablesOf(parsed['variables'], variables, filename) },
      shape: 'spec',
      ...(version === undefined ? {} : { version }),
    };
  }

  if (parsed['system'] !== undefined) {
    return {
      spec: { source: textOf(parsed['system'], filename, 'a "system" field'), variables: variables ?? [] },
      shape: 'anthropic-request',
      ...(parsed['tools'] === undefined ? {} : { tools: parsed['tools'] }),
    };
  }

  if (Array.isArray(parsed['messages'])) {
    const system = parsed['messages'].filter(
      (m) => isRecord(m) && (m['role'] === 'system' || m['role'] === 'developer'),
    ) as Record<string, unknown>[];
    const only = system[0];
    if (only === undefined) {
      refuse(filename, 'has a "messages" list with no "system" or "developer" message, so there is no system prompt to classify.');
    }
    if (system.length > 1) {
      refuse(
        filename,
        `has ${system.length} system or developer messages. Joining them with a newline, a blank line, or nothing gives three different prompts, and picking one would hide that choice from the gate. Pass a file with one.`,
      );
    }
    return {
      spec: { source: textOf(only['content'], filename, 'a system message'), variables: variables ?? [] },
      shape: 'openai-request',
      ...(parsed['tools'] === undefined ? {} : { tools: parsed['tools'] }),
    };
  }

  return refuse(
    filename,
    'is a JSON object with none of "source", "system", or "messages". Expected a prompt spec { "source", "variables" }, an Anthropic request with "system", or an OpenAI style request with "messages".',
  );
}
