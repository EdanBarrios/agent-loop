import { execFile } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
// @ts-expect-error plain JavaScript module with JSDoc
import { assumptionLines, decisionLines, decisionProblem, fastLaneEligible } from '../claude/lib/lane.js';

// Loop 2.5.9: a question only a human can answer no longer parks a task when a cautious way forward exists. The worker takes
// a choice that is itself inside the envelope and leaves the human-only matter undecided (a clearly marked placeholder, a
// fixed decision kept as it stands, a live source left off), records it under `Assumptions:` in the PR body, and keeps
// working. From a project's wave 3 (loop 2.5.5, Dec 2026), which parked a task and its dependent for want of approved
// user-facing wording although its spec allowed clearly marked placeholder strings. Same harness as
// tests/wave-loop-v258.test.ts: the workflow script runs with a stubbed agent() that answers by label, and a relay stub plays
// the script's stdout and exit code. A label with no answer returns null, as a dead subagent does.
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

async function runWave(answers: Record<string, Answer>, extra: { project?: Json; tasks?: TaskArg[]; gates?: unknown } = {}) {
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
    ...(extra.gates === undefined ? {} : { gates: extra.gates }),
  };
  const out = await new AsyncFunction('agent', 'parallel', 'pipeline', 'phase', 'log', 'args', source)(
    agent,
    async (fns: Array<() => Promise<unknown>>) => Promise.all(fns.map((f) => f())),
    async () => [],
    () => {},
    () => {},
    args,
  );
  const escalations = (out.escalations as Array<{ task: string; what: string; question: string; cause: string }>) ?? [];
  return { out, calls, prompts, opts, escalations };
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
const criticFix = { verdict: 'FIX', prHeadSha: SHA, checklist: [], fixItems: [{ n: 1, what: 'rename the flag', provedBy: 'the test', cause: 'defect' }], findings: [], notes: 'n' };
const mergeRan = (sha = 'm1') => ran({ outcome: 'merged', exit: 0, mergeSha: sha, mainSha: sha, ciState: 'green', failing: [], conflictFiles: [], revertPrUrl: null, message: 'merged', logTail: '', ciWaitMs: 1, mergeMs: 1, mainCheckMs: 1, revertMs: 0, elapsedMs: 3 });
const green = ran({ state: 'green', failing: [], logTail: '', polls: 1, elapsedMs: 1000 });
const chainFor = (id: string, pr: number, sha = 'm1', worker: Json = {}): Record<string, Answer> => ({
  [`worker:${id}`]: opened(id, pr, worker),
  [`ci:${id} r1`]: green,
  [`critic:${id} r1`]: criticMerge,
  [`merger:${id}`]: mergeRan(sha),
});

// A worker that returns before its check finished, a FIX round and a MERGE: the build, finish and fix prompts all run.
const everyWorkerPrompt: Record<string, Answer> = {
  'worker:9.1': opened('9.1', 7, { checkExitCode: -1 }),
  'worker:9.1 finish1': opened('9.1', 7),
  'ci:9.1 r1': green,
  'critic:9.1 r1': criticFix,
  'worker:9.1 fix1': opened('9.1', 7),
  'ci:9.1 r2': green,
  'critic:9.1 r2': criticMerge,
  'merger:9.1': mergeRan(),
};

const ASSUMPTION_FORMAT = 'id | question for the human | cautious choice taken | how to change it later';
const STOP_LIST = [
  'spends money or raises a cap',
  'creates, rotates or shares a secret',
  'touches accounts, quotas or vendor plans',
  'takes an irreversible step',
  'enables a live third-party data source',
  'changes a fixed decision or invariant',
];
const EXAMPLES = [
  'a clearly marked placeholder for legal or privacy wording',
  'keeping a fixed decision or invariant as it stands',
  'leaving a live data source, account, secret or spend switched off',
];
const PRIVACY = 'A1 | which privacy wording ships? | a clearly marked placeholder string | replace the placeholder with the approved text';
const FEED = 'A2 | may the live feed be enabled? | left switched off | set feed.enabled in the config';

