// ADR-0047: user-level agent memories. The daemon's save (machine credential, the session's
// account), the account's list and delete, the limits, the start_session prompt of a later ticket
// of the same user (through the real engine), another user's isolation, and the gate for daemons
// without the feature. Password mode, so the real deployment's auth rules apply. Needs
// `pnpm db:up`.
import { request } from 'node:http';
import { randomUUID } from 'node:crypto';
import {
  API_PATHS,
  DAEMON_FEATURE_MEMORY,
  EnrollResponseSchema,
  EnrollmentTokenCreatedSchema,
  MEMORIES_HEADING,
  MEMORIES_PER_ACCOUNT_MAX,
  MEMORY_BODY_MAX_BYTES,
  MemorySchema,
  SaveMemoryResponseSchema,
  TicketDtoSchema,
} from '@conductor/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { InMemoryBoardBus } from '../src/contracts.js';
import type { OutboxRow } from '../src/db/types.js';
import { createEngineService } from '../src/engine/index.js';
import {
  MEMORY_FALLBACK_NOTE,
  withMemoryFeature,
  withUserMemories,
} from '../src/engine/memories.js';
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

let api: TestApi;
let a: { cookie: string; accountId: string };
let b: { cookie: string; accountId: string };
/** A machine of `a`'s account and one of `b`'s (the enroll route is rate-limited: once each). */
let mineA: Awaited<ReturnType<typeof enroll>>;
let mineB: Awaited<ReturnType<typeof enroll>>;

/** A raw request (node:http) with the public Host and no Origin, as the daemon sends. */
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
/** A bodiless DELETE posts `{}` (10-contracts); node:http needs its length set. */
const del = (path: string, who: { cookie: string }) =>
  api.send('DELETE', path, {
    headers: { cookie: who.cookie, 'content-length': '2' },
    body: {},
  });

