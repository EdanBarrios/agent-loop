import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

// Loop 2.5.8: the non-blocking findings of 2.5.7's review. Same harness as tests/wave-loop-v257.test.ts: the workflow
// script runs with a stubbed agent() that answers by label, and a relay stub plays the script's stdout and exit code. A
// label with no answer returns null, as a dead subagent does. The merge script's own changes (the base check, the
// 40-character sha, the unread merge commit) are tested in claude/lib/merge.test.ts.
const root = join(import.meta.dirname, '..');
const source = readFileSync(join(root, 'claude', 'workflows', 'wave-loop.js'), 'utf8').replace(/^export const meta/m, 'const meta');
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
const LOOP_VERSION: string = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version;

type Opts = { label: string; model?: string; effort?: string; phase?: string; schema?: Json };
type Answer = unknown | ((opts: Opts, prompt: string) => unknown | Promise<unknown>);
type Json = Record<string, any>;
type TaskArg = { id: string; title: string; branch: string; deps: string[]; text: string; owns: string; notes: string; lane?: string };
const task = (id: string, extra: Partial<TaskArg> = {}): TaskArg => ({ id, title: 'T', branch: `feat/${id}`, deps: [], text: 'x', owns: 'y', notes: '', ...extra });

const ran = (line: unknown, exitCode = 0) => ({ status: 'ran', exitCode, stdout: `${JSON.stringify(line)}\n` });
const preflightOk = ran({ outcome: 'error', exit: 4, mergeSha: null, message: 'could not read PR #0: no pull requests found', loopVersion: LOOP_VERSION }, 4);

async function runWave(answers: Record<string, Answer>, extra: { project?: Json; tasks?: TaskArg[] } = {}) {
  const calls: string[] = [];
  const prompts: Record<string, string[]> = {};
  const opts: Record<string, Opts[]> = {};
  const all: Record<string, Answer> = { 'preflight:merge': preflightOk, ...answers };
  const agent = async (prompt: string, o: Opts) => {
    calls.push(o.label);
    (prompts[o.label] ||= []).push(prompt);
    (opts[o.label] ||= []).push(o);
    // Agents take time: yield a macrotask so promise chains settle in label order, not in microtask-depth order.
    await new Promise((r) => setTimeout(r, 0));
    const a = all[o.label];
    const v = typeof a === 'function' ? await (a as (o: Opts, p: string) => unknown)(o, prompt) : a;
    return v === undefined ? null : v;
  };
  const args = {
    project: { name: 'Sim', repo: '/tmp/sim', github: 'o/r', worktrees: '/tmp/sim-wt', spec: 'docs/spec.md', maxBuilders: 2, maxChains: 4, mainCi: 'check', syncPolicy: 'conflict', integrationGate: 'off', ...(extra.project || {}) },
    wave: '9',
    tasks: extra.tasks ?? [task('9.1')],
    tail: null,
  };
  const out = await new AsyncFunction('agent', 'parallel', 'pipeline', 'phase', 'log', 'args', source)(
    agent,
    async (fns: Array<() => Promise<unknown>>) => Promise.all(fns.map((f) => f())),
    async () => [],
    () => {},
    () => {},
    args,
  );
  const escalations = (out.escalations as Array<{ task: string; what: string; question: string; cause: string; causeFrom?: string[] }>) ?? [];
  return { out, calls, prompts, opts, escalations };
}

