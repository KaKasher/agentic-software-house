import type { DerivedFeedItem, DerivedRunView } from '../../types/backend';
import type { ColleagueProfile } from '../../types/studio';
import { formatTimeSec } from '../../utils/format';
import { renderFormattedText } from '../brainRenderer';
import { createAgentChip, createRunOutcomeBanner, el } from '../dom';

export type FeedFilter = 'all' | 'chat' | 'tasks' | 'console';

export interface FeedTabContext {
  filter: FeedFilter;
  rosterById: ReadonlyMap<string, ColleagueProfile>;
  onFilterChange: (filter: FeedFilter) => void;
  onOpenConsole: () => void;
  onSeekSeconds: (sec: number) => void;
  onSelectAgent: (agentId: string) => void;
}

const CONSOLE_ERROR_RE =
  /(Traceback|Error:|Exception:|couldn't bind| E srv |out of memory|exiting due to|failed)/i;

function createFeedCard(item: DerivedFeedItem, ctx: FeedTabContext): HTMLElement {
  const card = el('article', 'studio-card is-clickable');
  card.title = 'Click to jump timeline to this event';
  card.addEventListener('click', (e) => {
    if ((e.target as HTMLElement).closest('button')) return;
    ctx.onSeekSeconds(item.seconds);
  });

  const head = el('div', 'studio-card-head');
  const title = el('div', 'studio-card-title');
  if (item.agentId) {
    const profile = ctx.rosterById.get(item.agentId);
    title.append(
      createAgentChip(profile, profile?.shortName ?? item.agentId, () =>
        ctx.onSelectAgent(item.agentId!)
      )
    );
  }
  const toneClass =
    item.tone === 'pass'
      ? 'is-pass'
      : item.tone === 'fail'
        ? 'is-fail'
        : item.tone === 'warn'
          ? 'is-warn'
          : item.tone === 'chat'
            ? 'is-chat'
            : 'is-info';
  title.append(el('span', `mono-badge ${toneClass}`, item.title));
  head.append(title, el('span', 'mono-badge', formatTimeSec(item.seconds)));
  card.append(head);

  if (item.text) {
    if (item.kind === 'chat' || item.kind === 'debate') {
      renderFormattedText(card, item.text);
    } else {
      card.append(el('p', 'studio-body-text', item.text));
    }
  }
  return card;
}

export function renderFeedTab(
  container: HTMLElement,
  v: DerivedRunView,
  ctx: FeedTabContext
): void {
  const filters = el('div', 'filter-strip');
  const opts: Array<{ id: FeedFilter; label: string }> = [
    { id: 'all', label: `All (${v.feed.length})` },
    { id: 'chat', label: 'Chat & Debate' },
    { id: 'tasks', label: 'Tasks & Reviews' },
    { id: 'console', label: `Console (${v.consoleLines.length})` },
  ];
  for (const opt of opts) {
    const btn = el('button', `filter-chip ${ctx.filter === opt.id ? 'is-active' : ''}`, opt.label);
    btn.type = 'button';
    btn.addEventListener('click', () => ctx.onFilterChange(opt.id));
    filters.append(btn);
  }
  container.append(filters);

  if (ctx.filter === 'console') {
    if (v.consoleLines.length === 0) {
      container.append(
        el('p', 'studio-body-text', 'No stdout/stderr console lines recorded for this run.')
      );
      return;
    }
    const box = el('div', 'code-viewer-wrap');
    box.append(el('div', 'code-viewer-head', `console.log (${v.consoleLines.length} lines)`));
    const pre = el('pre', 'code-viewer-pre');
    for (const line of v.consoleLines) {
      const lineEl = el(
        'div',
        CONSOLE_ERROR_RE.test(line) ? 'console-line is-error' : 'console-line',
        line || ' '
      );
      pre.append(lineEl);
    }
    box.append(pre);
    container.append(box);
    return;
  }

  const outcomeBanner = createRunOutcomeBanner(
    v.summary,
    'Run ended unexpectedly.',
    ctx.onOpenConsole
  );
  if (outcomeBanner) {
    container.append(outcomeBanner);
  }

  const items = v.feed.filter((item) => {
    if (ctx.filter === 'chat') return item.kind === 'chat' || item.kind === 'debate';
    if (ctx.filter === 'tasks') return item.kind !== 'chat' && item.kind !== 'debate';
    return true;
  });

  if (items.length === 0) {
    container.append(
      el('p', 'studio-body-text', 'No matching events up to this point in the timeline.')
    );
    return;
  }

  for (const item of [...items].reverse()) {
    container.append(createFeedCard(item, ctx));
  }
}
