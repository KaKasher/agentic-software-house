import type {
  ApiAgentProfile,
  DerivedRunView,
  MemoryResponse,
} from '../types/backend';
import type { AgentRole, ColleagueProfile } from '../types/studio';
import {
  createBrainEntryCard,
  createWorkerRateBadge,
  formatTokens,
  renderAgentMemorySection,
} from './brainRenderer';
import {
  createLabeledField,
  createMemoryJournalSelect,
  createRoleSelect,
  el,
} from './dom';

export type InspectorBrainFilter = 'all' | 'thinking' | 'tools' | 'output';

export function renderRunAgentSummary(
  container: HTMLElement,
  v: DerivedRunView | null,
  agentId: string,
  onOpenBrainTab: () => void
): void {
  container.textContent = '';
  if (!v) {
    container.append(el('p', 'studio-body-text', 'Loading run data…'));
    return;
  }

  const ownedTasks = v.tasks.filter((t) => t.owner === agentId);
  const activeTid = v.agentCurrentTask[agentId] ?? null;
  const agentTok = v.agentTokenTotals[agentId] ?? 0;
  const entries = v.brainEntries.filter((e) => e.agentId === agentId);
  const entriesCount = entries.length;
  const latestTurn = entries.reverse().find((entry) => entry.kind === 'worker_turn');

  const head = el('div', 'run-agent-summary-row');
  head.append(
    el(
      'span',
      undefined,
      activeTid ? `Active: ${activeTid}` : `Assigned: ${ownedTasks.length} task(s)`
    ),
    el('span', 'mono-badge', `${formatTokens(agentTok)} tok`)
  );
  if (latestTurn?.kind === 'worker_turn' && latestTurn.outputTokensPerSecond !== undefined) {
    head.append(createWorkerRateBadge(latestTurn.outputTokensPerSecond, Boolean(latestTurn.hasGenerationTiming), true));
  }
  container.append(head);

  for (const t of ownedTasks) {
    const row = el('div', 'run-agent-summary-row');
    row.append(
      el(
        'span',
        'studio-body-text',
        `${t.id}: ${t.description.slice(0, 70)}${t.description.length > 70 ? '…' : ''}`
      ),
      el(
        'span',
        `mono-badge ${t.status === 'approved' || t.status === 'committed' ? 'is-pass' : t.status === 'failed' ? 'is-fail' : ''}`,
        t.status
      )
    );
    container.append(row);
  }

  const brainBtn = el('button', 'tactile-btn', `View Thinking & Outputs (${entriesCount})`);
  brainBtn.type = 'button';
  brainBtn.addEventListener('click', onOpenBrainTab);
  container.append(brainBtn);

  if (entriesCount === 0 && !v.summary.has_llm_calls && agentTok > 0) {
    container.append(
      el(
        'p',
        'studio-body-text',
        'Note: token count is from report.json; LLM trace logs were not captured on this run.'
      )
    );
  }
}

export function renderAgentBrainTab(
  container: HTMLElement,
  v: DerivedRunView | null,
  agentId: string,
  filter: InspectorBrainFilter,
  roster: readonly ColleagueProfile[],
  callbacks: {
    onFilterChange: (nextFilter: InspectorBrainFilter) => void;
    onOpenWide: () => void;
    onSelectAgent: (id: string) => void;
    onLoadPrompt: (seq: number) => Promise<Array<{ role: string; content: string }> | null>;
  }
): void {
  container.textContent = '';
  const entries = v ? v.brainEntries.filter((e) => e.agentId === agentId) : [];

  const bar = el('div', 'filter-strip');
  for (const opt of [
    { id: 'all' as const, label: `All (${entries.length})` },
    { id: 'thinking' as const, label: 'Thinking' },
    { id: 'tools' as const, label: 'Tools' },
    { id: 'output' as const, label: 'Output' },
  ]) {
    const btn = el(
      'button',
      `filter-chip ${filter === opt.id ? 'is-active' : ''}`,
      opt.label
    );
    btn.type = 'button';
    btn.addEventListener('click', () => callbacks.onFilterChange(opt.id));
    bar.append(btn);
  }

  const wideBtn = el('button', 'tactile-btn', 'Open Wide');
  wideBtn.type = 'button';
  wideBtn.style.marginLeft = 'auto';
  wideBtn.addEventListener('click', callbacks.onOpenWide);
  bar.append(wideBtn);
  container.append(bar);

  if (!v) {
    container.append(
      el(
        'p',
        'studio-body-text',
        'Switch to Runs mode and load a run to inspect thinking, tool calls, and LLM outputs.'
      )
    );
    return;
  }

  const filtered = entries.filter((entry) => {
    if (filter === 'thinking') {
      const th = entry.kind === 'worker_turn' ? entry.thinking : entry.reasoning;
      return Boolean(th.trim());
    }
    if (filter === 'tools') {
      return entry.kind === 'worker_turn' && entry.toolCalls.length > 0;
    }
    if (filter === 'output') {
      const out = entry.kind === 'worker_turn' ? entry.text : entry.content;
      return Boolean(out.trim());
    }
    return true;
  });

  if (filtered.length === 0) {
    const msg =
      entries.length === 0 && !v.summary.has_llm_calls
        ? 'No brain or worker trace logs were saved for this colleague (older runs logged summary tokens in report.json only).'
        : entries.length === 0
          ? 'No brain traces recorded for this colleague up to the current timeline position.'
          : `No ${filter} entries recorded for this colleague.`;
    container.append(el('p', 'studio-body-text', msg));
    return;
  }

  const rosterById = new Map(roster.map((p) => [p.id, p]));
  for (const entry of filtered.slice(-40)) {
    container.append(
      createBrainEntryCard(entry, {
        rosterById,
        expandThinking: filter === 'thinking',
        onSelectAgent: callbacks.onSelectAgent,
        onLoadPrompt: callbacks.onLoadPrompt,
      })
    );
  }
}

