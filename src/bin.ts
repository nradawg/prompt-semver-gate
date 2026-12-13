#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { relative, resolve, sep } from 'node:path';
import { run } from './cli.js';

process.exitCode = run(process.argv.slice(2), {
  readFile: (path) => readFileSync(path, 'utf8'),
  // "ref:./path" makes git resolve the path against the working directory, not the repo root.
  gitShow: (ref, path) =>
    execFileSync('git', ['show', `${ref}:./${relative(process.cwd(), resolve(path)).split(sep).join('/')}`], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      maxBuffer: 64 * 1024 * 1024,
    }),
  stdout: (text) => process.stdout.write(text),
  stderr: (text) => process.stderr.write(text),
});
