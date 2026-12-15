// ADR-0050: schedule pre-checks. The sweep, the result handling and the fail-open rule are mostly
// SQL (the schedule lock, the one-open-pre-check index, the machine's seq dedupe), so this runs
// against a test database. Needs `pnpm db:up`.
import { randomBytes } from 'node:crypto';
import {
  DAEMON_FEATURE_PRECHECK_JOB,
  PrecheckJobPayloadSchema,
  type AccountScope,
  type PrecheckResultPayload,
} from '@conductor/shared';
import { describe, expect, it } from 'vitest';
import { InMemoryBoardBus } from '../src/contracts.js';
import type { SchedulePrecheckRow, TicketRow, TicketScheduleRow } from '../src/db/types.js';
import { withTransaction } from '../src/db/index.js';
import {
  decidePrecheck,
  expirePrechecks,
  findingsHash,
  handlePrecheckResult,
  onPrecheckAck,
} from '../src/schedules/precheck.js';
import { runBody } from '../src/schedules/fire.js';
import { sweepSchedulesOnce } from '../src/schedules/sweep.js';
import {
  createSchedule,
  getSchedule,
  runScheduleNow,
  updateSchedule,
  type ScheduleDeps,
} from '../src/schedules/store.js';
import { copyLocalWorkflows, useTestDatabase } from './db.js';

const db = useTestDatabase();
const LOCAL = { mode: 'local' } as const;

async function account(): Promise<AccountScope> {
  const r = await db.pool.query<{ id: string }>(
    'INSERT INTO account (name) VALUES ($1) RETURNING id',
    [`acct-${randomBytes(4).toString('hex')}`],
  );
  await copyLocalWorkflows(db.pool, r.rows[0]!.id);
  return { account_id: r.rows[0]!.id } as AccountScope;
}

/** An online machine; `features` default to one that runs pre-checks. */
async function machine(
  scope: AccountScope,
  features: string[] = [DAEMON_FEATURE_PRECHECK_JOB],
): Promise<string> {
  const id = `pc-m-${randomBytes(4).toString('hex')}`;
  await db.pool.query(
    'INSERT INTO machine (id, account_id, name, hostname, os, arch, cpu_total, mem_total_mb, ' +
      'disk_free_mb, budget_cpu, budget_mem_mb, max_sessions, max_concurrent_builds, status, ' +
      'features) ' +
      "VALUES ($1, $2, $1, $1, 'darwin', 'arm64', 8, 16000, 100000, 4, 8000, 2, 1, 'online', $3)",
    [id, scope.account_id, features],
  );
  return id;
}

const deps = (now: Date): ScheduleDeps => ({
  db: db.pool,
  boardBus: new InMemoryBoardBus(),
  auth: LOCAL,
  now: () => now,
});

const T0 = new Date('2026-11-03T08:00:00Z'); // a Tuesday; the schedule runs weekdays 09:00 UTC
const RUN1 = new Date('2026-11-03T09:00:00Z');
const RUN2 = new Date('2026-11-04T09:00:00Z');
const RUN3 = new Date('2026-11-05T09:00:00Z');
const after = (d: Date, sec = 20) => new Date(d.getTime() + sec * 1000);

const PRECHECK = { cmd: 'scripts/pr-comment-sweep.sh', timeout: '30s', dedupe: true };

async function schedule(scope: AccountScope, over: Record<string, unknown> = {}) {
  const res = await createSchedule(
    deps(T0),
    scope,
    {
      name: `PR comments ${randomBytes(3).toString('hex')}`,
      cron: '0 9 * * 1-5',
      timezone: 'UTC',
      title: 'Answer PR comments',
      body: 'Answer every unresolved review comment below.',
      repo: 'github.com/acme/app',
      kind: 'work',
      precheck: PRECHECK,
      ...over,
    },
    'ben@example.test',
  );
  if (!res.ok) throw new Error(`create failed: ${res.message}`);
  return res.dto;
}

const rowOf = async (id: string) =>
  (await db.pool.query<TicketScheduleRow>('SELECT * FROM ticket_schedule WHERE id = $1', [id]))
    .rows[0]!;

const ticketsOf = async (id: string) =>
  (
    await db.pool.query<TicketRow>(
      'SELECT * FROM ticket WHERE schedule_id = $1 ORDER BY scheduled_for',
      [id],
    )
  ).rows;

const prechecksOf = async (id: string) =>
  (
    await db.pool.query<SchedulePrecheckRow>(
      'SELECT * FROM schedule_precheck WHERE schedule_id = $1 ORDER BY created_at',
      [id],
    )
  ).rows;

