import { execFile } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';

// Loop 2.5.10: three follow-ups to 2.5.9's cautious ways forward, as the maintainer decided them. (1) A PR that records
// assumptions loses the fast lane, so the critic reviews them before the merge. (2) chain-loop goes on past waves that
// recorded assumptions, but stops (assumptions_cap) once project.maxAssumptions (default 5) are waiting across its waves.
// (3) The pooled scorecard lists every assumption of the pooled runs, by wave and then task. The chain's own cases are in
// claude/lib/chain.test.ts and the lane rule's in claude/lib/lane.test.ts; this file runs the bundled workflow (same
// harness as tests/wave-loop-v259.test.ts, with the log captured), the scorecard, the docs and the version.
const root = join(import.meta.dirname, '..');
const source = readFileSync(join(root, 'claude', 'workflows', 'wave-loop.js'), 'utf8').replace(/^export const meta/m, 'const meta');
const chainSource = readFileSync(join(root, 'claude', 'workflows', 'chain-loop.js'), 'utf8');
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
  const logs: string[] = [];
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
    (s: string) => logs.push(s),
    args,
  );
  return { out, calls, prompts, opts, logs };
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
const criticMerge = { verdict: 'MERGE', prHeadSha: SHA, checklist: [], fixItems: [], findings: [], notes: '' };
const mergeRan = (sha = 'm1') => ran({ outcome: 'merged', exit: 0, mergeSha: sha, mainSha: sha, ciState: 'green', failing: [], conflictFiles: [], revertPrUrl: null, message: 'merged', logTail: '', ciWaitMs: 1, mergeMs: 1, mainCheckMs: 1, revertMs: 0, elapsedMs: 3 });
const green = ran({ state: 'green', failing: [], logTail: '', polls: 1, elapsedMs: 1000 });
const red = ran({ state: 'red', failing: ['check'], logTail: 'boom', polls: 1, elapsedMs: 1000 });

const PRIVACY = 'A1 | which privacy wording ships? | a clearly marked placeholder string | replace the placeholder with the approved text';
const FEED = 'A2 | may the live feed be enabled? | left switched off | set feed.enabled in the config';
const HEADINGS = ['Assumptions:', '## Assumptions', '**Assumptions:**'];

