import { PromptGateError, quote } from './errors.js';
import {
  ConstraintSet,
  commonPrefix,
  expandPaths,
  literalHead,
  literalLength,
  resolverFor,
  type RenderPath,
  type Segment,
} from './paths.js';
import {
  compileSpec,
  renderCompiled,
  validateBindings,
  type Bindings,
  type CompiledDecl,
  type CompiledSpec,
  type Node,
  type PromptSpec,
} from './template.js';

export type Bump = 'none' | 'patch' | 'minor' | 'major';

export type ReasonCode =
  | 'REQUIRED_VARIABLE_ADDED'
  | 'OPTIONAL_VARIABLE_ADDED'
  | 'VARIABLE_REMOVED'
  | 'VARIABLE_KIND_CHANGED'
  | 'VARIABLE_BECAME_REQUIRED'
  | 'VARIABLE_BECAME_OPTIONAL'
  | 'DEFAULT_CHANGED'
  | 'RENDER_CHANGED'
  | 'SOURCE_CHANGED_WITHOUT_RENDER_EFFECT';

export interface Reason {
  readonly code: ReasonCode;
  readonly severity: 'patch' | 'minor' | 'major';
  /** 'contract' breaks or widens the call signature, 'render' changes bytes, 'inert' changes neither. */
  readonly impact: 'contract' | 'render' | 'inert';
  readonly message: string;
  /** The caller conditions under which this applies. Empty means it applies to every caller. */
  readonly conditions: readonly string[];
  /** Whether any supplied fixture actually exposes this. A false here on a major is the point of the module. */
  readonly witnessedByFixture: boolean;
}

export interface RenderShapeReport {
  /** Characters of leading text that every render of both versions still shares. */
  readonly sharedPrefixChars: number;
  /** Leading tokens both versions still share. Present only when a tokenizer was supplied. */
  readonly sharedPrefixTokens?: number;
  /** True when the previously cacheable head no longer matches end to end. */
  readonly prefixCacheInvalidated: boolean;
  /** Change in the literal (non variable) length of a render, across all compared paths. */
  readonly literalLengthDelta: { readonly min: number; readonly max: number };
}

export interface FixtureReport {
  readonly total: number;
  readonly renderedDifferently: number;
  readonly rejectedByNewContract: number;
  readonly pathsTotal: number;
  readonly pathsCovered: number;
  readonly uncoveredConditions: readonly string[];
  /** Major reasons no fixture exposes. This is exactly what a diff of fixture renders misses. */
  readonly majorsNoFixtureWitnesses: number;
}

export interface Verdict {
  readonly bump: Bump;
  readonly nextVersion?: string;
  readonly reasons: readonly Reason[];
  readonly pathsCompared: number;
  readonly renderShape: RenderShapeReport;
  readonly fixtures?: FixtureReport;
}

export interface Fixture {
  readonly name: string;
  readonly bindings: Bindings;
}

export interface ClassifyOptions {
  /** Refuse rather than sample when a template has more reachable paths than this. Default 256. */
  readonly maxPaths?: number;
  /** Known call sites. They can raise confidence in a verdict, and they can never lower one. */
  readonly fixtures?: readonly Fixture[];
  /** Supply the provider tokenizer to report the shared prefix in tokens as well as characters. */
  readonly tokenize?: (text: string) => readonly string[];
  /** When given, the verdict carries the version this edit should be released as. */
  readonly fromVersion?: string;
}

const RANK: Record<Bump, number> = { none: 0, patch: 1, minor: 2, major: 3 };

interface ReasonDraft {
  code: ReasonCode;
  severity: 'patch' | 'minor' | 'major';
  impact: 'contract' | 'render' | 'inert';
  message: string;
  conditions: Set<string>;
  constraints: ConstraintSet[];
  variable?: string;
}

/**
 * Classifies an edit to a prompt template.
 *
 * The rule the whole module is built on: a bump describes what happens to call sites that did
 * not change. `major` means some binding that was valid before either stops being valid or
 * renders different bytes. `minor` means no old binding renders differently and the contract
 * accepts strictly more. `patch` means no binding of any kind renders differently.
 */
