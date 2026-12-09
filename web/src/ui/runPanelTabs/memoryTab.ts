import type { MemoryResponse } from '../../types/backend';
import type { ColleagueProfile } from '../../types/studio';
import { renderTeamMemoryOverview } from '../brainRenderer';
import { createMemoryJournalSelect, el } from '../dom';

export function renderMemoryTab(
  container: HTMLElement,
  memory: MemoryResponse | null,
  selection: { journal: string | null; replayUntil: number | null },
  rosterById: ReadonlyMap<string, ColleagueProfile>,
  onSelectAgent: (id: string) => void,
  onSelectMemoryJournal: (journal: string, replayUntil: number | null) => void
): void {
  const controls = el('div', 'studio-card');
  const row = el('div', 'filter-strip');
  const journals = memory?.available_journals ?? [];
  const select = createMemoryJournalSelect(
    journals,
    { path: memory?.path ?? null, ref: selection.journal },
    { ariaLabel: 'Memory journal file', includeEmptyFallback: 'runs/memory.jsonl' }
  );

  const replayInput = el('input', 'studio-input');
  replayInput.type = 'number';
  replayInput.min = '1';
  if (memory?.max_record_id) {
    replayInput.max = String(memory.max_record_id);
  }
  replayInput.placeholder = 'Replay ≤ #ID';
  replayInput.style.width = '112px';
  if (selection.replayUntil !== null) {
    replayInput.value = String(selection.replayUntil);
  }

  const applyBtn = el('button', 'tactile-btn', 'Apply');
  applyBtn.type = 'button';
  applyBtn.addEventListener('click', () => {
    const rawNum = replayInput.value.trim();
    const until = rawNum ? Number.parseInt(rawNum, 10) : null;
    onSelectMemoryJournal(
      select.value || journals[0]?.id || '',
      Number.isFinite(until) ? until : null
    );
  });

  const resetBtn = el('button', 'tactile-btn', 'Latest');
  resetBtn.type = 'button';
  resetBtn.addEventListener('click', () => {
    replayInput.value = '';
    onSelectMemoryJournal(select.value || journals[0]?.id || '', null);
  });

  select.addEventListener('change', () => {
    replayInput.value = '';
    onSelectMemoryJournal(select.value, null);
  });

  row.append(select, replayInput, applyBtn, resetBtn);
  controls.append(row);
  container.append(
    controls,
    renderTeamMemoryOverview(memory, rosterById, onSelectAgent)
  );
}
