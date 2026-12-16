import '../styles/experiments.css';

import { el } from './dom';
import { createPixelDuckEmblem } from './pixelIcons';

type Measurement = number | null;

interface Run {
  id: string;
  case: string;
  workers: number;
  plan: string;
  elapsed_s: Measurement;
  passed: boolean;
  approved: boolean | null;
  graded_pass: boolean | null;
  timed_out: boolean;
  first_visible_pass_s: Measurement;
  output_tps: Measurement;
  completion_tokens: Measurement;
  prompt_tokens: Measurement;
  energy_wh: Measurement;
  peak_active_tasks: Measurement;
  partial_usage: boolean;
  approval_s?: Measurement;
  retries?: Measurement;
  review_rejections?: Measurement;
  first_visible_graded_pass?: boolean | null;
}

interface Experiment {
  title: string;
  description: string;
  runs: Run[];
}

interface Group {
  case: string;
  plan: string;
  runs: Run[];
}

const numberFormat = new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 });
const measure = (value: Measurement, unit = ''): string =>
  value === null ? '—' : numberFormat.format(value) + unit;
const workers = (count: number): string => count === 1 ? '1 worker' : `${count} workers`;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isMeasurement(value: unknown): value is Measurement {
  return value === null || (typeof value === 'number' && Number.isFinite(value) && value >= 0);
}

function isRun(value: unknown): value is Run {
  if (!isRecord(value)) return false;
  return ['id', 'case', 'plan'].every((key) => typeof value[key] === 'string' && value[key].trim())
    && typeof value.workers === 'number' && Number.isInteger(value.workers) && value.workers > 0
    && ['passed', 'timed_out', 'partial_usage'].every((key) => typeof value[key] === 'boolean')
    && ['approved', 'graded_pass'].every((key) => value[key] === null || typeof value[key] === 'boolean')
    && ['elapsed_s', 'first_visible_pass_s', 'output_tps', 'completion_tokens', 'prompt_tokens',
      'energy_wh', 'peak_active_tasks'].every((key) => isMeasurement(value[key]))
    && ['approval_s', 'retries', 'review_rejections'].every((key) =>
      value[key] === undefined || isMeasurement(value[key]))
    && (value.first_visible_graded_pass == null || typeof value.first_visible_graded_pass === 'boolean');
}

function readExperiment(value: unknown): Experiment {
  if (!isRecord(value) || typeof value.title !== 'string' || typeof value.description !== 'string'
      || !Array.isArray(value.runs) || !value.runs.every(isRun)) {
    throw new Error('This file does not match the experiment export format.');
  }
  return { title: value.title, description: value.description, runs: value.runs };
}

function groupRuns(runs: Run[]): Group[] {
  const groups = new Map<string, Group>();
  for (const run of runs) {
    const key = JSON.stringify([run.case, run.plan]);
    const group = groups.get(key) ?? { case: run.case, plan: run.plan, runs: [] };
    group.runs.push(run);
    groups.set(key, group);
  }
  return [...groups.values()].map((group) => ({
    ...group,
    runs: group.runs.sort((a, b) => a.workers - b.workers),
  }));
}

function outcome(value: boolean | null, yes: string, no: string): HTMLSpanElement {
  const tone = value === null ? 'neutral' : value ? 'pass' : 'fail';
  return el('span', `experiment-badge is-${tone}`, value === null ? 'Unavailable' : value ? yes : no);
}

function chart(
  runs: Run[],
  key: 'elapsed_s' | 'output_tps',
  title: string,
  caption: string,
  unit: string,
): HTMLElement {
  const card = el('section', `experiment-card experiment-chart is-${key}`);
  const heading = el('h2', undefined, title);
  const list = el('ol', 'experiment-bars');
  const max = runs.reduce((largest, run) => Math.max(largest, run[key] ?? 0), 0);
  for (const run of runs) {
    const value = run[key];
    const row = el('li', 'experiment-bar-row');
    const label = el('div', 'experiment-bar-label');
    label.append(el('strong', undefined, workers(run.workers)), el('span', undefined, run.id));
    const track = el('span', 'experiment-track');
    track.setAttribute('aria-hidden', 'true');
    const bar = el('span', 'experiment-bar');
    bar.style.width = `${value !== null && max > 0 ? 100 * value / max : 0}%`;
    track.append(bar);
    row.append(label, track, el('strong', 'experiment-chart-value', value === null ? 'Unavailable' : measure(value, unit)));
    list.append(row);
  }
  card.append(heading, el('p', 'experiment-muted', caption), list);
  return card;
}

