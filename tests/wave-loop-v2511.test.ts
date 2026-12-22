import { spawnSync } from 'node:child_process';
import { accessSync, constants, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

// Loop 2.5.11. (A) Waves run with real roles: every worker call is a loop-worker, every critic call and the integration
// review a loop-critic (claude/agents/), whose Bash passes a guard; an agent type the session does not know ends in an
// escalation, never in a generic agent. The guard's rules have their own cases in claude/lib/criticbash.test.ts; this
// file runs the bundled workflow (same harness as tests/wave-loop-v2510.test.ts), the hook script, the docs and the version.
const root = join(import.meta.dirname, '..');
const source = readFileSync(join(root, 'claude', 'workflows', 'wave-loop.js'), 'utf8').replace(/^export const meta/m, 'const meta');
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
const LOOP_VERSION: string = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version;

type Json = Record<string, any>;
type Opts = { label: string; model?: string; effort?: string; phase?: string; schema?: Json; agentType?: string };
type Answer = unknown | ((opts: Opts, prompt: string) => unknown | Promise<unknown>);
type TaskArg = { id: string; title: string; branch: string; deps: string[]; text: string; owns: string; notes: string; lane?: string; resume?: Json };
const task = (id: string, extra: Partial<TaskArg> = {}): TaskArg => ({ id, title: 'T', branch: `feat/${id}`, deps: [], text: 'x', owns: 'y', notes: '', ...extra });

const ran = (line: unknown, exitCode = 0) => ({ status: 'ran', exitCode, stdout: `${JSON.stringify(line)}\n` });
const BASE = 'ab'.repeat(20);
const preflightOk = ran({ outcome: 'error', exit: 4, mergeSha: null, message: 'could not read PR #0: no pull requests found', loopVersion: LOOP_VERSION, baseSha: BASE }, 4);

async function runWave(answers: Record<string, Answer>, extra: { project?: Json; tasks?: TaskArg[]; tail?: TaskArg | null } = {}) {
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
    tail: extra.tail ?? null,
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
  assumptions: [],
  questions: [],
  prNumber: pr,
  prUrl: `https://example.test/pull/${pr}`,
  ...over,
});
const SHA = '1a2b3c4d5e6f708192a3b4c5d6e7f8091a2b3c4d';
const criticMerge = { verdict: 'MERGE', prHeadSha: SHA, checklist: [], fixItems: [], findings: [], notes: '' };
const criticFix = { ...criticMerge, verdict: 'FIX', fixItems: [{ n: 1, what: 'x', provedBy: 'y', cause: 'defect' }] };
const mergeRan = (over: Json = {}) => ran({ outcome: 'merged', exit: 0, mergeSha: 'm1', mainSha: 'm1', ciState: 'green', failing: [], conflictFiles: [], revertPrUrl: null, message: 'merged', logTail: '', ...over });
const green = ran({ state: 'green', failing: [], logTail: '', polls: 1, elapsedMs: 1000 });
const probeOk = { status: 'ran', exitCode: 0, stdout: '' };
const reviewed = { findings: [], summary: 'fine' };
const happy = (id = '9.1', pr = 7): Record<string, Answer> => ({ [`worker:${id}`]: opened(id, pr), [`ci:${id} r1`]: green, [`critic:${id} r1`]: criticMerge, [`merger:${id}`]: mergeRan() });
const types = (opts: Record<string, Opts[]>) => Object.fromEntries(Object.entries(opts).map(([l, list]) => [l, [...new Set(list.map((o) => o.agentType))]]));

// ---- A. the two role files ----
describe('2.5.11 (A) the agent files of a wave', () => {
  const read = (name: string) => {
    const text = readFileSync(join(root, 'claude', 'agents', `${name}.md`), 'utf8');
    const m = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(text);
    expect(m, name).toBeTruthy();
    const field = (key: string) => new RegExp(`^${key}: (.*)$`, 'm').exec(m![1])?.[1];
    return { front: m![1], body: m![2], field };
  };

  it('loop-worker has the build and web tools, loop-critic only reading ones; neither can start an agent', () => {
    expect(read('loop-worker').field('name')).toBe('loop-worker');
    expect(read('loop-critic').field('name')).toBe('loop-critic');
    expect(read('loop-worker').field('tools')).toBe('Read, Write, Edit, Bash, Glob, Grep, Monitor, TaskStop, WebFetch, WebSearch');
    expect(read('loop-critic').field('tools')).toBe('Read, Bash, Glob, Grep, WebFetch, WebSearch');
  });

  it('neither names a model or an effort (the workflow passes both), and the bodies leave the work to the task prompt', () => {
    for (const name of ['loop-worker', 'loop-critic']) {
      const { front, body, field } = read(name);
      expect(front, name).not.toMatch(/^(model|effort):/m);
      expect(field('description'), name).toMatch(/wave-loop/);
      expect(body, name).toMatch(/task prompt/);
      expect(body, name).toMatch(/structured result/);
      expect(body.trim().split('\n').filter(Boolean).length, name).toBeLessThanOrEqual(6);
    }
  });

  it('loop-critic runs scripts/critic-bash.js before every Bash call; loop-worker has no hook', () => {
    const { front } = read('loop-critic');
    expect(front).toContain(
      ['hooks:', '  PreToolUse:', '    - matcher: "Bash"', '      hooks:', '        - type: command', `          command: '"\${CLAUDE_PROJECT_DIR}"/.claude/scripts/critic-bash.js'`].join('\n'),
    );
    expect(read('loop-worker').front).not.toContain('hooks:');
  });
});