const opened = (id: string, pr: number) => ({
  status: 'opened',
  branch: `feat/${id}`,
  worktree: `/tmp/sim-wt/${id}`,
  filesChanged: ['a'],
  checkCommand: 'c',
  checkExitCode: 0,
  decisions: [],
  questions: [],
  prNumber: pr,
  prUrl: `https://example.test/pull/${pr}`,
});
const SHA = '1a2b3c4d5e6f708192a3b4c5d6e7f8091a2b3c4d';
const criticMerge = { verdict: 'MERGE', prHeadSha: SHA, checklist: [], fixItems: [], notes: '' };
const mergeLine = (over: Json = {}) => ({ outcome: 'merged', exit: 0, mergeSha: 'm1', mainSha: 'm1', ciState: 'green', failing: [], conflictFiles: [], revertPrUrl: null, message: 'merged', logTail: '', ciWaitMs: 1, mergeMs: 1, mainCheckMs: 1, revertMs: 0, elapsedMs: 3, ...over });
const mergeRan = (over: Json = {}) => {
  const line = mergeLine(over);
  return ran(line, line.exit);
};
const green = ran({ state: 'green', failing: [], logTail: '', polls: 1, elapsedMs: 1000 });
const chainFor = (id: string, pr: number, sha = 'm1'): Record<string, Answer> => ({
  [`worker:${id}`]: opened(id, pr),
  [`ci:${id} r1`]: green,
  [`critic:${id} r1`]: criticMerge,
  [`merger:${id}`]: mergeRan({ mergeSha: sha, mainSha: sha }),
});
const mergedAgent = { outcome: 'merged', details: 'ok', mergeSha: 'm1', mainSha: 'm1', checkOnMainExitCode: 0 };

// ---- 3. the reviewed sha is all 40 characters: a shorter hex string can resolve as a ref name before an object id ----
describe('2.5.8 (3) a critic MERGE is merged only on a full 40-character sha', () => {
  const NOT_FULL: Array<[string, string]> = [
    ['7 characters', SHA.slice(0, 7)],
    ['39 characters', SHA.slice(0, 39)],
    ['41 characters', `${SHA}0`],
    ['64 characters', 'ab'.repeat(32)],
  ];

  it.each(NOT_FULL)('a prHeadSha of %s fails closed: no merge relay, one escalation, cause other', async (_name, sha) => {
    const { out, calls, escalations } = await runWave({ ...chainFor('9.1', 7), 'critic:9.1 r1': { ...criticMerge, prHeadSha: sha } });
    expect(calls.filter((c) => c.startsWith('merger:'))).toEqual([]);
    expect(out.state).toEqual({ '9.1': 'parked' });
    expect(escalations).toHaveLength(1);
    expect(escalations[0]).toMatchObject({ task: '9.1', what: 'critic MERGE without a reviewed head sha: not merged', cause: 'other' });
    expect(escalations[0].question).toContain('40 characters');
    expect(escalations[0].question).toContain(JSON.stringify(sha));
  });

  it('the same in agent mode: the merger agent is not called', async () => {
    const { calls, escalations } = await runWave({ ...chainFor('9.1', 7), 'critic:9.1 r1': { ...criticMerge, prHeadSha: SHA.slice(0, 7) }, 'merger:9.1': mergedAgent }, { project: { merger: 'agent' } });
    expect(calls).not.toContain('merger:9.1');
    expect(escalations[0]).toMatchObject({ what: 'critic MERGE without a reviewed head sha: not merged', cause: 'other' });
  });

  it('ciOnlySince is unchanged: a MERGE with a short sha is still offered to ci-only.js, and its merge still fails closed', async () => {
    const short = SHA.slice(0, 7);
    const red = ran({ state: 'red', failing: ['prettier'], logTail: 'Code style issues found', polls: 1, elapsedMs: 1000 });
    const { calls, prompts, escalations } = await runWave({
      ...chainFor('9.1', 7),
      'critic:9.1 r1': { ...criticMerge, prHeadSha: short },
      'ci:9.1 r1': red,
      'worker:9.1 fix1': opened('9.1', 7),
      'ci:9.1 r2': green,
      'delta:9.1 r2': ran({ ciOnly: true, since: short, head: 'cd'.repeat(20), reason: '1 formatting-only commit', commits: 1, files: [] }),
    });
    expect(prompts['delta:9.1 r2'][0]).toContain(`--since ${short}`);
    expect(calls.filter((c) => c.startsWith('critic:'))).toEqual(['critic:9.1 r1']);
    expect(calls.filter((c) => c.startsWith('merger:'))).toEqual([]);
    expect(escalations.map((e) => e.what)).toEqual(['critic MERGE without a reviewed head sha: not merged']);
  });
});