function details(runs: Run[]): HTMLElement {
  const card = el('section', 'experiment-card');
  const heading = el('h2', undefined, 'Run details');
  heading.id = 'experiment-run-details';
  const table = el('table', 'experiment-table');
  table.setAttribute('aria-labelledby', heading.id);
  const headers = table.createTHead().insertRow();
  headers.append(el('th', undefined, 'Metric'));
  for (const run of runs) {
    const cell = el('th', undefined, workers(run.workers));
    cell.scope = 'col';
    cell.append(el('span', 'experiment-muted', run.id));
    if (run.partial_usage) cell.append(el('span', 'experiment-badge is-neutral', 'Partial usage'));
    headers.append(cell);
  }

  const body = table.createTBody();
  function metric(name: string, render: (run: Run) => string | HTMLElement): void {
    const row = body.insertRow();
    const label = el('th', undefined, name);
    label.scope = 'row';
    row.append(label);
    for (const run of runs) row.insertCell().append(render(run));
  }

  metric('Delivery', r => r.timed_out
    ? el('span', 'experiment-badge is-fail', 'Timed out')
    : outcome(r.passed, 'Delivered', 'Incomplete'));
  metric('Independent grade', r => outcome(r.graded_pass, 'Passed', 'Failed'));
  metric('Reviewer', r => outcome(r.approved, 'Approved', 'Unapproved'));
  metric('First reviewer test pass', r => measure(r.first_visible_pass_s, ' s'));
  metric('Independent grade at first pass', r => outcome(r.first_visible_graded_pass ?? null, 'Passed', 'Failed'));
  metric('Approval time', r => measure(r.approval_s ?? null, ' s'));
  metric('Elapsed time', r => measure(r.elapsed_s, ' s'));
  metric('Task retries', r => measure(r.retries ?? null));
  metric('Review rejections', r => measure(r.review_rejections ?? null));
  metric('Peak active tasks', r => measure(r.peak_active_tasks));
  metric('Prompt tokens', r => measure(r.prompt_tokens));
  metric('Completion tokens', r => measure(r.completion_tokens));
  metric('Output rate', r => measure(r.output_tps, ' tok/s'));
  metric('GPU energy', r => measure(r.energy_wh, ' Wh'));

  const scroll = el('div', 'experiment-table-scroll');
  scroll.setAttribute('role', 'region');
  scroll.setAttribute('aria-labelledby', heading.id);
  scroll.tabIndex = 0;
  scroll.append(table);
  card.append(heading, el('p', 'experiment-muted', 'A dash marks an unavailable measurement.'), scroll);
  return card;
}

function methodology(): HTMLElement {
  const card = el('section', 'experiment-card experiment-method');
  const list = el('ul');
  for (const note of [
    'Elapsed time covers the workflow from startup to shutdown, including planning, retries and final review when applicable. Independent grading runs afterward.',
    'Aggregate output rate divides recorded decode tokens by workflow elapsed time. It includes time spent in setup, tools and review.',
    'Delivery requires reviewer approval and a passing independent grade within the budget. The first reviewer test pass can precede both.',
    'A run with partial usage can undercount tokens. GPU energy comes from sampled device power and includes other activity on the device.',
    'Compare runs of the same case and plan under comparable GPU load. Repeat with rotated worker order before drawing conclusions about speedup.',
  ]) list.append(el('li', undefined, note));
  card.append(el('h2', undefined, 'How to read the results'), list);
  return card;
}

