import { describe, expect, it } from 'vitest';
import { stableJson } from './diff.js';
import { applyJsonPatch, JsonPatchSchema, type JsonPatchOp } from './patch.js';

const doc = () => ({
  budget: { usd: 10, minutes: 240, max_loop_retries: 3 },
  states: { implementing: { type: 'agent', prompt: 'Do it' } },
  columns: ['a', 'b'],
  'a/b': { '~x': 1 },
});

const ok = (ops: JsonPatchOp[], input: unknown = doc()) => {
  const res = applyJsonPatch(input, ops);
  if (!res.ok) throw new Error(res.message);
  return res.value as ReturnType<typeof doc> & Record<string, unknown>;
};
const err = (ops: JsonPatchOp[]) => {
  const res = applyJsonPatch(doc(), ops);
  if (res.ok) throw new Error('expected a failure');
  return res;
};

describe('applyJsonPatch (RFC 6902)', () => {
  it('replace, add and remove change only their paths', () => {
    const before = doc();
    const out = ok(
      [
        { op: 'add', path: '/states/implementing/timeout', value: '4h' },
        { op: 'replace', path: '/budget/minutes', value: 480 },
        { op: 'remove', path: '/budget/usd' },
      ],
      before,
    );
    expect(out.states.implementing).toEqual({ type: 'agent', prompt: 'Do it', timeout: '4h' });
    expect(out.budget).toEqual({ minutes: 480, max_loop_retries: 3 });
    expect(stableJson(out.columns)).toBe(stableJson(before.columns));
    // The input is never changed.
    expect(before).toEqual(doc());
  });

  it('adds into arrays by index and with "-"; replaces and removes items', () => {
    expect(ok([{ op: 'add', path: '/columns/-', value: 'c' }]).columns).toEqual(['a', 'b', 'c']);
    expect(ok([{ op: 'add', path: '/columns/0', value: 'z' }]).columns).toEqual(['z', 'a', 'b']);
    expect(ok([{ op: 'replace', path: '/columns/1', value: 'y' }]).columns).toEqual(['a', 'y']);
    expect(ok([{ op: 'remove', path: '/columns/0' }]).columns).toEqual(['b']);
  });

  it('unescapes ~1 and ~0', () => {
    expect(ok([{ op: 'replace', path: '/a~1b/~0x', value: 2 }])['a/b']).toEqual({ '~x': 2 });
  });

  it('moves, copies and tests', () => {
    const out = ok([
      { op: 'test', path: '/budget/minutes', value: 240 },
      { op: 'copy', from: '/budget/minutes', path: '/states/implementing/minutes' },
      { op: 'move', from: '/columns', path: '/cols' },
    ]);
    expect(out.states.implementing).toMatchObject({ minutes: 240 });
    expect(out.cols).toEqual(['a', 'b']);
    expect('columns' in out).toBe(false);
  });

  it('refuses a missing path with the op, the pointer and why', () => {
    const replace = err([{ op: 'replace', path: '/states/nope/timeout', value: '4h' }]);
    expect(replace).toMatchObject({ index: 0, path: '/states/nope/timeout' });
    expect(replace.message).toContain('/states/nope does not exist');
    expect(
      err([{ op: 'replace', path: '/states/implementing/timeout', value: 1 }]).message,
    ).toMatch(/does not exist \(use "add"/);
    expect(err([{ op: 'remove', path: '/budget/nope' }]).message).toContain('does not exist');
    expect(err([{ op: 'test', path: '/nope', value: 1 }]).message).toContain('does not exist');
    expect(err([{ op: 'add', path: '/x/y', value: 1 }]).message).toContain('/x does not exist');
    expect(err([{ op: 'move', from: '/nope', path: '/x' }]).path).toBe('/nope');
  });

  it('refuses bad indexes, bad pointers, failed tests and unsafe segments', () => {
    expect(err([{ op: 'add', path: '/columns/5', value: 1 }]).message).toContain('out of range');
    expect(err([{ op: 'replace', path: '/columns/01', value: 1 }]).message).toContain(
      'not an array index',
    );
    expect(err([{ op: 'replace', path: 'budget', value: 1 }]).message).toContain('JSON Pointer');
    expect(err([{ op: 'test', path: '/budget/minutes', value: 1 }]).message).toContain(
      'test failed',
    );
    expect(err([{ op: 'add', path: '/__proto__/x', value: 1 }]).message).toContain('not allowed');
    expect(err([{ op: 'move', from: '/budget', path: '/budget/x' }]).message).toContain(
      'own child',
    );
    expect(err([{ op: 'add', path: '/budget/usd/x', value: 1 }]).message).toContain(
      'not an object or array',
    );
  });

  it('refuses a patch whose result grows past the cap (repeated copies)', () => {
    // Each copy carries both earlier copies, so the document doubles every op.
    const doubling: JsonPatchOp[] = Array.from({ length: 50 }, (_, i) => ({
      op: 'copy',
      from: '/states',
      path: i % 2 === 0 ? '/states/a' : '/states/b',
    }));
    const res = applyJsonPatch(doc(), doubling, 4096);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.message).toContain('over 4096 bytes');
  });

  it('stops at the first failing op and reports its index', () => {
    const res = err([
      { op: 'replace', path: '/budget/minutes', value: 480 },
      { op: 'remove', path: '/nope' },
    ]);
    expect(res.index).toBe(1);
  });
});

describe('JsonPatchSchema', () => {
  it('takes 1 to 50 known ops', () => {
    expect(JsonPatchSchema.safeParse([{ op: 'remove', path: '/a' }]).success).toBe(true);
    expect(JsonPatchSchema.safeParse([]).success).toBe(false);
    expect(JsonPatchSchema.safeParse([{ op: 'frobnicate', path: '/a' }]).success).toBe(false);
    expect(JsonPatchSchema.safeParse([{ op: 'move', path: '/a' }]).success).toBe(false);
    const many = Array.from({ length: 51 }, () => ({ op: 'remove', path: '/a' }));
    expect(JsonPatchSchema.safeParse(many).success).toBe(false);
  });
});
