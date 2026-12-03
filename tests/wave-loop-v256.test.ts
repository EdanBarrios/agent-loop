import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

// Loop 2.5.6: fixes from a project's wave 1 (loop 2.5.1, Dec 2026). Same harness as tests/wave-loop-relay.test.ts: the
// workflow script runs with a stubbed agent() that answers by label, and a relay stub plays the script's stdout and exit
// code. A label with no answer returns null, as a dead subagent does.
const source = readFileSync(join(import.meta.dirname, '..', 'claude', 'workflows', 'wave-loop.js'), 'utf8').replace(/^export const meta/m, 'const meta');
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
const LOOP_VERSION: string = JSON.parse(readFileSync(join(import.meta.dirname, '..', 'package.json'), 'utf8')).version;

type Opts = { label: string; model?: string; effort?: string; phase?: string };
type Answer = unknown | ((opts: Opts, prompt: string) => unknown | Promise<unknown>);
type Json = Record<string, any>;
type TaskArg = { id: string; title: string; branch: string; deps: string[]; text: string; owns: string; notes: string; lane?: string };
const task = (id: string, extra: Partial<TaskArg> = {}): TaskArg => ({ id, title: 'T', branch: `feat/${id}`, deps: [], text: 'x', owns: 'y', notes: '', ...extra });

const ran = (line: unknown, exitCode = 0) => ({ status: 'ran', exitCode, stdout: `${JSON.stringify(line)}\n` });
const noJson = (text = 'Running in the background; I will report when it finishes.') => ({ status: 'ran', exitCode: 0, stdout: `${text}\n` });
const probeOk = { status: 'ran', exitCode: 0, stdout: '' };
const preflightOk = ran({ outcome: 'error', exit: 4, mergeSha: null, message: 'could not read PR #0: no pull requests found', loopVersion: LOOP_VERSION }, 4);

