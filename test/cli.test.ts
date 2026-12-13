import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { PromptGateError, classifyEdit, gate, parsePromptFile, run, type CliIo } from '../src/index.js';

function codeOf(fn: () => unknown): string {
  try {
    fn();
  } catch (error) {
    if (error instanceof PromptGateError) return error.code;
    throw error;
  }
  return 'NO_ERROR';
}

const VARS = [
  { name: 'question', required: true },
  { name: 'verbose', required: false, default: '' },
];

function cli(files: Record<string, string>, argv: string[]): { code: number; out: string; err: string } {
  let out = '';
  let err = '';
  const io: CliIo = {
    readFile: (path) => {
      const text = files[path];
      if (text === undefined) throw new Error(`ENOENT: ${path}`);
      return text;
    },
    stdout: (text) => {
      out += text;
    },
    stderr: (text) => {
      err += text;
    },
  };
  return { code: run(argv, io), out, err };
}

const spec = (source: string, version?: string): string =>
  JSON.stringify({ ...(version === undefined ? {} : { version }), source, variables: VARS });

describe('parsePromptFile', () => {
  it('reads a spec file with its own contract and version', () => {
    const file = parsePromptFile(spec('Q: {{question}}', '1.2.3'), 'p.json');
    expect(file.shape).toBe('spec');
    expect(file.version).toBe('1.2.3');
    expect(file.spec).toEqual({ source: 'Q: {{question}}', variables: VARS });
  });

  it('takes plain text byte for byte, trailing newline included', () => {
    const file = parsePromptFile('Q: {{question}}\n', 'p.md', VARS);
    expect(file.shape).toBe('text');
    expect(file.spec.source).toBe('Q: {{question}}\n');
    expect(file.version).toBeUndefined();
  });

  it('never infers a contract from the template', () => {
    const file = parsePromptFile('Q: {{question}}', 'p.txt');
    expect(file.spec.variables).toEqual([]);
    expect(codeOf(() => classifyEdit(file.spec, file.spec))).toBe('CONTRACT_INVALID');
  });

  it('reads the system prompt of an Anthropic request as a string or as text blocks', () => {
    const asString = JSON.stringify({ model: 'm', system: 'Be brief.\n', messages: [] });
    const asBlocks = JSON.stringify({
      system: [
        { type: 'text', text: 'Be brief.' },
        { type: 'text', text: '\n', cache_control: { type: 'ephemeral' } },
      ],
    });
    expect(parsePromptFile(asString, 'a.json').spec.source).toBe('Be brief.\n');
    expect(parsePromptFile(asBlocks, 'a.json').spec.source).toBe('Be brief.\n');
    expect(parsePromptFile(asBlocks, 'a.json').shape).toBe('anthropic-request');
  });

  it('reads the single system or developer message of an OpenAI style request', () => {
    const request = (role: string): string =>
      JSON.stringify({ messages: [{ role, content: 'Be brief.' }, { role: 'user', content: 'Hi' }] });
    expect(parsePromptFile(request('system'), 'o.json').spec.source).toBe('Be brief.');
    expect(parsePromptFile(request('developer'), 'o.json').shape).toBe('openai-request');
  });

  it('refuses two system messages rather than choosing how to join them', () => {
    const two = JSON.stringify({
      messages: [
        { role: 'system', content: 'A' },
        { role: 'developer', content: 'B' },
      ],
    });
    expect(codeOf(() => parsePromptFile(two, 'o.json'))).toBe('FILE_INVALID');
  });

  it('refuses what it cannot read as a prompt', () => {
    expect(codeOf(() => parsePromptFile('{not json', 'p.json'))).toBe('FILE_INVALID');
    expect(codeOf(() => parsePromptFile('[1]', 'p.json'))).toBe('FILE_INVALID');
    expect(codeOf(() => parsePromptFile('{"prompt":"x"}', 'p.json'))).toBe('FILE_INVALID');
    expect(codeOf(() => parsePromptFile('{"messages":[{"role":"user","content":"x"}]}', 'p.json'))).toBe('FILE_INVALID');
    expect(codeOf(() => parsePromptFile('{"system":[{"type":"image"}]}', 'p.json'))).toBe('FILE_INVALID');
    expect(codeOf(() => parsePromptFile('{"source":"x","variables":{}}', 'p.json'))).toBe('FILE_INVALID');
    expect(codeOf(() => parsePromptFile('{"source":"x","version":2}', 'p.json'))).toBe('FILE_INVALID');
  });
});

