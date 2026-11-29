import { COLLEAGUE_ROSTER } from '../data/roster';
import type {
  CameraPreset,
  ColleagueProfile,
  DuckCommand,
  DuckEntity,
  LoadedVoxelAsset,
  ScenarioPreset,
  SceneSnapshot,
} from '../types/studio';
import { DuckInspectorCanvas } from './inspectorCanvas';

export interface HudCallbacks {
  onScenarioChange: (preset: ScenarioPreset) => void;
  onCameraChange: (preset: CameraPreset) => void;
  onTogglePause: () => void;
  onCycleSpeed: () => void;
  onSelectDuck: (duckId: string | null) => void;
  onCommandDuck: (duckId: string, cmd: DuckCommand) => void;
}

const OFFICE_W = 600;
const OFFICE_H = 360;
const MAX_ACTIVITY_ITEMS = 5;

const SCENARIO_OPTIONS: ReadonlyArray<{ id: ScenarioPreset; label: string }> = [
  { id: 'sandbox', label: 'Sandbox' },
  { id: 'sprint', label: 'Sprint' },
  { id: 'rework', label: 'Rework!' },
  { id: 'celebrate', label: 'Ship!' },
  { id: 'pond_break', label: 'Pond Break' },
];

const CAMERA_OPTIONS: ReadonlyArray<{ id: CameraPreset; label: string }> = [
  { id: 'se', label: 'Iso SE' },
  { id: 'sw', label: 'Iso SW' },
  { id: 'nw', label: 'Iso NW' },
  { id: 'ne', label: 'Iso NE' },
];

const COMMAND_OPTIONS: ReadonlyArray<{ id: DuckCommand; label: string }> = [
  { id: 'auto', label: 'Auto' },
  { id: 'code', label: 'Code' },
  { id: 'swim', label: 'Swim' },
  { id: 'coffee', label: 'Coffee' },
  { id: 'kanban', label: 'Kanban' },
  { id: 'nap', label: 'Nap' },
  { id: 'chat', label: 'Chat' },
  { id: 'wave', label: 'Wave' },
];

interface RosterPillHandle {
  btn: HTMLButtonElement;
  badgeEl: HTMLSpanElement;
  lastBadgeText: string;
  lastBadgeTone: string;
  lastSelected: boolean;
  lastHovered: boolean;
}

interface ActivityRowHandle {
  li: HTMLLIElement;
  timeEl: HTMLSpanElement;
  textEl: HTMLSpanElement;
}

interface BadgeState {
  label: string;
  tone: string;
}

const TIMESTAMP_PREFIX_RE = /^\[?(\d{1,2}:\d{2}(?::\d{2})?)\]?(?:\s*[·\-–:]\s*|\s+)(.*)$/;

function getActivityBadge(duck: DuckEntity): BadgeState {
  if (duck.action === 'swim' || duck.inWater) {
    return { label: 'swimming', tone: 'swim' };
  }
  if (duck.action === 'code') {
    return { label: 'coding', tone: 'code' };
  }
  if (duck.action === 'sleep') {
    return { label: 'napping', tone: 'nap' };
  }
  if (duck.action === 'talk') {
    return { label: 'chatting', tone: 'chat' };
  }
  if (duck.action === 'wave') {
    return { label: 'waving', tone: 'wave' };
  }
  if (duck.action === 'jump') {
    return { label: 'shipping!', tone: 'celebrate' };
  }
  if (duck.action === 'think') {
    if (duck.goal === 'kanban') {
      return { label: 'kanban', tone: 'kanban' };
    }
    return { label: 'thinking', tone: 'think' };
  }
  if (duck.action === 'walk') {
    if (duck.goal === 'coffee') return { label: 'coffee', tone: 'coffee' };
    if (duck.goal === 'swim') return { label: 'to pond', tone: 'swim' };
    if (duck.goal === 'kanban') return { label: 'kanban', tone: 'kanban' };
    if (duck.goal === 'nap') return { label: 'to bench', tone: 'nap' };
    return { label: 'walking', tone: 'walk' };
  }
  if (duck.goal === 'coffee') {
    return { label: 'coffee', tone: 'coffee' };
  }
  return { label: 'idle', tone: 'idle' };
}

