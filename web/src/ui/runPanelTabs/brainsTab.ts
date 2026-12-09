import type { DerivedRunView, RunPlaybackState } from '../../types/backend';
import type { ColleagueProfile } from '../../types/studio';
import { createBrainEntryCard } from '../brainRenderer';
import { el } from '../dom';

export type BrainKindFilter = 'all' | 'thinking' | 'outputs' | 'tools' | 'llm' | 'errors';

export interface BrainsTabState {
  agentFilter: string;
  kindFilter: BrainKindFilter;
  search: string;
  limit: number;
}

export interface BrainsTabContext {
  state: BrainsTabState;
  playback: RunPlaybackState | null;
  rosterById: ReadonlyMap<string, ColleagueProfile>;
  onToggleBrainSync: () => void;
  onSelectAgent: (agentId: string) => void;
  onLoadPrompt: (seq: number) => Promise<Array<{ role: string; content: string }> | null>;
  onStateChange: () => void;
}

export function renderBrainsTab(
  container: HTMLElement,
  v: DerivedRunView,
  ctx: BrainsTabContext
): void {
  const { state } = ctx;
  const controls = el('div', 'studio-card');
  const row1 = el('div', 'filter-strip');

  const agentSelect = el('select', 'studio-select');
  agentSelect.setAttribute('aria-label', 'Filter by colleague');
  const allOpt = el('option', undefined, 'All Colleagues');
  allOpt.value = 'all';
  agentSelect.append(allOpt);
  for (const p of ctx.rosterById.values()) {
    const opt = el('option', undefined, p.name);
    opt.value = p.id;
    agentSelect.append(opt);
  }
  agentSelect.value = state.agentFilter;

  const syncBtn = el(
    'button',
    `filter-chip ${ctx.playback?.brainSyncToTimeline ? 'is-active' : ''}`,
    ctx.playback?.brainSyncToTimeline ? 'Timeline Sync' : 'Full Run'
  );
  syncBtn.type = 'button';
  syncBtn.title = 'Toggle whether Brains follow the replay scrubber or show the full run';
  syncBtn.addEventListener('click', () => ctx.onToggleBrainSync());

  const searchInput = el('input', 'studio-input');
  searchInput.type = 'search';
  searchInput.placeholder = 'Search thinking, tool, text…';
  searchInput.value = state.search;
  searchInput.style.flex = '1 1 130px';

  row1.append(agentSelect, syncBtn, searchInput);

  const row2 = el('div', 'filter-strip');
  const kindOpts: Array<{ id: BrainKindFilter; label: string }> = [
    { id: 'all', label: 'All' },
    { id: 'thinking', label: 'Thinking' },
    { id: 'outputs', label: 'Outputs' },
    { id: 'tools', label: 'Tools' },
    { id: 'llm', label: 'LLM' },
    { id: 'errors', label: 'Errors' },
  ];
  const kindBtns: Array<{ id: BrainKindFilter; btn: HTMLButtonElement }> = [];
  for (const k of kindOpts) {
    const btn = el(
      'button',
      `filter-chip ${state.kindFilter === k.id ? 'is-active' : ''}`,
      k.label
    );
    btn.type = 'button';
    kindBtns.push({ id: k.id, btn });
    row2.append(btn);
  }
  controls.append(row1, row2);

  const listContainer = el('div', 'inspector-tab-pane');
  container.append(controls, listContainer);

  const renderList = () => {
    listContainer.textContent = '';
    const q = state.search.trim().toLowerCase();
    const filtered = v.brainEntries.filter((entry) => {
      if (state.agentFilter !== 'all' && entry.agentId !== state.agentFilter) return false;
      if (state.kindFilter === 'thinking') {
        const th = entry.kind === 'worker_turn' ? entry.thinking : entry.reasoning;
        if (!th.trim()) return false;
      } else if (state.kindFilter === 'outputs') {
        const out = entry.kind === 'worker_turn' ? entry.text : entry.content;
        if (!out.trim()) return false;
      } else if (state.kindFilter === 'tools') {
        if (entry.kind !== 'worker_turn' || entry.toolCalls.length === 0) return false;
      } else if (state.kindFilter === 'llm') {
        if (entry.kind !== 'llm_call') return false;
      } else if (state.kindFilter === 'errors') {
        const hasToolErr =
          entry.kind === 'worker_turn' && entry.toolCalls.some((t) => t.isError);
        if (!entry.error && !hasToolErr && !(entry.kind === 'worker_turn' && entry.loopNotice)) {
          return false;
        }
      }
      if (q) {
        const hay =
          entry.kind === 'worker_turn'
            ? `${entry.agentId} ${entry.taskId ?? ''} ${entry.thinking} ${entry.text} ${entry.toolCalls.map((t) => `${t.name} ${JSON.stringify(t.args ?? '')} ${t.resultText ?? ''}`).join(' ')}`
            : `${entry.agentId ?? ''} ${entry.phase} ${entry.model} ${entry.reasoning} ${entry.content}`;
        if (!hay.toLowerCase().includes(q)) return false;
      }
      return true;
    });

    if (filtered.length === 0) {
      const emptyMsg =
        v.brainEntries.length === 0 && !v.summary.has_llm_calls
          ? 'No thinking or LLM trace logs saved for this run (runs without llm-calls.ndjson only log summary tokens).'
          : !v.summary.has_llm_calls && state.kindFilter === 'llm'
            ? 'No planner/reviewer LLM trace (llm-calls.ndjson) was recorded for this run.'
            : v.brainEntries.length === 0
              ? 'No thinking or LLM trace logs recorded for this run yet.'
              : 'No brain entries match the current filter.';
      listContainer.append(el('p', 'studio-body-text', emptyMsg));
      return;
    }

    const total = filtered.length;
    const shown = filtered.slice(-state.limit);
    if (total > shown.length) {
      const moreBtn = el('button', 'tactile-btn', `Show earlier (${total - shown.length} older)`);
      moreBtn.type = 'button';
      moreBtn.addEventListener('click', () => {
        state.limit += 60;
        ctx.onStateChange();
        renderList();
      });
      listContainer.append(moreBtn);
    }

    for (const entry of shown) {
      listContainer.append(
        createBrainEntryCard(entry, {
          rosterById: ctx.rosterById,
          expandThinking: state.kindFilter === 'thinking',
          onSelectAgent: ctx.onSelectAgent,
          onLoadPrompt: ctx.onLoadPrompt,
        })
      );
    }
  };

  agentSelect.addEventListener('change', () => {
    state.agentFilter = agentSelect.value;
    ctx.onStateChange();
    renderList();
  });
  searchInput.addEventListener('input', () => {
    state.search = searchInput.value;
    ctx.onStateChange();
    renderList();
  });
  for (const item of kindBtns) {
    item.btn.addEventListener('click', () => {
      state.kindFilter = item.id;
      for (const other of kindBtns) {
        other.btn.classList.toggle('is-active', other.id === item.id);
      }
      ctx.onStateChange();
      renderList();
    });
  }

  renderList();
}