describe('gate', () => {
  const major = classifyEdit(
    { source: 'A.\n{{question}}', variables: VARS },
    { source: 'A.\n\n{{question}}', variables: VARS },
  );

  it('passes when nothing was asked of it', () => {
    expect(gate(major)).toEqual({ ok: true, failures: [] });
  });

  it('fails a bump above the maximum and passes one at it', () => {
    expect(gate(major, { max: 'minor' }).ok).toBe(false);
    expect(gate(major, { max: 'major' }).ok).toBe(true);
  });

  it('fails a declared version lower than the edit requires, and accepts one at or above it', () => {
    expect(gate(major, { from: '1.4.2', to: '1.4.3' }).failures[0]).toContain('at least 2.0.0');
    expect(gate(major, { from: '1.4.2', to: '2.0.0' }).ok).toBe(true);
    expect(gate(major, { from: '1.4.2', to: '10.0.0' }).ok).toBe(true);
    expect(gate(major, { from: '1.9.0', to: '1.10.0' }).ok).toBe(false);
  });

  it('reports both failures when both apply', () => {
    expect(gate(major, { max: 'patch', from: '1.0.0', to: '1.0.1' }).failures).toHaveLength(2);
  });
});

describe('command line', () => {
  const files = {
    'v1.json': spec('A.\n{{question}}', '1.4.2'),
    'blank-line.json': spec('A.\n\n{{question}}', '1.4.3'),
    'blank-line-major.json': spec('A.\n\n{{question}}', '2.0.0'),
    'inert.json': spec('A.\n{{ question }}', '1.4.3'),
    'v1.txt': 'A.\n{{question}}',
    'v2.txt': 'A.\n{{#if verbose}}\nExplain.\n{{/if}}\n{{question}}',
    'vars.json': JSON.stringify(VARS),
    'fixtures.json': JSON.stringify([{ name: 'plain', bindings: { question: 'Why?' } }]),
    'request.v1.json': JSON.stringify({ system: 'A.\n{{question}}' }),
    'request.v2.json': JSON.stringify({ system: [{ type: 'text', text: 'A.\n\n{{question}}' }] }),
  };

  it('exits 0 with no gate configured, whatever the bump', () => {
    const result = cli(files, ['v1.json', 'blank-line.json', '--to', '2.0.0']);
    expect(result.code).toBe(0);
    expect(result.out).toContain('major (release as 2.0.0)');
    expect(result.out).toContain('RENDER_CHANGED');
  });

  it('exits 1 when the declared version is lower than a whitespace only edit requires', () => {
    const result = cli(files, ['v1.json', 'blank-line.json']);
    expect(result.code).toBe(1);
    expect(result.out).toContain('FAIL');
    expect(result.out).toContain('at least 2.0.0');
    expect(result.err).toBe('');
  });

  it('exits 0 when the declared version matches the verdict', () => {
    expect(cli(files, ['v1.json', 'blank-line-major.json']).code).toBe(0);
    expect(cli(files, ['v1.json', 'inert.json']).code).toBe(0);
  });

  it('exits 1 above --max and 0 at it', () => {
    expect(cli(files, ['v1.json', 'blank-line-major.json', '--max', 'minor']).code).toBe(1);
    expect(cli(files, ['v1.json', 'inert.json', '--max', 'patch']).code).toBe(0);
    expect(cli(files, ['v1.json', 'v1.json', '--max', 'none']).code).toBe(0);
  });

  it('classifies plain text templates against a shared --vars contract', () => {
    const result = cli(files, ['v1.txt', 'v2.txt', '--vars', 'vars.json', '--from', '0.3.0', '--max', 'minor']);
    expect(result.code).toBe(1);
    expect(result.out).toContain('release as 1.0.0');
    expect(cli(files, ['v1.txt', 'v1.txt', '--vars', 'vars.json', '--max', 'none']).code).toBe(0);
  });

  it('classifies the system prompt of two request files', () => {
    const result = cli(files, ['request.v1.json', 'request.v2.json', '--vars', 'vars.json', '--max', 'minor']);
    expect(result.code).toBe(1);
    expect(result.out).toContain('major RENDER_CHANGED');
  });

  it('compares one file against its contents at a git ref with --base', () => {
    const atRef: Record<string, string> = { 'origin/main:blank-line.json': files['v1.json'] };
    const run1 = (argv: string[]): { code: number; out: string; err: string } => {
      let out = '';
      let err = '';
      const code = run(argv, {
        readFile: (path) => files[path as keyof typeof files],
        gitShow: (ref, path) => {
          const text = atRef[`${ref}:${path}`];
          if (text === undefined) throw new Error(`fatal: path '${path}' does not exist in '${ref}'\nmore`);
          return text;
        },
        stdout: (text) => (out += text),
        stderr: (text) => (err += text),
      });
      return { code, out, err };
    };
    const failed = run1(['--base', 'origin/main', 'blank-line.json']);
    expect(failed.code).toBe(1);
    expect(failed.out).toContain('1.4.2 has to be released as at least 2.0.0');
    const missing = run1(['--base', 'origin/main', 'inert.json']);
    expect(missing.code).toBe(2);
    expect(missing.err).toContain('does not exist in');
    expect(missing.err).not.toContain('more');
    expect(run1(['--base', 'origin/main', 'v1.json', 'inert.json']).code).toBe(2);
    expect(cli(files, ['--base', 'origin/main', 'v1.json']).code).toBe(2);
  });

  it('refuses two requests whose tools differ instead of reporting on the system prompt alone', () => {
    const request = (tools: unknown): string => JSON.stringify({ system: 'A.\n{{question}}', tools });
    const lookup = { name: 'lookup', input_schema: { type: 'object', properties: { id: { type: 'string' } } } };
    const reordered = { input_schema: { properties: { id: { type: 'string' } }, type: 'object' }, name: 'lookup' };
    const renamed = { ...lookup, name: 'find' };
    const requests = {
      'vars.json': JSON.stringify(VARS),
      'a.json': request([lookup]),
      'reordered.json': request([reordered]),
      'renamed.json': request([renamed]),
      'none.json': JSON.stringify({ system: 'A.\n{{question}}' }),
    };
    const same = cli(requests, ['a.json', 'reordered.json', '--vars', 'vars.json', '--max', 'none']);
    expect(same.code).toBe(0);
    const changed = cli(requests, ['a.json', 'renamed.json', '--vars', 'vars.json', '--max', 'none']);
    expect(changed.code).toBe(2);
    expect(changed.err).toContain('different "tools"');
    expect(changed.out).toBe('');
    expect(cli(requests, ['a.json', 'none.json', '--vars', 'vars.json']).code).toBe(2);
    expect(cli(requests, ['a.json', 'renamed.json', '--vars', 'vars.json', '--max', 'none', '--ignore-tools']).code).toBe(0);
    expect(parsePromptFile(requests['a.json'], 'a.json').tools).toEqual([lookup]);
  });

  it('prints the verdict and the gate result as JSON', () => {
    const result = cli(files, ['v1.json', 'blank-line.json', '--fixtures', 'fixtures.json', '--json']);
    const parsed = JSON.parse(result.out) as { bump: string; nextVersion: string; gate: { ok: boolean }; fixtures: { total: number } };
    expect(result.code).toBe(1);
    expect(parsed.bump).toBe('major');
    expect(parsed.nextVersion).toBe('2.0.0');
    expect(parsed.gate.ok).toBe(false);
    expect(parsed.fixtures.total).toBe(1);
  });

  it('exits 2, not 1, when it cannot classify', () => {
    expect(cli(files, ['v1.json']).code).toBe(2);
    expect(cli(files, ['v1.json', 'missing.json']).code).toBe(2);
    expect(cli(files, ['v1.json', 'blank-line.json', '--max', 'huge']).code).toBe(2);
    expect(cli(files, ['v1.json', 'blank-line.json', '--bogus']).code).toBe(2);
    expect(cli(files, ['v1.json', 'blank-line.json', '--max']).code).toBe(2);
    expect(cli(files, ['v1.json', 'blank-line.json', '--from', '1.0.0-rc.1']).code).toBe(2);
    expect(cli(files, ['v1.json', 'blank-line.json', '--fixtures', 'v1.json']).code).toBe(2);
    const undeclared = cli(files, ['v1.txt', 'v2.txt']);
    expect(undeclared.code).toBe(2);
    expect(undeclared.err).toContain('CONTRACT_INVALID');
    expect(undeclared.out).toBe('');
  });

  it('prints usage for --help and exits 0', () => {
    const result = cli(files, ['--help']);
    expect(result.code).toBe(0);
    expect(result.out).toContain('Usage: prompt-semver-gate');
  });

  it('fails the shipped example, where a rename in a rare branch was declared a patch', () => {
    const disk = (path: string): string => readFileSync(new URL(`../examples/${path}`, import.meta.url), 'utf8');
    let out = '';
    const code = run(
      ['support-agent.v1.json', 'support-agent.v2.json', '--fixtures', 'support-agent.fixtures.json'],
      { readFile: disk, stdout: (text) => (out += text), stderr: () => undefined },
    );
    expect(code).toBe(1);
    expect(out).toContain('0 render differently');
    expect(out).toContain('1 major finding(s) no fixture exposes');
    expect(out).toContain('at least 3.0.0');
  });
});
