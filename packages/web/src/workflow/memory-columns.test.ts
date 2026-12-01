import { CONDUCTOR_V4_DEF, validateWorkflow, type AgentState } from '@conductor/shared';
import { describe, expect, it } from 'vitest';
import { memoryOf, setMemory } from './columns.js';
import { diffVersions } from './version-diff.js';

// ADR-0047: the builder's "Memory" toggle (ColumnEditor's MemoryFields).

describe('setMemory', () => {
  it('on adds the memory tool, off removes it, and the definition stays valid', () => {
    const def = CONDUCTOR_V4_DEF;
    expect(memoryOf(def, 'implementing')).toBe(false);
    const on = setMemory(def, 'implementing', true);
    expect(memoryOf(on, 'implementing')).toBe(true);
    expect((on.states.implementing as AgentState).tools).toEqual([
      ...((def.states.implementing as AgentState).tools ?? []),
      'memory',
    ]);
    expect(validateWorkflow(on).ok).toBe(true);
    // Turning it on twice doesn't list it twice.
    expect(setMemory(on, 'implementing', true)).toEqual(on);
    expect(setMemory(on, 'implementing', false).states.implementing).toEqual(
      def.states.implementing,
    );
  });

  it('on a state without tools, off leaves no tools key', () => {
    const def = structuredClone(CONDUCTOR_V4_DEF);
    const planning = def.states.planning as AgentState;
    delete planning.tools;
    const round = setMemory(setMemory(def, 'planning', true), 'planning', false);
    expect(round.states.planning).toEqual(planning);
    expect(memoryOf(def, 'no-such-column')).toBe(false);
  });

  it('the version diff names the change', () => {
    const on = setMemory(CONDUCTOR_V4_DEF, 'planning', true);
    const lines = diffVersions(CONDUCTOR_V4_DEF, on).flatMap((c) => ('lines' in c ? c.lines : []));
    expect(lines).toContain('Agents save memories: off → on');
  });
});