// ---- 1. the worker prompts: a cautious way forward before a stop ----
describe('2.5.9 (1) a worker takes a cautious way forward before it stops', () => {
  it('every worker prompt (build, finish, fix) carries the rule, its examples, the Assumptions format and the stop list', async () => {
    const { prompts } = await runWave(everyWorkerPrompt);
    for (const label of ['worker:9.1', 'worker:9.1 finish1', 'worker:9.1 fix1']) {
      const p = prompts[label]?.[0];
      expect(p, label).toBeTruthy();
      expect(p, label).toMatch(/outside it, stop and ask only when no cautious way forward exists/i);
      expect(p, label).toContain('a choice that is itself inside the envelope and leaves the human-only matter undecided');
      for (const e of EXAMPLES) expect(p, `${label}: ${e}`).toContain(e);
      expect(p, label).toContain('take it, keep working, and record it in the PR body under `Assumptions:`');
      expect(p, label).toContain(ASSUMPTION_FORMAT);
      expect(p, label).toMatch(/assumptions array of your structured result/);
      expect(p, label).toContain('Stop (status blocked) only when no such choice exists');
      for (const s of STOP_LIST) expect(p, `${label}: ${s}`).toContain(s);
      expect(p, label).toMatch(/and why no cautious way forward exists/);
      // The rule that a decision the critic failed twice stops is kept.
      expect(p, label).toMatch(/not decided a third time/);
      expect(p, label).toMatch(/failed twice/);
    }
  });

  it('the build and finish prompts stop on a choice outside the envelope only when no cautious way forward exists', async () => {
    const { prompts } = await runWave(everyWorkerPrompt);
    const build = prompts['worker:9.1'][0];
    expect(build).toContain('if a choice falls outside the envelope and no cautious way forward exists; then list the question');
    expect(build).not.toContain('if a choice falls outside the envelope; then');
    const finish = prompts['worker:9.1 finish1'][0];
    expect(finish).toContain('a choice outside the envelope with no cautious way forward, and for nothing else');
    expect(finish).not.toContain('a choice outside the envelope, and for nothing else');
  });

  it('the worker returns exactly the PR body\'s Assumptions lines, and the stop list names the spec\'s extra categories and wording with no placeholder', async () => {
    const { prompts } = await runWave(everyWorkerPrompt);
    const producer = readFileSync(join(root, 'claude', 'agents', 'producer.md'), 'utf8');
    for (const [label, p] of [...['worker:9.1', 'worker:9.1 finish1', 'worker:9.1 fix1'].map((l) => [l, prompts[l][0]]), ['producer.md', producer]]) {
      expect(p, label).toMatch(/exactly the PR body's Assumptions: lines, all of them, in the assumptions array of your structured result|return exactly those lines, all of them, in the `assumptions` array of your structured result/);
      expect(p, label).toContain("the wave's list of assumptions");
      expect(p, label).toContain('is built from that array, not from the PR body');
      expect(p, label).toContain('or decides any extra human-only category the spec names, or legal or privacy wording where no clearly marked placeholder is possible');
    }
  });

  it('the worker schema has a required assumptions array of strings', async () => {
    const { opts } = await runWave(chainFor('9.1', 7));
    const s = opts['worker:9.1'][0].schema!;
    expect(s.properties.assumptions).toEqual({ type: 'array', items: { type: 'string' } });
    expect(s.required).toContain('assumptions');
    expect(s.required).toContain('decisions');
  });

  it('producer.md carries the same rule, examples, format and stop list', () => {
    const p = readFileSync(join(root, 'claude', 'agents', 'producer.md'), 'utf8');
    expect(p).toContain('Outside it, stop and ask only when no cautious way forward exists');
    expect(p).toContain('a choice that is itself inside the envelope and leaves the human-only matter undecided');
    for (const e of EXAMPLES) expect(p, e).toContain(e);
    expect(p).toContain('`Assumptions:`');
    expect(p).toContain(`\`${ASSUMPTION_FORMAT}\``);
    expect(p).toContain('Stop (status blocked) only when no such choice exists');
    expect(p).toContain('and why no cautious way forward exists, in each question');
    for (const s of STOP_LIST) expect(p, s).toContain(s);
    expect(p).toMatch(/failed twice/);
    expect(p).not.toMatch(/Outside it, stop and ask, and name/);
  });
});

// ---- 2. the critic: item 8 reads the Assumptions block ----
describe('2.5.9 (2) the critic checks each Assumptions line', () => {
  const checks = (item: string) => {
    expect(item).toContain('Decisions:');
    expect(item).toContain('Assumptions:');
    expect(item).toContain(ASSUMPTION_FORMAT);
    expect(item).toMatch(/readable as those four fields/);
    expect(item).toMatch(/its cautious choice is itself inside the envelope: it decides nothing human-only/);
    expect(item).toMatch(/a placeholder is clearly marked as one; nothing is spent, enabled, created, shared or changed/);
    expect(item).toMatch(/a cautious choice that actually does the human-only thing, is a FIX item/);
    expect(item).toMatch(/a properly recorded assumption is not by itself a reason for FIX or STOP/);
    expect(item).toMatch(/Record n\/a when the PR took no decisions and recorded no assumptions/);
  };

  it('item 8 of the workflow checklist', async () => {
    const { prompts } = await runWave(chainFor('9.1', 7));
    const items = prompts['critic:9.1 r1'][0].split('\n').filter((l) => /^\d+\. /.test(l));
    expect(items.map((l) => Number(l.split('.')[0]))).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
    expect(items[7].startsWith('8. ')).toBe(true);
    checks(items[7]);
  });

  it('item 8 of critic.md', () => {
    const doc = readFileSync(join(root, 'claude', 'agents', 'critic.md'), 'utf8');
    const item = doc.split('\n').find((l) => l.startsWith('8. '))!;
    expect(item).toBeTruthy();
    checks(item);
  });
});

// ---- 3. decisionProblem leaves the Assumptions block alone ----
describe('2.5.9 (3) decisionProblem ignores Assumptions lines', () => {
  const D1 = 'D1 | keep the default page size | the spec leaves it open | yes';
  const SECRET = 'D2 | rotate the secret | the old one leaked | yes';

  it('an Assumptions block after the Decisions block is not checked, though its lines name a human-only category', () => {
    expect(decisionProblem([D1, 'Assumptions:', PRIVACY, FEED])).toBeNull();
    expect(decisionProblem(['Decisions:', `- ${D1}`, '', 'Assumptions:', `- ${PRIVACY}`])).toBeNull();
    for (const heading of ['## Assumptions', '**Assumptions:**', 'assumptions']) {
      expect(decisionProblem([D1, heading, PRIVACY]), heading).toBeNull();
    }
  });

  it('a human-only Decisions line is still refused, with an Assumptions block after it', () => {
    expect(decisionProblem([SECRET, 'Assumptions:', PRIVACY])).toMatch(/D2 is outside the envelope: it names the human-only category "secret"/);
  });

  it('a Decisions heading after the Assumptions block starts the check again', () => {
    expect(decisionProblem(['Assumptions:', PRIVACY, 'Decisions:', SECRET])).toMatch(/D2 is outside the envelope/);
    expect(decisionProblem(['Assumptions:', PRIVACY, 'Decisions:', D1])).toBeNull();
  });

  it('the control: the same assumption line as a Decisions line is refused', () => {
    expect(decisionProblem([PRIVACY])).toMatch(/A1 is outside the envelope/);
  });

  it('fastLaneEligible reads a Decisions block that runs into an Assumptions block: the decision passes, the assumption goes to the critic (2.5.10)', () => {
    const input = (decisions: string[]) => ({
      task: { id: '9.1', lane: 'fast', owns: ['docs/notes/'] },
      changedFiles: ['docs/notes/a.md'],
      addedText: 'a synthetic added line',
      decisions,
      project: { fastLane: { enabled: true, maxPerWave: 3, testCountCommand: 'n' } },
      ci: { state: 'green' },
      testCount: { before: 40, after: 41 },
      laneUsedInWave: 0,
    });
    expect(fastLaneEligible(input([D1, 'Assumptions:', PRIVACY]))).toEqual({ eligible: false, reason: 'the PR records 1 assumption(s), so the critic reviews them' });
    expect(fastLaneEligible(input([SECRET, 'Assumptions:', PRIVACY])).eligible).toBe(false);
  });
});

// ---- 3. both headings in every form, and where an Assumptions block ends (from the critic's review of this change) ----
describe('2.5.9 (3) an Assumptions block never hides a decision line after it', () => {
  const D1 = 'D1 | keep the default page size | the spec leaves it open | yes';
  const SECRET = 'D2 | rotate the secret | the old one leaked | yes';
  const FORMS: Array<[string, string, string]> = [
    ['plain', 'Decisions:', 'Assumptions:'],
    ['markdown', '## Decisions', '## Assumptions'],
    ['bold', '**Decisions:**', '**Assumptions:**'],
  ];

  it.each(FORMS)('%s headings, Decisions first: a human-only decision is refused; the control passes', (_name, decisions, assumptions) => {
    for (const gap of [[''], []]) {
      expect(decisionProblem([decisions, SECRET, ...gap, assumptions, PRIVACY]), `gap ${gap.length}`).toMatch(/D2 is outside the envelope/);
      expect(decisionProblem([decisions, D1, ...gap, assumptions, PRIVACY]), `gap ${gap.length}`).toBeNull();
    }
  });

  it.each(FORMS)('%s headings, Assumptions first: a human-only decision is refused; the control passes', (_name, decisions, assumptions) => {
    for (const gap of [[''], []]) {
      expect(decisionProblem([assumptions, PRIVACY, ...gap, decisions, SECRET]), `gap ${gap.length}`).toMatch(/D2 is outside the envelope/);
      expect(decisionProblem([assumptions, PRIVACY, ...gap, decisions, D1]), `gap ${gap.length}`).toBeNull();
    }
  });

  it('the block ends at a blank line: the line after it is checked as a decision and refused', () => {
    expect(decisionProblem(['Assumptions:', PRIVACY, '', SECRET])).toMatch(/D2 is outside the envelope/);
    // The control: a readable, reversible decision after the blank line passes.
    expect(decisionProblem(['Assumptions:', PRIVACY, '', D1])).toBeNull();
  });

  it.each(['## Notes', 'Open questions:', '**Notes**'])('the block ends at any other heading (%s): the line after it is checked', (heading) => {
    expect(decisionLines(['Assumptions:', PRIVACY, heading, SECRET])).toEqual([heading, SECRET]);
    expect(decisionProblem(['Assumptions:', PRIVACY, heading, SECRET])).not.toBeNull();
    // The control: the assumption lines themselves are still skipped.
    expect(decisionLines(['Assumptions:', PRIVACY, FEED])).toEqual([]);
  });
});

// ---- 3. a PR body with both blocks ----
describe('2.5.9 (3) a PR body with a Decisions and an Assumptions block parses into the two', () => {
  const body = (blank: boolean) =>
    ['Decisions:', '- D1 | keep the default page size | the spec leaves it open | yes', '- D2 | name the flag showLabels | matches the other flags | yes', ...(blank ? [''] : []), 'Assumptions:', `- ${PRIVACY}`, `- ${FEED}`].join('\n');

  it.each([
    ['with a blank line between the blocks', true],
    ['with no blank line between them', false],
  ])('%s', (_name, blank) => {
    const text = body(blank);
    expect(decisionLines(text)).toEqual(['D1 | keep the default page size | the spec leaves it open | yes', 'D2 | name the flag showLabels | matches the other flags | yes']);
    expect(assumptionLines(text)).toEqual([PRIVACY, FEED]);
    expect(decisionProblem(text)).toBeNull();
  });

  it('assumptionLines takes a worker array without a heading as it is, and drops blanks, list markers and none', () => {
    expect(assumptionLines([`- ${PRIVACY}`, '', `* ${FEED}`])).toEqual([PRIVACY, FEED]);
    expect(assumptionLines(['Assumptions:', 'none'])).toEqual([]);
    expect(assumptionLines(['n/a'])).toEqual([]);
    expect(assumptionLines(undefined)).toEqual([]);
  });

  it('the bundled check in the workflow: a fast-lane PR whose facts run into the Assumptions block goes to the critic for the assumption (2.5.10)', async () => {
    const FAST = { fastLane: { enabled: true, maxPerWave: 3, testCountCommand: 'npm run -s test-count' } };
    const facts = (decisions: string[]) => ({ status: 'ran', changedFiles: ['docs/notes/a.md'], addedText: 'a synthetic added line', decisions, assumptions: [], testCountBeforeOut: '40\n', testCountAfterOut: '41\n' });
    const fast = { tasks: [task('9.1', { lane: 'fast', owns: 'docs/notes/' })], project: FAST };

    const taken = await runWave({ ...chainFor('9.1', 7), 'facts:9.1 r1': facts(['D1 | keep the wording | the conventional default | yes', 'Assumptions:', PRIVACY]) }, fast);
    // 2.5.10: the PR records an assumption, so it loses the fast lane; tests/wave-loop-v2510.test.ts checks that the logged
    // reason is the assumption and not a decision outside the envelope.
    expect(taken.calls.filter((c) => c.startsWith('critic:'))).toEqual(['critic:9.1 r1']);
    expect(taken.out.state).toEqual({ '9.1': 'merged' });
    // The relay is told where the Decisions block ends.
    expect(taken.prompts['facts:9.1 r1'][0]).toContain('up to the first blank line, the Assumptions: line or the next heading');

    // The control: a human-only Decisions line still sends the PR to the critic.
    const refused = await runWave({ ...chainFor('9.1', 7), 'facts:9.1 r1': facts(['D2 | rotate the secret | the old one leaked | yes', 'Assumptions:', PRIVACY]) }, fast);
    expect(refused.calls).toContain('critic:9.1 r1');
    expect(refused.out.state).toEqual({ '9.1': 'merged' });
  });
});

// ---- 4. the wave result lists the Assumptions lines ----
describe('2.5.9 (4) the result collects assumptions: [{ task, pr, line }]', () => {
  it('one entry per line from each worker result, without the heading, blanks or list markers; decisions are unchanged', async () => {
    const { out } = await runWave(
      {
        ...chainFor('9.1', 7, 'm1', { decisions: ['D1 | keep the default | the spec allows it | yes'], assumptions: ['Assumptions:', `- ${PRIVACY}`, ''] }),
        ...chainFor('9.2', 8, 'm2', { assumptions: [FEED] }),
      },
      { tasks: [task('9.1'), task('9.2')] },
    );
    expect(out.gate).toBe('PASS');
    expect(out.assumptions).toEqual([
      { task: '9.1', pr: 7, line: PRIVACY },
      { task: '9.2', pr: 8, line: FEED },
    ]);
    expect(out.decisions).toEqual([{ id: 'D1', task: '9.1', choice: 'keep the default', reason: 'the spec allows it', reversible: true, outcome: 'accepted' }]);
    expect(out.tasks['9.1'].pr.assumptions).toEqual([PRIVACY]);
  });

  it('a line a fix round adds is listed once beside the first round\'s', async () => {
    const { out } = await runWave({
      'worker:9.1': opened('9.1', 7, { assumptions: [PRIVACY] }),
      'ci:9.1 r1': green,
      'critic:9.1 r1': criticFix,
      'worker:9.1 fix1': opened('9.1', 7, { assumptions: [`- ${PRIVACY}`, FEED] }),
      'ci:9.1 r2': green,
      'critic:9.1 r2': criticMerge,
      'merger:9.1': mergeRan(),
    });
    expect(out.state).toEqual({ '9.1': 'merged' });
    expect(out.assumptions).toEqual([
      { task: '9.1', pr: 7, line: PRIVACY },
      { task: '9.1', pr: 7, line: FEED },
    ]);
  });

  it('a finish round that returns no Assumptions lines keeps the build round\'s', async () => {
    const { out } = await runWave({
      ...chainFor('9.1', 7, 'm1', { checkExitCode: -1, assumptions: [PRIVACY] }),
      'worker:9.1 finish1': opened('9.1', 7, { assumptions: [] }),
    });
    expect(out.state).toEqual({ '9.1': 'merged' });
    expect(out.assumptions).toEqual([{ task: '9.1', pr: 7, line: PRIVACY }]);
  });

  it('a fix round\'s own finish that returns none keeps the fix round\'s line', async () => {
    const { out } = await runWave({
      'worker:9.1': opened('9.1', 7, { assumptions: [PRIVACY] }),
      'ci:9.1 r1': green,
      'critic:9.1 r1': criticFix,
      'worker:9.1 fix1': opened('9.1', 7, { checkExitCode: -1, assumptions: [FEED] }),
      'worker:9.1 finish1': opened('9.1', 7, { assumptions: [] }),
      'ci:9.1 r2': green,
      'critic:9.1 r2': criticMerge,
      'merger:9.1': mergeRan(),
    });
    expect(out.state).toEqual({ '9.1': 'merged' });
    expect(out.assumptions).toEqual([
      { task: '9.1', pr: 7, line: PRIVACY },
      { task: '9.1', pr: 7, line: FEED },
    ]);
  });

  it('a blocked worker\'s assumptions are listed too, beside its escalation', async () => {
    const { out, escalations } = await runWave({ 'worker:9.1': opened('9.1', 7, { status: 'blocked', questions: ['May the vendor plan be raised? (accounts: no cautious way forward)'], assumptions: [PRIVACY] }) });
    expect(escalations.map((e) => e.what)).toEqual(['worker blocked (ambiguity)']);
    expect(out.assumptions).toEqual([{ task: '9.1', pr: 7, line: PRIVACY }]);
  });

  it('an empty list when no worker recorded one, also from a worker result without the field', async () => {
    const { out } = await runWave(chainFor('9.1', 7));
    expect(out.assumptions).toEqual([]);
  });

  it('an empty list on the early returns: a failed preflight and a gate BLOCKED by an open item', async () => {
    const failed = await runWave({ 'preflight:merge': ran({ outcome: 'error', exit: 4, mergeSha: null, message: 'x', loopVersion: '0.0.0' }, 4) });
    expect(failed.out.gate).toBe('FAIL');
    expect(failed.out.assumptions).toEqual([]);
    const gate = { id: 'H1', what: 'Raise the quota', why: 'blocks wave 9', owner: 'human', before: '9', leadTime: 'days', status: 'open', evidence: '' };
    const blocked = await runWave({}, { gates: [gate] });
    expect(blocked.out.gate).toBe('BLOCKED');
    expect(blocked.out.assumptions).toEqual([]);
  });
});

// ---- 4. the scorecard lists them for review ----
describe('2.5.9 (4) the scorecard prints Assumptions to review', { timeout: 120_000 }, () => {
  const run = promisify(execFile);
  const script = join(root, 'scripts', 'loop-scorecard.py');
  const write = (result: Json) => {
    const dir = mkdtempSync(join(tmpdir(), 'scorecard-v259-'));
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

  it('one line per assumption, with its task and PR, verbatim; a repeat in a relaunch is listed once', async () => {
    const a = write({ assumptions: [{ task: '9.1', pr: 7, line: PRIVACY }] });
    const b = write({ assumptions: [{ task: '9.1', pr: 7, line: PRIVACY }, { task: '9.2', pr: null, line: FEED }] });
    const { stdout } = await run('python3', ['-I', script, '9', '2026-12-03', a, b]);
    const s = section(stdout);
    expect(s).toContain(`- 9.1 (PR #7): ${PRIVACY}`);
    expect(s).toContain(`- 9.2 (no PR): ${FEED}`);
    expect(s.split(PRIVACY)).toHaveLength(2);
  });

  it('says none were recorded when the result has none or predates 2.5.9', async () => {
    for (const result of [{ assumptions: [] }, {}]) {
      const { stdout } = await run('python3', ['-I', script, '9', '2026-12-03', write(result)]);
      expect(section(stdout)).toContain('None recorded.');
    }
  });
});

// ---- 5. OPERATING ----
describe('2.5.9 (5) docs/OPERATING.md', () => {
  const doc = readFileSync(join(root, 'docs', 'OPERATING.md'), 'utf8');

  it('has a 2.5.9 section: what changed, the stop list and the review after the wave', () => {
    const at = doc.search(/^### .*\(2\.5\.9\)$/m);
    expect(at).toBeGreaterThan(-1);
    const sectionText = doc.slice(at, doc.indexOf('\n### ', at)).replace(/\s+/g, ' ');
    expect(sectionText).toContain('cautious way forward');
    expect(sectionText).toContain('`Assumptions:`');
    expect(sectionText).toContain(`\`${ASSUMPTION_FORMAT}\``);
    for (const s of STOP_LIST) expect(sectionText, s).toContain(s);
    expect(sectionText).toContain('`assumptions: [{ task, pr, line }]`');
    expect(sectionText).toContain('Assumptions to review');
    expect(sectionText).toMatch(/item 8/i);
    expect(sectionText).toContain('or decides any extra human-only category the spec names, or legal or privacy wording where no clearly marked placeholder is possible');
    expect(sectionText).toContain('Both headings are recognised in the same forms');
    expect(sectionText).toContain('a blank line or any other heading');
  });

  it('the result shape lists assumptions', () => {
    expect(doc).toMatch(/The result is `\{[^`]*\bdecisions, assumptions\b[^`]*\}`/);
  });
});

// ---- 6. the version ----
describe('2.5.9 (6) the loop version is 2.5.10', () => {
  it('package.json, wave-loop, chain-loop and the wave result agree', async () => {
    expect(LOOP_VERSION).toBe('2.5.10');
    expect(source).toContain("const LOOP_VERSION = '2.5.10'");
    expect(readFileSync(join(root, 'claude', 'workflows', 'chain-loop.js'), 'utf8')).toContain("const LOOP_VERSION = '2.5.10'");
    const { out } = await runWave(chainFor('9.1', 7));
    expect(out.loopVersion).toBe('2.5.10');
  });
});