async function runWave(answers: Record<string, Answer>, extra: { project?: Json; tasks?: TaskArg[]; tail?: TaskArg } = {}) {
  const calls: string[] = [];
  const prompts: Record<string, string[]> = {};
  const optsSeen: Opts[] = [];
  const logs: string[] = [];
  const all: Record<string, Answer> = { 'preflight:merge': preflightOk, ...answers };
  const agent = async (prompt: string, opts: Opts) => {
    calls.push(opts.label);
    optsSeen.push(opts);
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
  return { out, calls, prompts, optsSeen, logs, escalations };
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
const criticMerge = { verdict: 'MERGE', prHeadSha: '1a2b3c4d5e6f708192a3b4c5d6e7f8091a2b3c4d', checklist: [], fixItems: [], notes: '' };
const criticFix = { ...criticMerge, verdict: 'FIX', fixItems: [{ n: 1, what: 'rename the helper', provedBy: 'the unit test', cause: 'defect' }], notes: 'one item' };
const criticStop = { ...criticMerge, verdict: 'STOP', stopSection: 'Fixed decisions', notes: 'the spec contradicts itself' };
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
const deferredLine = { mainCheck: 'deferred', mainSha: null, mainCheckMs: 5 };
const mainGreen = mergeRan({ mainCheck: 'green' });
const deferredChain = { ...chainFor('9.1', 7), 'merger:9.1': mergeRan(deferredLine) };
const mainLabels = (calls: string[]) => calls.filter((c) => c.startsWith('main:'));

// ---- (a) 5a(iii): a --verify-main relay that ran but printed no JSON line is run once more ----
describe('2.5.6 (a) the check on main is run once more when its relay printed no JSON line', () => {
  it('a relay that returned without the JSON line is followed by one more run of the same command, whose green line merges the task', async () => {
    const { out, calls, prompts, escalations, logs } = await runWave({ ...deferredChain, 'main:9.1': noJson(), 'main:9.1 retry': mainGreen });
    expect(mainLabels(calls)).toEqual(['main:9.1', 'main:9.1 retry']);
    const command = '/tmp/sim/.claude/scripts/merge-pr.js 7 --repo /tmp/sim --verify-main m1 --timeout-min 9';
    expect(prompts['main:9.1'][0]).toContain(command);
    expect(prompts['main:9.1 retry'][0]).toContain(command);
    expect(out.gate).toBe('PASS');
    expect(out.tasks['9.1'].merged).toBe(true);
    expect(escalations).toEqual([]);
    expect(logs).toContain('9.1: merge-pr.js --verify-main printed no JSON line; running it once more');
  });

  it('no JSON line twice: one infra escalation that names the merged sha, and no third run', async () => {
    const { out, calls, escalations } = await runWave({ ...deferredChain, 'main:9.1': noJson(), 'main:9.1 retry': noJson('still nothing') });
    expect(mainLabels(calls)).toEqual(['main:9.1', 'main:9.1 retry']);
    expect(out.gate).toBe('FAIL');
    expect(escalations).toHaveLength(1);
    expect(escalations[0].what).toMatch(/^merge-pr\.js --verify-main printed no JSON line twice: /);
    expect(escalations[0].question).toContain('merged at m1');
    expect(escalations[0].question).toContain('still nothing');
    expect(escalations[0].cause).toBe('infra');
    expect(out.failCause).toBe('infra');
  });

  it('each watch call gets its own one retry: pending, then no JSON line, then green', async () => {
    const pending = mergeRan({ outcome: 'pending', exit: 5, mainCheck: 'pending' });
    const { out, calls } = await runWave({ ...deferredChain, 'main:9.1': pending, 'main:9.1 c2': noJson(), 'main:9.1 c2 retry': mainGreen });
    expect(mainLabels(calls)).toEqual(['main:9.1', 'main:9.1 c2', 'main:9.1 c2 retry']);
    expect(out.gate).toBe('PASS');
  });

  it('a blocked relay is not run again (cause other), nor one that returned nothing (cause infra)', async () => {
    const blocked = await runWave({ ...deferredChain, 'main:9.1': { status: 'blocked', note: 'denied' } });
    expect(mainLabels(blocked.calls)).toEqual(['main:9.1']);
    expect(blocked.escalations[0]).toMatchObject({ what: expect.stringMatching(/main check relay blocked/), cause: 'other' });
    expect(blocked.out.failCause).toBe('other');

    const none = await runWave({ ...deferredChain, 'probe:main:9.1': probeOk });
    expect(mainLabels(none.calls)).toEqual(['main:9.1']);
    expect(none.escalations[0]).toMatchObject({ what: 'main check relay returned nothing', cause: 'infra' });
  });

  it('the merge itself is never run again: a lost merge output is settled by the read-only --state check, as before', async () => {
    const { out, calls } = await runWave({
      ...chainFor('9.1', 7),
      'merger:9.1': noJson(),
      'merger:9.1 state': ran({ outcome: 'state', exit: 0, state: 'MERGED', mergeSha: 'm9' }),
      'main:9.1': mergeRan({ mergeSha: 'm9', mainSha: 'm9', mainCheck: 'green' }),
    });
    expect(calls.filter((c) => c.startsWith('merger:'))).toEqual(['merger:9.1', 'merger:9.1 state']);
    expect(out.tasks['9.1'].merged).toBe(true);
  });
});

// ---- (b) 5b(i): a null critic answer runs the probe and the same model once more; a fallback is for that call only ----
describe('2.5.6 (b) a critic that returns nothing', () => {
  it('null, then an answer from the same model: the probe runs, one more call on the same model, no swap', async () => {
    const { out, calls, optsSeen, escalations } = await runWave({ ...chainFor('9.1', 7), 'critic:9.1 r1': null, 'probe:critic:9.1 r1': probeOk, 'critic:9.1 r1 again': criticMerge });
    expect(calls.filter((c) => c.includes('critic:'))).toEqual(['critic:9.1 r1', 'probe:critic:9.1 r1', 'critic:9.1 r1 again']);
    expect(optsSeen.filter((o) => o.label.startsWith('critic:')).map((o) => o.model)).toEqual(['claude-fable-5-2', 'claude-fable-5-2']);
    expect(out.gate).toBe('PASS');
    expect(escalations).toEqual([]);
    expect(out.models.critic.model).toBe('claude-fable-5-2');
    expect('swappedFrom' in out.models.critic).toBe(false);
    expect(out.tasks['9.1'].rounds[0].criticModel).toEqual({ model: 'claude-fable-5-2', effort: 'high' });
  });

  it('null twice: that one call runs on the fallback; the next round starts on the configured model again', async () => {
    const { out, optsSeen } = await runWave({
      ...chainFor('9.1', 7),
      'critic:9.1 r1': null,
      'probe:critic:9.1 r1': probeOk,
      'critic:9.1 r1 again': null,
      'critic:9.1 r1 fallback': criticFix,
      'worker:9.1 fix1': opened('9.1', 7),
      'ci:9.1 r2': green,
      'critic:9.1 r2': criticMerge,
    });
    expect(optsSeen.filter((o) => o.label.startsWith('critic:')).map((o) => [o.label, o.model])).toEqual([
      ['critic:9.1 r1', 'claude-fable-5-2'],
      ['critic:9.1 r1 again', 'claude-fable-5-2'],
      ['critic:9.1 r1 fallback', 'claude-opus-5-5'],
      ['critic:9.1 r2', 'claude-fable-5-2'],
    ]);
    expect(out.gate).toBe('PASS');
    expect(out.models.critic.model).toBe('claude-fable-5-2');
    expect(out.tasks['9.1'].rounds.map((r: Json) => [r.verdict, r.criticModel])).toEqual([
      ['FIX', { model: 'claude-opus-5-5', effort: 'high' }],
      ['MERGE', { model: 'claude-fable-5-2', effort: 'high' }],
    ]);
  });

  it('a checklist retry after a per-call fallback runs on the model that answered', async () => {
    const short = { ...criticMerge, checklist: [{ item: 1, pass: true, evidence: 'x' }] };
    const { optsSeen } = await runWave({
      ...chainFor('9.1', 7),
      'critic:9.1 r1': null,
      'probe:critic:9.1 r1': probeOk,
      'critic:9.1 r1 again': null,
      'critic:9.1 r1 fallback': short,
      'critic:9.1 r1 retry': short,
    });
    expect(optsSeen.find((o) => o.label === 'critic:9.1 r1 retry')!.model).toBe('claude-opus-5-5');
  });

  it('a critic configured on the fallback model: null runs the probe and one more call, then pauses', async () => {
    const { out, calls } = await runWave({ ...chainFor('9.1', 7), 'critic:9.1 r1': null, 'probe:critic:9.1 r1': probeOk }, { project: { models: { critic: { model: 'claude-opus-5-5', effort: 'high' } } } });
    expect(calls.filter((c) => c.includes('critic:'))).toEqual(['critic:9.1 r1', 'probe:critic:9.1 r1', 'critic:9.1 r1 again']);
    expect(out.gate).toBe('PAUSED');
  });

  it('a usage limit on the second call swaps for the rest of the wave and answers on the fallback, under the base label', async () => {
    const limited = (o: Opts) => {
      if (o.model === 'claude-fable-5-2') throw new Error('usage limit reached');
      return criticMerge;
    };
    // The base label answers nothing on the configured model and a MERGE on the fallback, which runs under that label.
    const first = (o: Opts) => (o.model === 'claude-opus-5-5' ? criticMerge : null);
    const { out, optsSeen } = await runWave({ ...chainFor('9.1', 7), 'critic:9.1 r1': first, 'probe:critic:9.1 r1': probeOk, 'critic:9.1 r1 again': limited });
    expect(optsSeen.filter((o) => o.label.startsWith('critic:')).map((o) => [o.label, o.model])).toEqual([
      ['critic:9.1 r1', 'claude-fable-5-2'],
      ['critic:9.1 r1 again', 'claude-fable-5-2'],
      ['critic:9.1 r1', 'claude-opus-5-5'],
    ]);
    expect(out.gate).toBe('PASS');
    expect(out.models.critic).toMatchObject({ model: 'claude-opus-5-5', reason: 'usage_limit' });
  });

  it('a usage-limit error still swaps the critic for the rest of the wave, with no probe', async () => {
    const limited = (o: Opts) => {
      if (o.model === 'claude-fable-5-2') throw new Error('usage limit reached');
      return criticMerge;
    };
    const { out, calls } = await runWave({ ...chainFor('9.1', 7), 'critic:9.1 r1': limited });
    expect(calls.filter((c) => c.includes('critic:'))).toEqual(['critic:9.1 r1', 'critic:9.1 r1']);
    expect(out.models.critic).toMatchObject({ model: 'claude-opus-5-5', swappedFrom: { model: 'claude-fable-5-2' }, reason: 'usage_limit' });
    expect(out.tasks['9.1'].rounds[0].criticModel).toEqual({ model: 'claude-opus-5-5', effort: 'high' });
  });
});

// ---- (c) 5b(iii): each round records the head the critic reviewed and the model that answered ----
describe('2.5.6 (c) the round record', () => {
  it('carries prHeadSha as the critic gave it and criticModel', async () => {
    const { out } = await runWave(chainFor('9.1', 7));
    expect(out.tasks['9.1'].rounds[0]).toMatchObject({ round: 1, verdict: 'MERGE', prHeadSha: criticMerge.prHeadSha, criticModel: { model: 'claude-fable-5-2', effort: 'high' } });
  });

  it('a CI-only round that reuses an earlier MERGE carries that MERGE\'s head and model', async () => {
    const red = ran({ state: 'red', failing: ['prettier'], logTail: 'Code style issues found', polls: 1, elapsedMs: 1000 });
    const { out } = await runWave({
      ...chainFor('9.1', 7),
      'ci:9.1 r1': red,
      'worker:9.1 fix1': opened('9.1', 7),
      'ci:9.1 r2': green,
      'delta:9.1 r2': ran({ ciOnly: true, since: criticMerge.prHeadSha, head: 'cd'.repeat(20), reason: '1 formatting-only commit', commits: 1, files: [] }),
    });
    expect(out.tasks['9.1'].rounds[1]).toMatchObject({ criticSkipped: 'ci-only', prHeadSha: criticMerge.prHeadSha, criticModel: { model: 'claude-fable-5-2', effort: 'high' } });
  });

  it('a fast-lane round has no critic answer: both null', async () => {
    const FAST = { fastLane: { enabled: true, maxPerWave: 3, testCountCommand: 'npm run -s test-count' } };
    const facts = { status: 'ran', changedFiles: ['docs/notes/a.md'], addedText: 'a line', decisions: [], assumptions: [], testCountBeforeOut: '40\n', testCountAfterOut: '41\n' };
    const { out, calls } = await runWave({ ...chainFor('9.1', 7), 'facts:9.1 r1': facts }, { project: FAST, tasks: [task('9.1', { lane: 'fast', owns: 'docs/notes/' })] });
    expect(calls.filter((c) => c.startsWith('critic:'))).toEqual([]);
    expect(out.tasks['9.1'].rounds[0]).toMatchObject({ lane: 'fast', verdict: 'MERGE', prHeadSha: null, criticModel: null });
  });

  it('is null for a critic answer with no head sha, and for a round with no critic answer', async () => {
    const noSha = await runWave({ ...chainFor('9.1', 7), 'critic:9.1 r1': { ...criticMerge, prHeadSha: '' } });
    expect(noSha.out.tasks['9.1'].rounds[0]).toMatchObject({ prHeadSha: null, criticModel: { model: 'claude-fable-5-2', effort: 'high' } });
    // The critic fails on a usage limit on both models (short, so no pause): the round has no critic answer.
    const always = () => {
      throw new Error('usage limit reached');
    };
    const none = await runWave({ ...chainFor('9.1', 7), 'critic:9.1 r1': always });
    expect(none.out.tasks['9.1'].rounds[0]).toMatchObject({ verdict: null, prHeadSha: null, criticModel: null });
  });
});

// ---- (d) 5c(ii): each escalation has a cause; failCause is the worst one of a FAIL ----
describe('2.5.6 (d) escalation causes and failCause', () => {
  it('a passing wave has no failCause', async () => {
    const { out } = await runWave(chainFor('9.1', 7));
    expect(out.gate).toBe('PASS');
    expect(out.failCause).toBeNull();
  });

  it('a critic STOP is a defect', async () => {
    const { out, escalations } = await runWave({ ...chainFor('9.1', 7), 'critic:9.1 r1': criticStop });
    expect(escalations.map((e) => [e.what, e.cause])).toEqual([['critic STOP', 'defect']]);
    expect(out.failCause).toBe('defect');
  });

  it('a worker that returned nothing (the probe passed) is infra', async () => {
    const { out, escalations } = await runWave({ 'worker:9.1': null, 'probe:worker:9.1': probeOk });
    expect(escalations.map((e) => [e.what, e.cause])).toEqual([['worker agent returned nothing', 'infra']]);
    expect(out.failCause).toBe('infra');
  });

  it('a blocked CI relay is other', async () => {
    const { out, escalations } = await runWave({ ...chainFor('9.1', 7), 'ci:9.1 r1': { status: 'blocked', note: 'denied' } });
    expect(escalations[0]).toMatchObject({ what: expect.stringMatching(/^CI relay blocked/), cause: 'other' });
    expect(out.failCause).toBe('other');
  });

  it('CI still pending at its timeout is other (a queue, or a test the PR made hang); no CI check at all is other', async () => {
    const pendingCi = ran({ state: 'pending', failing: [], logTail: '', polls: 9, elapsedMs: 540000 });
    // One 9-minute chunk is the whole CI budget (CI_RELAY_MAX_MIN), so one answer settles it.
    const pending = await runWave({ ...chainFor('9.1', 7), 'ci:9.1 r1': pendingCi }, { project: { ciChunkMin: 9 } });
    expect(pending.escalations[0]).toMatchObject({ what: expect.stringMatching(/CI still pending/), cause: 'other' });
    const missing = await runWave({ ...chainFor('9.1', 7), 'ci:9.1 r1': ran({ state: 'missing', failing: [], logTail: '', polls: 9, elapsedMs: 540000 }) }, { project: { ciChunkMin: 9 } });
    expect(missing.escalations[0]).toMatchObject({ what: expect.stringMatching(/no CI checks were reported/), cause: 'other' });
  });

  it('the worst cause wins: an infra task beside a defect task fails as defect', async () => {
    const { out, escalations } = await runWave(
      { ...chainFor('9.2', 8, 'm2'), 'worker:9.1': null, 'probe:worker:9.1': probeOk, 'critic:9.2 r1': criticStop },
      { tasks: [task('9.1'), task('9.2')] },
    );
    expect(escalations.map((e) => [e.task, e.cause]).sort()).toEqual([
      ['9.1', 'infra'],
      ['9.2', 'defect'],
    ]);
    expect(out.failCause).toBe('defect');
  });

  it('a task parked behind a dependency takes the dependency\'s cause, and says where it came from', async () => {
    const infra = await runWave({ 'worker:9.1': null, 'probe:worker:9.1': probeOk }, { tasks: [task('9.1'), task('9.2', { deps: ['9.1'] })] });
    expect(infra.escalations.find((e) => e.task === '9.2')).toMatchObject({ what: 'dependency 9.1 parked', cause: 'infra', causeFrom: ['9.1'] });
    expect(infra.out.failCause).toBe('infra');

    const defect = await runWave({ ...chainFor('9.1', 7), 'critic:9.1 r1': criticStop }, { tasks: [task('9.1'), task('9.2', { deps: ['9.1'] })] });
    expect(defect.escalations.find((e) => e.task === '9.2')).toMatchObject({ cause: 'defect', causeFrom: ['9.1'] });
  });

  it('the tail not run takes the cause of the tasks that did not merge', async () => {
    const { out, escalations } = await runWave({ ...chainFor('9.2', 8, 'm2'), 'worker:9.1': null, 'probe:worker:9.1': probeOk }, { tasks: [task('9.1'), task('9.2')], tail: task('9.T') });
    expect(escalations.find((e) => e.task === '9.T')).toMatchObject({ what: 'tail not run', cause: 'infra', causeFrom: ['9.1'] });
    expect(out.failCause).toBe('infra');
  });

  it('a merge held behind an unverified check on main takes that check\'s cause', async () => {
    const two = {
      ...deferredChain,
      ...chainFor('9.2', 8, 'm2'),
      'merger:9.2': mergeRan({ mergeSha: 'm2', mainSha: 'm2', mainCheck: 'skipped:unchanged' }),
      'main:9.1': noJson(),
      'main:9.1 retry': noJson(),
    };
    const { out, escalations } = await runWave(two, { tasks: [task('9.1'), task('9.2')] });
    expect(escalations.find((e) => e.task === '9.1')).toMatchObject({ cause: 'infra' });
    expect(escalations.find((e) => e.task === '9.2')).toMatchObject({ what: 'main not verified after 9.1', cause: 'infra', causeFrom: ['9.1'] });
    expect(out.failCause).toBe('infra');
  });

  it('a check on main that ends in an error (a refused revert) leaves main unverified: the next merge does not start', async () => {
    const refused = mergeRan({ outcome: 'error', exit: 4, mainCheck: 'red', message: 'PR #7 already has a revert PR from an earlier run: #9 (MERGED); no second revert.' });
    const two = { ...deferredChain, ...chainFor('9.2', 8, 'm2'), 'merger:9.2': mergeRan({ mergeSha: 'm2', mainSha: 'm2', mainCheck: 'skipped:unchanged' }), 'main:9.1': refused };
    const { out, calls, escalations } = await runWave(two, { tasks: [task('9.1'), task('9.2')] });
    expect(calls).not.toContain('merger:9.2');
    expect(escalations.find((e) => e.task === '9.1')).toMatchObject({ what: 'merge failed (exit 4)', cause: 'other' });
    expect(escalations.find((e) => e.task === '9.2')).toMatchObject({ what: 'main not verified after 9.1', cause: 'other', causeFrom: ['9.1'] });
    // The control: a green check on main lets the next merge go.
    const ok = await runWave({ ...two, 'main:9.1': mainGreen }, { tasks: [task('9.1'), task('9.2')] });
    expect(ok.calls).toContain('merger:9.2');
    expect(ok.out.gate).toBe('PASS');
  });

  it('a paused wave has no failCause; its escalation is other', async () => {
    const { out, escalations } = await runWave({ 'worker:9.1': null, 'probe:worker:9.1': null });
    expect(out.gate).toBe('PAUSED');
    expect(out.failCause).toBeNull();
    expect(escalations.map((e) => e.cause)).toEqual(['other']);
  });

  it('a check on main still running after its watch calls is other', async () => {
    const pending = mergeRan({ outcome: 'pending', exit: 5, mainCheck: 'pending' });
    const { out, escalations } = await runWave({ ...deferredChain, 'main:9.1': pending, 'main:9.1 c2': pending, 'main:9.1 c3': pending });
    expect(escalations[0]).toMatchObject({ what: expect.stringMatching(/still running after 3 watch calls/), cause: 'other' });
    expect(out.failCause).toBe('other');
  });

  it('a short usage limit on both critic models ("critic agent returned nothing") is other', async () => {
    const always = () => {
      throw new Error('usage limit reached');
    };
    const { escalations } = await runWave({ ...chainFor('9.1', 7), 'critic:9.1 r1': always });
    expect(escalations.map((e) => [e.what, e.cause])).toEqual([['critic agent returned nothing', 'other']]);
  });

  it('a preflight that fails is other, unless its relay returned nothing (infra)', async () => {
    const blocked = await runWave({ 'preflight:merge': { status: 'blocked', note: 'denied' } });
    expect(blocked.out).toMatchObject({ gate: 'FAIL', failCause: 'other' });
    const none = await runWave({ 'preflight:merge': null, 'probe:preflight:merge': probeOk });
    expect(none.out).toMatchObject({ gate: 'FAIL', failCause: 'infra' });
  });
});
