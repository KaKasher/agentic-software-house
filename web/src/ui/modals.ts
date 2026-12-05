import type { StudioApiClient } from '../api/studioClient';
import type {
  ApiAgentProfile,
  LaunchRunPayload,
  ProjectTemplate,
  RunSummary,
  ServerStatusResponse,
} from '../types/backend';
import type { AgentRole } from '../types/studio';
import { formatTimeSec, formatTokens } from './brainRenderer';

export type ModalKind = 'runs' | 'launch' | 'roster' | null;

export interface ModalsCallbacks {
  onSelectRun: (runId: string) => void;
  onRunStarted: (runId: string) => void;
  onRosterUpdated: (profiles: ApiAgentProfile[]) => void;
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
  private launchBackend: 'live' | 'pi' | 'scripted' = 'live';
  private runsSearch = '';
  private runsCache: RunSummary[] = [];
  private projectsCache: ProjectTemplate[] = [];
  private serversCache: ServerStatusResponse | null = null;
  private rosterDraft: ApiAgentProfile[] = [];
  private rosterBanner: { type: 'error' | 'success'; text: string } | null = null;
  private launchError: string | null = null;
  private launching = false;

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
    this.activeKind = null;
    this.backdropEl.classList.remove('is-open');
  }

  async open(kind: Exclude<ModalKind, null>): Promise<void> {
    this.activeKind = kind;
    this.runsSearch = '';
    this.rosterBanner = null;
    this.launchError = null;
    this.backdropEl.classList.add('is-open');

    if (kind === 'runs' || kind === 'launch') {
      this.renderRunsOrLaunch();
      void this.refreshRunsAndProjects();
    } else if (kind === 'roster') {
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
        this.rosterBanner = { type: 'error', text: err instanceof Error ? err.message : 'Failed to load roster' };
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
    if (this.activeKind === 'runs' || this.activeKind === 'launch') {
      this.renderRunsOrLaunch();
    }
  }

  private renderRunsOrLaunch(): void {
    const isLaunch = this.activeKind === 'launch';
    this.titleEl.textContent = isLaunch ? 'Launch New Run' : 'Runs Browser & Launcher';

    this.subtabsEl.textContent = '';
    const tabsWrap = el('div', 'filter-strip');
    const browseBtn = el('button', `tactile-btn ${!isLaunch ? 'is-active' : ''}`, `Browse Runs (${this.runsCache.length})`);
    browseBtn.type = 'button';
    browseBtn.addEventListener('click', () => {
      this.activeKind = 'runs';
      this.renderRunsOrLaunch();
    });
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
      this.renderLaunchForm();
    } else {
      this.renderRunsList();
    }
  }

  private renderRunsList(): void {
    this.bodyEl.textContent = '';
    this.footerEl.textContent = '';

    const searchRow = el('div', 'filter-strip');
    const search = el('input', 'studio-input');
    search.type = 'search';
    search.placeholder = 'Filter runs by ID, status, or brief…';
    search.setAttribute('aria-label', 'Filter runs by ID, status, or brief');
    search.value = this.runsSearch;
    search.style.flex = '1 1 200px';

    const countBadge = el('span', 'mono-badge');
    const clearBtn = el('button', 'tactile-btn', 'Clear');
    clearBtn.type = 'button';

    searchRow.append(search, countBadge, clearBtn);

    const listContainer = el('div', 'inspector-tab-pane');
    this.bodyEl.append(searchRow, listContainer);

    const populateList = () => {
      listContainer.textContent = '';
      const q = this.runsSearch.trim().toLowerCase();
      const list = this.runsCache.filter((r) => {
        if (!q) return true;
        return `${r.id} ${r.status} ${r.backend} ${r.brief} ${r.error ?? ''}`.toLowerCase().includes(q);
      });

      countBadge.textContent = q
        ? `Showing ${list.length}/${this.runsCache.length}`
        : `${this.runsCache.length} runs`;
      clearBtn.classList.toggle('is-hidden-el', !q);

      if (list.length === 0) {
        listContainer.append(el('p', 'studio-body-text', 'No matching runs found under runs/.'));
        return;
      }

      for (const r of list) {
        const card = el('div', 'studio-card is-clickable');
        card.addEventListener('click', () => {
          this.close();
          this.callbacks.onSelectRun(r.id);
        });

        const head = el('div', 'studio-card-head');
        const left = el('div', 'studio-card-title');
        const dot = el('span', 'status-dot');
        if (r.is_live_managed) dot.classList.add('is-live');
        else if (r.success === true) dot.classList.add('is-pass');
        else if (r.success === false) dot.classList.add('is-fail');
        else dot.classList.add('is-warn');

        const stTone = r.is_live_managed ? 'is-info' : r.success === true ? 'is-pass' : r.success === false ? 'is-fail' : 'is-warn';
        left.append(dot, el('span', undefined, r.id), el('span', `mono-badge ${stTone}`, r.status), el('span', 'mono-badge', r.backend));

        const right = el('div', 'studio-card-title');
        if (r.tasks_total > 0) {
          right.append(el('span', 'mono-badge', `${r.tasks_completed}/${r.tasks_total} tasks`));
        }
        if (r.seconds !== null) {
          right.append(el('span', 'mono-badge', formatTimeSec(r.seconds)));
        }
        if (r.usage?.total.total_tokens) {
          right.append(el('span', 'mono-badge', `${formatTokens(r.usage.total.total_tokens)} tok`));
        }
        head.append(left, right);
        card.append(head);

        if (r.error) {
          const errSnippet = r.error.length > 120 ? r.error.slice(0, 119) + '…' : r.error;
          card.append(el('div', r.status === 'crashed' ? 'error-banner' : 'warn-banner', errSnippet));
        }

        if (r.brief) {
          const snippet = r.brief.length > 160 ? r.brief.slice(0, 159) + '…' : r.brief;
          card.append(el('p', 'studio-body-text', snippet));
        }

        const tags = el('div', 'filter-strip');
        if (r.has_events) tags.append(el('span', 'mono-badge', `${r.event_count} events`));
        if (r.has_worker_logs) tags.append(el('span', 'mono-badge is-info', 'Worker Logs'));
        if (r.has_llm_calls) tags.append(el('span', 'mono-badge is-think', 'LLM Trace'));
        if (r.has_memory) tags.append(el('span', 'mono-badge is-warn', 'Memory'));
        if (tags.childElementCount > 0) card.append(tags);

        listContainer.append(card);
      }
    };

    search.addEventListener('input', () => {
      this.runsSearch = search.value;
      populateList();
    });
    clearBtn.addEventListener('click', () => {
      this.runsSearch = '';
      search.value = '';
      populateList();
      search.focus();
    });

    populateList();
  }

  private makeLabeledField(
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

  private renderLaunchForm(): void {
    this.bodyEl.textContent = '';
    this.footerEl.textContent = '';

    // Server health banner
    const srvCard = el('div', 'studio-card');
    const srvHead = el('div', 'studio-card-head');
    const srvTitle = el('div', 'studio-card-title');
    const fillServerBadges = (srv: ServerStatusResponse | null) => {
      srvTitle.textContent = '';
      const wOk = Boolean(srv?.worker.healthy);
      const wBusy = Boolean(srv?.worker.port_in_use && !wOk);
      const pOk = Boolean(srv?.planner.healthy);
      const pBusy = Boolean(srv?.planner.port_in_use && !pOk);
      const canManage = Boolean(srv?.local_binaries.can_manage_servers);

      const wBadge = el(
        'span',
        'mono-badge ' + (wOk ? 'is-pass' : 'is-warn'),
        `Worker :8080 ${wOk ? 'UP' : wBusy ? 'BUSY (auto-port)' : 'DOWN'}`
      );
      if (wBusy) {
        wBadge.title = 'Port 8080 is occupied by another process; Manage Servers will automatically pick a free port.';
      }
      const pBadge = el(
        'span',
        'mono-badge ' + (pOk ? 'is-pass' : 'is-warn'),
        `Planner :8082 ${pOk ? 'UP' : pBusy ? 'BUSY (auto-port)' : 'DOWN'}`
      );
      if (pBusy) {
        pBadge.title = 'Port 8082 is occupied; Manage Servers will automatically pick a free port.';
      }
      const mBadge = el(
        'span',
        'mono-badge ' + (canManage ? 'is-info' : ''),
        canManage ? 'Managed GPU Ready' : 'External Servers'
      );
      srvTitle.append(wBadge, pBadge, mBadge);
    };
    fillServerBadges(this.serversCache);

    const probeBtn = el('button', 'tactile-btn', 'Probe');
    probeBtn.type = 'button';
    probeBtn.addEventListener('click', () => {
      void this.api.getServerStatus().then((res) => {
        this.serversCache = res;
        if (this.activeKind === 'launch') fillServerBadges(res);
      });
    });
    srvHead.append(srvTitle, probeBtn);
    srvCard.append(srvHead);
    this.bodyEl.append(srvCard);

    if (this.launchError) {
      this.bodyEl.append(el('div', 'error-banner', this.launchError));
    }

    const modeNoticeEl = el('div', 'studio-card is-hidden-el');
    this.bodyEl.append(modeNoticeEl);

    const form = el('div', 'form-grid');

    // Template picker
    const tplSelect = el('select', 'studio-select');
    const customOpt = el('option', undefined, 'Custom Brief…');
    customOpt.value = '__custom__';
    tplSelect.append(customOpt);
    for (const p of this.projectsCache) {
      const opt = el('option', undefined, `${p.title} (${p.id})`);
      opt.value = p.id;
      tplSelect.append(opt);
    }
    const tplField = this.makeLabeledField('launch-template', 'Project Template', tplSelect);

    // Backend
    const backendSelect = el('select', 'studio-select');
    for (const b of ['live', 'pi', 'scripted'] as const) {
      const opt = el(
        'option',
        undefined,
        b === 'live'
          ? 'live (Full LLM + Pi + Review)'
          : b === 'pi'
            ? 'pi (Checkout + Pi Workers)'
            : 'scripted (Fast Checkout Demo)'
      );
      opt.value = b;
      backendSelect.append(opt);
    }
    backendSelect.value = this.launchBackend;
    const backendField = this.makeLabeledField('launch-backend', 'Backend', backendSelect);

    // Run Name
    const nameInput = el('input', 'studio-input');
    nameInput.placeholder = 'e.g. demo-csv-recon';
    const nameField = this.makeLabeledField('launch-run-name', 'Run ID / Name (optional)', nameInput);

    // Check Command
    const checkInput = el('input', 'studio-input');
    checkInput.placeholder = 'Optional test command (blank for greenfield)';
    const checkField = this.makeLabeledField('launch-check-cmd', 'Acceptance Check (--check)', checkInput);

    // Workers + Rounds
    const workersInput = el('input', 'studio-input');
    workersInput.type = 'number';
    workersInput.min = '1';
    workersInput.max = '4';
    workersInput.value = '1';
    const workersField = this.makeLabeledField('launch-workers', 'Workers (1–4)', workersInput);

    const roundsInput = el('input', 'studio-input');
    roundsInput.type = 'number';
    roundsInput.min = '1';
    roundsInput.max = '10';
    roundsInput.value = '3';
    const roundsField = this.makeLabeledField('launch-rounds', 'Max Rounds (1–10)', roundsInput);

    // Brief Textarea
    const briefArea = el('textarea', 'studio-textarea');
    briefArea.rows = 5;
    briefArea.placeholder = 'Describe the software project to build…';
    if (this.projectsCache.length > 1) {
      tplSelect.value = this.projectsCache[1].id;
      briefArea.value = this.projectsCache[1].brief;
    } else if (this.projectsCache.length === 1) {
      tplSelect.value = this.projectsCache[0].id;
      briefArea.value = this.projectsCache[0].brief;
      if (this.projectsCache[0].default_check) checkInput.value = this.projectsCache[0].default_check;
    }
    tplSelect.addEventListener('change', () => {
      const chosen = this.projectsCache.find((p) => p.id === tplSelect.value);
      if (chosen) {
        briefArea.value = chosen.brief;
        checkInput.value = chosen.default_check ?? '';
      }
    });
    const briefField = this.makeLabeledField('launch-brief', 'Project Brief', briefArea, true);

    form.append(tplField, backendField, nameField, checkField, workersField, roundsField, briefField);
    this.bodyEl.append(form);

    // Feature Toggles
    const toggles = el('div', 'checkbox-grid');
    const makeToggle = (label: string, checked: boolean) => {
      const lbl = el('label', 'check-pill');
      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.checked = checked;
      lbl.append(cb, document.createTextNode(label));
      toggles.append(lbl);
      return { cb, lbl };
    };
    const wOkInit = Boolean(this.serversCache?.worker.healthy);
    const pOkInit = Boolean(this.serversCache?.planner.healthy);
    const canManageInit = Boolean(this.serversCache?.local_binaries.can_manage_servers);

    const tgPersonas = makeToggle('Personas', true);
    const tgChat = makeToggle('Office Chat', true);
    const tgPeer = makeToggle('Peer Review', true);
    const tgDebate = makeToggle('Peer Debate', true);
    const tgExec = makeToggle('Worker Exec', true);
    const tgConflicts = makeToggle('Resolve Conflicts', true);
    const tgManageServers = makeToggle('Manage Servers', canManageInit && !wOkInit && !pOkInit);
    const tgMemory = makeToggle('Memory Journal', true);
    const tgReflection = makeToggle('Memory Reflection', true);
    const tgRework = makeToggle('Simulate Rework', false);
    this.bodyEl.append(toggles);

    // Advanced endpoints
    const advDet = el('details', 'brain-block');
    const advSum = el('summary', 'brain-summary');
    advSum.append(el('span', undefined, 'Advanced Endpoints & Limits'));
    const advGrid = el('div', 'form-grid');
    advGrid.style.padding = '8px';

    const makeAdvInput = (id: string, label: string, defaultVal: string) => {
      const inp = el('input', 'studio-input');
      inp.value = defaultVal;
      const field = this.makeLabeledField(id, label, inp);
      advGrid.append(field);
      return { inp, field };
    };
    const piUrlFld = makeAdvInput('launch-pi-url', 'Worker URL (--pi-url)', 'http://127.0.0.1:8080');
    const piModelFld = makeAdvInput('launch-pi-model', 'Worker Model', 'Nanbeige4.2-3B');
    const plUrlFld = makeAdvInput('launch-pl-url', 'Planner URL (--planner-url)', 'http://127.0.0.1:8082');
    const plModelFld = makeAdvInput('launch-pl-model', 'Planner Model', 'inkling-2-mini');
    const maxTurnsFld = makeAdvInput('launch-max-turns', 'Max Worker Turns', '128');
    const memPathFld = makeAdvInput('launch-mem-path', 'Memory Journal', 'memory.jsonl');
    advDet.append(advSum, advGrid);
    advDet.addEventListener('toggle', () => {
      if (advDet.open) {
        advDet.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      }
    });
    this.bodyEl.append(advDet);

    const syncBackendVisibility = () => {
      const b = backendSelect.value as 'live' | 'pi' | 'scripted';
      this.launchBackend = b;
      const isLive = b === 'live';
      const isScripted = b === 'scripted';

      tplField.classList.toggle('is-hidden-el', !isLive);
      checkField.classList.toggle('is-hidden-el', !isLive);
      briefField.classList.toggle('is-hidden-el', !isLive);

      for (const t of [tgPersonas, tgChat, tgPeer, tgDebate, tgConflicts, tgManageServers, tgMemory, tgReflection]) {
        t.lbl.classList.toggle('is-hidden-el', !isLive);
      }
      tgExec.lbl.classList.toggle('is-hidden-el', isScripted);
      tgRework.lbl.classList.toggle('is-hidden-el', !isScripted);

      plUrlFld.field.classList.toggle('is-hidden-el', !isLive);
      plModelFld.field.classList.toggle('is-hidden-el', !isLive);
      memPathFld.field.classList.toggle('is-hidden-el', !isLive);
      advDet.classList.toggle('is-hidden-el', isScripted);

      modeNoticeEl.textContent = '';
      if (isScripted) {
        modeNoticeEl.classList.remove('is-hidden-el');
        modeNoticeEl.append(
          el('div', 'studio-card-title', 'Scripted Backend Info'),
          el(
            'p',
            'studio-body-text',
            'Runs the built-in deterministic Checkout Demo (ignoring custom briefs and requiring no LLM server).'
          )
        );
      } else if (b === 'pi') {
        modeNoticeEl.classList.remove('is-hidden-el');
        modeNoticeEl.append(
          el('div', 'studio-card-title', 'Pi Worker Backend Info'),
          el(
            'p',
            'studio-body-text',
            'Runs the built-in Checkout seed with the Pi worker model directly against your configured Worker URL.'
          )
        );
      } else {
        modeNoticeEl.classList.add('is-hidden-el');
      }
    };

    backendSelect.addEventListener('change', syncBackendVisibility);
    syncBackendVisibility();

    const cancelBtn = el('button', 'tactile-btn', 'Cancel');
    cancelBtn.type = 'button';
    cancelBtn.addEventListener('click', () => this.close());

    const startBtn = el('button', 'tactile-btn is-active', this.launching ? 'Starting…' : 'Start Run');
    startBtn.type = 'button';
    startBtn.disabled = this.launching;
    startBtn.addEventListener('click', async () => {
      if (this.launching) return;
      this.launching = true;
      this.launchError = null;
      startBtn.disabled = true;
      startBtn.textContent = 'Starting…';

      const backend = backendSelect.value as 'live' | 'pi' | 'scripted';
      const chosenTpl = this.projectsCache.find((p) => p.id === tplSelect.value);
      const maxTurnsParsed = Number.parseInt(maxTurnsFld.inp.value.trim(), 10);
      const payload: LaunchRunPayload = {
        backend,
        run_name: nameInput.value.trim() || undefined,
        brief: backend === 'live' ? briefArea.value.trim() || undefined : undefined,
        seed: backend === 'live' && chosenTpl?.has_seed ? 'examples/checkout/seed' : undefined,
        check_command: backend === 'live' ? checkInput.value.trim() || undefined : undefined,
        workers: Math.max(1, Math.min(4, Number.parseInt(workersInput.value, 10) || 1)),
        rounds: Math.max(1, Math.min(10, Number.parseInt(roundsInput.value, 10) || 3)),
        rework: backend === 'scripted' ? tgRework.cb.checked : undefined,
        personas: tgPersonas.cb.checked,
        office_chat: tgChat.cb.checked,
        peer_review: tgPeer.cb.checked,
        peer_debate: tgDebate.cb.checked,
        allow_exec: tgExec.cb.checked,
        resolve_conflicts: tgConflicts.cb.checked,
        manage_servers: tgManageServers.cb.checked,
        use_memory: tgMemory.cb.checked,
        memory_journal: memPathFld.inp.value.trim() || undefined,
        memory_reflection: tgReflection.cb.checked,
        pi_url: piUrlFld.inp.value.trim() || undefined,
        pi_model: piModelFld.inp.value.trim() || undefined,
        planner_url: plUrlFld.inp.value.trim() || undefined,
        planner_model: plModelFld.inp.value.trim() || undefined,
        pi_max_turns: Number.isFinite(maxTurnsParsed) && maxTurnsParsed > 0 ? maxTurnsParsed : null,
      };

      try {
        const res = await this.api.startRun(payload);
        this.launching = false;
        this.close();
        this.callbacks.onRunStarted(res.run_id);
      } catch (err) {
        this.launching = false;
        this.launchError = err instanceof Error ? err.message : 'Failed to start run';
        this.renderLaunchForm();
      }
    });

    this.footerEl.append(cancelBtn, startBtn);
  }

  private renderRosterEditor(): void {
    this.subtabsEl.textContent = '';
    this.bodyEl.textContent = '';
    this.footerEl.textContent = '';

    const info = el('span', 'studio-body-text', `${this.rosterDraft.length} colleagues (requires ≥1 worker, ≥1 team_lead, ≥1 final_reviewer)`);
    const addBtn = el('button', 'tactile-btn', '+ Add Colleague');
    addBtn.type = 'button';
    addBtn.addEventListener('click', () => {
      this.rosterDraft.push({
        id: `worker-${this.rosterDraft.length + 1}`,
        name: 'New Duck',
        role: 'worker',
        model: 'Nanbeige4.2-3B',
        specialties: ['general'],
        persona_prompt: ['You are a helpful software engineer.'],
      });
      this.renderRosterEditor();
    });
    this.subtabsEl.append(info, addBtn);

    if (this.rosterBanner) {
      this.bodyEl.append(
        el('div', this.rosterBanner.type === 'error' ? 'error-banner' : 'success-banner', this.rosterBanner.text)
      );
    }

    this.rosterDraft.forEach((profile, idx) => {
      const card = el('div', 'studio-card');
      const head = el('div', 'studio-card-head');
      head.append(el('span', 'studio-card-title', `#${idx + 1} · ${profile.name || profile.id || 'New Colleague'}`));
      const delBtn = el('button', 'tactile-btn', 'Remove');
      delBtn.type = 'button';
      delBtn.addEventListener('click', () => {
        this.rosterDraft.splice(idx, 1);
        this.renderRosterEditor();
      });
      head.append(delBtn);
      card.append(head);

      const grid = el('div', 'form-grid');

      const inId = el('input', 'studio-input');
      inId.value = profile.id;
      inId.addEventListener('input', () => {
        profile.id = inId.value.trim();
      });
      const fId = this.makeLabeledField(`roster-${idx}-id`, 'ID', inId);

      const inName = el('input', 'studio-input');
      inName.value = profile.name;
      inName.addEventListener('input', () => {
        profile.name = inName.value;
      });
      const fName = this.makeLabeledField(`roster-${idx}-name`, 'Name', inName);

      const selRole = el('select', 'studio-select');
      for (const r of ['worker', 'team_lead', 'final_reviewer'] as const) {
        const opt = el('option', undefined, r);
        opt.value = r;
        selRole.append(opt);
      }
      selRole.value = profile.role;
      selRole.addEventListener('change', () => {
        profile.role = selRole.value as AgentRole;
      });
      const fRole = this.makeLabeledField(`roster-${idx}-role`, 'Role', selRole);

      const inModel = el('input', 'studio-input');
      inModel.value = profile.model;
      inModel.addEventListener('input', () => {
        profile.model = inModel.value;
      });
      const fModel = this.makeLabeledField(`roster-${idx}-model`, 'Model', inModel);

      const inSpec = el('input', 'studio-input');
      inSpec.value = profile.specialties.join(', ');
      inSpec.addEventListener('input', () => {
        profile.specialties = inSpec.value
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean);
      });
      const fSpec = this.makeLabeledField(`roster-${idx}-spec`, 'Specialties (comma-separated)', inSpec, true);

      const inPrompt = el('textarea', 'studio-textarea');
      inPrompt.rows = 3;
      inPrompt.value = profile.persona_prompt.join('\n');
      inPrompt.addEventListener('input', () => {
        profile.persona_prompt = inPrompt.value
          .split('\n')
          .map((s) => s.trim())
          .filter(Boolean);
      });
      const fPrompt = this.makeLabeledField(`roster-${idx}-prompt`, 'Persona Prompt (one line per sentence/bullet)', inPrompt, true);

      grid.append(fId, fName, fRole, fModel, fSpec, fPrompt);
      card.append(grid);
      this.bodyEl.append(card);
    });

    const reloadBtn = el('button', 'tactile-btn', 'Reload from Disk');
    reloadBtn.type = 'button';
    reloadBtn.addEventListener('click', () => void this.open('roster'));

    const cancelBtn = el('button', 'tactile-btn', 'Close');
    cancelBtn.type = 'button';
    cancelBtn.addEventListener('click', () => this.close());

    const saveBtn = el('button', 'tactile-btn is-active', 'Save to config/agents.json');
    saveBtn.type = 'button';
    saveBtn.addEventListener('click', async () => {
      this.rosterBanner = null;
      try {
        const res = await this.api.saveRoster(this.rosterDraft);
        this.rosterDraft = res.profiles.map((p) => ({
          ...p,
          specialties: [...p.specialties],
          persona_prompt: [...p.persona_prompt],
        }));
        this.rosterBanner = { type: 'success', text: `Saved ${res.profiles.length} colleagues to config/agents.json.` };
        this.callbacks.onRosterUpdated(res.profiles);
      } catch (err) {
        this.rosterBanner = { type: 'error', text: err instanceof Error ? err.message : 'Save failed' };
      }
      this.renderRosterEditor();
    });

    this.footerEl.append(reloadBtn, cancelBtn, saveBtn);
  }
}
