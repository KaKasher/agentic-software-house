import type { StudioApiClient } from '../api/studioClient';
import type {
  ApiAgentProfile,
  ProjectTemplate,
  RunSummary,
  ServerStatusResponse,
} from '../types/backend';
import { el } from './dom';
import {
  type LaunchBackend,
  type LaunchRunViewHandle,
  createLaunchRunView,
} from './modals/launchRunView';
import { renderRosterEditorView } from './modals/rosterEditorView';
import {
  type RunsBrowserHandle,
  renderRunsBrowserView,
} from './modals/runsBrowserView';
import { mountSystemMonitor } from './modals/systemMonitorView';

export type ModalKind = 'runs' | 'launch' | 'roster' | 'system' | null;

export interface ModalsCallbacks {
  onSelectRun: (runId: string) => void;
  onRunStarted: (runId: string) => void;
  onRosterUpdated: (profiles: ApiAgentProfile[]) => void;
}

export class StudioModals {
  private readonly api: StudioApiClient;
  private readonly callbacks: ModalsCallbacks;
  private readonly backdropEl: HTMLDivElement;
  private readonly modalEl: HTMLDivElement;
  private readonly titleEl: HTMLHeadingElement;
  private readonly subtabsEl: HTMLDivElement;
  private readonly bodyEl: HTMLDivElement;
  private readonly footerEl: HTMLDivElement;

  private activeKind: ModalKind = null;
  private launchBackend: LaunchBackend = 'live';
  private runsSearch = '';
  private runsCache: RunSummary[] = [];
  private projectsCache: ProjectTemplate[] = [];
  private serversCache: ServerStatusResponse | null = null;
  private rosterDraft: ApiAgentProfile[] = [];
  private rosterBanner: { type: 'error' | 'success'; text: string } | null = null;

  private browseSubtabBtn: HTMLButtonElement | null = null;
  private activeRunsHandle: RunsBrowserHandle | null = null;
  private activeLaunchHandle: LaunchRunViewHandle | null = null;
  private stopSystemMonitor: (() => void) | null = null;

  constructor(mountEl: HTMLElement, api: StudioApiClient, callbacks: ModalsCallbacks) {
    this.api = api;
    this.callbacks = callbacks;

    this.backdropEl = el('div', 'studio-modal-backdrop');
    this.backdropEl.setAttribute('role', 'dialog');
    this.backdropEl.setAttribute('aria-modal', 'true');
    this.backdropEl.addEventListener('click', (e) => {
      if (e.target === this.backdropEl) this.close();
    });

    this.modalEl = el('div', 'studio-modal');
    const header = el('div', 'modal-header');
    this.titleEl = el('h2', 'modal-title', 'Studio');
    this.titleEl.id = 'studio-modal-title';
    this.backdropEl.setAttribute('aria-labelledby', this.titleEl.id);
    const closeBtn = el('button', 'tactile-btn inspector-close', '×');
    closeBtn.type = 'button';
    closeBtn.setAttribute('aria-label', 'Close modal');
    closeBtn.addEventListener('click', () => this.close());
    header.append(this.titleEl, closeBtn);

    this.subtabsEl = el('div', 'modal-subtabs');
    this.bodyEl = el('div', 'modal-body');
    this.footerEl = el('div', 'modal-footer');
    this.modalEl.append(header, this.subtabsEl, this.bodyEl, this.footerEl);
    this.backdropEl.append(this.modalEl);
    mountEl.append(this.backdropEl);
  }

  isOpen(): boolean {
    return this.activeKind !== null;
  }

  close(): void {
    this.stopSystemMonitor?.();
    this.stopSystemMonitor = null;
    this.activeKind = null;
    this.activeRunsHandle = null;
    this.activeLaunchHandle = null;
    this.browseSubtabBtn = null;
    this.backdropEl.classList.remove('is-open');
  }

  dispose(): void {
    this.close();
    this.backdropEl.remove();
  }

  async open(kind: Exclude<ModalKind, null>): Promise<void> {
    this.stopSystemMonitor?.();
    this.stopSystemMonitor = null;
    this.activeKind = kind;
    this.runsSearch = '';
    this.rosterBanner = null;
    this.backdropEl.classList.add('is-open');
    this.modalEl.classList.toggle('is-system', kind === 'system');

    if (kind === 'system') {
      this.titleEl.textContent = 'System Monitor';
      this.subtabsEl.replaceChildren();
      this.footerEl.replaceChildren();
      this.stopSystemMonitor = mountSystemMonitor(this.bodyEl, this.api);
    } else if (kind === 'runs' || kind === 'launch') {
      this.renderRunsOrLaunch();
      void this.refreshRunsAndProjects();
    } else if (kind === 'roster') {
      this.activeRunsHandle = null;
      this.activeLaunchHandle = null;
      this.browseSubtabBtn = null;
      this.titleEl.textContent = 'Team Roster · config/agents.json';
      this.subtabsEl.textContent = '';
      this.bodyEl.textContent = 'Loading roster…';
      this.footerEl.textContent = '';
      try {
        const res = await this.api.getRoster();
        this.rosterDraft = res.profiles.map((p) => ({
          ...p,
          specialties: [...p.specialties],
          persona_prompt: [...p.persona_prompt],
        }));
      } catch (err) {
        this.rosterBanner = {
          type: 'error',
          text: err instanceof Error ? err.message : 'Failed to load roster',
        };
      }
      if (this.activeKind === 'roster') {
        this.renderRosterEditor();
      }
    }
  }

