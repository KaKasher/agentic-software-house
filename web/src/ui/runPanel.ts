import type { StudioApiClient } from '../api/studioClient';
import type {
  DerivedFeedItem,
  DerivedRunView,
  MemoryResponse,
  RunPlaybackState,
} from '../types/backend';
import type { ColleagueProfile } from '../types/studio';
import {
  createBrainEntryCard,
  formatTimeSec,
  formatTokens,
  renderFormattedText,
  renderTeamMemoryOverview,
} from './brainRenderer';

export type RunPanelTab = 'feed' | 'board' | 'brains' | 'files' | 'memory';
type FeedFilter = 'all' | 'chat' | 'tasks' | 'console';
type BrainKindFilter = 'all' | 'thinking' | 'outputs' | 'tools' | 'llm' | 'errors';

export interface RunPanelCallbacks {
  onClose: () => void;
  onSelectAgent: (agentId: string) => void;
  onSeekSeconds: (sec: number) => void;
  onToggleBrainSync: () => void;
  onLoadPrompt: (seq: number) => Promise<Array<{ role: string; content: string }> | null>;
  onSelectMemoryJournal: (journal: string, replayUntil: number | null) => void;
  onWideChange?: (wide: boolean) => void;
}

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

export class RunPanel {
  private readonly api: StudioApiClient;
  private readonly callbacks: RunPanelCallbacks;
  private readonly backdropEl: HTMLDivElement;
  private readonly panelEl: HTMLElement;
  private readonly titleEl: HTMLHeadingElement;
  private readonly statusDotEl: HTMLSpanElement;
  private readonly wideBtn: HTMLButtonElement;
  private readonly tabBtns = new Map<RunPanelTab, HTMLButtonElement>();
  private readonly scrollEl: HTMLDivElement;

  private isOpen = false;
  private isWide = false;
  private activeTab: RunPanelTab = 'feed';
  private feedFilter: FeedFilter = 'all';
  private brainAgentFilter = 'all';
  private brainKindFilter: BrainKindFilter = 'all';
  private brainSearch = '';
  private brainLimit = 60;

  private selectedFilePath: string | null = null;
  private readonly fileCache = new Map<string, { content: string; truncated: boolean; size: number }>();

  private lastView: DerivedRunView | null = null;
  private lastPlayback: RunPlaybackState | null = null;
  private lastMemory: MemoryResponse | null = null;
  private lastMemSelection: { journal: string | null; replayUntil: number | null } = {
    journal: null,
    replayUntil: null,
  };
  private rosterById = new Map<string, ColleagueProfile>();
  private lastRenderSig = '';

  constructor(mountEl: HTMLElement, api: StudioApiClient, callbacks: RunPanelCallbacks) {
    this.api = api;
    this.callbacks = callbacks;

    this.backdropEl = el('div', 'run-panel-backdrop');
    this.backdropEl.addEventListener('click', () => this.callbacks.onClose());

    this.panelEl = el('aside', 'run-panel');
    this.panelEl.setAttribute('aria-label', 'Run Inspector');
    this.panelEl.setAttribute('aria-hidden', 'true');

    const header = el('div', 'run-panel-header');
    const titleWrap = el('div', 'run-panel-title-wrap');
    this.statusDotEl = el('span', 'status-dot');
    this.titleEl = el('h2', 'run-panel-title', 'Run Inspector');
    titleWrap.append(this.statusDotEl, this.titleEl);

    const actions = el('div', 'run-panel-actions');
    this.wideBtn = el('button', 'tactile-btn follow-btn', 'Wide');
    this.wideBtn.type = 'button';
    this.wideBtn.title = 'Toggle wide view';
    this.wideBtn.addEventListener('click', () => {
      this.setWide(!this.isWide);
    });

    const closeBtn = el('button', 'tactile-btn inspector-close', '×');
    closeBtn.type = 'button';
    closeBtn.setAttribute('aria-label', 'Close run inspector');
    closeBtn.addEventListener('click', () => this.callbacks.onClose());

    actions.append(this.wideBtn, closeBtn);
    header.append(titleWrap, actions);

    const tabsRow = el('div', 'panel-tabs');
    const tabs: Array<{ id: RunPanelTab; label: string }> = [
      { id: 'feed', label: 'Feed' },
      { id: 'board', label: 'Board' },
      { id: 'brains', label: 'Brains' },
      { id: 'files', label: 'Files' },
      { id: 'memory', label: 'Memory' },
    ];
    for (const t of tabs) {
      const btn = el('button', 'panel-tab-btn', t.label);
      btn.type = 'button';
      btn.dataset.panelTab = t.id;
      btn.addEventListener('click', () => this.setTab(t.id));
      this.tabBtns.set(t.id, btn);
      tabsRow.append(btn);
    }

    this.scrollEl = el('div', 'panel-scroll');
    const drawerHandle = el('div', 'drawer-handle');
    drawerHandle.setAttribute('aria-hidden', 'true');
    this.panelEl.append(drawerHandle, header, tabsRow, this.scrollEl);

    mountEl.append(this.backdropEl, this.panelEl);
    this.setTab('feed');
  }

