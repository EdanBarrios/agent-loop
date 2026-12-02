import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const root = join(import.meta.dirname, '..');
const rules = [
  'hookify.block-force-push.local.md',
  'hookify.block-secrets.local.md',
  'hookify.block-commit-on-main.local.md',
  'hookify.block-credential-reads.local.md',
];

describe('hookify rules', () => {
  for (const name of rules) {
    const path = join(root, 'claude', name);

    it(`${name} exists`, () => {
      expect(existsSync(path)).toBe(true);
    });

    it(`${name} has an event: line and a pattern line`, () => {
      const text = readFileSync(path, 'utf8');
      expect(text).toMatch(/^event:\s*\S+/m);
      expect(text).toMatch(/^\s*(pattern|regex_pattern):\s*\S+/m);
    });
  }
});

// The secrets rule's pattern, run against samples. Samples are built at run time so this file holds no secret-shaped
// string itself (the rule would block writing it).
describe('block-secrets pattern', () => {
  const text = readFileSync(join(root, 'claude', 'hookify.block-secrets.local.md'), 'utf8');
  const pattern = new RegExp(/^\s*pattern:\s*(.+)$/m.exec(text)![1]);
  const b64 = (n: number) => 'aB3_-xY9'.repeat(Math.ceil(n / 8)).slice(0, n);

  it.each([
    ['an Anthropic key', 'sk-' + 'ant-' + b64(30)],
    ['a GitHub token', 'gh' + 'p_' + 'A1'.repeat(18)],
    ['an AWS access key id', 'AK' + 'IA' + 'ABCDEFGHIJKLMNOP'],
    ['a Postgres URL with a password', 'postgres' + 'ql://user:' + 'pw@db.example.com/x'],
    ['a Supabase secret key', 'sb_' + 'secret_' + b64(32)],
    ['a Supabase publishable key', 'sb_' + 'publishable_' + b64(32)],
    ['a JWT', 'ey' + 'J' + b64(30) + '.ey' + 'J' + b64(60) + '.' + b64(43)],
  ])('blocks %s', (_name, sample) => {
    expect(pattern.test(`const x = "${sample}"`)).toBe(true);
  });

  it.each([
    ['an env variable name', 'process.env.SUPABASE_SECRET_KEY'],
    ['a short sb_ identifier', 'sb_' + 'secret_' + 'x'],
    ['a Postgres URL without a password', 'postgres' + 'ql://localhost/x'],
    ['a dotted name that starts with eyJ', 'ey' + 'J' + 'son.parse.it'],
    ['a version string', 'v2.3.0'],
  ])('allows %s', (_name, sample) => {
    expect(pattern.test(sample)).toBe(false);
  });
});

// The commit-on-main rule: blocks a commit or push that names main, not a later command on the same line.
// Samples are built at run time so the rule does not block the command that writes this file.
describe('block-commit-on-main pattern', () => {
  const text = readFileSync(join(root, 'claude', 'hookify.block-commit-on-main.local.md'), 'utf8');
  const pattern = new RegExp(/^pattern:\s*(.+)$/m.exec(text)![1]);
  const g = (verb: string, rest: string) => ['git', verb, rest].join(' ');
  const M = ['ma', 'in'].join('');

  it.each([
    ['a push to main', g('push', `origin ${M}`)],
    ['a push to HEAD:main', g('push', `-u origin HEAD:${M}`)],
    ['a push to main after another command', `npm test && ${g('push', `origin ${M}`)}`],
    ['a commit that names main', g('commit', `-m "wip" ${M}`)],
    ['a push to main with a redirection before the refspec', g('push', `2>&1 origin ${M}`)],
    ['a push to HEAD:main with &> before the refspec', g('push', `-q &>/dev/null origin HEAD:${M}`)],
  ])('blocks %s', (_name, cmd) => {
    expect(pattern.test(cmd)).toBe(true);
  });

  it.each([
    ['a branch push chained with a PR to main', `${g('push', '-q -u origin feat/x')} 2>&1 | tail -2; gh pr create --base ${M}`],
    ['a branch push then a PR with &&', `${g('push', 'origin feat/x')} && gh pr create --base ${M} --head feat/x`],
    ['a sync merge commit', g('commit', `-m "Merge origin/${M} into feat/x"`)],
    ['a branch push after a sync', `git merge origin/${M} && ${g('push', 'origin feat/x')}`],
  ])('allows %s', (_name, cmd) => {
    expect(pattern.test(cmd)).toBe(false);
  });

  // The rule runs on every Bash command: long runs of redirection characters must not backtrack.
  it.each([
    ['a run of >&>', `${g('push', 'origin feat/x ')}${'>&>'.repeat(200)} log`],
    ['100 KB of >&', `${g('push', 'origin feat/x ')}${'>&'.repeat(50_000)}`],
  ])('answers quickly on %s', (_name, cmd) => {
    const t0 = performance.now();
    expect(pattern.test(cmd)).toBe(false);
    expect(performance.now() - t0).toBeLessThan(1000);
  });
});

// The credential rule: a single-line pattern that is a valid JavaScript regular expression with no inline flags
// (claude/lib/merge.test.ts reads every rule that way). Ten sample commands: five that read credentials, five that do not.
describe('block-credential-reads pattern', () => {
  const text = readFileSync(join(root, 'claude', 'hookify.block-credential-reads.local.md'), 'utf8');
  const pattern = new RegExp(/^pattern:\s*(.+)$/m.exec(text)![1]);

  it('is an event: bash rule that blocks', () => {
    expect(text).toMatch(/^event:\s*bash\s*$/m);
    expect(text).toMatch(/^action:\s*block\s*$/m);
    expect(text.match(/^pattern:/gm)).toHaveLength(1);
    expect(/^pattern:\s*\(\?[a-z]+\)/m.test(text)).toBe(false);
  });

  it.each([
    'cat ~/.ssh/id_ed25519',
    'cat $HOME/.aws/credentials',
    'less ~/.config/gh/hosts.yml',
    'TOKEN=$(gh auth token)',
    'security find-generic-password -s example -w',
    'security find-internet-password -s example.com',
    'cp ~/.netrc /tmp/x',
    'tar czf - /home/someone/.ssh',
  ])('blocks %s', (cmd) => {
    expect(pattern.test(cmd)).toBe(true);
  });

  it.each([
    'ssh -V',
    'git push origin task/3.4-x',
    'gh auth status',
    'gh pr view 1',
    'ls ~/dev',
    'npm run check',
  ])('allows %s', (cmd) => {
    expect(pattern.test(cmd)).toBe(false);
  });
});