// ---- 1. a PR that records assumptions loses the fast lane ----
describe('2.5.10 (1) a fast-lane PR that records assumptions goes to the critic', () => {
  const FAST = { fastLane: { enabled: true, maxPerWave: 3, testCountCommand: 'npm run -s test-count' } };
  const fast = { tasks: [task('9.1', { lane: 'fast', owns: 'docs/notes/' })], project: FAST };
  const facts = (over: Json = {}) => ({
    status: 'ran',
    changedFiles: ['docs/notes/a.md'],
    addedText: 'a synthetic added line',
    decisions: ['D1 | keep the wording | the conventional default | yes'],
    assumptions: [],
    testCountBeforeOut: '40\n',
    testCountAfterOut: '41\n',
    ...over,
  });
  const answers = (worker: Json, factsOver: Json = {}): Record<string, Answer> => ({
    'worker:9.1': opened('9.1', 7, worker),
    'ci:9.1 r1': green,
    'facts:9.1 r1': facts(factsOver),
    'critic:9.1 r1': criticMerge,
    'merger:9.1': mergeRan(),
  });
  const critics = (calls: string[]) => calls.filter((c) => c.startsWith('critic:'));
  const REASON = (n: number) => `9.1: not fast lane, the critic reviews it: the PR records ${n} assumption(s), so the critic reviews them`;

  it('the worker\'s structured assumptions alone: the critic reviews the PR, and the log says why', async () => {
    const r = await runWave(answers({ assumptions: [PRIVACY, FEED] }), fast);
    expect(critics(r.calls)).toEqual(['critic:9.1 r1']);
    expect(r.logs).toContain(REASON(2));
    expect(r.out.state).toEqual({ '9.1': 'merged' });
    expect(r.out.tasks['9.1'].rounds[0].lane).toBeUndefined();
    expect(r.out.assumptions).toEqual([
      { task: '9.1', pr: 7, line: PRIVACY },
      { task: '9.1', pr: 7, line: FEED },
    ]);
  });

  it('control: with no assumptions anywhere the task keeps the fast lane and no critic runs', async () => {
    for (const worker of [{}, { assumptions: [] }, { assumptions: ['Assumptions:', 'none'] }]) {
      const r = await runWave(answers(worker, { assumptions: [] }), fast);
      expect(critics(r.calls), JSON.stringify(worker)).toEqual([]);
      expect(r.out.tasks['9.1'].rounds[0]).toMatchObject({ verdict: 'MERGE', lane: 'fast' });
      expect(r.logs.some((l) => l.startsWith('9.1: fast lane: ') && l.includes('no assumptions recorded'))).toBe(true);
    }
  });

  it('the PR body\'s Assumptions block alone, in every heading form or as bare lines: the critic reviews the PR', async () => {
    for (const block of [...HEADINGS.map((h) => [h, `- ${PRIVACY}`]), [PRIVACY]]) {
      const r = await runWave(answers({ assumptions: [] }, { assumptions: block }), fast);
      expect(critics(r.calls), block[0]).toEqual(['critic:9.1 r1']);
      expect(r.logs).toContain(REASON(1));
    }
  });

  it('control: a PR body block that records none keeps the fast lane', async () => {
    for (const block of [[], ['Assumptions:', 'none'], ['## Assumptions', '- n/a']]) {
      const r = await runWave(answers({ assumptions: [] }, { assumptions: block }), fast);
      expect(critics(r.calls), JSON.stringify(block)).toEqual([]);
    }
  });

  it('a line in both the worker result and the PR body is counted once', async () => {
    const r = await runWave(answers({ assumptions: [PRIVACY] }, { assumptions: ['Assumptions:', `- ${PRIVACY}`] }), fast);
    expect(r.logs).toContain(REASON(1));
  });

  it('Decisions lines that run into the Assumptions block send it to the critic for the assumption, not for a decision', async () => {
    for (const heading of HEADINGS) {
      const r = await runWave(answers({ assumptions: [] }, { decisions: ['D1 | keep the wording | the conventional default | yes', heading, PRIVACY] }), fast);
      expect(critics(r.calls), heading).toEqual(['critic:9.1 r1']);
      expect(r.logs).toContain(REASON(1));
      expect(r.logs.some((l) => l.includes('outside the envelope'))).toBe(false);
    }
  });

  it('an assumption an earlier round recorded still sends a later fast-lane round to the critic', async () => {
    const later = (first: string[]) =>
      runWave(
        {
          'worker:9.1': opened('9.1', 7, { assumptions: first }),
          'ci:9.1 r1': red,
          'facts:9.1 r1': facts(),
          'worker:9.1 fix1': opened('9.1', 7, { assumptions: [] }),
          'ci:9.1 r2': green,
          'facts:9.1 r2': facts(),
          'critic:9.1 r2': criticMerge,
          'merger:9.1': mergeRan(),
        },
        fast,
      );
    const recorded = await later([PRIVACY]);
    expect(recorded.calls.filter((c) => c.startsWith('worker:'))).toEqual(['worker:9.1', 'worker:9.1 fix1']);
    expect(critics(recorded.calls)).toEqual(['critic:9.1 r2']);
    expect(recorded.logs).toContain(REASON(1));
    expect(recorded.out.state).toEqual({ '9.1': 'merged' });
    // The control: the same rounds with nothing recorded take the fast lane in round 2.
    const none = await later([]);
    expect(critics(none.calls)).toEqual([]);
    expect(none.out.state).toEqual({ '9.1': 'merged' });
  });

  it('the facts relay is asked for the Assumptions block in each heading form, and its schema has the field', async () => {
    const r = await runWave(answers({}), fast);
    const prompt = r.prompts['facts:9.1 r1'][0];
    expect(prompt).toContain('-> assumptions:');
    expect(prompt).toContain('written as Assumptions:, as ## Assumptions or in bold as **Assumptions:**');
    expect(prompt).toContain('with the six fields');
    // 2.5.9's instruction for the Decisions block is unchanged.
    expect(prompt).toContain('up to the first blank line, the Assumptions: line or the next heading');
    expect(r.opts['facts:9.1 r1'][0].schema?.properties?.assumptions).toEqual({ type: 'array', items: { type: 'string' } });
  });
});

