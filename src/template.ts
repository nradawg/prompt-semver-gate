import { PromptGateError, at, quote } from './errors.js';

/**
 * A deliberately small template language. It has to be small because the classifier
 * reasons about every path through it, and a language with arbitrary expressions has
 * paths that cannot be enumerated. Everything supported here is decidable:
 *
 *   {{name}}                       interpolate a text variable
 *   {{! note }}                    comment, renders nothing
 *   {{#if pred}} a {{else}} b {{/if}}
 *   {{#each items as row}} {{row}} {{/each}}
 *
 * pred is one of: name | name == "literal" | name != "literal"
 */

export type VariableKind = 'text' | 'list';

export interface VariableDecl {
  readonly name: string;
  /** Defaults to 'text'. A 'list' variable can only be iterated, never interpolated. */
  readonly kind?: VariableKind;
  readonly required: boolean;
  /** Rendered when a caller omits an optional variable. Omitting it means the empty value. */
  readonly default?: string | readonly string[];
}

/** A prompt template plus the interface it presents to its call sites. */
export interface PromptSpec {
  readonly source: string;
  readonly variables: readonly VariableDecl[];
}

export interface CompiledDecl {
  readonly name: string;
  readonly kind: VariableKind;
  readonly required: boolean;
  readonly defaultValue: string | readonly string[];
}

export interface CompiledSpec {
  readonly label: string;
  readonly template: Template;
  readonly decls: ReadonlyMap<string, CompiledDecl>;
}

export type Predicate =
  | { readonly op: 'truthy'; readonly name: string }
  | { readonly op: 'eq'; readonly name: string; readonly literal: string }
  | { readonly op: 'ne'; readonly name: string; readonly literal: string };

export type Node =
  | { readonly kind: 'text'; readonly value: string; readonly offset: number }
  | { readonly kind: 'var'; readonly name: string; readonly offset: number }
  | {
      readonly kind: 'if';
      readonly predicate: Predicate;
      readonly whenTrue: readonly Node[];
      readonly whenFalse: readonly Node[];
      readonly offset: number;
    }
  | {
      readonly kind: 'each';
      readonly list: string;
      readonly alias: string;
      readonly body: readonly Node[];
      readonly offset: number;
    };

export interface Template {
  readonly source: string;
  readonly nodes: readonly Node[];
}

export type Bindings = Readonly<Record<string, string | readonly string[]>>;

const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;

export function predicateKey(p: Predicate): string {
  return p.op === 'truthy' ? `truthy(${p.name})` : `${p.op}(${p.name},${JSON.stringify(p.literal)})`;
}

/* ------------------------------------------------------------------ lexing */

interface RawText {
  kind: 'text';
  value: string;
  offset: number;
}
interface RawTag {
  kind: 'tag';
  body: string;
  offset: number;
  info?: TagInfo;
}
type Raw = RawText | RawTag;

type TagInfo =
  | { t: 'comment' }
  | { t: 'openIf'; predicate: Predicate }
  | { t: 'else' }
  | { t: 'closeIf' }
  | { t: 'openEach'; list: string; alias: string }
  | { t: 'closeEach' }
  | { t: 'var'; name: string };

function lex(source: string): Raw[] {
  const out: Raw[] = [];
  let i = 0;
  while (i < source.length) {
    const open = source.indexOf('{{', i);
    if (open === -1) {
      out.push({ kind: 'text', value: source.slice(i), offset: i });
      break;
    }
    if (open > i) out.push({ kind: 'text', value: source.slice(i, open), offset: i });
    const close = source.indexOf('}}', open + 2);
    if (close === -1) {
      throw new PromptGateError(
        'TEMPLATE_SYNTAX',
        `The tag opened with "{{" at ${at(source, open)} is never closed with "}}". An unclosed tag means the rest of the template is being read as tag syntax instead of prompt text, so the classifier cannot tell literal instructions from interpolation. Close the tag, or move the literal braces into a variable value, because this language has no escape sequence for a literal "{{".`,
      );
    }
    const body = source.slice(open + 2, close);
    if (body.includes('{{')) {
      throw new PromptGateError(
        'TEMPLATE_SYNTAX',
        `The tag starting at ${at(source, open)} contains another "{{" before it is closed, which means an earlier tag was never terminated. Tags cannot nest inside one another. Add the missing "}}" to the earlier tag.`,
      );
    }
    out.push({ kind: 'tag', body, offset: open });
    i = close + 2;
  }
  return out;
}

