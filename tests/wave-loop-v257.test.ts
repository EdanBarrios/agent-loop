import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

// Loop 2.5.7: fixes from a project's wave 3 (loop 2.5.5, Dec 2026) and the lows left by 2.5.6's review. Same harness as
// tests/wave-loop-v256.test.ts: the workflow script runs with a stubbed agent() that answers by label, and a relay stub
// plays the script's stdout and exit code. A label with no answer returns null, as a dead subagent does.
const root = join(import.meta.dirname, '..');
const source = readFileSync(join(root, 'claude', 'workflows', 'wave-loop.js'), 'utf8').replace(/^export const meta/m, 'const meta');
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
const LOOP_VERSION: string = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version;

type Opts = { label: string; model?: string; effort?: string; phase?: string };
type Answer = unknown | ((opts: Opts, prompt: string) => unknown | Promise<unknown>);
type Json = Record<string, any>;
type TaskArg = { id: string; title: string; branch: string; deps: string[]; text: string; owns: string; notes: string; lane?: string; resume?: Json };
const task = (id: string, extra: Partial<TaskArg> = {}): TaskArg => ({ id, title: 'T', branch: `feat/${id}`, deps: [], text: 'x', owns: 'y', notes: '', ...extra });

const ran = (line: unknown, exitCode = 0) => ({ status: 'ran', exitCode, stdout: `${JSON.stringify(line)}\n` });
const noJson = (text = 'Running in the background; I will report when it finishes.') => ({ status: 'ran', exitCode: 0, stdout: `${text}\n` });
const probeOk = { status: 'ran', exitCode: 0, stdout: '' };
const preflightOk = ran({ outcome: 'error', exit: 4, mergeSha: null, message: 'could not read PR #0: no pull requests found', loopVersion: LOOP_VERSION }, 4);

async function runWave(answers: Record<string, Answer>, extra: { project?: Json; tasks?: TaskArg[]; tail?: TaskArg } = {}) {
  const calls: string[] = [];
  const prompts: Record<string, string[]> = {};
  const logs: string[] = [];
  const all: Record<string, Answer> = { 'preflight:merge': preflightOk, ...answers };
  const agent = async (prompt: string, opts: Opts) => {
    calls.push(opts.label);
    (prompts[opts.label] ||= []).push(prompt);
    // Agents take time: yield a macrotask so promise chains settle in label order, not in microtask-depth order.
    await new Promise((r) => setTimeout(r, 0));
    const a = all[opts.label];
    const v = typeof a === 'function' ? await (a as (o: Opts, p: string) => unknown)(opts, prompt) : a;
    return v === undefined ? null : v;
  };
  const args = {
    project: { name: 'Sim', repo: '/tmp/sim', github: 'o/r', worktrees: '/tmp/sim-wt', spec: 'docs/spec.md', maxBuilders: 2, maxChains: 4, mainCi: 'check', syncPolicy: 'conflict', integrationGate: 'off', ...(extra.project || {}) },
    wave: '9',
    tasks: extra.tasks ?? [task('9.1')],
    tail: extra.tail ?? null,
  };
  const out = await new AsyncFunction('agent', 'parallel', 'pipeline', 'phase', 'log', 'args', source)(
    agent,
    async (fns: Array<() => Promise<unknown>>) => Promise.all(fns.map((f) => f())),
    async () => [],
    () => {},
    (m: string) => logs.push(m),
    args,
  );
  const escalations = (out.escalations as Array<{ task: string; what: string; question: string; cause: string; causeFrom?: string[] }>) ?? [];
  return { out, calls, prompts, logs, escalations };
}

