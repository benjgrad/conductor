import type { EngineEvent, SessionEventPayload } from '@conductor/shared';

// session_event → EngineEvent (10-contracts §Engine: events in, effects out). Pure.
// `build_slot` and `heartbeat` are not engine events: the gateway handles them itself.

export function engineEventForSessionEvent(p: SessionEventPayload): EngineEvent | null {
  switch (p.kind) {
    case 'started':
      return {
        type: 'session.started',
        command_id: p.data.command_id,
        worktree_path: p.data.worktree_path,
        branch: p.data.branch,
        port_range: { base: p.data.port_range.base, count: p.data.port_range.count },
      };
    case 'claude_session_id':
      return {
        type: 'agent.claude_session_id',
        claude_session_id: p.data.id,
        ...(p.data.runtime !== undefined ? { runtime: p.data.runtime } : {}),
      };
    case 'complete_state':
      // ADR-0011: the transition the agent named and its reason; absent (old daemons, old
      // workflows) stays absent, which apply reads as null (`done`).
      return {
        type: 'agent.complete_state',
        result: p.data.result,
        ...(p.data.transition !== undefined ? { transition: p.data.transition } : {}),
        ...(p.data.reason !== undefined ? { reason: p.data.reason } : {}),
      };
    case 'ask_user':
      return {
        type: 'agent.ask_user',
        question: p.data.question,
        ...(p.data.options !== undefined ? { options: p.data.options } : {}),
        ...(p.data.proposed_checks !== undefined
          ? { proposed_checks: p.data.proposed_checks }
          : {}),
      };
    case 'no_outcome':
      return { type: 'agent.no_outcome', last_output: p.data.last_output };
    case 'usage_limited':
      // ADR-0050: the engine pauses the session until the limit window has reset; ADR-0051: or
      // restarts it on an alternative runtime (the gateway empties them for a pinned ticket).
      return {
        type: 'agent.usage_limited',
        resets_at: p.data.resets_at,
        limit_type: p.data.limit_type,
        message: p.data.message,
        ...(p.data.runtime !== undefined ? { runtime: p.data.runtime } : {}),
        ...(p.data.alternatives !== undefined ? { alternatives: p.data.alternatives } : {}),
      };
    case 'exit':
      return {
        type: 'agent.exited',
        command_id: p.data.command_id,
        code: p.data.code,
        signal: p.data.signal,
        ...(p.data.stderr_tail !== undefined ? { stderr_tail: p.data.stderr_tail } : {}),
      };
    case 'cmd_exit':
      return {
        type: 'command.exited',
        command_id: p.data.command_id,
        exit_code: p.data.exit_code,
        timed_out: p.data.timed_out,
        output_tail: p.data.output_tail,
        ...(p.data.head_sha !== undefined ? { head_sha: p.data.head_sha } : {}),
        ...(p.data.dirty !== undefined ? { dirty: p.data.dirty } : {}),
        ...(p.data.setup_failed !== undefined ? { setup_failed: p.data.setup_failed } : {}),
        ...(p.data.setup_cmd !== undefined ? { setup_cmd: p.data.setup_cmd } : {}),
        ...(p.data.setup_on_base !== undefined ? { setup_on_base: p.data.setup_on_base } : {}),
        ...(p.data.base_ref !== undefined ? { base_ref: p.data.base_ref } : {}),
        ...(p.data.not_run !== undefined ? { not_run: p.data.not_run } : {}),
        ...(p.data.no_commits !== undefined ? { no_commits: p.data.no_commits } : {}),
        ...(p.data.skipped !== undefined ? { skipped: p.data.skipped } : {}),
      };
    case 'spend':
      return {
        type: 'spend.reported',
        claude_session_id: p.data.claude_session_id,
        total_usd: p.data.total_usd,
      };
    case 'action_result':
      return {
        type: 'action.completed',
        command_id: p.data.command_id,
        action: p.data.action,
        result: p.data.result,
        error: p.data.error,
      };
    case 'build_slot':
    case 'heartbeat':
      return null;
  }
}