  getIsOpen(): boolean {
    return this.isOpen;
  }

  getIsWide(): boolean {
    return this.isWide;
  }

  private setWide(wide: boolean): void {
    if (this.isWide === wide) return;
    this.isWide = wide;
    this.panelEl.classList.toggle('is-wide', this.isWide);
    this.wideBtn.classList.toggle('is-following', this.isWide);
    this.wideBtn.textContent = this.isWide ? 'Compact' : 'Wide';
    this.callbacks.onWideChange?.(this.isWide);
  }

  setOpen(open: boolean): void {
    if (this.isOpen === open) return;
    this.isOpen = open;
    this.panelEl.classList.toggle('is-open', open);
    this.panelEl.setAttribute('aria-hidden', String(!open));
    this.backdropEl.classList.toggle('is-open', open);
    if (open) {
      this.lastRenderSig = '';
      this.render();
    }
  }

  openConsole(): void {
    this.feedFilter = 'console';
    this.setTab('feed');
  }

  setTab(tab: RunPanelTab, opts?: { agentFilter?: string; wide?: boolean }): void {
    this.activeTab = tab;
    if (opts?.agentFilter !== undefined) {
      this.brainAgentFilter = opts.agentFilter;
    }
    if (opts?.wide !== undefined) {
      this.setWide(opts.wide);
    }
    for (const [id, btn] of this.tabBtns) {
      btn.classList.toggle('is-active', id === tab);
    }
    this.lastRenderSig = '';
    this.render();
  }

  update(
    view: DerivedRunView | null,
    playback: RunPlaybackState | null,
    roster: ColleagueProfile[],
    memory: MemoryResponse | null,
    memSelection: { journal: string | null; replayUntil: number | null }
  ): void {
    this.lastView = view;
    this.lastPlayback = playback;
    this.lastMemory = memory;
    this.lastMemSelection = memSelection;
    this.rosterById = new Map(roster.map((p) => [p.id, p]));

    if (view) {
      this.titleEl.textContent = view.summary.id;
      this.statusDotEl.className = 'status-dot';
      if (playback?.mode === 'live' && playback.connected) {
        this.statusDotEl.classList.add('is-live');
      } else if (view.summary.success === true) {
        this.statusDotEl.classList.add('is-pass');
      } else if (view.summary.success === false) {
        this.statusDotEl.classList.add('is-fail');
      } else {
        this.statusDotEl.classList.add('is-warn');
      }
    }

    if (!this.isOpen) return;

    const sig = this.computeSignature();
    if (sig === this.lastRenderSig) return;
    this.lastRenderSig = sig;
    this.render();
  }