function splitTimestamp(raw: string): { time: string; text: string } {
  const m = TIMESTAMP_PREFIX_RE.exec(raw.trim());
  if (m && m[1] && m[2]) {
    return { time: m[1], text: m[2] };
  }
  return { time: '', text: raw };
}

function createEl<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string
): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text !== undefined) el.textContent = text;
  return el;
}

function createIconSvg(kind: 'pause' | 'play'): SVGSVGElement {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 12 12');
  svg.setAttribute('aria-hidden', 'true');
  svg.classList.add('btn-icon');
  if (kind === 'pause') {
    const r1 = document.createElementNS(ns, 'rect');
    r1.setAttribute('x', '2');
    r1.setAttribute('y', '1.5');
    r1.setAttribute('width', '2.8');
    r1.setAttribute('height', '9');
    r1.setAttribute('rx', '0.8');
    const r2 = document.createElementNS(ns, 'rect');
    r2.setAttribute('x', '7.2');
    r2.setAttribute('y', '1.5');
    r2.setAttribute('width', '2.8');
    r2.setAttribute('height', '9');
    r2.setAttribute('rx', '0.8');
    svg.append(r1, r2);
  } else {
    const poly = document.createElementNS(ns, 'polygon');
    poly.setAttribute('points', '2.5,1.5 10.5,6 2.5,10.5');
    svg.append(poly);
  }
  return svg;
}

/**
 * Minimal dark studio HUD for Duck Software House.
 * Builds the top control bar, aspect-locked 600x360 isometric stage, floating
 * 6-colleague roster strip, collapsible Duck Inspector Drawer (bottom sheet on mobile),
 * and voxel asset loading overlay.
 */
export class StudioHud {
  private readonly callbacks: HudCallbacks;

  // Stage handles
  private readonly stageViewportEl: HTMLElement;
  private readonly stageFrameEl: HTMLDivElement;
  private readonly officeCanvas: HTMLCanvasElement;
  private readonly pausedPillEl: HTMLDivElement;
  private readonly resizeObserver: ResizeObserver;
  private lastCanvasCssW = -1;
  private lastCanvasCssH = -1;

  // Top bar handles
  private readonly scenarioBtns = new Map<ScenarioPreset, HTMLButtonElement>();
  private readonly cameraBtns = new Map<CameraPreset, HTMLButtonElement>();
  private readonly pauseBtn: HTMLButtonElement;
  private readonly pauseIconSlot: HTMLSpanElement;
  private readonly pauseLabelEl: HTMLSpanElement;
  private readonly speedBtn: HTMLButtonElement;

  // Roster strip handles
  private readonly rosterStripEl: HTMLDivElement;
  private readonly rosterPills = new Map<string, RosterPillHandle>();

  // Inspector drawer handles
  private readonly drawerBackdropEl: HTMLDivElement;
  private readonly inspectorDrawerEl: HTMLElement;
  private readonly inspectorCanvas: DuckInspectorCanvas;
  private readonly inspectorActionChipEl: HTMLSpanElement;
  private readonly inspectorNameEl: HTMLHeadingElement;
  private readonly inspectorRoleEl: HTMLSpanElement;
  private readonly inspectorModelEl: HTMLSpanElement;
  private readonly inspectorAccessoryEl: HTMLSpanElement;
  private readonly inspectorStatusEl: HTMLDivElement;
  private readonly inspectorPersonaEl: HTMLParagraphElement;
  private readonly inspectorModeChipEl: HTMLSpanElement;
  private readonly commandBtns = new Map<DuckCommand, HTMLButtonElement>();
  private readonly activityRows: ActivityRowHandle[] = [];
  private readonly activityEmptyEl: HTMLParagraphElement;

  // Loading overlay handles
  private readonly loadingOverlayEl: HTMLDivElement;
  private readonly loadingFillEl: HTMLDivElement;
  private readonly loadingCountEl: HTMLSpanElement;
  private readonly loadingPctEl: HTMLSpanElement;

