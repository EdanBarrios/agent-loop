import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

// PR #41 committed a node_modules symlink from a worktree (the ignore rule "node_modules/" matches only directories);
// pulling it replaced the real node_modules with a link to itself. The repo tracks no symlink and no node_modules.
const root = join(import.meta.dirname, '..');
const tracked = execFileSync('git', ['-C', root, 'ls-files', '-s'], { encoding: 'utf8' }).trim().split('\n');

describe('repo hygiene', () => {
  it('tracks no symlink', () => {
    expect(tracked.filter((l) => l.startsWith('120000 '))).toEqual([]);
  });

  it('tracks nothing under or named node_modules', () => {
    expect(tracked.filter((l) => /(^|\/)node_modules(\/|$)/.test(l.split('\t')[1] ?? ''))).toEqual([]);
  });

  it('ignores node_modules whether it is a directory or a symlink', () => {
    const out = execFileSync('git', ['-C', root, 'check-ignore', '--no-index', 'node_modules'], { encoding: 'utf8' });
    expect(out.trim()).toBe('node_modules');
  });

  // Run records copied into docs/ carried absolute paths with a local username onto the public repo (found 2026-12-02).
  // Tracked text names no home folder except the placeholder users the tests and docs use; write ~/ instead.
  it('names no home folder but a placeholder user', () => {
    const placeholders = new Set(['u', 'someone', 'alice']);
    let out = '';
    try {
      // A home folder starts the path: /fake/home/x is not one.
      const pattern = '(^|[^A-Za-z0-9._~/-])/(Users|home)/[A-Za-z0-9._-]+';
      out = execFileSync('git', ['-C', root, 'grep', '-nIoE', pattern], { encoding: 'utf8' });
    } catch (e) {
      if ((e as { status?: number }).status !== 1) throw e; // git grep exits 1 when nothing matches
    }
    const hits = out.split('\n').filter((l) => l && !placeholders.has(l.slice(l.lastIndexOf('/') + 1)));
    expect(hits).toEqual([]);
  });
});
