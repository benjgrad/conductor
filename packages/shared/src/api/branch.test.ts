import { describe, expect, it } from 'vitest';
import { BRANCH_NAME_MAX, SetBranchRequestSchema } from './branch.js';
import { API_PATHS } from './rest.js';

describe('SetBranchRequestSchema', () => {
  const ok = (to: string) =>
    SetBranchRequestSchema.safeParse({ from: 'conductor/x-1', to }).success;

  it('accepts a safe branch name', () => {
    expect(ok('feature/foo-bar')).toBe(true);
    expect(ok('PROJ-12_fix.login')).toBe(true);
    expect(ok('a'.repeat(BRANCH_NAME_MAX))).toBe(true);
  });

  it('refuses names git would refuse, or that read as an option', () => {
    for (const bad of ['', '-x', 'a..b', 'a/', 'x.lock', 'a b', 'a//b', '/a', 'a/.b', 'a~1']) {
      expect(ok(bad), bad).toBe(false);
    }
    expect(ok('a'.repeat(BRANCH_NAME_MAX + 1))).toBe(false);
  });

  it('needs `from` and refuses other keys', () => {
    expect(SetBranchRequestSchema.safeParse({ to: 'x' }).success).toBe(false);
    expect(SetBranchRequestSchema.safeParse({ from: 'a', to: 'b', extra: 1 }).success).toBe(false);
  });

  it('has the daemon route', () => {
    expect(API_PATHS.daemonSessionBranch('s')).toBe('/api/daemon/sessions/s/branch');
  });
});
