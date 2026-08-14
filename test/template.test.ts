import { describe, expect, it } from 'vitest';
import {
  PromptGateError,
  compileSpec,
  enumerateRenderPaths,
  parseTemplate,
  render,
  type PromptSpec,
} from '../src/index.js';

function codeOf(fn: () => unknown): string {
  try {
    fn();
  } catch (error) {
    if (error instanceof PromptGateError) return error.code;
    throw error;
  }
  return 'NO_ERROR';
}

function messageOf(fn: () => unknown): string {
  try {
    fn();
  } catch (error) {
    if (error instanceof PromptGateError) return error.message;
    throw error;
  }
  return '';
}

describe('rendering', () => {
  it('interpolates a text variable', () => {
    const spec: PromptSpec = { source: 'Hello {{name}}.', variables: [{ name: 'name', required: true }] };
    expect(render(spec, { name: 'Ada' })).toBe('Hello Ada.');
  });

  it('falls back to the declared default when a caller omits an optional variable', () => {
    const spec: PromptSpec = {
      source: 'Tone: {{tone}}',
      variables: [{ name: 'tone', required: false, default: 'neutral' }],
    };
    expect(render(spec, {})).toBe('Tone: neutral');
  });

  it('treats an optional variable with no declared default as empty', () => {
    const spec: PromptSpec = { source: '[{{note}}]', variables: [{ name: 'note', required: false }] };
    expect(render(spec, {})).toBe('[]');
  });

  it('renders nothing for a comment', () => {
    const spec: PromptSpec = { source: 'a{{! internal note }}b', variables: [] };
    expect(render(spec, {})).toBe('ab');
  });

  it('removes a standalone block line entirely when the branch is not taken', () => {
    const spec: PromptSpec = {
      source: 'A\n{{#if x}}\nB\n{{/if}}\nC\n',
      variables: [{ name: 'x', required: false, default: '' }],
    };
    expect(render(spec, {})).toBe('A\nC\n');
  });

  it('removes a standalone block line without adding one when the branch is taken', () => {
    const spec: PromptSpec = {
      source: 'A\n{{#if x}}\nB\n{{/if}}\nC\n',
      variables: [{ name: 'x', required: false, default: '' }],
    };
    expect(render(spec, { x: 'on' })).toBe('A\nB\nC\n');
  });

  it('keeps surrounding whitespace when a block tag shares its line with text', () => {
    const spec: PromptSpec = {
      source: 'A {{#if x}}B{{/if}}\n',
      variables: [{ name: 'x', required: false, default: '' }],
    };
    expect(render(spec, {})).toBe('A \n');
    expect(render(spec, { x: 'on' })).toBe('A B\n');
  });

  it('renders the else arm', () => {
    const spec: PromptSpec = {
      source: '{{#if x}}yes{{else}}no{{/if}}',
      variables: [{ name: 'x', required: false, default: '' }],
    };
    expect(render(spec, {})).toBe('no');
    expect(render(spec, { x: 'y' })).toBe('yes');
  });

  it('supports equality and inequality conditions', () => {
    const spec: PromptSpec = {
      source: '{{#if tone == "formal"}}F{{/if}}{{#if tone != "formal"}}O{{/if}}',
      variables: [{ name: 'tone', required: false, default: 'casual' }],
    };
    expect(render(spec, {})).toBe('O');
    expect(render(spec, { tone: 'formal' })).toBe('F');
  });

  it('unescapes a backslash escaped quote inside a condition literal', () => {
    const spec: PromptSpec = {
      source: '{{#if q == "say \\"hi\\""}}match{{else}}no{{/if}}',
      variables: [{ name: 'q', required: false, default: '' }],
    };
    expect(render(spec, { q: 'say "hi"' })).toBe('match');
  });

  it('renders a loop once per item', () => {
    const spec: PromptSpec = {
      source: '{{#each items as row}}[{{row}}]{{/each}}',
      variables: [{ name: 'items', kind: 'list', required: false, default: [] }],
    };
    expect(render(spec, { items: ['a', 'b', 'c'] })).toBe('[a][b][c]');
  });

  it('renders nothing for an empty loop', () => {
    const spec: PromptSpec = {
      source: 'x{{#each items as row}}[{{row}}]{{/each}}y',
      variables: [{ name: 'items', kind: 'list', required: false, default: [] }],
    };
    expect(render(spec, { items: [] })).toBe('xy');
  });

  it('strips standalone loop tags so an empty list leaves no blank lines', () => {
    const spec: PromptSpec = {
      source: 'Notes:\n{{#each notes as n}}\n- {{n}}\n{{/each}}\nEnd\n',
      variables: [{ name: 'notes', kind: 'list', required: false, default: [] }],
    };
    expect(render(spec, { notes: [] })).toBe('Notes:\nEnd\n');
    expect(render(spec, { notes: ['one', 'two'] })).toBe('Notes:\n- one\n- two\nEnd\n');
  });

  it('supports nested loops with distinct item names', () => {
    const spec: PromptSpec = {
      source: '{{#each outer as o}}{{o}}:{{#each inner as i}}{{i}}{{/each}};{{/each}}',
      variables: [
        { name: 'outer', kind: 'list', required: false, default: [] },
        { name: 'inner', kind: 'list', required: false, default: [] },
      ],
    };
    expect(render(spec, { outer: ['a', 'b'], inner: ['1', '2'] })).toBe('a:12;b:12;');
  });

  it('leaves the loop item name out of the caller contract', () => {
    const spec: PromptSpec = {
      source: '{{#each items as row}}{{row}}{{/each}}',
      variables: [{ name: 'items', kind: 'list', required: false, default: [] }],
    };
    expect(codeOf(() => render(spec, { row: 'x' }))).toBe('BINDING_INVALID');
  });
});