export function classifyEdit(before: PromptSpec, after: PromptSpec, options: ClassifyOptions = {}): Verdict {
  const maxPaths = options.maxPaths ?? 256;
  if (!Number.isInteger(maxPaths) || maxPaths < 1) {
    throw new PromptGateError(
      'PATH_LIMIT',
      `maxPaths was given as ${String(options.maxPaths)}, which is not a positive whole number. The path limit decides when the classifier refuses instead of sampling, so it cannot be zero, fractional, or negative. Pass a positive integer or leave it unset to use the default of 256.`,
    );
  }

  const b = compileSpec(before, 'before');
  const a = compileSpec(after, 'after');

  const drafts: ReasonDraft[] = [];
  const referenced = new Set([...referencedNames(b), ...referencedNames(a)]);
  const addedNames = new Set<string>();

  /* ---------------------------------------------------------- contract delta */

  for (const decl of b.decls.values()) {
    if (a.decls.has(decl.name)) continue;
    drafts.push({
      code: 'VARIABLE_REMOVED',
      severity: 'major',
      impact: 'contract',
      message: `The new version no longer declares ${quote(decl.name)}. A call site that still passes it is now rejected as an unknown key, and one that stops passing it renders a prompt with that value missing. Keep the variable declared, even when the template stops using it, if existing callers must keep working.`,
      conditions: new Set(),
      constraints: [],
      variable: decl.name,
    });
  }

  for (const decl of a.decls.values()) {
    const previous = b.decls.get(decl.name);
    if (previous === undefined) {
      addedNames.add(decl.name);
      if (decl.required) {
        drafts.push({
          code: 'REQUIRED_VARIABLE_ADDED',
          severity: 'major',
          impact: 'contract',
          message: `The new version requires ${quote(decl.name)}, which the previous version did not declare. Every existing call site omits it, so every existing call site now fails validation. Declare it optional with a default if the old callers have to keep working.`,
          conditions: new Set(),
          constraints: [],
          variable: decl.name,
        });
      } else {
        drafts.push({
          code: 'OPTIONAL_VARIABLE_ADDED',
          severity: 'minor',
          impact: 'contract',
          message: `The new version accepts a new optional variable ${quote(decl.name)}, so the interface takes strictly more than it used to. Whether its default also changes what existing callers render is reported separately.`,
          conditions: new Set(),
          constraints: [],
          variable: decl.name,
        });
      }
      continue;
    }
    if (previous.kind !== decl.kind) {
      drafts.push({
        code: 'VARIABLE_KIND_CHANGED',
        severity: 'major',
        impact: 'contract',
        message: `The variable ${quote(decl.name)} changed kind from "${previous.kind}" to "${decl.kind}". Existing call sites pass the old shape, which the new version rejects. Introduce a differently named variable instead if the old callers must keep working.`,
        conditions: new Set(),
        constraints: [],
        variable: decl.name,
      });
    }
    if (!previous.required && decl.required) {
      drafts.push({
        code: 'VARIABLE_BECAME_REQUIRED',
        severity: 'major',
        impact: 'contract',
        message: `The variable ${quote(decl.name)} became required. Call sites that relied on its default are now rejected. Keep it optional, or release this as a major and update the call sites.`,
        conditions: new Set(),
        constraints: [],
        variable: decl.name,
      });
    }
    if (previous.required && !decl.required) {
      drafts.push({
        code: 'VARIABLE_BECAME_OPTIONAL',
        severity: 'minor',
        impact: 'contract',
        message: `The variable ${quote(decl.name)} became optional. Existing call sites already pass it, so they render exactly as before, and the interface now accepts callers that omit it.`,
        conditions: new Set(),
        constraints: [],
        variable: decl.name,
      });
    }
    if (!sameValue(previous.defaultValue, decl.defaultValue)) {
      const used = referenced.has(decl.name);
      drafts.push({
        code: 'DEFAULT_CHANGED',
        severity: used ? 'major' : 'patch',
        impact: used ? 'render' : 'inert',
        message: used
          ? `The default for ${quote(decl.name)} changed from ${describeValue(previous.defaultValue)} to ${describeValue(decl.defaultValue)}, and the templates use that variable. Every existing call site that omits it renders different bytes without changing a line of its own code.`
          : `The default for ${quote(decl.name)} changed from ${describeValue(previous.defaultValue)} to ${describeValue(decl.defaultValue)}, but neither template reads that variable, so nothing renders differently.`,
        conditions: new Set(),
        constraints: [],
        variable: decl.name,
      });
    }
  }

  /* -------------------------------------------------------- render comparison */

  // Variables only the new version declares cannot be supplied by an existing call site, so in
  // the old world their value is pinned to their default. This is what turns "added an optional
  // variable with a default" from a shrug into a verdict: the default is a constant that renders
  // for every old caller, and it either matches the old bytes or it does not.
  const substitutions = new Map<string, string>();
  for (const name of addedNames) {
    const decl = a.decls.get(name);
    if (decl === undefined || decl.required) continue;
    if (decl.kind === 'text' && typeof decl.defaultValue === 'string') {
      substitutions.set(name, decl.defaultValue);
    }
  }

  const beforePaths = expandPaths(b, new ConstraintSet(), maxPaths);
  const afterPathsStandalone = expandPaths(a, new ConstraintSet(), maxPaths);

  const renderDrafts = new Map<string, ReasonDraft>();
  let pathsCompared = 0;
  let minDelta = Number.POSITIVE_INFINITY;
  let maxDelta = Number.NEGATIVE_INFINITY;

  for (const beforePath of beforePaths) {
    const seeded = pinAddedVariables(beforePath.constraints, addedNames, a.decls);
    if (seeded === null) continue;
    const afterPaths = expandPaths(a, seeded, maxPaths);
    for (const afterPath of afterPaths) {
      pathsCompared += 1;
      const delta = literalLength(afterPath.segments) - literalLength(beforePath.segments);
      minDelta = Math.min(minDelta, delta);
      maxDelta = Math.max(maxDelta, delta);
      const difference = compareSegments(beforePath.segments, afterPath.segments, substitutions);
      if (difference === null) continue;
      const conditions = afterPath.constraints.describe(b.decls, addedNames);
      const existing = renderDrafts.get(difference.key);
      const condition = conditions.length === 0 ? '' : conditions.join(' and ');
      if (existing) {
        if (condition !== '') existing.conditions.add(condition);
        existing.constraints.push(afterPath.constraints);
      } else {
        renderDrafts.set(difference.key, {
          code: 'RENDER_CHANGED',
          severity: 'major',
          impact: 'render',
          message: `${difference.message} Call sites that did not change now send different bytes, which is a behaviour change for them and it moves both the cached prefix and the point where the prompt is truncated.`,
          conditions: condition === '' ? new Set() : new Set([condition]),
          constraints: [afterPath.constraints],
        });
      }
    }
  }
  for (const draft of renderDrafts.values()) drafts.push(draft);

  const beforeHead = literalHead(beforePaths);
  const afterHead = literalHead(afterPathsStandalone);
  const sharedHead = commonPrefix(beforeHead, afterHead);
  const renderShape: RenderShapeReport = {
    sharedPrefixChars: sharedHead.length,
    ...(options.tokenize
      ? { sharedPrefixTokens: sharedTokenCount(options.tokenize(beforeHead), options.tokenize(afterHead)) }
      : {}),
    prefixCacheInvalidated: sharedHead.length < beforeHead.length,
    literalLengthDelta: {
      min: minDelta === Number.POSITIVE_INFINITY ? 0 : minDelta,
      max: maxDelta === Number.NEGATIVE_INFINITY ? 0 : maxDelta,
    },
  };

  if (drafts.length === 0 && before.source !== after.source) {
    drafts.push({
      code: 'SOURCE_CHANGED_WITHOUT_RENDER_EFFECT',
      severity: 'patch',
      impact: 'inert',
      message: `The template source changed but no binding renders differently and the interface is unchanged. Comments, whitespace inside tags, and loop item names are the only edits that reach this verdict.`,
      conditions: new Set(),
      constraints: [],
    });
  }

  /* ------------------------------------------------------------- fixtures */

  const records = options.fixtures ? evaluateFixtures(b, a, options.fixtures) : undefined;
  const reasons: Reason[] = drafts.map((draft) => ({
    code: draft.code,
    severity: draft.severity,
    impact: draft.impact,
    message: draft.message,
    conditions: [...draft.conditions].sort(),
    witnessedByFixture: records ? isWitnessed(draft, records, b, a) : false,
  }));

  reasons.sort((x, y) => RANK[y.severity] - RANK[x.severity] || x.code.localeCompare(y.code));

  let bump: Bump = 'none';
  for (const reason of reasons) if (RANK[reason.severity] > RANK[bump]) bump = reason.severity;

  const fixtures = records ? summariseFixtures(records, beforePaths, b, a, reasons) : undefined;

  return {
    bump,
    ...(options.fromVersion !== undefined ? { nextVersion: nextVersion(options.fromVersion, bump) } : {}),
    reasons,
    pathsCompared,
    renderShape,
    ...(fixtures ? { fixtures } : {}),
  };
}

