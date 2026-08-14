# prompt-semver-gate

Decide whether a prompt edit is a patch, a minor, or a major by what it does to the call sites that did not change.

```ts
import { classifyEdit } from 'prompt-semver-gate';

const variables = [
  { name: 'question', required: true },
  { name: 'legacy_mode', required: false, default: '' },
  { name: 'account_id', required: false, default: '' },
  { name: 'acct_id', required: false, default: '' },
];

const before = {
  source: 'Answer the question.\n{{#if legacy_mode}}\nLook up {{account_id}} first.\n{{/if}}\n{{question}}\n',
  variables,
};
const after = {
  source: 'Answer the question.\n{{#if legacy_mode}}\nLook up {{acct_id}} first.\n{{/if}}\n{{question}}\n',
  variables,
};

const verdict = classifyEdit(before, after, {
  fromVersion: '2.4.1',
  fixtures: [
    { name: 'standard', bindings: { question: 'What is the balance?' } },
    {
      name: 'legacy',
      bindings: { question: 'What is the balance?', legacy_mode: 'on', account_id: 'A-1', acct_id: 'A-1' },
    },
  ],
});
```

One variable was renamed inside a conditional. Both fixtures render byte for byte identically through both versions:

```jsonc
{
  "bump": "major",
  "nextVersion": "3.0.0",
  "reasons": [
    {
      "code": "RENDER_CHANGED",
      "severity": "major",
      "impact": "render",
      "message": "The previous version rendered the value of \"account_id\" at this position and the new version renders the value of \"acct_id\" instead. Existing call sites bind \"account_id\", so this position is now filled from a variable they never set. ...",
      "conditions": ["\"legacy_mode\" is set"],
      "witnessedByFixture": false
    }
  ],
  "fixtures": {
    "total": 2,
    "renderedDifferently": 0,
    "pathsTotal": 2,
    "pathsCovered": 2,
    "majorsNoFixtureWitnesses": 1
  }
}
```

Full path coverage, zero rendered differences, and still a major.

## The ladder is about call sites, not about diff size

Three levels, and each one is a claim that can be proved or disproved:

- **major**: there is a binding that was valid under the old contract and now either stops being valid or renders different bytes.
- **minor**: no old binding renders differently, and the new contract accepts strictly more than the old one.
- **patch**: no binding of any kind renders differently, and the contract is unchanged.

Everything below follows from taking that literally.

## A whitespace only edit is a major

Adding a blank line between two paragraphs changes nothing a reviewer would call behavior, so the obvious classifier calls it a patch. It is a major, because every existing caller now sends different bytes:

- the token boundaries move, so the shared prefix that a provider side cache was reusing stops matching at the first changed character,
- the render gets longer, so the point at which an over budget prompt is truncated moves with it,
- and every eval score recorded against the old bytes is now a score for a prompt nobody sends.

`renderShape` reports both effects directly. For a blank line inserted after the first sentence of a two line system prompt:

```ts
verdict.renderShape;
// { sharedPrefixChars: 29, prefixCacheInvalidated: true, literalLengthDelta: { min: 1, max: 1 } }
```

`sharedPrefixChars` is measured on the deterministic head of the template, meaning the text that every render starts with regardless of what the caller passes. Pass your provider's tokenizer as `tokenize` and the same number comes back in tokens as well. Treat the token count as an upper bound: the token that straddles the boundary between the head and the first interpolated value can still differ once a value is substituted, so token divergence can start at or before the character where the text diverges, never after it.

What is a patch, then? Edits that provably change no rendered byte for anybody:

```ts
classifyEdit({ source: 'Hi {{name}}!', ... }, { source: 'Hi {{  name  }}!', ... }).bump;  // 'patch'
classifyEdit({ source: 'Do it.{{! rev 1 }}', ... }, { source: 'Do it.{{! rev 2 }}', ... }).bump;  // 'patch'
classifyEdit({ source: '{{#each xs as row}}{{row}}{{/each}}', ... },
             { source: '{{#each xs as entry}}{{entry}}{{/each}}', ... }).bump;  // 'patch'
```

Whitespace inside a tag, comment text, and loop item names never reach the output, so they are the only edits that land here.

## An optional variable with a default is not automatically a minor

The declaration reads as purely additive. Nobody has to pass it, so nobody breaks. That is true of the contract and false of the render, because the default is rendered for every caller that omits the variable, and every existing caller omits it:

```ts
// before: "Answer the question.\n"
// after:  "Answer the question.\n{{tone_note}}"   tone_note: optional, default "Use a formal tone."
verdict.bump;    // 'major'
verdict.reasons; // OPTIONAL_VARIABLE_ADDED (minor, contract) and RENDER_CHANGED (major, render)
```

Both reasons are true at once, which is why they are reported separately with an `impact` field. The interface really did widen. The render really did change for callers who wrote no code.

The addition is a minor when the guard makes it inert, and this module can prove that case rather than assume it:

