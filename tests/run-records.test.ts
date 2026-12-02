import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const run = promisify(execFile);
const script = join(import.meta.dirname, '..', 'scripts', 'run-records.py');
const scratch = mkdtempSync(join(tmpdir(), 'run-records-'));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const projects = join(scratch, 'projects');
const proj = join(projects, '-Users-x-dev-demo');
const sess = join(proj, 'sess1');
const FINISHED = 'wf_1234abcd-0ab';
const UNFINISHED = 'wf_5678abcd-0cd';
const RESEARCH = 'wf_9999abcd-0ef';
const TOKEN = `ghp_${'A'.repeat(36)}`;

const jsonl = (rows: unknown[]) => rows.map((r) => JSON.stringify(r)).join('\n') + '\n';
const lines = (path: string) => readFileSync(path, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
const usage = (input: number, write: number, read: number, output: number) => ({
  input_tokens: input, cache_creation_input_tokens: write, cache_read_input_tokens: read, output_tokens: output,
});

function writeRun(id: string, agents: Record<string, { label: string; records: unknown[] }>, runFile?: unknown) {
  const dir = join(sess, 'subagents', 'workflows', id);
  mkdirSync(dir, { recursive: true });
  const journal: unknown[] = [{ type: 'launched' }];
  for (const [aid, a] of Object.entries(agents)) {
    journal.push({ type: 'started', agentId: aid, label: a.label, phase: 'Build' });
    writeFileSync(join(dir, `agent-${aid}.jsonl`), jsonl(a.records));
    writeFileSync(join(dir, `agent-${aid}.meta.json`), JSON.stringify({ agentType: 'workflow-subagent', workflowPhase: 'Build' }));
    journal.push({ type: 'result', agentId: aid, result: { status: 'ran' } });
  }
  writeFileSync(join(dir, 'journal.jsonl'), jsonl(journal));
  if (runFile) {
    mkdirSync(join(sess, 'workflows'), { recursive: true });
    writeFileSync(join(sess, 'workflows', `${id}.json`), JSON.stringify(runFile));
  }
}

async function records(args: string[]): Promise<string> {
  const { stdout } = await run('python3', ['-I', script, ...args]);
  return stdout;
}

beforeAll(() => {
  mkdirSync(sess, { recursive: true });
  // The orchestrating session: a human message before the run, one during it, a notification during it, two launches.
  writeFileSync(join(proj, 'sess1.jsonl'), jsonl([
    { type: 'user', timestamp: '2026-12-01T09:00:00.000Z', message: { role: 'user', content: 'run wave 1' } },
    { type: 'assistant', timestamp: '2026-12-01T09:59:00.000Z', message: { role: 'assistant', content: [
      { type: 'tool_use', id: 'toolu_1', name: 'Workflow', input: { name: 'wave-loop', args: { project: { name: 'Demo' }, wave: '1' } } }] } },
    { type: 'user', timestamp: '2026-12-01T09:59:01.000Z', message: { role: 'user', content: [
      { type: 'tool_result', tool_use_id: 'toolu_1', content: `Workflow launched. Run id: ${FINISHED}` }] } },
    { type: 'assistant', timestamp: '2026-12-01T09:59:30.000Z', message: { role: 'assistant', content: [
      { type: 'tool_use', id: 'toolu_2', name: 'Workflow', input: { scriptPath: '/x/wave-loop.js', args: { project: { name: 'Demo' }, wave: '2' } } }] } },
    { type: 'user', timestamp: '2026-12-01T09:59:31.000Z', message: { role: 'user', content: [
      { type: 'tool_result', tool_use_id: 'toolu_2', content: [{ type: 'text', text: `launched ${UNFINISHED}` }] }] } },
    { type: 'user', timestamp: '2026-12-01T10:00:30.000Z', message: { role: 'user', content: 'answer: use the second reading' } },
    { type: 'user', timestamp: '2026-12-01T10:00:40.000Z', message: { role: 'user', content: '<task-notification>done</task-notification>' } },
  ]));
  writeRun(FINISHED, {
    a1: { label: 'worker:1.1', records: [
      // One API response split over two records: its usage must count once.
      { type: 'assistant', timestamp: '2026-12-01T10:00:00.000Z', message: { id: 'm1', model: 'claude-sonnet-5-5', usage: usage(10, 1000, 5000, 200),
        content: [{ type: 'thinking', thinking: '' }] } },
      { type: 'assistant', timestamp: '2026-12-01T10:00:00.000Z', permissionDecision: { decision: 'accept', source: 'config' },
        message: { id: 'm1', model: 'claude-sonnet-5-5', usage: usage(10, 1000, 5000, 200),
          content: [{ type: 'tool_use', id: 'tu1', name: 'Bash', input: { command: `GH_TOKEN=${TOKEN} gh pr list` } }] } },
      { type: 'user', timestamp: '2026-12-01T10:00:02.500Z', message: { content: [{ type: 'tool_result', tool_use_id: 'tu1', is_error: true, content: 'boom' }] } },
      { type: 'assistant', timestamp: '2026-12-01T10:01:00.000Z', message: { id: 'm2', model: 'claude-sonnet-5-5', usage: usage(0, 0, 6000, 100),
        content: [{ type: 'text', text: 'PR opened' }] } },
    ] },
    a2: { label: 'critic:1.1 r1', records: [
      { type: 'assistant', timestamp: '2026-12-01T10:02:00.000Z', message: { id: 'm3', model: 'claude-unknown-9', usage: usage(5, 5, 5, 5),
        content: [{ type: 'text', text: 'MERGE' }] } },
    ] },
  }, { workflowName: 'wave-loop', status: 'completed', script: '// the workflow source', args: { project: { name: 'Demo' }, wave: '1' },
    result: { project: 'Demo', wave: '1', gate: 'PASS', loopVersion: '2.5.1' } });
  // Cut short: no run file, so the project comes from the session's launch of this run id.
  writeRun(UNFINISHED, { b1: { label: 'worker:2.1', records: [
    { type: 'assistant', timestamp: '2026-12-01T11:00:00.000Z', message: { id: 'm4', model: 'claude-haiku-5-5', usage: usage(1, 1, 1, 1), content: [] } },
  ] } });
  // Not a loop run.
  writeRun(RESEARCH, { c1: { label: 'research:topic', records: [] } });
});

describe('run-records extract', () => {
  let out: string;
  let first: Record<string, number>;
  beforeAll(async () => {
    out = join(scratch, 'out');
    first = JSON.parse(await records(['--out', out, '--projects', projects]));
  });

  it('takes loop runs only, finished and cut short', () => {
    expect(first).toMatchObject({ extracted: 2, unchanged: 0, notLoopRuns: 1 });
    expect(readdirSync(join(out, 'demo')).sort()).toEqual([FINISHED, UNFINISHED]);
  });

  it('counts a split API response once and prices it', () => {
    const [worker] = lines(join(out, 'demo', FINISHED, 'agents.jsonl')).filter((a) => a.role === 'worker');
    expect(worker).toMatchObject({ task: '1.1', round: null, calls: 2, usage: { fresh: 10, cacheWrite: 1000, cacheRead: 11000, output: 300 },
      peakContext: 6010, tools: { Bash: 1 }, toolErrors: 1, permission: { accept: 1 }, lastText: 'PR opened', phase: 'Build', seconds: 60 });
    // m1: 10*2 + 1000*4 + 5000*0.1 + 200*10 = 6520; m2: 6000*0.1 + 100*10 = 1600 (per million, 1-hour writes)
    expect(worker.cost.cache1h).toBeCloseTo(0.00812, 6);
    expect(worker.cost.cache5m).toBeCloseTo(0.00662, 6);
  });

  it('leaves the cost of an unpriced model null and reads the round from the label', () => {
    const [critic] = lines(join(out, 'demo', FINISHED, 'agents.jsonl')).filter((a) => a.role === 'critic');
    expect(critic).toMatchObject({ task: '1.1', round: 1, cost: null });
  });

  it('writes a redacted timeline with the time to each result', () => {
    const [call] = lines(join(out, 'demo', FINISHED, 'timeline.jsonl'));
    expect(call).toMatchObject({ tool: 'Bash', error: true, ms: 2500, resultChars: 4, label: 'worker:1.1' });
    expect(call.what).toContain('[REDACTED]');
    expect(readFileSync(join(out, 'demo', FINISHED, 'timeline.jsonl'), 'utf8')).not.toContain(TOKEN);
  });

  it('keeps the run file without the workflow source', () => {
    const r = JSON.parse(readFileSync(join(out, 'demo', FINISHED, 'run.json'), 'utf8'));
    expect(r.script).toBeUndefined();
    expect(r.scriptBytes).toBe('// the workflow source'.length);
    expect(r.scriptSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(r.result.gate).toBe('PASS');
  });

  it('counts human messages sent while the run was going, not notifications or earlier ones', () => {
    const m = JSON.parse(readFileSync(join(out, 'demo', FINISHED, 'manifest.json'), 'utf8'));
    expect(m).toMatchObject({ project: 'Demo', status: 'completed', wave: '1', gate: 'PASS', loopVersion: '2.5.1', agents: 2,
      toolCalls: 1, humanMessagesDuring: 1, start: '2026-12-01T10:00:00.000Z', end: '2026-12-01T10:02:00.000Z' });
    const cut = JSON.parse(readFileSync(join(out, 'demo', UNFINISHED, 'manifest.json'), 'utf8'));
    expect(cut).toMatchObject({ project: 'Demo', status: 'unfinished', agents: 1 });
  });

  it('keeps the session record: human messages and launches with their run ids', () => {
    const rows = lines(join(out, '_sessions', '-Users-x-dev-demo', 'sess1.jsonl'));
    expect(rows.filter((r) => r.kind === 'workflow').map((r) => [r.runId, r.wave])).toEqual([[FINISHED, '1'], [UNFINISHED, '2']]);
    expect(rows.filter((r) => r.kind === 'human').map((r) => r.text)).toEqual(['run wave 1', 'answer: use the second reading']);
    expect(rows.filter((r) => r.kind === 'notification')).toHaveLength(1);
  });

  it('skips runs whose sources did not change', async () => {
    expect(JSON.parse(await records(['--out', out, '--projects', projects]))).toMatchObject({ extracted: 0, unchanged: 2 });
  });

  it('takes every run with --all, filed under unknown when no project is known', async () => {
    const all = join(scratch, 'all');
    expect(JSON.parse(await records(['--out', all, '--projects', projects, '--all']))).toMatchObject({ extracted: 3, notLoopRuns: 0 });
    expect(readdirSync(join(all, 'unknown'))).toEqual([RESEARCH]);
  });

  it('summarises tokens and cost per role', async () => {
    const md = await records(['--summary', join(out, 'demo', FINISHED)]);
    expect(md).toContain('Human messages during the runs: 1.');
    expect(md).toMatch(/\| worker \| 1 \| 2 \| 10 \| 1,000 \| 11,000 \| 300 \| 1 \| 0\.01 \(0\.01\) \| 100\.0% \|/);
    expect(md).toContain('1 agent(s) used a model with no price in the table');
  });
});

describe('run-records usage', () => {
  it('exits 2 without --out or --summary', async () => {
    await expect(run('python3', ['-I', script])).rejects.toMatchObject({ code: 2 });
  });
});
