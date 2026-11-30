// ADR-0047 E2E: an agent saves a user-level memory and a later ticket's agent gets it. The same
// stack as pages.e2e.test.ts (Postgres, the real orchestrator and daemon bins, the fake Claude),
// its own database and fixture repo, on conductor v4 saved again with planning's Memory turned on
// (the `memory` tool).
//
// Ticket 1's fake planner calls `save_memory` (the daemon posts it with its credential), then
// asks for approval. Ticket 2's fake planner puts its whole first prompt ("$answer") in its plan,
// so the plan shows what the agent was given: the memory, under "## Your saved memories". Another
// user's isolation needs two accounts (password mode): api.memories.test.ts covers it.
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Api, BoardWatcher } from './harness/api.js';
import { createFixtureRepo } from './harness/fixture-repo.js';
import { REPO_ROOT, SETUP_TIMEOUT_MS, Stack } from './harness/stack.js';

const SKIP = process.env.E2E_REAL_CLAUDE === '1';

interface Def {
  id: string;
  version: number;
  states: Record<string, Record<string, unknown>>;
}
const CONDUCTOR_V4 = JSON.parse(
  readFileSync(join(REPO_ROOT, 'docs/design/workflows/conductor.v4.json'), 'utf8'),
) as Def;
/** conductor v4 with planning's Memory on. */
const WITH_MEMORY: Def = (() => {
  const def = structuredClone(CONDUCTOR_V4);
  def.states.planning!.tools = ['read', 'memory'];
  return def;
})();

const MEMORY = {
  name: 'local-feature-flags',
  description: 'How local feature flags work',
  body: 'Set them in appsettings.Local.json under FeatureFlags, then run iisreset.',
};
const ask = (plan: string) => ({
  complete_state: { plan, summary: 'plan' },
  transition: 'plan_needs_approval',
  reason: 'Is this right?',
});
const SCENARIOS = {
  remember: {
    turns: [
      [{ say: 'Saving what Ben told me.' }, { tool: 'save_memory', args: MEMORY }, ask('1. Done.')],
    ],
  },
  recall: { turns: [[ask('$answer')]] },
};

let stack: Stack;
let api: Api;
let board: BoardWatcher;
let repo: string;

beforeAll(async () => {
  if (SKIP) return;
  stack = new Stack();
  mkdirSync(stack.scenarioDir);
  for (const [name, s] of Object.entries(SCENARIOS)) {
    writeFileSync(join(stack.scenarioDir, `${name}.json`), JSON.stringify(s));
  }
  repo = createFixtureRepo(stack.fixtureRepo);
  try {
    await stack.start();
  } catch (err) {
    console.error(stack.logs());
    throw err;
  }
  api = new Api(stack.baseUrl);
  board = new BoardWatcher(stack.baseUrl);
  await api.saveWorkflow(WITH_MEMORY);
  await stack.waitForDaemon(async () =>
    (await api.machines()).find((m) => m.id === stack.machineId && m.status === 'online'),
  );
}, SETUP_TIMEOUT_MS);

afterAll(async () => {
  board?.close();
  await stack?.stop();
}, 60_000);

beforeEach(({ onTestFailed }) => {
  onTestFailed(() => {
    console.error(`E2E failure: process logs\n${stack.logs()}`);
  });
});

/** The ticket's planning result, once it waits on the plan approval. */
async function plannedOf(title: string, scenario: string): Promise<string> {
  const t = await api.createTicket({
    title,
    body: `Plan it.\n\nfake-scenario: ${scenario}`,
    repo,
    kind: 'personal',
  });
  await board.card(
    t.id,
    'the plan to approve',
    (c) => c.column === 'needs_input' && c.input_request !== null,
  );
  const r = await stack.db.pool.query<{ context: { planning?: { plan?: string } } }>(
    'SELECT context FROM session WHERE ticket_id = $1 ORDER BY created_at DESC LIMIT 1',
    [t.id],
  );
  return r.rows[0]?.context.planning?.plan ?? '';
}

describe.skipIf(SKIP)('ADR-0047 memories (fake Claude, Rust daemon)', () => {
  it("one ticket's agent saves a memory; a later ticket's agent gets it in its prompt", async () => {
    // Before anything is saved, a prompt carries no memories.
    expect(await plannedOf('Before', 'recall')).not.toContain('## Your saved memories');

    await plannedOf('Feature flags', 'remember');
    const rows = await stack.db.pool.query<{ name: string; body: string }>(
      'SELECT name, body FROM user_memory',
    );
    expect(rows.rows).toEqual([{ name: MEMORY.name, body: MEMORY.body }]);

    const later = await plannedOf('Another ticket', 'recall');
    expect(later).toContain('## Your saved memories');
    expect(later).toContain(`### ${MEMORY.name}: ${MEMORY.description}`);
    expect(later).toContain(MEMORY.body);
  });
});