function parsePredicate(source: string, offset: number, text: string): Predicate {
  const trimmed = text.trim();
  if (trimmed.length === 0) {
    throw new PromptGateError(
      'TEMPLATE_SYNTAX',
      `The "{{#if}}" tag at ${at(source, offset)} has no condition. A condition is required because a branch with no condition has no path the classifier can reason about. Write "{{#if variable}}" or "{{#if variable == \\"value\\"}}".`,
    );
  }
  if (IDENTIFIER.test(trimmed)) return { op: 'truthy', name: trimmed };

  const comparison = /^([A-Za-z_][A-Za-z0-9_]*)\s*(==|!=)\s*"((?:[^"\\]|\\.)*)"$/.exec(trimmed);
  if (comparison) {
    const name = comparison[1] as string;
    const op = comparison[2] === '==' ? 'eq' : 'ne';
    const literal = (comparison[3] as string).replace(/\\(.)/g, '$1');
    return { op, name, literal };
  }
  if (/'/.test(trimmed)) {
    throw new PromptGateError(
      'TEMPLATE_SYNTAX',
      `The condition ${quote(trimmed)} at ${at(source, offset)} uses single quotes. Only double quoted literals are accepted, because accepting both would make ${quote("x == 'a'")} and ${quote('x == "a"')} two spellings of one condition and the classifier would report a rewrite between them as a change. Rewrite the literal with double quotes.`,
    );
  }
  throw new PromptGateError(
    'TEMPLATE_SYNTAX',
    `The condition ${quote(trimmed)} at ${at(source, offset)} is not a supported form. Supported conditions are a bare variable name, "name == \\"literal\\"", and "name != \\"literal\\"". Anything richer than that cannot be enumerated into a finite set of render paths, and a classifier that cannot enumerate the paths has to guess at which call sites an edit affects.`,
  );
}

function classifyTag(source: string, raw: RawTag): TagInfo {
  const body = raw.body.trim();
  if (body.length === 0) {
    throw new PromptGateError(
      'TEMPLATE_SYNTAX',
      `The tag at ${at(source, raw.offset)} is empty. An empty tag is almost always a typo for a variable name that was deleted, and silently rendering nothing there would hide the deletion from the version gate. Remove the tag or name the variable.`,
    );
  }
  if (body.startsWith('!')) return { t: 'comment' };
  if (body === 'else') return { t: 'else' };
  if (body === '/if') return { t: 'closeIf' };
  if (body === '/each') return { t: 'closeEach' };
  if (body === '#if' || body.startsWith('#if ') || body.startsWith('#if\t')) {
    return { t: 'openIf', predicate: parsePredicate(source, raw.offset, body.slice(3)) };
  }
  if (body === '#each' || body.startsWith('#each ') || body.startsWith('#each\t')) {
    const rest = body.slice(5).trim();
    const parts = /^([A-Za-z_][A-Za-z0-9_]*)\s+as\s+([A-Za-z_][A-Za-z0-9_]*)$/.exec(rest);
    if (!parts) {
      throw new PromptGateError(
        'TEMPLATE_SYNTAX',
        `The "{{#each}}" tag at ${at(source, raw.offset)} is written as ${quote(body)}, which is not a supported form. Every loop must name its item explicitly, as in "{{#each items as row}}". An implicit item name would make the item indistinguishable from an outer variable of the same name, and the classifier would then read a rename of that outer variable as harmless.`,
      );
    }
    return { t: 'openEach', list: parts[1] as string, alias: parts[2] as string };
  }
  if (body.startsWith('#') || body.startsWith('/')) {
    throw new PromptGateError(
      'TEMPLATE_SYNTAX',
      `The block tag ${quote(body)} at ${at(source, raw.offset)} is not a known block. The supported blocks are "{{#if}}", "{{else}}", "{{/if}}", "{{#each ... as ...}}", and "{{/each}}". Correct the spelling or remove the tag.`,
    );
  }
  if (!IDENTIFIER.test(body)) {
    throw new PromptGateError(
      'TEMPLATE_SYNTAX',
      `The variable tag ${quote(body)} at ${at(source, raw.offset)} is not a valid name. Names must start with a letter or underscore and contain only letters, digits, and underscores. Expressions are not evaluated inside interpolation, so compute the value at the call site and pass it in as a variable.`,
    );
  }
  return { t: 'var', name: body };
}

