import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
// @ts-expect-error plain JavaScript module with JSDoc
import { assumptionsCap, assumptionsWaiting, firstPassRate, shouldContinue } from './chain.js';

// Runs the chain-loop workflow script (the bundled file, as the runtime would) with a stubbed workflow().
// The stub answers by wave id, so a test scripts each wave's result and asserts which waves ran, in what
// order, with which arguments, and why the chain stopped.
const source = readFileSync(join(import.meta.dirname, '..', 'workflows', 'chain-loop.js'), 'utf8').replace(
  /^export const meta/m,
  'const meta',
);
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;

type Any = Record<string, any>;

const project = { name: 'Sim', repo: '/tmp/sim', github: 'o/r', worktrees: '/tmp/sim-wt', spec: 's.md' };
const VERSION: string = JSON.parse(readFileSync(join(import.meta.dirname, '..', '..', 'package.json'), 'utf8')).version;
const WAVE_LOOP_REF = { scriptPath: '/tmp/sim/.claude/workflows/wave-loop.js' };

function task(id: string, verdicts: Array<string | null>): Any {
  return {
    task: id,
    title: id,
    merged: true,
    rounds: verdicts.map((verdict, i) => ({ round: i + 1, verdict, ci: 'green', fixItems: [], notes: '', checklist: [] })),
  };
}

// A wave result shaped like wave-loop's return value. `firstRound` lists each task's first-round verdict.
function waveResult(wave: string, over: Any = {}): Any {
  const firstRound: Array<string | null> = over.firstRound ?? ['MERGE', 'MERGE'];
  const tasks: Any = {};
  firstRound.forEach((v, i) => {
    tasks[`${wave}.${i + 1}`] = task(`${wave}.${i + 1}`, v === 'MERGE' ? ['MERGE'] : [v, 'MERGE']);
  });
  const result: Any = { project: 'Sim', wave, gate: over.gate ?? 'PASS', models: {}, state: {}, tasks, escalations: over.escalations ?? [], loopVersion: VERSION };
  if ('loopVersion' in over) result.loopVersion = over.loopVersion;
  return result;
}

const waveArg = (wave: string) => ({
  wave,
  tasks: [{ id: `${wave}.1`, title: 'T', branch: `feat/${wave}.1`, deps: [], text: 'x', owns: 'y', notes: '' }],
  tail: null,
});

async function runChain(opts: { project?: Any; waves: string[]; answers: Record<string, Any | Error>; gates?: Any[]; waveLoop?: unknown }) {
  const calls: Array<{ name: unknown; args: Any }> = [];
  const workflow = async (name: unknown, args: Any) => {
    calls.push({ name, args });
    const a = opts.answers[args.wave];
    if (a instanceof Error) throw a;
    return a ?? null;
  };
  const logs: string[] = [];
  const args: Any = { project: opts.project ?? project, waves: opts.waves.map(waveArg) };
  if (opts.gates !== undefined) args.gates = opts.gates;
  if (opts.waveLoop !== undefined) args.waveLoop = opts.waveLoop;
  const out = await new AsyncFunction('agent', 'parallel', 'pipeline', 'phase', 'log', 'workflow', 'args', source)(
    async () => {
      throw new Error('chain-loop must not call agent()');
    },
    (fns: Array<() => Promise<unknown>>) => Promise.all(fns.map((f) => f())),
    async () => [],
    () => {},
    (s: string) => logs.push(s),
    workflow,
    args,
  );
  return { out, calls, logs };
}

