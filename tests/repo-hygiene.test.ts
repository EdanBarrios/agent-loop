import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

// PR #41 committed a node_modules symlink from a worktree (the ignore rule "node_modules/" matches only directories);
// pulling it replaced the real node_modules with a link to itself. The repo tracks no symlink and no node_modules.
const root = join(import.meta.dirname, '..');
const tracked = execFileSync('git', ['-C', root, 'ls-files', '-s'], { encoding: 'utf8' }).trim().split('\n');

// Run records copied into docs/ carried home-folder paths with a local user name onto the public repo (found
// 2026-12-02). homeNames returns the user name of each home folder in a text, in every form one takes here: a macOS or
// Linux path (also JSON-escaped or after file://), a Windows path, and the dash-encoded folder under Claude's projects.
const NAME = String.raw`[\p{L}\p{N}._-]+`;
const HOME = new RegExp(
  [
    String.raw`[A-Za-z]:(?:\\+|\/)Users(?:\\+|\/)(?<win>${NAME})`,
    String.raw`\\?\/Users\\?\/(?<mac>${NAME})`,
    // A Linux home starts the path (or follows file://): /fake/home/x is not one.
    String.raw`(?:(?<![\p{L}\p{N}._~\/-])|(?<=:\/\/))\/home\\?\/(?<linux>${NAME})`,
    String.raw`(?<![\p{L}\p{N}])-(?:Users|home)-(?<dash>[\p{L}\p{N}._]+)-`,
  ].join('|'),
  'gu',
);
const homeNames = (text: string) =>
  [...text.matchAll(HOME)].map((m) => {
    const g = m.groups ?? {};
    return (g.win ?? g.mac ?? g.linux ?? g.dash ?? '').replace(/\.+$/, '');
  });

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
});

describe('home folders', () => {
  it('tracks none but a placeholder user', () => {
    const files = execFileSync('git', ['-C', root, 'ls-files', '-z'], { encoding: 'utf8' }).split('\0').filter(Boolean);
    const hits = files.flatMap((file) => {
      const path = join(root, file);
      return existsSync(path) ? homeNames(readFileSync(path, 'utf8')).map((name) => ({ file, name })) : [];
    });
    // The scan sees the placeholders the tests use, so an empty result below is not a broken pattern.
    expect(hits).toContainEqual({ file: 'claude/lib/isolation.test.ts', name: 'u' });
    expect(hits).toContainEqual({ file: 'tests/run-records.test.ts', name: 'x' });
    const placeholders = new Set(['u', 'someone', 'alice', 'x']);
    expect(hits.filter((h) => !placeholders.has(h.name))).toEqual([]);
  });

  // Samples are built at run time, so this file names no home folder itself.
  const n = ['b', 'ob'].join('');
  const umlaut = ['j', '\u00f6', 'rg'].join('');

  it.each([
    ['a macOS path', `cd /Users/${n}/dev`],
    ['a Linux path at the start of a line', `/home/${n}/x`],
    ['a file URL', `file:///Users/${n}/dev`],
    ['a Linux file URL', `file:///home/${n}/x`],
    ['an include flag', `-I/Users/${n}/include`],
    ['a mounted Windows drive', `/mnt/c/Users/${n}/x`],
    ['a Windows path', `C:\\Users\\${n}\\x`],
    ['a JSON-escaped Windows path', `"C:\\\\Users\\\\${n}"`],
    ['a JSON-escaped path', `"\\/Users\\/${n}\\/x"`],
    ['a JSON-escaped Linux path', `"\\/home\\/${n}\\/x"`],
    ['a Claude projects folder', `~/.claude/projects/-Users-${n}-dev-x/s.jsonl`],
    ['a path that ends a sentence', `Put it in /Users/${n}.`],
  ])('finds the name in %s', (_label, text) => {
    expect(homeNames(text)).toEqual([n]);
  });

  it('keeps a name with letters outside ASCII whole', () => {
    expect(homeNames(`/Users/${umlaut}/x`)).toEqual([umlaut]);
  });

  it.each([
    ['a fake home inside a path', '/fake/home/.claude/settings.json'],
    ['a placeholder in angle brackets', '/Users/<name>/dev'],
    ['a shell variable', '/home/$USER/x'],
    ['a dashed phrase', 'a stay-at-home-parent-mode flag'],
    ['a URL path', 'https://example.com/home/page'],
  ])('finds nothing in %s', (_label, text) => {
    expect(homeNames(text)).toEqual([]);
  });
});