// ---- 4. prHeadSha is required, so a critic answer without it is a schema retry, not a parked task ----
describe('2.5.8 (4) the critic schema requires prHeadSha', () => {
  it('prHeadSha is a required string', async () => {
    const { opts } = await runWave(chainFor('9.1', 7));
    const s = opts['critic:9.1 r1'][0].schema!;
    expect(s.required).toContain('prHeadSha');
    expect(s.properties.prHeadSha).toMatchObject({ type: 'string' });
  });
});

// ---- 5. exit 4 after a merge whose merge commit could not be read: something merged, so main is unverified ----
describe('2.5.8 (5) a merge whose merge commit could not be read leaves main unverified', () => {
  const unread = mergeRan({ outcome: 'error', exit: 4, mergeSha: null, mainSha: null, mainCheck: 'unknown', message: 'PR #7 was merged but its merge commit could not be read.' });
  const two = (merger91: Answer) => ({ ...chainFor('9.1', 7), ...chainFor('9.2', 8, 'm2'), 'merger:9.1': merger91 });

  it.each([
    ['without mainCi', ''],
    ['with mainCi', 'check'],
  ])('%s: the next merge does not start', async (_name, mainCi) => {
    const { out, calls, escalations } = await runWave(two(unread), { project: { mainCi }, tasks: [task('9.1'), task('9.2')] });
    expect(calls).not.toContain('merger:9.2');
    expect(escalations.find((e) => e.task === '9.1')).toMatchObject({ what: 'merge failed (exit 4)', cause: 'other' });
    const held = escalations.find((e) => e.task === '9.2')!;
    expect(held).toMatchObject({ what: 'main not verified after 9.1', cause: 'other', causeFrom: ['9.1'] });
    expect(held.question).toContain('merge commit could not be read');
    expect(out.state).toEqual({ '9.1': 'parked', '9.2': 'parked' });
  });

  it('the control: an exit 4 before anything merged (mainCheck null) lets the next merge go, with mainCi too', async () => {
    const before = mergeRan({ outcome: 'error', exit: 4, mergeSha: null, mainSha: null, mainCheck: null, message: 'could not read PR #7: HTTP 502' });
    for (const mainCi of ['', 'check']) {
      const { calls, out } = await runWave(two(before), { project: { mainCi }, tasks: [task('9.1'), task('9.2')] });
      expect(calls, mainCi).toContain('merger:9.2');
      expect(out.state, mainCi).toEqual({ '9.1': 'parked', '9.2': 'merged' });
    }
  });
});

// ---- 7, 8. OPERATING ----
describe('2.5.8 (7, 8) docs/OPERATING.md', () => {
  const doc = readFileSync(join(root, 'docs', 'OPERATING.md'), 'utf8');

  it('step 3 says an integration finding at or above integrationGate fails the gate', () => {
    const step3 = doc.slice(doc.indexOf('## How a project is built'), doc.indexOf('## Running a wave'));
    expect(step3).not.toMatch(/never changes the gate/);
    expect(step3).toMatch(/at or above `integrationGate`[^.]*fails the gate/);
  });

  it('names the one race in which a refused merge still got its sync push', () => {
    expect(doc).toMatch(/force-replaced/);
    expect(doc).toMatch(/between `gh pr view` and `git fetch`/);
  });

  it('has a 2.5.8 section on the base check, the 40-character sha, the required prHeadSha and the unread merge commit', () => {
    const at = doc.indexOf('(2.5.8)');
    expect(at).toBeGreaterThan(-1);
    const section = doc.slice(at, doc.indexOf('\n### ', at));
    expect(section).toMatch(/origin\/<base>/);
    expect(section).toMatch(/40 characters/);
    expect(section).toMatch(/required/);
    expect(section).toMatch(/merge commit could not be read/);
  });
});