describe('chain-loop: running waves in order', () => {
  it('runs two waves chained, in order, one wave-loop call each', async () => {
    const { out, calls } = await runChain({
      waves: ['1', '2'],
      answers: { '1': waveResult('1'), '2': waveResult('2') },
    });
    expect(calls.map((c) => c.name)).toEqual([WAVE_LOOP_REF, WAVE_LOOP_REF]);
    expect(calls.map((c) => c.args.wave)).toEqual(['1', '2']);
    expect(calls[0].args).toEqual({ project, wave: '1', tasks: waveArg('1').tasks, tail: null });
    expect(out.waves.map((w: Any) => w.wave)).toEqual(['1', '2']);
    expect(out.remaining).toEqual([]);
    expect(out.stoppedBecause).toBe('complete');
  });

  it('a FAIL gate stops after the first wave with gate_fail', async () => {
    const { out, calls } = await runChain({
      waves: ['1', '2', '3'],
      answers: { '1': waveResult('1', { gate: 'FAIL', escalations: [{ task: '1.1', what: 'worker blocked (ambiguity)' }] }), '2': waveResult('2') },
    });
    expect(calls.map((c) => c.args.wave)).toEqual(['1']);
    expect(out.stoppedBecause).toBe('gate_fail');
    expect(out.remaining).toEqual(['2', '3']);
    expect(out.waves).toHaveLength(1);
  });

  it('a FAIL with a failCause (wave-loop 2.5.6) still stops; the cause is logged and returned, not acted on', async () => {
    const { out, logs } = await runChain({
      waves: ['1', '2'],
      answers: { '1': { ...waveResult('1', { gate: 'FAIL', escalations: [{ task: '1.1', what: 'main check relay returned nothing', cause: 'infra' }] }), failCause: 'infra' }, '2': waveResult('2') },
    });
    expect(out.stoppedBecause).toBe('gate_fail');
    expect(out.failCause).toBe('infra');
    expect(out.remaining).toEqual(['2']);
    expect(logs.some((l) => /^Chain after wave 1: gate FAIL \(cause infra\), first-pass/.test(l))).toBe(true);
  });

  it('a result without failCause returns none and logs no cause', async () => {
    const { out, logs } = await runChain({ waves: ['1', '2'], answers: { '1': waveResult('1', { gate: 'FAIL' }), '2': waveResult('2') } });
    expect('failCause' in out).toBe(false);
    expect(logs.some((l) => l.includes('(cause'))).toBe(false);
  });

  it('chain.after = 2 stops after wave 1 with learning_gate', async () => {
    const { out, calls } = await runChain({
      project: { ...project, chain: { after: '2' } },
      waves: ['1', '2'],
      answers: { '1': waveResult('1'), '2': waveResult('2') },
    });
    expect(calls.map((c) => c.args.wave)).toEqual(['1']);
    expect(out.stoppedBecause).toBe('learning_gate');
    expect(out.remaining).toEqual(['2']);
  });

  it('a first-pass rate of 0.5 stops with first_pass_low', async () => {
    const { out, calls } = await runChain({
      waves: ['1', '2'],
      answers: { '1': waveResult('1', { firstRound: ['MERGE', 'FIX'] }), '2': waveResult('2') },
    });
    expect(calls.map((c) => c.args.wave)).toEqual(['1']);
    expect(out.stoppedBecause).toBe('first_pass_low');
    expect(out.remaining).toEqual(['2']);
  });

  it('chain: false stops after wave 1 with chain_off', async () => {
    const { out, calls } = await runChain({
      project: { ...project, chain: false },
      waves: ['1', '2', '3'],
      answers: { '1': waveResult('1'), '2': waveResult('2') },
    });
    expect(calls.map((c) => c.args.wave)).toEqual(['1']);
    expect(out.stoppedBecause).toBe('chain_off');
    expect(out.remaining).toEqual(['2', '3']);
  });

  it('an open escalation stops the chain; one that names a reality gap stops with reality_gap', async () => {
    const open = await runChain({
      waves: ['1', '2'],
      answers: { '1': waveResult('1', { escalations: [{ task: '1.1', what: 'critic STOP' }] }), '2': waveResult('2') },
    });
    expect(open.out.stoppedBecause).toBe('escalation');
    const gap = await runChain({
      waves: ['1', '2'],
      answers: { '1': waveResult('1', { escalations: [{ task: '1.T', what: 'reality_gap: block gap R1' }] }), '2': waveResult('2') },
    });
    expect(gap.out.stoppedBecause).toBe('reality_gap');
    expect(gap.calls).toHaveLength(1);
  });

  it('a child that throws stops the chain, is reported and is never retried', async () => {
    const { out, calls } = await runChain({
      waves: ['1', '2', '3'],
      answers: { '1': waveResult('1'), '2': new Error('runtime exploded'), '3': waveResult('3') },
    });
    expect(calls.map((c) => c.args.wave)).toEqual(['1', '2']);
    expect(out.stoppedBecause).toBe('child_error');
    expect(out.error).toEqual({ wave: '2', message: 'runtime exploded' });
    expect(out.waves.map((w: Any) => w.wave)).toEqual(['1']);
    expect(out.remaining).toEqual(['3']);
  });

  it('a child that returns nothing is reported as an error too', async () => {
    const { out, calls } = await runChain({ waves: ['1', '2'], answers: {} });
    expect(calls).toHaveLength(1);
    expect(out.stoppedBecause).toBe('child_error');
    expect(out.error.wave).toBe('1');
    expect(out.remaining).toEqual(['2']);
  });

  it('refuses to start without waves', async () => {
    await expect(runChain({ waves: [], answers: {} })).rejects.toThrow(/args\.waves/);
  });
});