// ---- 1, fix round: three routes where an assumption still skipped review or went uncounted ----
describe('2.5.10 (1, fix round) no route skips the review of an assumption or leaves one out of the record', () => {
  const FAST = { fastLane: { enabled: true, maxPerWave: 3, testCountCommand: 'npm run -s test-count' } };
  const fast = { tasks: [task('9.1', { lane: 'fast', owns: 'docs/notes/' })], project: FAST };
  const baseFacts = { status: 'ran', changedFiles: ['docs/notes/a.md'], addedText: 'a synthetic added line', decisions: [], testCountBeforeOut: '40\n', testCountAfterOut: '41\n' };
  const fastRun = (worker: Json, facts: Json) =>
    runWave({ 'worker:9.1': opened('9.1', 7, worker), 'ci:9.1 r1': green, 'facts:9.1 r1': facts, 'critic:9.1 r1': criticMerge, 'merger:9.1': mergeRan() }, fast);
  const critics = (calls: string[]) => calls.filter((c) => c.startsWith('critic:'));

  it('a facts answer with status ran but no assumptions array is unusable: the critic reviews the PR', async () => {
    for (const assumptions of [undefined, null, 'none', { A1: PRIVACY }]) {
      const facts = assumptions === undefined ? { ...baseFacts } : { ...baseFacts, assumptions };
      const r = await fastRun({ assumptions: [] }, facts);
      expect(critics(r.calls), JSON.stringify(assumptions)).toEqual(['critic:9.1 r1']);
      expect(r.logs).toContain('9.1: fast-lane facts unavailable, the critic reviews it');
      expect(r.out.state).toEqual({ '9.1': 'merged' });
    }
  });

  it('control: the same answer with assumptions: [] keeps the fast lane', async () => {
    const r = await fastRun({ assumptions: [] }, { ...baseFacts, assumptions: [] });
    expect(critics(r.calls)).toEqual([]);
    expect(r.out.tasks['9.1'].rounds[0]).toMatchObject({ verdict: 'MERGE', lane: 'fast' });
  });

  it('lines read only from the PR body join the task\'s record, so result.assumptions lists them', async () => {
    const r = await fastRun({ assumptions: [] }, { ...baseFacts, assumptions: ['Assumptions:', `- ${PRIVACY}`, `- ${FEED}`] });
    expect(critics(r.calls)).toEqual(['critic:9.1 r1']);
    expect(r.out.assumptions).toEqual([
      { task: '9.1', pr: 7, line: PRIVACY },
      { task: '9.1', pr: 7, line: FEED },
    ]);
    expect(r.out.tasks['9.1'].pr.assumptions).toEqual([PRIVACY, FEED]);
  });

  it('a body line the worker also returned is listed once; Decisions lines that run into the block count too', async () => {
    const both = await fastRun({ assumptions: [PRIVACY] }, { ...baseFacts, assumptions: [PRIVACY, FEED] });
    expect(both.out.assumptions.map((a: Json) => a.line)).toEqual([PRIVACY, FEED]);
    const runIn = await fastRun({ assumptions: [] }, { ...baseFacts, decisions: ['D1 | keep the wording | the conventional default | yes', 'Assumptions:', FEED], assumptions: [] });
    expect(runIn.out.assumptions).toEqual([{ task: '9.1', pr: 7, line: FEED }]);
  });

  it('control: a fast-lane task whose body records none adds nothing to the result', async () => {
    const r = await fastRun({ assumptions: [] }, { ...baseFacts, assumptions: [] });
    expect(r.out.assumptions).toEqual([]);
  });

  // The reused-MERGE route: the critic said MERGE but CI was red, a fix round followed, and the next round's change is
  // CI-only, so the earlier MERGE would be reused without a critic (criticSkipped: 'ci-only').
  const reuse = (first: string[], fix: Json, extra: Record<string, Answer> = {}) =>
    runWave({
      'worker:9.1': opened('9.1', 7, { assumptions: first }),
      'ci:9.1 r1': ran({ state: 'red', failing: ['prettier'], logTail: 'Code style issues found', polls: 1, elapsedMs: 1000 }),
      'critic:9.1 r1': criticMerge,
      'worker:9.1 fix1': opened('9.1', 7, fix),
      'ci:9.1 r2': green,
      'delta:9.1 r2': ran({ ciOnly: true, since: SHA, head: 'cd'.repeat(20), reason: '1 formatting-only commit', commits: 1, files: [] }),
      'critic:9.1 r2': criticMerge,
      'merger:9.1': mergeRan(),
      ...extra,
    });

  it('a MERGE is not reused when a fix round added an assumption line the approved round did not have', async () => {
    const r = await reuse([PRIVACY], { assumptions: [PRIVACY, FEED] });
    expect(critics(r.calls)).toEqual(['critic:9.1 r1', 'critic:9.1 r2']);
    expect(r.out.tasks['9.1'].rounds[1].criticSkipped).toBeUndefined();
    expect(r.logs).toContain('9.1 critic round 2: not reused, 1 assumption line(s) added since the approved head; the critic reviews them');
    expect(r.out.state).toEqual({ '9.1': 'merged' });
    expect(r.out.assumptions.map((a: Json) => a.line)).toEqual([PRIVACY, FEED]);
  });

  it('nor when the fix round\'s own finish round added one', async () => {
    const r = await reuse([], { checkExitCode: -1, assumptions: [] }, { 'worker:9.1 finish1': opened('9.1', 7, { assumptions: [FEED] }) });
    expect(critics(r.calls)).toEqual(['critic:9.1 r1', 'critic:9.1 r2']);
    expect(r.out.tasks['9.1'].rounds[1].criticSkipped).toBeUndefined();
  });

  it('control: with no new line the MERGE is still reused, whether the approved round had assumptions or not', async () => {
    for (const [first, fix] of [
      [[PRIVACY], [PRIVACY]],
      [[PRIVACY], []],
      [[], []],
    ] as Array<[string[], string[]]>) {
      const r = await reuse(first, { assumptions: fix });
      expect(critics(r.calls), JSON.stringify([first, fix])).toEqual(['critic:9.1 r1']);
      expect(r.out.tasks['9.1'].rounds[1]).toMatchObject({ round: 2, verdict: 'MERGE', criticSkipped: 'ci-only' });
      expect(r.logs).toContain('9.1 critic round 2: skipped (CI-only change)');
    }
  });
});