  // Diff-update state caches (avoid unnecessary DOM writes at 60fps)
  private lastScenario: ScenarioPreset | null = null;
  private lastCamera: CameraPreset | null = null;
  private lastPaused: boolean | null = null;
  private lastSpeed: number | null = null;
  private currentSelectedId: string | null = null;
  private lastDrawerOpen: boolean | null = null;
  private lastInspectedProfileId: string | null = null;
  private lastInspectorActionLabel = '';
  private lastInspectorActionTone = '';
  private lastInspectorStatus = '';
  private lastInspectorManual: boolean | null = null;
  private lastInspectorGoal: DuckCommand | null = null;
  private lastActivitySignature = '';

  constructor(mountEl: HTMLElement, callbacks: HudCallbacks) {
    this.callbacks = callbacks;
    mountEl.textContent = '';

    const root = createEl('div', 'studio-root');

    // ── 1. Top Studio Bar ──────────────────────────────────────────────────
    const topbar = createEl('header', 'studio-topbar');

    const brand = createEl('div', 'topbar-brand');
    const brandBadge = createEl('span', 'brand-badge');
    brandBadge.setAttribute('aria-hidden', 'true');
    const brandHeading = createEl('h1', 'brand-heading');
    brandHeading.append(
      createEl('span', undefined, 'Duck Software House'),
      createEl('span', 'brand-sep', '·'),
      createEl('span', 'brand-sub', 'Sandbox')
    );
    brand.append(brandBadge, brandHeading);

    const scenarioGroup = createEl('div', 'topbar-scenarios');
    scenarioGroup.setAttribute('role', 'group');
    scenarioGroup.setAttribute('aria-label', 'Scenario presets');
    for (const opt of SCENARIO_OPTIONS) {
      const btn = createEl('button', 'studio-btn scenario-btn', opt.label);
      btn.type = 'button';
      btn.dataset.scenario = opt.id;
      btn.addEventListener('click', () => this.callbacks.onScenarioChange(opt.id));
      this.scenarioBtns.set(opt.id, btn);
      scenarioGroup.append(btn);
    }

    const controlsGroup = createEl('div', 'topbar-controls');

    const cameraGroup = createEl('div', 'topbar-cameras');
    cameraGroup.setAttribute('role', 'group');
    cameraGroup.setAttribute('aria-label', 'Isometric camera presets');
    for (const opt of CAMERA_OPTIONS) {
      const btn = createEl('button', 'studio-btn iso-btn', opt.label);
      btn.type = 'button';
      btn.dataset.camera = opt.id;
      btn.addEventListener('click', () => this.callbacks.onCameraChange(opt.id));
      this.cameraBtns.set(opt.id, btn);
      cameraGroup.append(btn);
    }

    const divider = createEl('span', 'topbar-divider');
    divider.setAttribute('aria-hidden', 'true');

    const playbackGroup = createEl('div', 'topbar-playback');
    this.pauseBtn = createEl('button', 'studio-btn playback-btn');
    this.pauseBtn.type = 'button';
    this.pauseBtn.dataset.control = 'pause';
    this.pauseBtn.setAttribute('aria-pressed', 'false');
    this.pauseIconSlot = createEl('span');
    this.pauseIconSlot.style.display = 'inline-flex';
    this.pauseIconSlot.append(createIconSvg('pause'));
    this.pauseLabelEl = createEl('span', undefined, 'Pause');
    this.pauseBtn.append(this.pauseIconSlot, this.pauseLabelEl);
    this.pauseBtn.addEventListener('click', () => this.callbacks.onTogglePause());

    this.speedBtn = createEl('button', 'studio-btn speed-btn', '1×');
    this.speedBtn.type = 'button';
    this.speedBtn.dataset.control = 'speed';
    this.speedBtn.title = 'Cycle simulation speed';
    this.speedBtn.addEventListener('click', () => this.callbacks.onCycleSpeed());

    playbackGroup.append(this.pauseBtn, this.speedBtn);
    controlsGroup.append(cameraGroup, divider, playbackGroup);
    topbar.append(brand, scenarioGroup, controlsGroup);

    // ── 2. Workspace Body (Stage + Floating Roster + Collapsible Drawer) ───
    const body = createEl('div', 'studio-body');
    const stageColumn = createEl('div', 'studio-stage-column');

    this.stageViewportEl = createEl('main', 'stage-viewport');
    this.stageFrameEl = createEl('div', 'stage-frame');

    this.officeCanvas = createEl('canvas');
    this.officeCanvas.id = 'office-canvas';
    this.officeCanvas.width = OFFICE_W;
    this.officeCanvas.height = OFFICE_H;

    this.pausedPillEl = createEl('div', 'stage-paused-pill');
    this.pausedPillEl.setAttribute('aria-live', 'polite');
    this.pausedPillEl.append(
      createEl('span', 'stage-paused-dot'),
      createEl('span', undefined, 'Paused')
    );

    this.stageFrameEl.append(this.officeCanvas, this.pausedPillEl);
    this.stageViewportEl.append(this.stageFrameEl);

    // Bottom floating roster strip
    const rosterBarWrap = createEl('nav', 'roster-bar-wrap');
    rosterBarWrap.setAttribute('aria-label', 'Colleague roster');
    this.rosterStripEl = createEl('div', 'roster-strip');
    for (const profile of COLLEAGUE_ROSTER) {
      this.createRosterPill(profile);
    }
    rosterBarWrap.append(this.rosterStripEl);

    stageColumn.append(this.stageViewportEl, rosterBarWrap);

    // ── 3. Collapsible Duck Inspector Drawer ───────────────────────────────
    this.drawerBackdropEl = createEl('div', 'drawer-backdrop');
    this.drawerBackdropEl.setAttribute('aria-hidden', 'true');
    this.drawerBackdropEl.addEventListener('click', () => this.callbacks.onSelectDuck(null));

    this.inspectorDrawerEl = createEl('aside', 'inspector-drawer');
    this.inspectorDrawerEl.setAttribute('aria-label', 'Duck Inspector');
    this.inspectorDrawerEl.setAttribute('aria-hidden', 'true');

    const inspectorInner = createEl('div', 'inspector-inner');
    const drawerHandle = createEl('div', 'drawer-handle');
    drawerHandle.setAttribute('aria-hidden', 'true');

    const inspectorHeader = createEl('div', 'inspector-header');
    const eyebrow = createEl('div', 'inspector-eyebrow');
    eyebrow.append(
      createEl('span', 'inspector-eyebrow-dot'),
      createEl('span', undefined, 'Duck Inspector')
    );
    const closeBtn = createEl('button', 'inspector-close', '×');
    closeBtn.type = 'button';
    closeBtn.setAttribute('aria-label', 'Close inspector');
    closeBtn.addEventListener('click', () => this.callbacks.onSelectDuck(null));
    inspectorHeader.append(eyebrow, closeBtn);

    const inspectorScroll = createEl('div', 'inspector-scroll');

    // 1.0x Live Duck Canvas Preview
    const previewWrap = createEl('div', 'inspector-preview-wrap');
    const previewFrame = createEl('div', 'inspector-preview-frame');
    const previewCanvasEl = createEl('canvas', 'inspector-canvas');
    previewCanvasEl.width = 256;
    previewCanvasEl.height = 144;
    this.inspectorCanvas = new DuckInspectorCanvas(previewCanvasEl);

    this.inspectorActionChipEl = createEl('span', 'inspector-action-chip', 'idle');
    const dragHint = createEl('span', 'inspector-drag-hint', 'Drag to turn');
    previewFrame.append(previewCanvasEl, this.inspectorActionChipEl, dragHint);
    previewWrap.append(previewFrame);

    // Identity block
    const identity = createEl('div', 'inspector-identity');
    const nameRow = createEl('div', 'inspector-name-row');
    nameRow.append(createEl('span', 'inspector-swatch'));
    this.inspectorNameEl = createEl('h2', 'inspector-name');
    nameRow.append(this.inspectorNameEl);

    const pillsRow = createEl('div', 'inspector-pills');
    this.inspectorRoleEl = createEl('span', 'meta-pill role-pill');
    this.inspectorModelEl = createEl('span', 'meta-pill model-pill');
    pillsRow.append(this.inspectorRoleEl, this.inspectorModelEl);

    const accessoryRow = createEl('div', 'inspector-accessory');
    accessoryRow.append(createEl('span', 'inspector-accessory-label', 'Gear'));
    this.inspectorAccessoryEl = createEl('span', 'inspector-accessory-val');
    accessoryRow.append(this.inspectorAccessoryEl);

    this.inspectorStatusEl = createEl('div', 'inspector-status-line');
    this.inspectorPersonaEl = createEl('p', 'inspector-persona');

    identity.append(
      nameRow,
      pillsRow,
      accessoryRow,
      this.inspectorStatusEl,
      this.inspectorPersonaEl
    );

    // Quick Commands Grid
    const cmdSection = createEl('section', 'inspector-section');
    const cmdHead = createEl('div', 'inspector-section-head');
    cmdHead.append(createEl('h3', 'inspector-section-title', 'Quick Commands'));
    this.inspectorModeChipEl = createEl('span', 'mode-chip', 'Autonomous');
    cmdHead.append(this.inspectorModeChipEl);

    const cmdGrid = createEl('div', 'command-grid');
    for (const opt of COMMAND_OPTIONS) {
      const btn = createEl('button', 'cmd-btn', opt.label);
      btn.type = 'button';
      btn.dataset.cmd = opt.id;
      btn.addEventListener('click', () => {
        if (this.currentSelectedId) {
          this.callbacks.onCommandDuck(this.currentSelectedId, opt.id);
        }
      });
      this.commandBtns.set(opt.id, btn);
      cmdGrid.append(btn);
    }
    cmdSection.append(cmdHead, cmdGrid);

    // Live Activity Feed
    const activitySection = createEl('section', 'inspector-section');
    const activityHead = createEl('div', 'inspector-section-head');
    activityHead.append(createEl('h3', 'inspector-section-title', 'Live Activity'));

    const activityList = createEl('ul', 'activity-list');
    for (let i = 0; i < MAX_ACTIVITY_ITEMS; i++) {
      const li = createEl('li', 'activity-item is-empty');
      const bullet = createEl('span', 'activity-bullet');
      bullet.setAttribute('aria-hidden', 'true');
      const timeEl = createEl('span', 'activity-time');
      const textEl = createEl('span', 'activity-text');
      li.append(bullet, timeEl, textEl);
      activityList.append(li);
      this.activityRows.push({ li, timeEl, textEl });
    }
    this.activityEmptyEl = createEl('p', 'activity-empty-msg', 'No recent events yet.');
    activitySection.append(activityHead, activityList, this.activityEmptyEl);

    inspectorScroll.append(previewWrap, identity, cmdSection, activitySection);
    inspectorInner.append(drawerHandle, inspectorHeader, inspectorScroll);
    this.inspectorDrawerEl.append(inspectorInner);

    body.append(stageColumn, this.drawerBackdropEl, this.inspectorDrawerEl);

    // ── 4. Loading Overlay ─────────────────────────────────────────────────
    this.loadingOverlayEl = createEl('div', 'loading-overlay');
    this.loadingOverlayEl.setAttribute('role', 'status');
    this.loadingOverlayEl.setAttribute('aria-live', 'polite');

    const loadingCard = createEl('div', 'loading-card');
    const loadingTitleRow = createEl('div', 'loading-title-row');
    const loadingBadge = createEl('span', 'brand-badge');
    loadingBadge.setAttribute('aria-hidden', 'true');
    loadingTitleRow.append(
      loadingBadge,
      createEl('h2', 'loading-title', 'Duck Software House')
    );

    const loadingSub = createEl('p', 'loading-sub', 'Unpacking isometric voxel studio…');
    const loadingTrack = createEl('div', 'loading-track');
    this.loadingFillEl = createEl('div', 'loading-bar-fill');
    loadingTrack.append(this.loadingFillEl);

    const loadingMeta = createEl('div', 'loading-meta');
    this.loadingCountEl = createEl('span', undefined, '0 / 0 assets');
    this.loadingPctEl = createEl('span', undefined, '0%');
    loadingMeta.append(this.loadingCountEl, this.loadingPctEl);

    loadingCard.append(loadingTitleRow, loadingSub, loadingTrack, loadingMeta);
    this.loadingOverlayEl.append(loadingCard);

    root.append(topbar, body, this.loadingOverlayEl);
    mountEl.append(root);

    // Default camera button highlight
    this.setCameraPreset('se');

    // Crisp 5:3 office canvas sizing via ResizeObserver
    this.resizeObserver = new ResizeObserver(() => this.resizeOfficeCanvas());
    this.resizeObserver.observe(this.stageViewportEl);
    this.resizeOfficeCanvas();

    window.addEventListener('keydown', this.onWindowKeyDown);
  }