  private computeSignature(): string {
    if (!this.lastView) return `empty:${this.activeTab}`;
    const v = this.lastView;
    const pb = this.lastPlayback;
    if (this.activeTab === 'feed') {
      return `feed:${this.feedFilter}:${v.summary.id}:${v.summary.status}:${v.summary.error ?? ''}:${v.feed.length}:${v.consoleLines.length}`;
    }
    if (this.activeTab === 'board') {
      return `board:${v.summary.id}:${v.summary.status}:${v.summary.error ?? ''}:${v.tasks.map((t) => `${t.id}:${t.status}:${t.peerReview?.thread.length ?? 0}`).join(',')}:${v.finalReviews.length}:${v.checkResult?.passed}:${v.usage?.total.total_tokens ?? 0}:${Boolean(v.report)}`;
    }
    if (this.activeTab === 'brains') {
      return `brains:${v.summary.id}:${this.brainAgentFilter}:${this.brainKindFilter}:${this.brainSearch}:${this.brainLimit}:${pb?.brainSyncToTimeline}:${v.brainEntries.length}:${v.brainEntries[v.brainEntries.length - 1]?.id ?? ''}:${v.summary.has_llm_calls}`;
    }
    if (this.activeTab === 'files') {
      return `files:${v.summary.id}:${this.selectedFilePath ?? ''}:${v.candidateFiles.length}:${this.fileCache.size}`;
    }
    return `memory:${this.lastMemory?.path ?? ''}:${this.lastMemory?.replay_until ?? ''}:${this.lastMemory?.stats.recollections ?? 0}:${this.lastMemSelection.journal ?? ''}`;
  }

  private render(): void {
    this.scrollEl.textContent = '';
    const v = this.lastView;
    if (!v) {
      this.scrollEl.append(el('p', 'studio-body-text', 'Pick or launch a run to inspect live activity, thinking, and logs.'));
      return;
    }

    switch (this.activeTab) {
      case 'feed':
        this.renderFeed(v);
        break;
      case 'board':
        this.renderBoard(v);
        break;
      case 'brains':
        this.renderBrains(v);
        break;
      case 'files':
        this.renderFiles(v);
        break;
      case 'memory':
        this.renderMemory();
        break;
    }
  }