// ---- 2. the chain's stop reasons, as documented in the script ----
describe('2.5.10 (2) chain-loop names assumptions_cap', () => {
  it('the header lists every stopReason, assumptions_cap and its knob included', () => {
    const header = chainSource.slice(0, chainSource.indexOf('export const meta')).replace(/\/\/ /g, '').replace(/\s+/g, ' ');
    for (const r of ['complete', 'chain_off', 'gate_fail', 'escalation', 'reality_gap', 'first_pass_low', 'learning_gate', 'assumptions_cap', 'child_error']) expect(header, r).toContain(r);
    expect(header).toContain('project.maxAssumptions (default 5)');
  });

  it('the description the session sees names the new stop', () => {
    expect(chainSource).toMatch(/description: '[^']*assumptions[^']*'/);
  });
});

// ---- 3. the pooled scorecard lists the assumptions ----
describe('2.5.10 (3) the pooled scorecard lists assumptions by wave and task', { timeout: 120_000 }, () => {
  const run = promisify(execFile);
  const script = join(root, 'scripts', 'loop-scorecard.py');
  const write = (result: Json) => {
    const dir = mkdtempSync(join(tmpdir(), 'scorecard-v2510-'));
    const file = join(dir, 'result.json');
    writeFileSync(file, JSON.stringify({ result: { gate: 'PASS', loopVersion: LOOP_VERSION, tasks: {}, escalations: [], ...result }, agents: [] }));
    return file;
  };
  const section = (md: string) => {
    const at = md.indexOf('## Assumptions to review');
    expect(at).toBeGreaterThan(-1);
    const rest = md.slice(at);
    const end = rest.indexOf('\n## ', 1);
    return end < 0 ? rest : rest.slice(0, end);
  };
  const SCHEMA = 'A3 | which export format ships? | the format the spec already names | change the format setting';
  const ROUND = 'A4 | may results be rounded? | kept unrounded | round in the view';

  it('groups by wave, then task, with the PR number; a repeat in a relaunch is listed once; prints the total', async () => {
    const a = write({ wave: '9', assumptions: [{ task: '9.2', pr: 8, line: FEED }, { task: '9.1', pr: 7, line: PRIVACY }] });
    const b = write({ wave: '9', assumptions: [{ task: '9.1', pr: 7, line: PRIVACY }, { task: '9.10', pr: 12, line: SCHEMA }, { task: '9.1', pr: 7, line: ROUND }] });
    const c = write({ wave: '10', assumptions: [{ task: '10.1', pr: null, line: SCHEMA }] });
    const { stdout } = await run('python3', ['-I', script, '--pool', c, a, b]);
    const s = section(stdout);
    expect(s).toContain('Total: 5 assumption(s) in 2 wave(s).');
    const at = (text: string) => {
      const i = s.indexOf(text);
      expect(i, text).toBeGreaterThan(-1);
      return i;
    };
    // Waves in natural order, whatever the order of the files.
    expect(at('### Wave 9')).toBeLessThan(at('### Wave 10'));
    // Within a wave, by task (9.1 < 9.2 < 9.10), a task's lines together in the order they were recorded.
    const lines = [`- 9.1 (PR #7): ${PRIVACY}`, `- 9.1 (PR #7): ${ROUND}`, `- 9.2 (PR #8): ${FEED}`, `- 9.10 (PR #12): ${SCHEMA}`];
    const positions = lines.map(at);
    expect([...positions].sort((x, y) => x - y)).toEqual(positions);
    expect(at('### Wave 9')).toBeLessThan(positions[0]);
    expect(positions[3]).toBeLessThan(at('### Wave 10'));
    expect(at(`- 10.1 (no PR): ${SCHEMA}`)).toBeGreaterThan(at('### Wave 10'));
    expect(s.split(PRIVACY)).toHaveLength(2);
    // The same wording as a wave scorecard's section, and it sits before the decision rule.
    expect(s).toContain('`id | question for the human | cautious choice taken | how to change it later`');
    expect(stdout.indexOf('## Assumptions to review')).toBeLessThan(stdout.indexOf('## Decision rule'));
  });

  it('a wave scorecard of one of the runs is unchanged by it: the same line format, no wave headings', async () => {
    const a = write({ wave: '9', assumptions: [{ task: '9.1', pr: 7, line: PRIVACY }] });
    const { stdout } = await run('python3', ['-I', script, '9', '2026-12-03', a]);
    const s = section(stdout);
    expect(s).toContain(`- 9.1 (PR #7): ${PRIVACY}`);
    expect(s).not.toContain('### Wave');
    expect(s).not.toContain('Total:');
  });

  it('control: says none were recorded when no pooled run has one, also for runs that predate 2.5.9', async () => {
    const { stdout } = await run('python3', ['-I', script, '--pool', write({ wave: '9', assumptions: [] }), write({ wave: '10' })]);
    const s = section(stdout);
    expect(s.trim()).toBe('## Assumptions to review\n\nNone recorded.');
    expect(stdout).toContain('## Decision rule');
  });
});

