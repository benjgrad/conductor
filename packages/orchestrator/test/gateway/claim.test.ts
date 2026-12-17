// M2-T16a: the claim's routing filters (ADR-0013 §Routing; 10-contracts §Machines protocol v2
// "Matching", §Working copy). Needs `pnpm db:up`.
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  MACHINE_LOST_CONTEXT_KEY,
  requiredCapabilities,
  WORKING_COPY_CONTEXT_KEY,
  type AccountScope,
  type Capability,
  type InventoryRepo,
} from '@conductor/shared';
import { beforeAll, describe, expect, it } from 'vitest';
import { InMemoryBoardBus } from '../../src/contracts.js';
import type { OutboxRow, SessionRow } from '../../src/db/types.js';
import { moveTicket, pauseTicket, resumeTicket } from '../../src/api/ticket-lifecycle.js';
import { createEngineService } from '../../src/engine/index.js';
import { reopenSession } from '../../src/engine/reopen.js';
import { claimWork } from '../../src/gateway/claim.js';
import { ingestInventory } from '../../src/gateway/inventory.js';
import { RequiredCaps } from '../../src/gateway/routing.js';
import { useTestDatabase } from '../db.js';
import { enrolled, newAccount } from './auth-harness.js';
import { RecordingEngine } from './recording-engine.js';

const db = useTestDatabase();
const workflow = readFileSync(
  resolve(
    dirname(fileURLToPath(import.meta.url)),
    '../../../../docs/design/workflows/m1_basic.v1.json',
  ),
  'utf8',
);

/** m1_basic needs `claude`; the copies below need more (requirements injected by id). */
const EXTRA: Record<string, string[]> = {
  needs_az: ['cli:az:authed'],
  needs_skill: ['skill:review'],
};
const required = new RequiredCaps((def, kind) => [
  ...requiredCapabilities(def, kind),
  ...(EXTRA[def.id] ?? []),
]);

beforeAll(async () => {
  for (const id of ['m1_basic', ...Object.keys(EXTRA)]) {
    await db.pool.query(
      `INSERT INTO workflow_definition (id, version, definition) VALUES ($1, 1, $2)
       ON CONFLICT DO NOTHING`,
      [id, JSON.stringify({ ...JSON.parse(workflow), id })],
    );
  }
});

const engine = () => new RecordingEngine(db.pool, new InMemoryBoardBus());
const CLAUDE: Capability = { kind: 'claude', version: '2.1.0' };

function repo(path: string, remote: string | null, mode: InventoryRepo['mode'] = 'reference') {
  return { path, remote, default_branch: 'main', head_commit: 'a'.repeat(40), mode };
}

/** An online machine of `scope` reporting `repos` and `capabilities`. */
async function machine(
  scope: AccountScope,
  repos: InventoryRepo[],
  capabilities: Capability[] = [CLAUDE],
): Promise<string> {
  const { machine_id } = await enrolled(db.pool, scope);
  await db.pool.query(`UPDATE machine SET status = 'online', max_sessions = 10 WHERE id = $1`, [
    machine_id,
  ]);
  await inventory(scope, machine_id, repos, capabilities);
  return machine_id;
}

function inventory(
  scope: AccountScope,
  machineId: string,
  repos: InventoryRepo[],
  capabilities: Capability[],
) {
  return ingestInventory(
    db.pool,
    { machineId, accountId: scope.account_id },
    { repos, capabilities, hash: randomUUID() },
  );
}

async function ticket(scope: AccountScope, repoName: string, workflowId = 'm1_basic') {
  const r = await db.pool.query<{ id: string }>(
    `INSERT INTO ticket (account_id, repo, title, workflow_id) VALUES ($1, $2, 't', $3)
     RETURNING id`,
    [scope.account_id, repoName, workflowId],
  );
  return r.rows[0]!.id;
}

const claim = (machineId: string) =>
  claimWork(db.pool, engine(), machineId, 1, { required, log: () => {} });

async function claimed(machineId: string): Promise<string | null> {
  const res = await claim(machineId);
  return res.status === 'claimed' ? res.ticketId : null;
}