describe('template syntax refusals', () => {
  it('refuses a tag that is never closed', () => {
    expect(codeOf(() => parseTemplate('hello {{name'))).toBe('TEMPLATE_SYNTAX');
    expect(messageOf(() => parseTemplate('hello {{name'))).toContain('line 1, column 7');
  });

  it('refuses a tag that contains another opening brace pair', () => {
    expect(codeOf(() => parseTemplate('{{a {{b}}'))).toBe('TEMPLATE_SYNTAX');
  });

  it('refuses an empty tag', () => {
    expect(codeOf(() => parseTemplate('a{{}}b'))).toBe('TEMPLATE_SYNTAX');
  });

  it('refuses an unknown block tag', () => {
    expect(codeOf(() => parseTemplate('{{#while x}}{{/while}}'))).toBe('TEMPLATE_SYNTAX');
  });

  it('refuses an expression inside interpolation', () => {
    expect(codeOf(() => parseTemplate('{{a + b}}'))).toBe('TEMPLATE_SYNTAX');
  });

  it('refuses a single quoted condition literal', () => {
    const message = messageOf(() => parseTemplate("{{#if x == 'a'}}y{{/if}}"));
    expect(message).toContain('double quotes');
  });

  it('refuses a condition form it cannot enumerate', () => {
    expect(codeOf(() => parseTemplate('{{#if a and b}}y{{/if}}'))).toBe('TEMPLATE_SYNTAX');
  });

  it('refuses a condition with no variable at all', () => {
    expect(codeOf(() => parseTemplate('{{#if}}y{{/if}}'))).toBe('TEMPLATE_SYNTAX');
  });

  it('refuses a loop that does not name its item', () => {
    expect(codeOf(() => parseTemplate('{{#each items}}x{{/each}}'))).toBe('TEMPLATE_SYNTAX');
  });

  it('refuses an else outside a conditional', () => {
    expect(codeOf(() => parseTemplate('a{{else}}b'))).toBe('TEMPLATE_UNBALANCED');
  });

  it('refuses two else arms in one conditional', () => {
    expect(codeOf(() => parseTemplate('{{#if x}}a{{else}}b{{else}}c{{/if}}'))).toBe('TEMPLATE_UNBALANCED');
  });

  it('refuses a closer with no opener', () => {
    expect(codeOf(() => parseTemplate('a{{/if}}'))).toBe('TEMPLATE_UNBALANCED');
    expect(codeOf(() => parseTemplate('a{{/each}}'))).toBe('TEMPLATE_UNBALANCED');
  });

  it('refuses a mismatched closer', () => {
    expect(codeOf(() => parseTemplate('{{#each items as i}}x{{/if}}'))).toBe('TEMPLATE_UNBALANCED');
    expect(codeOf(() => parseTemplate('{{#if x}}y{{/each}}'))).toBe('TEMPLATE_UNBALANCED');
  });

  it('refuses a block left open at the end of the template', () => {
    const message = messageOf(() => parseTemplate('start\n{{#if x}}\nbody\n'));
    expect(message).toContain('never closed');
    expect(message).toContain('line 2');
  });
});

