import type { RunSummary } from '../../types/backend';
import { formatTimeSec } from '../../utils/format';
import { formatTokens } from '../brainRenderer';
import { el, resolveStatusDotClass } from '../dom';

export interface RunsBrowserHandle {
  updateRuns: (runs: RunSummary[]) => void;
}

export function renderRunsBrowserView(
  bodyEl: HTMLElement,
  footerEl: HTMLElement,
  state: {
    runs: RunSummary[];
    search: string;
  },
  callbacks: {
    onSearchChange: (q: string) => void;
    onSelectRun: (runId: string) => void;
  }
): RunsBrowserHandle {
  bodyEl.textContent = '';
  footerEl.textContent = '';

  let currentRuns = state.runs;
  let currentSearch = state.search;

  const searchRow = el('div', 'filter-strip');
  const search = el('input', 'studio-input');
  search.type = 'search';
  search.placeholder = 'Filter runs by ID, status, or brief…';
  search.setAttribute('aria-label', 'Filter runs by ID, status, or brief');
  search.value = currentSearch;
  search.style.flex = '1 1 200px';

  const countBadge = el('span', 'mono-badge');
  const clearBtn = el('button', 'tactile-btn', 'Clear');
  clearBtn.type = 'button';

  searchRow.append(search, countBadge, clearBtn);

  const listContainer = el('div', 'inspector-tab-pane');
  bodyEl.append(searchRow, listContainer);

  const populateList = () => {
    listContainer.textContent = '';
    const q = currentSearch.trim().toLowerCase();
    const list = currentRuns.filter((r) => {
      if (!q) return true;
      return `${r.id} ${r.status} ${r.backend} ${r.brief} ${r.error ?? ''}`
        .toLowerCase()
        .includes(q);
    });

    countBadge.textContent = q
      ? `Showing ${list.length}/${currentRuns.length}`
      : `${currentRuns.length} runs`;
    clearBtn.classList.toggle('is-hidden-el', !q);

    if (list.length === 0) {
      listContainer.append(el('p', 'studio-body-text', 'No matching runs found under runs/.'));
      return;
    }

    for (const r of list) {
      const card = el('div', 'studio-card is-clickable');
      card.addEventListener('click', () => callbacks.onSelectRun(r.id));

      const head = el('div', 'studio-card-head');
      const left = el('div', 'studio-card-title');
      const dot = el(
        'span',
        resolveStatusDotClass({ isLive: r.is_live_managed, success: r.success })
      );

      const stTone = r.is_live_managed
        ? 'is-info'
        : r.success === true
          ? 'is-pass'
          : r.success === false
            ? 'is-fail'
            : 'is-warn';
      left.append(
        dot,
        el('span', undefined, r.id),
        el('span', `mono-badge ${stTone}`, r.status),
        el('span', 'mono-badge', r.backend)
      );

      const right = el('div', 'studio-card-title');
      if (r.tasks_total > 0) {
        right.append(el('span', 'mono-badge', `${r.tasks_completed}/${r.tasks_total} tasks`));
      }
      if (r.seconds !== null) {
        right.append(el('span', 'mono-badge', formatTimeSec(r.seconds)));
      }
      if (r.usage?.total.total_tokens) {
        right.append(el('span', 'mono-badge', `${formatTokens(r.usage.total.total_tokens)} tok`));
      }
      head.append(left, right);
      card.append(head);

      if (r.error) {
        const errSnippet = r.error.length > 120 ? `${r.error.slice(0, 119)}…` : r.error;
        card.append(
          el('div', r.status === 'crashed' ? 'error-banner' : 'warn-banner', errSnippet)
        );
      }

      if (r.brief) {
        const snippet = r.brief.length > 160 ? `${r.brief.slice(0, 159)}…` : r.brief;
        card.append(el('p', 'studio-body-text', snippet));
      }

      const tags = el('div', 'filter-strip');
      if (r.has_events) tags.append(el('span', 'mono-badge', `${r.event_count} events`));
      if (r.has_worker_logs) tags.append(el('span', 'mono-badge is-info', 'Worker Logs'));
      if (r.has_llm_calls) tags.append(el('span', 'mono-badge is-think', 'LLM Trace'));
      if (r.has_memory) tags.append(el('span', 'mono-badge is-warn', 'Memory'));
      if (tags.childElementCount > 0) card.append(tags);

      listContainer.append(card);
    }
  };

  search.addEventListener('input', () => {
    currentSearch = search.value;
    callbacks.onSearchChange(currentSearch);
    populateList();
  });
  clearBtn.addEventListener('click', () => {
    currentSearch = '';
    search.value = '';
    callbacks.onSearchChange('');
    populateList();
    search.focus();
  });

  populateList();

  return {
    updateRuns: (runs: RunSummary[]) => {
      currentRuns = runs;
      populateList();
    },
  };
}