/**
 * Mustache style standalone line stripping: a line whose only content is a block tag or a
 * comment disappears entirely, newline included.
 *
 * This rule is not cosmetic, it is the reason a `minor` bump can exist at all. Without it,
 * wrapping new content in "{{#if newFlag}}" on its own line leaves a blank line in the render
 * for every existing caller whose newFlag is unset, and a blank line is a rendered difference,
 * which is a major. With it, an addition guarded by a falsy default is provably inert.
 */
function stripStandaloneLines(raws: readonly Raw[]): Raw[] {
  const items: Raw[] = raws.map((r) => ({ ...r }));
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (item === undefined || item.kind !== 'tag' || item.info === undefined || item.info.t === 'var') continue;
    const prev = i > 0 ? items[i - 1] : undefined;
    const next = i + 1 < items.length ? items[i + 1] : undefined;
    const prevOk = prev === undefined || (prev.kind === 'text' && /(^|\n)[ \t]*$/.test(prev.value));
    const nextOk = next === undefined || (next.kind === 'text' && /^[ \t]*(\r?\n|$)/.test(next.value));
    if (!prevOk || !nextOk) continue;
    if (prev !== undefined && prev.kind === 'text') prev.value = prev.value.replace(/[ \t]*$/, '');
    if (next !== undefined && next.kind === 'text') next.value = next.value.replace(/^[ \t]*(\r?\n|$)/, '');
  }
  // Text runs emptied by stripping are dropped only now. During the loop an empty text run
  // is meaningful: it says the previous standalone line already consumed the newline, so the
  // next tag really is at the start of its own line.
  return items.filter((x) => x.kind !== 'text' || x.value !== '');
}

/* ----------------------------------------------------------------- parsing */

type Frame =
  | { kind: 'if'; predicate: Predicate; offset: number; whenTrue: Node[]; whenFalse: Node[]; inElse: boolean }
  | { kind: 'each'; list: string; alias: string; offset: number; body: Node[] };

function target(root: Node[], stack: readonly Frame[]): Node[] {
  const top = stack[stack.length - 1];
  if (top === undefined) return root;
  if (top.kind === 'each') return top.body;
  return top.inElse ? top.whenFalse : top.whenTrue;
}

