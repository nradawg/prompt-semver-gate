import { describe, expect, it } from 'vitest';
import {
  PromptGateError,
  classifyEdit,
  nextVersion,
  render,
  type Fixture,
  type PromptSpec,
  type ReasonCode,
  type Verdict,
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

function codes(verdict: Verdict): ReasonCode[] {
  return verdict.reasons.map((r) => r.code);
}

/**
 * The classifier this module exists to replace. It applies the three rules that look obviously
 * right on a diff: a whitespace only edit is a patch, a new optional variable with a default is
 * a minor, and anything the fixture set renders identically is a patch. Every headline test
 * below asserts that this function is wrong and that classifyEdit is not.
 */
function naiveBump(before: PromptSpec, after: PromptSpec, fixtures: readonly Fixture[]): string {
  const squash = (s: string): string => s.replace(/\s+/g, ' ').trim();
  if (squash(before.source) === squash(after.source) && before.source !== after.source) return 'patch';
  const declaredBefore = new Set(before.variables.map((v) => v.name));
  if (after.variables.some((v) => !v.required && !declaredBefore.has(v.name))) return 'minor';
  const anyDifferent = fixtures.some((f) => {
    let afterRender: string;
    try {
      afterRender = render(after, f.bindings);
    } catch {
      return true;
    }
    return render(before, f.bindings) !== afterRender;
  });
  return anyDifferent ? 'major' : 'patch';
}

describe('whitespace is not free', () => {
  it('calls an added blank line a major because every render gains bytes', () => {
    const before: PromptSpec = { source: 'Line one.\nLine two.\n', variables: [] };
    const after: PromptSpec = { source: 'Line one.\n\nLine two.\n', variables: [] };
    const verdict = classifyEdit(before, after);
    expect(verdict.bump).toBe('major');
    expect(codes(verdict)).toContain('RENDER_CHANGED');
  });

  it('names the whitespace in the message instead of printing it raw', () => {
    const verdict = classifyEdit({ source: 'a\nb', variables: [] }, { source: 'a\n\nb', variables: [] });
    expect(verdict.reasons[0]?.message).toContain('\\n');
  });

  it('calls a trailing space a major', () => {
    const verdict = classifyEdit({ source: 'Answer now.', variables: [] }, { source: 'Answer now. ', variables: [] });
    expect(verdict.bump).toBe('major');
  });

  it('disagrees with a whitespace normalising classifier', () => {
    const before: PromptSpec = { source: 'Line one.\nLine two.\n', variables: [] };
    const after: PromptSpec = { source: 'Line one.\n\nLine two.\n', variables: [] };
    expect(naiveBump(before, after, [{ name: 'empty', bindings: {} }])).toBe('patch');
    expect(classifyEdit(before, after).bump).toBe('major');
  });

  it('calls whitespace inside a tag a patch because nothing renders differently', () => {
    const before: PromptSpec = { source: 'Hi {{name}}!', variables: [{ name: 'name', required: true }] };
    const after: PromptSpec = { source: 'Hi {{  name  }}!', variables: [{ name: 'name', required: true }] };
    const verdict = classifyEdit(before, after);
    expect(verdict.bump).toBe('patch');
    expect(codes(verdict)).toEqual(['SOURCE_CHANGED_WITHOUT_RENDER_EFFECT']);
  });

  it('calls whitespace inside a condition a patch', () => {
    const variables: PromptSpec['variables'] = [{ name: 'x', required: false, default: '' }];
    const before: PromptSpec = { source: '{{#if x == "a"}}y{{/if}}', variables };
    const after: PromptSpec = { source: '{{#if  x  ==  "a" }}y{{/if}}', variables };
    expect(classifyEdit(before, after).bump).toBe('patch');
  });

  it('calls a comment edit a patch', () => {
    const before: PromptSpec = { source: 'Do the thing.{{! rev 1 }}', variables: [] };
    const after: PromptSpec = { source: 'Do the thing.{{! rev 2, approved by legal }}', variables: [] };
    expect(classifyEdit(before, after).bump).toBe('patch');
  });

  it('calls a loop item rename a patch because the name never leaves the loop', () => {
    const variables: PromptSpec['variables'] = [{ name: 'items', kind: 'list', required: false, default: [] }];
    const before: PromptSpec = { source: '{{#each items as row}}- {{row}}\n{{/each}}', variables };
    const after: PromptSpec = { source: '{{#each items as entry}}- {{entry}}\n{{/each}}', variables };
    expect(classifyEdit(before, after).bump).toBe('patch');
  });

  it('calls an edit to text no caller can reach a patch', () => {
    const variables: PromptSpec['variables'] = [{ name: 'tone', required: false, default: '' }];
    const before: PromptSpec = {
      source: '{{#if tone == "formal"}}{{#if tone == "casual"}}NEVER{{/if}}F{{/if}}',
      variables,
    };
    const after: PromptSpec = {
      source: '{{#if tone == "formal"}}{{#if tone == "casual"}}STILL NEVER{{/if}}F{{/if}}',
      variables,
    };
    expect(classifyEdit(before, after).bump).toBe('patch');
  });
});

describe('an optional variable with a default is not automatically minor', () => {
  const before: PromptSpec = { source: 'Answer the question.\n', variables: [] };

  it('calls an inert addition a minor', () => {
    const after: PromptSpec = {
      source: 'Answer the question.\n{{#if verbose}}\nExplain your reasoning.\n{{/if}}\n',
      variables: [{ name: 'verbose', required: false, default: '' }],
    };
    const verdict = classifyEdit(before, after);
    expect(verdict.bump).toBe('minor');
    expect(codes(verdict)).toEqual(['OPTIONAL_VARIABLE_ADDED']);
  });

  it('calls an addition whose default renders content a major', () => {
    const after: PromptSpec = {
      source: 'Answer the question.\n{{tone_note}}',
      variables: [{ name: 'tone_note', required: false, default: 'Use a formal tone.' }],
    };
    const verdict = classifyEdit(before, after);
    expect(verdict.bump).toBe('major');
    expect(codes(verdict)).toContain('OPTIONAL_VARIABLE_ADDED');
    expect(codes(verdict)).toContain('RENDER_CHANGED');
  });

  it('reports the new bytes that every existing caller now sends', () => {
    const after: PromptSpec = {
      source: 'Answer the question.\n{{tone_note}}',
      variables: [{ name: 'tone_note', required: false, default: 'Use a formal tone.' }],
    };
    const reason = classifyEdit(before, after).reasons.find((r) => r.code === 'RENDER_CHANGED');
    expect(reason?.message).toContain('Use a formal tone.');
  });

  it('disagrees with a classifier that reads the declaration and stops there', () => {
    const after: PromptSpec = {
      source: 'Answer the question.\n{{tone_note}}',
      variables: [{ name: 'tone_note', required: false, default: 'Use a formal tone.' }],
    };
    expect(naiveBump(before, after, [{ name: 'empty', bindings: {} }])).toBe('minor');
    expect(classifyEdit(before, after).bump).toBe('major');
  });

  it('calls a list addition with an empty default a minor', () => {
    const after: PromptSpec = {
      source: 'Answer the question.\n{{#each notes as n}}\n- {{n}}\n{{/each}}\n',
      variables: [{ name: 'notes', kind: 'list', required: false, default: [] }],
    };
    expect(classifyEdit(before, after).bump).toBe('minor');
  });

  it('calls a list addition with a non empty default a major', () => {
    const after: PromptSpec = {
      source: 'Answer the question.\n{{#each notes as n}}\n- {{n}}\n{{/each}}\n',
      variables: [{ name: 'notes', kind: 'list', required: false, default: ['Be concise.'] }],
    };
    expect(classifyEdit(before, after).bump).toBe('major');
  });

  it('keeps an edit inside a branch no old caller can reach at minor', () => {
    const v1: PromptSpec = { source: 'Base.\n', variables: [] };
    const v2: PromptSpec = {
      source: 'Base.\n{{#if beta}}\nBeta instructions.\n{{/if}}\n',
      variables: [{ name: 'beta', required: false, default: '' }],
    };
    const v3: PromptSpec = {
      source: 'Base.\n{{#if beta}}\nBeta rules.\n{{/if}}\n',
      variables: [{ name: 'beta', required: false, default: '' }],
    };
    expect(classifyEdit(v1, v3).bump).toBe('minor');
    // Against v2 the flag already exists, so callers can reach the branch and the edit bites.
    expect(classifyEdit(v2, v3).bump).toBe('major');
  });
});

describe('a rename inside a rarely taken branch', () => {
  const variables: PromptSpec['variables'] = [
    { name: 'legacy_mode', required: false, default: '' },
    { name: 'account_id', required: false, default: '' },
    { name: 'acct_id', required: false, default: '' },
  ];
  const before: PromptSpec = {
    source: 'Answer the question.\n{{#if legacy_mode}}\nLook up {{account_id}} first.\n{{/if}}\nBe brief.\n',
    variables,
  };
  const after: PromptSpec = {
    source: 'Answer the question.\n{{#if legacy_mode}}\nLook up {{acct_id}} first.\n{{/if}}\nBe brief.\n',
    variables,
  };

  const blindFixtures: Fixture[] = [
    { name: 'common', bindings: { account_id: 'A-1', acct_id: 'A-1' } },
    { name: 'legacy', bindings: { legacy_mode: 'on', account_id: 'A-1', acct_id: 'A-1' } },
  ];

  it('is a major even though the fixture set renders identically', () => {
    expect(classifyEdit(before, after, { fixtures: blindFixtures }).bump).toBe('major');
  });

  it('is a patch to a classifier that only diffs fixture renders', () => {
    expect(naiveBump(before, after, blindFixtures)).toBe('patch');
  });

  it('reports full path coverage and zero rendered differences at the same time', () => {
    const verdict = classifyEdit(before, after, { fixtures: blindFixtures });
    expect(verdict.fixtures?.pathsTotal).toBe(2);
    expect(verdict.fixtures?.pathsCovered).toBe(2);
    expect(verdict.fixtures?.renderedDifferently).toBe(0);
  });

  it('counts the major that no fixture witnesses', () => {
    const verdict = classifyEdit(before, after, { fixtures: blindFixtures });
    expect(verdict.fixtures?.majorsNoFixtureWitnesses).toBe(1);
    expect(verdict.reasons[0]?.witnessedByFixture).toBe(false);
  });

  it('names the condition under which the rename bites', () => {
    const verdict = classifyEdit(before, after, { fixtures: blindFixtures });
    expect(verdict.reasons[0]?.conditions).toEqual(['"legacy_mode" is set']);
  });

  it('names both variables so the reader can see the swap', () => {
    const message = classifyEdit(before, after).reasons[0]?.message ?? '';
    expect(message).toContain('"account_id"');
    expect(message).toContain('"acct_id"');
  });

  it('lists the uncovered condition when no fixture reaches the branch', () => {
    const verdict = classifyEdit(before, after, { fixtures: [{ name: 'common', bindings: {} }] });
    expect(verdict.fixtures?.pathsCovered).toBe(1);
    expect(verdict.fixtures?.uncoveredConditions).toEqual(['"legacy_mode" is set']);
  });

  it('witnesses the rename when it sits on the path every caller takes', () => {
    const flat = { source: 'Look up {{account_id}}.', variables };
    const flatAfter = { source: 'Look up {{acct_id}}.', variables };
    const verdict = classifyEdit(flat, flatAfter, {
      fixtures: [{ name: 'one', bindings: { account_id: 'A-1', acct_id: 'B-2' } }],
    });
    expect(verdict.reasons[0]?.witnessedByFixture).toBe(true);
    expect(verdict.fixtures?.majorsNoFixtureWitnesses).toBe(0);
  });

  it('catches a swap of two variables that both stay in the contract', () => {
    const vars: PromptSpec['variables'] = [
      { name: 'a', required: false, default: '' },
      { name: 'b', required: false, default: '' },
    ];
    const verdict = classifyEdit({ source: '{{a}} and {{b}}', variables: vars }, { source: '{{b}} and {{a}}', variables: vars });
    expect(verdict.bump).toBe('major');
  });
});

describe('contract changes', () => {
  const base: PromptSpec = { source: 'Hello {{name}}.', variables: [{ name: 'name', required: true }] };

  it('calls a new required variable a major', () => {
    const after: PromptSpec = {
      source: 'Hello {{name}} from {{team}}.',
      variables: [{ name: 'name', required: true }, { name: 'team', required: true }],
    };
    const verdict = classifyEdit(base, after);
    expect(verdict.bump).toBe('major');
    expect(codes(verdict)).toContain('REQUIRED_VARIABLE_ADDED');
  });

  it('calls a removed variable a major', () => {
    const after: PromptSpec = { source: 'Hello.', variables: [] };
    const verdict = classifyEdit(base, after);
    expect(verdict.bump).toBe('major');
    expect(codes(verdict)).toContain('VARIABLE_REMOVED');
  });

  it('calls a kind change a major', () => {
    const before: PromptSpec = { source: '{{v}}', variables: [{ name: 'v', required: true }] };
    const after: PromptSpec = {
      source: '{{#each v as i}}{{i}}{{/each}}',
      variables: [{ name: 'v', kind: 'list', required: true }],
    };
    expect(codes(classifyEdit(before, after))).toContain('VARIABLE_KIND_CHANGED');
  });

  it('calls optional becoming required a major', () => {
    const before: PromptSpec = { source: '{{v}}', variables: [{ name: 'v', required: false, default: '' }] };
    const after: PromptSpec = { source: '{{v}}', variables: [{ name: 'v', required: true }] };
    const verdict = classifyEdit(before, after);
    expect(verdict.bump).toBe('major');
    expect(codes(verdict)).toContain('VARIABLE_BECAME_REQUIRED');
  });

  it('calls required becoming optional a minor', () => {
    const before: PromptSpec = { source: '{{v}}', variables: [{ name: 'v', required: true }] };
    const after: PromptSpec = { source: '{{v}}', variables: [{ name: 'v', required: false, default: '' }] };
    const verdict = classifyEdit(before, after);
    expect(verdict.bump).toBe('minor');
    expect(codes(verdict)).toEqual(['VARIABLE_BECAME_OPTIONAL']);
  });

  it('calls a changed default on a used variable a major', () => {
    const before: PromptSpec = { source: 'Tone: {{tone}}', variables: [{ name: 'tone', required: false, default: 'neutral' }] };
    const after: PromptSpec = { source: 'Tone: {{tone}}', variables: [{ name: 'tone', required: false, default: 'formal' }] };
    const verdict = classifyEdit(before, after);
    expect(verdict.bump).toBe('major');
    expect(codes(verdict)).toContain('DEFAULT_CHANGED');
  });

  it('calls a changed default on a variable neither template reads a patch', () => {
    const before: PromptSpec = { source: 'Hello.', variables: [{ name: 'tone', required: false, default: 'neutral' }] };
    const after: PromptSpec = { source: 'Hello.', variables: [{ name: 'tone', required: false, default: 'formal' }] };
    const verdict = classifyEdit(before, after);
    expect(verdict.bump).toBe('patch');
    expect(verdict.reasons[0]?.impact).toBe('inert');
  });

  it('sees a list default change', () => {
    const before: PromptSpec = {
      source: '{{#each t as i}}{{i}}{{/each}}',
      variables: [{ name: 't', kind: 'list', required: false, default: ['a'] }],
    };
    const after: PromptSpec = {
      source: '{{#each t as i}}{{i}}{{/each}}',
      variables: [{ name: 't', kind: 'list', required: false, default: ['a', 'b'] }],
    };
    expect(codes(classifyEdit(before, after))).toContain('DEFAULT_CHANGED');
  });

  it('reports nothing at all for an identical pair', () => {
    const verdict = classifyEdit(base, base);
    expect(verdict.bump).toBe('none');
    expect(verdict.reasons).toEqual([]);
  });

  it('reports nothing when only the declaration order changed', () => {
    const before: PromptSpec = {
      source: '{{a}}{{b}}',
      variables: [{ name: 'a', required: true }, { name: 'b', required: true }],
    };
    const after: PromptSpec = {
      source: '{{a}}{{b}}',
      variables: [{ name: 'b', required: true }, { name: 'a', required: true }],
    };
    expect(classifyEdit(before, after).bump).toBe('none');
  });

  it('separates a contract impact from a render impact', () => {
    const after: PromptSpec = {
      source: 'Hello {{name}} from {{team}}.',
      variables: [{ name: 'name', required: true }, { name: 'team', required: true }],
    };
    const impacts = classifyEdit(base, after).reasons.map((r) => r.impact);
    expect(impacts).toContain('contract');
    expect(impacts).toContain('render');
  });
});

describe('structural edits', () => {
  const variables: PromptSpec['variables'] = [{ name: 'x', required: false, default: '' }];

  it('catches text moved into an else arm', () => {
    const before: PromptSpec = { source: '{{#if x}}A{{/if}}Z', variables };
    const after: PromptSpec = { source: '{{#if x}}A{{else}}Z{{/if}}', variables };
    expect(classifyEdit(before, after).bump).toBe('major');
  });

  it('catches two paragraphs swapped', () => {
    const before: PromptSpec = { source: 'First.\nSecond.\n', variables: [] };
    const after: PromptSpec = { source: 'Second.\nFirst.\n', variables: [] };
    expect(classifyEdit(before, after).bump).toBe('major');
  });

  it('catches a loop whose list variable changed', () => {
    const vars: PromptSpec['variables'] = [
      { name: 'a', kind: 'list', required: false, default: [] },
      { name: 'b', kind: 'list', required: false, default: [] },
    ];
    const before: PromptSpec = { source: '{{#each a as i}}{{i}}{{/each}}', variables: vars };
    const after: PromptSpec = { source: '{{#each b as i}}{{i}}{{/each}}', variables: vars };
    expect(classifyEdit(before, after).bump).toBe('major');
  });

  it('catches content dropped from inside a loop', () => {
    const vars: PromptSpec['variables'] = [{ name: 'a', kind: 'list', required: false, default: [] }];
    const before: PromptSpec = { source: '{{#each a as i}}- {{i}}\n{{/each}}', variables: vars };
    const after: PromptSpec = { source: '{{#each a as i}}{{i}}\n{{/each}}', variables: vars };
    expect(classifyEdit(before, after).bump).toBe('major');
  });

  it('catches a condition that changed from truthiness to an equality test', () => {
    const vars: PromptSpec['variables'] = [{ name: 'tone', required: false, default: '' }];
    const before: PromptSpec = { source: '{{#if tone}}T{{/if}}', variables: vars };
    const after: PromptSpec = { source: '{{#if tone == "formal"}}T{{/if}}', variables: vars };
    expect(classifyEdit(before, after).bump).toBe('major');
  });
});

describe('cache prefix and truncation', () => {
  it('reports where the shared head stops when the head itself changed', () => {
    const before: PromptSpec = { source: 'You are a helpful assistant.\n{{q}}', variables: [{ name: 'q', required: true }] };
    const after: PromptSpec = {
      source: 'You are a helpful, careful assistant.\n{{q}}',
      variables: [{ name: 'q', required: true }],
    };
    const verdict = classifyEdit(before, after);
    expect(verdict.renderShape.sharedPrefixChars).toBe('You are a helpful'.length);
    expect(verdict.renderShape.prefixCacheInvalidated).toBe(true);
  });

  it('leaves the cached head intact when the edit lands after the first variable', () => {
    const before: PromptSpec = { source: 'Head\n{{q}}\nTail', variables: [{ name: 'q', required: true }] };
    const after: PromptSpec = { source: 'Head\n{{q}}\nTail and more', variables: [{ name: 'q', required: true }] };
    const verdict = classifyEdit(before, after);
    expect(verdict.renderShape.sharedPrefixChars).toBe('Head\n'.length);
    expect(verdict.renderShape.prefixCacheInvalidated).toBe(false);
    expect(verdict.bump).toBe('major');
  });

  it('reports the shared prefix in tokens when a tokenizer is supplied', () => {
    const tokenize = (text: string): string[] => text.split(/(\s+)/).filter((t) => t !== '');
    const before: PromptSpec = { source: 'You are a helpful assistant. {{q}}', variables: [{ name: 'q', required: true }] };
    const after: PromptSpec = { source: 'You are a careful assistant. {{q}}', variables: [{ name: 'q', required: true }] };
    const verdict = classifyEdit(before, after, { tokenize });
    expect(verdict.renderShape.sharedPrefixTokens).toBe(6);
  });

  it('omits the token count when no tokenizer is supplied', () => {
    const verdict = classifyEdit({ source: 'a', variables: [] }, { source: 'b', variables: [] });
    expect(verdict.renderShape.sharedPrefixTokens).toBeUndefined();
  });

  it('reports how far the truncation point moves', () => {
    const before: PromptSpec = { source: 'Head\n{{q}}\nTail', variables: [{ name: 'q', required: true }] };
    const after: PromptSpec = { source: 'Head\n{{q}}\nTail and more', variables: [{ name: 'q', required: true }] };
    const verdict = classifyEdit(before, after);
    expect(verdict.renderShape.literalLengthDelta).toEqual({ min: 9, max: 9 });
  });

  it('reports a range when the shift depends on which branch a caller takes', () => {
    const vars: PromptSpec['variables'] = [{ name: 'x', required: false, default: '' }];
    const before: PromptSpec = { source: '{{#if x}}short{{else}}other{{/if}}', variables: vars };
    const after: PromptSpec = { source: '{{#if x}}much longer text{{else}}other{{/if}}', variables: vars };
    const verdict = classifyEdit(before, after);
    expect(verdict.renderShape.literalLengthDelta.min).toBe(0);
    expect(verdict.renderShape.literalLengthDelta.max).toBe('much longer text'.length - 'short'.length);
  });
});

describe('fixtures are evidence, never permission', () => {
  const before: PromptSpec = { source: 'Hi {{name}}.', variables: [{ name: 'name', required: true }] };

  it('refuses a fixture that was never a valid call site', () => {
    const after: PromptSpec = { source: 'Hi {{name}}!', variables: [{ name: 'name', required: true }] };
    expect(
      codeOf(() => classifyEdit(before, after, { fixtures: [{ name: 'bad', bindings: { nmae: 'x' } }] })),
    ).toBe('BINDING_INVALID');
  });

  it('refuses two fixtures with the same name', () => {
    const after: PromptSpec = { source: 'Hi {{name}}!', variables: [{ name: 'name', required: true }] };
    expect(
      codeOf(() =>
        classifyEdit(before, after, {
          fixtures: [
            { name: 'one', bindings: { name: 'a' } },
            { name: 'one', bindings: { name: 'b' } },
          ],
        }),
      ),
    ).toBe('BINDING_INVALID');
  });

  it('counts fixtures the new contract rejects outright', () => {
    const after: PromptSpec = {
      source: 'Hi {{name}} from {{team}}.',
      variables: [{ name: 'name', required: true }, { name: 'team', required: true }],
    };
    const verdict = classifyEdit(before, after, { fixtures: [{ name: 'one', bindings: { name: 'a' } }] });
    expect(verdict.fixtures?.rejectedByNewContract).toBe(1);
    expect(verdict.reasons.find((r) => r.code === 'REQUIRED_VARIABLE_ADDED')?.witnessedByFixture).toBe(true);
  });

  it('omits the fixture report entirely when no fixtures were supplied', () => {
    const after: PromptSpec = { source: 'Hi {{name}}!', variables: [{ name: 'name', required: true }] };
    expect(classifyEdit(before, after).fixtures).toBeUndefined();
  });

  it('reports the unconditional path as covered when a template has no branches', () => {
    const after: PromptSpec = { source: 'Hi {{name}}!', variables: [{ name: 'name', required: true }] };
    const verdict = classifyEdit(before, after, { fixtures: [{ name: 'one', bindings: { name: 'a' } }] });
    expect(verdict.fixtures?.pathsTotal).toBe(1);
    expect(verdict.fixtures?.pathsCovered).toBe(1);
    expect(verdict.fixtures?.uncoveredConditions).toEqual([]);
  });
});

describe('refusals in the classifier itself', () => {
  it('refuses to sample when a template has more paths than the limit', () => {
    const variables: PromptSpec['variables'] = ['a', 'b', 'c'].map((name) => ({ name, required: false, default: '' }));
    const source = '{{#if a}}A{{/if}}{{#if b}}B{{/if}}{{#if c}}C{{/if}}';
    expect(codeOf(() => classifyEdit({ source, variables }, { source, variables }, { maxPaths: 4 }))).toBe('PATH_LIMIT');
  });

  it('explains that sampling would hide a change rather than find it', () => {
    const variables: PromptSpec['variables'] = ['a', 'b', 'c'].map((name) => ({ name, required: false, default: '' }));
    const source = '{{#if a}}A{{/if}}{{#if b}}B{{/if}}{{#if c}}C{{/if}}';
    try {
      classifyEdit({ source, variables }, { source, variables }, { maxPaths: 4 });
      expect.unreachable();
    } catch (error) {
      expect((error as PromptGateError).message).toContain('sampling a subset');
    }
  });

  it('refuses a path limit that is not a positive whole number', () => {
    const spec: PromptSpec = { source: 'a', variables: [] };
    expect(codeOf(() => classifyEdit(spec, spec, { maxPaths: 0 }))).toBe('PATH_LIMIT');
    expect(codeOf(() => classifyEdit(spec, spec, { maxPaths: 2.5 }))).toBe('PATH_LIMIT');
  });

  it('reports which side of the comparison failed to compile', () => {
    const good: PromptSpec = { source: 'a', variables: [] };
    const bad: PromptSpec = { source: '{{missing}}', variables: [] };
    try {
      classifyEdit(good, bad);
      expect.unreachable();
    } catch (error) {
      expect((error as PromptGateError).message).toContain('after');
    }
  });
});

describe('version arithmetic', () => {
  it('bumps each level', () => {
    expect(nextVersion('1.2.3', 'major')).toBe('2.0.0');
    expect(nextVersion('1.2.3', 'minor')).toBe('1.3.0');
    expect(nextVersion('1.2.3', 'patch')).toBe('1.2.4');
    expect(nextVersion('1.2.3', 'none')).toBe('1.2.3');
  });

  it('refuses a version with prerelease or build metadata', () => {
    expect(codeOf(() => nextVersion('1.2.3-rc.1', 'patch'))).toBe('VERSION_INVALID');
    expect(codeOf(() => nextVersion('1.2', 'patch'))).toBe('VERSION_INVALID');
  });

  it('carries the next version on the verdict when a current version is supplied', () => {
    const before: PromptSpec = { source: 'a\nb', variables: [] };
    const after: PromptSpec = { source: 'a\n\nb', variables: [] };
    expect(classifyEdit(before, after, { fromVersion: '2.4.1' }).nextVersion).toBe('3.0.0');
  });

  it('leaves the version alone when nothing changed', () => {
    const spec: PromptSpec = { source: 'a', variables: [] };
    expect(classifyEdit(spec, spec, { fromVersion: '2.4.1' }).nextVersion).toBe('2.4.1');
  });
});

describe('verdict shape', () => {
  it('sorts the most severe reason first', () => {
    const before: PromptSpec = { source: 'Hi.', variables: [] };
    const after: PromptSpec = {
      source: 'Hi there.\n{{#if extra}}\nmore\n{{/if}}\n',
      variables: [{ name: 'extra', required: false, default: '' }],
    };
    const verdict = classifyEdit(before, after);
    expect(verdict.reasons[0]?.severity).toBe('major');
    expect(verdict.reasons[1]?.severity).toBe('minor');
  });

  it('collapses one difference that shows up on several paths into one reason', () => {
    const variables: PromptSpec['variables'] = [{ name: 'x', required: false, default: '' }];
    const before: PromptSpec = { source: '{{#if x}}A{{else}}B{{/if}} tail.', variables };
    const after: PromptSpec = { source: '{{#if x}}A{{else}}B{{/if}} tail!', variables };
    const verdict = classifyEdit(before, after);
    expect(verdict.pathsCompared).toBe(2);
    expect(verdict.reasons).toHaveLength(1);
    expect(verdict.reasons[0]?.conditions).toEqual(['"x" is empty', '"x" is set']);
  });

  it('counts every path pair it compared', () => {
    const variables: PromptSpec['variables'] = [{ name: 'x', required: false, default: '' }];
    const before: PromptSpec = { source: '{{#if x}}A{{else}}B{{/if}}', variables };
    const after: PromptSpec = {
      source: '{{#if x}}A{{else}}B{{/if}}{{#if y}}C{{/if}}',
      variables: [...variables, { name: 'y', required: false, default: '' }],
    };
    // The new conditional is pinned falsy for old callers, so it does not multiply the pairs.
    expect(classifyEdit(before, after).pathsCompared).toBe(2);
  });
});
