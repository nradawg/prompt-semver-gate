import { PromptGateError, quote } from './errors.js';
import type { Bindings, CompiledDecl, CompiledSpec, Node, Predicate } from './template.js';
import { isTruthy } from './template.js';

/**
 * A render path is one reachable way through a template, described by the constraints on the
 * caller's variables that select it plus the flat sequence of things it renders.
 *
 * Paths, not fixtures, are the unit of comparison in this module. A fixture set answers "did
 * these inputs render differently", which is a question about the fixtures. A path set answers
 * "is there any input that renders differently", which is the question a version gate is
 * actually asking.
 */
export type Segment =
  | { readonly kind: 'text'; readonly value: string }
  | { readonly kind: 'var'; readonly name: string; readonly scope: 'binding' | 'item' }
  | { readonly kind: 'loopStart'; readonly list: string }
  | { readonly kind: 'loopEnd'; readonly list: string };

export interface RenderPath {
  readonly constraints: ConstraintSet;
  readonly segments: readonly Segment[];
}

interface VarFacts {
  truthy?: boolean;
  equals?: string;
  notEquals?: Set<string>;
}

/**
 * The facts a path assumes about the caller's variables.
 *
 * This exists so that impossible paths are never compared. Enumerating branches without a
 * consistency check produces paths such as `tone == "formal"` and `tone == "casual"` both true,
 * and a difference found only on an impossible path is a false major: the gate would block a
 * release over text no caller can ever reach.
 */
export class ConstraintSet {
  private readonly facts = new Map<string, VarFacts>();

  clone(): ConstraintSet {
    const copy = new ConstraintSet();
    for (const [name, f] of this.facts) {
      copy.facts.set(name, {
        truthy: f.truthy,
        equals: f.equals,
        notEquals: f.notEquals ? new Set(f.notEquals) : undefined,
      });
    }
    return copy;
  }

  names(): string[] {
    return [...this.facts.keys()].sort();
  }

  /** Returns true or false when the path already decides the predicate, undefined when it does not. */
  evaluate(p: Predicate): boolean | undefined {
    const f = this.facts.get(p.name);
    if (f === undefined) return undefined;
    if (p.op === 'truthy') {
      if (f.truthy !== undefined) return f.truthy;
      if (f.equals !== undefined) return f.equals !== '';
      return undefined;
    }
    const positive = evaluateEquality(f, p.literal);
    if (positive === undefined) return undefined;
    return p.op === 'eq' ? positive : !positive;
  }

  /** Returns a new set with the predicate forced to `value`, or null when that is impossible. */
  assume(p: Predicate, value: boolean): ConstraintSet | null {
    const next = this.clone();
    const f = next.facts.get(p.name) ?? {};
    next.facts.set(p.name, f);
    const ok = p.op === 'truthy' ? applyTruthy(f, value) : applyEquality(f, p.literal, p.op === 'eq' ? value : !value);
    return ok ? next : null;
  }

  /** Pins a variable to a known value, used for variables that only the new version declares. */
  pin(name: string, value: string | readonly string[]): ConstraintSet | null {
    const next = this.clone();
    const f = next.facts.get(name) ?? {};
    next.facts.set(name, f);
    if (typeof value === 'string') {
      return applyEquality(f, value, true) ? next : null;
    }
    return applyTruthy(f, value.length > 0) ? next : null;
  }

  signature(): string {
    const parts: string[] = [];
    for (const name of this.names()) {
      const f = this.facts.get(name);
      if (f === undefined) continue;
      const not = f.notEquals ? [...f.notEquals].sort().map((v) => JSON.stringify(v)).join(',') : '';
      parts.push(`${name}[t=${f.truthy ?? '?'};e=${f.equals === undefined ? '?' : JSON.stringify(f.equals)};n=${not}]`);
    }
    return parts.join('|');
  }