  public getOfficeCanvas(): HTMLCanvasElement {
    return this.officeCanvas;
  }

  public setLoading(loaded: number, total: number, done: boolean): void {
    const safeTotal = Math.max(0, total);
    const safeLoaded = Math.max(0, Math.min(loaded, safeTotal || loaded));
    const pct = done
      ? 100
      : safeTotal > 0
        ? Math.round((safeLoaded / safeTotal) * 100)
        : 0;

    this.loadingFillEl.style.width = `${pct}%`;
    this.loadingCountEl.textContent = `${safeLoaded} / ${safeTotal} assets`;
    this.loadingPctEl.textContent = `${pct}%`;
    this.loadingOverlayEl.classList.toggle('is-hidden', done);
  }

  public setCameraPreset(preset: CameraPreset): void {
    if (this.lastCamera === preset) return;
    this.lastCamera = preset;
    for (const [id, btn] of this.cameraBtns) {
      const active = id === preset;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-pressed', String(active));
    }
  }

  public sync(
    snapshot: SceneSnapshot,
    getAsset: (url: string) => LoadedVoxelAsset | undefined
  ): void {
    this.syncToolbar(snapshot);
    this.syncRoster(snapshot);
    this.syncInspector(snapshot, getAsset);
  }

  public dispose(): void {
    this.resizeObserver.disconnect();
    window.removeEventListener('keydown', this.onWindowKeyDown);
    this.inspectorCanvas.dispose();
  }