const sweep = (now: Date, bus = new InMemoryBoardBus()) =>
  sweepSchedulesOnce({ db: db.pool, boardBus: bus, now: () => now });

let seq = 0;
/** Answer the schedule's open pre-check as the machine it went to. */
async function answer(
  scope: AccountScope,
  scheduleId: string,
  now: Date,
  result:
    | { exit_code: number; stdout?: string; stderr_tail?: string }
    | { error: 'timeout' | 'spawn_failed' | 'output_too_large'; detail?: string },
  opts: { machineId?: string; seq?: number; bus?: InMemoryBoardBus } = {},
) {
  const open = (await prechecksOf(scheduleId)).find(
    (p) => p.status !== 'done' && p.status !== 'failed',
  );
  if (!open) throw new Error('no open pre-check');
  const payload = {
    job_id: open.id,
    command_id: open.command_id,
    duration_ms: 12,
    ...('exit_code' in result ? { stdout: '', ...result } : result),
  } as PrecheckResultPayload;
  return handlePrecheckResult(
    { db: db.pool, boardBus: opts.bus ?? new InMemoryBoardBus(), now: () => now },
    { machineId: opts.machineId ?? open.machine_id, accountId: scope.account_id },
    opts.seq ?? ++seq,
    payload,
  );
}

describe('decidePrecheck (pure)', () => {
  const ok = (stdout: string) => ({
    job_id: 'j',
    command_id: 'c',
    duration_ms: 1,
    exit_code: 0,
    stdout,
  });
  it('empty or blank output is nothing; output is work; the same output is unchanged', () => {
    expect(decidePrecheck(ok(''), true, null)).toEqual({ kind: 'nothing' });
    expect(decidePrecheck(ok(' \n\t\n'), true, null)).toEqual({ kind: 'nothing' });
    const work = decidePrecheck(ok('pr#1 c9\n'), true, null);
    expect(work).toMatchObject({ kind: 'work', findings: 'pr#1 c9\n' });
    const hash = findingsHash('pr#1 c9\n');
    expect(decidePrecheck(ok('pr#1 c9\n\n'), true, hash)).toEqual({ kind: 'unchanged', hash });
    // dedupe off: the same findings are work again.
    expect(decidePrecheck(ok('pr#1 c9'), false, hash)).toMatchObject({ kind: 'work' });
  });
  it('a non-zero exit or a daemon error is a failure, with why', () => {
    expect(
      decidePrecheck(
        {
          job_id: 'j',
          command_id: 'c',
          duration_ms: 1,
          exit_code: 2,
          stdout: 'x',
          stderr_tail: 'gh: 401',
        },
        true,
        null,
      ),
    ).toEqual({ kind: 'failed', error: 'exit 2: gh: 401' });
    expect(
      decidePrecheck(
        { job_id: 'j', command_id: 'c', duration_ms: 1, error: 'timeout', detail: 'slow' },
        true,
        null,
      ),
    ).toEqual({ kind: 'failed', error: 'timeout: slow' });
  });
  it('runBody fences the findings past any backticks in them', () => {
    const body = runBody('Do it.', { findings: 'a ``` b\n' });
    expect(body).toContain('````\na ``` b\n````');
    expect(runBody('Do it.')).toBe('Do it.');
    expect(runBody('Do it.', { failureNote: 'broken' })).toBe(
      'Do it.\n\n> **Pre-check skipped:** broken',
    );
  });
});

