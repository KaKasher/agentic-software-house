import type { StudioApiClient } from '../api/studioClient';
import type {
  DerivedRunView,
  MemoryResponse,
  RunPlaybackState,
} from '../types/backend';
import type { ColleagueProfile } from '../types/studio';
import { brainTraceSignature } from './brainRenderer';
import { el, isNearScrollEnd, resolveStatusDotClass } from './dom';
import { renderBoardTab } from './runPanelTabs/boardTab';
import {
  type BrainsTabState,
  renderBrainsTab,
} from './runPanelTabs/brainsTab';
import { type FeedFilter, renderFeedTab } from './runPanelTabs/feedTab';
import { RunFileCache, renderFilesTab } from './runPanelTabs/filesTab';
import { renderMemoryTab } from './runPanelTabs/memoryTab';

export type RunPanelTab = 'feed' | 'board' | 'brains' | 'files' | 'memory';

export interface RunPanelCallbacks {
  onClose: () => void;
  onSelectAgent: (agentId: string) => void;
  onSeekSeconds: (sec: number) => void;
  onToggleBrainSync: () => void;
  onLoadPrompt: (seq: number) => Promise<Array<{ role: string; content: string }> | null>;
  onSelectMemoryJournal: (journal: string, replayUntil: number | null) => void;
  onWideChange?: (wide: boolean) => void;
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
  private lastBrainContext = '';

  private isOpen = false;
  private isWide = false;
  private activeTab: RunPanelTab = 'feed';
  private feedFilter: FeedFilter = 'all';
  private readonly brainState: BrainsTabState = {
    agentFilter: 'all',
    kindFilter: 'all',
    search: '',
    limit: 60,
  };

  private selectedFilePath: string | null = null;
  private readonly fileCache = new RunFileCache();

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
    this.lastBrainContext = '';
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
    if (this.activeTab !== tab) this.lastBrainContext = '';
    this.activeTab = tab;
    if (opts?.agentFilter !== undefined) {
      this.brainState.agentFilter = opts.agentFilter;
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
    const runChanged = this.fileCache.syncRun(view?.summary.id ?? null);
    if (runChanged) {
      this.selectedFilePath = null;
    }

    this.lastView = view;
    this.lastPlayback = playback;
    this.lastMemory = memory;
    this.lastMemSelection = memSelection;
    this.rosterById = new Map(roster.map((p) => [p.id, p]));

    if (view) {
      this.titleEl.textContent = view.summary.id;
      this.statusDotEl.className = resolveStatusDotClass({
        isLive: Boolean(playback?.mode === 'live' && playback.connected),
        success: view.summary.success,
      });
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
      return `brains:${v.summary.id}:${this.brainState.agentFilter}:${this.brainState.kindFilter}:${this.brainState.search}:${this.brainState.limit}:${pb?.brainSyncToTimeline}:${v.summary.has_llm_calls}:${brainTraceSignature(v.brainEntries)}`;
    }
    if (this.activeTab === 'files') {
      return `files:${v.summary.id}:${this.selectedFilePath ?? ''}:${v.candidateFiles.length}:${this.fileCache.size}`;
    }
    return `memory:${this.lastMemory?.path ?? ''}:${this.lastMemory?.replay_until ?? ''}:${this.lastMemory?.stats.recollections ?? 0}:${this.lastMemSelection.journal ?? ''}`;
  }

  private render(): void {
    const scrollTop = this.scrollEl.scrollTop;
    const brainContext = `${this.lastView?.summary.id ?? ''}:${this.brainState.agentFilter}`;
    const followLatest = brainContext !== this.lastBrainContext || isNearScrollEnd(this.scrollEl);
    this.scrollEl.textContent = '';
    const v = this.lastView;
    if (!v) {
      this.scrollEl.append(
        el('p', 'studio-body-text', 'Pick or launch a run to inspect live activity, thinking, and logs.')
      );
      return;
    }

    switch (this.activeTab) {
      case 'feed':
        renderFeedTab(this.scrollEl, v, {
          filter: this.feedFilter,
          rosterById: this.rosterById,
          onFilterChange: (f) => {
            this.feedFilter = f;
            this.lastRenderSig = '';
            this.render();
          },
          onOpenConsole: () => this.openConsole(),
          onSeekSeconds: this.callbacks.onSeekSeconds,
          onSelectAgent: this.callbacks.onSelectAgent,
        });
        break;
      case 'board':
        renderBoardTab(this.scrollEl, v, {
          playback: this.lastPlayback,
          rosterById: this.rosterById,
          onOpenConsole: () => this.openConsole(),
          onSelectAgent: this.callbacks.onSelectAgent,
        });
        break;
      case 'brains':
        renderBrainsTab(this.scrollEl, v, {
          state: this.brainState,
          playback: this.lastPlayback,
          rosterById: this.rosterById,
          onToggleBrainSync: this.callbacks.onToggleBrainSync,
          onSelectAgent: this.callbacks.onSelectAgent,
          onLoadPrompt: this.callbacks.onLoadPrompt,
          onStateChange: () => {
            this.lastRenderSig = this.computeSignature();
          },
        });
        if (this.isOpen) {
          this.lastBrainContext = brainContext;
          this.scrollEl.scrollTop = followLatest ? this.scrollEl.scrollHeight : scrollTop;
        }
        break;
      case 'files':
        if (
          v.candidateFiles.length > 0 &&
          (!this.selectedFilePath || !v.candidateFiles.some((f) => f.path === this.selectedFilePath))
        ) {
          this.selectedFilePath = v.candidateFiles[0].path;
        }
        renderFilesTab(this.scrollEl, v, {
          api: this.api,
          cache: this.fileCache,
          selectedFilePath: this.selectedFilePath,
          onSelectFile: (path) => {
            if (this.selectedFilePath === path) return;
            this.selectedFilePath = path;
            this.lastRenderSig = '';
            this.render();
          },
          onFileLoaded: (runId, path) => {
            if (
              this.activeTab === 'files' &&
              this.selectedFilePath === path &&
              this.lastView?.summary.id === runId
            ) {
              this.lastRenderSig = '';
              this.render();
            }
          },
        });
        break;
      case 'memory':
        renderMemoryTab(
          this.scrollEl,
          this.lastMemory,
          this.lastMemSelection,
          this.rosterById,
          this.callbacks.onSelectAgent,
          this.callbacks.onSelectMemoryJournal
        );
        break;
    }
  }
}
