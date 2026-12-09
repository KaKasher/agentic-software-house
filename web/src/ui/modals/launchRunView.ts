import type { StudioApiClient } from '../../api/studioClient';
import type {
  LaunchRunPayload,
  ProjectTemplate,
  ServerStatusResponse,
} from '../../types/backend';
import { createLabeledField, el } from '../dom';

export type LaunchBackend = 'live' | 'pi' | 'scripted';

export interface LaunchRunViewHandle {
  updateMetadata: (projects: ProjectTemplate[], servers: ServerStatusResponse | null) => void;
  showError: (msg: string | null) => void;
}

function defaultManageServersChecked(srv: ServerStatusResponse | null): boolean {
  const wOk = Boolean(srv?.worker.healthy);
  const pOk = Boolean(srv?.planner.healthy);
  const canManage = Boolean(srv?.local_binaries.can_manage_servers);
  return canManage && !wOk && !pOk;
}

export function createLaunchRunView(
  bodyEl: HTMLElement,
  footerEl: HTMLElement,
  state: {
    backend: LaunchBackend;
    projects: ProjectTemplate[];
    servers: ServerStatusResponse | null;
    error: string | null;
    launching: boolean;
  },
  callbacks: {
    api: StudioApiClient;
    isModalLaunchActive: () => boolean;
    onBackendChange: (backend: LaunchBackend) => void;
    onServersUpdated: (servers: ServerStatusResponse) => void;
    onClose: () => void;
    onRunStarted: (runId: string) => void;
  }
): LaunchRunViewHandle {
  bodyEl.textContent = '';
  footerEl.textContent = '';

  let currentProjects = state.projects;
  let currentServers = state.servers;
  let launching = state.launching;

  const touched = {
    template: false,
    brief: false,
    check: false,
    manageServers: false,
  };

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
      `mono-badge ${wOk ? 'is-pass' : 'is-warn'}`,
      `Worker :8080 ${wOk ? 'UP' : wBusy ? 'BUSY (auto-port)' : 'DOWN'}`
    );
    if (wBusy) {
      wBadge.title =
        'Port 8080 is occupied by another process; Manage Servers will automatically pick a free port.';
    }
    const pBadge = el(
      'span',
      `mono-badge ${pOk ? 'is-pass' : 'is-warn'}`,
      `Planner :8082 ${pOk ? 'UP' : pBusy ? 'BUSY (auto-port)' : 'DOWN'}`
    );
    if (pBusy) {
      pBadge.title =
        'Port 8082 is occupied; Manage Servers will automatically pick a free port.';
    }
    const mBadge = el(
      'span',
      `mono-badge ${canManage ? 'is-info' : ''}`,
      canManage ? 'Managed GPU Ready' : 'External Servers'
    );
    srvTitle.append(wBadge, pBadge, mBadge);
  };
  fillServerBadges(currentServers);

  const probeBtn = el('button', 'tactile-btn', 'Probe');
  probeBtn.type = 'button';
  probeBtn.addEventListener('click', () => {
    void callbacks.api.getServerStatus().then((res) => {
      currentServers = res;
      callbacks.onServersUpdated(res);
      if (callbacks.isModalLaunchActive()) {
        fillServerBadges(res);
      }
    });
  });
  srvHead.append(srvTitle, probeBtn);
  srvCard.append(srvHead);
  bodyEl.append(srvCard);

  const errorBannerEl = el(
    'div',
    state.error ? 'error-banner' : 'is-hidden-el',
    state.error ?? ''
  );
  bodyEl.append(errorBannerEl);

  const showError = (msg: string | null) => {
    if (msg) {
      errorBannerEl.className = 'error-banner';
      errorBannerEl.textContent = msg;
    } else {
      errorBannerEl.className = 'is-hidden-el';
      errorBannerEl.textContent = '';
    }
  };

  const modeNoticeEl = el('div', 'studio-card is-hidden-el');
  bodyEl.append(modeNoticeEl);

  const form = el('div', 'form-grid');

  // Template picker
  const tplSelect = el('select', 'studio-select');
  const tplField = createLabeledField('launch-template', 'Project Template', tplSelect);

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
  backendSelect.value = state.backend;
  const backendField = createLabeledField('launch-backend', 'Backend', backendSelect);

  // Run Name
  const nameInput = el('input', 'studio-input');
  nameInput.placeholder = 'e.g. demo-csv-recon';
  const nameField = createLabeledField('launch-run-name', 'Run ID / Name (optional)', nameInput);

  // Check Command
  const checkInput = el('input', 'studio-input');
  checkInput.placeholder = 'Optional test command (blank for greenfield)';
  checkInput.addEventListener('input', () => {
    touched.check = true;
  });
  const checkField = createLabeledField('launch-check-cmd', 'Acceptance Check (--check)', checkInput);

  // Workers + Rounds
  const workersInput = el('input', 'studio-input');
  workersInput.type = 'number';
  workersInput.min = '1';
  workersInput.max = '4';
  workersInput.value = '1';
  const workersField = createLabeledField('launch-workers', 'Workers (1–4)', workersInput);

  const roundsInput = el('input', 'studio-input');
  roundsInput.type = 'number';
  roundsInput.min = '1';
  roundsInput.max = '10';
  roundsInput.value = '3';
  const roundsField = createLabeledField('launch-rounds', 'Max Rounds (1–10)', roundsInput);

  // Brief Textarea
  const briefArea = el('textarea', 'studio-textarea');
  briefArea.rows = 5;
  briefArea.placeholder = 'Describe the software project to build…';
  briefArea.addEventListener('input', () => {
    touched.brief = true;
  });

  const populateTemplates = (projects: ProjectTemplate[], preserveSelection: boolean) => {
    const prevValue = tplSelect.value;
    tplSelect.textContent = '';

    const customOpt = el('option', undefined, 'Custom Brief…');
    customOpt.value = '__custom__';
    tplSelect.append(customOpt);
    for (const p of projects) {
      const opt = el('option', undefined, `${p.title} (${p.id})`);
      opt.value = p.id;
      tplSelect.append(opt);
    }

    const canKeepPrev =
      preserveSelection &&
      prevValue !== '' &&
      (prevValue === '__custom__' || projects.some((p) => p.id === prevValue));
    if (canKeepPrev) {
      tplSelect.value = prevValue;
      return;
    }

    if (!touched.template) {
      if (projects.length > 1) {
        tplSelect.value = projects[1].id;
        if (!touched.brief && !briefArea.value.trim()) {
          briefArea.value = projects[1].brief;
        }
      } else if (projects.length === 1) {
        tplSelect.value = projects[0].id;
        if (!touched.brief && !briefArea.value.trim()) {
          briefArea.value = projects[0].brief;
        }
        if (projects[0].default_check && !touched.check && !checkInput.value.trim()) {
          checkInput.value = projects[0].default_check;
        }
      }
    }
  };

  populateTemplates(currentProjects, false);

  tplSelect.addEventListener('change', () => {
    touched.template = true;
    const chosen = currentProjects.find((p) => p.id === tplSelect.value);
    if (chosen) {
      briefArea.value = chosen.brief;
      checkInput.value = chosen.default_check ?? '';
    }
  });
  const briefField = createLabeledField('launch-brief', 'Project Brief', briefArea, true);

  form.append(tplField, backendField, nameField, checkField, workersField, roundsField, briefField);
  bodyEl.append(form);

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

  const tgPersonas = makeToggle('Personas', true);
  const tgChat = makeToggle('Office Chat', true);
  const tgPeer = makeToggle('Peer Review', true);
  const tgDebate = makeToggle('Peer Debate', true);
  const tgExec = makeToggle('Worker Exec', true);
  const tgConflicts = makeToggle('Resolve Conflicts', true);
  const tgManageServers = makeToggle('Manage Servers', defaultManageServersChecked(currentServers));
  tgManageServers.cb.addEventListener('change', () => {
    touched.manageServers = true;
  });
  const tgMemory = makeToggle('Memory Journal', true);
  const tgReflection = makeToggle('Memory Reflection', true);
  const tgRework = makeToggle('Simulate Rework', false);
  bodyEl.append(toggles);

  // Advanced endpoints
  const advDet = el('details', 'brain-block');
  const advSum = el('summary', 'brain-summary');
  advSum.append(el('span', undefined, 'Advanced Endpoints & Limits'));
  const advGrid = el('div', 'form-grid');
  advGrid.style.padding = '8px';

  const makeAdvInput = (id: string, label: string, defaultVal: string) => {
    const inp = el('input', 'studio-input');
    inp.value = defaultVal;
    const field = createLabeledField(id, label, inp);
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
  bodyEl.append(advDet);

  const syncBackendVisibility = () => {
    const b = backendSelect.value as LaunchBackend;
    callbacks.onBackendChange(b);
    const isLive = b === 'live';
    const isScripted = b === 'scripted';

    tplField.classList.toggle('is-hidden-el', !isLive);
    checkField.classList.toggle('is-hidden-el', !isLive);
    briefField.classList.toggle('is-hidden-el', !isLive);

    for (const t of [
      tgPersonas,
      tgChat,
      tgPeer,
      tgDebate,
      tgConflicts,
      tgManageServers,
      tgMemory,
      tgReflection,
    ]) {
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
  cancelBtn.addEventListener('click', callbacks.onClose);

  const startBtn = el('button', 'tactile-btn is-active', launching ? 'Starting…' : 'Start Run');
  startBtn.type = 'button';
  startBtn.disabled = launching;
  startBtn.addEventListener('click', async () => {
    if (launching) return;
    launching = true;
    showError(null);
    startBtn.disabled = true;
    startBtn.textContent = 'Starting…';

    const backend = backendSelect.value as LaunchBackend;
    const chosenTpl = currentProjects.find((p) => p.id === tplSelect.value);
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
      pi_max_turns:
        Number.isFinite(maxTurnsParsed) && maxTurnsParsed > 0 ? maxTurnsParsed : null,
    };

    try {
      const res = await callbacks.api.startRun(payload);
      launching = false;
      callbacks.onClose();
      callbacks.onRunStarted(res.run_id);
    } catch (err) {
      launching = false;
      startBtn.disabled = false;
      startBtn.textContent = 'Start Run';
      showError(err instanceof Error ? err.message : 'Failed to start run');
    }
  });

  footerEl.append(cancelBtn, startBtn);

  return {
    updateMetadata: (projects, servers) => {
      currentProjects = projects;
      currentServers = servers;
      fillServerBadges(servers);
      populateTemplates(projects, touched.template);
      if (!touched.manageServers) {
        tgManageServers.cb.checked = defaultManageServersChecked(servers);
      }
    },
    showError,
  };
}
