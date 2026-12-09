import type { ApiAgentProfile } from '../../types/backend';
import type { AgentRole } from '../../types/studio';
import { createLabeledField, createRoleSelect, el } from '../dom';

export function renderRosterEditorView(
  subtabsEl: HTMLElement,
  bodyEl: HTMLElement,
  footerEl: HTMLElement,
  state: {
    draft: ApiAgentProfile[];
    banner: { type: 'error' | 'success'; text: string } | null;
  },
  callbacks: {
    onRerender: () => void;
    onReload: () => void;
    onClose: () => void;
    onSave: () => Promise<void>;
  }
): void {
  subtabsEl.textContent = '';
  bodyEl.textContent = '';
  footerEl.textContent = '';

  const info = el(
    'span',
    'studio-body-text',
    `${state.draft.length} colleagues (requires ≥1 worker, ≥1 team_lead, ≥1 final_reviewer)`
  );
  const addBtn = el('button', 'tactile-btn', '+ Add Colleague');
  addBtn.type = 'button';
  addBtn.addEventListener('click', () => {
    state.draft.push({
      id: `worker-${state.draft.length + 1}`,
      name: 'New Duck',
      role: 'worker',
      model: 'Nanbeige4.2-3B',
      specialties: ['general'],
      persona_prompt: ['You are a helpful software engineer.'],
    });
    callbacks.onRerender();
  });
  subtabsEl.append(info, addBtn);

  if (state.banner) {
    bodyEl.append(
      el(
        'div',
        state.banner.type === 'error' ? 'error-banner' : 'success-banner',
        state.banner.text
      )
    );
  }

  state.draft.forEach((profile, idx) => {
    const card = el('div', 'studio-card');
    const head = el('div', 'studio-card-head');
    head.append(
      el(
        'span',
        'studio-card-title',
        `#${idx + 1} · ${profile.name || profile.id || 'New Colleague'}`
      )
    );
    const delBtn = el('button', 'tactile-btn', 'Remove');
    delBtn.type = 'button';
    delBtn.addEventListener('click', () => {
      state.draft.splice(idx, 1);
      callbacks.onRerender();
    });
    head.append(delBtn);
    card.append(head);

    const grid = el('div', 'form-grid');

    const inId = el('input', 'studio-input');
    inId.value = profile.id;
    inId.addEventListener('input', () => {
      profile.id = inId.value.trim();
    });
    const fId = createLabeledField(`roster-${idx}-id`, 'ID', inId);

    const inName = el('input', 'studio-input');
    inName.value = profile.name;
    inName.addEventListener('input', () => {
      profile.name = inName.value;
    });
    const fName = createLabeledField(`roster-${idx}-name`, 'Name', inName);

    const selRole = createRoleSelect(profile.role);
    selRole.addEventListener('change', () => {
      profile.role = selRole.value as AgentRole;
    });
    const fRole = createLabeledField(`roster-${idx}-role`, 'Role', selRole);

    const inModel = el('input', 'studio-input');
    inModel.value = profile.model;
    inModel.addEventListener('input', () => {
      profile.model = inModel.value;
    });
    const fModel = createLabeledField(`roster-${idx}-model`, 'Model', inModel);

    const inSpec = el('input', 'studio-input');
    inSpec.value = profile.specialties.join(', ');
    inSpec.addEventListener('input', () => {
      profile.specialties = inSpec.value
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
    });
    const fSpec = createLabeledField(
      `roster-${idx}-spec`,
      'Specialties (comma-separated)',
      inSpec,
      true
    );

    const inPrompt = el('textarea', 'studio-textarea');
    inPrompt.rows = 3;
    inPrompt.value = profile.persona_prompt.join('\n');
    inPrompt.addEventListener('input', () => {
      profile.persona_prompt = inPrompt.value
        .split('\n')
        .map((s) => s.trim())
        .filter(Boolean);
    });
    const fPrompt = createLabeledField(
      `roster-${idx}-prompt`,
      'Persona Prompt (one line per sentence/bullet)',
      inPrompt,
      true
    );

    grid.append(fId, fName, fRole, fModel, fSpec, fPrompt);
    card.append(grid);
    bodyEl.append(card);
  });

  const reloadBtn = el('button', 'tactile-btn', 'Reload from Disk');
  reloadBtn.type = 'button';
  reloadBtn.addEventListener('click', callbacks.onReload);

  const cancelBtn = el('button', 'tactile-btn', 'Close');
  cancelBtn.type = 'button';
  cancelBtn.addEventListener('click', callbacks.onClose);

  const saveBtn = el('button', 'tactile-btn is-active', 'Save to config/agents.json');
  saveBtn.type = 'button';
  saveBtn.addEventListener('click', () => void callbacks.onSave());

  footerEl.append(reloadBtn, cancelBtn, saveBtn);
}
