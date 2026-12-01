import { z } from 'zod';
import { stableJson } from './diff.js';

// A workflow change proposed as a JSON Patch (RFC 6902) instead of a whole definition: the server
// applies it to the stored definition at `base_version`, so the fields it doesn't touch (the
// `notify` policy, `instructions`, prompts) are kept exactly as they are. Pure: no I/O here.

/** The largest document (as JSON) a patch may make: `copy` and `add` can't grow past it. */
export const PATCH_MAX_BYTES = 256 * 1024;

/** The most ops one patch may carry. */
export const WORKFLOW_PATCH_MAX_OPS = 50;

const PointerSchema = z.string().max(500);

export const JsonPatchOpSchema = z.discriminatedUnion('op', [
  z.strictObject({ op: z.literal('add'), path: PointerSchema, value: z.unknown() }),
  z.strictObject({ op: z.literal('replace'), path: PointerSchema, value: z.unknown() }),
  z.strictObject({ op: z.literal('test'), path: PointerSchema, value: z.unknown() }),
  z.strictObject({ op: z.literal('remove'), path: PointerSchema }),
  z.strictObject({ op: z.literal('move'), from: PointerSchema, path: PointerSchema }),
  z.strictObject({ op: z.literal('copy'), from: PointerSchema, path: PointerSchema }),
]);
export type JsonPatchOp = z.infer<typeof JsonPatchOpSchema>;

export const JsonPatchSchema = z.array(JsonPatchOpSchema).min(1).max(WORKFLOW_PATCH_MAX_OPS);
export type JsonPatch = z.infer<typeof JsonPatchSchema>;

export type JsonPatchResult =
  | { ok: true; value: unknown }
  | {
      ok: false;
      /** The failing op's position in the patch. */
      index: number;
      /** The pointer that failed (the op's `path`, or its `from`). */
      path: string;
      message: string;
    };

class PatchError extends Error {
  constructor(
    readonly path: string,
    message: string,
  ) {
    super(message);
  }
}

const sizeOf = (v: unknown): number => new TextEncoder().encode(JSON.stringify(v) ?? '').length;

const FORBIDDEN = new Set(['__proto__', 'constructor', 'prototype']);

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/** An RFC 6901 pointer's segments (`''` is the whole document). */
export function parsePointer(pointer: string): string[] {
  if (pointer === '') return [];
  if (!pointer.startsWith('/')) {
    throw new PatchError(pointer, `"${pointer}" is not a JSON Pointer: it must start with "/"`);
  }
  return pointer
    .slice(1)
    .split('/')
    .map((s) => {
      const seg = s.replace(/~1/g, '/').replace(/~0/g, '~');
      if (FORBIDDEN.has(seg)) throw new PatchError(pointer, `segment "${seg}" is not allowed`);
      return seg;
    });
}

const own = (o: Record<string, unknown>, k: string) => Object.prototype.hasOwnProperty.call(o, k);

/** An array index segment: a non-negative integer without leading zeros. */
function arrayIndex(pointer: string, seg: string, len: number, allowEnd: boolean): number {
  if (allowEnd && seg === '-') return len;
  if (!/^(0|[1-9][0-9]*)$/.test(seg)) {
    throw new PatchError(pointer, `"${seg}" is not an array index`);
  }
  const i = Number(seg);
  if (i > len || (!allowEnd && i === len)) {
    throw new PatchError(pointer, `index ${i} is out of range (the array has ${len} items)`);
  }
  return i;
}

/** The container holding the pointer's last segment, which must exist. */
function parentOf(doc: unknown, pointer: string, segs: string[]): unknown {
  let cur = doc;
  for (let i = 0; i < segs.length - 1; i++) {
    const seg = segs[i]!;
    const at = '/' + segs.slice(0, i + 1).join('/');
    if (Array.isArray(cur)) {
      cur = cur[arrayIndex(pointer, seg, cur.length, false)];
    } else if (isObject(cur) && own(cur, seg)) {
      cur = cur[seg];
    } else {
      throw new PatchError(pointer, `${at} does not exist`);
    }
  }
  if (!Array.isArray(cur) && !isObject(cur)) {
    const at = '/' + segs.slice(0, -1).join('/');
    throw new PatchError(pointer, `${at === '/' ? 'the document' : at} is not an object or array`);
  }
  return cur;
}