// ---- A. the hook script, run the way Claude Code runs it ----
describe('2.5.11 (A) scripts/critic-bash.js', { timeout: 60_000 }, () => {
  const script = join(root, 'scripts', 'critic-bash.js');
  const hook = (input: string, file = script) => {
    const r = spawnSync(file, [], { input, encoding: 'utf8' });
    return { code: r.status, stdout: r.stdout, stderr: r.stderr };
  };
  const bash = (command: string) => JSON.stringify({ hook_event_name: 'PreToolUse', agent_type: 'loop-critic', tool_name: 'Bash', tool_input: { command } });

  it('is executable: the hook names the file, not node', () => {
    expect(() => accessSync(script, constants.X_OK)).not.toThrow();
  });

  it('exits 2 with one line on stderr for a blocked command, and 0 without a word for an allowed one', () => {
    const blocked = hook(bash('cd /repo && gh pr merge 7'));
    expect(blocked).toMatchObject({ code: 2, stdout: '' });
    expect(blocked.stderr).toMatch(/^critic-bash: blocked gh pr merge: [^\n]+\n$/);
    expect(hook(bash('cd /repo && gh pr view 7'))).toEqual({ code: 0, stdout: '', stderr: '' });
  });

  it('blocks input that is not JSON; passes a call that is not Bash or has no command', () => {
    expect(hook('git status').code).toBe(2);
    expect(hook(bash('git status')).code).toBe(0);
    expect(hook(JSON.stringify({ tool_name: 'Read', tool_input: { command: 'git push' } })).code).toBe(0);
    expect(hook(JSON.stringify({ tool_name: 'Bash', tool_input: {} })).code).toBe(0);
  });

  it('blocks a command the parser fails on, instead of letting it run', () => {
    // Deep enough to overflow the parser's recursion; the control is the same text at a depth it can read.
    const nested = (depth: number) => `${'('.repeat(depth)}git status${')'.repeat(depth)}`;
    const r = hook(bash(nested(200_000)));
    expect(r.code).toBe(2);
    expect(r.stderr).toMatch(/^critic-bash: blocked: [^\n]*could not be read[^\n]*\n$/);
    expect(hook(bash(nested(20)))).toEqual({ code: 0, stdout: '', stderr: '' });
  });

  it('runs through the .claude/scripts link install.sh makes, from a project that is not an ES module', () => {
    const dir = mkdtempSync(join(tmpdir(), 'critic-bash-'));
    try {
      mkdirSync(join(dir, '.claude'));
      symlinkSync(join(root, 'scripts'), join(dir, '.claude', 'scripts'));
      const linked = join(dir, '.claude', 'scripts', 'critic-bash.js');
      expect(hook(bash('git push'), linked).code).toBe(2);
      expect(hook(bash('git status'), linked)).toEqual({ code: 0, stdout: '', stderr: '' });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// ---- A. which type each call passes ----
describe('2.5.11 (A) every worker, critic and integration call passes its agent type', () => {
  // One wave through every kind of call: build, finish, fix, resume, reopen; critic, again, fallback, checklist retry.
  const everyCall = (project: Json = {}) => {
    const full = Array.from({ length: 9 }, (_, i) => ({ item: i + 1, pass: true, evidence: 'n/a' }));
    return runWave(
      {
        'worker:9.1': opened('9.1', 7, { checkExitCode: -1 }),
        'worker:9.1 finish1': opened('9.1', 7),
        'ci:9.1 r1': green,
        'critic:9.1 r1': criticFix,
        'worker:9.1 fix1': opened('9.1', 7),
        'ci:9.1 r2': green,
        'critic:9.1 r2': null,
        'probe:critic:9.1 r2': probeOk,
        'critic:9.1 r2 again': null,
        'critic:9.1 r2 fallback': criticMerge,
        'merger:9.1': mergeRan({ outcome: 'reverted', exit: 3 }),
        'worker:9.1 reopen': opened('9.1', 8),
        'ci:9.1 reopen': green,
        'critic:9.1 reopen': { ...criticMerge, checklist: full.slice(0, 8) },
        'critic:9.1 reopen retry': { ...criticMerge, checklist: full },
        'merger:9.1 reopen': mergeRan(),
        'worker:9.2 resume': opened('9.2', 9),
        'ci:9.2 r1': green,
        'critic:9.2 r1': criticMerge,
        'merger:9.2': mergeRan(),
        'integration:wave': reviewed,
      },
      { project, tasks: [task('9.1'), task('9.2', { resume: { prNumber: 9, items: ['go on'], notes: '' } })] },
    );
  };
  const WORKER_CALLS = ['worker:9.1', 'worker:9.1 finish1', 'worker:9.1 fix1', 'worker:9.1 reopen', 'worker:9.2 resume'];
  const CRITIC_CALLS = ['critic:9.1 r1', 'critic:9.1 r2', 'critic:9.1 r2 again', 'critic:9.1 r2 fallback', 'critic:9.1 reopen', 'critic:9.1 reopen retry', 'critic:9.2 r1', 'integration:wave'];

  it('loop-worker on every worker call, loop-critic on every critic call and the integration review, none on a relay', async () => {
    const { out, opts } = await everyCall();
    expect(out.gate).toBe('PASS');
    const byLabel = types(opts);
    for (const l of WORKER_CALLS) expect(byLabel[l], l).toEqual(['loop-worker']);
    for (const l of CRITIC_CALLS) expect(byLabel[l], l).toEqual(['loop-critic']);
    const rest = Object.keys(byLabel).filter((l) => !WORKER_CALLS.includes(l) && !CRITIC_CALLS.includes(l));
    expect(rest).toEqual(expect.arrayContaining(['preflight:merge', 'ci:9.1 r1', 'test-edits:9.1 r1', 'probe:critic:9.1 r2', 'merger:9.1']));
    for (const l of rest) expect(byLabel[l], l).toEqual([undefined]);
  });

  it('model and effort still come from models: the defaults, and the project\'s own', async () => {
    const { opts } = await everyCall();
    expect(opts['worker:9.1 fix1'][0]).toMatchObject({ model: 'claude-sonnet-5-5', effort: 'high' });
    expect(opts['critic:9.1 r1'][0]).toMatchObject({ model: 'claude-fable-5-2', effort: 'high' });
    expect(opts['critic:9.1 r2 fallback'][0]).toMatchObject({ model: 'claude-opus-5-5', effort: 'high' });
    const own = await everyCall({ models: { worker: { model: 'w', effort: 'low' }, critic: { model: 'c', effort: 'low' } } });
    expect(own.opts['worker:9.1'][0]).toMatchObject({ model: 'w', effort: 'low', agentType: 'loop-worker' });
    expect(own.opts['integration:wave'][0]).toMatchObject({ model: 'c', effort: 'low', agentType: 'loop-critic' });
  });

  it('project.agentTypes false passes none, with the same calls; any other value keeps them', async () => {
    const on = await everyCall({ agentTypes: true });
    const off = await everyCall({ agentTypes: false });
    expect(off.calls.sort()).toEqual(on.calls.sort());
    for (const list of Object.values(off.opts)) for (const o of list) expect(Object.keys(o), o.label).not.toContain('agentType');
    expect(types(on.opts)['worker:9.1']).toEqual(['loop-worker']);
  });
});

// ---- A. an agent type the session does not know ----
describe('2.5.11 (A) an unknown agent type ends in an escalation that names it', () => {
  const throws = (message: string) => () => {
    throw new Error(message);
  };
  // The first is the runtime's own message (seen in Claude Code 2.1.355); the second allows for other quotes and case.
  const MESSAGES = [
    (t: string) => `agent({agentType}): agent type '${t}' not found. Available agents: general-purpose, rate-limit-helper`,
    (t: string) => `Agent type "${t}" not found.`,
  ];
  const WHAT = (t: string) => `agent type "${t}" is not known in this session`;

  it('a worker: the task is parked with the type, the original message and what to do, and nothing runs in its place', async () => {
    for (const message of MESSAGES.map((m) => m('loop-worker'))) {
      const { out, calls } = await runWave({ ...happy(), 'worker:9.1': throws(message) });
      expect(calls.filter((c) => !c.startsWith('preflight:')), message).toEqual(['worker:9.1']);
      expect(out.state).toEqual({ '9.1': 'parked' });
      expect(out.gate).toBe('FAIL');
      expect(out.failCause).toBe('other');
      expect(out.escalations).toHaveLength(1);
      expect(out.escalations[0]).toMatchObject({ task: '9.1', what: WHAT('loop-worker'), cause: 'other' });
      expect(out.escalations[0].question).toContain(message);
      expect(out.escalations[0].question).toMatch(/start a new session in \/tmp\/sim/i);
      expect(out.escalations[0].question).toContain('project.agentTypes');
    }
  });

  it('a critic, first call or fallback: the same, with no other critic call after it', async () => {
    const first = await runWave({ ...happy(), 'critic:9.1 r1': throws(MESSAGES[0]('loop-critic')) });
    expect(first.calls.filter((c) => /^(critic|probe|merger):/.test(c))).toEqual(['critic:9.1 r1']);
    expect(first.out.escalations.map((e: Json) => e.what)).toEqual([WHAT('loop-critic')]);
    expect(first.out.models.critic.swappedFrom).toBeUndefined();
    const fallback = await runWave({ ...happy(), 'critic:9.1 r1': null, 'probe:critic:9.1 r1': probeOk, 'critic:9.1 r1 fallback': throws(MESSAGES[0]('loop-critic')) });
    expect(fallback.calls.filter((c) => c.startsWith('merger:'))).toEqual([]);
    expect(fallback.out.escalations.map((e: Json) => e.what)).toEqual([WHAT('loop-critic')]);
  });

  it('the tail\'s worker: the tail is parked and the wave still returns its result', async () => {
    const { out } = await runWave({ ...happy(), 'worker:9.T': throws(MESSAGES[0]('loop-worker')), 'integration:wave': reviewed }, { tail: task('9.T') });
    expect(out.state).toEqual({ '9.1': 'merged', '9.T': 'parked' });
    expect(out.gate).toBe('FAIL');
    expect(out.escalations).toMatchObject([{ task: '9.T', what: WHAT('loop-worker') }]);
  });

  it('the integration review: an escalation, whatever integrationGate says', async () => {
    const { out } = await runWave({ ...happy(), 'integration:wave': throws(MESSAGES[0]('loop-critic')) });
    expect(out.integration).toMatchObject({ ran: false });
    expect(out.escalations).toMatchObject([{ task: 'integration', what: WHAT('loop-critic'), cause: 'other' }]);
    expect(out.gate).toBe('FAIL');
  });

  it('control: the same runs with no error raise no escalation', async () => {
    const { out } = await runWave({ ...happy(), 'worker:9.T': opened('9.T', 8), 'ci:9.T r1': green, 'critic:9.T r1': criticMerge, 'merger:9.T': mergeRan(), 'integration:wave': reviewed }, { tail: task('9.T') });
    expect(out.escalations).toEqual([]);
    expect(out.gate).toBe('PASS');
  });

  it('control: another error keeps its own handling, also when it says "not found" or names the type', async () => {
    for (const message of ['socket closed', 'model claude-x not found', 'loop-worker stopped without a structured result', "agent type 'other-agent' not found. Available agents: loop-worker", "agent type 'loop-worker' is not available: overloaded"]) {
      const { out } = await runWave({ ...happy(), 'worker:9.1': throws(message) });
      expect(out.escalations.map((e: Json) => e.what), message).toEqual(['task chain threw']);
    }
    const limit = await runWave({ ...happy(), 'critic:9.1 r1': throws('usage limit reached'), 'critic:9.1 r1 fallback': criticMerge });
    expect(limit.out.models.critic).toMatchObject({ reason: 'usage_limit' });
    // The fallback call after a usage limit has the same label, so the first call throws and the second answers.
    let asked = 0;
    const once = () => (asked++ === 0 ? throws("usage limit reached: agent type 'loop-critic' is unavailable")() : criticMerge);
    const named = await runWave({ ...happy(), 'critic:9.1 r1': once });
    expect(asked).toBe(2);
    expect(named.out.escalations).toEqual([]);
    expect(named.out.models.critic).toMatchObject({ reason: 'usage_limit' });
  });

  it('control: with project.agentTypes false no error is read as an unknown type', async () => {
    const { out } = await runWave({ ...happy(), 'worker:9.1': throws(MESSAGES[0]('loop-worker')) }, { project: { agentTypes: false } });
    expect(out.escalations.map((e: Json) => e.what)).toEqual(['task chain threw']);
  });
});

// ---- A. what the prompts say about outside help ----
describe('2.5.11 (A) the worker settles an external fact itself', () => {
  it('every worker prompt says so and none offers a subagent (loop-worker has no Agent tool)', async () => {
    const { prompts } = await runWave({
      'worker:9.1': opened('9.1', 7, { checkExitCode: -1 }),
      'worker:9.1 finish1': opened('9.1', 7),
      'ci:9.1 r1': green,
      'critic:9.1 r1': criticFix,
      'worker:9.1 fix1': opened('9.1', 7),
      'ci:9.1 r2': green,
      'critic:9.1 r2': criticMerge,
      'merger:9.1': mergeRan(),
    });
    for (const l of ['worker:9.1', 'worker:9.1 finish1', 'worker:9.1 fix1']) {
      expect(prompts[l][0], l).toContain('Settle an external fact yourself with WebFetch or WebSearch before you decide.');
      expect(prompts[l][0], l).not.toMatch(/subagent/i);
    }
  });
});

// ---- B. positive controls ----
describe('2.5.11 (B) workers are told about positive controls in the critic\'s own words', () => {
  const SENTENCE = 'Every test that asserts a rejection, refusal, quarantine or error also has a positive control in the same file: the same function, called the same way, accepting the unaltered valid input.';
  const count = (text: string) => text.split(SENTENCE).length - 1;
  const agentFile = (name: string) => readFileSync(join(root, 'claude', 'agents', `${name}.md`), 'utf8');

  it('the worker, finish, fix, reopen and resume prompts carry the sentence of checklist item 1, once', async () => {
    const { prompts } = await runWave(
      {
        'worker:9.1': opened('9.1', 7, { checkExitCode: -1 }),
        'worker:9.1 finish1': opened('9.1', 7),
        'ci:9.1 r1': green,
        'critic:9.1 r1': criticFix,
        'worker:9.1 fix1': opened('9.1', 7),
        'ci:9.1 r2': green,
        'critic:9.1 r2': criticMerge,
        'merger:9.1': mergeRan({ outcome: 'reverted', exit: 3 }),
        'worker:9.1 reopen': opened('9.1', 8),
        'ci:9.1 reopen': green,
        'critic:9.1 reopen': criticMerge,
        'merger:9.1 reopen': mergeRan(),
        'worker:9.2 resume': opened('9.2', 9),
        'ci:9.2 r1': green,
        'critic:9.2 r1': criticMerge,
        'merger:9.2': mergeRan(),
      },
      { tasks: [task('9.1'), task('9.2', { resume: { prNumber: 9, items: ['go on'], notes: '' } })] },
    );
    expect(prompts['critic:9.1 r1'][0]).toMatch(/^1\. .*/m);
    expect(/^1\. .*$/m.exec(prompts['critic:9.1 r1'][0])![0]).toContain(SENTENCE);
    for (const l of ['worker:9.1', 'worker:9.1 finish1', 'worker:9.1 fix1', 'worker:9.1 reopen', 'worker:9.2 resume']) {
      expect(count(prompts[l][0]), l).toBe(1);
      expect(prompts[l][0], l).toMatch(/^Positive controls: .*checklist item 1/m);
    }
    // The control: a prompt that writes no test does not carry it.
    expect(count(prompts['ci:9.1 r1'][0])).toBe(0);
  });

  it('producer.md and critic.md have the same sentence', () => {
    expect(count(agentFile('producer'))).toBe(1);
    expect(count(agentFile('critic'))).toBe(1);
  });

  it('the workflow writes it once: the critic\'s item and the worker\'s rule share it', () => {
    expect(count(source)).toBe(1);
  });
});

// ---- C1. the forms of the Test edits section ----
describe('2.5.11 (C1) every text that names the Test edits section says which forms count', () => {
  const FORMS = 'a line `Test edits:`, a heading `## Test edits` or a bold `**Test edits:**`';
  const edited = { testFirstCommit: 'abc1234', files: [], assertionsRemoved: 0, assertionsChanged: 1, bodySection: false, note: null };

  it('the worker prompt, the critic\'s report, the gate item and producer.md', async () => {
    const { prompts, out } = await runWave({
      ...happy('9.1'),
      'test-edits:9.1 r1': ran(edited),
      'worker:9.1 paperwork1': opened('9.1', 7),
      'test-edits:9.1 r1 paperwork': ran(edited),
      'ci:9.1 r1 paperwork': green,
      'worker:9.1 fix1': opened('9.1', 7),
      'ci:9.1 r2': green,
      'critic:9.1 r2': criticMerge,
    });
    expect(prompts['worker:9.1'][0]).toContain(FORMS);
    expect(prompts['critic:9.1 r1'][0]).toContain(`bodySection is true when the PR body has a Test edits section: ${FORMS}`);
    expect(out.tasks['9.1'].rounds[0].fixItems[0].provedBy).toContain(`the PR body has no Test edits section (${FORMS})`);
    expect(readFileSync(join(root, 'claude', 'agents', 'producer.md'), 'utf8')).toContain(FORMS);
  });

  it('no text still says that only a line starting with it counts', () => {
    const texts = ['claude/workflows/wave-loop.js', 'claude/lib/testedits.js', 'claude/agents/producer.md', 'claude/agents/critic.md', 'docs/OPERATING.md'].map((f) => readFileSync(join(root, f), 'utf8'));
    for (const text of texts) {
      expect(text).not.toMatch(/line\s+(?:that\s+)?start(?:s|ing)\s+with\s+[`"]?Test edits/i);
      expect(text).toMatch(/Test edits/);
    }
  });
});

// ---- C2. the paperwork step ----
describe('2.5.11 (C2) a missing Test edits section goes back to the worker before the critic, without a fix round', () => {
  const report = (over: Json = {}) => ran({ testFirstCommit: 'abc1234', files: [], assertionsRemoved: 0, assertionsChanged: 0, bodySection: false, note: null, ...over });
  const CHANGED = { files: [{ path: 'tests/a.test.ts', removed: [], changed: [{ before: 'expect(x).toBe(3)', after: 'expect(x).toBeGreaterThan(0)' }] }], assertionsChanged: 1 };
  const missing = report(CHANGED);
  const justified = report({ ...CHANGED, bodySection: true });
  const ciRed = ran({ state: 'red', failing: ['check'], logTail: 'boom', polls: 1, elapsedMs: 1 });
  const pending = ran({ state: 'pending', failing: [], logTail: '', polls: 5, elapsedMs: 110_000 });
  const GATE_ITEM = 'restore the assertion or justify it under Test edits:';
  // Round 1 finds the missing section, the paperwork worker adds it, and CI is green for the new head.
  const paperwork = (over: Record<string, Answer> = {}): Record<string, Answer> => ({
    ...happy('9.1'),
    'test-edits:9.1 r1': missing,
    'worker:9.1 paperwork1': opened('9.1', 7),
    'test-edits:9.1 r1 paperwork': justified,
    'ci:9.1 r1 paperwork': green,
    ...over,
  });
  const of = (calls: string[], ...prefixes: string[]) => calls.filter((c) => prefixes.some((x) => c.startsWith(x)));

  it('the worker adds the section, the report runs again, the critic sees that one, and round 1 merges', async () => {
    const { out, calls, prompts, opts } = await runWave(paperwork());
    expect(of(calls, 'worker:', 'test-edits:', 'critic:', 'merger:')).toEqual(['worker:9.1', 'test-edits:9.1 r1', 'worker:9.1 paperwork1', 'test-edits:9.1 r1 paperwork', 'critic:9.1 r1', 'merger:9.1']);
    expect(prompts['critic:9.1 r1'][0]).toContain('"bodySection":true');
    const rounds = out.tasks['9.1'].rounds;
    expect(rounds).toHaveLength(1);
    expect(rounds[0]).toMatchObject({ round: 1, verdict: 'MERGE', ci: 'green', paperwork: true, fixItems: [], testEdits: { assertionsChanged: 1, bodySection: true } });
    expect(out.gate).toBe('PASS');
    // It is a worker call like the others: same type, model and effort.
    const { agentType, model, effort, phase } = opts['worker:9.1 paperwork1'][0];
    const first = opts['worker:9.1'][0];
    expect({ agentType, model, effort, phase }).toEqual({ agentType: 'loop-worker', model: first.model, effort: first.effort, phase: first.phase });
  });

  it('the prompt carries the report and asks for the section or the restored assertion, and for nothing else', async () => {
    const { prompts } = await runWave(paperwork());
    const p = prompts['worker:9.1 paperwork1'][0];
    expect(p).toContain('#7');
    expect(p).toContain('/tmp/sim-wt/9.1');
    expect(p).toContain('"before":"expect(x).toBe(3)"');
    expect(p).toContain('a line `Test edits:`, a heading `## Test edits` or a bold `**Test edits:**`');
    expect(p).toMatch(/gh pr edit 7 --body-file/);
    expect(p).toMatch(/restore the assertion/i);
    expect(p).toMatch(/nothing else/i);
    expect(p).toMatch(/keep the rest of (?:it|the body) as it is/i);
    // No full check, no sync with the default branch: CI runs on the head after this step.
    expect(p).not.toContain('npm run check');
    expect(p).not.toContain('Sync before pushing');
    // The control: the fix prompt has both.
    const fixed = await runWave({ ...happy('9.1'), 'critic:9.1 r1': criticFix, 'worker:9.1 fix1': opened('9.1', 7), 'ci:9.1 r2': green, 'critic:9.1 r2': criticMerge });
    expect(fixed.prompts['worker:9.1 fix1'][0]).toContain('npm run check');
    expect(fixed.prompts['worker:9.1 fix1'][0]).toContain('Sync before pushing');
  });

  it('a restored assertion (counts back at zero, no section) passes too', async () => {
    const { out, calls } = await runWave(paperwork({ 'test-edits:9.1 r1 paperwork': report() }));
    expect(of(calls, 'worker:')).toEqual(['worker:9.1', 'worker:9.1 paperwork1']);
    expect(out.tasks['9.1'].rounds[0]).toMatchObject({ verdict: 'MERGE', paperwork: true, testEdits: { assertionsChanged: 0, bodySection: false } });
    expect(out.gate).toBe('PASS');
  });

  it('when the section is still missing the gate applies as before; the next round has its own single step', async () => {
    const { out, calls } = await runWave(
      paperwork({
        'test-edits:9.1 r1 paperwork': missing,
        'worker:9.1 fix1': opened('9.1', 7),
        'ci:9.1 r2': green,
        'test-edits:9.1 r2': missing,
        'worker:9.1 paperwork2': opened('9.1', 7),
        'test-edits:9.1 r2 paperwork': justified,
        'ci:9.1 r2 paperwork': green,
        'critic:9.1 r2': criticMerge,
      }),
    );
    expect(of(calls, 'worker:', 'critic:')).toEqual(['worker:9.1', 'worker:9.1 paperwork1', 'critic:9.1 r1', 'worker:9.1 fix1', 'worker:9.1 paperwork2', 'critic:9.1 r2']);
    const rounds = out.tasks['9.1'].rounds;
    expect(rounds.map((r: Json) => [r.round, r.verdict, r.paperwork])).toEqual([[1, 'FIX', true], [2, 'MERGE', true]]);
    expect(rounds[0].fixItems.map((i: Json) => i.what)).toEqual([GATE_ITEM]);
    expect(out.gate).toBe('PASS');
  });

  describe('the CI result of the round is the one for the head after the step', () => {
    it('red before and green after: the round merges', async () => {
      const { out, calls } = await runWave(paperwork({ 'ci:9.1 r1': ciRed }));
      expect(calls.indexOf('ci:9.1 r1 paperwork')).toBeGreaterThan(calls.indexOf('worker:9.1 paperwork1'));
      expect(out.tasks['9.1'].rounds.map((r: Json) => [r.verdict, r.ci])).toEqual([['MERGE', 'green']]);
      expect(calls).not.toContain('worker:9.1 fix1');
    });

    it('green before and red after: the round is a FIX', async () => {
      const { out, prompts } = await runWave(paperwork({ 'ci:9.1 r1 paperwork': ciRed, 'worker:9.1 fix1': opened('9.1', 7), 'ci:9.1 r2': green, 'delta:9.1 r2': ran({ ciOnly: false }), 'test-edits:9.1 r2': justified, 'critic:9.1 r2': criticMerge }));
      expect(out.tasks['9.1'].rounds[0].ci).toBe('red');
      expect(prompts['worker:9.1 fix1'][0]).toContain('boom');
      expect(out.gate).toBe('PASS');
    });

    it('the wait for the old head starts no further chunk once the step begins (control: without a step it does)', async () => {
      const slow = (after: string[], seen: string[]) => async () => {
        while (!after.some((l) => seen.includes(l))) await new Promise((r) => setTimeout(r, 1));
        return pending;
      };
      const seen: string[] = [];
      const note = (label: string, v: unknown) => () => {
        seen.push(label);
        return v;
      };
      const stepped = await runWave(paperwork({ 'worker:9.1 paperwork1': note('paperwork', opened('9.1', 7)), 'ci:9.1 r1': slow(['paperwork'], seen), 'ci:9.1 r1 c2': green }));
      expect(of(stepped.calls, 'ci:')).toEqual(['ci:9.1 r1', 'ci:9.1 r1 paperwork']);
      expect(stepped.out.gate).toBe('PASS');

      const plain = await runWave({ ...happy('9.1'), 'ci:9.1 r1': pending, 'ci:9.1 r1 c2': green });
      expect(of(plain.calls, 'ci:')).toEqual(['ci:9.1 r1', 'ci:9.1 r1 c2']);
      expect(plain.out.gate).toBe('PASS');
    });

    it('a wait after the step that needs a second chunk keeps its own labels', async () => {
      const { calls, out } = await runWave(paperwork({ 'ci:9.1 r1 paperwork': pending, 'ci:9.1 r1 paperwork c2': green }));
      expect(of(calls, 'ci:')).toEqual(['ci:9.1 r1', 'ci:9.1 r1 paperwork', 'ci:9.1 r1 paperwork c2']);
      expect(out.tasks['9.1'].rounds[0]).toMatchObject({ ci: 'green', paperwork: true });
    });
  });

  describe('no step, and no paperwork key on the round', () => {
    const none = (r: Awaited<ReturnType<typeof runWave>>, what: string) => {
      expect(r.calls.filter((c) => /paperwork/.test(c)), what).toEqual([]);
      for (const round of r.out.tasks['9.1'].rounds) expect(round, what).not.toHaveProperty('paperwork');
    };

    it('when no assertion changed, when the section is there and when the report is unavailable', async () => {
      for (const [what, answer] of Object.entries({ zero: report(), section: justified, blocked: { status: 'blocked', exitCode: null, stdout: '', note: 'denied' }, nothing: null })) {
        const r = await runWave({ ...happy('9.1'), 'test-edits:9.1 r1': answer });
        none(r, what);
        expect(r.out.gate, what).toBe('PASS');
      }
    });

    it('on a round that reuses the MERGE of the one before, though its report still blocks', async () => {
      const r = await runWave({
        ...happy('9.1'),
        'ci:9.1 r1': ciRed,
        'test-edits:9.1 r1': justified,
        'worker:9.1 fix1': opened('9.1', 7),
        'ci:9.1 r2': green,
        'delta:9.1 r2': ran({ ciOnly: true, since: SHA, head: 'cd'.repeat(20), reason: 'formatting', commits: 1, files: [] }),
        // Answers for a step that must not run.
        'test-edits:9.1 r2': missing,
        'worker:9.1 paperwork2': opened('9.1', 7),
      });
      none(r, 'reused');
      expect(r.out.tasks['9.1'].rounds[1]).toMatchObject({ criticSkipped: 'ci-only', verdict: 'MERGE' });
    });

    it('in the fast lane: the critic reviews the task and the gate applies, as before', async () => {
      const facts = { status: 'ran', changedFiles: ['docs/notes/a.md'], addedText: 'x', decisions: ['D1 | keep the wording | the default | yes'], assumptions: [], testCountBeforeOut: '40\n', testCountAfterOut: '41\n' };
      const r = await runWave(
        { ...happy('9.1'), 'facts:9.1 r1': facts, 'test-edits:9.1 r1': missing, 'worker:9.1 fix1': opened('9.1', 7), 'ci:9.1 r2': green, 'test-edits:9.1 r2': justified, 'critic:9.1 r2': criticMerge },
        { project: { fastLane: { enabled: true, maxPerWave: 3, testCountCommand: 'npm run -s test-count' } }, tasks: [task('9.1', { lane: 'fast', owns: 'docs/notes/' })] },
      );
      none(r, 'fast lane');
      expect(r.out.tasks['9.1'].rounds[0].fixItems.map((i: Json) => i.what)).toEqual([GATE_ITEM]);
    });
  });

  it('a second report that is not available does not clear the first one: the critic reads the test diff and the gate still holds', async () => {
    const next = { 'worker:9.1 fix1': opened('9.1', 7), 'ci:9.1 r2': green, 'test-edits:9.1 r2': justified, 'critic:9.1 r2': criticMerge };
    for (const [what, answer] of Object.entries({ nothing: null, blocked: { status: 'blocked', exitCode: null, stdout: '', note: 'denied' } })) {
      const { out, prompts, logs } = await runWave(paperwork({ ...next, 'test-edits:9.1 r1 paperwork': answer }));
      expect(prompts['critic:9.1 r1'][0], what).toMatch(/run git diff over the test files yourself/);
      const rounds = out.tasks['9.1'].rounds;
      expect(rounds.map((r: Json) => r.verdict), what).toEqual(['FIX', 'MERGE']);
      expect(rounds[0], what).toMatchObject({ testEdits: 'unavailable', paperwork: true });
      expect(rounds[0].fixItems.map((i: Json) => i.what), what).toEqual([GATE_ITEM]);
      // The fix worker may have added the section already, so the item says which report it rests on.
      expect(rounds[0].fixItems[0].provedBy, what).toContain('before the paperwork step');
      expect(logs.some((l) => /the report before the paperwork step still counts/.test(l)), what).toBe(true);
      expect(out.gate, what).toBe('PASS');
    }
    // The controls: a second report that is there decides alone, and its item does not name the earlier one.
    const cleared = await runWave(paperwork());
    expect(cleared.out.tasks['9.1'].rounds.map((r: Json) => r.verdict)).toEqual(['MERGE']);
    const still = await runWave(paperwork({ ...next, 'test-edits:9.1 r1 paperwork': missing }));
    expect(still.out.tasks['9.1'].rounds[0].fixItems[0].provedBy).not.toContain('before the paperwork step');
  });

  it('a worker that is blocked or returns nothing does not park the task: the round goes on to the gate', async () => {
    const blocked = opened('9.1', 7, { status: 'blocked', questions: ['which spec section?'] });
    for (const [what, over] of Object.entries({ blocked: { 'worker:9.1 paperwork1': blocked }, nothing: { 'worker:9.1 paperwork1': null, 'probe:worker:9.1 paperwork1': probeOk } })) {
      const { out, calls, logs } = await runWave(paperwork({ ...over, 'test-edits:9.1 r1 paperwork': missing, 'worker:9.1 fix1': opened('9.1', 7), 'ci:9.1 r2': green, 'test-edits:9.1 r2': justified, 'critic:9.1 r2': criticMerge }));
      expect(calls, what).toContain('critic:9.1 r1');
      expect(out.tasks['9.1'].rounds.map((r: Json) => r.verdict), what).toEqual(['FIX', 'MERGE']);
      expect(out.escalations, what).toEqual([]);
      expect(logs.some((l) => /paperwork/.test(l) && (what === 'blocked' ? /which spec section/ : /returned nothing/).test(l)), what).toBe(true);
    }
  });

  it('the reopen round has the step too', async () => {
    const { out, calls } = await runWave({
      ...happy('9.1'),
      'merger:9.1': mergeRan({ outcome: 'reverted', exit: 3 }),
      'worker:9.1 reopen': opened('9.1', 8),
      'ci:9.1 reopen': green,
      'test-edits:9.1 reopen': missing,
      'worker:9.1 paperwork reopen': opened('9.1', 8),
      'test-edits:9.1 reopen paperwork': justified,
      'ci:9.1 reopen paperwork': green,
      'critic:9.1 reopen': criticMerge,
      'merger:9.1 reopen': mergeRan(),
    });
    expect(of(calls, 'worker:')).toEqual(['worker:9.1', 'worker:9.1 reopen', 'worker:9.1 paperwork reopen']);
    expect(out.tasks['9.1'].rounds.map((r: Json) => [r.round, r.paperwork])).toEqual([[1, undefined], ['reopen', true]]);
    expect(out.gate).toBe('PASS');
  });
});

// ---- docs/OPERATING.md ----
describe('2.5.11 docs/OPERATING.md', () => {
  const doc = readFileSync(join(root, 'docs', 'OPERATING.md'), 'utf8');
  const flat = (text: string) => text.replace(/\s+/g, ' ');

  it('has a 2.5.11 section on the roles, the guard, the controls and the paperwork step', () => {
    const start = doc.indexOf('### Real roles, positive controls and paperwork (2.5.11)');
    expect(start).toBeGreaterThan(doc.indexOf('### Assumptions before the merge and across waves (2.5.10)'));
    const section = flat(doc.slice(start, doc.indexOf('\n### ', start + 5)));
    for (const part of ['`loop-worker`', '`loop-critic`', '`project.agentTypes: false`', 'agent type "loop-worker" is not known in this session', 'start a new session in', 'scripts/critic-bash.js']) expect(section).toContain(part);
    // What the guard is not, and when it does not run at all.
    expect(section).toMatch(/guard against mistakes, not a sandbox/);
    for (const part of ['`node -e`', '`python3 -c`', 'trust dialog']) expect(section).toContain(part);
    expect(section).toMatch(/positive control/i);
    for (const part of ['worker:<id> paperwork<round>', '`paperwork: true`', 'no fix round', 'first-pass MERGE']) expect(section).toContain(part);
  });

  it('the config table has agentTypes, the cause table the unknown type, and the file list the new files', () => {
    expect(doc).toMatch(/^\| `agentTypes` \| .*2\.5\.11.*`false`/m);
    expect(doc).toMatch(/^\| `other` \| .*agent type the session does not know \(2\.5\.11\)/m);
    expect(flat(doc.slice(doc.indexOf('## What is here')))).toMatch(/loop-worker and loop-critic.*`scripts\/critic-bash\.js`/);
  });
});

// ---- the version ----
describe('2.5.11 the loop version', () => {
  it('package.json, wave-loop, chain-loop and the wave result agree', async () => {
    expect(LOOP_VERSION).toBe('2.5.11');
    expect(source).toContain("const LOOP_VERSION = '2.5.11'");
    expect(readFileSync(join(root, 'claude', 'workflows', 'chain-loop.js'), 'utf8')).toContain("const LOOP_VERSION = '2.5.11'");
    const { out } = await runWave(happy('9.1'));
    expect(out.loopVersion).toBe('2.5.11');
  });
});