  private createRosterPill(profile: ColleagueProfile): RosterPillHandle {
    const btn = createEl('button', 'roster-pill');
    btn.type = 'button';
    btn.dataset.duckId = profile.id;
    btn.title = `${profile.name} — ${profile.roleLabel}`;

    const dot = createEl('span', 'roster-dot');
    dot.style.background = profile.accentHex;

    const nameEl = createEl('span', 'roster-name', profile.shortName);
    const badgeEl = createEl('span', 'roster-badge', 'idle');
    badgeEl.dataset.tone = 'idle';

    btn.append(dot, nameEl, badgeEl);
    btn.addEventListener('click', () => this.callbacks.onSelectDuck(profile.id));
    this.rosterStripEl.append(btn);

    const handle: RosterPillHandle = {
      btn,
      badgeEl,
      lastBadgeText: 'idle',
      lastBadgeTone: 'idle',
      lastSelected: false,
      lastHovered: false,
    };
    this.rosterPills.set(profile.id, handle);
    return handle;
  }

  private syncToolbar(snapshot: SceneSnapshot): void {
    if (this.lastScenario !== snapshot.scenario) {
      this.lastScenario = snapshot.scenario;
      for (const [id, btn] of this.scenarioBtns) {
        const active = id === snapshot.scenario;
        btn.classList.toggle('is-active', active);
        btn.setAttribute('aria-pressed', String(active));
      }
    }

    if (this.lastPaused !== snapshot.paused) {
      this.lastPaused = snapshot.paused;
      this.pauseBtn.classList.toggle('is-paused', snapshot.paused);
      this.pauseBtn.setAttribute('aria-pressed', String(snapshot.paused));
      this.pauseIconSlot.replaceChildren(
        createIconSvg(snapshot.paused ? 'play' : 'pause')
      );
      this.pauseLabelEl.textContent = snapshot.paused ? 'Play' : 'Pause';
      this.pausedPillEl.classList.toggle('is-visible', snapshot.paused);
    }

    if (this.lastSpeed !== snapshot.speed) {
      this.lastSpeed = snapshot.speed;
      this.speedBtn.textContent = `${snapshot.speed}×`;
      this.speedBtn.classList.toggle('is-fast', snapshot.speed > 1);
    }
  }