async function createTicket(who: { cookie: string }, title = 'Feature flags') {
  const res = await api.send('POST', API_PATHS.tickets, {
    ...as(who),
    body: { title, body: 'work it', repo: 'github.com/acme/app', kind: 'work' },
  });
  expect(res.status, res.text).toBe(201);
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

/** Pin the ticket to its account's latest workflow version (what the claim does). */
async function pinLatest(ticketId: string) {
  await db.pool.query(
    'UPDATE ticket t SET workflow_version = (SELECT max(w.version) FROM workflow_definition w ' +
      'WHERE w.account_id = t.account_id AND w.id = t.workflow_id) ' +
      'WHERE t.id = $1 AND t.workflow_version IS NULL',
    [ticketId],
  );
}

/** A live session of the ticket's workflow on `machineId`. */
async function liveSession(ticketId: string, machineId: string | null, status = 'running') {
  await pinLatest(ticketId);
  const r = await db.pool.query<{ id: string }>(
    'INSERT INTO session (ticket_id, workflow_id, workflow_version, workflow_state, status, ' +
      "machine_id, account_id) SELECT $1, t.workflow_id, t.workflow_version, 'planning', $2, $3, " +
      't.account_id FROM ticket t WHERE t.id = $1 RETURNING id',
    [ticketId, status, machineId],
  );
  return r.rows[0]!.id;
}

const save = (sessionId: string, credential: string | undefined, body: Record<string, unknown>) =>
  raw('POST', API_PATHS.daemonSessionMemories(sessionId), {
    headers: credential ? { authorization: `Bearer ${credential}` } : {},
    body: JSON.stringify(body),
  });

const FLAGS = {
  name: 'local-feature-flags',
  description: 'How local feature flags work',
  body: 'Set them in appsettings.Local.json under FeatureFlags; restart IIS to pick them up.',
};

/**
 * The prompt of the first `start_session` for a fresh ticket of `who`, through the real engine:
 * the claim's queued session, then `session.assigned` on `machineId` (as gateway/claim.ts does).
 */
async function startPrompt(who: { cookie: string }, machineId: string): Promise<string> {
  const t = await createTicket(who, 'A later ticket');
  const sessionId = randomUUID();
  await pinLatest(t.id);
  await db.pool.query(
    'INSERT INTO session (id, ticket_id, workflow_id, workflow_version, status, branch) ' +
      "SELECT $1, t.id, t.workflow_id, t.workflow_version, 'queued', 'conductor/x' " +
      'FROM ticket t WHERE t.id = $2',
    [sessionId, t.id],
  );
  await db.pool.query("UPDATE ticket SET status = 'claimed' WHERE id = $1", [t.id]);
  const { engine } = createEngineService({ db: db.pool, boardBus: new InMemoryBoardBus() });
  const r = await engine.applyEvent(sessionId, {
    type: 'session.assigned',
    machine_id: machineId,
  });
  expect(r.status, JSON.stringify(r)).toBe('applied');
  const starts = await db.pool.query<OutboxRow>(
    "SELECT * FROM outbox WHERE session_id = $1 AND kind = 'start_session' ORDER BY id",
    [sessionId],
  );
  expect(starts.rows.length).toBeGreaterThan(0);
  return String((starts.rows[0]!.payload as { prompt?: unknown }).prompt);
}

beforeAll(async () => {
  api = await startApi({ db: db.pool, auth });
  a = await signIn();
  b = await signIn();
  mineA = await enroll(a);
  mineB = await enroll(b);
});

afterAll(async () => {
  await api.close();
});

describe('POST daemon save_memory', () => {
  it("stores it for the session's account; the same name again updates it", async () => {
    const t = await createTicket(a);
    const s = await liveSession(t.id, mineA.machine_id);
    const first = await save(s, mineA.credential, FLAGS);
    expect(first.status, first.text).toBe(201);
    const saved = SaveMemoryResponseSchema.parse(first.json);
    expect(saved).toMatchObject({ name: FLAGS.name, updated: false });
    const row = await db.pool.query(
      'SELECT account_id, source_ticket_id, created_by FROM user_memory WHERE id = $1',
      [saved.id],
    );
    expect(row.rows[0]).toEqual({
      account_id: a.accountId,
      source_ticket_id: t.id,
      created_by: `agent:${t.id.slice(0, 8)}`,
    });

    const again = await save(s, mineA.credential, { ...FLAGS, body: 'Now in flags.json.' });
    expect(again.status).toBe(201);
    expect(SaveMemoryResponseSchema.parse(again.json)).toEqual({
      id: saved.id,
      name: FLAGS.name,
      updated: true,
    });
    const list = MemorySchema.array().parse(
      (await api.send('GET', API_PATHS.memories, as(a))).json,
    );
    expect(list.filter((m) => m.name === FLAGS.name).map((m) => m.body)).toEqual([
      'Now in flags.json.',
    ]);
    // An account id in the body is refused, never used.
    const sneaky = await save(s, mineA.credential, { ...FLAGS, account_id: b.accountId });
    expect(sneaky.status).toBe(400);
  });

  it("401 without a credential; 404 for another account's machine or a finished session", async () => {
    const t = await createTicket(a);
    const live = await liveSession(t.id, mineA.machine_id);
    expect((await save(live, undefined, FLAGS)).status).toBe(401);
    expect((await save(live, mineB.credential, FLAGS)).status).toBe(404);
    const done = await liveSession((await createTicket(a)).id, mineA.machine_id, 'done');
    expect((await save(done, mineA.credential, FLAGS)).status).toBe(404);
    // A browser's cookie is not a machine credential.
    const cookie = await raw('POST', API_PATHS.daemonSessionMemories(live), {
      headers: { cookie: a.cookie },
      body: JSON.stringify(FLAGS),
    });
    expect(cookie.status).toBe(401);
    const forB = MemorySchema.array().parse(
      (await api.send('GET', API_PATHS.memories, as(b))).json,
    );
    expect(forB).toEqual([]);
  });

  it('400 on a bad body: a name that is not a slug, an empty or oversized body', async () => {
    const t = await createTicket(a);
    const s = await liveSession(t.id, mineA.machine_id);
    for (const bad of [
      { ...FLAGS, name: 'Has Spaces' },
      { ...FLAGS, name: '-dash' },
      { ...FLAGS, body: '   ' },
      { ...FLAGS, body: 'é'.repeat(MEMORY_BODY_MAX_BYTES / 2 + 1) },
      { name: FLAGS.name, body: FLAGS.body },
    ]) {
      expect((await save(s, mineA.credential, bad)).status, JSON.stringify(bad)).toBe(400);
    }
  });

  it('refuses a new name past the per-account limit, still updates an existing one', async () => {
    const u = await signIn();
    const m = await enroll(u);
    const t = await createTicket(u);
    const s = await liveSession(t.id, m.machine_id);
    await db.pool.query(
      'INSERT INTO user_memory (account_id, name, description, body) ' +
        "SELECT $1, 'm-' || g, 'd', 'b' FROM generate_series(1, $2) g",
      [u.accountId, MEMORIES_PER_ACCOUNT_MAX],
    );
    const full = await save(s, m.credential, FLAGS);
    expect([full.status, full.json.error?.code]).toEqual([409, 'memory_limit']);
    expect((await save(s, m.credential, { ...FLAGS, name: 'm-1' })).status).toBe(201);
  });
});

describe('the account lists and deletes its own memories', () => {
  it("GET newest first; DELETE removes it; another account's id is 404", async () => {
    const u = await signIn();
    const m = await enroll(u);
    const s = await liveSession((await createTicket(u)).id, m.machine_id);
    expect((await save(s, m.credential, { ...FLAGS, name: 'older' })).status).toBe(201);
    expect((await save(s, m.credential, { ...FLAGS, name: 'newer' })).status).toBe(201);
    const list = MemorySchema.array().parse(
      (await api.send('GET', API_PATHS.memories, as(u))).json,
    );
    expect(list.map((x) => x.name)).toEqual(['newer', 'older']);
    const id = list[1]!.id;
    expect((await del(API_PATHS.memory(id), b)).status).toBe(404);
    expect((await del(API_PATHS.memory('nope'), u)).status).toBe(404);
    expect((await del(API_PATHS.memory(id), u)).status).toBe(204);
    expect((await del(API_PATHS.memory(id), u)).status).toBe(404);
    const after = MemorySchema.array().parse(
      (await api.send('GET', API_PATHS.memories, as(u))).json,
    );
    expect(after.map((x) => x.name)).toEqual(['newer']);
    expect((await api.send('GET', API_PATHS.memories)).status).toBe(401);
  });
});

describe('start_session carries the memories', () => {
  it("a later ticket of the same user gets them; another user's ticket does not", async () => {
    const t = await createTicket(a);
    const s = await liveSession(t.id, mineA.machine_id);
    const memo = { ...FLAGS, name: 'iis-reset', body: 'Run iisreset after changing flags.' };
    expect((await save(s, mineA.credential, memo)).status).toBe(201);

    const later = await startPrompt(a, mineA.machine_id);
    expect(later).toContain(MEMORIES_HEADING);
    expect(later).toContain(`### iis-reset: ${memo.description}`);
    expect(later).toContain('Run iisreset after changing flags.');

    const otherUser = await startPrompt(b, mineB.machine_id);
    expect(otherUser).not.toContain(MEMORIES_HEADING);
    expect(otherUser).not.toContain('iisreset');
  });

  it('withUserMemories leaves a payload alone for an account without memories', async () => {
    const u = await signIn();
    const payload = { prompt: 'Do it.', tools: ['read'] };
    expect(await withUserMemories(db.pool, payload, u.accountId)).toBe(payload);
  });

  it("drops the memory tool for a daemon that can't save, with a note", async () => {
    const payload = { prompt: 'Plan it.', tools: ['read', 'memory'] };
    expect(await withMemoryFeature(db.pool, payload, `machine:${mineB.machine_id}`)).toEqual({
      prompt: 'Plan it.' + MEMORY_FALLBACK_NOTE,
      tools: ['read'],
    });
    await db.pool.query('UPDATE machine SET features = $2 WHERE id = $1', [
      mineB.machine_id,
      [DAEMON_FEATURE_MEMORY],
    ]);
    expect(await withMemoryFeature(db.pool, payload, `machine:${mineB.machine_id}`)).toBe(payload);
    const none = { prompt: 'x', tools: ['read'] };
    expect(await withMemoryFeature(db.pool, none, 'machine:nope')).toBe(none);
  });
});
