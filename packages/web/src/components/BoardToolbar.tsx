import { TICKET_KINDS, type TicketKind } from '@conductor/shared';
import { useId, type ReactNode } from 'react';
import {
  BOARD_SORT_LABELS,
  BOARD_SORTS,
  EMPTY_FILTER,
  isBoardSort,
  isFiltering,
  repoLabel,
  type BoardFilter,
  type BoardSort,
} from '../board/board-view.js';
import { priorityLabel, TICKET_KIND_LABELS } from './format.js';

// 11-web-ui §Board filters, sort and paging: one toolbar for the whole board. The filters are
// not remembered (a hidden ticket never stays hidden after a reload); the sort is (board-layout).

interface BoardToolbarProps {
  filter: BoardFilter;
  sort: BoardSort;
  /** The repos on the board (`boardRepos`). */
  repos: readonly string[];
  /** The priorities on the board, most urgent first. */
  priorities: readonly number[];
  /** Cards that match the filter, and all cards, across the board. */
  shown: number;
  total: number;
  onFilter: (next: BoardFilter) => void;
  onSort: (next: BoardSort) => void;
  /** The phone board: the controls fold into a "Filter & sort" disclosure. */
  mobile?: boolean;
}

export function BoardToolbar({
  filter,
  sort,
  repos,
  priorities,
  shown,
  total,
  onFilter,
  onSort,
  mobile = false,
}: BoardToolbarProps) {
  const id = useId();
  const filtering = isFiltering(filter);
  const set = (over: Partial<BoardFilter>) => onFilter({ ...filter, ...over });
  const controls = (
    <div className="board-toolbar" role="search" aria-label="Filter and sort the board">
      <input
        type="search"
        className="board-filter-text"
        aria-label="Filter cards"
        placeholder="Filter cards…"
        value={filter.text}
        onChange={(e) => set({ text: e.target.value })}
      />
      <Labelled id={`${id}-kind`} label="Kind">
        <select
          id={`${id}-kind`}
          aria-label="Filter by kind"
          value={filter.kind}
          onChange={(e) =>
            set({ kind: e.target.value === 'all' ? 'all' : (e.target.value as TicketKind) })
          }
        >
          <option value="all">All</option>
          {TICKET_KINDS.map((k) => (
            <option key={k} value={k}>
              {TICKET_KIND_LABELS[k]}
            </option>
          ))}
        </select>
      </Labelled>
      <Labelled id={`${id}-repo`} label="Repo">
        <select
          id={`${id}-repo`}
          aria-label="Filter by repo"
          value={filter.repo}
          onChange={(e) => set({ repo: e.target.value })}
        >
          <option value="all">All</option>
          {/* A chosen repo whose last card left the board stays selectable, so it can be undone. */}
          {(filter.repo !== 'all' && !repos.includes(filter.repo)
            ? [filter.repo, ...repos]
            : repos
          ).map((r) => (
            <option key={r} value={r} title={r}>
              {repoLabel(r)}
            </option>
          ))}
        </select>
      </Labelled>
      <Labelled id={`${id}-priority`} label="Priority">
        <select
          id={`${id}-priority`}
          aria-label="Filter by priority"
          value={String(filter.priority)}
          onChange={(e) =>
            set({ priority: e.target.value === 'all' ? 'all' : Number(e.target.value) })
          }
        >
          <option value="all">All</option>
          {(filter.priority !== 'all' && !priorities.includes(filter.priority)
            ? [...priorities, filter.priority].sort((a, b) => a - b)
            : priorities
          ).map((p) => (
            <option key={p} value={String(p)}>
              {priorityLabel(p)}
            </option>
          ))}
        </select>
      </Labelled>
      <Labelled id={`${id}-sort`} label="Sort">
        <select
          id={`${id}-sort`}
          aria-label="Sort cards"
          value={sort}
          onChange={(e) => {
            if (isBoardSort(e.target.value)) onSort(e.target.value);
          }}
        >
          {BOARD_SORTS.map((s) => (
            <option key={s} value={s}>
              {BOARD_SORT_LABELS[s]}
            </option>
          ))}
        </select>
      </Labelled>
      {filtering && (
        <>
          <span className="board-filter-count muted" role="status">
            Showing {shown} of {total}
          </span>
          <button
            type="button"
            className="board-filter-clear"
            onClick={() => onFilter(EMPTY_FILTER)}
          >
            Clear
          </button>
        </>
      )}
    </div>
  );
  if (!mobile) return controls;
  return (
    <details className="board-toolbar-disclosure">
      <summary>
        Filter &amp; sort
        {filtering && (
          <span className="muted">
            {' '}
            · {shown} of {total}
          </span>
        )}
      </summary>
      {controls}
    </details>
  );
}

/** A visible short label; the control's own aria-label says it in full (other forms have a Repo field). */
function Labelled({ id, label, children }: { id: string; label: string; children: ReactNode }) {
  return (
    <span className="board-toolbar-field">
      <label htmlFor={id}>{label}</label>
      {children}
    </span>
  );
}