  private syncRoster(snapshot: SceneSnapshot): void {
    for (let i = 0; i < snapshot.ducks.length; i++) {
      const duck = snapshot.ducks[i];
      if (!duck) continue;

      let handle = this.rosterPills.get(duck.id);
      if (!handle) {
        handle = this.createRosterPill(duck.profile);
      }

      const badge = getActivityBadge(duck);
      if (handle.lastBadgeText !== badge.label) {
        handle.lastBadgeText = badge.label;
        handle.badgeEl.textContent = badge.label;
      }
      if (handle.lastBadgeTone !== badge.tone) {
        handle.lastBadgeTone = badge.tone;
        handle.badgeEl.dataset.tone = badge.tone;
      }

      const isSelected = snapshot.selectedDuckId === duck.id;
      if (handle.lastSelected !== isSelected) {
        handle.lastSelected = isSelected;
        handle.btn.classList.toggle('is-selected', isSelected);
        handle.btn.setAttribute('aria-pressed', String(isSelected));
      }

      const isHovered = snapshot.hoveredDuckId === duck.id;
      if (handle.lastHovered !== isHovered) {
        handle.lastHovered = isHovered;
        handle.btn.classList.toggle('is-hovered', isHovered);
      }
    }
  }

  private syncInspector(
    snapshot: SceneSnapshot,
    getAsset: (url: string) => LoadedVoxelAsset | undefined
  ): void {
    this.currentSelectedId = snapshot.selectedDuckId;

    let selectedDuck: DuckEntity | undefined;
    if (snapshot.selectedDuckId !== null) {
      for (let i = 0; i < snapshot.ducks.length; i++) {
        const d = snapshot.ducks[i];
        if (d && d.id === snapshot.selectedDuckId) {
          selectedDuck = d;
          break;
        }
      }
    }

    const isOpen = selectedDuck !== undefined;
    if (this.lastDrawerOpen !== isOpen) {
      this.lastDrawerOpen = isOpen;
      this.inspectorDrawerEl.classList.toggle('is-open', isOpen);
      this.inspectorDrawerEl.setAttribute('aria-hidden', String(!isOpen));
      this.drawerBackdropEl.classList.toggle('is-open', isOpen);
    }

    if (!selectedDuck) {
      return;
    }

    // 1. Static profile identity fields (only updated when selected colleague changes)
    const profile = selectedDuck.profile;
    if (this.lastInspectedProfileId !== profile.id) {
      this.lastInspectedProfileId = profile.id;
      this.inspectorDrawerEl.style.setProperty('--duck-accent', profile.accentHex);
      this.inspectorNameEl.textContent = profile.name;
      this.inspectorRoleEl.textContent = profile.roleLabel;
      this.inspectorModelEl.textContent = profile.model;
      this.inspectorModelEl.classList.toggle(
        'is-lead-model',
        profile.model.toLowerCase().includes('inkling')
      );
      this.inspectorAccessoryEl.textContent = profile.accessoryLabel;
      this.inspectorPersonaEl.textContent = profile.personaSummary;
    }

    // 2. Live action chip & status line
    const badge = getActivityBadge(selectedDuck);
    if (this.lastInspectorActionLabel !== badge.label) {
      this.lastInspectorActionLabel = badge.label;
      this.inspectorActionChipEl.textContent = badge.label;
    }
    if (this.lastInspectorActionTone !== badge.tone) {
      this.lastInspectorActionTone = badge.tone;
      this.inspectorActionChipEl.dataset.tone = badge.tone;
    }

    const statusText = selectedDuck.statusLine || selectedDuck.goalLabel || badge.label;
    if (this.lastInspectorStatus !== statusText) {
      this.lastInspectorStatus = statusText;
      this.inspectorStatusEl.textContent = statusText;
    }

    // 3. Quick Commands active/auto state
    if (
      this.lastInspectorManual !== selectedDuck.manualOverride ||
      this.lastInspectorGoal !== selectedDuck.goal
    ) {
      this.lastInspectorManual = selectedDuck.manualOverride;
      this.lastInspectorGoal = selectedDuck.goal;

      this.inspectorModeChipEl.textContent = selectedDuck.manualOverride
        ? 'Manual'
        : 'Autonomous';
      this.inspectorModeChipEl.classList.toggle('is-manual', selectedDuck.manualOverride);

      for (const [cmd, btn] of this.commandBtns) {
        const isActive = selectedDuck.manualOverride
          ? cmd === selectedDuck.goal
          : cmd === 'auto';
        const isAutoGoal =
          !selectedDuck.manualOverride && cmd !== 'auto' && cmd === selectedDuck.goal;

        btn.classList.toggle('is-active', isActive);
        btn.classList.toggle('is-auto-goal', isAutoGoal);
        btn.setAttribute('aria-pressed', String(isActive));
      }
    }

    // 4. Live Activity Feed (last 5 events, diff-updated only on change)
    this.syncActivityLog(selectedDuck.activityLog);

    // 5. Crisp 1.0x Duck Inspector Canvas render
    const asset = getAsset(profile.assetUrl);
    this.inspectorCanvas.render(asset, selectedDuck);
  }

