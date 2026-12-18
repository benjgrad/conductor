// 10-contracts §Set branch: the daemon's side of an agent's `set_branch` (a compare-and-set of
// `session.branch` while the branch is unpublished). Password mode, so the machine-credential and
// session rules of the real deployment apply. Needs `pnpm db:up`.
import { request } from 'node:http';
import {
  API_PATHS,
  CONDUCTOR_V4_DEF,
  EnrollResponseSchema,
  EnrollmentTokenCreatedSchema,
  PR_CONTEXT_KEY,
  SetBranchResponseSchema,
  TicketDtoSchema,
} from '@conductor/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  HTTPS_URL,
  cookieOf,
  createUser,
  passwordAuth,
  startApi,
  type Res,
  type TestApi,
} from './auth/helpers.js';
import { useTestDatabase } from './db.js';

const db = useTestDatabase();
const PASSWORD = 'correct horse battery staple';
const auth = passwordAuth(HTTPS_URL);
const WORKFLOW = 'conductor_set_branch_test';

let api: TestApi;
let a: { cookie: string; accountId: string };
/** Two machines of `a`'s account, enrolled once (the enroll route is rate-limited). */
let mine: Awaited<ReturnType<typeof enroll>>;
let other: Awaited<ReturnType<typeof enroll>>;
let n = 0;

/** A raw request (node:http) with the public Host and Origin; a header set to '' is left out. */
function raw(
  method: string,
  path: string,
  opts: { headers?: Record<string, string>; body?: string } = {},
): Promise<Res> {
  return new Promise((resolve, reject) => {
    const req = request(
      {
        host: '127.0.0.1',
        port: api.port,
        agent: false,
        method,
        path,
        headers: Object.fromEntries(
          Object.entries({
            host: auth.mode === 'password' ? auth.publicHost : '',
            origin: HTTPS_URL,
            ...(opts.body !== undefined
              ? {
                  'content-type': 'application/json',
                  'content-length': String(Buffer.byteLength(opts.body)),
                }
              : {}),
            ...opts.headers,
          }).filter(([, v]) => v !== ''),
        ),
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (d: Buffer) => chunks.push(d));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json: Res['json'] = {};
          try {
            json = JSON.parse(text) as Res['json'];
          } catch {
            // not JSON
          }
          resolve({ status: res.statusCode ?? 0, headers: res.headers, text, json });
        });
      },
    );
    req.on('error', reject);
    req.end(opts.body);
  });
}

async function signIn(): Promise<{ cookie: string; accountId: string }> {
  const u = await createUser(db.pool, { password: PASSWORD });
  const res = await api.send('POST', API_PATHS.authLogin, {
    body: { email: u.email, password: PASSWORD },
  });
  expect(res.status).toBe(200);
  return { cookie: cookieOf(res), accountId: u.accountId };
}

const as = (who: { cookie: string }) => ({ headers: { cookie: who.cookie } });

async function createTicket(repo = 'github.com/acme/app') {
  const res = await api.send('POST', API_PATHS.tickets, {
    ...as(a),
    body: { title: 'Fix it', body: 'fix', repo, kind: 'personal' },
  });
  return TicketDtoSchema.parse(res.json);
}

async function enroll(who: { cookie: string }) {
  const t = await api.send('POST', API_PATHS.machineEnrollmentTokens, { ...as(who), body: {} });
  const { token } = EnrollmentTokenCreatedSchema.parse(t.json);
  const e = await api.send('POST', API_PATHS.machinesEnroll, {
    body: { token, hostname: 'h', os: 'linux', arch: 'x64', daemon_version: '0.1.0' },
  });
  expect(e.status).toBe(201);
  return EnrollResponseSchema.parse(e.json);
}

/** A session of `ticketId` on `branch` (a fresh unique one by default); returns its id and branch. */
async function session(
  ticketId: string,
  o: { status?: string; branch?: string; context?: Record<string, unknown> } = {},
) {
  const branch = o.branch ?? `conductor/fix-it-${++n}`;
  const r = await db.pool.query<{ id: string }>(
    'INSERT INTO session (ticket_id, workflow_id, workflow_version, workflow_state, status, ' +
      'machine_id, account_id, branch, context) ' +
      "SELECT $1, $4, 1, 'implementing', $2, $3, t.account_id, $5, $6 " +
      'FROM ticket t WHERE t.id = $1 RETURNING id',
    [
      ticketId,
      o.status ?? 'running',
      mine.machine_id,
      WORKFLOW,
      branch,
      JSON.stringify(o.context ?? {}),
    ],
  );
  return { sid: r.rows[0]!.id, branch };
}

const branchOf = async (sid: string) =>
  (await db.pool.query<{ branch: string }>('SELECT branch FROM session WHERE id = $1', [sid]))
    .rows[0]!.branch;