/* ------------------------------------------------------------------ helpers */

function referencedNames(spec: CompiledSpec): Set<string> {
  const names = new Set<string>();
  const walk = (nodes: readonly Node[]): void => {
    for (const node of nodes) {
      if (node.kind === 'var') names.add(node.name);
      else if (node.kind === 'if') {
        names.add(node.predicate.name);
        walk(node.whenTrue);
        walk(node.whenFalse);
      } else if (node.kind === 'each') {
        names.add(node.list);
        walk(node.body);
      }
    }
  };
  walk(spec.template.nodes);
  return names;
}

function sameValue(x: string | readonly string[], y: string | readonly string[]): boolean {
  if (typeof x === 'string' || typeof y === 'string') return x === y;
  return x.length === y.length && x.every((item, i) => item === y[i]);
}

function describeValue(value: string | readonly string[]): string {
  return typeof value === 'string' ? quote(value) : `the list [${value.map((v) => quote(v)).join(', ')}]`;
}

/**
 * Combines one old path's assumptions with a pin for every variable only the new version
 * declares. Optional additions are pinned to their default because no existing call site can
 * pass them. Required additions are left free, since they are already a contract break and
 * pretending to know their value would invent render differences that no caller can produce.
 */
function pinAddedVariables(
  base: ConstraintSet,
  addedNames: ReadonlySet<string>,
  decls: ReadonlyMap<string, CompiledDecl>,
): ConstraintSet | null {
  let merged: ConstraintSet | null = base.clone();
  for (const name of addedNames) {
    const decl = decls.get(name);
    if (decl === undefined || decl.required) continue;
    merged = merged === null ? null : merged.pin(name, decl.defaultValue);
  }
  return merged;
}

