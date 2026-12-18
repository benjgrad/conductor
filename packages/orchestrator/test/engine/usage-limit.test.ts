// ADR-0050: a Claude usage limit through the real EngineService and sweep. `agent.usage_limited`
// pauses the session, fences it and marks its machine limited; the sweep resumes it once
// `resume_at` has passed (`pause.elapsed`), and clears a stale one. Needs `pnpm db:up`.
import {
  AGENT_RUNTIME_AVOID_KEY,
  pausedMarkOf,
  USAGE_LIMIT_BUFFER_MS,
  USAGE_LIMIT_RESUME_TEXT,
} from '@conductor/shared';
import { beforeEach, describe, expect, it } from 'vitest';
import { InMemoryBoardBus, InMemoryOutputBus } from '../../src/contracts.js';
import type { SessionRow } from '../../src/db/types.js';
import { createEngineService } from '../../src/engine/index.js';
import { duePauses, USAGE_LIMIT_RESUMED_NOTE } from '../../src/engine/sweep.js';
import { useTestDatabase } from '../db.js';
import { MACHINE, seedSession } from './fixtures.js';

const db = useTestDatabase();
let t = new Date('2026-12-16T12:00:00.000Z').getTime();
const now = () => new Date(t);
const HOUR = 3_600_000;

let outputBus = new InMemoryOutputBus();
const make = () =>
  createEngineService({ db: db.pool, boardBus: new InMemoryBoardBus(), now, outputBus });

beforeEach(async () => {
  t += 10 * 24 * HOUR; // every test runs later than the last one's pauses
  outputBus = new InMemoryOutputBus();
  await db.pool.query("UPDATE machine SET usage_limited_until = NULL, features = '{}'");
});

const session = async (id: string) =>
  (await db.pool.query<SessionRow>('SELECT * FROM session WHERE id = $1', [id])).rows[0]!;
const limitedUntil = async () =>
  (
    await db.pool.query<{ usage_limited_until: Date | null }>(
      'SELECT usage_limited_until FROM machine WHERE id = $1',
      [MACHINE],
    )
  ).rows[0]!.usage_limited_until;

/** An m1_basic session whose agent runs on MACHINE. */
async function running(): Promise<string> {
  const { sessionId, branch } = await seedSession(db.pool);
  const engine = make();
  await engine.engine.applyEvent(sessionId, { type: 'session.assigned', machine_id: MACHINE });
  const s = await session(sessionId);
  await engine.engine.applyEvent(sessionId, {
    type: 'session.started',
    command_id: s.agent_command_id!,
    worktree_path: '/wt',
    branch,
    port_range: { base: 41000, count: 10 },
  });
  expect((await session(sessionId)).status).toBe('running');
  return sessionId;
}

const reset = () => new Date(t + 2 * HOUR).toISOString();

describe('agent.usage_limited (ADR-0050)', () => {
  it('pauses the session, fences it and marks its machine limited until the window resets', async () => {
    const id = await running();
    const before = await session(id);
    const res = await make().engine.applyEvent(id, {
      type: 'agent.usage_limited',
      resets_at: reset(),
      limit_type: 'five_hour',
      message: 'Claude AI usage limit reached',
    });
    expect(res.status).toBe('applied');
    const s = await session(id);
    expect(s.status).toBe('paused');
    expect(Number(s.fencing_token)).toBeGreaterThan(Number(before.fencing_token));
    const resumeAt = new Date(Date.parse(reset()) + USAGE_LIMIT_BUFFER_MS);
    expect(pausedMarkOf(s.context)).toMatchObject({
      cause: 'usage_limit',
      resume_at: resumeAt.toISOString(),
    });
    expect(await limitedUntil()).toEqual(resumeAt);
  });
});

