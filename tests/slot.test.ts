import { execFile, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';

const run = promisify(execFile);
const slot = join(import.meta.dirname, '..', 'scripts', 'slot.sh');

function env(dir: string, max: string) {
  return { ...process.env, SLOT_MAX: max, SLOT_DIR: join(dir, 'slots'), SLOT_POLL: '0.2' };
}

describe('slot.sh', { timeout: 120_000 }, () => {
  it('runs at most SLOT_MAX commands at once', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'slot-'));
    const log = join(dir, 'log');
    const script = `const fs=require('fs');fs.appendFileSync(${JSON.stringify(log)},'start '+Date.now()+'\\n');setTimeout(()=>fs.appendFileSync(${JSON.stringify(log)},'end '+Date.now()+'\\n'),300)`;
    await Promise.all([0, 1, 2, 3].map(() => run(slot, ['node', '-e', script], { env: env(dir, '2') })));
    const events = readFileSync(log, 'utf8')
      .trim()
      .split('\n')
      .map((l) => l.split(' '))
      .map(([kind, t]) => ({ kind, t: Number(t) }))
      .sort((a, b) => a.t - b.t || (a.kind === 'end' ? -1 : 1));
    expect(events).toHaveLength(8);
    let now = 0;
    let max = 0;
    for (const e of events) {
      now += e.kind === 'start' ? 1 : -1;
      max = Math.max(max, now);
    }
    expect(max).toBe(2);
  });

  it('reclaims a slot whose holder is dead, and never one whose holder is alive', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'slot-'));
    const dead = spawnSync('sh', ['-c', 'echo $$']).stdout.toString().trim();
    mkdirSync(join(dir, 'slots', '0'), { recursive: true });
    writeFileSync(join(dir, 'slots', '0', 'pid'), `${dead}\n`);
    const { stdout } = await run(slot, ['echo', 'ok'], { env: env(dir, '1') });
    expect(stdout.trim()).toBe('ok');

    mkdirSync(join(dir, 'slots', '0'), { recursive: true });
    writeFileSync(join(dir, 'slots', '0', 'pid'), `${process.pid}\n`);
    const waiter = run(slot, ['echo', 'late'], { env: env(dir, '1') });
    await new Promise((r) => setTimeout(r, 1000));
    expect(existsSync(join(dir, 'slots', '0', 'pid'))).toBe(true);
    rmSync(join(dir, 'slots', '0'), { recursive: true, force: true });
    expect((await waiter).stdout.trim()).toBe('late');
  });

  // Starts a waiter with a `cat` on PATH that counts its calls, and runs `after` once, right after call `nth`. The tests wait
  // for reads of the slot, not for a time: on a loaded machine a process can take over a second to start.
  function watchedWaiter(dir: string, after = ':', nth = 1) {
    const reads = join(dir, 'reads');
    mkdirSync(join(dir, 'bin'));
    const isNth = `[ "$(wc -l < '${reads}')" -eq ${nth} ]`;
    writeFileSync(join(dir, 'bin', 'cat'), `#!/bin/sh\n/bin/cat "$@"\necho x >> '${reads}'\nif ${isNth}; then ${after}; fi\n`, { mode: 0o755 });
    const e = env(dir, '1');
    let done = false;
    const started = run(slot, ['echo', 'late'], { env: { ...e, PATH: `${join(dir, 'bin')}:${process.env.PATH}` } });
    const result = started.finally(() => {
      done = true;
    });
    const count = () => (existsSync(reads) ? readFileSync(reads, 'utf8').trim().split('\n').length : 0);
    const readsOrDone = async (n: number) => {
      while (!done && count() < n) await new Promise((r) => setTimeout(r, 50));
      return done;
    };
    return { child: started.child, result, readsOrDone };
  }

  function deadHolder(dir: string) {
    const dead = spawnSync('sh', ['-c', 'echo $$']).stdout.toString().trim();
    mkdirSync(join(dir, 'slots', '0'), { recursive: true });
    writeFileSync(join(dir, 'slots', '0', 'pid'), `${dead}\n`);
    return { dead, pidFile: join(dir, 'slots', '0', 'pid') };
  }

  // The race: a waiter reads a holder's pid, the holder ends, another waiter takes the slot, and only then does the first
  // waiter look whether the pid is alive. Handing the slot over right after the first read forces it.
  it('leaves a slot alone that was taken again after its dead holder was read', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'slot-'));
    const { pidFile } = deadHolder(dir);
    const waiter = watchedWaiter(dir, `echo ${process.pid} > '${pidFile}'`);
    expect(await waiter.readsOrDone(5)).toBe(false);
    expect(readFileSync(pidFile, 'utf8').trim()).toBe(String(process.pid));
    rmSync(join(dir, 'slots', '0'), { recursive: true, force: true });
    expect((await waiter.result).stdout.trim()).toBe('late');
  });

  it('does not reclaim a slot while another waiter does, and a guard left behind does not block it for good', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'slot-'));
    const { dead, pidFile } = deadHolder(dir);
    const guard = join(dir, 'slots', '0.reclaim');
    mkdirSync(guard);
    const waiter = watchedWaiter(dir);
    expect(await waiter.readsOrDone(4)).toBe(false);
    expect(readFileSync(pidFile, 'utf8').trim()).toBe(dead);
    const hourAgo = Date.now() / 1000 - 3600;
    utimesSync(guard, hourAgo, hourAgo);
    expect((await waiter.result).stdout.trim()).toBe('late');
    expect(existsSync(guard)).toBe(false);
  });

  it('a waiter that is stopped during a reclaim removes its guard', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'slot-'));
    const { dead, pidFile } = deadHolder(dir);
    const guard = join(dir, 'slots', '0.reclaim');
    const go = join(dir, 'go');
    // The second read is the one inside the guard: hold it there until the signal is sent.
    const waiter = watchedWaiter(dir, `while [ ! -e '${go}' ]; do sleep 0.05; done`, 2);
    const stopped = expect(waiter.result).rejects.toMatchObject({ code: 143 });
    expect(await waiter.readsOrDone(2)).toBe(false);
    expect(existsSync(guard)).toBe(true);
    waiter.child.kill('SIGTERM');
    writeFileSync(go, '');
    await stopped;
    expect(existsSync(guard)).toBe(false);
    expect(readFileSync(pidFile, 'utf8').trim()).toBe(dead);
    const { stdout } = await run(slot, ['echo', 'ok'], { env: env(dir, '1') });
    expect(stdout.trim()).toBe('ok');
  });

  it('passes the exit code through and frees the slot', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'slot-'));
    await expect(run(slot, ['sh', '-c', 'exit 3'], { env: env(dir, '1') })).rejects.toMatchObject({ code: 3 });
    const { stdout } = await run(slot, ['echo', 'ok'], { env: env(dir, '1') });
    expect(stdout.trim()).toBe('ok');
  });
});