describe('chain-loop: which wave-loop runs (loop 2.3.0)', () => {
  it('calls wave-loop by the script path linked into the project, not by name', async () => {
    const { calls } = await runChain({ waves: ['1'], answers: { '1': waveResult('1') } });
    expect(calls.map((c) => c.name)).toEqual([{ scriptPath: '/tmp/sim/.claude/workflows/wave-loop.js' }]);
  });

  it('args.waveLoop overrides the reference', async () => {
    const ref = { scriptPath: '/loop/claude/workflows/wave-loop.js' };
    const { calls } = await runChain({ waves: ['1'], answers: { '1': waveResult('1') }, waveLoop: ref });
    expect(calls[0].name).toEqual(ref);
  });

  it('carries the package.json version', () => {
    expect(source).toContain(`const LOOP_VERSION = '${VERSION}'`);
  });

  it('a wave that reports another loop version stops the chain with an error naming both versions', async () => {
    const { out, calls } = await runChain({
      waves: ['1', '2'],
      answers: { '1': waveResult('1', { loopVersion: '1.0.0' }), '2': waveResult('2') },
    });
    expect(calls).toHaveLength(1);
    expect(out.stoppedBecause).toBe('child_error');
    expect(out.remaining).toEqual(['2']);
    expect(out.error.wave).toBe('1');
    expect(out.error.message).toContain(`chain-loop is loop ${VERSION}`);
    expect(out.error.message).toContain('reported loop 1.0.0');
    expect(out.error.message).toContain('/tmp/sim/.claude/workflows/wave-loop.js');
  });

  it('a wave with no loop version (an old wave-loop) stops the chain too', async () => {
    const { out } = await runChain({ waves: ['1', '2'], answers: { '1': waveResult('1', { loopVersion: undefined }), '2': waveResult('2') } });
    expect(out.stoppedBecause).toBe('child_error');
    expect(out.error.message).toContain('reported no loop version');
  });
});

describe('chain-loop: forwarding gates', () => {
  const gates = [
    { id: 'G1', what: 'Create the account', owner: 'edan', leadTime: 'days', neededBefore: '2', status: 'done' },
    { id: 'G2', what: 'Approve the budget', owner: 'edan', leadTime: 'minutes', neededBefore: '3', status: 'done' },
  ];

  it('with gates given to chain-loop, every wave-loop call receives the same array', async () => {
    const { calls } = await runChain({
      waves: ['1', '2', '3'],
      answers: { '1': waveResult('1'), '2': waveResult('2'), '3': waveResult('3') },
      gates,
    });
    expect(calls.map((c) => c.args.wave)).toEqual(['1', '2', '3']);
    for (const c of calls) {
      expect(c.args.gates).toBe(calls[0].args.gates);
      expect(c.args.gates).toEqual(gates);
    }
  });

  it('with no gates given, the child args carry no gates key (the v1 shape)', async () => {
    const { calls } = await runChain({ waves: ['1', '2'], answers: { '1': waveResult('1'), '2': waveResult('2') } });
    expect(calls).toHaveLength(2);
    for (const c of calls) {
      expect('gates' in c.args).toBe(false);
      expect(Object.keys(c.args).sort()).toEqual(['project', 'tail', 'tasks', 'wave']);
    }
  });

  it('an empty gates array is still forwarded (it is a given list, not a missing one)', async () => {
    const { calls } = await runChain({ waves: ['1'], answers: { '1': waveResult('1') }, gates: [] });
    expect(calls[0].args.gates).toEqual([]);
  });
});