export function parseTemplate(source: string): Template {
  const raws = lex(source);
  for (const raw of raws) {
    if (raw.kind === 'tag') raw.info = classifyTag(source, raw);
  }
  const stripped = stripStandaloneLines(raws);

  const root: Node[] = [];
  const stack: Frame[] = [];

  for (const item of stripped) {
    if (item.kind === 'text') {
      target(root, stack).push({ kind: 'text', value: item.value, offset: item.offset });
      continue;
    }
    const info = item.info;
    if (info === undefined) continue;
    switch (info.t) {
      case 'comment':
        break;
      case 'var':
        target(root, stack).push({ kind: 'var', name: info.name, offset: item.offset });
        break;
      case 'openIf':
        stack.push({
          kind: 'if',
          predicate: info.predicate,
          offset: item.offset,
          whenTrue: [],
          whenFalse: [],
          inElse: false,
        });
        break;
      case 'else': {
        const top = stack[stack.length - 1];
        if (top === undefined || top.kind !== 'if') {
          throw new PromptGateError(
            'TEMPLATE_UNBALANCED',
            `The "{{else}}" at ${at(source, item.offset)} is not inside an "{{#if}}" block. An else with no if has no condition attached to it, so the classifier cannot say which call sites reach the text after it. Wrap it in an if or delete it.`,
          );
        }
        if (top.inElse) {
          throw new PromptGateError(
            'TEMPLATE_UNBALANCED',
            `The "{{#if}}" opened at ${at(source, top.offset)} has a second "{{else}}" at ${at(source, item.offset)}. A branch with two else arms has no single meaning, and picking the first or the last would silently discard prompt text. Split the condition into nested if blocks.`,
          );
        }
        top.inElse = true;
        break;
      }
      case 'closeIf': {
        const top = stack.pop();
        if (top === undefined) {
          throw new PromptGateError(
            'TEMPLATE_UNBALANCED',
            `The "{{/if}}" at ${at(source, item.offset)} closes a block that was never opened. Remove it, or add the matching "{{#if}}" above it.`,
          );
        }
        if (top.kind !== 'if') {
          throw new PromptGateError(
            'TEMPLATE_UNBALANCED',
            `The "{{/if}}" at ${at(source, item.offset)} closes an "{{#each}}" block that was opened at ${at(source, top.offset)}. Mismatched closers usually mean a block boundary moved during an edit, which changes which call sites see which text. Use "{{/each}}" here.`,
          );
        }
        target(root, stack).push({
          kind: 'if',
          predicate: top.predicate,
          whenTrue: top.whenTrue,
          whenFalse: top.whenFalse,
          offset: top.offset,
        });
        break;
      }
      case 'openEach':
        stack.push({ kind: 'each', list: info.list, alias: info.alias, offset: item.offset, body: [] });
        break;
      case 'closeEach': {
        const top = stack.pop();
        if (top === undefined) {
          throw new PromptGateError(
            'TEMPLATE_UNBALANCED',
            `The "{{/each}}" at ${at(source, item.offset)} closes a block that was never opened. Remove it, or add the matching "{{#each ... as ...}}" above it.`,
          );
        }
        if (top.kind !== 'each') {
          throw new PromptGateError(
            'TEMPLATE_UNBALANCED',
            `The "{{/each}}" at ${at(source, item.offset)} closes an "{{#if}}" block that was opened at ${at(source, top.offset)}. Mismatched closers usually mean a block boundary moved during an edit, which changes which call sites see which text. Use "{{/if}}" here.`,
          );
        }
        target(root, stack).push({
          kind: 'each',
          list: top.list,
          alias: top.alias,
          body: top.body,
          offset: top.offset,
        });
        break;
      }
    }
  }

  const unclosed = stack[stack.length - 1];
  if (unclosed !== undefined) {
    const name = unclosed.kind === 'if' ? '{{#if}}' : '{{#each}}';
    const closer = unclosed.kind === 'if' ? '{{/if}}' : '{{/each}}';
    throw new PromptGateError(
      'TEMPLATE_UNBALANCED',
      `The ${name} block opened at ${at(source, unclosed.offset)} is never closed. An unclosed block swallows the rest of the prompt into a conditional branch, so text that used to render for everyone would render for a subset of callers. Add ${closer}.`,
    );
  }

  return { source, nodes: root };
}

/* --------------------------------------------------------------- compiling */

function defaultFor(decl: VariableDecl, kind: VariableKind): string | readonly string[] {
  if (decl.default !== undefined) return decl.default;
  return kind === 'list' ? [] : '';
}

function walkNodes(nodes: readonly Node[], visit: (node: Node, aliases: readonly string[]) => void, aliases: readonly string[] = []): void {
  for (const node of nodes) {
    visit(node, aliases);
    if (node.kind === 'if') {
      walkNodes(node.whenTrue, visit, aliases);
      walkNodes(node.whenFalse, visit, aliases);
    } else if (node.kind === 'each') {
      walkNodes(node.body, visit, [...aliases, node.alias]);
    }
  }
}

/**
 * Parses the template and checks it against its declared interface. Every check here exists
 * because the alternative is a guess, and a guess in a version gate is a wrong bump shipped
 * with a confident label on it.
 */