describe('claimWork routing (M2-T16a)', () => {
  it('a ticket for org/b goes to machine B (which has it), never to A', async () => {
    const scope = await newAccount(db.pool);
    const a = await machine(scope, [repo('/src/a', 'github.com/org/a')]);
    const b = await machine(scope, [repo('/src/b', 'github.com/org/b')]);
    const t = await ticket(scope, 'github.com/org/b');
    expect(await claimed(a)).toBeNull();
    expect(await claimed(b)).toBe(t);
  });

  it('github.com/Org/B matches a machine reporting github.com/org/b', async () => {
    const scope = await newAccount(db.pool);
    const b = await machine(scope, [repo('/src/b', 'github.com/org/b')]);
    const t = await ticket(scope, 'github.com/Org/B');
    expect(await claimed(b)).toBe(t);
  });

  it('a repo with no remote is never routed to', async () => {
    const scope = await newAccount(db.pool);
    const m = await machine(scope, [repo('/src/b', null)]);
    await ticket(scope, 'github.com/org/b');
    expect(await claimed(m)).toBeNull();
  });

  it('a ticket queued before the machine has the repo is claimed once an inventory reports it', async () => {
    // The reso bug: the clone showed up with no remote (an `http://` origin), so nothing routed.
    const scope = await newAccount(db.pool);
    const a = repo('/src/a', 'github.com/org/a');
    const m = await machine(scope, [a]);
    const t = await ticket(scope, 'github.com/org/b');
    expect(await claimed(m)).toBeNull();
    await inventory(scope, m, [a, repo('/src/b', null)], [CLAUDE]);
    expect(await claimed(m)).toBeNull();
    await inventory(scope, m, [a, repo('/src/b', 'github.com/org/b')], [CLAUDE]);
    expect(await claimed(m)).toBe(t);
  });

  it('cli:az:authed: not with az unauthed; claimed once an inventory says authed', async () => {
    const scope = await newAccount(db.pool);
    const repos = [repo('/src/b', 'github.com/org/b')];
    const az = (authed: boolean): Capability => ({
      kind: 'cli',
      name: 'az',
      version: '2.67.0',
      authed,
    });
    const m = await machine(scope, repos, [CLAUDE, az(false)]);
    const t = await ticket(scope, 'github.com/org/b', 'needs_az');
    expect(await claimed(m)).toBeNull();
    await inventory(scope, m, repos, [CLAUDE, az(true)]);
    expect(await claimed(m)).toBe(t);
  });

  it('every requirement counts: a machine without claude takes nothing', async () => {
    const scope = await newAccount(db.pool);
    const m = await machine(scope, [repo('/src/b', 'github.com/org/b')], []);
    await ticket(scope, 'github.com/org/b');
    expect(await claimed(m)).toBeNull();
  });

  it('a bare skill:review is met by skill:review@github.com/Org/B, not by another repo’s', async () => {
    const scope = await newAccount(db.pool);
    const repos = [repo('/src/b', 'github.com/org/b')];
    const skill = (r: string): Capability => ({ kind: 'skill', name: 'review', repo: r });
    const other = await machine(scope, repos, [CLAUDE, skill('github.com/org/other')]);
    const b = await machine(scope, repos, [CLAUDE, skill('github.com/Org/B')]);
    const t = await ticket(scope, 'github.com/org/b', 'needs_skill');
    expect(await claimed(other)).toBeNull();
    expect(await claimed(b)).toBe(t);
  });

  it('writes the matched repo into session.context.__working_copy and the start_session', async () => {
    const scope = await newAccount(db.pool);
    const b = await machine(scope, [
      repo('/src/other', 'github.com/org/other'),
      repo('/Users/me/b', 'github.com/org/b', 'checkout'),
    ]);
    await ticket(scope, 'github.com/org/b');
    const res = await claim(b);
    expect(res.status).toBe('claimed');
    if (res.status !== 'claimed') return;
    const wc = { repo_path: '/Users/me/b', mode: 'checkout' };
    const s = await db.pool.query<SessionRow>('SELECT * FROM session WHERE id = $1', [
      res.sessionId,
    ]);
    expect(s.rows[0]!.context[WORKING_COPY_CONTEXT_KEY]).toEqual(wc);
    const o = await db.pool.query<OutboxRow>(
      `SELECT * FROM outbox WHERE session_id = $1 AND kind = 'start_session'`,
      [res.sessionId],
    );
    expect(o.rows).toHaveLength(1);
    expect((o.rows[0]!.payload as { working_copy?: unknown }).working_copy).toEqual(wc);
  });

  it('a non-canonical repo (local mode) skips the repo filter only, with no working copy', async () => {
    const scope = await newAccount(db.pool);
    const bare = await machine(scope, [], []);
    const m = await machine(scope, []);
    const t = await ticket(scope, '/tmp/fixture-repo');
    expect(await claimed(bare)).toBeNull(); // capabilities still apply
    const res = await claim(m);
    expect(res.status === 'claimed' && res.ticketId).toBe(t);
    if (res.status !== 'claimed') return;
    const s = await db.pool.query<SessionRow>('SELECT * FROM session WHERE id = $1', [
      res.sessionId,
    ]);
    expect(s.rows[0]!.context).not.toHaveProperty(WORKING_COPY_CONTEXT_KEY);
  });

  it('never claims another account’s ticket', async () => {
    const [mine, theirs] = [await newAccount(db.pool), await newAccount(db.pool)];
    const m = await machine(mine, [repo('/src/b', 'github.com/org/b')]);
    await ticket(theirs, 'github.com/org/b');
    expect(await claimed(m)).toBeNull();
  });

  it('a queued session marked lost on B is never claimed by A; B takes it', async () => {
    const scope = await newAccount(db.pool);
    const repos = [repo('/src/b', 'github.com/org/b')];
    const a = await machine(scope, repos);
    const b = await machine(scope, repos);
    const t = await ticket(scope, 'github.com/org/b');
    await db.pool.query(
      `INSERT INTO session (account_id, ticket_id, workflow_id, workflow_version, status, context)
       VALUES ($1, $2, 'm1_basic', 1, 'queued', $3)`,
      [
        scope.account_id,
        t,
        JSON.stringify({
          [MACHINE_LOST_CONTEXT_KEY]: {
            machine_id: b,
            machine_name: 'b',
            reason: 'lease_expired',
            state: 'implement',
            at: new Date().toISOString(),
          },
        }),
      ],
    );
    expect(await claimed(a)).toBeNull();
    expect(await claimed(b)).toBe(t);
  });
});