  /** True when a concrete set of values falls inside the region this path describes. */
  satisfiedBy(resolve: (name: string) => string | readonly string[] | undefined): boolean {
    for (const [name, f] of this.facts) {
      const value = resolve(name);
      if (value === undefined) return false;
      if (f.truthy !== undefined && isTruthy(value) !== f.truthy) return false;
      const text = typeof value === 'string' ? value : undefined;
      if (f.equals !== undefined && text !== f.equals) return false;
      if (f.notEquals && text !== undefined && f.notEquals.has(text)) return false;
    }
    return true;
  }

  /** Human readable form used in verdict messages, so a reason names the callers it applies to. */
  describe(decls: ReadonlyMap<string, CompiledDecl>, skip: ReadonlySet<string>): string[] {
    const out: string[] = [];
    for (const name of this.names()) {
      if (skip.has(name)) continue;
      const f = this.facts.get(name);
      if (f === undefined) continue;
      const isList = decls.get(name)?.kind === 'list';
      if (f.equals !== undefined) {
        out.push(f.equals === '' ? `${quote(name)} is empty` : `${quote(name)} is ${quote(f.equals)}`);
      } else if (f.truthy !== undefined) {
        if (isList) out.push(f.truthy ? `${quote(name)} has at least one item` : `${quote(name)} is empty`);
        else out.push(f.truthy ? `${quote(name)} is set` : `${quote(name)} is empty`);
      }
      if (f.notEquals) {
        for (const value of [...f.notEquals].sort()) {
          if (value === '' || f.equals !== undefined || f.truthy !== undefined) continue;
          out.push(`${quote(name)} is not ${quote(value)}`);
        }
      }
    }
    return out;
  }
}

function evaluateEquality(f: VarFacts, literal: string): boolean | undefined {
  if (f.equals !== undefined) return f.equals === literal;
  if (f.notEquals?.has(literal)) return false;
  if (f.truthy === false) return literal === '';
  if (f.truthy === true && literal === '') return false;
  return undefined;
}

function applyTruthy(f: VarFacts, value: boolean): boolean {
  if (f.truthy !== undefined && f.truthy !== value) return false;
  if (f.equals !== undefined && (f.equals !== '') !== value) return false;
  f.truthy = value;
  if (value) {
    (f.notEquals ??= new Set()).add('');
  } else {
    if (f.notEquals?.has('')) return false;
    f.equals = '';
  }
  return true;
}

function applyEquality(f: VarFacts, literal: string, positive: boolean): boolean {
  if (positive) {
    if (f.equals !== undefined && f.equals !== literal) return false;
    if (f.notEquals?.has(literal)) return false;
    if (f.truthy !== undefined && f.truthy !== (literal !== '')) return false;
    f.equals = literal;
    f.truthy = literal !== '';
    return true;
  }
  if (f.equals !== undefined) return f.equals !== literal;
  (f.notEquals ??= new Set()).add(literal);
  // "not empty" and "truthy" are the same fact, and recording only one of them would let a
  // later `{{#if x}}` fork into a branch this path has already ruled out.
  if (literal === '') {
    if (f.truthy === false) return false;
    f.truthy = true;
  }
  return true;
}

interface Partial {
  cs: ConstraintSet;
  segments: Segment[];
}

/**
 * Enumerates every reachable path through a template under a starting set of assumptions.
 *
 * `seed` is how the new version is measured against the old world: the constraints of one old
 * path, plus a pin for every variable the old contract did not have, since an existing call
 * site cannot supply those and therefore always gets their default.
 */
export function expandPaths(spec: CompiledSpec, seed: ConstraintSet, maxPaths: number): RenderPath[] {
  const states = expand(spec.template.nodes, [{ cs: seed, segments: [] }], [], maxPaths, spec.label);
  return states.map((s) => ({ constraints: s.cs, segments: s.segments }));
}