// ---- 4. OPERATING ----
describe('2.5.10 (4) docs/OPERATING.md', () => {
  const doc = readFileSync(join(root, 'docs', 'OPERATING.md'), 'utf8');
  const flat = doc.replace(/\s+/g, ' ');

  it('has a 2.5.10 section on the fast lane, the chain cap and the pooled list', () => {
    const at = doc.search(/^### .*\(2\.5\.10\)$/m);
    expect(at).toBeGreaterThan(-1);
    const sectionText = doc.slice(at, doc.indexOf('\n### ', at + 1)).replace(/\s+/g, ' ');
    expect(sectionText).toContain('loses the fast lane');
    expect(sectionText).toContain('`assumptions_cap`');
    expect(sectionText).toContain('`project.maxAssumptions`');
    expect(sectionText).toContain('--pool');
    // Every stop reason, in the order shouldContinue checks them.
    const order = ['chain_off', 'reality_gap', 'gate_fail', 'escalation', 'learning_gate', 'first_pass_low', 'assumptions_cap'].map((r) => sectionText.indexOf(`\`${r}\``));
    expect(order.every((i) => i > -1), JSON.stringify(order)).toBe(true);
    expect([...order].sort((x, y) => x - y)).toEqual(order);
    for (const r of ['complete', 'child_error']) expect(sectionText, r).toContain(`\`${r}\``);
  });

  it('no longer says a fast-lane PR\'s assumptions are reviewed only after the merge', () => {
    expect(flat).not.toContain('its assumptions are not reviewed before the merge, only after');
  });

  it('the Project config table has maxAssumptions with its default', () => {
    const row = doc.split('\n').find((l) => l.startsWith('| `maxAssumptions` |'));
    expect(row).toBeDefined();
    expect(row).toContain('default 5');
    expect(row).toContain('assumptions_cap');
  });

  it('the --pool section mentions the assumptions list', () => {
    const at = doc.indexOf('### Pooling waves: --pool');
    const sectionText = doc.slice(at, doc.indexOf('\n### ', at + 1)).replace(/\s+/g, ' ');
    expect(sectionText).toContain('Assumptions to review');
  });
});

// ---- 5. the version ----
describe('2.5.10 (5) the loop version is 2.5.10', () => {
  it('package.json, wave-loop, chain-loop and the wave result agree', async () => {
    expect(LOOP_VERSION).toBe('2.5.10');
    expect(source).toContain("const LOOP_VERSION = '2.5.10'");
    expect(chainSource).toContain("const LOOP_VERSION = '2.5.10'");
    const { out } = await runWave({
      'worker:9.1': opened('9.1', 7),
      'ci:9.1 r1': green,
      'critic:9.1 r1': criticMerge,
      'merger:9.1': mergeRan(),
    });
    expect(out.loopVersion).toBe('2.5.10');
  });
});
