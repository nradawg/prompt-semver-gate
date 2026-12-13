export { PromptGateError, type PromptGateErrorCode } from './errors.js';

export {
  compileSpec,
  parseTemplate,
  render,
  renderCompiled,
  validateBindings,
  isTruthy,
  predicateKey,
  type Bindings,
  type CompiledDecl,
  type CompiledSpec,
  type Node,
  type Predicate,
  type PromptSpec,
  type Template,
  type VariableDecl,
  type VariableKind,
} from './template.js';

export {
  ConstraintSet,
  expandPaths,
  literalHead,
  literalLength,
  type RenderPath,
  type Segment,
} from './paths.js';

export {
  classifyEdit,
  nextVersion,
  type Bump,
  type ClassifyOptions,
  type Fixture,
  type FixtureReport,
  type Reason,
  type ReasonCode,
  type RenderShapeReport,
  type Verdict,
} from './classify.js';

import { compileSpec, type PromptSpec } from './template.js';
import { ConstraintSet, expandPaths, type RenderPath } from './paths.js';

/**
 * Enumerates every reachable render path through a prompt. Exported because the path set is
 * the thing worth reviewing when a verdict surprises you: it shows which caller conditions the
 * template actually distinguishes, which is usually more than the author remembers.
 */
export function enumerateRenderPaths(spec: PromptSpec, maxPaths = 256): RenderPath[] {
  return expandPaths(compileSpec(spec, 'given'), new ConstraintSet(), maxPaths);
}

export { parsePromptFile, type PromptFile, type PromptFileShape } from './files.js';
export { gate, run, type CliIo, type GateResult } from './cli.js';
