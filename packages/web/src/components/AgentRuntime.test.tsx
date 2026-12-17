// @vitest-environment jsdom
import type { TicketDetail } from '@conductor/shared';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ApiClient } from '../api/client.js';
import { AgentRuntimeSection, AgentUsageList } from './AgentRuntime.js';

afterEach(cleanup);

describe('AgentRuntimeSection', () => {
  it('pins the ticket and shows the current conversation runtime', async () => {
    const updated = { id: 't1', agent_runtime: 'codex' } as TicketDetail;
    const setAgentRuntime = vi.fn(() => Promise.resolve(updated));
    const onChanged = vi.fn();
    render(
      <AgentRuntimeSection
        api={{ setAgentRuntime } as unknown as ApiClient}
        ticket={{ id: 't1', agent_runtime: null, session_agent_runtime: 'claude' }}
        onChanged={onChanged}
      />,
    );
    expect(screen.getByText('Current conversation: Claude')).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Runs on'), { target: { value: 'codex' } });
    await vi.waitFor(() => expect(onChanged).toHaveBeenCalledWith(updated));
    expect(setAgentRuntime).toHaveBeenCalledWith('t1', { agent_runtime: 'codex' });
  });
});

describe('AgentUsageList', () => {
  it('lists each window with its usage, and a limit reached', () => {
    render(
      <AgentUsageList
        usage={[
          {
            runtime: 'claude',
            windows: [
              { window: 'five_hour', used_percent: 62.4, status: 'allowed', resets_at: null },
              { window: 'seven_day', used_percent: null, status: 'rejected', resets_at: null },
            ],
            observed_at: '2026-12-15T12:00:00.000Z',
          },
        ]}
      />,
    );
    expect(screen.getByText('62%')).toBeTruthy();
    expect(screen.getByText('limit reached')).toBeTruthy();
    expect(screen.getByText('Claude five hour')).toBeTruthy();
  });

  it('says when nothing was reported', () => {
    render(<AgentUsageList usage={null} />);
    expect(screen.getByText('No usage reported yet.')).toBeTruthy();
  });
});
