#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { relative, resolve, sep } from 'node:path';
import { run } from './cli.js';

process.exitCode = run(process.argv.slice(2), {
  readFile: (path) => readFileSync(path, 'utf8'),
  // "ref:./path" makes git resolve the path against the working directory, not the repo root.
  gitShow: (ref, path) => {
    try {
      return execFileSync('git', ['show', `${ref}:./${relative(process.cwd(), resolve(path)).split(sep).join('/')}`], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        maxBuffer: 64 * 1024 * 1024,
      });
    } catch (error) {
      // git's own sentence says whether the ref or the path was the problem; Node's does not.
      const stderr = (error as { stderr?: unknown }).stderr;
      throw new Error(typeof stderr === 'string' && stderr.trim() !== '' ? stderr : (error as Error).message);
    }
  },
  stdout: (text) => process.stdout.write(text),
  stderr: (text) => process.stderr.write(text),
});