const opened = (id: string, pr: number, over: Json = {}) => ({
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
  ...over,
});
const SHA = '1a2b3c4d5e6f708192a3b4c5d6e7f8091a2b3c4d';
const SHA2 = '2b3c4d5e6f708192a3b4c5d6e7f8091a2b3c4d5e';
const criticMerge = { verdict: 'MERGE', prHeadSha: SHA, checklist: [], fixItems: [], notes: '' };
const criticFix = { ...criticMerge, verdict: 'FIX', fixItems: [{ n: 1, what: 'rename the helper', provedBy: 'the unit test', cause: 'defect' }], notes: 'one item' };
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
const deferredChain = { ...chainFor('9.1', 7), 'merger:9.1': mergeRan({ mainCheck: 'deferred', mainSha: null, mainCheckMs: 5 }) };
const mainGreen = mergeRan({ mainCheck: 'green' });
const mergedAgent = { outcome: 'merged', details: 'ok', mergeSha: 'm1', mainSha: 'm1', checkOnMainExitCode: 0 };
const AGENT = { merger: 'agent' };
const mergeCommand = '/tmp/sim/.claude/scripts/merge-pr.js 7 --repo /tmp/sim --worktree /tmp/sim-wt/9.1 --defer-main';

// ---- 1. temp files: agents of a wave run in parallel and share /tmp and the session's scratchpad ----
// In a project's wave 3 (loop 2.5.5, Dec 2026) two workers wrote their PR body to the same fixed file; one overwrote it
// three seconds before the other ran gh pr edit --body-file, and that PR got the other PR's body.
function carriesTempRule(text: string, where: string) {
  expect(text, where).toContain('mktemp');
  expect(text, where).toMatch(/task id/);
  expect(text, where).toMatch(/never at a fixed name/);
  expect(text, where).toMatch(/\/tmp\/body\.md/);
  expect(text, where).toMatch(/run in parallel and share \/tmp and the session's scratchpad/);
}

describe('2.5.7 (1) every prompt of an agent that may write a temporary file carries the temp-file rule', () => {
  it('the worker (build, finish, fix, reopen), the critic and the merger agent', async () => {
    const answers: Record<string, Answer> = {
      'worker:9.1': opened('9.1', 7, { checkExitCode: -1 }),
      'worker:9.1 finish1': opened('9.1', 7),
      'ci:9.1 r1': green,
      'critic:9.1 r1': criticFix,
      'worker:9.1 fix1': opened('9.1', 7),
      'ci:9.1 r2': green,
      'critic:9.1 r2': criticMerge,
      'merger:9.1': mergeRan({ outcome: 'reverted', exit: 3, mainCheck: 'red', revertPrUrl: 'https://example.test/pull/9', logTail: 'red' }),
      'worker:9.1 reopen': opened('9.1', 8, { branch: 'feat/9.1-2' }),
      'ci:9.1 reopen': green,
      'critic:9.1 reopen': criticMerge,
      'merger:9.1 reopen': mergeRan({ mainCheck: 'green' }),
    };
    const { out, prompts } = await runWave(answers);
    expect(out.tasks['9.1'].merged).toBe(true);
    for (const label of ['worker:9.1', 'worker:9.1 finish1', 'worker:9.1 fix1', 'worker:9.1 reopen', 'critic:9.1 r1', 'critic:9.1 r2', 'critic:9.1 reopen']) {
      expect(prompts[label], label).toBeTruthy();
      carriesTempRule(prompts[label][0], label);
    }
    const agentMode = await runWave({ ...chainFor('9.1', 7), 'merger:9.1': mergedAgent }, { project: AGENT });
    carriesTempRule(agentMode.prompts['merger:9.1'][0], 'merger agent');
  });

  it('a resumed worker too', async () => {
    const resume = { prNumber: 7, prUrl: 'https://example.test/pull/7', worktree: '/tmp/sim-wt/9.1', items: ['answer: keep the name'] };
    const { prompts } = await runWave({ 'worker:9.1 resume': opened('9.1', 7), 'ci:9.1 r1': green, 'critic:9.1 r1': criticMerge, 'merger:9.1': mergeRan() }, { tasks: [task('9.1', { resume })] });
    carriesTempRule(prompts['worker:9.1 resume'][0], 'worker:9.1 resume');
  });

  it('the agent files say the same: producer, merger and critic', () => {
    for (const file of ['producer.md', 'merger.md', 'critic.md']) {
      carriesTempRule(readFileSync(join(root, 'claude', 'agents', file), 'utf8'), file);
    }
  });
});

// ---- 2. the merge is made only on the head the critic reviewed, or on a commit built on it ----
describe('2.5.7 (2) the merge carries the head the critic reviewed', () => {
  it('the merge relay passes the critic\'s reviewed sha to merge-pr.js', async () => {
    const { out, prompts } = await runWave(chainFor('9.1', 7));
    expect(prompts['merger:9.1'][0]).toContain(`${mergeCommand} --reviewed-sha ${SHA}`);
    expect(out.gate).toBe('PASS');
  });

  it('a round that reused an earlier MERGE (CI-only change) passes that MERGE\'s head, which the new head is built on', async () => {
    const red = ran({ state: 'red', failing: ['prettier'], logTail: 'Code style issues found', polls: 1, elapsedMs: 1000 });
    const { out, calls, prompts } = await runWave({
      ...chainFor('9.1', 7),
      'ci:9.1 r1': red,
      'worker:9.1 fix1': opened('9.1', 7),
      'ci:9.1 r2': green,
      'delta:9.1 r2': ran({ ciOnly: true, since: SHA, head: 'cd'.repeat(20), reason: '1 formatting-only commit', commits: 1, files: [] }),
    });
    expect(calls.filter((c) => c.startsWith('critic:'))).toEqual(['critic:9.1 r1']);
    expect(prompts['merger:9.1'][0]).toContain(`--reviewed-sha ${SHA}`);
    expect(out.gate).toBe('PASS');
  });

  it('the reopen round passes the head its own critic reviewed', async () => {
    const { prompts } = await runWave({
      ...chainFor('9.1', 7),
      'merger:9.1': mergeRan({ outcome: 'reverted', exit: 3, mainCheck: 'red', revertPrUrl: 'https://example.test/pull/9', logTail: 'red' }),
      'worker:9.1 reopen': opened('9.1', 8, { branch: 'feat/9.1-2' }),
      'ci:9.1 reopen': green,
      'critic:9.1 reopen': { ...criticMerge, prHeadSha: SHA2 },
      'merger:9.1 reopen': mergeRan({ mainCheck: 'green' }),
    });
    expect(prompts['merger:9.1 reopen'][0]).toContain(`merge-pr.js 8 --repo /tmp/sim --worktree /tmp/sim-wt/9.1 --defer-main --reviewed-sha ${SHA2}`);
  });

  it('a fast-lane merge has no critic, so it carries no reviewed sha', async () => {
    const FAST = { fastLane: { enabled: true, maxPerWave: 3, testCountCommand: 'npm run -s test-count' } };
    const facts = { status: 'ran', changedFiles: ['docs/notes/a.md'], addedText: 'a line', decisions: [], assumptions: [], testCountBeforeOut: '40\n', testCountAfterOut: '41\n' };
    const { calls, prompts, out } = await runWave({ ...chainFor('9.1', 7), 'facts:9.1 r1': facts }, { project: FAST, tasks: [task('9.1', { lane: 'fast', owns: 'docs/notes/' })] });
    expect(calls.filter((c) => c.startsWith('critic:'))).toEqual([]);
    expect(prompts['merger:9.1'][0]).toContain(mergeCommand);
    expect(prompts['merger:9.1'][0]).not.toContain('--reviewed-sha');
    expect(out.gate).toBe('PASS');
  });

  it.each([
    ['empty', ''],
    ['missing', undefined],
    ['not a sha', 'HEAD'],
    ['too short', 'abc'],
  ])('a critic MERGE with no valid reviewed sha (%s) is not merged: no merge relay, one escalation, cause other', async (_name, sha) => {
    const critic: Json = { ...criticMerge, prHeadSha: sha };
    if (sha === undefined) delete critic.prHeadSha;
    const { out, calls, escalations } = await runWave({ ...chainFor('9.1', 7), 'critic:9.1 r1': critic });
    expect(calls.filter((c) => c.startsWith('merger:'))).toEqual([]);
    expect(out.state).toEqual({ '9.1': 'parked' });
    expect(out.gate).toBe('FAIL');
    expect(escalations).toHaveLength(1);
    expect(escalations[0]).toMatchObject({ task: '9.1', what: 'critic MERGE without a reviewed head sha: not merged', cause: 'other' });
    expect(escalations[0].question).toContain('PR #7');
    expect(out.failCause).toBe('other');
  });

  it('the critic is asked for the head it reviews, all 40 characters, read before the diff (prompt and critic.md)', async () => {
    const { prompts } = await runWave(chainFor('9.1', 7));
    const p = prompts['critic:9.1 r1'][0];
    expect(p).toContain('Before you read the diff, read the PR\'s head (gh pr view 7 --json headRefOid -q .headRefOid) and return it, all 40 characters, as prHeadSha');
    const file = readFileSync(join(root, 'claude', 'agents', 'critic.md'), 'utf8');
    expect(file).toMatch(/Before you read the diff, read the PR's head .* as `prHeadSha`/);
  });

  it('the v2 merger agent is given the same rule: the head is the reviewed commit or built on it, and the merge is pinned to it', async () => {
    const { prompts, out } = await runWave({ ...chainFor('9.1', 7), 'merger:9.1': mergedAgent }, { project: AGENT });
    const p = prompts['merger:9.1'][0];
    expect(p).toContain(`The critic returned MERGE at PR head ${SHA}`);
    expect(p).toContain(`git merge-base --is-ancestor ${SHA} <head>`);
    expect(p).toContain('gh pr merge 7 --merge --delete-branch --match-head-commit <head>');
    expect(p).toMatch(/any other exit: outcome "failed"/i);
    expect(out.gate).toBe('PASS');
    // No valid sha: the merger agent is not called either.
    const none = await runWave({ ...chainFor('9.1', 7), 'critic:9.1 r1': { ...criticMerge, prHeadSha: '' }, 'merger:9.1': mergedAgent }, { project: AGENT });
    expect(none.calls).not.toContain('merger:9.1');
    expect(none.escalations[0]).toMatchObject({ what: 'critic MERGE without a reviewed head sha: not merged', cause: 'other' });
  });
});

// ---- 3. the lows left by 2.5.6's round-2 review ----
describe('2.5.7 (3a) without mainCi, a merge whose inline check on main ended in an error leaves main unverified', () => {
  const inline = { project: { mainCi: '' }, tasks: [task('9.1'), task('9.2')] };
  const two = (merger91: Answer) => ({ ...chainFor('9.1', 7), ...chainFor('9.2', 8, 'm2'), 'merger:9.1': merger91 });

  it('exit 4 after the merge (main still red after its one revert): the next merge does not start', async () => {
    const stillRed = mergeRan({ outcome: 'error', exit: 4, mainCheck: 'red', mainSha: 'r1', revertPrUrl: 'https://example.test/pull/9', message: 'The default branch is still red after the revert merged; no second revert will be made.' });
    const { out, calls, escalations } = await runWave(two(stillRed), inline);
    expect(calls).not.toContain('merger:9.2');
    expect(escalations.find((e) => e.task === '9.1')).toMatchObject({ what: 'merge failed (exit 4)', cause: 'other' });
    expect(escalations.find((e) => e.task === '9.2')).toMatchObject({ what: 'main not verified after 9.1', cause: 'other', causeFrom: ['9.1'] });
    expect(out.state).toEqual({ '9.1': 'parked', '9.2': 'parked' });
  });

  it('the controls: a green inline check, or an error before anything merged, lets the next merge go', async () => {
    const ok = await runWave(two(mergeRan({ mainCheck: 'green' })), inline);
    expect(ok.calls).toContain('merger:9.2');
    expect(ok.out.gate).toBe('PASS');
    const before = await runWave(two(mergeRan({ outcome: 'error', exit: 4, mergeSha: null, mainSha: null, mainCheck: null, message: 'could not read PR #7: HTTP 502' })), inline);
    expect(before.calls).toContain('merger:9.2');
    expect(before.out.state).toEqual({ '9.1': 'parked', '9.2': 'merged' });
  });
});

describe('2.5.7 (3b) the waiting task\'s question says how the check on main ended', () => {
  const two = (main91: Record<string, Answer>) => ({
    ...deferredChain,
    ...chainFor('9.2', 8, 'm2'),
    'merger:9.2': mergeRan({ mergeSha: 'm2', mainSha: 'm2', mainCheck: 'skipped:unchanged' }),
    ...main91,
  });

  it('a check that ended in an error is not called "ended without a verdict"; its outcome and message are named', async () => {
    const refused = mergeRan({ outcome: 'error', exit: 4, mainCheck: 'red', message: 'PR #7 already has a revert PR from an earlier run: #9 (MERGED); no second revert.' });
    const { escalations } = await runWave(two({ 'main:9.1': refused }), { tasks: [task('9.1'), task('9.2')] });
    const held = escalations.find((e) => e.task === '9.2')!;
    expect(held.what).toBe('main not verified after 9.1');
    expect(held.question).not.toMatch(/without a verdict/);
    expect(held.question).toContain('ended with outcome "error"');
    expect(held.question).toContain('already has a revert PR from an earlier run');
  });

  it('the control: a check with no verdict (no JSON line twice) still says so', async () => {
    const { escalations } = await runWave(two({ 'main:9.1': noJson(), 'main:9.1 retry': noJson() }), { tasks: [task('9.1'), task('9.2')] });
    expect(escalations.find((e) => e.task === '9.2')!.question).toContain('ended without a verdict');
  });
});

describe('2.5.7 (3e) a pause after the probe ran is not called a usage limit', () => {
  it('null on every critic call while the probe passes: the pause says the critic returned nothing, not "usage limit"', async () => {
    const { out, calls, escalations } = await runWave({ ...chainFor('9.1', 7), 'critic:9.1 r1': null, 'probe:critic:9.1 r1': probeOk });
    expect(calls.filter((c) => c.startsWith('critic:'))).toEqual(['critic:9.1 r1', 'critic:9.1 r1 again', 'critic:9.1 r1 fallback']);
    expect(out.gate).toBe('PAUSED');
    expect(escalations).toHaveLength(1);
    expect(escalations[0].what).toMatch(/^wave paused: the critic returned nothing/);
    expect(escalations[0].what).not.toMatch(/usage limit/);
    expect(escalations[0].question).not.toMatch(/limit to reset/);
    expect(escalations[0].question).toContain('9.1');
    expect(escalations[0].cause).toBe('other');
  });

  it('the same for a critic configured on the fallback model (two nulls after the probe)', async () => {
    const { out, escalations } = await runWave({ ...chainFor('9.1', 7), 'critic:9.1 r1': null, 'probe:critic:9.1 r1': probeOk }, { project: { models: { critic: { model: 'claude-opus-5-5', effort: 'high' } } } });
    expect(out.gate).toBe('PAUSED');
    expect(escalations[0].what).not.toMatch(/usage limit/);
  });

  it('the controls: a null probe, or a usage-limit error before the null on the fallback, is still a usage limit', async () => {
    const nullProbe = await runWave({ ...chainFor('9.1', 7), 'critic:9.1 r1': null });
    expect(nullProbe.escalations.map((e) => e.what)).toEqual(['wave paused: usage limit, resets unknown']);
    const limited = (o: Opts) => {
      if (o.model === 'claude-fable-5-2') throw new Error('usage limit reached');
      return null;
    };
    const afterLimit = await runWave({ ...chainFor('9.1', 7), 'critic:9.1 r1': limited });
    expect(afterLimit.out.gate).toBe('PAUSED');
    expect(afterLimit.escalations.map((e) => e.what)).toEqual(['wave paused: usage limit, resets unknown']);
  });
});

describe('2.5.7 (3f) an unschedulable task inherits its cause', () => {
  it('a dependency cycle: each task names the other in causeFrom, and the cause resolves to other (a cycle)', async () => {
    const { out, calls, escalations } = await runWave({}, { tasks: [task('9.1', { deps: ['9.2'] }), task('9.2', { deps: ['9.1'] })] });
    expect(calls.filter((c) => c.startsWith('worker:'))).toEqual([]);
    expect(escalations.map((e) => [e.task, e.what, e.cause, e.causeFrom])).toEqual([
      ['9.1', 'unschedulable', 'other', ['9.2']],
      ['9.2', 'unschedulable', 'other', ['9.1']],
    ]);
    expect(out.gate).toBe('FAIL');
    expect(out.failCause).toBe('other');
  });
});