  private async refreshRunsAndProjects(): Promise<void> {
    const [runsRes, projRes, srvRes] = await Promise.all([
      this.api.listRuns().catch(() => null),
      this.api.listProjects().catch(() => null),
      this.api.getServerStatus().catch(() => null),
    ]);
    if (runsRes) this.runsCache = runsRes.runs;
    if (projRes) this.projectsCache = projRes.projects;
    if (srvRes) this.serversCache = srvRes;

    if (this.browseSubtabBtn) {
      this.browseSubtabBtn.textContent = `Browse Runs (${this.runsCache.length})`;
    }
    if (this.activeKind === 'launch' && this.activeLaunchHandle) {
      this.activeLaunchHandle.updateMetadata(this.projectsCache, this.serversCache);
    } else if (this.activeKind === 'runs' && this.activeRunsHandle) {
      this.activeRunsHandle.updateRuns(this.runsCache);
    }
  }

  private renderRunsOrLaunch(): void {
    const isLaunch = this.activeKind === 'launch';
    this.titleEl.textContent = isLaunch ? 'Launch New Run' : 'Runs Browser & Launcher';

    this.subtabsEl.textContent = '';
    const tabsWrap = el('div', 'filter-strip');
    const browseBtn = el(
      'button',
      `tactile-btn ${!isLaunch ? 'is-active' : ''}`,
      `Browse Runs (${this.runsCache.length})`
    );
    browseBtn.type = 'button';
    browseBtn.addEventListener('click', () => {
      this.activeKind = 'runs';
      this.renderRunsOrLaunch();
    });
    this.browseSubtabBtn = browseBtn;

    const newBtn = el('button', `tactile-btn ${isLaunch ? 'is-active' : ''}`, '+ New Run');
    newBtn.type = 'button';
    newBtn.addEventListener('click', () => {
      this.activeKind = 'launch';
      this.renderRunsOrLaunch();
    });
    tabsWrap.append(browseBtn, newBtn);

    const refreshBtn = el('button', 'tactile-btn', 'Refresh');
    refreshBtn.type = 'button';
    refreshBtn.addEventListener('click', () => void this.refreshRunsAndProjects());
    this.subtabsEl.append(tabsWrap, refreshBtn);

    if (isLaunch) {
      this.activeRunsHandle = null;
      this.activeLaunchHandle = createLaunchRunView(
        this.bodyEl,
        this.footerEl,
        {
          backend: this.launchBackend,
          projects: this.projectsCache,
          servers: this.serversCache,
          error: null,
          launching: false,
        },
        {
          api: this.api,
          isModalLaunchActive: () => this.activeKind === 'launch',
          onBackendChange: (backend) => {
            this.launchBackend = backend;
          },
          onServersUpdated: (servers) => {
            this.serversCache = servers;
          },
          onClose: () => this.close(),
          onRunStarted: this.callbacks.onRunStarted,
        }
      );
    } else {
      this.activeLaunchHandle = null;
      this.activeRunsHandle = renderRunsBrowserView(
        this.bodyEl,
        this.footerEl,
        {
          runs: this.runsCache,
          search: this.runsSearch,
        },
        {
          onSearchChange: (q) => {
            this.runsSearch = q;
          },
          onSelectRun: (runId) => {
            this.close();
            this.callbacks.onSelectRun(runId);
          },
        }
      );
    }
  }

  private renderRosterEditor(): void {
    this.activeRunsHandle = null;
    this.activeLaunchHandle = null;
    this.browseSubtabBtn = null;
    renderRosterEditorView(
      this.subtabsEl,
      this.bodyEl,
      this.footerEl,
      {
        draft: this.rosterDraft,
        banner: this.rosterBanner,
      },
      {
        onRerender: () => this.renderRosterEditor(),
        onReload: () => void this.open('roster'),
        onClose: () => this.close(),
        onSave: async () => {
          this.rosterBanner = null;
          try {
            const res = await this.api.saveRoster(this.rosterDraft);
            this.rosterDraft = res.profiles.map((p) => ({
              ...p,
              specialties: [...p.specialties],
              persona_prompt: [...p.persona_prompt],
            }));
            this.rosterBanner = {
              type: 'success',
              text: `Saved ${res.profiles.length} colleagues to config/agents.json.`,
            };
            this.callbacks.onRosterUpdated(res.profiles);
          } catch (err) {
            this.rosterBanner = {
              type: 'error',
              text: err instanceof Error ? err.message : 'Save failed',
            };
          }
          this.renderRosterEditor();
        },
      }
    );
  }
}