export function renderAgentMemoryTab(
  container: HTMLElement,
  backendOnline: boolean,
  m: MemoryResponse | null,
  agentId: string,
  roster: readonly ColleagueProfile[],
  callbacks: {
    onSelectJournal: (journal: string) => void;
    onSelectAgent: (id: string) => void;
  }
): void {
  container.textContent = '';
  if (!backendOnline) {
    container.append(
      el(
        'p',
        'studio-body-text',
        'Connect to the backend server to inspect persistent colleague memory.'
      )
    );
    return;
  }

  const snap = m?.by_agent?.[agentId];
  const rosterById = new Map(roster.map((p) => [p.id, p]));
  if (m) {
    const bar = el('div', 'filter-strip');
    if (m.available_journals.length > 0) {
      const sel = createMemoryJournalSelect(
        m.available_journals,
        { path: m.path, name: m.name },
        { ariaLabel: 'Memory journal' }
      );
      sel.style.flex = '1 1 auto';
      sel.addEventListener('change', () => callbacks.onSelectJournal(sel.value));
      bar.append(sel);
    } else {
      bar.append(el('span', 'mono-badge', `Journal: ${m.name}`));
    }
    if (m.replay_until) {
      bar.append(el('span', 'mono-badge is-info', `≤ #${m.replay_until}`));
    }
    container.append(bar);
  }
  container.append(
    renderAgentMemorySection(agentId, snap, rosterById, callbacks.onSelectAgent)
  );
}

export function renderAgentEditTab(
  container: HTMLElement,
  profile: ColleagueProfile,
  callbacks: {
    onSaveAgentProfile: (updated: ApiAgentProfile) => Promise<void>;
    onOpenRosterModal: () => void;
  }
): void {
  container.textContent = '';
  const card = el('div', 'studio-card');
  card.append(el('div', 'studio-card-title', `Edit ${profile.id} in config/agents.json`));

  const inName = el('input', 'studio-input');
  inName.value = profile.name;
  const fName = createLabeledField(`edit-name-${profile.id}`, 'Name', inName);

  const selRole = createRoleSelect(profile.role);
  const fRole = createLabeledField(`edit-role-${profile.id}`, 'Role', selRole);

  const inModel = el('input', 'studio-input');
  inModel.value = profile.model;
  const fModel = createLabeledField(`edit-model-${profile.id}`, 'Model', inModel);

  const inSpec = el('input', 'studio-input');
  inSpec.value = profile.specialties.join(', ');
  const fSpec = createLabeledField(
    `edit-spec-${profile.id}`,
    'Specialties (comma-separated)',
    inSpec
  );

  const inPrompt = el('textarea', 'studio-textarea');
  inPrompt.rows = 5;
  inPrompt.value = (profile.personaPrompt && profile.personaPrompt.length > 0
    ? profile.personaPrompt
    : [profile.personaSummary]
  ).join('\n');
  const fPrompt = createLabeledField(
    `edit-prompt-${profile.id}`,
    'Persona Prompt (one line per sentence)',
    inPrompt
  );

  const feedbackEl = el('div', 'is-hidden-el');

  const actions = el('div', 'filter-strip');
  const saveBtn = el('button', 'tactile-btn is-active', 'Save');
  saveBtn.type = 'button';
  saveBtn.addEventListener('click', async () => {
    feedbackEl.className = 'is-hidden-el';
    const updated: ApiAgentProfile = {
      id: profile.id,
      name: inName.value.trim(),
      role: selRole.value as AgentRole,
      model: inModel.value.trim(),
      specialties: inSpec.value
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean),
      persona_prompt: inPrompt.value
        .split('\n')
        .map((s) => s.trim())
        .filter(Boolean),
    };
    try {
      await callbacks.onSaveAgentProfile(updated);
      feedbackEl.className = 'success-banner';
      feedbackEl.textContent = 'Saved to config/agents.json!';
    } catch (err) {
      feedbackEl.className = 'error-banner';
      feedbackEl.textContent = err instanceof Error ? err.message : 'Save failed';
    }
  });

  const fullBtn = el('button', 'tactile-btn', 'Full Team Editor');
  fullBtn.type = 'button';
  fullBtn.addEventListener('click', callbacks.onOpenRosterModal);

  actions.append(saveBtn, fullBtn);
  card.append(fName, fRole, fModel, fSpec, fPrompt, feedbackEl, actions);
  container.append(card);
}