describe('contract refusals', () => {
  const declare = (source: string, variables: PromptSpec['variables']): (() => unknown) => {
    return () => compileSpec({ source, variables }, 'given');
  };

  it('refuses an interpolation of an undeclared variable', () => {
    expect(codeOf(declare('Hello {{name}}', []))).toBe('CONTRACT_INVALID');
  });

  it('explains why an undeclared variable cannot be classified', () => {
    const message = messageOf(declare('Hello {{name}}', []));
    expect(message).toContain('required or optional');
  });

  it('refuses a condition on an undeclared variable', () => {
    expect(codeOf(declare('{{#if flag}}x{{/if}}', []))).toBe('CONTRACT_INVALID');
  });

  it('refuses a loop over an undeclared variable', () => {
    expect(codeOf(declare('{{#each items as i}}{{i}}{{/each}}', []))).toBe('CONTRACT_INVALID');
  });

  it('refuses interpolating a list because the join is not stated anywhere', () => {
    const message = messageOf(declare('{{items}}', [{ name: 'items', kind: 'list', required: true }]));
    expect(message).toContain('no single text form');
  });

  it('refuses iterating a text variable', () => {
    expect(codeOf(declare('{{#each s as c}}{{c}}{{/each}}', [{ name: 's', required: true }]))).toBe('CONTRACT_INVALID');
  });

  it('refuses comparing a list to a text literal', () => {
    expect(
      codeOf(declare('{{#if items == "a"}}x{{/if}}', [{ name: 'items', kind: 'list', required: true }])),
    ).toBe('CONTRACT_INVALID');
  });

  it('refuses a required variable that also has a default', () => {
    expect(codeOf(declare('{{a}}', [{ name: 'a', required: true, default: 'x' }]))).toBe('CONTRACT_INVALID');
  });

  it('refuses a default whose type does not match the declared kind', () => {
    expect(codeOf(declare('{{a}}', [{ name: 'a', required: false, default: ['x'] }]))).toBe('CONTRACT_INVALID');
  });

  it('refuses a duplicated declaration', () => {
    expect(
      codeOf(declare('{{a}}', [{ name: 'a', required: true }, { name: 'a', required: false, default: '' }])),
    ).toBe('CONTRACT_INVALID');
  });

  it('refuses an invalid declared name', () => {
    expect(codeOf(declare('hello', [{ name: '2bad', required: true }]))).toBe('CONTRACT_INVALID');
  });

  it('refuses a loop item that shadows a declared variable', () => {
    expect(
      codeOf(
        declare('{{#each items as row}}{{row}}{{/each}}', [
          { name: 'items', kind: 'list', required: true },
          { name: 'row', required: false, default: '' },
        ]),
      ),
    ).toBe('CONTRACT_INVALID');
  });

  it('refuses a loop item that shadows an enclosing loop item', () => {
    expect(
      codeOf(
        declare('{{#each a as x}}{{#each b as x}}{{x}}{{/each}}{{/each}}', [
          { name: 'a', kind: 'list', required: true },
          { name: 'b', kind: 'list', required: true },
        ]),
      ),
    ).toBe('CONTRACT_INVALID');
  });

  it('refuses a condition on a loop item because it does not partition call sites', () => {
    const message = messageOf(
      declare('{{#each items as row}}{{#if row}}x{{/if}}{{/each}}', [{ name: 'items', kind: 'list', required: true }]),
    );
    expect(message).toContain('does not partition call sites');
  });
});

describe('binding refusals', () => {
  const spec: PromptSpec = {
    source: '{{a}}{{#each items as i}}{{i}}{{/each}}',
    variables: [
      { name: 'a', required: true },
      { name: 'items', kind: 'list', required: false, default: [] },
    ],
  };

  it('refuses an undeclared key rather than ignoring it', () => {
    const message = messageOf(() => render(spec, { a: 'x', itmes: [] as unknown as string[] }));
    expect(message).toContain('misspelled variable name');
  });

  it('refuses a missing required variable', () => {
    expect(codeOf(() => render(spec, {}))).toBe('BINDING_INVALID');
  });

  it('refuses a list passed where text is declared', () => {
    expect(codeOf(() => render(spec, { a: ['x'] }))).toBe('BINDING_INVALID');
  });

  it('refuses text passed where a list is declared', () => {
    expect(codeOf(() => render(spec, { a: 'x', items: 'one' }))).toBe('BINDING_INVALID');
  });
});

describe('path enumeration', () => {
  const textOf = (segments: readonly { kind: string; value?: string }[]): string =>
    segments.map((s) => (s.kind === 'text' ? (s.value ?? '') : '')).join('');

  it('prunes mutually exclusive equality branches', () => {
    const paths = enumerateRenderPaths({
      source: '{{#if tone == "formal"}}F{{else}}{{#if tone == "casual"}}C{{else}}N{{/if}}{{/if}}',
      variables: [{ name: 'tone', required: false, default: '' }],
    });
    expect(paths).toHaveLength(3);
    expect(paths.map((p) => textOf(p.segments)).sort()).toEqual(['C', 'F', 'N']);
  });

  it('does not fork a condition the path has already decided', () => {
    const paths = enumerateRenderPaths({
      source: '{{#if x}}A{{#if x}}B{{else}}C{{/if}}{{/if}}',
      variables: [{ name: 'x', required: false, default: '' }],
    });
    expect(paths).toHaveLength(2);
    expect(paths.map((p) => textOf(p.segments)).sort()).toEqual(['', 'AB']);
  });

  it('knows that a non empty list cannot iterate zero times', () => {
    const paths = enumerateRenderPaths({
      source: '{{#if items}}{{#each items as i}}[{{i}}]{{/each}}{{/if}}',
      variables: [{ name: 'items', kind: 'list', required: false, default: [] }],
    });
    expect(paths).toHaveLength(2);
    expect(paths.filter((p) => p.segments.some((s) => s.kind === 'loopStart'))).toHaveLength(1);
  });

  it('treats an empty template as a single path', () => {
    expect(enumerateRenderPaths({ source: '', variables: [] })).toHaveLength(1);
  });

  it('separates the zero iteration and one or more iteration cases of a loop', () => {
    const paths = enumerateRenderPaths({
      source: 'a{{#each items as i}}{{i}}{{/each}}b',
      variables: [{ name: 'items', kind: 'list', required: false, default: [] }],
    });
    expect(paths).toHaveLength(2);
  });
});