describe('claimWork repo rules (ADR-0013 amendment 2026-10-30)', () => {
  const WORK = 'github.com/work/app';
  const rules = (id: string, allow: string[] | null, exclusive: string[] = []) =>
    db.pool.query('UPDATE machine SET repo_allow = $2, repo_exclusive = $3 WHERE id = $1', [
      id,
      allow,
      exclusive,
    ]);

  it('repo_allow: only matching repos; null takes any', async () => {
    const scope = await newAccount(db.pool);
    const m = await machine(scope, [repo('/src/w', WORK), repo('/src/p', 'github.com/me/site')]);
    await rules(m, ['github.com/me/*']);
    const work = await ticket(scope, WORK);
    const site = await ticket(scope, 'github.com/me/site');
    expect(await claimed(m)).toBe(site);
    expect(await claimed(m)).toBeNull();
    await rules(m, null);
    expect(await claimed(m)).toBe(work);
  });

  it('repo_exclusive: another machine never takes it, even while the holder is offline', async () => {
    const scope = await newAccount(db.pool);
    const laptop = await machine(scope, [repo('/src/w', WORK)]);
    const mac = await machine(scope, [repo('/src/w', WORK)]);
    await rules(laptop, null, ['github.com/Work/*']);
    await db.pool.query(`UPDATE machine SET status = 'offline' WHERE id = $1`, [laptop]);
    const t = await ticket(scope, WORK);
    expect(await claimed(mac)).toBeNull();
    await db.pool.query(`UPDATE machine SET status = 'online' WHERE id = $1`, [laptop]);
    expect(await claimed(mac)).toBeNull();
    expect(await claimed(laptop)).toBe(t);
  });

  it('the holder still takes repos outside its exclusive list; others take those too', async () => {
    const scope = await newAccount(db.pool);
    const laptop = await machine(scope, [repo('/src/p', 'github.com/me/site')]);
    const mac = await machine(scope, [repo('/src/p', 'github.com/me/site')]);
    await rules(laptop, null, [`${WORK}`]);
    const t = await ticket(scope, 'github.com/me/site');
    expect(await claimed(mac)).toBe(t);
  });

  it('a revoked holder’s exclusive rules stop applying', async () => {
    const scope = await newAccount(db.pool);
    const laptop = await machine(scope, [repo('/src/w', WORK)]);
    const mac = await machine(scope, [repo('/src/w', WORK)]);
    await rules(laptop, null, ['github.com/work/*']);
    const t = await ticket(scope, WORK);
    expect(await claimed(mac)).toBeNull();
    await db.pool.query('UPDATE machine SET revoked_at = now() WHERE id = $1', [laptop]);
    expect(await claimed(mac)).toBe(t);
  });

  it('another account’s exclusive rules don’t apply', async () => {
    const mine = await newAccount(db.pool);
    const theirs = await newAccount(db.pool);
    const holder = await machine(theirs, [repo('/src/w', WORK)]);
    await rules(holder, null, ['github.com/work/*']);
    const m = await machine(mine, [repo('/src/w', WORK)]);
    const t = await ticket(mine, WORK);
    expect(await claimed(m)).toBe(t);
  });

  it('a ticket with its own machines (repo_allow_machines) goes only to those', async () => {
    const scope = await newAccount(db.pool);
    const a = await machine(scope, [repo('/src/w', WORK)]);
    const b = await machine(scope, [repo('/src/w', WORK)]);
    const t = await ticket(scope, WORK);
    await db.pool.query('UPDATE ticket SET repo_allow_machines = $2 WHERE id = $1', [t, [b]]);
    expect(await claimed(a)).toBeNull();
    expect(await claimed(b)).toBe(t);
  });

  /** A ticket claimed by `on`, its session ended `done` with a Claude conversation. */
  async function finishedOn(scope: AccountScope, on: string) {
    const t = await ticket(scope, WORK);
    expect(await claimed(on)).toBe(t);
    const s = await db.pool.query<SessionRow>(
      `UPDATE session SET status = 'done', claude_session_id = 'claude-1'
        WHERE ticket_id = $1 RETURNING *`,
      [t],
    );
    await db.pool.query(`UPDATE ticket SET status = 'done' WHERE id = $1`, [t]);
    return { t, old: s.rows[0]! };
  }

  it('a reopen stays on its machine while the rules still allow it (ADR-0008 branch pin)', async () => {
    const scope = await newAccount(db.pool);
    const mac = await machine(scope, [repo('/src/w', WORK)]);
    const server = await machine(scope, [repo('/src/w', WORK)]);
    const { t, old } = await finishedOn(scope, mac);
    expect((await reopenSession(db.pool, old.id, 'again')).status).toBe('reopened');
    expect(await claimed(server)).toBeNull();
    expect(await claimed(mac)).toBe(t);
  });

  // Ticket ffc96327, the cause found for 66ac866d: a reopen carries its branch, and the branch
  // pin ran it only on the machine it last ran on. Once another machine holds the repo
  // exclusively, that pin and the exclusive rule left the reopened ticket to nobody, forever. The
  // reopen now moves: a new branch and a new Claude conversation, claimed by the holder.
  it('a reopen whose machine the rules no longer allow moves to an allowed machine', async () => {
    const scope = await newAccount(db.pool);
    const mac = await machine(scope, [repo('/src/w', WORK)]);
    const server = await machine(scope, [repo('/src/w', WORK)]);
    const { t, old } = await finishedOn(scope, mac);
    await rules(server, null, [WORK]);
    const res = await reopenSession(db.pool, old.id, 'Move to the server');
    expect(res.status).toBe('reopened');
    if (res.status !== 'reopened') return;
    expect(await claimed(mac)).toBeNull();
    expect(await claimed(server)).toBe(t);
    const fresh = await db.pool.query<SessionRow>('SELECT * FROM session WHERE id = $1', [
      res.sessionId,
    ]);
    expect(fresh.rows[0]).toMatchObject({ machine_id: server, claude_session_id: null });
    expect(fresh.rows[0]!.branch).not.toBe(old.branch);
    const ev = await db.pool.query<{ payload: { moved_from_machine?: string } }>(
      "SELECT payload FROM event WHERE session_id = $1 AND type = 'operator.reopen'",
      [res.sessionId],
    );
    expect(ev.rows[0]!.payload.moved_from_machine).toBe(mac);
  });

  it('a reopen moves off a machine the ticket’s own machines leave out', async () => {
    const scope = await newAccount(db.pool);
    const mac = await machine(scope, [repo('/src/w', WORK)]);
    const server = await machine(scope, [repo('/src/w', WORK)]);
    const { t, old } = await finishedOn(scope, mac);
    await db.pool.query('UPDATE ticket SET repo_allow_machines = $2 WHERE id = $1', [t, [server]]);
    expect((await reopenSession(db.pool, old.id, 'again')).status).toBe('reopened');
    expect(await claimed(mac)).toBeNull();
    expect(await claimed(server)).toBe(t);
  });

  it('empty rules behave as before', async () => {
    const scope = await newAccount(db.pool);
    const m = await machine(scope, [repo('/src/w', WORK)]);
    await rules(m, null, []);
    const t = await ticket(scope, WORK);
    expect(await claimed(m)).toBe(t);
  });
});

