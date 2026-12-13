/**
 * The gate as a command, so a pull request can fail on it.
 *
 *   prompt-semver-gate <before> <after> [--max patch|minor|major] [--from 1.4.2] [--to 1.5.0]
 *   prompt-semver-gate --base origin/main <file> [--max patch|minor|major]
 *
 * Exit codes are the interface, because CI branches on them and nothing else:
 *
 *   0  the edit is within what was allowed
 *   1  the edit needs a larger bump than `--max` allows or than the declared version gives it
 *   2  the gate could not classify: a file would not read or parse, or the arguments are wrong
 *
 * 1 and 2 are kept apart on purpose. "Your edit is a major" is a decision for the author, and
 * "your template does not parse" is a broken build, and a pipeline that cannot tell them apart
 * ends up treating both as noise.
 */
import { PromptGateError, quote } from './errors.js';
import { classifyEdit, nextVersion, type Bump, type Fixture, type Verdict } from './classify.js';
import { parsePromptFile } from './files.js';
import type { VariableDecl } from './template.js';

export interface CliIo {
  readonly readFile: (path: string) => string;
  /** Returns the contents of `path` as of a git ref. Needed only for `--base`. */
  readonly gitShow?: (ref: string, path: string) => string;
  readonly stdout: (text: string) => void;
  readonly stderr: (text: string) => void;
}

export interface GateResult {
  readonly ok: boolean;
  /** One sentence per way the edit exceeds what was allowed. Empty when `ok`. */
  readonly failures: readonly string[];
}

const RANK: Record<Bump, number> = { none: 0, patch: 1, minor: 2, major: 3 };

export const USAGE = `Usage: prompt-semver-gate <before> <after> [options]
       prompt-semver-gate --base <git-ref> <file> [options]

Classifies the edit from <before> to <after> as patch, minor, or major.
With --base, <before> is <file> as it was at that git ref.
A file is a prompt spec (.json with "source" and "variables"), an Anthropic or
OpenAI style request (.json with "system" or "messages"), or plain template text.

Options:
  --base <git-ref>    compare <file> against its contents at this ref
  --vars <file>       JSON list of variable declarations, for files that carry none
  --fixtures <file>   JSON list of { "name", "bindings" } call sites
  --max <bump>        fail when the edit is larger than none, patch, minor, or major
  --from <version>    version of <before>; defaults to its "version" field
  --to <version>      version of <after>; fail when it is lower than the edit requires
  --ignore-tools      classify the system prompt of two requests whose "tools" differ
  --max-paths <n>     refuse rather than sample above this many render paths (default 256)
  --json              print the verdict as JSON
  -h, --help          print this text

Exit codes: 0 within what was allowed, 1 the edit needs a larger bump, 2 could not classify.
`;

function parts(version: string): [number, number, number] {
  // nextVersion is the one place that knows what a version looks like, so it validates here too.
  const [major, minor, patch] = nextVersion(version, 'none').split('.').map(Number);
  return [major ?? 0, minor ?? 0, patch ?? 0];
}

function isLower(a: string, b: string): boolean {
  const x = parts(a);
  const y = parts(b);
  for (let i = 0; i < 3; i++) {
    if (x[i] !== y[i]) return (x[i] ?? 0) < (y[i] ?? 0);
  }
  return false;
}

/**
 * Decides whether a verdict is acceptable. Two independent checks, either of which can fail:
 * the bump is larger than `max`, or the version the new file declares is lower than the one
 * this edit has to be released as.
 */
export function gate(verdict: Verdict, allowed: { max?: Bump; from?: string; to?: string } = {}): GateResult {
  const failures: string[] = [];
  if (allowed.max !== undefined && RANK[verdict.bump] > RANK[allowed.max]) {
    failures.push(`This edit is a ${verdict.bump} and the gate allows at most a ${allowed.max}.`);
  }
  if (allowed.to !== undefined && allowed.from !== undefined) {
    const required = nextVersion(allowed.from, verdict.bump);
    if (isLower(allowed.to, required)) {
      failures.push(
        `This edit is a ${verdict.bump}, so ${allowed.from} has to be released as at least ${required}, and the new version is declared as ${allowed.to}.`,
      );
    }
  }
  return { ok: failures.length === 0, failures };
}

interface Args {
  files: string[];
  base?: string;
  vars?: string;
  fixtures?: string;
  max?: Bump;
  from?: string;
  to?: string;
  maxPaths?: number;
  ignoreTools: boolean;
  json: boolean;
  help: boolean;
}

function usage(message: string): never {
  throw new PromptGateError('USAGE', message);
}

function parseArgs(argv: readonly string[]): Args {
  const args: Args = { files: [], ignoreTools: false, json: false, help: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] as string;
    const value = (): string => {
      const next = argv[++i];
      if (next === undefined) usage(`The option ${arg} needs a value.`);
      return next;
    };
    switch (arg) {
      case '-h':
      case '--help':
        args.help = true;
        break;
      case '--json':
        args.json = true;
        break;
      case '--ignore-tools':
        args.ignoreTools = true;
        break;
      case '--base':
        args.base = value();
        break;
      case '--vars':
        args.vars = value();
        break;
      case '--fixtures':
        args.fixtures = value();
        break;
      case '--from':
        args.from = value();
        break;
      case '--to':
        args.to = value();
        break;
      case '--max': {
        const max = value();
        if (!(max in RANK)) usage(`The value ${quote(max)} for --max is not one of none, patch, minor, major.`);
        args.max = max as Bump;
        break;
      }
      case '--max-paths': {
        const n = Number(value());
        if (!Number.isInteger(n) || n < 1) usage('The value for --max-paths has to be a positive whole number.');
        args.maxPaths = n;
        break;
      }
      default:
        if (arg.startsWith('-')) usage(`The option ${quote(arg)} is not one this command knows.`);
        args.files.push(arg);
    }
  }
  return args;
}