function get(doc: unknown, pointer: string): unknown {
  const segs = parsePointer(pointer);
  if (segs.length === 0) return doc;
  const parent = parentOf(doc, pointer, segs);
  const last = segs[segs.length - 1]!;
  if (Array.isArray(parent)) return parent[arrayIndex(pointer, last, parent.length, false)];
  const o = parent as Record<string, unknown>;
  if (!own(o, last)) throw new PatchError(pointer, `${pointer} does not exist`);
  return o[last];
}

/** `add` (or `replace` when `mustExist`) `value` at `pointer`; returns the new document. */
function put(doc: unknown, pointer: string, value: unknown, mustExist: boolean): unknown {
  const segs = parsePointer(pointer);
  if (segs.length === 0) {
    return value;
  }
  const parent = parentOf(doc, pointer, segs);
  const last = segs[segs.length - 1]!;
  if (Array.isArray(parent)) {
    if (mustExist) parent[arrayIndex(pointer, last, parent.length, false)] = value;
    else parent.splice(arrayIndex(pointer, last, parent.length, true), 0, value);
    return doc;
  }
  const o = parent as Record<string, unknown>;
  if (mustExist && !own(o, last)) {
    throw new PatchError(pointer, `${pointer} does not exist (use "add" for a field not set yet)`);
  }
  o[last] = value;
  return doc;
}

function remove(doc: unknown, pointer: string): unknown {
  const segs = parsePointer(pointer);
  if (segs.length === 0) throw new PatchError(pointer, 'the whole document cannot be removed');
  const parent = parentOf(doc, pointer, segs);
  const last = segs[segs.length - 1]!;
  if (Array.isArray(parent)) {
    parent.splice(arrayIndex(pointer, last, parent.length, false), 1);
    return doc;
  }
  const o = parent as Record<string, unknown>;
  if (!own(o, last)) throw new PatchError(pointer, `${pointer} does not exist`);
  delete o[last];
  return doc;
}

/**
 * `doc` with the RFC 6902 `ops` applied in order, or the first op that failed (its index, the
 * pointer and why). All or nothing; `doc` itself is never changed.
 */
export function applyJsonPatch(
  doc: unknown,
  ops: readonly JsonPatchOp[],
  maxBytes = PATCH_MAX_BYTES,
): JsonPatchResult {
  let out: unknown = structuredClone(doc);
  for (const [index, op] of ops.entries()) {
    try {
      switch (op.op) {
        case 'add':
          out = put(out, op.path, structuredClone(op.value), false);
          break;
        case 'replace':
          out = put(out, op.path, structuredClone(op.value), true);
          break;
        case 'remove':
          out = remove(out, op.path);
          break;
        case 'test': {
          const now = get(out, op.path);
          if (stableJson(now) !== stableJson(op.value)) {
            throw new PatchError(op.path, `test failed: ${op.path} is ${stableJson(now)}`);
          }
          break;
        }
        case 'copy':
        case 'move': {
          let value: unknown;
          try {
            value = structuredClone(get(out, op.from));
          } catch (e) {
            if (e instanceof PatchError) throw new PatchError(op.from, `from: ${e.message}`);
            throw e;
          }
          if (op.op === 'move') {
            if (op.path.startsWith(`${op.from}/`)) {
              throw new PatchError(op.from, `cannot move ${op.from} into its own child`);
            }
            if (op.path === op.from) break;
            out = remove(out, op.from);
          }
          out = put(out, op.path, value, false);
          break;
        }
      }
      // Checked after every op, so repeated copies can't double the document past the cap.
      if (op.op !== 'remove' && op.op !== 'test' && sizeOf(out) > maxBytes) {
        throw new PatchError(op.path, `the result would be over ${maxBytes} bytes`);
      }
    } catch (e) {
      if (!(e instanceof PatchError)) throw e;
      return { ok: false, index, path: e.path, message: e.message };
    }
  }
  return { ok: true, value: out };
}