export function compileSpec(spec: PromptSpec, label: string): CompiledSpec {
  const template = parseTemplate(spec.source);
  const decls = new Map<string, CompiledDecl>();

  for (const decl of spec.variables) {
    if (!IDENTIFIER.test(decl.name)) {
      throw new PromptGateError(
        'CONTRACT_INVALID',
        `The ${label} prompt declares a variable named ${quote(decl.name)}, which is not a valid name. Names must start with a letter or underscore and contain only letters, digits, and underscores, so that a declaration always matches exactly one spelling in the template.`,
      );
    }
    if (decls.has(decl.name)) {
      throw new PromptGateError(
        'CONTRACT_INVALID',
        `The ${label} prompt declares the variable ${quote(decl.name)} twice. Two declarations of one name give it two contracts, and the gate would have to pick one to compare against. Delete the duplicate.`,
      );
    }
    const kind: VariableKind = decl.kind ?? 'text';
    if (decl.required && decl.default !== undefined) {
      throw new PromptGateError(
        'CONTRACT_INVALID',
        `The ${label} prompt declares ${quote(decl.name)} as required and also gives it a default. A default is what renders when a caller omits the variable, so a required variable with a default is two contradictory claims about existing call sites. Pick one: drop the default, or set required to false.`,
      );
    }
    if (decl.default !== undefined) {
      const isList = Array.isArray(decl.default);
      if (isList !== (kind === 'list')) {
        throw new PromptGateError(
          'CONTRACT_INVALID',
          `The ${label} prompt declares ${quote(decl.name)} with kind "${kind}" but gives it a ${isList ? 'list' : 'text'} default. The default is rendered for every caller that omits the variable, so a mismatched type would render something the template cannot express. Make the default match the kind.`,
        );
      }
    }
    decls.set(decl.name, { name: decl.name, kind, required: decl.required, defaultValue: defaultFor(decl, kind) });
  }

  walkNodes(template.nodes, (node, aliases) => {
    if (node.kind === 'var') {
      if (aliases.includes(node.name)) return;
      const decl = decls.get(node.name);
      if (!decl) {
        throw new PromptGateError(
          'CONTRACT_INVALID',
          `The ${label} template interpolates ${quote(node.name)} at ${at(spec.source, node.offset)} but never declares it. Whether that name is required or optional with a default decides whether adding it is a major or a minor bump, and the template alone does not say which. Declare it in the variables list.`,
        );
      }
      if (decl.kind === 'list') {
        throw new PromptGateError(
          'CONTRACT_INVALID',
          `The ${label} template interpolates the list variable ${quote(node.name)} at ${at(spec.source, node.offset)}. A list has no single text form: joining with a comma, a newline, or nothing are three different prompts, and picking one for you would hide that choice from the version gate. Iterate it with "{{#each ${node.name} as item}}" instead.`,
        );
      }
      return;
    }
    if (node.kind === 'each') {
      if (aliases.includes(node.alias) || decls.has(node.alias)) {
        throw new PromptGateError(
          'CONTRACT_INVALID',
          `The loop at ${at(spec.source, node.offset)} in the ${label} template binds its item to ${quote(node.alias)}, which is already the name of ${decls.has(node.alias) ? 'a declared variable' : 'an enclosing loop item'}. A shadowed name makes ${quote(`{{${node.alias}}}`)} mean different things in different places, and a rename of the outer name would then look harmless. Choose a distinct item name.`,
        );
      }
      const decl = decls.get(node.list);
      if (!decl) {
        throw new PromptGateError(
          'CONTRACT_INVALID',
          `The ${label} template iterates ${quote(node.list)} at ${at(spec.source, node.offset)} but never declares it. Declare it in the variables list with kind "list".`,
        );
      }
      if (decl.kind !== 'list') {
        throw new PromptGateError(
          'CONTRACT_INVALID',
          `The ${label} template iterates ${quote(node.list)} at ${at(spec.source, node.offset)} but declares it with kind "text". Iterating text would either mean the characters or mean a single item, and the two render differently. Declare the variable with kind "list".`,
        );
      }
      return;
    }
    if (node.kind === 'if') {
      const name = node.predicate.name;
      if (aliases.includes(name)) {
        throw new PromptGateError(
          'CONTRACT_INVALID',
          `The condition at ${at(spec.source, node.offset)} in the ${label} template tests the loop item ${quote(name)}. A per item condition is true for some items and false for others in the same render, so it does not partition call sites and the classifier cannot attach a verdict to it. Filter or normalise the list at the call site and pass a list whose items all take the same branch.`,
        );
      }
      const decl = decls.get(name);
      if (!decl) {
        throw new PromptGateError(
          'CONTRACT_INVALID',
          `The condition at ${at(spec.source, node.offset)} in the ${label} template tests ${quote(name)} but that variable is never declared. Whether it is required or optional decides which existing call sites take which branch. Declare it in the variables list.`,
        );
      }
      if (decl.kind === 'list' && node.predicate.op !== 'truthy') {
        throw new PromptGateError(
          'CONTRACT_INVALID',
          `The condition at ${at(spec.source, node.offset)} in the ${label} template compares the list variable ${quote(name)} to a text literal. A list has no text form to compare against. Use "{{#if ${name}}}", which is true when the list has at least one item.`,
        );
      }
    }
  });

  return { label, template, decls };
}

