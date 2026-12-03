// Reconnect reconciliation (10-contracts §Lost machines, `daemon_restarted`): a daemon that
// restarted comes back without its old processes; its first heartbeat after register is its full
// live list, and every session the orchestrator still holds on that machine but the daemon doesn't
// have stops holding a slot. Real gateway, real EngineService, real Postgres: the boundary under
// test is the gateway's frame order plus the SQL slot count, which a unit test can't show.
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { LOCAL_ACCOUNT_ID } from '@conductor/shared';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { listMachineRows } from '../../src/api/machines.js';
import {
  commandEnvelopeForOutboxRow,
  InMemoryBoardBus,
  InMemoryOutputBus,
} from '../../src/contracts.js';
import type { OutboxRow, SessionRow } from '../../src/db/types.js';
import { createGateway } from '../../src/gateway/index.js';
import type { GatewayHandle } from '../../src/main.js';
import { useTestDatabase } from '../db.js';
import { FakeDaemon } from './fake-daemon.js';
import { RecordingEngine } from './recording-engine.js';

const db = useTestDatabase();
const workflowPath = resolve(
  dirname(fileURLToPath(import.meta.url)),
  '../../../../docs/design/workflows/m1_basic.v1.json',
);

let server: Server;
let port: number;
let gateway: GatewayHandle;
let engine: RecordingEngine;
let daemons: FakeDaemon[];
let machineId: string;
let tag: string;
let logs: string[];

beforeAll(async () => {
  await db.pool.query(
    `INSERT INTO workflow_definition (id, version, definition) VALUES ('m1_basic', 1, $1)`,
    [readFileSync(workflowPath, 'utf8')],
  );
});

beforeEach(async () => {
  const boardBus = new InMemoryBoardBus();
  engine = new RecordingEngine(db.pool, boardBus);
  logs = [];
  gateway = createGateway({
    db: db.pool,
    engine,
    boardBus,
    outputBus: new InMemoryOutputBus(),
    log: (m) => logs.push(m),
  });
  server = createServer((_req, res) => res.writeHead(404).end());
  gateway.attach(server);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  port = (server.address() as AddressInfo).port;
  daemons = [];
  tag = `t-${randomUUID().slice(0, 8)}`;
  machineId = `m-${tag}`;
});

afterEach(async () => {
  await Promise.all(daemons.map((d) => d.close()));
  await gateway.close();
  await new Promise<void>((r) => server.close(() => r()));
});

async function registered(maxSessions: number): Promise<FakeDaemon> {
  const d = await FakeDaemon.connect(port, machineId);
  daemons.push(d);
  d.register({ tags: ['mac', tag], max_sessions: maxSessions });
  await d.next('registered');
  d.inventory();
  return d;
}

async function ticket(): Promise<string> {
  const r = await db.pool.query<{ id: string }>(
    `INSERT INTO ticket (repo, title, workflow_id, required_tags)
     VALUES ('github.com/x/app', 'Add /health', 'm1_basic', $1) RETURNING id`,
    [[tag]],
  );
  return r.rows[0]!.id;
}

const session = async (id: string) =>
  (await db.pool.query<SessionRow>('SELECT * FROM session WHERE id = $1', [id])).rows[0]!;

/** Claim a ticket; its start_session is delivered (and so `acked` unless `pending` is asked). */
async function claimed(d: FakeDaemon, start: 'acked' | 'pending' = 'acked') {
  await ticket();
  d.requestWork();
  const wa = await d.next('work_assignment');
  const sid = wa.payload.session_id;
  const row = (
    await db.pool.query<OutboxRow>(
      `SELECT * FROM outbox WHERE session_id = $1 AND kind = 'start_session'`,
      [sid],
    )
  ).rows[0]!;
  expect(
    await gateway.transport.send(d.machineId, commandEnvelopeForOutboxRow(row, randomUUID())),
  ).toBe('sent');
  await d.next('start_session');
  await db.pool.query('UPDATE outbox SET status = $2 WHERE id = $1', [row.id, start]);
  return sid;
}

const setState = (sid: string, status: string, live: boolean) =>
  db.pool.query(
    `UPDATE session SET status = $2::text::session_status, agent_process_live = $3,
            workflow_state = CASE WHEN $2::text = 'needs_input' THEN 'needs_input'
                                  ELSE workflow_state END
      WHERE id = $1`,
    [sid, status, live],
  );

const runningSessions = async () =>
  (await listMachineRows(db.pool, LOCAL_ACCOUNT_ID, null)).find((m) => m.id === machineId)!
    .running_sessions;