function readJsonList<T>(io: CliIo, path: string, what: string): readonly T[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(io.readFile(path));
  } catch (error) {
    throw new PromptGateError('FILE_INVALID', `The ${what} file ${quote(path, 96)} could not be read as JSON (${(error as Error).message}).`);
  }
  if (!Array.isArray(parsed)) {
    throw new PromptGateError('FILE_INVALID', `The ${what} file ${quote(path, 96)} has to contain a JSON list.`);
  }
  return parsed as readonly T[];
}

function readPrompt(io: CliIo, path: string, variables: readonly VariableDecl[] | undefined, ref?: string) {
  let text: string;
  try {
    if (ref === undefined) {
      text = io.readFile(path);
    } else {
      if (io.gitShow === undefined) throw new Error('reading from git is not available here');
      text = io.gitShow(ref, path);
    }
  } catch (error) {
    const where = ref === undefined ? '' : ` at ${quote(ref)}`;
    // Only the first line: a failed git command repeats itself across several.
    const why = (error as Error).message.trim().split('\n')[0] ?? '';
    throw new PromptGateError(
      'FILE_INVALID',
      `The prompt file ${quote(path, 96)}${where} could not be read (${why}).${ref === undefined ? '' : ' If the file is new on this branch it has no previous version to break, so there is nothing to gate: skip it.'}`,
    );
  }
  return parsePromptFile(text, path, variables);
}

/** JSON with object keys sorted, so two files that differ only in key order compare equal. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (typeof value === 'object' && value !== null) {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonical(record[key])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

function report(verdict: Verdict, result: GateResult): string {
  const lines: string[] = [];
  lines.push(verdict.nextVersion === undefined ? `${verdict.bump}` : `${verdict.bump} (release as ${verdict.nextVersion})`);
  for (const reason of verdict.reasons) {
    const when = reason.conditions.length === 0 ? '' : ` [when ${reason.conditions.join(' and ')}]`;
    lines.push(`  ${reason.severity} ${reason.code}${when}`);
    lines.push(`    ${reason.message}`);
  }
  const shape = verdict.renderShape;
  lines.push(
    `  shared prefix: ${shape.sharedPrefixChars} chars${shape.prefixCacheInvalidated ? ', prefix cache invalidated' : ''}; paths compared: ${verdict.pathsCompared}`,
  );
  if (verdict.fixtures !== undefined) {
    const f = verdict.fixtures;
    lines.push(
      `  fixtures: ${f.total} supplied, ${f.renderedDifferently} render differently, ${f.pathsCovered} of ${f.pathsTotal} paths covered, ${f.majorsNoFixtureWitnesses} major finding(s) no fixture exposes`,
    );
  }
  for (const failure of result.failures) lines.push(`FAIL ${failure}`);
  return `${lines.join('\n')}\n`;
}

/** Runs the command and returns its exit code. It never calls process.exit, so it can be tested. */
export function run(argv: readonly string[], io: CliIo): number {
  try {
    const args = parseArgs(argv);
    if (args.help) {
      io.stdout(USAGE);
      return 0;
    }
    if (args.base === undefined && args.files.length !== 2) {
      usage(`Expected two files, the previous version and the new one, and got ${args.files.length}.`);
    }
    if (args.base !== undefined && args.files.length !== 1) {
      usage(`With --base, expected the one file to compare against that ref, and got ${args.files.length}.`);
    }
    const variables = args.vars === undefined ? undefined : readJsonList<VariableDecl>(io, args.vars, 'variables');
    const beforePath = args.files[0] as string;
    const afterPath = args.files[args.base === undefined ? 1 : 0] as string;
    const before = readPrompt(io, beforePath, variables, args.base);
    const after = readPrompt(io, afterPath, variables);
    if (!args.ignoreTools && canonical(before.tools ?? []) !== canonical(after.tools ?? [])) {
      throw new PromptGateError(
        'FILE_INVALID',
        'The two request files carry different "tools". Every call site now sends different tool definitions, which is a major by the same rule as any other changed byte, but this command classifies the system prompt only and cannot say which tool changed or how. Reporting a verdict for the system prompt alone would put a smaller bump on a larger change. Treat the edit as a major, or pass --ignore-tools to classify the system prompt on its own.',
      );
    }
    const from = args.from ?? before.version;
    const to = args.to ?? after.version;

    const verdict = classifyEdit(before.spec, after.spec, {
      ...(args.maxPaths === undefined ? {} : { maxPaths: args.maxPaths }),
      ...(args.fixtures === undefined ? {} : { fixtures: readJsonList<Fixture>(io, args.fixtures, 'fixtures') }),
      ...(from === undefined ? {} : { fromVersion: from }),
    });
    const result = gate(verdict, {
      ...(args.max === undefined ? {} : { max: args.max }),
      ...(from === undefined ? {} : { from }),
      ...(to === undefined ? {} : { to }),
    });

    io.stdout(args.json ? `${JSON.stringify({ ...verdict, gate: result }, null, 2)}\n` : report(verdict, result));
    return result.ok ? 0 : 1;
  } catch (error) {
    if (error instanceof PromptGateError) {
      io.stderr(`${error.code}: ${error.message}\n`);
      if (error.code === 'USAGE') io.stderr(USAGE);
      return 2;
    }
    throw error;
  }
}
