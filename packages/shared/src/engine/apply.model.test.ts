import { describe, expect, it } from 'vitest';
import { ROUTINE_V1, ROUTINE_V1_DEF } from '../workflow/routine.js';
import { WorkflowDefinitionSchema, type WorkflowDefinition } from '../workflow/schema.js';
import { freshSnapshot, Harness, QA_PR_URL, qaDefinition } from './apply.testkit.js';
import type { Effect, SessionSnapshot } from './types.js';

// ADR-0032 amendment: a schedule's model reaches its tickets (`ticket.model`), and the ticket's
// agent states start on it. Unset: the state's own model, or none (unchanged behaviour).

function withModel(def: WorkflowDefinition, model: string | null | undefined): SessionSnapshot {
  const s = freshSnapshot(def);
  return model === undefined ? s : { ...s, ticket: { ...s.ticket, model } };
}

function starts(h: Harness): Extract<Effect, { type: 'start_session' }>[] {
  return h.last.effects.filter(
    (e): e is Extract<Effect, { type: 'start_session' }> => e.type === 'start_session',
  );
}

function firstStart(def: WorkflowDefinition, model: string | null | undefined) {
  const h = new Harness(def, withModel(def, model));
  h.run({ type: 'session.assigned', machine_id: 'mbp-ben' });
  const s = starts(h);
  expect(s).toHaveLength(1);
  return s[0]!;
}

/** `routine` with its agent state pinned to a model. */
function routineOn(model: string): WorkflowDefinition {
  const running = { ...ROUTINE_V1.states['running'], model };
  return WorkflowDefinitionSchema.parse({
    ...ROUTINE_V1,
    states: { ...ROUTINE_V1.states, running },
  });
}

describe('ticket.model (a schedule model)', () => {
  it('starts the agent on the ticket model', () => {
    expect(firstStart(ROUTINE_V1_DEF, 'haiku').model).toBe('haiku');
  });

  it('no ticket model: no model on the start (the default), as before', () => {
    expect('model' in firstStart(ROUTINE_V1_DEF, null)).toBe(false);
    expect('model' in firstStart(ROUTINE_V1_DEF, undefined)).toBe(false);
  });

  it("no ticket model: the state's own model, as before", () => {
    expect(firstStart(routineOn('opus'), null).model).toBe('opus');
  });

  it("the ticket model wins over the state's own", () => {
    expect(firstStart(routineOn('opus'), 'haiku').model).toBe('haiku');
  });

  it('an answer back into the agent state starts on the ticket model again', () => {
    const h = new Harness(ROUTINE_V1_DEF, withModel(ROUTINE_V1_DEF, 'haiku')).claimAndStart();
    h.run({
      type: 'agent.complete_state',
      transition: 'needs_decision',
      reason: 'Which channel?',
      result: { report: 'r' },
    });
    expect(h.snap.workflow_state).toBe('needs_input');
    h.run({ type: 'human.transition', name: 'answer', text: '#general', actor: 'ui' });
    expect(starts(h).map((s) => s.model)).toEqual(['haiku']);
  });

  it('a QA start keeps its own model', () => {
    const def = qaDefinition();
    const h = new Harness(def, withModel(def, 'haiku')).claimAndStart();
    h.run({
      type: 'agent.complete_state',
      transition: 'pr_ready',
      reason: 'done',
      result: { summary: 's' },
    });
    h.cmdExit(0);
    h.run({
      type: 'action.completed',
      command_id: h.newId(),
      action: 'open_pr',
      result: { pr_url: QA_PR_URL },
      error: null,
    });
    expect(h.snap.workflow_state).toBe('in_qa');
    expect(starts(h).map((s) => s.model)).toEqual(['opus']);
  });
});
