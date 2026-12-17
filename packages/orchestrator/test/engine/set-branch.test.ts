import { StartSessionPayloadSchema } from '@conductor/shared';
import { describe, expect, it } from 'vitest';
import { setSessionBranch } from '../../src/api/session-branch.js';
import { InMemoryBoardBus } from '../../src/contracts.js';
import type { OutboxRow } from '../../src/db/types.js';
import { createEngineService } from '../../src/engine/index.js';
import { useTestDatabase } from '../db.js';
import { MACHINE, ScriptedApply, assignScript, seedSession } from './fixtures.js';

// 10-contracts §Set branch: after an agent's `set_branch`, the engine's later commands carry the
// new name (it reads `session.branch` on every apply). Needs `pnpm db:up`.

const db = useTestDatabase();

describe('setSessionBranch then the next command', () => {
  it('start_session carries the renamed branch', async () => {
    const { sessionId, branch } = await seedSession(db.pool);
    const res = await setSessionBranch(db.pool, {
      sessionId,
      machineId: null,
      from: branch,
      to: 'feature/health-check',
    });
    expect(res).toMatchObject({ ok: true, branch: 'feature/health-check' });

    const script = new ScriptedApply();
    script.on('session.assigned', assignScript);
    const { engine } = createEngineService({
      db: db.pool,
      boardBus: new InMemoryBoardBus(),
      now: () => new Date('2026-12-17T12:00:00.000Z'),
      apply: script.apply,
    });
    const applied = await engine.applyEvent(sessionId, {
      type: 'session.assigned',
      machine_id: MACHINE,
    });
    expect(applied.status).toBe('applied');
    const rows = await db.pool.query<OutboxRow>(
      "SELECT * FROM outbox WHERE session_id = $1 AND kind = 'start_session'",
      [sessionId],
    );
    expect(rows.rows).toHaveLength(1);
    expect(StartSessionPayloadSchema.parse(rows.rows[0]!.payload).branch).toBe(
      'feature/health-check',
    );
  });
});