// ADR-0051 regression (docs/reports/2026-12-18-codex-fallback-not-taken.md): the same Claude limit
// on a machine whose daemon can run Codex and reports it as an alternative restarts the state on
// Codex; with no alternative (a daemon that didn't enable Codex, as on 2026-12-18) it pauses.
describe('agent.usage_limited with Codex available vs unavailable (ADR-0051)', () => {
  const CLAUDE_CONVERSATION = 'claude-conv-1';

  /** `running()` with a Claude conversation, on a machine with these daemon features. */
  async function runningOn(features: string[]): Promise<string> {
    await db.pool.query('UPDATE machine SET features = $2 WHERE id = $1', [MACHINE, features]);
    const id = await running();
    await make().engine.applyEvent(id, {
      type: 'agent.claude_session_id',
      claude_session_id: CLAUDE_CONVERSATION,
      runtime: 'claude',
    });
    expect((await session(id)).claude_session_id).toBe(CLAUDE_CONVERSATION);
    return id;
  }
  const limit = (alternatives: ('claude' | 'codex')[] | undefined) => ({
    type: 'agent.usage_limited' as const,
    resets_at: reset(),
    limit_type: 'five_hour',
    message: 'Claude usage limit reached (five_hour)',
    runtime: 'claude' as const,
    ...(alternatives !== undefined ? { alternatives } : {}),
  });
  const starts = async (id: string) =>
    (
      await db.pool.query<{ target: string; payload: Record<string, unknown> }>(
        "SELECT target, payload FROM outbox WHERE session_id = $1 AND kind = 'start_session' " +
          'ORDER BY id',
        [id],
      )
    ).rows;
  const resets = async (id: string) =>
    (
      await db.pool.query<{ payload: Record<string, unknown> }>(
        "SELECT payload FROM event WHERE session_id = $1 AND type = 'conversation.reset'",
        [id],
      )
    ).rows.map((r) => r.payload);

  it('Codex available: a fresh Codex conversation, the avoid marker, the machine not marked', async () => {
    const id = await runningOn(['codex']);
    const before = await starts(id);
    const res = await make().engine.applyEvent(id, limit(['codex']));
    expect(res.status).toBe('applied');
    const s = await session(id);
    expect(s.status).not.toBe('paused');
    expect(s.claude_session_id).toBeNull();
    expect(s.context[AGENT_RUNTIME_AVOID_KEY]).toEqual({
      runtime: 'claude',
      until: new Date(reset()).toISOString(),
    });
    const after = await starts(id);
    expect(after).toHaveLength(before.length + 1);
    const restart = after.at(-1)!;
    expect(restart.target).toBe(`machine:${MACHINE}`);
    expect(restart.payload.agent_runtime).toBe('codex');
    expect(restart.payload.resume_claude_session_id ?? null).toBeNull();
    expect(await resets(id)).toEqual([
      { claude_session_id: CLAUDE_CONVERSATION, reason: 'rate_limited' },
    ]);
    expect(await limitedUntil()).toBeNull();
  });

  it('Codex unavailable (no alternative): paused until the reset, the machine marked', async () => {
    // A daemon without the codex feature sends an empty list, which the wire drops (absent).
    const id = await runningOn([]);
    const before = await starts(id);
    expect((await make().engine.applyEvent(id, limit(undefined))).status).toBe('applied');
    const s = await session(id);
    expect(s.status).toBe('paused');
    expect(s.claude_session_id).toBe(CLAUDE_CONVERSATION);
    const resumeAt = new Date(Date.parse(reset()) + USAGE_LIMIT_BUFFER_MS);
    expect(pausedMarkOf(s.context)).toMatchObject({
      cause: 'usage_limit',
      resume_at: resumeAt.toISOString(),
    });
    expect(s.context[AGENT_RUNTIME_AVOID_KEY]).toBeUndefined();
    expect(await starts(id)).toHaveLength(before.length);
    expect(await resets(id)).toEqual([]);
    expect(await limitedUntil()).toEqual(resumeAt);
  });

  it('a Codex machine whose alternative is gone (Codex limited too) pauses as well', async () => {
    const id = await runningOn(['codex']);
    await make().engine.applyEvent(id, limit([]));
    const s = await session(id);
    expect(s.status).toBe('paused');
    expect(pausedMarkOf(s.context)).toMatchObject({ cause: 'usage_limit' });
    expect(await resets(id)).toEqual([]);
  });
});