describe('schedule pre-checks (ADR-0050)', () => {
  it('stores the pre-check, edits and clears it, and a change starts the count over', async () => {
    const scope = await account();
    const dto = await schedule(scope, { precheck: { cmd: '  ./check.sh  ' } });
    expect(dto).toMatchObject({
      precheck: { cmd: './check.sh', timeout: '60s', dedupe: true },
      precheck_failures: 0,
      last_precheck_at: null,
      last_precheck_error: null,
    });
    await db.pool.query(
      "UPDATE ticket_schedule SET precheck_failures = 2, precheck_handled_hash = 'h', " +
        "last_precheck_error = 'exit 1' WHERE id = $1",
      [dto.id],
    );
    // Editing something else keeps the count.
    const renamed = await updateSchedule(deps(T0), scope, dto.id, { title: 'Other' });
    expect(renamed.ok && renamed.dto.precheck_failures).toBe(2);
    const edited = await updateSchedule(deps(T0), scope, dto.id, {
      precheck: { cmd: './check.sh', timeout: '2m', dedupe: false },
    });
    expect(edited.ok && edited.dto).toMatchObject({
      precheck: { timeout: '2m', dedupe: false },
      precheck_failures: 0,
      last_precheck_error: null,
    });
    expect((await rowOf(dto.id)).precheck_handled_hash).toBeNull();
    // Over 2 minutes, or an empty command: refused.
    const slow = await updateSchedule(deps(T0), scope, dto.id, {
      precheck: { cmd: 'x', timeout: '3m' },
    });
    expect(slow.ok).toBe(false);
    const empty = await updateSchedule(deps(T0), scope, dto.id, { precheck: { cmd: ' ' } });
    expect(empty.ok).toBe(false);
    const cleared = await updateSchedule(deps(T0), scope, dto.id, { precheck: null });
    expect(cleared.ok && cleared.dto.precheck).toBeNull();
  });

  it('a due run sends one precheck_job and waits for it; empty output makes no ticket', async () => {
    const scope = await account();
    const m = await machine(scope);
    await machine(scope, []); // an older daemon: never chosen
    const dto = await schedule(scope);
    // (Sweep stats count every test's schedules in this database: assert per schedule.)
    expect((await sweep(after(RUN1))).errors).toBe(0);
    const [pc] = await prechecksOf(dto.id);
    expect(pc).toMatchObject({ machine_id: m, status: 'queued', timeout_ms: 30_000 });
    expect(pc!.scheduled_for.toISOString()).toBe(RUN1.toISOString());
    const out = await db.pool.query<{
      target: string;
      session_id: string | null;
      payload: unknown;
    }>(
      "SELECT target, session_id, payload FROM outbox WHERE kind = 'precheck_job' AND command_id = $1",
      [pc!.command_id],
    );
    expect(out.rows[0]).toMatchObject({ target: `machine:${m}`, session_id: null });
    expect(PrecheckJobPayloadSchema.parse(out.rows[0]!.payload)).toMatchObject({
      cmd: PRECHECK.cmd,
      timeout_ms: 30_000,
      env: { CONDUCTOR_SCHEDULE_ID: dto.id, CONDUCTOR_SCHEDULED_FOR: RUN1.toISOString() },
    });
    // The run stays due while its pre-check is out: the next sweep waits, sends nothing new.
    expect((await rowOf(dto.id)).next_run_at?.toISOString()).toBe(RUN1.toISOString());
    expect((await sweep(after(RUN1, 50))).waiting).toBeGreaterThanOrEqual(1);
    expect(await prechecksOf(dto.id)).toHaveLength(1);
    expect(await ticketsOf(dto.id)).toEqual([]);

    expect(await answer(scope, dto.id, after(RUN1, 60), { exit_code: 0, stdout: '\n' })).toBe(
      'nothing',
    );
    expect(await ticketsOf(dto.id)).toEqual([]);
    const listed = await getSchedule(db.pool, scope.account_id, dto.id, after(RUN1, 60));
    expect(listed).toMatchObject({
      last_skip_reason: 'precheck_nothing',
      next_run_at: RUN2.toISOString(),
      precheck_failures: 0,
    });
    expect((await prechecksOf(dto.id))[0]).toMatchObject({ status: 'done', exit_code: 0 });
    const ob = await db.pool.query<{ status: string }>(
      'SELECT status FROM outbox WHERE command_id = $1',
      [pc!.command_id],
    );
    expect(ob.rows[0]!.status).toBe('acked');
  });

  it('output makes exactly one ticket with the findings; the same findings next run are skipped', async () => {
    const scope = await account();
    await machine(scope);
    const dto = await schedule(scope);
    await sweep(after(RUN1));
    const bus = new InMemoryBoardBus();
    const findings = 'github.com/acme/app#12 thread T1 (comment C9 2026-11-03)\n';
    expect(
      await answer(scope, dto.id, after(RUN1, 30), { exit_code: 0, stdout: findings }, { bus }),
    ).toBe('fired');
    const [t, ...more] = await ticketsOf(dto.id);
    expect(more).toEqual([]);
    expect(t!.body).toContain('Answer every unresolved review comment below.');
    expect(t!.body).toContain('## Pre-check findings');
    expect(t!.body).toContain(findings.trim());
    expect(t!.scheduled_for?.toISOString()).toBe(RUN1.toISOString());
    expect(bus.published.length).toBeGreaterThan(0);
    const r1 = await rowOf(dto.id);
    expect(r1.precheck_handled_hash).toBe(findingsHash(findings));
    expect(r1.next_run_at?.toISOString()).toBe(RUN2.toISOString());

    // Finish the ticket, so the next run isn't skipped as previous_run_open.
    await db.pool.query("UPDATE ticket SET status = 'done' WHERE id = $1", [t!.id]);
    await sweep(after(RUN2));
    expect(await answer(scope, dto.id, after(RUN2, 30), { exit_code: 0, stdout: findings })).toBe(
      'unchanged',
    );
    expect(await ticketsOf(dto.id)).toHaveLength(1);
    expect((await rowOf(dto.id)).last_skip_reason).toBe('precheck_unchanged');

    // Something new: a second ticket.
    await sweep(after(RUN3));
    expect(
      await answer(scope, dto.id, after(RUN3, 30), {
        exit_code: 0,
        stdout: findings + 'github.com/acme/app#14 thread T4 (comment C2 2026-11-05)\n',
      }),
    ).toBe('fired');
    expect(await ticketsOf(dto.id)).toHaveLength(2);
  });

  it('an open previous run is skipped without a pre-check', async () => {
    const scope = await account();
    await machine(scope);
    const dto = await schedule(scope);
    await sweep(after(RUN1));
    await answer(scope, dto.id, after(RUN1, 30), { exit_code: 0, stdout: 'x' });
    await sweep(after(RUN2));
    expect((await rowOf(dto.id)).last_skip_reason).toBe('previous_run_open');
    expect(await prechecksOf(dto.id)).toHaveLength(1);
  });

  it('failures are recorded and counted; the third in a row fires the run with a note', async () => {
    const scope = await account();
    await machine(scope);
    const dto = await schedule(scope);
    await sweep(after(RUN1));
    expect(
      await answer(scope, dto.id, after(RUN1, 30), {
        exit_code: 1,
        stderr_tail: 'gh: not logged in',
      }),
    ).toBe('failed');
    let row = await getSchedule(db.pool, scope.account_id, dto.id, after(RUN1, 30));
    expect(row).toMatchObject({
      last_skip_reason: 'precheck_failed',
      last_precheck_error: 'exit 1: gh: not logged in',
      precheck_failures: 1,
      next_run_at: RUN2.toISOString(),
    });
    await sweep(after(RUN2));
    expect(
      await answer(scope, dto.id, after(RUN2, 30), { error: 'timeout', detail: 'after 30s' }),
    ).toBe('failed');
    row = await getSchedule(db.pool, scope.account_id, dto.id, after(RUN2, 30));
    expect(row).toMatchObject({ precheck_failures: 2, last_precheck_error: 'timeout: after 30s' });
    expect(await ticketsOf(dto.id)).toEqual([]);

    await sweep(after(RUN3));
    expect(
      await answer(scope, dto.id, after(RUN3, 30), { error: 'spawn_failed', detail: 'no sh' }),
    ).toBe('fired');
    const [t] = await ticketsOf(dto.id);
    expect(t!.body).toContain('Pre-check skipped');
    expect(t!.body).toContain('failed 3 times in a row');
    expect(t!.body).toContain('spawn_failed: no sh');
    expect((await rowOf(dto.id)).precheck_failures).toBe(3);
  });

  it('a pre-check that works resets the count', async () => {
    const scope = await account();
    await machine(scope);
    const dto = await schedule(scope);
    await db.pool.query('UPDATE ticket_schedule SET precheck_failures = 2 WHERE id = $1', [dto.id]);
    await sweep(after(RUN1));
    await answer(scope, dto.id, after(RUN1, 30), { exit_code: 0, stdout: '' });
    expect((await rowOf(dto.id)).precheck_failures).toBe(0);
  });

  it('no machine that runs pre-checks: precheck_no_machine, counted like a failure', async () => {
    const scope = await account();
    await machine(scope, []);
    const dto = await schedule(scope);
    await sweep(after(RUN1));
    expect(await prechecksOf(dto.id)).toEqual([]);
    expect(await getSchedule(db.pool, scope.account_id, dto.id, after(RUN1))).toMatchObject({
      last_skip_reason: 'precheck_no_machine',
      precheck_failures: 1,
      next_run_at: RUN2.toISOString(),
    });
    // Pinned to a machine that can't: the same.
    const other = await account();
    const capable = await machine(other);
    const old = await machine(other, []);
    const pinned = await schedule(other, { machines: [old] });
    await sweep(after(RUN1));
    expect((await rowOf(pinned.id)).last_skip_reason).toBe('precheck_no_machine');
    expect((await prechecksOf(pinned.id)).map((p) => p.machine_id)).not.toContain(capable);
  });

  it('a result is deduped on seq and taken only from the machine it went to', async () => {
    const scope = await account();
    await machine(scope);
    const stranger = await machine(scope);
    const dto = await schedule(scope);
    await sweep(after(RUN1));
    const [pc] = await prechecksOf(dto.id);
    const wrong = pc!.machine_id === stranger ? await machine(scope) : stranger;
    expect(
      await answer(
        scope,
        dto.id,
        after(RUN1, 30),
        { exit_code: 0, stdout: 'x' },
        { machineId: wrong },
      ),
    ).toBe('unknown');
    const s = ++seq;
    expect(
      await answer(scope, dto.id, after(RUN1, 30), { exit_code: 0, stdout: 'x' }, { seq: s }),
    ).toBe('fired');
    // The same seq again (a resend after a reconnect) changes nothing.
    await db.pool.query("UPDATE schedule_precheck SET status = 'sent' WHERE id = $1", [pc!.id]);
    expect(
      await answer(scope, dto.id, after(RUN1, 40), { exit_code: 0, stdout: 'y' }, { seq: s }),
    ).toBe('duplicate');
    expect(await ticketsOf(dto.id)).toHaveLength(1);
  });

  it('a disabled schedule or a removed pre-check drops the result', async () => {
    const scope = await account();
    await machine(scope);
    const dto = await schedule(scope);
    await sweep(after(RUN1));
    await updateSchedule(deps(after(RUN1, 10)), scope, dto.id, { enabled: false });
    expect(await answer(scope, dto.id, after(RUN1, 30), { exit_code: 0, stdout: 'x' })).toBe(
      'dropped',
    );
    expect(await ticketsOf(dto.id)).toEqual([]);
  });

  it('a refused ack or a pre-check never answered counts as a failure', async () => {
    const scope = await account();
    await machine(scope);
    const dto = await schedule(scope);
    await sweep(after(RUN1));
    const [pc] = await prechecksOf(dto.id);
    await withTransaction(db.pool, (tx) =>
      onPrecheckAck(tx, pc!.command_id, false, 'busy', after(RUN1, 25)),
    );
    expect(await getSchedule(db.pool, scope.account_id, dto.id, after(RUN1, 25))).toMatchObject({
      last_skip_reason: 'precheck_failed',
      last_precheck_error: 'refused: busy',
      precheck_failures: 1,
    });

    await sweep(after(RUN2));
    const open = (await prechecksOf(dto.id))[1]!;
    await withTransaction(db.pool, (tx) =>
      onPrecheckAck(tx, open.command_id, true, null, after(RUN2, 1)),
    );
    expect((await prechecksOf(dto.id))[1]!.status).toBe('sent');
    // Not yet past timeout + grace: kept.
    const bus = new InMemoryBoardBus();
    await expirePrechecks(db.pool, bus, after(RUN2, 60));
    expect((await prechecksOf(dto.id))[1]!.status).toBe('sent');
    expect((await expirePrechecks(db.pool, bus, after(RUN2, 120))).expired).toBeGreaterThanOrEqual(
      1,
    );
    expect((await prechecksOf(dto.id))[1]).toMatchObject({ status: 'failed' });
    expect(await getSchedule(db.pool, scope.account_id, dto.id, after(RUN2, 120))).toMatchObject({
      precheck_failures: 2,
      next_run_at: RUN3.toISOString(),
    });
  });

  it('run_schedule_now ignores the pre-check; a schedule without one fires as before', async () => {
    const scope = await account();
    await machine(scope);
    const dto = await schedule(scope);
    const now = await runScheduleNow(deps(after(T0)), scope, dto.id);
    expect(now.ok).toBe(true);
    expect(await prechecksOf(dto.id)).toEqual([]);
    const [t] = await ticketsOf(dto.id);
    expect(t!.body).toBe('Answer every unresolved review comment below.');

    const plain = await schedule(scope, { precheck: null });
    await sweep(after(RUN1));
    expect(await prechecksOf(plain.id)).toEqual([]);
    // The first one's manual run is still open: its due run is skipped, with no pre-check.
    expect(await prechecksOf(dto.id)).toEqual([]);
    expect((await rowOf(dto.id)).last_skip_reason).toBe('previous_run_open');
    expect(await ticketsOf(plain.id)).toHaveLength(1);
  });
});