function expand(
  nodes: readonly Node[],
  incoming: readonly Partial[],
  aliases: readonly string[],
  maxPaths: number,
  label: string,
): Partial[] {
  let frontier: Partial[] = incoming.map((p) => ({ cs: p.cs, segments: [...p.segments] }));
  for (const node of nodes) {
    const next: Partial[] = [];
    for (const state of frontier) {
      if (node.kind === 'text') {
        state.segments.push({ kind: 'text', value: node.value });
        next.push(state);
        continue;
      }
      if (node.kind === 'var') {
        const depth = aliases.indexOf(node.name);
        // A loop item is normalised to its nesting depth so that renaming the item binding is
        // recognised as the local, unobservable rename it is, while renaming a real variable
        // stays visible.
        state.segments.push(
          depth === -1
            ? { kind: 'var', name: node.name, scope: 'binding' }
            : { kind: 'var', name: `$${depth}`, scope: 'item' },
        );
        next.push(state);
        continue;
      }
      if (node.kind === 'if') {
        const decided = state.cs.evaluate(node.predicate);
        const options: boolean[] = decided === undefined ? [true, false] : [decided];
        for (const branch of options) {
          const cs = decided === undefined ? state.cs.assume(node.predicate, branch) : state.cs;
          if (cs === null) continue;
          const body = branch ? node.whenTrue : node.whenFalse;
          for (const sub of expand(body, [{ cs, segments: [...state.segments] }], aliases, maxPaths, label)) {
            next.push(sub);
          }
        }
        continue;
      }
      // A loop renders zero times or one or more times. One iteration is a faithful
      // representative of "one or more" here because every iteration renders the same body
      // against the same outer variables, so nothing can differ at the second iteration that
      // did not already differ at the first.
      const listPredicate: Predicate = { op: 'truthy', name: node.list };
      const decided = state.cs.evaluate(listPredicate);
      const options: boolean[] = decided === undefined ? [true, false] : [decided];
      for (const nonEmpty of options) {
        const cs = decided === undefined ? state.cs.assume(listPredicate, nonEmpty) : state.cs;
        if (cs === null) continue;
        if (!nonEmpty) {
          next.push({ cs, segments: [...state.segments] });
          continue;
        }
        const start: Partial = {
          cs,
          segments: [...state.segments, { kind: 'loopStart', list: node.list }],
        };
        for (const sub of expand(node.body, [start], [...aliases, node.alias], maxPaths, label)) {
          sub.segments.push({ kind: 'loopEnd', list: node.list });
          next.push(sub);
        }
      }
    }
    frontier = next;
    if (frontier.length > maxPaths) {
      throw new PromptGateError(
        'PATH_LIMIT',
        `The ${label} template has more than ${maxPaths} reachable render paths. This module classifies an edit by comparing every path, and sampling a subset instead would let a change hide on an unsampled path and be reported as a smaller bump than it is. Raise maxPaths if you accept the cost, or split the template so that independent conditionals live in separate prompts.`,
      );
    }
  }
  return frontier;
}

/**
 * Builds the value lookup a fixture presents to the constraint checker: explicit bindings
 * first, then declared defaults for anything the fixture leaves out.
 */
export function resolverFor(spec: CompiledSpec, bindings: Bindings): (name: string) => string | readonly string[] | undefined {
  return (name) => {
    const bound = bindings[name];
    if (bound !== undefined) return bound;
    const decl = spec.decls.get(name);
    return decl ? decl.defaultValue : undefined;
  };
}

export function literalLength(segments: readonly Segment[]): number {
  let total = 0;
  for (const s of segments) if (s.kind === 'text') total += s.value.length;
  return total;
}

/**
 * The deterministic head of a template: the text every render starts with, whatever the caller
 * passes. This is the part a provider side prefix cache can actually reuse, so it is measured
 * separately from the rest of the render.
 */
export function literalHead(paths: readonly RenderPath[]): string {
  let head: string | undefined;
  for (const path of paths) {
    let text = '';
    for (const segment of path.segments) {
      if (segment.kind !== 'text') break;
      text += segment.value;
    }
    head = head === undefined ? text : commonPrefix(head, text);
  }
  return head ?? '';
}

export function commonPrefix(a: string, b: string): string {
  const limit = Math.min(a.length, b.length);
  let i = 0;
  while (i < limit && a[i] === b[i]) i += 1;
  return a.slice(0, i);
}