interface Difference {
  readonly key: string;
  readonly message: string;
}

/**
 * Normalises a path's segments before comparison: adjacent text is joined so that inserting a
 * comment does not read as a change, and variables that only the new contract declares are
 * replaced by the constant their old callers get.
 */
function normalise(segments: readonly Segment[], substitutions: ReadonlyMap<string, string>): Segment[] {
  const out: Segment[] = [];
  const pushText = (value: string): void => {
    if (value === '') return;
    const last = out[out.length - 1];
    if (last !== undefined && last.kind === 'text') out[out.length - 1] = { kind: 'text', value: last.value + value };
    else out.push({ kind: 'text', value });
  };
  for (const segment of segments) {
    if (segment.kind === 'text') pushText(segment.value);
    else if (segment.kind === 'var' && segment.scope === 'binding' && substitutions.has(segment.name)) {
      pushText(substitutions.get(segment.name) as string);
    } else out.push(segment);
  }
  return out;
}

function describeSegment(segment: Segment): string {
  switch (segment.kind) {
    case 'text':
      return `the literal text ${quote(segment.value)}`;
    case 'var':
      return segment.scope === 'item'
        ? `the loop item bound at nesting depth ${segment.name.slice(1)}`
        : `the value of ${quote(segment.name)}`;
    case 'loopStart':
      return `the start of the loop over ${quote(segment.list)}`;
    case 'loopEnd':
      return `the end of the loop over ${quote(segment.list)}`;
  }
}