  private renderFeed(v: DerivedRunView): void {
    const filters = el('div', 'filter-strip');
    const opts: Array<{ id: FeedFilter; label: string }> = [
      { id: 'all', label: `All (${v.feed.length})` },
      { id: 'chat', label: 'Chat & Debate' },
      { id: 'tasks', label: 'Tasks & Reviews' },
      { id: 'console', label: `Console (${v.consoleLines.length})` },
    ];
    for (const opt of opts) {
      const btn = el('button', `filter-chip ${this.feedFilter === opt.id ? 'is-active' : ''}`, opt.label);
      btn.type = 'button';
      btn.addEventListener('click', () => {
        this.feedFilter = opt.id;
        this.lastRenderSig = '';
        this.render();
      });
      filters.append(btn);
    }
    this.scrollEl.append(filters);

    if (this.feedFilter === 'console') {
      if (v.consoleLines.length === 0) {
        this.scrollEl.append(el('p', 'studio-body-text', 'No stdout/stderr console lines recorded for this run.'));
        return;
      }
      const box = el('div', 'code-viewer-wrap');
      box.append(el('div', 'code-viewer-head', `console.log (${v.consoleLines.length} lines)`));
      const pre = el('pre', 'code-viewer-pre');
      const errRe = /(Traceback|Error:|Exception:|couldn't bind| E srv |out of memory|exiting due to|failed)/i;
      for (const line of v.consoleLines) {
        const lineEl = el('div', errRe.test(line) ? 'console-line is-error' : 'console-line', line || ' ');
        pre.append(lineEl);
      }
      box.append(pre);
      this.scrollEl.append(box);
      return;
    }

    if (
      v.summary.error ||
      v.summary.status === 'crashed' ||
      v.summary.status === 'stopped' ||
      v.summary.status === 'interrupted'
    ) {
      const isCrash = v.summary.status === 'crashed' || (v.summary.status !== 'stopped' && v.summary.status !== 'interrupted');
      const callout = el('div', isCrash ? 'error-banner run-outcome-banner' : 'warn-banner run-outcome-banner');
      const msg = el(
        'span',
        undefined,
        v.summary.error || (v.summary.status === 'stopped' ? 'Run stopped by user.' : 'Run ended unexpectedly.')
      );
      const viewConsoleBtn = el('button', 'tactile-btn', 'View Console');
      viewConsoleBtn.type = 'button';
      viewConsoleBtn.addEventListener('click', () => this.openConsole());
      callout.append(msg, viewConsoleBtn);
      this.scrollEl.append(callout);
    }

    const items = v.feed.filter((item) => {
      if (this.feedFilter === 'chat') return item.kind === 'chat' || item.kind === 'debate';
      if (this.feedFilter === 'tasks') return item.kind !== 'chat' && item.kind !== 'debate';
      return true;
    });

    if (items.length === 0) {
      this.scrollEl.append(el('p', 'studio-body-text', 'No matching events up to this point in the timeline.'));
      return;
    }

    for (const item of [...items].reverse()) {
      this.scrollEl.append(this.createFeedCard(item));
    }
  }

  private createFeedCard(item: DerivedFeedItem): HTMLElement {
    const card = el('article', 'studio-card is-clickable');
    card.title = 'Click to jump timeline to this event';
    card.addEventListener('click', (e) => {
      if ((e.target as HTMLElement).closest('button')) return;
      this.callbacks.onSeekSeconds(item.seconds);
    });

    const head = el('div', 'studio-card-head');
    const title = el('div', 'studio-card-title');
    if (item.agentId) {
      const profile = this.rosterById.get(item.agentId);
      const btn = el('button', 'agent-chip-btn');
      btn.type = 'button';
      if (profile) {
        const sw = el('span', 'roster-swatch');
        sw.style.background = profile.accentHex;
        btn.append(sw);
      }
      btn.append(el('span', undefined, profile?.shortName ?? item.agentId));
      btn.addEventListener('click', () => this.callbacks.onSelectAgent(item.agentId!));
      title.append(btn);
    }
    const toneClass = item.tone === 'pass' ? 'is-pass' : item.tone === 'fail' ? 'is-fail' : item.tone === 'warn' ? 'is-warn' : item.tone === 'chat' ? 'is-chat' : 'is-info';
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

  private renderBoard(v: DerivedRunView): void {
    if (
      v.summary.error ||
      v.summary.status === 'crashed' ||
      v.summary.status === 'stopped' ||
      v.summary.status === 'interrupted'
    ) {
      const isCrash = v.summary.status === 'crashed' || (v.summary.status !== 'stopped' && v.summary.status !== 'interrupted');
      const callout = el('div', isCrash ? 'error-banner run-outcome-banner' : 'warn-banner run-outcome-banner');
      callout.append(
        el(
          'span',
          undefined,
          v.summary.error || (v.summary.status === 'stopped' ? 'Run stopped by user.' : 'Run ended before completing.')
        )
      );
      const consoleBtn = el('button', 'tactile-btn', 'View Console');
      consoleBtn.type = 'button';
      consoleBtn.addEventListener('click', () => this.openConsole());
      callout.append(consoleBtn);
      this.scrollEl.append(callout);
    }

    // Summary & Usage
    const sumCard = el('div', 'studio-card');
    const sumHead = el('div', 'studio-card-head');
    const left = el('div', 'studio-card-title');
    const stTone = v.summary.success === true ? 'is-pass' : v.summary.success === false ? 'is-fail' : 'is-warn';
    left.append(
      el('span', `mono-badge ${stTone}`, v.summary.status),
      el('span', 'mono-badge', v.summary.backend),
      el('span', 'mono-badge', `Round ${this.lastPlayback?.round || v.summary.rounds || 0}`)
    );
    if (v.summary.personas !== null) {
      left.append(el('span', 'mono-badge', v.summary.personas ? 'Personas ON' : 'No Personas'));
    }
    sumHead.append(left, el('span', 'mono-badge', formatTimeSec(v.summary.seconds ?? this.lastPlayback?.durationSec ?? 0)));
    sumCard.append(sumHead);

    if (v.brief) {
      sumCard.append(el('p', 'studio-body-text', v.brief));
    }

    if (v.usage?.total) {
      const ug = el('div', 'usage-grid');
      const pStat = el('div', 'usage-stat');
      pStat.append(el('span', 'usage-stat-label', 'Prompt Tok'), el('span', 'usage-stat-val', formatTokens(v.usage.total.prompt_tokens)));
      const cStat = el('div', 'usage-stat');
      cStat.append(el('span', 'usage-stat-label', 'Compl Tok'), el('span', 'usage-stat-val', formatTokens(v.usage.total.completion_tokens)));
      const tStat = el('div', 'usage-stat');
      tStat.append(el('span', 'usage-stat-label', 'Total Tok'), el('span', 'usage-stat-val', formatTokens(v.usage.total.total_tokens)));
      ug.append(pStat, cStat, tStat);
      sumCard.append(ug);

      const phaseEntries = Object.entries(v.usage.by_phase ?? {}).filter(([, u]) => u.total_tokens > 0);
      const agentEntries = Object.entries(v.usage.by_agent ?? {}).filter(([, u]) => u.total_tokens > 0);
      if (phaseEntries.length > 0 || agentEntries.length > 0) {
        const uDet = el('details', 'brain-block');
        const uSum = el('summary', 'brain-summary');
        uSum.append(el('span', undefined, 'Token Breakdown'), el('span', 'mono-badge', `${agentEntries.length} agents`));
        const uBody = el('div', 'brain-text-prose');
        if (phaseEntries.length > 0) {
          const pRow = el('div', 'filter-strip');
          for (const [ph, u] of phaseEntries) {
            pRow.append(el('span', 'mono-badge', `${ph}: ${formatTokens(u.total_tokens)}`));
          }
          uBody.append(pRow);
        }
        if (agentEntries.length > 0) {
          const aRow = el('div', 'filter-strip');
          aRow.style.marginTop = '5px';
          for (const [aid, u] of agentEntries) {
            const name = this.rosterById.get(aid)?.shortName ?? aid;
            aRow.append(el('span', 'mono-badge is-info', `${name}: ${formatTokens(u.total_tokens)}`));
          }
          uBody.append(aRow);
        }
        uDet.append(uSum, uBody);
        sumCard.append(uDet);
      }
    }

    if (v.acceptanceCriteria.length > 0) {
      const det = el('details', 'brain-block');
      const sum = el('summary', 'brain-summary');
      sum.append(el('span', undefined, 'Acceptance Criteria'), el('span', 'mono-badge', String(v.acceptanceCriteria.length)));
      const ul = el('ul', 'studio-list-ul');
      ul.style.padding = '6px 10px 8px 24px';
      for (const crit of v.acceptanceCriteria) {
        ul.append(el('li', undefined, crit));
      }
      det.append(sum, ul);
      sumCard.append(det);
    }
    this.scrollEl.append(sumCard);

    // Tasks DAG
    for (const task of v.tasks) {
      const card = el('div', 'studio-card');
      const head = el('div', 'studio-card-head');
      const leftT = el('div', 'studio-card-title');
      const tone =
        task.status === 'approved' || task.status === 'committed' ? 'is-pass' :
        task.status === 'failed' || task.status === 'conflict' ? 'is-fail' :
        task.status === 'flagged' ? 'is-warn' :
        task.status === 'coding' ? 'is-info' : '';
      leftT.append(el('span', 'mono-badge', task.id), el('span', `mono-badge ${tone}`, task.status));
      if (task.owner) {
        const p = this.rosterById.get(task.owner);
        const btn = el('button', 'agent-chip-btn');
        btn.type = 'button';
        if (p) {
          const sw = el('span', 'roster-swatch');
          sw.style.background = p.accentHex;
          btn.append(sw);
        }
        btn.append(el('span', undefined, p?.shortName ?? task.owner));
        btn.addEventListener('click', () => this.callbacks.onSelectAgent(task.owner!));
        leftT.append(btn);
      }
      head.append(leftT);
      if (task.commit) {
        head.append(el('span', 'mono-badge', task.commit.slice(0, 7)));
      }
      card.append(head, el('p', 'studio-body-text', task.description));

      if (task.depends_on.length > 0) {
        card.append(el('div', 'mono-badge', `Deps: ${task.depends_on.join(', ')}`));
      }
      if (task.error) {
        const err = el('div', 'brain-block is-error');
        err.append(el('pre', 'brain-pre', task.error));
        card.append(err);
      }
      if (task.peerReview) {
        const pr = task.peerReview;
        const det = el('details', 'brain-block');
        if (!pr.approved) det.open = true;
        const revName = pr.reviewer_id ? (this.rosterById.get(pr.reviewer_id)?.shortName ?? pr.reviewer_id) : 'Peer';
        const prSum = el('summary', 'brain-summary');
        prSum.append(
          el('span', undefined, `Peer Review · ${revName}`),
          el('span', `mono-badge ${pr.approved ? 'is-pass' : 'is-warn'}`, pr.approved ? 'approved' : 'flagged')
        );
        const body = el('div', 'brain-text-prose');
        for (const comment of pr.comments) {
          renderFormattedText(body, comment);
        }
        for (const turn of pr.thread) {
          const tName = this.rosterById.get(turn.author)?.shortName ?? turn.author;
          const turnBox = el('div', 'peer-turn-row');
          turnBox.append(el('span', 'mono-badge', tName));
          renderFormattedText(turnBox, turn.text);
          body.append(turnBox);
        }
        det.append(prSum, body);
        card.append(det);
      }
      this.scrollEl.append(card);
    }

    // Acceptance Check Result
    if (v.checkResult) {
      const cCard = el('div', 'studio-card');
      const head = el('div', 'studio-card-head');
      head.append(
        el('span', 'studio-card-title', 'Acceptance Check'),
        el('span', `mono-badge ${v.checkResult.passed ? 'is-pass' : 'is-fail'}`, v.checkResult.passed ? 'PASS' : `EXIT ${v.checkResult.returncode}`)
      );
      cCard.append(head);
      if (v.checkResult.command) {
        cCard.append(el('span', 'mono-badge', v.checkResult.command));
      }
      if (v.checkResult.output) {
        cCard.append(el('pre', 'brain-pre', v.checkResult.output));
      }
      this.scrollEl.append(cCard);
    }

    // Final Reviews
    for (const rev of v.finalReviews) {
      const rCard = el('div', 'studio-card');
      const head = el('div', 'studio-card-head');
      const rName = rev.reviewerId ? (this.rosterById.get(rev.reviewerId)?.name ?? rev.reviewerId) : 'Final Reviewer';
      head.append(
        el('span', 'studio-card-title', `${rName} · Round ${rev.round ?? '?'}`),
        el('span', `mono-badge ${rev.accepted ? 'is-pass' : 'is-fail'}`, rev.accepted ? 'ACCEPTED' : 'REJECTED')
      );
      rCard.append(head);
      for (const f of rev.findings) {
        rCard.append(el('p', 'studio-body-text', `[${f.task_id}] ${f.message}`));
      }
      this.scrollEl.append(rCard);
    }

    // Raw report.json
    if (v.report) {
      const repDet = el('details', 'brain-block');
      const repSum = el('summary', 'brain-summary');
      repSum.append(el('span', undefined, 'Raw report.json'), el('span', 'mono-badge', 'Inspect'));
      const repPre = el('pre', 'brain-pre');
      try {
        repPre.textContent = JSON.stringify(v.report, null, 2);
      } catch {
        repPre.textContent = String(v.report);
      }
      repDet.append(repSum, repPre);
      this.scrollEl.append(repDet);
    }
  }

  private renderBrains(v: DerivedRunView): void {
    const controls = el('div', 'studio-card');
    const row1 = el('div', 'filter-strip');

    const agentSelect = el('select', 'studio-select');
    agentSelect.setAttribute('aria-label', 'Filter by colleague');
    const allOpt = el('option', undefined, 'All Colleagues');
    allOpt.value = 'all';
    agentSelect.append(allOpt);
    for (const p of this.rosterById.values()) {
      const opt = el('option', undefined, p.name);
      opt.value = p.id;
      agentSelect.append(opt);
    }
    agentSelect.value = this.brainAgentFilter;

    const syncBtn = el(
      'button',
      `filter-chip ${this.lastPlayback?.brainSyncToTimeline ? 'is-active' : ''}`,
      this.lastPlayback?.brainSyncToTimeline ? 'Timeline Sync' : 'Full Run'
    );
    syncBtn.type = 'button';
    syncBtn.title = 'Toggle whether Brains follow the replay scrubber or show the full run';
    syncBtn.addEventListener('click', () => this.callbacks.onToggleBrainSync());

    const searchInput = el('input', 'studio-input');
    searchInput.type = 'search';
    searchInput.placeholder = 'Search thinking, tool, text…';
    searchInput.value = this.brainSearch;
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
      const btn = el('button', `filter-chip ${this.brainKindFilter === k.id ? 'is-active' : ''}`, k.label);
      btn.type = 'button';
      kindBtns.push({ id: k.id, btn });
      row2.append(btn);
    }
    controls.append(row1, row2);

    const listContainer = el('div', 'inspector-tab-pane');
    this.scrollEl.append(controls, listContainer);

    const renderList = () => {
      listContainer.textContent = '';
      const q = this.brainSearch.trim().toLowerCase();
      const filtered = v.brainEntries.filter((entry) => {
        if (this.brainAgentFilter !== 'all' && entry.agentId !== this.brainAgentFilter) return false;
        if (this.brainKindFilter === 'thinking') {
          const th = entry.kind === 'worker_turn' ? entry.thinking : entry.reasoning;
          if (!th.trim()) return false;
        } else if (this.brainKindFilter === 'outputs') {
          const out = entry.kind === 'worker_turn' ? entry.text : entry.content;
          if (!out.trim()) return false;
        } else if (this.brainKindFilter === 'tools') {
          if (entry.kind !== 'worker_turn' || entry.toolCalls.length === 0) return false;
        } else if (this.brainKindFilter === 'llm') {
          if (entry.kind !== 'llm_call') return false;
        } else if (this.brainKindFilter === 'errors') {
          const hasToolErr = entry.kind === 'worker_turn' && entry.toolCalls.some((t) => t.isError);
          if (!entry.error && !hasToolErr && !(entry.kind === 'worker_turn' && entry.loopNotice)) return false;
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
            : !v.summary.has_llm_calls && this.brainKindFilter === 'llm'
              ? 'No planner/reviewer LLM trace (llm-calls.ndjson) was recorded for this run.'
              : v.brainEntries.length === 0
                ? 'No thinking or LLM trace logs recorded for this run yet.'
                : 'No brain entries match the current filter.';
        listContainer.append(el('p', 'studio-body-text', emptyMsg));
        return;
      }

      const total = filtered.length;
      const shown = filtered.slice(-this.brainLimit);
      if (total > shown.length) {
        const moreBtn = el('button', 'tactile-btn', `Show earlier (${total - shown.length} older)`);
        moreBtn.type = 'button';
        moreBtn.addEventListener('click', () => {
          this.brainLimit += 60;
          this.lastRenderSig = this.computeSignature();
          renderList();
        });
        listContainer.append(moreBtn);
      }

      for (const entry of shown) {
        listContainer.append(
          createBrainEntryCard(entry, {
            rosterById: this.rosterById,
            expandThinking: this.brainKindFilter === 'thinking',
            onSelectAgent: (id) => this.callbacks.onSelectAgent(id),
            onLoadPrompt: this.callbacks.onLoadPrompt,
          })
        );
      }
    };

    agentSelect.addEventListener('change', () => {
      this.brainAgentFilter = agentSelect.value;
      this.lastRenderSig = this.computeSignature();
      renderList();
    });
    searchInput.addEventListener('input', () => {
      this.brainSearch = searchInput.value;
      this.lastRenderSig = this.computeSignature();
      renderList();
    });
    for (const item of kindBtns) {
      item.btn.addEventListener('click', () => {
        this.brainKindFilter = item.id;
        for (const other of kindBtns) {
          other.btn.classList.toggle('is-active', other.id === item.id);
        }
        this.lastRenderSig = this.computeSignature();
        renderList();
      });
    }

    renderList();
  }

  private renderFiles(v: DerivedRunView): void {
    const files = v.candidateFiles;
    if (files.length === 0) {
      this.scrollEl.append(el('p', 'studio-body-text', 'No candidate files generated yet.'));
      return;
    }

    if (!this.selectedFilePath || !files.some((f) => f.path === this.selectedFilePath)) {
      this.selectedFilePath = files[0].path;
    }

    const split = el('div', 'files-split');
    const listWrap = el('div', 'studio-card');
    listWrap.append(el('div', 'studio-card-title', `Candidate Output (${files.length} files)`));
    for (const f of files) {
      const btn = el('button', `file-item-btn ${this.selectedFilePath === f.path ? 'is-active' : ''}`);
      btn.type = 'button';
      btn.append(el('span', undefined, f.path), el('span', 'mono-badge', `${f.size} B`));
      btn.addEventListener('click', () => {
        this.selectedFilePath = f.path;
        this.lastRenderSig = '';
        this.render();
      });
      listWrap.append(btn);
    }
    split.append(listWrap);

    if (this.selectedFilePath) {
      const cacheKey = `${v.summary.id}::${this.selectedFilePath}`;
      const viewer = el('div', 'code-viewer-wrap');
      const vHead = el('div', 'code-viewer-head');
      vHead.append(el('span', undefined, this.selectedFilePath));
      const copyBtn = el('button', 'tactile-btn', 'Copy');
      copyBtn.type = 'button';
      vHead.append(copyBtn);
      const pre = el('pre', 'code-viewer-pre', 'Loading file…');
      viewer.append(vHead, pre);
      split.append(viewer);

      const cached = this.fileCache.get(cacheKey);
      if (cached) {
        pre.textContent = cached.content + (cached.truncated ? '\n\n…[file truncated at 256 KB]' : '');
        copyBtn.addEventListener('click', () => {
          void navigator.clipboard?.writeText(cached.content);
          copyBtn.textContent = 'Copied!';
        });
      } else {
        const targetPath = this.selectedFilePath;
        const targetRunId = v.summary.id;
        this.api
          .readCandidateFile(targetRunId, targetPath)
          .then((res) => {
            this.fileCache.set(cacheKey, {
              content: res.content,
              truncated: res.truncated,
              size: res.size,
            });
            if (this.activeTab === 'files' && this.selectedFilePath === targetPath && this.lastView?.summary.id === targetRunId) {
              this.lastRenderSig = '';
              this.render();
            }
          })
          .catch(() => {
            pre.textContent = 'Failed to read file.';
          });
      }
    }

    this.scrollEl.append(split);
  }

  private renderMemory(): void {
    const controls = el('div', 'studio-card');
    const row = el('div', 'filter-strip');
    const select = el('select', 'studio-select');
    select.setAttribute('aria-label', 'Memory journal file');
    const journals = this.lastMemory?.available_journals ?? [];
    if (journals.length === 0) {
      const opt = el('option', undefined, 'runs/memory.jsonl');
      opt.value = '';
      select.append(opt);
    } else {
      for (const j of journals) {
        const opt = el('option', undefined, j.id);
        opt.value = j.id;
        select.append(opt);
      }
      const curMatch = journals.find(
        (j) => j.path === this.lastMemory?.path || j.id === this.lastMemSelection.journal
      );
      if (curMatch) select.value = curMatch.id;
    }

    const replayInput = el('input', 'studio-input');
    replayInput.type = 'number';
    replayInput.min = '1';
    if (this.lastMemory?.max_record_id) {
      replayInput.max = String(this.lastMemory.max_record_id);
    }
    replayInput.placeholder = 'Replay ≤ #ID';
    replayInput.style.width = '112px';
    if (this.lastMemSelection.replayUntil !== null) {
      replayInput.value = String(this.lastMemSelection.replayUntil);
    }

    const applyBtn = el('button', 'tactile-btn', 'Apply');
    applyBtn.type = 'button';
    applyBtn.addEventListener('click', () => {
      const rawNum = replayInput.value.trim();
      const until = rawNum ? Number.parseInt(rawNum, 10) : null;
      this.callbacks.onSelectMemoryJournal(select.value || journals[0]?.id || '', Number.isFinite(until) ? until : null);
    });

    const resetBtn = el('button', 'tactile-btn', 'Latest');
    resetBtn.type = 'button';
    resetBtn.addEventListener('click', () => {
      replayInput.value = '';
      this.callbacks.onSelectMemoryJournal(select.value || journals[0]?.id || '', null);
    });

    select.addEventListener('change', () => {
      replayInput.value = '';
      this.callbacks.onSelectMemoryJournal(select.value, null);
    });

    row.append(select, replayInput, applyBtn, resetBtn);
    controls.append(row);
    this.scrollEl.append(controls);
    this.scrollEl.append(
      renderTeamMemoryOverview(this.lastMemory, this.rosterById, (id) => this.callbacks.onSelectAgent(id))
    );
  }
}