describe('chain: shouldContinue', () => {
  const pass = { wave: '1', gate: 'PASS', escalations: [] };

  it('goes when everything holds, with the defaults (after 1, minFirstPassRate 0.7)', () => {
    expect(shouldContinue(pass, {}, '2', 1)).toEqual({ go: true, reason: null });
    expect(shouldContinue(pass, { chain: { after: '1', minFirstPassRate: 0.7 } }, '2', 0.7).go).toBe(true);
  });

  it('names each stop reason', () => {
    expect(shouldContinue(pass, { chain: false }, '2', 1)).toEqual({ go: false, reason: 'chain_off' });
    expect(shouldContinue({ ...pass, gate: 'FAIL' }, {}, '2', 1).reason).toBe('gate_fail');
    expect(shouldContinue({ ...pass, escalations: [{ what: 'x' }] }, {}, '2', 1).reason).toBe('escalation');
    expect(shouldContinue({ ...pass, escalations: [{ what: 'reality_gap R1' }] }, {}, '2', 1).reason).toBe('reality_gap');
    expect(shouldContinue({ ...pass, wave: '0' }, {}, '1', 1).reason).toBe('learning_gate');
    expect(shouldContinue(pass, { chain: { after: '2' } }, '2', 1).reason).toBe('learning_gate');
    expect(shouldContinue(pass, {}, '2', 0.69).reason).toBe('first_pass_low');
    expect(shouldContinue(pass, { chain: { minFirstPassRate: 0.9 } }, '2', 0.8).reason).toBe('first_pass_low');
  });

  it('compares wave ids naturally: wave 10 is past after = 2, wave 0a is before 1', () => {
    expect(shouldContinue({ ...pass, wave: '10' }, { chain: { after: '2' } }, '11', 1).go).toBe(true);
    expect(shouldContinue({ ...pass, wave: '0a' }, {}, '1', 1).reason).toBe('learning_gate');
  });

  it('a chain object with missing fields falls back to the defaults', () => {
    expect(shouldContinue(pass, { chain: {} }, '2', 0.7).go).toBe(true);
    expect(shouldContinue(pass, { chain: { minFirstPassRate: 'x' } }, '2', 0.5).reason).toBe('first_pass_low');
  });
});

describe('chain: firstPassRate', () => {
  const t = (verdicts: Array<string | null>) => ({ rounds: verdicts.map((verdict) => ({ verdict })) });

  it('is tasks whose first round was MERGE over tasks in the result', () => {
    expect(firstPassRate({ tasks: { a: t(['MERGE']), b: t(['FIX', 'MERGE']), c: t(['MERGE']), d: t([null]) } })).toBe(0.5);
    expect(firstPassRate({ tasks: [t(['MERGE']), t(['FIX'])] })).toBe(0.5);
  });

  it('counts a wave with no tasks as 1, and a task with no rounds as not first-pass', () => {
    expect(firstPassRate({ tasks: {} })).toBe(1);
    expect(firstPassRate({})).toBe(1);
    expect(firstPassRate({ tasks: { a: t([]) } })).toBe(0);
  });
});

