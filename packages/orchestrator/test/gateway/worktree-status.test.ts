// 07 §Worktree cleanup: the daemon's `worktree_status_request` (what the server knows of the
// sessions owning its worktrees) and `heartbeat.disk`. Needs `pnpm db:up`.
import { randomUUID } from 'node:crypto';
import { CONDUCTOR_V4_DEF, type TicketStatus } from '@conductor/shared';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { MachineRow } from '../../src/db/types.js';
import { useTestDatabase } from '../db.js';
import { startGateway, type Harness } from './auth-harness.js';
import { FakeDaemon } from './fake-daemon.js';

const db = useTestDatabase();
let h: Harness | undefined;

beforeAll(async () => {
  await db.pool.query(
    "INSERT INTO workflow_definition (id, version, definition) VALUES ('conductor', 1, $1) " +
      'ON CONFLICT DO NOTHING',
    [JSON.stringify(CONDUCTOR_V4_DEF)],
  );
});

afterEach(async () => {
  await h?.stop();
  h = undefined;
});

async function daemon(): Promise<FakeDaemon> {
  h = await startGateway(db.pool, false);
  const d = await FakeDaemon.connect(h.port, `m-${randomUUID().slice(0, 8)}`);
  h.daemons.push(d);
  d.register({ protocol_version: 2 });
  await d.next('registered');
  return d;
}

async function ticket(status: TicketStatus, accountId?: string): Promise<string> {
  const t = await db.pool.query<{ id: string }>(
    accountId === undefined
      ? `INSERT INTO ticket (repo, title, workflow_id, status, kind)
         VALUES ('github.com/acme/app', 'T', 'conductor', $1, 'work') RETURNING id`
      : `INSERT INTO ticket (repo, title, workflow_id, status, kind, account_id)
         VALUES ('github.com/acme/app', 'T', 'conductor', $1, 'work', $2) RETURNING id`,
    accountId === undefined ? [status] : [status, accountId],
  );
  return t.rows[0]!.id;
}

async function session(ticketId: string, status: string, accountId?: string): Promise<string> {
  const s = await db.pool.query<{ id: string }>(
    accountId === undefined
      ? `INSERT INTO session (ticket_id, workflow_id, workflow_version, status)
         VALUES ($1, 'conductor', 1, $2) RETURNING id`
      : `INSERT INTO session (ticket_id, workflow_id, workflow_version, status, account_id)
         VALUES ($1, 'conductor', 1, $2, $3) RETURNING id`,
    accountId === undefined ? [ticketId, status] : [ticketId, status, accountId],
  );
  return s.rows[0]!.id;
}

function ask(d: FakeDaemon, sessionIds: string[]): string {
  const requestId = randomUUID();
  d.sendRaw({
    type: 'worktree_status_request',
    msg_id: randomUUID(),
    seq: null,
    session_id: null,
    fencing_token: null,
    payload: { request_id: requestId, session_ids: sessionIds },
  });
  return requestId;
}

describe('worktree_status_request', () => {
  it("answers each known session's ticket status and whether the ticket is active", async () => {
    const d = await daemon();
    const done = await session(await ticket('done'), 'done');
    const cancelled = await session(await ticket('cancelled'), 'failed');
    const open = await session(await ticket('in_progress'), 'needs_input');
    const failed = await session(await ticket('failed'), 'failed');
    // A done ticket reopened: its old session is done, a newer one is running.
    const reopened = await ticket('done');
    const old = await session(reopened, 'done');
    await session(reopened, 'running');
    // Unknown, and another account's: left out.
    const unknown = randomUUID();
    const other = await db.pool.query<{ id: string }>(
      "INSERT INTO account (name) VALUES ('other') RETURNING id",
    );
    const otherAccount = other.rows[0]!.id;
    await db.pool.query(
      `INSERT INTO workflow_definition (id, version, definition, account_id)
       SELECT id, version, definition, $1 FROM workflow_definition
        WHERE id = 'conductor' AND version = 1 LIMIT 1`,
      [otherAccount],
    );
    const foreign = await session(await ticket('done', otherAccount), 'done', otherAccount);

    const requestId = ask(d, [done, cancelled, open, failed, old, unknown, foreign]);
    const reply = await d.next('worktree_status');
    expect(reply.payload.request_id).toBe(requestId);
    const byId = Object.fromEntries(reply.payload.sessions.map((s) => [s.session_id, s]));
    expect(Object.keys(byId).sort()).toEqual([done, cancelled, open, failed, old].sort());
    expect(byId[done]).toEqual({ session_id: done, ticket_status: 'done', active: false });
    expect(byId[cancelled]).toMatchObject({ ticket_status: 'cancelled', active: false });
    expect(byId[open]).toMatchObject({ ticket_status: 'in_progress', active: true });
    expect(byId[failed]).toMatchObject({ ticket_status: 'failed', active: false });
    expect(byId[old]).toMatchObject({ ticket_status: 'done', active: true });
  });

  it('stores heartbeat.disk on the machine; a heartbeat without it leaves the columns', async () => {
    const d = await daemon();
    const machine = async () =>
      (await db.pool.query<MachineRow>('SELECT * FROM machine WHERE id = $1', [d.machineId]))
        .rows[0]!;
    d.heartbeat();
    await d.settle();
    expect((await machine()).disk_low).toBeNull();
    const lastCleanup = {
      at: '2026-11-30T07:15:00.000Z',
      trigger: 'disk_low',
      removed: 9,
      kept: 7,
      freed_mb: 11264,
    };
    d.sendRaw({
      type: 'heartbeat',
      msg_id: randomUUID(),
      seq: null,
      session_id: null,
      fencing_token: null,
      payload: {
        cpu_free: 6.5,
        mem_free_mb: 12000,
        disk_free_mb: 40000,
        sessions: [],
        disk: { total_mb: 953869, low: true, last_cleanup: lastCleanup },
      },
    });
    await d.settle();
    const m = await machine();
    expect([m.disk_free_mb, m.disk_total_mb, m.disk_low]).toEqual([40000, 953869, true]);
    expect(m.last_cleanup).toEqual(lastCleanup);
    d.heartbeat();
    await d.settle();
    expect((await machine()).disk_low).toBe(true);
  });

  it('ADR-0050: stores heartbeat.agent_usage on the machine; an empty or absent one keeps it', async () => {
    const d = await daemon();
    const machine = async () =>
      (await db.pool.query<MachineRow>('SELECT * FROM machine WHERE id = $1', [d.machineId]))
        .rows[0]!;
    const usage = [
      {
        runtime: 'claude',
        windows: [
          {
            window: 'five_hour',
            used_percent: 91,
            status: 'warning',
            resets_at: '2026-12-15T15:00:00.000Z',
          },
        ],
        observed_at: '2026-12-15T12:00:00.000Z',
      },
    ];
    const beat = (agent_usage?: unknown[]) =>
      d.sendRaw({
        type: 'heartbeat',
        msg_id: randomUUID(),
        seq: null,
        session_id: null,
        fencing_token: null,
        payload: {
          cpu_free: 6.5,
          mem_free_mb: 12000,
          disk_free_mb: 40000,
          sessions: [],
          ...(agent_usage !== undefined ? { agent_usage } : {}),
        },
      });
    beat(usage);
    await d.settle();
    const m = await machine();
    expect(m.agent_usage).toEqual(usage);
    expect(m.agent_usage_at).toBeInstanceOf(Date);
    beat([]);
    beat();
    await d.settle();
    expect((await machine()).agent_usage).toEqual(usage);
  });
});