describe('claimWork max_sessions: which sessions hold a slot', () => {
  const R = 'github.com/org/slots';

  async function fullMachine(scope: AccountScope) {
    const m = await machine(scope, [repo('/src/slots', R)]);
    await db.pool.query(`UPDATE machine SET max_sessions = 1 WHERE id = $1`, [m]);
    await ticket(scope, R);
    const first = await claim(m);
    expect(first.status).toBe('claimed');
    await ticket(scope, R);
    expect(await claim(m)).toEqual({ status: 'no_work', reason: 'max_sessions' });
    return { m, sessionId: first.status === 'claimed' ? first.sessionId : '' };
  }

  it('a waiting_external session (PR waiting on approvals) frees its slot', async () => {
    const scope = await newAccount(db.pool);
    const { m, sessionId } = await fullMachine(scope);
    await db.pool.query(`UPDATE session SET status = 'waiting_external' WHERE id = $1`, [
      sessionId,
    ]);
    expect((await claim(m)).status).toBe('claimed');
  });

  it('ADR-0048: pausing a running ticket frees its slot; resumed, only its machine takes it', async () => {
    const scope = await newAccount(db.pool);
    const real = createEngineService({ db: db.pool, boardBus: new InMemoryBoardBus() }).engine;
    const realClaim = (id: string) => claimWork(db.pool, real, id, 1, { required, log: () => {} });
    const m = await machine(scope, [repo('/src/slots', R)]);
    const other = await machine(scope, [repo('/src/slots', R)]);
    await db.pool.query(`UPDATE machine SET max_sessions = 1 WHERE id = $1`, [m]);
    const first = await ticket(scope, R);
    const c1 = await realClaim(m);
    expect(c1).toMatchObject({ status: 'claimed', ticketId: first });
    const sessionId = c1.status === 'claimed' ? c1.sessionId : '';
    const second = await ticket(scope, R);
    expect(await realClaim(m)).toEqual({ status: 'no_work', reason: 'max_sessions' });

    const before = await db.pool.query<SessionRow>('SELECT * FROM session WHERE id = $1', [
      sessionId,
    ]);
    const paused = await pauseTicket(
      { db: db.pool, engine: real },
      scope.account_id,
      first,
      'P0 first',
      'ui',
    );
    expect(paused.status).toBe('applied');
    const s = await db.pool.query<SessionRow>('SELECT * FROM session WHERE id = $1', [sessionId]);
    expect(s.rows[0]).toMatchObject({ status: 'paused', machine_id: m });
    expect(Number(s.rows[0]!.fencing_token)).toBeGreaterThan(Number(before.rows[0]!.fencing_token));
    const kills = await db.pool.query<OutboxRow>(
      "SELECT * FROM outbox WHERE session_id = $1 AND kind = 'kill'",
      [sessionId],
    );
    expect(kills.rows).toHaveLength(1);

    // The machine's slot is free: it takes the next ticket.
    expect(await realClaim(m)).toMatchObject({ status: 'claimed', ticketId: second });

    // Resumed: queued again, but pinned to `m` (its worktree and transcript are there).
    expect(
      (await resumeTicket({ db: db.pool, engine: real }, scope.account_id, first, 'ui')).status,
    ).toBe('applied');
    const t = await db.pool.query<{ status: string }>('SELECT status FROM ticket WHERE id = $1', [
      first,
    ]);
    expect(t.rows[0]!.status).toBe('ready');
    expect(await realClaim(other)).toEqual({ status: 'no_work', reason: 'no_ready_ticket' });
    await db.pool.query(`UPDATE machine SET max_sessions = 2 WHERE id = $1`, [m]);
    expect(await realClaim(m)).toMatchObject({ status: 'claimed', ticketId: first, sessionId });
  });

  it('a needs_input session with a live (parked) process still holds its slot', async () => {
    const scope = await newAccount(db.pool);
    const { m, sessionId } = await fullMachine(scope);
    await db.pool.query(
      `UPDATE session SET status = 'needs_input', agent_process_live = true WHERE id = $1`,
      [sessionId],
    );
    expect(await claim(m)).toEqual({ status: 'no_work', reason: 'max_sessions' });
  });

  it('a needs_input session whose process is gone frees its slot', async () => {
    const scope = await newAccount(db.pool);
    const { m, sessionId } = await fullMachine(scope);
    await db.pool.query(
      `UPDATE session SET status = 'needs_input', agent_process_live = false WHERE id = $1`,
      [sessionId],
    );
    expect(await claim(m)).toMatchObject({ status: 'claimed' });
  });
});