/** Close the daemon and wait for the gateway to mark its machine offline. */
async function killDaemon(d: FakeDaemon): Promise<void> {
  await d.close();
  await expect
    .poll(
      async () =>
        (
          await db.pool.query<{ status: string }>('SELECT status FROM machine WHERE id = $1', [
            machineId,
          ])
        ).rows[0]!.status,
    )
    .toBe('offline');
}

const lostCalls = () => engine.calls.filter((c) => c.event.type === 'machine.lost');

describe('reconnect reconciliation (daemon_restarted)', () => {
  it('sessions the restarted daemon no longer has stop holding slots; queued work is claimed', async () => {
    const d1 = await registered(5);
    const a = await claimed(d1); // a running agent: lost with the daemon
    const c = await claimed(d1); // parked with a live process: the process died
    const dd = await claimed(d1); // parked, its process already gone: holds no slot
    const e = await claimed(d1, 'pending'); // its start_session not delivered yet: not lost
    const g = await claimed(d1); // still running after the restart (the daemon lists it)
    await setState(a, 'running', true);
    await setState(c, 'needs_input', true);
    await setState(dd, 'needs_input', false);
    await setState(g, 'running', true);
    expect(await runningSessions()).toBe(4); // a, c, e, g
    const tokenA = Number((await session(a)).fencing_token);
    const tokenG = Number((await session(g)).fencing_token);
    const before = { c: await session(c), dd: await session(dd), e: await session(e) };

    // The daemon dies and comes back with max_sessions 4: full by the stale count.
    await killDaemon(d1);
    const queued = await ticket();
    const d2 = await registered(4);
    // Its buffer replays an event from before the restart, under the old token.
    d2.sessionEvent(1, a, tokenA - 1, {
      kind: 'exit',
      data: { command_id: randomUUID(), code: null, signal: 'SIGTERM' },
    });
    await d2.next('kill'); // stale: refused and killed, it keeps nothing alive
    d2.heartbeat([{ session_id: g, fencing_token: tokenG }]);
    await d2.settle();

    // a: parked for a human, saying the machine restarted; fenced.
    const sa = await session(a);
    expect(sa).toMatchObject({
      status: 'needs_input',
      machine_id: machineId,
      agent_process_live: false,
    });
    expect(Number(sa.fencing_token)).toBeGreaterThan(tokenA);
    const req = await db.pool.query<{ kind: string; question: string }>(
      'SELECT kind, question FROM input_request WHERE session_id = $1 AND answered_at IS NULL',
      [a],
    );
    expect(req.rows).toEqual([
      {
        kind: 'machine_lost',
        question: `${machineId}.local restarted, and this session's work stopped with it`,
      },
    ]);
    // c: still parked, only its process is gone.
    expect(await session(c)).toMatchObject({
      status: 'needs_input',
      workflow_state: before.c.workflow_state,
      agent_process_live: false,
    });
    // dd, e and g are untouched.
    expect(await session(dd)).toMatchObject({ status: 'needs_input', agent_process_live: false });
    expect(await session(e)).toMatchObject({
      status: 'assigned',
      fencing_token: before.e.fencing_token,
    });
    expect(await session(g)).toMatchObject({ status: 'running', agent_process_live: true });
    expect(lostCalls().map((x) => x.sessionId)).toEqual([a, c]);
    expect(lostCalls()[0]!.event).toEqual({
      type: 'machine.lost',
      machine_id: machineId,
      reason: 'daemon_restarted',
      machine_name: `${machineId}.local`,
    });
    expect(logs.some((l) => l.startsWith('reconcile:') && l.includes(a))).toBe(true);

    // The count is the daemon's live work (e is about to start, g runs).
    expect(await runningSessions()).toBe(2);

    // Only the first heartbeat of a connection reconciles.
    d2.heartbeat([{ session_id: g, fencing_token: tokenG }]);
    await d2.settle();
    expect(lostCalls()).toHaveLength(2);

    // The freed slots take queued work.
    d2.requestWork();
    expect((await d2.next('work_assignment')).payload.ticket_id).toBe(queued);
  });

  it('a reconnect whose daemon still runs everything changes nothing', async () => {
    const d1 = await registered(2);
    const a = await claimed(d1);
    await setState(a, 'running', true);
    const token = Number((await session(a)).fencing_token);
    await killDaemon(d1);
    const d2 = await registered(2);
    d2.heartbeat([{ session_id: a, fencing_token: token }]);
    await d2.settle();
    expect(lostCalls()).toEqual([]);
    expect(await session(a)).toMatchObject({ status: 'running', agent_process_live: true });
    expect(await runningSessions()).toBe(1);
  });
});