const setBranch = (sid: string, body: Record<string, unknown>, credential = mine.credential) =>
  raw('POST', API_PATHS.daemonSessionBranch(sid), {
    headers: { origin: '', ...(credential ? { authorization: `Bearer ${credential}` } : {}) },
    body: JSON.stringify(body),
  });

beforeAll(async () => {
  const def = structuredClone(CONDUCTOR_V4_DEF) as unknown as { id: string };
  def.id = WORKFLOW;
  await db.pool.query(
    'INSERT INTO workflow_definition (id, version, definition) VALUES ($1, 1, $2)',
    [WORKFLOW, JSON.stringify(def)],
  );
  api = await startApi({ db: db.pool, auth });
  a = await signIn();
  mine = await enroll(a);
  other = await enroll(a);
});

afterAll(async () => {
  await api.close();
});

describe('POST daemon session branch', () => {
  it('moves session.branch from `from` to `to` and answers the new name', async () => {
    const { sid, branch } = await session((await createTicket()).id);
    const res = await setBranch(sid, { from: branch, to: 'feature/login-fix' });
    expect(res.status, res.text).toBe(200);
    expect(SetBranchResponseSchema.parse(res.json)).toEqual({ branch: 'feature/login-fix' });
    expect(await branchOf(sid)).toBe('feature/login-fix');
    // Again, from the new name: allowed while still unpublished.
    const again = await setBranch(sid, { from: 'feature/login-fix', to: 'feature/login' });
    expect(again.status, again.text).toBe(200);
    expect(await branchOf(sid)).toBe('feature/login');
  });

  it('the same name is a no-op', async () => {
    const { sid, branch } = await session((await createTicket()).id);
    const res = await setBranch(sid, { from: branch, to: branch });
    expect(res.status, res.text).toBe(200);
    expect(await branchOf(sid)).toBe(branch);
  });

  it('401 without a credential; 404 for another machine, a finished session or a bad id', async () => {
    const t = await createTicket();
    const { sid, branch } = await session(t.id);
    expect((await setBranch(sid, { from: branch, to: 'x' }, '')).status).toBe(401);
    expect((await setBranch(sid, { from: branch, to: 'x' }, other.credential)).status).toBe(404);
    const done = await session(t.id, { status: 'done' });
    expect((await setBranch(done.sid, { from: done.branch, to: 'x' })).status).toBe(404);
    expect((await setBranch('nope', { from: branch, to: 'x' })).status).toBe(404);
    expect(await branchOf(sid)).toBe(branch);
  });

  it('400 for an unsafe name', async () => {
    const { sid, branch } = await session((await createTicket()).id);
    for (const to of ['-x', 'a..b', 'a/', 'x.lock', 'a b', '']) {
      const res = await setBranch(sid, { from: branch, to });
      expect(res.status, to).toBe(400);
    }
    expect(await branchOf(sid)).toBe(branch);
  });

  it("409 branch_changed when `from` isn't the session's branch", async () => {
    const { sid, branch } = await session((await createTicket()).id);
    const res = await setBranch(sid, { from: 'conductor/other', to: 'feature/x' });
    expect(res.status).toBe(409);
    expect(res.json).toMatchObject({ error: { code: 'branch_changed' } });
    expect(await branchOf(sid)).toBe(branch);
  });

  it('409 pr_open once a PR is open for the session', async () => {
    const { sid, branch } = await session((await createTicket()).id, {
      context: { [PR_CONTEXT_KEY]: { pr_url: 'https://github.com/acme/app/pull/7' } },
    });
    const res = await setBranch(sid, { from: branch, to: 'feature/x' });
    expect(res.status).toBe(409);
    expect(res.json).toMatchObject({ error: { code: 'pr_open' } });
    expect(await branchOf(sid)).toBe(branch);
  });

  it('409 branch_shared for a branch an earlier session of the ticket ran on (a reopen)', async () => {
    const t = await createTicket();
    const earlier = await session(t.id, { status: 'done' });
    const { sid } = await session(t.id, { branch: earlier.branch });
    const res = await setBranch(sid, { from: earlier.branch, to: 'feature/x' });
    expect(res.status).toBe(409);
    expect(res.json).toMatchObject({ error: { code: 'branch_shared' } });
    expect(await branchOf(sid)).toBe(earlier.branch);
  });

  it("409 branch_taken for another live session's branch on the same repo, not another repo's", async () => {
    await session((await createTicket('github.com/acme/app')).id, { branch: 'feature/taken' });
    const { sid, branch } = await session((await createTicket('GitHub.com/Acme/App')).id);
    const res = await setBranch(sid, { from: branch, to: 'feature/taken' });
    expect(res.status).toBe(409);
    expect(res.json).toMatchObject({ error: { code: 'branch_taken' } });
    const elsewhere = await session((await createTicket('github.com/acme/other')).id);
    const ok = await setBranch(elsewhere.sid, { from: elsewhere.branch, to: 'feature/taken' });
    expect(ok.status, ok.text).toBe(200);
  });
});