describe('claimWork queue order (06 §Queue order)', () => {
  /** A ticket with this priority and, optionally, a hand-set place in the queue. */
  async function queued(scope: AccountScope, priority: number, position: number | null = null) {
    const id = await ticket(scope, 'github.com/org/q');
    await db.pool.query('UPDATE ticket SET priority = $2, queue_position = $3 WHERE id = $1', [
      id,
      priority,
      position,
    ]);
    return id;
  }

  it('with nothing reordered, takes the lowest P (ADR-0036), then the oldest', async () => {
    const scope = await newAccount(db.pool);
    const m = await machine(scope, [repo('/src/q', 'github.com/org/q')]);
    const low = await queued(scope, 3);
    const high = await queued(scope, 1);
    const high2 = await queued(scope, 1);
    expect([await claimed(m), await claimed(m), await claimed(m)]).toEqual([high, high2, low]);
  });

  it('takes hand-ordered tickets first, then the unranked by priority; and clears the rank', async () => {
    const scope = await newAccount(db.pool);
    const m = await machine(scope, [repo('/src/q', 'github.com/org/q')]);
    const unrankedHigh = await queued(scope, 0);
    const second = await queued(scope, 3, 2);
    const first = await queued(scope, 4, 1);
    expect(await claimed(m)).toBe(first);
    expect(await claimed(m)).toBe(second);
    expect(await claimed(m)).toBe(unrankedHigh);
    const r = await db.pool.query<{ queue_position: number | null }>(
      'SELECT queue_position FROM ticket WHERE id = ANY($1::uuid[])',
      [[first, second]],
    );
    expect(r.rows.map((x) => x.queue_position)).toEqual([null, null]);
  });

  it('a machine that can’t take the first ticket takes the next one', async () => {
    const scope = await newAccount(db.pool);
    const m = await machine(scope, [repo('/src/q', 'github.com/org/q')]);
    const other = await ticket(scope, 'github.com/org/elsewhere');
    await db.pool.query('UPDATE ticket SET queue_position = 1 WHERE id = $1', [other]);
    const mine = await queued(scope, 3, 2);
    expect(await claimed(m)).toBe(mine);
  });
});