function compareSegments(
  beforeSegments: readonly Segment[],
  afterSegments: readonly Segment[],
  substitutions: ReadonlyMap<string, string>,
): Difference | null {
  const left = normalise(beforeSegments, substitutions);
  const right = normalise(afterSegments, substitutions);
  const limit = Math.max(left.length, right.length);
  for (let i = 0; i < limit; i++) {
    const x = left[i];
    const y = right[i];
    if (x === undefined) {
      return {
        key: `extra@${i}:${y ? segmentKey(y) : ''}`,
        message: `The new version renders ${y ? describeSegment(y) : 'additional content'} in a position where the previous version rendered nothing.`,
      };
    }
    if (y === undefined) {
      return {
        key: `missing@${i}:${segmentKey(x)}`,
        message: `The new version drops ${describeSegment(x)}, which the previous version rendered here.`,
      };
    }
    if (x.kind === 'text' && y.kind === 'text') {
      if (x.value === y.value) continue;
      const shared = commonPrefix(x.value, y.value).length;
      return {
        key: `text:${quote(x.value.slice(shared), 32)}>${quote(y.value.slice(shared), 32)}`,
        message: `The rendered text diverges ${shared} character${shared === 1 ? '' : 's'} into a literal section: the previous version continued with ${quote(x.value.slice(shared))} and the new version continues with ${quote(y.value.slice(shared))}.`,
      };
    }
    if (x.kind === 'var' && y.kind === 'var') {
      if (x.scope === y.scope && x.name === y.name) continue;
      if (x.scope === 'binding' && y.scope === 'binding') {
        return {
          key: `rename:${x.name}>${y.name}`,
          message: `The previous version rendered the value of ${quote(x.name)} at this position and the new version renders the value of ${quote(y.name)} instead. Existing call sites bind ${quote(x.name)}, so this position is now filled from a variable they never set.`,
        };
      }
    }
    if (x.kind === y.kind && x.kind === 'loopStart' && y.kind === 'loopStart' && x.list === y.list) continue;
    if (x.kind === y.kind && x.kind === 'loopEnd' && y.kind === 'loopEnd' && x.list === y.list) continue;
    return {
      key: `shape@${segmentKey(x)}>${segmentKey(y)}`,
      message: `The previous version rendered ${describeSegment(x)} at this position and the new version renders ${describeSegment(y)}.`,
    };
  }
  return null;
}

function segmentKey(segment: Segment): string {
  switch (segment.kind) {
    case 'text':
      return `t:${segment.value.slice(0, 32)}`;
    case 'var':
      return `v:${segment.scope}:${segment.name}`;
    case 'loopStart':
      return `ls:${segment.list}`;
    case 'loopEnd':
      return `le:${segment.list}`;
  }
}

function sharedTokenCount(before: readonly string[], after: readonly string[]): number {
  const limit = Math.min(before.length, after.length);
  let i = 0;
  while (i < limit && before[i] === after[i]) i += 1;
  return i;
}

/* ------------------------------------------------------------- fixture pass */

interface FixtureRecord {
  readonly name: string;
  readonly bindings: Bindings;
  readonly differs: boolean;
  readonly rejected: boolean;
}

function evaluateFixtures(b: CompiledSpec, a: CompiledSpec, fixtures: readonly Fixture[]): FixtureRecord[] {
  const seen = new Set<string>();
  return fixtures.map((fixture) => {
    if (seen.has(fixture.name)) {
      throw new PromptGateError(
        'BINDING_INVALID',
        `Two fixtures are both named ${quote(fixture.name)}. Fixture names appear in coverage output as the evidence for a verdict, so duplicates would make that evidence ambiguous. Give each fixture a distinct name.`,
      );
    }
    seen.add(fixture.name);
    // A fixture that is not valid against the previous contract is not an existing call site,
    // and only existing call sites can serve as evidence about what an edit does to them.
    validateBindings(b, fixture.bindings, `Fixture ${quote(fixture.name)}`);
    const beforeRender = renderCompiled(b, fixture.bindings, `Fixture ${quote(fixture.name)}`);
    let afterRender: string | null = null;
    try {
      // Deliberately unfiltered: an unchanged call site passes exactly the keys it always did,
      // so a removed variable has to surface here as a rejection, not be quietly dropped.
      afterRender = renderCompiled(a, fixture.bindings, `Fixture ${quote(fixture.name)}`);
    } catch (error) {
      if (!(error instanceof PromptGateError)) throw error;
      afterRender = null;
    }
    return {
      name: fixture.name,
      bindings: fixture.bindings,
      rejected: afterRender === null,
      differs: afterRender === null || afterRender !== beforeRender,
    };
  });
}