  private syncActivityLog(log: string[]): void {
    const count = Math.min(MAX_ACTIVITY_ITEMS, log.length);
    let sig = `${count}|`;
    for (let i = 0; i < count; i++) {
      sig += `${log[i] ?? ''}\n`;
    }
    if (sig === this.lastActivitySignature) {
      return;
    }
    this.lastActivitySignature = sig;

    this.activityEmptyEl.classList.toggle('is-hidden', count > 0);
    for (let i = 0; i < MAX_ACTIVITY_ITEMS; i++) {
      const row = this.activityRows[i];
      if (!row) continue;
      if (i < count) {
        const parsed = splitTimestamp(log[i] ?? '');
        row.li.classList.remove('is-empty');
        row.timeEl.textContent = parsed.time;
        row.textEl.textContent = parsed.text;
      } else {
        row.li.classList.add('is-empty');
      }
    }
  }

  private resizeOfficeCanvas(): void {
    const rect = this.stageViewportEl.getBoundingClientRect();
    const style = getComputedStyle(this.stageViewportEl);
    const padX = (parseFloat(style.paddingLeft) || 0) + (parseFloat(style.paddingRight) || 0);
    const padY = (parseFloat(style.paddingTop) || 0) + (parseFloat(style.paddingBottom) || 0);
    const availW = Math.max(150, Math.floor(rect.width - padX));
    const availH = Math.max(90, Math.floor(rect.height - padY));

    const rawScale = Math.min(availW / OFFICE_W, availH / OFFICE_H);
    const intScale = Math.floor(rawScale);

    let cssW: number;
    let cssH: number;
    if (intScale >= 2 && intScale / rawScale >= 0.72) {
      cssW = OFFICE_W * intScale;
      cssH = OFFICE_H * intScale;
    } else {
      // Exact 5:3 integer dimensions so 600:360 aspect ratio never drifts
      const units = Math.max(30, Math.floor(Math.min(availW / 5, availH / 3)));
      cssW = units * 5;
      cssH = units * 3;
    }

    if (cssW !== this.lastCanvasCssW || cssH !== this.lastCanvasCssH) {
      this.lastCanvasCssW = cssW;
      this.lastCanvasCssH = cssH;
      this.officeCanvas.style.width = `${cssW}px`;
      this.officeCanvas.style.height = `${cssH}px`;
      this.stageFrameEl.style.width = `${cssW}px`;
      this.stageFrameEl.style.height = `${cssH}px`;
    }
  }

  private readonly onWindowKeyDown = (e: KeyboardEvent): void => {
    if (e.key !== 'Escape') return;
    const target = e.target as HTMLElement | null;
    if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA')) {
      return;
    }
    if (this.currentSelectedId !== null) {
      this.callbacks.onSelectDuck(null);
    }
  };
}