// 2.5.10: a chain goes on past waves that recorded assumptions, but stops once the assumptions recorded across its waves
// reach project.maxAssumptions (default 5), so later waves do not keep building on cautious choices no human has read.
describe('chain-loop: assumptions waiting (2.5.10)', () => {
  const lines = (wave: string, n: number) => Array.from({ length: n }, (_, i) => ({ task: `${wave}.1`, pr: 7, line: `A${i + 1} | question ${i + 1} | cautious choice | how to change it` }));
  const withA = (wave: string, n: number, over: Any = {}) => ({ ...waveResult(wave, over), assumptions: lines(wave, n) });

  it('stops with assumptions_cap after the wave that brings the total to 5; remaining lists the waves not run', async () => {
    const { out, calls, logs } = await runChain({ waves: ['1', '2', '3'], answers: { '1': withA('1', 3), '2': withA('2', 2), '3': withA('3', 0) } });
    expect(calls.map((c) => c.args.wave)).toEqual(['1', '2']);
    expect(out.stoppedBecause).toBe('assumptions_cap');
    expect(out.remaining).toEqual(['3']);
    expect(out.waves.map((w: Any) => w.wave)).toEqual(['1', '2']);
    expect(logs).toContain('Chain after wave 1: gate PASS, first-pass 100%, 3 assumption(s) waiting (cap 5), continue to wave 2');
    expect(logs).toContain('Chain after wave 2: gate PASS, first-pass 100%, 5 assumption(s) waiting (cap 5), stop (assumptions_cap)');
  });

  it('control: 4 across the waves, one below the cap, never stops the chain', async () => {
    const { out, calls } = await runChain({ waves: ['1', '2', '3'], answers: { '1': withA('1', 2), '2': withA('2', 2), '3': withA('3', 0) } });
    expect(calls.map((c) => c.args.wave)).toEqual(['1', '2', '3']);
    expect(out.stoppedBecause).toBe('complete');
    expect(out.remaining).toEqual([]);
  });

  it('stops at exactly the cap in one wave, and above it', async () => {
    for (const n of [5, 7]) {
      const { out, calls } = await runChain({ waves: ['1', '2', '3'], answers: { '1': withA('1', n), '2': withA('2', 0), '3': withA('3', 0) } });
      expect(calls.map((c) => c.args.wave), String(n)).toEqual(['1']);
      expect(out.stoppedBecause).toBe('assumptions_cap');
      expect(out.remaining).toEqual(['2', '3']);
    }
  });

  it('project.maxAssumptions overrides the cap: 2 stops at 2, 10 lets 9 through and stops at 10', async () => {
    const two = await runChain({ project: { ...project, maxAssumptions: 2 }, waves: ['1', '2'], answers: { '1': withA('1', 2), '2': withA('2', 0) } });
    expect(two.out.stoppedBecause).toBe('assumptions_cap');
    expect(two.out.remaining).toEqual(['2']);
    expect(two.logs).toContain('Chain after wave 1: gate PASS, first-pass 100%, 2 assumption(s) waiting (cap 2), stop (assumptions_cap)');
    const below = await runChain({ project: { ...project, maxAssumptions: 2 }, waves: ['1', '2'], answers: { '1': withA('1', 1), '2': withA('2', 0) } });
    expect(below.out.stoppedBecause).toBe('complete');

    const ten = await runChain({ project: { ...project, maxAssumptions: 10 }, waves: ['1', '2', '3'], answers: { '1': withA('1', 5), '2': withA('2', 4), '3': withA('3', 0) } });
    expect(ten.out.stoppedBecause).toBe('complete');
    expect(ten.calls).toHaveLength(3);
    const tenStop = await runChain({ project: { ...project, maxAssumptions: 10 }, waves: ['1', '2', '3'], answers: { '1': withA('1', 5), '2': withA('2', 5), '3': withA('3', 0) } });
    expect(tenStop.out.stoppedBecause).toBe('assumptions_cap');
    expect(tenStop.out.remaining).toEqual(['3']);
  });

  it('a wave result with no assumptions key counts 0', async () => {
    const none = await runChain({ waves: ['1', '2', '3'], answers: { '1': waveResult('1'), '2': waveResult('2'), '3': waveResult('3') } });
    expect('assumptions' in waveResult('1')).toBe(false);
    expect(none.out.stoppedBecause).toBe('complete');
    expect(none.logs.some((l) => l.includes('assumption'))).toBe(false);
    const mixed = await runChain({ waves: ['1', '2', '3'], answers: { '1': waveResult('1'), '2': withA('2', 5), '3': waveResult('3') } });
    expect(mixed.out.stoppedBecause).toBe('assumptions_cap');
    expect(mixed.out.remaining).toEqual(['3']);
  });

  it('the stop reasons before it keep their order: a wave that fails or stops for another reason names that one', async () => {
    const fail = await runChain({ waves: ['1', '2'], answers: { '1': withA('1', 5, { gate: 'FAIL' }), '2': withA('2', 0) } });
    expect(fail.out.stoppedBecause).toBe('gate_fail');
    const esc = await runChain({ waves: ['1', '2'], answers: { '1': withA('1', 5, { escalations: [{ task: '1.1', what: 'critic STOP' }] }), '2': withA('2', 0) } });
    expect(esc.out.stoppedBecause).toBe('escalation');
    const low = await runChain({ waves: ['1', '2'], answers: { '1': withA('1', 5, { firstRound: ['MERGE', 'FIX'] }), '2': withA('2', 0) } });
    expect(low.out.stoppedBecause).toBe('first_pass_low');
    const learning = await runChain({ project: { ...project, chain: { after: '2' } }, waves: ['1', '2'], answers: { '1': withA('1', 5), '2': withA('2', 0) } });
    expect(learning.out.stoppedBecause).toBe('learning_gate');
    const off = await runChain({ project: { ...project, chain: false }, waves: ['1', '2'], answers: { '1': withA('1', 5), '2': withA('2', 0) } });
    expect(off.out.stoppedBecause).toBe('chain_off');
  });

  it('the last wave reaching the cap ends the chain as complete: no wave is left to stop', async () => {
    const { out } = await runChain({ waves: ['1', '2'], answers: { '1': withA('1', 0), '2': withA('2', 6) } });
    expect(out.stoppedBecause).toBe('complete');
    expect(out.remaining).toEqual([]);
  });
});