export async function mountExperiments(): Promise<void> {
  const mount = document.getElementById('app');
  if (!mount) throw new Error('Duck Studio: missing #app mount element');

  document.documentElement.classList.add('experiments-route');
  document.title = 'Experiments · Duck Studio';
  const page = el('div', 'experiment-page');
  const top = el('header', 'experiment-top');
  const brand = el('a', 'experiment-brand');
  brand.href = '/';
  brand.append(createPixelDuckEmblem(), el('span', undefined, 'Duck Studio'));
  const returnLink = el('a', 'tactile-btn experiment-link', 'Back to Studio');
  returnLink.href = '/';
  top.append(brand, returnLink);

  const main = el('main', 'experiment-main');
  const hero = el('section', 'experiment-hero');
  const intro = el('div');
  const title = el('h1', undefined, 'Experiments');
  const description = el('p', undefined, 'Compare elapsed time, token throughput and delivery across worker counts.');
  intro.append(title, description);

  const loadButton = el('button', 'tactile-btn experiment-load', 'Load JSON export');
  loadButton.type = 'button';
  const fileInput = el('input');
  fileInput.type = 'file';
  fileInput.accept = '.json,application/json';
  fileInput.hidden = true;
  loadButton.addEventListener('click', () => fileInput.click());
  const source = el('p', 'experiment-source', 'Loading bundled data…');
  source.setAttribute('role', 'status');
  const error = el('p', 'experiment-error');
  error.setAttribute('role', 'alert');

  const actions = el('div', 'experiment-actions');
  const replay = el('a', 'tactile-btn experiment-link', 'Replay warehouse run');
  replay.href = '/demo';
  actions.append(replay, loadButton, fileInput, source);
  hero.append(intro, actions);
  const content = el('div', 'experiment-content');
  main.append(hero, error, content);
  page.append(top, main);
  mount.append(page);

  function render(experiment: Experiment, sourceName: string): void {
    source.textContent = sourceName;
    error.textContent = '';
    title.textContent = experiment.title;
    description.textContent = experiment.description;
    const groups = groupRuns(experiment.runs);
    content.replaceChildren();
    if (!groups.length) {
      content.append(el('p', 'experiment-card', 'This export contains no runs.'), methodology());
      return;
    }

    const toolbar = el('div', 'experiment-toolbar');
    const heading = el('h2', undefined, 'Compare runs');
    const filters = el('label', 'experiment-filter', 'Case and plan');
    const select = el('select');
    for (const [index, group] of groups.entries()) {
      const option = el('option', undefined, `${group.case} · ${group.plan}`);
      option.value = String(index);
      select.append(option);
    }
    filters.append(select);
    toolbar.append(heading, groups.length > 1 ? filters
      : el('span', 'experiment-muted', select.options[0].text));
    const results = el('div', 'experiment-content');
    content.append(toolbar, results, methodology());

    function showGroup(group: Group): void {
      const charts = el('div', 'experiment-chart-grid');
      charts.append(
        chart(group.runs, 'elapsed_s', 'Workflow elapsed time', 'Shorter bars indicate faster runs.', ' s'),
        chart(group.runs, 'output_tps', 'Aggregate output rate', 'Output tokens per workflow second.', ' tok/s'),
      );
      results.replaceChildren(charts, details(group.runs));
    }

    select.addEventListener('change', () => showGroup(groups[Number(select.value)]));
    showGroup(groups[0]);
  }

  let loadId = 0;
  fileInput.addEventListener('change', async () => {
    const file = fileInput.files?.[0];
    fileInput.value = '';
    if (!file) return;
    const currentLoad = ++loadId;
    try {
      const experiment = readExperiment(JSON.parse(await file.text()));
      if (currentLoad === loadId) render(experiment, file.name);
    } catch (reason) {
      if (currentLoad !== loadId) return;
      if (source.textContent === 'Loading bundled data…') source.textContent = '';
      error.textContent = reason instanceof SyntaxError
        ? 'The selected file contains invalid JSON.'
        : reason instanceof Error ? reason.message : 'The selected file could not be opened.';
    }
  });

  try {
    const response = await fetch('/experiments.json');
    if (!response.ok) throw new Error('Could not load bundled experiment data.');
    const experiment = readExperiment(await response.json());
    if (loadId === 0) render(experiment, 'Bundled experiment data');
  } catch {
    if (loadId !== 0) return;
    source.textContent = '';
    error.textContent = 'Could not load bundled experiment data. Use Load JSON export to open a local file.';
    content.append(methodology());
  }
}