```
Answer the question.
{{#if verbose}}
Explain your reasoning.
{{/if}}
```

With `verbose` optional and defaulting to the empty string, no old caller can make that branch true, and the standalone block lines leave no residue when it is false, so the render is identical and the verdict is `minor`. Put a single character of text on the same line as `{{#if verbose}}` and the tag stops being standalone, the blank line survives into every render, and the same edit becomes a major. That is the correct answer, not a quirk.

## The case that makes fixture diffing useless

Rename a variable that appears only inside a conditional branch that two percent of inputs take.

The classifier that renders a fixture set through both versions and diffs the output sees nothing. Not because its fixtures are thin: even with a fixture that reaches the branch, if that fixture happens to bind old and new names to the same string, the bytes match. It stamps patch, ships, and the branch quietly starts interpolating a variable that no call site sets.

This module never uses a fixture to prove that something did not change. Comparison happens over **render paths**, not renders. A path is one reachable way through the template, described by the constraints on the caller's variables that select it plus the flat sequence of things it renders. For each path through the old template, the new template is walked under that same set of constraints, and the two sequences are compared position by position. Two variable references at the same position with different names are a difference, whatever any concrete value would have rendered.

Fixtures are still worth supplying, for the opposite reason. They can raise confidence, and they can never lower a verdict:

```ts
verdict.fixtures;
// { pathsTotal: 2, pathsCovered: 2, renderedDifferently: 0, majorsNoFixtureWitnesses: 1 }
```

`majorsNoFixtureWitnesses` is the count of major findings that no fixture exposes. It is not a warning about your fixtures being incomplete here: coverage is 2 of 2. It is the measurement of exactly how much a diff based tool would have missed.

## Enumerating paths, and refusing when it cannot

Path enumeration is only sound if impossible paths are pruned, so the walk carries a constraint set and checks each branch against it before forking:

```ts
enumerateRenderPaths({
  source: '{{#if tone == "formal"}}F{{else}}{{#if tone == "casual"}}C{{else}}N{{/if}}{{/if}}',
  variables: [{ name: 'tone', required: false, default: '' }],
}).length;  // 3, not 4
```

`tone` cannot be both `"formal"` and `"casual"`, and a difference found only on an impossible path is a false major: a release blocked over text no caller can reach. The same tracker knows that a nested `{{#if x}}` inside `{{#if x}}` has no false arm, and that a list already known to be non empty cannot iterate zero times.

When the path count exceeds `maxPaths` (256 by default) the module refuses instead of sampling. Sampling would let a change hide on an unsampled path and come back labelled as a smaller bump than it is, which is the exact failure this module exists to prevent.

The same reflex applies to the template language. Anything that would force a guess is refused with a full sentence saying what to do instead:

- a variable used in the template but not declared, because required and optional-with-default are the two answers that decide the verdict and the template alone does not say which,
- a list variable interpolated directly, because joining with a comma, a newline, or nothing are three different prompts and picking one hides that choice from the gate,
- a condition on a loop item, because it is true for some items and false for others inside a single render, so it does not partition call sites,
- a loop item name that shadows a declared variable, because a rename of the outer name would then look local and harmless,
- a call site key the contract does not declare, because the usual cause is a misspelled variable name, and ignoring it renders the default instead, which looks like a working call,
- a required variable that also has a default, and a version string carrying prerelease or build metadata.

## Known limitations

**The template language is deliberately small.** Interpolation, comments, `{{#if}}` with truthiness or a string equality test, and `{{#each ... as ...}}`. There is no escape for a literal `{{`, no filters, no arithmetic, no partials. If your prompts live in Jinja or Handlebars, this classifies a translation of them rather than the originals, and the translation is your responsibility.

**Truncation is reported as a literal length delta, not a cut point.** The length a caller's values contribute is unknown at classification time, so `literalLengthDelta` reports how much the fixed text grew or shrank on each compared path. That is the amount the cut moves for a render already at the budget, and it says nothing about renders below it.

**The path count is exponential in the number of independent conditionals.** Eight of them reach the default limit of 256. Raising `maxPaths` works and costs time; splitting the prompt is usually the better answer.

**A loop is modelled as zero iterations or one.** That is exact for this language, since every iteration renders the same body against the same outer variables, so nothing can differ at the second iteration that did not already differ at the first. It would stop being exact the moment the language gained an index or a first/last marker.

**Equality constraints are tracked, ordering is not.** The classifier knows `tone == "formal"` excludes `tone == "casual"`. It has no notion of numbers or ranges, because the language has no comparison operator to build one from.

**A verdict is about rendered bytes, not about meaning.** Fixing a typo in an instruction is a major here, since every call site's prompt changes. If your release policy wants prose fixes to be patches, filter on `reason.impact` and `reason.code` rather than on `bump`. The verdict will not soften on its own.

## Test

```bash
npm install
npm test   # 115 tests: standalone stripping, path pruning, contract deltas, fixture blind spots
```

## License

MIT