describe('chain: assumptions in shouldContinue (2.5.10)', () => {
  const pass = { wave: '1', gate: 'PASS', escalations: [] };

  it('stops with assumptions_cap at 5 or more waiting, goes below, and with no count given', () => {
    expect(shouldContinue(pass, {}, '2', 1, 5)).toEqual({ go: false, reason: 'assumptions_cap' });
    expect(shouldContinue(pass, {}, '2', 1, 6).reason).toBe('assumptions_cap');
    expect(shouldContinue(pass, {}, '2', 1, 4)).toEqual({ go: true, reason: null });
    expect(shouldContinue(pass, {}, '2', 1, 0).go).toBe(true);
    expect(shouldContinue(pass, {}, '2', 1)).toEqual({ go: true, reason: null });
  });

  it('project.maxAssumptions sets the cap', () => {
    expect(shouldContinue(pass, { maxAssumptions: 1 }, '2', 1, 1).reason).toBe('assumptions_cap');
    expect(shouldContinue(pass, { maxAssumptions: 1 }, '2', 1, 0).go).toBe(true);
    expect(shouldContinue(pass, { maxAssumptions: 8 }, '2', 1, 7).go).toBe(true);
    expect(shouldContinue(pass, { maxAssumptions: 8 }, '2', 1, 8).reason).toBe('assumptions_cap');
  });

  it('comes after every existing reason', () => {
    expect(shouldContinue(pass, { chain: false }, '2', 1, 9).reason).toBe('chain_off');
    expect(shouldContinue({ ...pass, escalations: [{ what: 'reality_gap R1' }] }, {}, '2', 1, 9).reason).toBe('reality_gap');
    expect(shouldContinue({ ...pass, gate: 'FAIL' }, {}, '2', 1, 9).reason).toBe('gate_fail');
    expect(shouldContinue({ ...pass, escalations: [{ what: 'x' }] }, {}, '2', 1, 9).reason).toBe('escalation');
    expect(shouldContinue({ ...pass, wave: '0' }, {}, '1', 1, 9).reason).toBe('learning_gate');
    expect(shouldContinue(pass, {}, '2', 0.5, 9).reason).toBe('first_pass_low');
  });

  it('assumptionsCap: a whole number of at least 1, else 5', () => {
    expect(assumptionsCap({})).toBe(5);
    expect(assumptionsCap(undefined)).toBe(5);
    expect(assumptionsCap({ maxAssumptions: 2 })).toBe(2);
    expect(assumptionsCap({ maxAssumptions: 50 })).toBe(50);
    for (const m of [0, -1, 2.5, '3', null, Number.NaN, Number.POSITIVE_INFINITY]) expect(assumptionsCap({ maxAssumptions: m }), String(m)).toBe(5);
  });

  it('assumptionsWaiting: the sum of each wave result\'s assumptions, a missing or malformed list counting 0', () => {
    const a = (n: number) => ({ assumptions: Array.from({ length: n }, (_, i) => ({ task: '1.1', pr: 1, line: `A${i}` })) });
    expect(assumptionsWaiting([a(2), a(3)])).toBe(5);
    expect(assumptionsWaiting([a(1), {}, { assumptions: null }, { assumptions: 'A1 | q | c | h' }, null, a(2)])).toBe(3);
    expect(assumptionsWaiting([])).toBe(0);
    expect(assumptionsWaiting(undefined)).toBe(0);
  });
});