/* --------------------------------------------------------------- rendering */

export function isTruthy(value: string | readonly string[]): boolean {
  return typeof value === 'string' ? value !== '' : value.length > 0;
}

/**
 * Rejects a binding that does not match the contract, including keys the contract does not
 * declare. An undeclared key is refused rather than ignored because the common cause is a
 * misspelled variable name at the call site, and ignoring it renders the default instead,
 * which looks exactly like a working prompt.
 */
export function validateBindings(spec: CompiledSpec, bindings: Bindings, label: string): void {
  for (const key of Object.keys(bindings)) {
    if (!spec.decls.has(key)) {
      throw new PromptGateError(
        'BINDING_INVALID',
        `${label} passes ${quote(key)}, which the ${spec.label} prompt does not declare. Silently ignoring it would render the template as if the value had never been supplied, so a misspelled variable name would look like a working call. Remove the key or declare the variable.`,
      );
    }
  }
  for (const decl of spec.decls.values()) {
    const raw = bindings[decl.name];
    if (raw === undefined) {
      if (decl.required) {
        throw new PromptGateError(
          'BINDING_INVALID',
          `${label} omits the required variable ${quote(decl.name)} of the ${spec.label} prompt. A required variable has no default to fall back on, so there is nothing to render in its place. Supply a value, or declare the variable optional with a default.`,
        );
      }
      continue;
    }
    const isList = Array.isArray(raw);
    if (isList !== (decl.kind === 'list')) {
      throw new PromptGateError(
        'BINDING_INVALID',
        `${label} passes ${quote(decl.name)} as ${isList ? 'a list' : 'text'} but the ${spec.label} prompt declares it as "${decl.kind}". The two render differently, so coercing one to the other would change the prompt without changing the template. Fix the call site or the declaration.`,
      );
    }
  }
}

interface RenderContext {
  readonly spec: CompiledSpec;
  readonly bindings: Bindings;
  readonly scope: Map<string, string>;
}

function valueOf(name: string, ctx: RenderContext): string | readonly string[] {
  const scoped = ctx.scope.get(name);
  if (scoped !== undefined) return scoped;
  const bound = ctx.bindings[name];
  if (bound !== undefined) return bound;
  const decl = ctx.spec.decls.get(name);
  return decl ? decl.defaultValue : '';
}

function evaluatePredicate(p: Predicate, ctx: RenderContext): boolean {
  const value = valueOf(p.name, ctx);
  if (p.op === 'truthy') return isTruthy(value);
  const text = typeof value === 'string' ? value : value.join('');
  return p.op === 'eq' ? text === p.literal : text !== p.literal;
}

function renderNodes(nodes: readonly Node[], ctx: RenderContext): string {
  let out = '';
  for (const node of nodes) {
    if (node.kind === 'text') {
      out += node.value;
    } else if (node.kind === 'var') {
      const value = valueOf(node.name, ctx);
      out += typeof value === 'string' ? value : value.join('');
    } else if (node.kind === 'if') {
      out += renderNodes(evaluatePredicate(node.predicate, ctx) ? node.whenTrue : node.whenFalse, ctx);
    } else {
      const list = valueOf(node.list, ctx);
      const items = typeof list === 'string' ? [list] : list;
      for (const item of items) {
        ctx.scope.set(node.alias, item);
        out += renderNodes(node.body, ctx);
      }
      ctx.scope.delete(node.alias);
    }
  }
  return out;
}

export function renderCompiled(spec: CompiledSpec, bindings: Bindings, label = 'The binding'): string {
  validateBindings(spec, bindings, label);
  return renderNodes(spec.template.nodes, { spec, bindings, scope: new Map() });
}

/** Compiles and renders in one step. Useful for call sites that do not hold onto a spec. */
export function render(spec: PromptSpec, bindings: Bindings): string {
  return renderCompiled(compileSpec(spec, 'given'), bindings);
}