describe('claimWork and the Backlog (06 §Backlog)', () => {
  it('never claims a backlog ticket; claims it once it is moved to the queue', async () => {
    const scope = await newAccount(db.pool);
    const m = await machine(scope, [repo('/src/q', 'github.com/org/q')]);
    const t = await ticket(scope, 'github.com/org/q');
    // Most urgent and hand-ranked first: still not taken while in the backlog.
    await db.pool.query('UPDATE ticket SET priority = 0 WHERE id = $1', [t]);
    expect((await moveTicket(db.pool, scope.account_id, t, 'backlog', 'ui')).status).toBe(
      'applied',
    );
    const res = await claim(m);
    expect(res).toEqual({ status: 'no_work', reason: 'no_ready_ticket' });
    expect((await moveTicket(db.pool, scope.account_id, t, 'queue', 'ui')).status).toBe('applied');
    expect(await claimed(m)).toBe(t);
  });
});

describe('claimWork: a usage-limited machine (ADR-0050)', () => {
  it('gets no work until its usage_limited_until has passed', async () => {
    const scope = await newAccount(db.pool);
    const m = await machine(scope, [repo('/src/u', 'github.com/org/u')]);
    const t = await ticket(scope, 'github.com/org/u');
    await db.pool.query(
      "UPDATE machine SET usage_limited_until = now() + interval '1 hour' WHERE id = $1",
      [m],
    );
    expect(await claim(m)).toEqual({ status: 'no_work', reason: 'usage_limited' });
    await db.pool.query(
      "UPDATE machine SET usage_limited_until = now() - interval '1 second' WHERE id = $1",
      [m],
    );
    expect(await claimed(m)).toBe(t);
  });

  it('ADR-0051: a machine that can run Codex keeps claiming while Claude is limited', async () => {
    const scope = await newAccount(db.pool);
    const m = await machine(scope, [repo('/src/c', 'github.com/org/c')]);
    const t = await ticket(scope, 'github.com/org/c');
    await db.pool.query(
      "UPDATE machine SET usage_limited_until = now() + interval '1 hour', features = '{codex}' WHERE id = $1",
      [m],
    );
    expect(await claimed(m)).toBe(t);
  });
});
