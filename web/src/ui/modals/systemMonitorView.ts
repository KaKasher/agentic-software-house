import { ApiError, type StudioApiClient } from '../../api/studioClient';
import type { SystemMemory, SystemMetrics } from '../../types/backend';
import { el } from '../dom';

function metric(label: string, value: string, percent: number | null): HTMLElement {
  const row = el('div', 'system-metric');
  const head = el('div', 'system-metric-head');
  head.append(el('span', 'system-metric-label', label), el('span', 'system-metric-value', value));
  row.append(head);
  if (percent !== null) {
    const meter = el('meter', 'system-meter');
    meter.max = 100;
    meter.value = percent;
    meter.setAttribute('aria-label', label);
    row.append(meter);
  }
  return row;
}

function memoryMetric(label: string, memory: SystemMemory | null): HTMLElement {
  if (!memory) return metric(label, 'Unavailable', null);
  const gib = (bytes: number) => (bytes / 1024 ** 3).toFixed(1);
  return metric(
    label,
    `${gib(memory.used_bytes)} / ${gib(memory.total_bytes)} GiB`,
    (memory.used_bytes / memory.total_bytes) * 100
  );
}

function renderSample(sample: SystemMetrics, previous: SystemMetrics['cpu']): HTMLElement[] {
  const host = el('div', 'studio-card system-card');
  const heading = el('div', 'studio-card-head');
  heading.append(el('h3', 'system-card-title', 'Studio host'));
  if (sample.cpu?.logical_cores) {
    heading.append(el('span', 'mono-badge', `${sample.cpu.logical_cores} logical cores`));
  }
  host.append(heading);

  const total = sample.cpu && previous ? sample.cpu.total_ticks - previous.total_ticks : 0;
  const busy = sample.cpu && previous ? sample.cpu.busy_ticks - previous.busy_ticks : 0;
  const cpu = total > 0 && busy >= 0 && busy <= total ? (busy / total) * 100 : null;
  host.append(
    metric('CPU usage', cpu === null ? (sample.cpu ? 'Measuring…' : 'Unavailable') : `${Math.round(cpu)}%`, cpu),
    memoryMetric('RAM', sample.ram)
  );
  if (sample.swap) host.append(memoryMetric('Swap', sample.swap));

  const cards = [host];
  for (const gpu of sample.gpus) {
    const card = el('div', 'studio-card system-card is-gpu');
    const gpuHeader = el('div', 'studio-card-head');
    gpuHeader.append(el('h3', 'system-card-title', gpu.name), el('span', 'mono-badge', `GPU ${gpu.index}`));
    const utilization = gpu.utilization_percent;
    card.append(
      gpuHeader,
      memoryMetric('VRAM', gpu.vram),
      metric('GPU usage', utilization === null ? 'Unavailable' : `${utilization}%`, utilization)
    );
    cards.push(card);
  }
  if (sample.gpu_error) {
    const card = el('div', 'studio-card system-card is-gpu');
    card.append(el('h3', 'system-card-title', 'GPU'), el('p', 'studio-body-text', sample.gpu_error));
    cards.push(card);
  }
  return cards;
}

export function mountSystemMonitor(
  body: HTMLElement,
  api: StudioApiClient
): () => void {
  const readings = el('div', 'system-monitor');
  readings.append(el('p', 'studio-body-text', 'Reading system usage…'));
  body.replaceChildren(readings);

  let active = true;
  let timer: number | undefined;
  let previous: SystemMetrics['cpu'] = null;
  const refresh = async (): Promise<void> => {
    try {
      const sample = await api.getSystemMetrics();
      if (!active) return;
      readings.replaceChildren(...renderSample(sample, previous));
      previous = sample.cpu;
    } catch (error) {
      if (!active) return;
      previous = null;
      const message = error instanceof ApiError && error.status === 404
        ? 'Restart the Duck Studio server to load the system monitor.'
        : 'Could not read system usage from the Duck Studio server.';
      readings.replaceChildren(el('p', 'studio-body-text', message));
    } finally {
      if (active) timer = window.setTimeout(() => void refresh(), 2000);
    }
  };
  void refresh();
  return () => {
    active = false;
    window.clearTimeout(timer);
  };
}