describe('the sweep resumes a usage-limit pause (ADR-0050)', () => {
  async function limited(): Promise<{ id: string; resumeAt: Date }> {
    const id = await running();
    await make().engine.applyEvent(id, {
      type: 'agent.usage_limited',
      resets_at: reset(),
      limit_type: null,
      message: 'limit',
    });
    return { id, resumeAt: new Date(Date.parse(reset()) + USAGE_LIMIT_BUFFER_MS) };
  }

  it('nothing before resume_at; then queued, pinned, with the resume text and a note', async () => {
    const { id, resumeAt } = await limited();
    await make().sweepOnce();
    expect((await session(id)).status).toBe('paused');

    t = resumeAt.getTime();
    const stats = await make().sweepOnce();
    expect(stats.applied).toBeGreaterThanOrEqual(1);
    const s = await session(id);
    expect(s.status).toBe('queued');
    expect(s.machine_id).toBeNull();
    expect(s.pending_answer).toMatchObject({ answer: USAGE_LIMIT_RESUME_TEXT });
    expect(pausedMarkOf(s.context)).toMatchObject({
      machine_id: MACHINE,
      resumed: true,
    });
    expect(outputBus.snapshot(id).map((c) => c.text)).toContain(USAGE_LIMIT_RESUMED_NOTE);
  });

  it('a stale resume_at is cleared, not fired again', async () => {
    const { id, resumeAt } = await limited();
    // Something moved the mark's resume_at without apply (e.g. an older pause's leftover).
    await db.pool.query(
      "UPDATE session SET context = jsonb_set(context, '{__paused,cause}', '\"operator\"') " +
        'WHERE id = $1',
      [id],
    );
    t = resumeAt.getTime();
    const stats = await make().sweepOnce();
    expect(stats.ignored).toBeGreaterThanOrEqual(1);
    const s = await session(id);
    expect(s.status).toBe('paused');
    expect(pausedMarkOf(s.context)?.resume_at).toBeNull();
  });

  it('a session a human resumed meanwhile is left alone', async () => {
    const { id, resumeAt } = await limited();
    await make().engine.applyEvent(id, { type: 'operator.resume' });
    t = resumeAt.getTime();
    await make().sweepOnce();
    expect((await session(id)).status).toBe('queued');
  });

  it('resumes the most urgent tickets first: queue position, then priority, then resume_at', async () => {
    const setTicket = (id: string, priority: number, queuePosition: number | null) =>
      db.pool.query(
        'UPDATE ticket SET priority = $2, queue_position = $3 WHERE id = (SELECT ticket_id FROM session WHERE id = $1)',
        [id, priority, queuePosition],
      );
    const p3 = await limited();
    const p0 = await limited();
    const p1Early = await limited();
    const p1Late = await limited();
    const ranked = await limited();
    await setTicket(p3.id, 3, null);
    await setTicket(p0.id, 0, null);
    await setTicket(p1Early.id, 1, null);
    await setTicket(p1Late.id, 1, null);
    await setTicket(ranked.id, 4, 1); // a hand-set rank beats priority, as in the claim
    await db.pool.query(
      "UPDATE session SET context = jsonb_set(context, '{__paused,resume_at}', to_jsonb($2::text)) WHERE id = $1",
      [p1Late.id, new Date(p1Late.resumeAt.getTime() + 1000).toISOString()],
    );

    t = p1Late.resumeAt.getTime() + 1000;
    const mine = new Set([p3.id, p0.id, p1Early.id, p1Late.id, ranked.id]);
    const order = (await duePauses(db.pool, now(), 1000))
      .map((r) => r.id)
      .filter((id) => mine.has(id));
    expect(order).toEqual([ranked.id, p0.id, p1Early.id, p1Late.id, p3.id]);
    // A batch cut short leaves the least urgent for the next tick.
    expect((await duePauses(db.pool, now(), 1)).map((r) => r.id)).toEqual([ranked.id]);
  });
});