function isWitnessed(draft: ReasonDraft, records: readonly FixtureRecord[], b: CompiledSpec, a: CompiledSpec): boolean {
  const name = draft.variable;
  switch (draft.code) {
    case 'REQUIRED_VARIABLE_ADDED':
    case 'VARIABLE_BECAME_REQUIRED':
      return name !== undefined && records.some((r) => r.bindings[name] === undefined && r.rejected);
    case 'VARIABLE_REMOVED':
    case 'VARIABLE_KIND_CHANGED':
      return name !== undefined && records.some((r) => r.bindings[name] !== undefined && r.differs);
    case 'DEFAULT_CHANGED':
      return name !== undefined && records.some((r) => r.bindings[name] === undefined && r.differs);
    case 'RENDER_CHANGED': {
      // A fixture only witnesses a render change when it both reaches the condition and actually
      // renders differently. Reaching it is not enough: two variables can hold the same string in
      // every fixture, which is precisely how a rename inside a rare branch escapes a diff.
      for (const record of records) {
        if (!record.differs) continue;
        const resolve = combinedResolver(b, a, record.bindings);
        if (draft.constraints.some((cs) => cs.satisfiedBy(resolve))) return true;
      }
      return false;
    }
    default:
      return false;
  }
}

function combinedResolver(
  b: CompiledSpec,
  a: CompiledSpec,
  bindings: Bindings,
): (name: string) => string | readonly string[] | undefined {
  const fromBefore = resolverFor(b, bindings);
  const fromAfter = resolverFor(a, bindings);
  return (name) => fromBefore(name) ?? fromAfter(name);
}

function summariseFixtures(
  records: readonly FixtureRecord[],
  beforePaths: readonly RenderPath[],
  b: CompiledSpec,
  a: CompiledSpec,
  reasons: readonly Reason[],
): FixtureReport {
  const uncovered: string[] = [];
  let covered = 0;
  for (const path of beforePaths) {
    const reached = records.some((record) => path.constraints.satisfiedBy(combinedResolver(b, a, record.bindings)));
    if (reached) covered += 1;
    else {
      const described = path.constraints.describe(b.decls, new Set());
      uncovered.push(described.length === 0 ? 'the unconditional path' : described.join(' and '));
    }
  }
  return {
    total: records.length,
    renderedDifferently: records.filter((r) => r.differs).length,
    rejectedByNewContract: records.filter((r) => r.rejected).length,
    pathsTotal: beforePaths.length,
    pathsCovered: covered,
    uncoveredConditions: uncovered,
    majorsNoFixtureWitnesses: reasons.filter((r) => r.severity === 'major' && !r.witnessedByFixture).length,
  };
}

/* -------------------------------------------------------------- versioning */

const SEMVER = /^(\d+)\.(\d+)\.(\d+)$/;

export function nextVersion(current: string, bump: Bump): string {
  const parsed = SEMVER.exec(current.trim());
  if (!parsed) {
    throw new PromptGateError(
      'VERSION_INVALID',
      `The version ${quote(current)} is not a plain "major.minor.patch" number. Prerelease and build metadata are not accepted because there is no single correct way to bump them, and inventing one would put a wrong version on a released prompt. Pass a released version such as "1.4.2".`,
    );
  }
  const major = Number(parsed[1]);
  const minor = Number(parsed[2]);
  const patch = Number(parsed[3]);
  switch (bump) {
    case 'major':
      return `${major + 1}.0.0`;
    case 'minor':
      return `${major}.${minor + 1}.0`;
    case 'patch':
      return `${major}.${minor}.${patch + 1}`;
    case 'none':
      return `${major}.${minor}.${patch}`;
  }
}
