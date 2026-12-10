import type { MemoryJournalInfo } from '../types/backend';
import type { AgentRole, ColleagueProfile } from '../types/studio';

export function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

export function isEditableEventTarget(target: EventTarget | null): boolean {
  const node = target as HTMLElement | null;
  return Boolean(
    node &&
      (node.tagName === 'INPUT' ||
        node.tagName === 'TEXTAREA' ||
        node.tagName === 'SELECT' ||
        node.isContentEditable)
  );
}

export function isNearScrollEnd(container: HTMLElement): boolean {
  return container.scrollHeight - container.clientHeight - container.scrollTop <= 24;
}

export function resolveStatusDotClass(opts: {
  isLive?: boolean;
  success?: boolean | null;
}): string {
  if (opts.isLive) return 'status-dot is-live';
  if (opts.success === true) return 'status-dot is-pass';
  if (opts.success === false) return 'status-dot is-fail';
  return 'status-dot is-warn';
}

export function createAgentChip(
  profile: ColleagueProfile | undefined,
  label: string,
  onSelect?: () => void
): HTMLButtonElement {
  const btn = el('button', 'agent-chip-btn');
  btn.type = 'button';
  if (profile) {
    const sw = el('span', 'roster-swatch');
    sw.style.background = profile.accentHex;
    btn.append(sw);
  }
  btn.append(el('span', undefined, label));
  if (onSelect) {
    btn.addEventListener('click', onSelect);
  }
  return btn;
}

export function createUsageStatBox(label: string, value: string): HTMLDivElement {
  const box = el('div', 'usage-stat');
  box.append(el('span', 'usage-stat-label', label), el('span', 'usage-stat-val', value));
  return box;
}

export function createLabeledField(
  inputId: string,
  labelText: string,
  control: HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement,
  fullWidth = false
): HTMLDivElement {
  const field = el('div', fullWidth ? 'form-field is-full' : 'form-field');
  const lbl = el('label', 'form-label', labelText);
  lbl.htmlFor = inputId;
  control.id = inputId;
  field.append(lbl, control);
  return field;
}

export function createRoleSelect(initialRole: AgentRole): HTMLSelectElement {
  const selRole = el('select', 'studio-select');
  for (const r of ['worker', 'team_lead', 'final_reviewer'] as const) {
    const opt = el('option', undefined, r);
    opt.value = r;
    selRole.append(opt);
  }
  selRole.value = initialRole;
  return selRole;
}

export function createMemoryJournalSelect(
  journals: readonly MemoryJournalInfo[],
  selectedIdOrPath: { path?: string | null; name?: string | null; ref?: string | null },
  opts?: { ariaLabel?: string; includeEmptyFallback?: string }
): HTMLSelectElement {
  const select = el('select', 'studio-select');
  if (opts?.ariaLabel) {
    select.setAttribute('aria-label', opts.ariaLabel);
  }
  if (journals.length === 0) {
    if (opts?.includeEmptyFallback) {
      const opt = el('option', undefined, opts.includeEmptyFallback);
      opt.value = '';
      select.append(opt);
    }
    return select;
  }

  for (const j of journals) {
    const opt = el('option', undefined, j.id);
    opt.value = j.id;
    select.append(opt);
  }
  const match = journals.find(
    (j) =>
      (selectedIdOrPath.path && j.path === selectedIdOrPath.path) ||
      (selectedIdOrPath.name && j.name === selectedIdOrPath.name) ||
      (selectedIdOrPath.ref && j.id === selectedIdOrPath.ref)
  );
  if (match) {
    select.value = match.id;
  }
  return select;
}

export function createRunOutcomeBanner(
  summary: { status: string; error?: string | null },
  fallbackMsg: string,
  onViewConsole: () => void
): HTMLDivElement | null {
  if (
    !summary.error &&
    summary.status !== 'crashed' &&
    summary.status !== 'stopped' &&
    summary.status !== 'interrupted'
  ) {
    return null;
  }
  const isCrash =
    summary.status === 'crashed' ||
    (summary.status !== 'stopped' && summary.status !== 'interrupted');
  const callout = el(
    'div',
    isCrash ? 'error-banner run-outcome-banner' : 'warn-banner run-outcome-banner'
  );
  callout.append(
    el('span', undefined, summary.error || (summary.status === 'stopped' ? 'Run stopped by user.' : fallbackMsg))
  );
  const consoleBtn = el('button', 'tactile-btn', 'View Console');
  consoleBtn.type = 'button';
  consoleBtn.addEventListener('click', onViewConsole);
  callout.append(consoleBtn);
  return callout;
}
