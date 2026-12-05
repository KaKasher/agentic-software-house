import { COLLEAGUE_ROSTER } from '../data/roster';
import type { CameraViewState } from '../engine/cameraViewport';
import type {
  ApiAgentProfile,
  DerivedRunView,
  MemoryResponse,
  RunPlaybackState,
} from '../types/backend';
import type {
  AgentRole,
  CameraPreset,
  ColleagueProfile,
  DuckCommand,
  DuckEntity,
  FloorStyle,
  LoadedVoxelAsset,
  ScenarioPreset,
  SceneSnapshot,
  StudioMode,
} from '../types/studio';
import {
  createBrainEntryCard,
  formatTokens,
  renderAgentMemorySection,
} from './brainRenderer';
import { DuckInspectorCanvas } from './inspectorCanvas';

export type InspectorTab = 'overview' | 'brain' | 'memory' | 'edit';

export interface HudCallbacks {
  onModeChange: (mode: StudioMode) => void;
  onOpenRunsModal: () => void;
  onOpenLaunchModal: () => void;
  onOpenRosterModal: () => void;
  onToggleRunPanel: () => void;
  onRetryBackend: () => void;
  onOpenAgentInRunPanel: (agentId: string) => void;
  onOpenConsoleError: () => void;
  onSelectMemoryJournal: (journal: string) => void;
  onLoadPrompt: (seq: number) => Promise<Array<{ role: string; content: string }> | null>;
  onSaveAgentProfile: (profile: ApiAgentProfile) => Promise<void>;
  onScenarioChange: (preset: ScenarioPreset) => void;
  onCameraChange: (preset: CameraPreset) => void;
  onFloorChange: (style: FloorStyle) => void;
  onZoomStep: (direction: 1 | -1) => void;
  onResetView: () => void;
  onTogglePause: () => void;
  onCycleSpeed: () => void;
  onToggleMute: () => void;
  onSelectDuck: (duckId: string | null, fromRoster?: boolean) => void;
  onToggleFollow: (duckId: string) => void;
  onCommandDuck: (duckId: string, cmd: DuckCommand) => void;
  onInspectorSpinTick?: () => void;
  onInspectorResetView?: () => void;
}

const MAX_ACTIVITY_ITEMS = 5;

const SCENARIO_OPTIONS: ReadonlyArray<{ id: ScenarioPreset; label: string }> = [
  { id: 'sandbox', label: 'Free Roam' },
  { id: 'sprint', label: 'Sprint' },
  { id: 'rework', label: 'Rework!' },
  { id: 'celebrate', label: 'Ship!' },
  { id: 'pond_break', label: 'Pond' },
];

const CAMERA_OPTIONS: ReadonlyArray<{ id: CameraPreset; label: string }> = [
  { id: 'se', label: 'SE' },
  { id: 'sw', label: 'SW' },
  { id: 'nw', label: 'NW' },
  { id: 'ne', label: 'NE' },
];

const FLOOR_OPTIONS: ReadonlyArray<{ id: FloorStyle; label: string; swatchHex: string }> = [
  { id: 'oak_plank', label: 'Blonde Oak', swatchHex: '#dfc398' },
  { id: 'stone_tile', label: 'Studio Tile', swatchHex: '#e5dccb' },
  { id: 'loft_slate', label: 'Loft Concrete', swatchHex: '#c2beb6' },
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
  swatchEl: HTMLSpanElement;
  nameEl: HTMLSpanElement;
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
  if (duck.action === 'swim' || duck.inWater) return { label: 'swimming', tone: 'swim' };
  if (duck.action === 'code') return { label: 'coding', tone: 'code' };
  if (duck.action === 'sleep') return { label: 'napping', tone: 'nap' };
  if (duck.action === 'talk') return { label: 'chatting', tone: 'chat' };
  if (duck.action === 'wave') return { label: 'waving', tone: 'wave' };
  if (duck.action === 'jump') return { label: 'shipping!', tone: 'celebrate' };
  if (duck.action === 'think') {
    return duck.goal === 'kanban'
      ? { label: 'kanban', tone: 'kanban' }
      : { label: 'thinking', tone: 'think' };
  }
  if (duck.action === 'walk') {
    if (duck.goal === 'coffee') return { label: 'coffee', tone: 'coffee' };
    if (duck.goal === 'swim') return { label: 'to pond', tone: 'swim' };
    if (duck.goal === 'kanban') return { label: 'kanban', tone: 'kanban' };
    if (duck.goal === 'nap') return { label: 'to bench', tone: 'nap' };
    return { label: 'walking', tone: 'walk' };
  }
  if (duck.goal === 'coffee') return { label: 'coffee', tone: 'coffee' };
  return { label: 'idle', tone: 'idle' };
}

function splitTimestamp(raw: string): { time: string; text: string } {
  const m = TIMESTAMP_PREFIX_RE.exec(raw.trim());
  if (m && m[1] && m[2]) return { time: m[1], text: m[2] };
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

/** Crisp pixel-art duck mascot SVG for the studio nameplate & loading card */
function createPixelDuckEmblem(): SVGSVGElement {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 12 12');
  svg.setAttribute('shape-rendering', 'crispEdges');
  svg.setAttribute('aria-hidden', 'true');
  svg.classList.add('brand-duck-icon');

  const rects: Array<[number, number, number, number, string]> = [
    // Outline silhouette
    [3, 0, 5, 1, '#151220'],
    [2, 1, 8, 2, '#151220'],
    [1, 3, 9, 6, '#151220'],
    [2, 9, 7, 2, '#151220'],
    [3, 11, 5, 1, '#151220'],
    // Crimson cap
    [3, 1, 5, 2, '#dc2632'],
    [4, 1, 2, 1, '#ff6a70'],
    [2, 2, 8, 1, '#b61626'],
    // Yellow duck head & cheek
    [2, 3, 7, 7, '#ffd43b'],
    [3, 3, 4, 2, '#ffe878'],
    [2, 8, 7, 2, '#f0a61c'],
    // Eye
    [4, 5, 1, 2, '#151220'],
    [4, 5, 1, 1, '#ffffff'],
    // Orange beak poking right
    [8, 6, 3, 2, '#f47e20'],
    [9, 6, 2, 1, '#ffaa44'],
    [11, 6, 1, 2, '#151220'],
    [8, 8, 3, 1, '#151220'],
  ];

  for (const [x, y, w, h, fill] of rects) {
    const r = document.createElementNS(ns, 'rect');
    r.setAttribute('x', String(x));
    r.setAttribute('y', String(y));
    r.setAttribute('width', String(w));
    r.setAttribute('height', String(h));
    r.setAttribute('fill', fill);
    svg.append(r);
  }
  return svg;
}

function createPixelIcon(
  kind: 'pause' | 'play' | 'follow' | 'sound-on' | 'sound-off'
): SVGSVGElement {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 10 10');
  svg.setAttribute('shape-rendering', 'crispEdges');
  svg.setAttribute('aria-hidden', 'true');
  svg.classList.add('px-icon');

  const add = (x: number, y: number, w: number, h: number) => {
    const r = document.createElementNS(ns, 'rect');
    r.setAttribute('x', String(x));
    r.setAttribute('y', String(y));
    r.setAttribute('width', String(w));
    r.setAttribute('height', String(h));
    r.setAttribute('fill', 'currentColor');
    svg.append(r);
  };

  if (kind === 'pause') {
    add(1, 1, 3, 8);
    add(6, 1, 3, 8);
  } else if (kind === 'play') {
    add(2, 1, 2, 8);
    add(4, 2, 2, 6);
    add(6, 3, 2, 4);
    add(8, 4, 1, 2);
  } else if (kind === 'sound-on' || kind === 'sound-off') {
    // Chunky pixel speaker cone on the left (x=1..5)
    add(1, 3, 2, 4);
    add(3, 2, 1, 6);
    add(4, 1, 1, 8);
    if (kind === 'sound-on') {
      // Two crisp pixel sound wave arcs on the right (bars at x=7 and x=9)
      add(6, 3, 1, 1);
      add(7, 4, 1, 2);
      add(6, 6, 1, 1);
      add(8, 2, 1, 1);
      add(9, 3, 1, 4);
      add(8, 7, 1, 1);
    } else {
      // Crisp pixel × slash on the right (x=6..9, y=3..6)
      add(6, 3, 1, 1);
      add(9, 3, 1, 1);
      add(7, 4, 2, 2);
      add(6, 6, 1, 1);
      add(9, 6, 1, 1);
    }
  } else {
    // Crisp crosshair pin icon for Follow Duck
    add(4, 0, 2, 3);
    add(4, 7, 2, 3);
    add(0, 4, 3, 2);
    add(7, 4, 3, 2);
    add(4, 4, 2, 2);
  }

  return svg;
}

/**
 * Cozy, full-bleed floating pixel-studio HUD.
 * No boxed stage or dark SaaS chrome — floating warm parchment & ink plaques
 * sit cleanly over the 100vw x 100dvh native 1.0x isometric studio canvas.
 */
export class StudioHud {
  private readonly callbacks: HudCallbacks;

  private readonly rootEl: HTMLDivElement;
  private readonly hudLayerEl: HTMLDivElement;
  private readonly officeCanvas: HTMLCanvasElement;
  private readonly pausedBannerEl: HTMLButtonElement;
  private readonly pausedBannerDotEl: HTMLSpanElement;
  private readonly pausedBannerLabelEl: HTMLSpanElement;
  private readonly navHintEl: HTMLDivElement;

  private readonly modeBtns = new Map<StudioMode, HTMLButtonElement>();
  private readonly scenarioTrayEl: HTMLDivElement;
  private readonly runsBarTrayEl: HTMLDivElement;
  private readonly runPickerBtn: HTMLButtonElement;
  private readonly runPickerDotEl: HTMLSpanElement;
  private readonly runPickerLabelEl: HTMLSpanElement;
  private readonly feedToggleBtn: HTMLButtonElement;
  private readonly teamBtn: HTMLButtonElement;
  private readonly offlineBtn: HTMLButtonElement;

  private readonly scenarioBtns = new Map<ScenarioPreset, HTMLButtonElement>();
  private readonly cameraBtns = new Map<CameraPreset, HTMLButtonElement>();
  private readonly floorBtns = new Map<FloorStyle, HTMLButtonElement>();
  private readonly zoomReadoutBtn: HTMLButtonElement;
  private readonly zoomFitBtn: HTMLButtonElement;
  private readonly pauseBtn: HTMLButtonElement;
  private readonly pauseIconSlot: HTMLSpanElement;
  private readonly pauseLabelEl: HTMLSpanElement;
  private readonly speedBtn: HTMLButtonElement;
  private readonly muteBtn: HTMLButtonElement;
  private readonly muteIconSlot: HTMLSpanElement;

  private readonly rosterDockEl: HTMLElement;
  private readonly rosterPills = new Map<string, RosterPillHandle>();

  private readonly drawerBackdropEl: HTMLDivElement;
  private readonly inspectorCardEl: HTMLElement;
  private readonly inspectorTabsEl: HTMLDivElement;
  private readonly inspectorTabBtns = new Map<InspectorTab, HTMLButtonElement>();
  private readonly inspectorOverviewPaneEl: HTMLDivElement;
  private readonly inspectorBrainPaneEl: HTMLDivElement;
  private readonly inspectorMemoryPaneEl: HTMLDivElement;
  private readonly inspectorEditPaneEl: HTMLDivElement;

  private readonly inspectorCanvas: DuckInspectorCanvas;
  private readonly inspectorActionChipEl: HTMLSpanElement;
  private readonly inspectorFollowBtn: HTMLButtonElement;
  private readonly inspectorFollowLabelEl: HTMLSpanElement;
  private readonly inspectorNameEl: HTMLHeadingElement;
  private readonly inspectorRoleEl: HTMLSpanElement;
  private readonly inspectorModelEl: HTMLSpanElement;
  private readonly inspectorAccessoryEl: HTMLSpanElement;
  private readonly inspectorStatusEl: HTMLDivElement;
  private readonly inspectorPersonaEl: HTMLParagraphElement;
  private readonly runAgentBoxEl: HTMLDivElement;
  private readonly cmdSectionEl: HTMLElement;
  private readonly inspectorModeChipEl: HTMLSpanElement;
  private readonly commandBtns = new Map<DuckCommand, HTMLButtonElement>();
  private readonly activityRows: ActivityRowHandle[] = [];
  private readonly activityEmptyEl: HTMLParagraphElement;

  private readonly loadingOverlayEl: HTMLDivElement;
  private readonly loadingFillEl: HTMLDivElement;
  private readonly loadingCountEl: HTMLSpanElement;
  private readonly loadingPctEl: HTMLSpanElement;

  private studioMode: StudioMode = 'sandbox';
  private backendOnline = false;
  private activeInspectorTab: InspectorTab = 'overview';
  private brainFilter: 'all' | 'thinking' | 'tools' | 'output' = 'all';
  private latestRunView: DerivedRunView | null = null;
  private latestPlayback: RunPlaybackState | null = null;
  private latestMemory: MemoryResponse | null = null;
  private latestRoster: ColleagueProfile[] = COLLEAGUE_ROSTER;
  private lastBrainSig = '';
  private lastMemorySig = '';
  private lastEditProfileSig = '';
  private lastRunAgentSig = '';

  // Diff caches to eliminate redundant DOM writes during 60fps loop
  private lastScenario: ScenarioPreset | null = null;
  private lastCamera: CameraPreset | null = null;
  private lastFloor: FloorStyle | null = null;
  private lastPaused: boolean | null = null;
  private lastSpeed: number | null = null;
  private lastMuted: boolean | null = null;
  private lastZoomPct = -1;
  private lastDefaultView: boolean | null = null;
  private lastFollowing: boolean | null = null;
  private currentSelectedId: string | null = null;
  private lastDrawerOpen: boolean | null = null;
  private lastInspectedProfileSig = '';
  private lastBannerSig = '';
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
    this.rootEl = root;

    // 1. Full-Bleed Canvas
    this.officeCanvas = createEl('canvas');
    this.officeCanvas.id = 'office-canvas';
    root.append(this.officeCanvas);

    // 2. Floating HUD Layer
    const hudLayer = createEl('div', 'hud-layer');
    this.hudLayerEl = hudLayer;

    // ── Top-Left: Studio Brand Nameplate + Mode Switcher + Scenario/Run Controls ──
    const topLeft = createEl('div', 'hud-top-left');

    const brandPlaque = createEl('div', 'hud-tray brand-plaque');
    const title = createEl('h1', 'brand-title', 'Duck House');

    const modeSwitch = createEl('div', 'mode-switch');
    modeSwitch.setAttribute('role', 'group');
    modeSwitch.setAttribute('aria-label', 'Studio mode');
    for (const opt of [
      { id: 'sandbox' as const, label: 'Sandbox' },
      { id: 'runs' as const, label: 'Runs' },
    ]) {
      const mBtn = createEl('button', `mode-switch-btn ${opt.id === 'sandbox' ? 'is-active' : ''}`, opt.label);
      mBtn.type = 'button';
      mBtn.dataset.mode = opt.id;
      mBtn.addEventListener('click', () => this.callbacks.onModeChange(opt.id));
      this.modeBtns.set(opt.id, mBtn);
      modeSwitch.append(mBtn);
    }

    brandPlaque.append(createPixelDuckEmblem(), title, modeSwitch);

    const scenarioTray = createEl('div', 'hud-tray scenario-tray');
    this.scenarioTrayEl = scenarioTray;
    scenarioTray.setAttribute('role', 'group');
    scenarioTray.setAttribute('aria-label', 'Studio scenarios');
    for (const opt of SCENARIO_OPTIONS) {
      const btn = createEl('button', 'tactile-btn scenario-btn', opt.label);
      btn.type = 'button';
      btn.dataset.scenario = opt.id;
      btn.addEventListener('click', () => this.callbacks.onScenarioChange(opt.id));
      this.scenarioBtns.set(opt.id, btn);
      scenarioTray.append(btn);
    }

    const runsBarTray = createEl('div', 'hud-tray runs-bar-tray is-hidden-el');
    this.runsBarTrayEl = runsBarTray;
    this.runPickerBtn = createEl('button', 'tactile-btn run-picker-btn');
    this.runPickerBtn.type = 'button';
    this.runPickerBtn.dataset.control = 'pick-run';
    this.runPickerDotEl = createEl('span', 'status-dot');
    this.runPickerLabelEl = createEl('span', 'run-picker-label', 'Select Run…');
    this.runPickerBtn.append(this.runPickerDotEl, this.runPickerLabelEl);
    this.runPickerBtn.addEventListener('click', () => this.callbacks.onOpenRunsModal());

    this.feedToggleBtn = createEl('button', 'tactile-btn', 'Inspector');
    this.feedToggleBtn.type = 'button';
    this.feedToggleBtn.dataset.control = 'run-panel';
    this.feedToggleBtn.addEventListener('click', () => this.callbacks.onToggleRunPanel());

    const launchBtn = createEl('button', 'tactile-btn', '+ Run');
    launchBtn.type = 'button';
    launchBtn.dataset.control = 'new-run';
    launchBtn.addEventListener('click', () => this.callbacks.onOpenLaunchModal());

    runsBarTray.append(this.runPickerBtn, this.feedToggleBtn, launchBtn);

    const teamTray = createEl('div', 'hud-tray controls-tray');
    this.teamBtn = createEl('button', 'tactile-btn is-hidden-el', 'Team');
    this.teamBtn.type = 'button';
    this.teamBtn.dataset.control = 'team-editor';
    this.teamBtn.title = 'Edit config/agents.json roster';
    this.teamBtn.addEventListener('click', () => this.callbacks.onOpenRosterModal());

    this.offlineBtn = createEl('button', 'tactile-btn offline-pill-btn', 'Backend Offline');
    this.offlineBtn.type = 'button';
    this.offlineBtn.title = 'Click to retry connecting to house.web API';
    this.offlineBtn.addEventListener('click', () => this.callbacks.onRetryBackend());

    teamTray.append(this.teamBtn, this.offlineBtn);

    topLeft.append(brandPlaque, scenarioTray, runsBarTray, teamTray);

    // ── Top-Right: Isometric Angle, Zoom & Playback Controls ──────────────
    const topRight = createEl('div', 'hud-top-right');

    const cameraTray = createEl('div', 'hud-tray controls-tray');
    cameraTray.setAttribute('role', 'group');
    cameraTray.setAttribute('aria-label', 'Camera angle and zoom');
    for (const opt of CAMERA_OPTIONS) {
      const btn = createEl('button', 'tactile-btn cam-btn', opt.label);
      btn.type = 'button';
      btn.dataset.camera = opt.id;
      btn.title = `Snap camera to Iso ${opt.label}`;
      btn.addEventListener('click', () => this.callbacks.onCameraChange(opt.id));
      this.cameraBtns.set(opt.id, btn);
      cameraTray.append(btn);
    }

    cameraTray.append(createEl('span', 'tray-sep'));

    const zoomOutBtn = createEl('button', 'tactile-btn zoom-step-btn', '−');
    zoomOutBtn.type = 'button';
    zoomOutBtn.dataset.control = 'zoom-out';
    zoomOutBtn.title = 'Zoom out (-)';
    zoomOutBtn.setAttribute('aria-label', 'Zoom out');
    zoomOutBtn.addEventListener('click', () => this.callbacks.onZoomStep(-1));

    this.zoomReadoutBtn = createEl('button', 'tactile-btn zoom-readout-btn', '100%');
    this.zoomReadoutBtn.type = 'button';
    this.zoomReadoutBtn.dataset.control = 'zoom-reset';
    this.zoomReadoutBtn.title = 'Click to reset zoom & pan (0)';
    this.zoomReadoutBtn.addEventListener('click', () => this.callbacks.onResetView());

    const zoomInBtn = createEl('button', 'tactile-btn zoom-step-btn', '+');
    zoomInBtn.type = 'button';
    zoomInBtn.dataset.control = 'zoom-in';
    zoomInBtn.title = 'Zoom in (+)';
    zoomInBtn.setAttribute('aria-label', 'Zoom in');
    zoomInBtn.addEventListener('click', () => this.callbacks.onZoomStep(1));

    this.zoomFitBtn = createEl('button', 'tactile-btn zoom-fit-btn', 'Fit');
    this.zoomFitBtn.type = 'button';
    this.zoomFitBtn.dataset.control = 'fit-view';
    this.zoomFitBtn.title = 'Fit whole studio (0)';
    this.zoomFitBtn.addEventListener('click', () => this.callbacks.onResetView());

    cameraTray.append(zoomOutBtn, this.zoomReadoutBtn, zoomInBtn, this.zoomFitBtn);

    const timeTray = createEl('div', 'hud-tray controls-tray');
    timeTray.setAttribute('role', 'group');
    timeTray.setAttribute('aria-label', 'Simulation playback');

    this.pauseBtn = createEl('button', 'tactile-btn playback-btn');
    this.pauseBtn.type = 'button';
    this.pauseBtn.dataset.control = 'pause';
    this.pauseBtn.setAttribute('aria-pressed', 'false');
    this.pauseIconSlot = createEl('span');
    this.pauseIconSlot.style.display = 'inline-flex';
    this.pauseIconSlot.append(createPixelIcon('pause'));
    this.pauseLabelEl = createEl('span', undefined, 'Pause');
    this.pauseBtn.append(this.pauseIconSlot, this.pauseLabelEl);
    this.pauseBtn.addEventListener('click', () => this.callbacks.onTogglePause());

    this.speedBtn = createEl('button', 'tactile-btn speed-btn', '1×');
    this.speedBtn.type = 'button';
    this.speedBtn.dataset.control = 'speed';
    this.speedBtn.title = 'Cycle simulation speed';
    this.speedBtn.addEventListener('click', () => this.callbacks.onCycleSpeed());

    this.muteBtn = createEl('button', 'tactile-btn mute-btn');
    this.muteBtn.type = 'button';
    this.muteBtn.dataset.control = 'mute';
    this.muteBtn.setAttribute('aria-pressed', 'false');
    this.muteBtn.setAttribute('aria-label', 'Mute sound effects');
    this.muteBtn.title = 'Mute sound (M)';
    this.muteIconSlot = createEl('span');
    this.muteIconSlot.style.display = 'inline-flex';
    this.muteIconSlot.append(createPixelIcon('sound-on'));
    this.muteBtn.append(this.muteIconSlot);
    this.muteBtn.addEventListener('click', () => this.callbacks.onToggleMute());

    timeTray.append(this.pauseBtn, this.speedBtn, this.muteBtn);
    topRight.append(cameraTray, timeTray);

    // ── Paused / Status Stamp + Quiet Navigation Hint + Floor Swatch Picker ──
    this.pausedBannerEl = createEl('button', 'paused-banner');
    this.pausedBannerEl.type = 'button';
    this.pausedBannerEl.setAttribute('aria-live', 'polite');
    this.pausedBannerDotEl = createEl('span', 'paused-dot');
    this.pausedBannerLabelEl = createEl('span', undefined, 'Paused');
    this.pausedBannerEl.append(this.pausedBannerDotEl, this.pausedBannerLabelEl);
    this.pausedBannerEl.addEventListener('click', () => {
      if (this.studioMode === 'runs' && this.pausedBannerEl.classList.contains('is-clickable')) {
        this.callbacks.onOpenConsoleError();
      }
    });

    this.navHintEl = createEl('div', 'nav-hint', 'Drag to pan · Scroll to zoom · Click a duck');

    const floorTray = createEl('div', 'hud-tray floor-tray');
    floorTray.setAttribute('role', 'group');
    floorTray.setAttribute('aria-label', 'Studio floor material');
    floorTray.append(createEl('span', 'floor-label', 'Floor'));
    for (const opt of FLOOR_OPTIONS) {
      const btn = createEl('button', 'tactile-btn floor-swatch-btn');
      btn.type = 'button';
      btn.dataset.floor = opt.id;
      btn.title = `Floor: ${opt.label}`;
      btn.setAttribute('aria-label', `Floor: ${opt.label}`);
      const chip = createEl('span', 'floor-swatch-chip');
      chip.style.background = opt.swatchHex;
      btn.append(chip);
      btn.addEventListener('click', () => this.callbacks.onFloorChange(opt.id));
      this.floorBtns.set(opt.id, btn);
      floorTray.append(btn);
    }

    // ── Bottom-Center Floating Colleague Dock ─────────────────────────────
    this.rosterDockEl = createEl('nav', 'hud-tray roster-dock');
    this.rosterDockEl.setAttribute('aria-label', 'Colleague roster');
    for (const profile of COLLEAGUE_ROSTER) {
      this.createRosterPill(profile);
    }

    // ── Floating Illustrated Colleague ID Card ────────────────────────────
    this.drawerBackdropEl = createEl('div', 'drawer-backdrop');
    this.drawerBackdropEl.setAttribute('aria-hidden', 'true');
    this.drawerBackdropEl.addEventListener('click', () => this.callbacks.onSelectDuck(null));

    this.inspectorCardEl = createEl('aside', 'inspector-card');
    this.inspectorCardEl.setAttribute('aria-label', 'Colleague Card');
    this.inspectorCardEl.setAttribute('aria-hidden', 'true');

    const drawerHandle = createEl('div', 'drawer-handle');
    drawerHandle.setAttribute('aria-hidden', 'true');

    const header = createEl('div', 'inspector-header');
    const eyebrow = createEl('div', 'inspector-eyebrow');
    eyebrow.append(
      createEl('span', 'inspector-eyebrow-swatch'),
      createEl('span', undefined, 'Colleague Card')
    );

    const headerActions = createEl('div', 'inspector-header-actions');
    this.inspectorFollowBtn = createEl('button', 'tactile-btn follow-btn');
    this.inspectorFollowBtn.type = 'button';
    this.inspectorFollowBtn.dataset.control = 'follow';
    this.inspectorFollowBtn.title = 'Follow this colleague with the camera (F)';
    this.inspectorFollowLabelEl = createEl('span', undefined, 'Follow');
    this.inspectorFollowBtn.append(createPixelIcon('follow'), this.inspectorFollowLabelEl);
    this.inspectorFollowBtn.addEventListener('click', () => {
      if (this.currentSelectedId) {
        this.callbacks.onToggleFollow(this.currentSelectedId);
      }
    });

    const closeBtn = createEl('button', 'tactile-btn inspector-close', '×');
    closeBtn.type = 'button';
    closeBtn.setAttribute('aria-label', 'Close colleague card');
    closeBtn.addEventListener('click', () => this.callbacks.onSelectDuck(null));

    headerActions.append(this.inspectorFollowBtn, closeBtn);
    header.append(eyebrow, headerActions);

    this.inspectorTabsEl = createEl('div', 'inspector-tabs');
    for (const tab of [
      { id: 'overview' as const, label: 'Overview' },
      { id: 'brain' as const, label: 'Brain' },
      { id: 'memory' as const, label: 'Memory' },
      { id: 'edit' as const, label: 'Edit' },
    ]) {
      const tBtn = createEl('button', `inspector-tab-btn ${tab.id === 'overview' ? 'is-active' : ''}`, tab.label);
      tBtn.type = 'button';
      tBtn.dataset.inspectorTab = tab.id;
      tBtn.addEventListener('click', () => this.setInspectorTab(tab.id));
      this.inspectorTabBtns.set(tab.id, tBtn);
      this.inspectorTabsEl.append(tBtn);
    }

    const scrollBody = createEl('div', 'inspector-scroll');
    this.inspectorOverviewPaneEl = createEl('div', 'inspector-tab-pane');
    this.inspectorBrainPaneEl = createEl('div', 'inspector-tab-pane is-hidden-el');
    this.inspectorMemoryPaneEl = createEl('div', 'inspector-tab-pane is-hidden-el');
    this.inspectorEditPaneEl = createEl('div', 'inspector-tab-pane is-hidden-el');

    // Live 1.0x Polaroid Portrait
    const previewWrap = createEl('div', 'inspector-preview-wrap');
    const previewFrame = createEl('div', 'inspector-preview-frame');
    const previewCanvasEl = createEl('canvas', 'inspector-canvas');
    previewCanvasEl.width = 256;
    previewCanvasEl.height = 144;
    this.inspectorCanvas = new DuckInspectorCanvas(previewCanvasEl, {
      onSpinTick: () => this.callbacks.onInspectorSpinTick?.(),
      onResetView: () => this.callbacks.onInspectorResetView?.(),
    });

    this.inspectorActionChipEl = createEl('span', 'inspector-action-chip', 'idle');
    const dragHint = createEl('span', 'inspector-drag-hint', 'Drag to spin');
    previewFrame.append(previewCanvasEl, this.inspectorActionChipEl, dragHint);
    previewWrap.append(previewFrame);

    // Identity
    const identity = createEl('div', 'inspector-identity');
    this.inspectorNameEl = createEl('h2', 'inspector-name');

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
      this.inspectorNameEl,
      pillsRow,
      accessoryRow,
      this.inspectorStatusEl,
      this.inspectorPersonaEl
    );

    // Active Run Task & Tokens (visible in Runs mode)
    this.runAgentBoxEl = createEl('div', 'run-agent-summary-box is-hidden-el');

    // Quick Commands (visible in Sandbox mode)
    const cmdSection = createEl('section', 'inspector-section');
    this.cmdSectionEl = cmdSection;
    const cmdHead = createEl('div', 'inspector-section-head');
    cmdHead.append(createEl('h3', 'inspector-section-title', 'Send To'));
    this.inspectorModeChipEl = createEl('span', 'mode-chip', 'Auto');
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

    // Notebook Studio Log
    const activitySection = createEl('section', 'inspector-section');
    const activityHead = createEl('div', 'inspector-section-head');
    activityHead.append(createEl('h3', 'inspector-section-title', 'Studio Notes'));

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
    this.activityEmptyEl = createEl('p', 'activity-empty-msg', 'No recent notes yet.');
    activitySection.append(activityHead, activityList, this.activityEmptyEl);

    this.inspectorOverviewPaneEl.append(previewWrap, identity, this.runAgentBoxEl, cmdSection, activitySection);
    scrollBody.append(
      this.inspectorOverviewPaneEl,
      this.inspectorBrainPaneEl,
      this.inspectorMemoryPaneEl,
      this.inspectorEditPaneEl
    );
    this.inspectorCardEl.append(drawerHandle, header, this.inspectorTabsEl, scrollBody);

    hudLayer.append(
      topLeft,
      topRight,
      this.pausedBannerEl,
      this.navHintEl,
      floorTray,
      this.rosterDockEl,
      this.drawerBackdropEl,
      this.inspectorCardEl
    );

    // ── Warm Sunlit Loading Curtain ───────────────────────────────────────
    this.loadingOverlayEl = createEl('div', 'loading-overlay');
    this.loadingOverlayEl.setAttribute('role', 'status');
    this.loadingOverlayEl.setAttribute('aria-live', 'polite');

    const loadingCard = createEl('div', 'loading-card');
    const loadingTitleRow = createEl('div', 'loading-title-row');
    loadingTitleRow.append(
      createPixelDuckEmblem(),
      createEl('h2', 'loading-title', 'Duck Software House')
    );

    const loadingSub = createEl('p', 'loading-sub', 'Setting up the sunlit voxel studio…');
    const loadingTrack = createEl('div', 'loading-track');
    this.loadingFillEl = createEl('div', 'loading-bar-fill');
    loadingTrack.append(this.loadingFillEl);

    const loadingMeta = createEl('div', 'loading-meta');
    this.loadingCountEl = createEl('span', undefined, '0 / 0 assets');
    this.loadingPctEl = createEl('span', undefined, '0%');
    loadingMeta.append(this.loadingCountEl, this.loadingPctEl);

    loadingCard.append(loadingTitleRow, loadingSub, loadingTrack, loadingMeta);
    this.loadingOverlayEl.append(loadingCard);

    root.append(hudLayer, this.loadingOverlayEl);
    mountEl.append(root);

    this.setCameraPreset('se');
    this.setFloorStyle('oak_plank');
    this.setMuted(false);
    this.setBackendOnline(false);
    this.setStudioMode('sandbox');
    window.addEventListener('keydown', this.onWindowKeyDown);
  }

  public setMuted(muted: boolean): void {
    if (this.lastMuted === muted) return;
    this.lastMuted = muted;
    this.muteBtn.classList.toggle('is-muted', muted);
    this.muteBtn.setAttribute('aria-pressed', String(muted));
    this.muteBtn.setAttribute('aria-label', muted ? 'Unmute sound effects' : 'Mute sound effects');
    this.muteBtn.title = muted ? 'Unmute sound (M)' : 'Mute sound (M)';
    this.muteIconSlot.replaceChildren(createPixelIcon(muted ? 'sound-off' : 'sound-on'));
  }

  public setFloorStyle(style: FloorStyle): void {
    if (this.lastFloor === style) return;
    this.lastFloor = style;
    for (const [id, btn] of this.floorBtns) {
      const active = id === style;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-pressed', String(active));
    }
  }

  public getOfficeCanvas(): HTMLCanvasElement {
    return this.officeCanvas;
  }

  public getHudLayer(): HTMLElement {
    return this.hudLayerEl;
  }

  public getRootElement(): HTMLElement {
    return this.rootEl;
  }

  public setBackendOnline(online: boolean): void {
    this.backendOnline = online;
    this.teamBtn.classList.toggle('is-hidden-el', !online);
    this.offlineBtn.classList.toggle('is-hidden-el', online);
    const editBtn = this.inspectorTabBtns.get('edit');
    if (editBtn) editBtn.classList.toggle('is-hidden-el', !online);
    if (!online && this.activeInspectorTab === 'edit') {
      this.setInspectorTab('overview');
    }
  }

  public setStudioMode(mode: StudioMode): void {
    this.studioMode = mode;
    for (const [id, btn] of this.modeBtns) {
      btn.classList.toggle('is-active', id === mode);
    }
    this.scenarioTrayEl.classList.toggle('is-hidden-el', mode !== 'sandbox');
    this.runsBarTrayEl.classList.toggle('is-hidden-el', mode !== 'runs');
    this.pauseBtn.classList.toggle('is-hidden-el', mode === 'runs');
    this.speedBtn.classList.toggle('is-hidden-el', mode === 'runs');
    this.cmdSectionEl.classList.toggle('is-hidden-el', mode !== 'sandbox');
    this.runAgentBoxEl.classList.toggle('is-hidden-el', mode !== 'runs');
    this.inspectorCardEl.classList.toggle('is-runs-mode', mode === 'runs');
    this.lastRunAgentSig = '';
    this.lastBrainSig = '';
    this.lastMemorySig = '';
    this.lastBannerSig = '';
    this.lastPaused = null;
    this.lastSpeed = null;
  }

  public setRunPanelOpenState(open: boolean, wide = false): void {
    this.feedToggleBtn.classList.toggle('is-active', open);
    this.feedToggleBtn.setAttribute('aria-pressed', String(open));
    this.hudLayerEl.classList.toggle('has-run-panel-wide', open && wide);
  }

  public setRunContext(
    view: DerivedRunView | null,
    playback: RunPlaybackState | null,
    memory: MemoryResponse | null,
    roster: ColleagueProfile[]
  ): void {
    this.latestRunView = view;
    this.latestPlayback = playback;
    this.latestMemory = memory;
    this.latestRoster = roster;

    if (view) {
      this.runPickerLabelEl.textContent = view.summary.id;
      this.runPickerDotEl.className = 'status-dot';
      if (playback?.mode === 'live' && playback.connected) {
        this.runPickerDotEl.classList.add('is-live');
      } else if (view.summary.success === true) {
        this.runPickerDotEl.classList.add('is-pass');
      } else if (view.summary.success === false) {
        this.runPickerDotEl.classList.add('is-fail');
      } else {
        this.runPickerDotEl.classList.add('is-warn');
      }
    } else {
      this.runPickerLabelEl.textContent = 'Select Run…';
      this.runPickerDotEl.className = 'status-dot';
    }
  }

  public setInspectorTab(tab: InspectorTab): void {
    this.activeInspectorTab = tab;
    for (const [id, btn] of this.inspectorTabBtns) {
      btn.classList.toggle('is-active', id === tab);
    }
    this.inspectorOverviewPaneEl.classList.toggle('is-hidden-el', tab !== 'overview');
    this.inspectorBrainPaneEl.classList.toggle('is-hidden-el', tab !== 'brain');
    this.inspectorMemoryPaneEl.classList.toggle('is-hidden-el', tab !== 'memory');
    this.inspectorEditPaneEl.classList.toggle('is-hidden-el', tab !== 'edit');
    this.inspectorCardEl.classList.toggle('is-wide-tab', tab !== 'overview');
    this.lastBrainSig = '';
    this.lastMemorySig = '';
    this.lastEditProfileSig = '';
  }

  public setNavHintDismissed(): void {
    this.navHintEl.classList.add('is-faded');
  }

  public setLoading(loaded: number, total: number, done: boolean): void {
    const safeTotal = Math.max(0, total);
    const safeLoaded = Math.max(0, Math.min(loaded, safeTotal || loaded));
    const pct = done ? 100 : safeTotal > 0 ? Math.round((safeLoaded / safeTotal) * 100) : 0;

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
    cameraState: CameraViewState,
    getAsset: (url: string) => LoadedVoxelAsset | undefined
  ): void {
    this.syncToolbar(snapshot, cameraState);
    this.syncRoster(snapshot);
    this.syncInspector(snapshot, cameraState, getAsset);
  }

  public dispose(): void {
    window.removeEventListener('keydown', this.onWindowKeyDown);
    this.inspectorCanvas.dispose();
  }

  private createRosterPill(profile: ColleagueProfile): RosterPillHandle {
    const btn = createEl('button', 'roster-pill');
    btn.type = 'button';
    btn.dataset.duckId = profile.id;
    btn.title = `${profile.name} — ${profile.roleLabel}`;

    const swatch = createEl('span', 'roster-swatch');
    swatch.style.background = profile.accentHex;

    const nameEl = createEl('span', 'roster-name', profile.shortName);
    const badgeEl = createEl('span', 'roster-badge', 'idle');
    badgeEl.dataset.tone = 'idle';

    btn.append(swatch, nameEl, badgeEl);
    btn.addEventListener('click', () => this.callbacks.onSelectDuck(profile.id, true));
    this.rosterDockEl.append(btn);

    const handle: RosterPillHandle = {
      btn,
      swatchEl: swatch,
      nameEl,
      badgeEl,
      lastBadgeText: 'idle',
      lastBadgeTone: 'idle',
      lastSelected: false,
      lastHovered: false,
    };
    this.rosterPills.set(profile.id, handle);
    return handle;
  }

  private syncToolbar(snapshot: SceneSnapshot, cameraState: CameraViewState): void {
    if (this.lastScenario !== snapshot.scenario) {
      this.lastScenario = snapshot.scenario;
      for (const [id, btn] of this.scenarioBtns) {
        const active = id === snapshot.scenario;
        btn.classList.toggle('is-active', active);
        btn.setAttribute('aria-pressed', String(active));
      }
    }

    if (this.lastZoomPct !== cameraState.zoomPercent) {
      this.lastZoomPct = cameraState.zoomPercent;
      this.zoomReadoutBtn.textContent = `${cameraState.zoomPercent}%`;
    }

    if (this.lastDefaultView !== cameraState.isDefaultView) {
      this.lastDefaultView = cameraState.isDefaultView;
      this.zoomFitBtn.classList.toggle('is-at-fit', cameraState.isDefaultView);
    }

    const effectivePaused =
      this.studioMode === 'runs' && this.latestPlayback ? this.latestPlayback.paused : snapshot.paused;
    const effectiveSpeed =
      this.studioMode === 'runs' && this.latestPlayback ? this.latestPlayback.speed : snapshot.speed;

    if (this.lastPaused !== effectivePaused) {
      this.lastPaused = effectivePaused;
      this.pauseBtn.classList.toggle('is-paused', effectivePaused);
      this.pauseBtn.setAttribute('aria-pressed', String(effectivePaused));
      this.pauseIconSlot.replaceChildren(createPixelIcon(effectivePaused ? 'play' : 'pause'));
      this.pauseLabelEl.textContent = effectivePaused ? 'Play' : 'Pause';
    }

    let bannerVisible = false;
    let bannerText = 'Paused';
    let bannerTone: 'paused' | 'error' | 'warn' = 'paused';
    let bannerClickable = false;
    let bannerTitle = '';

    if (this.studioMode === 'sandbox') {
      bannerVisible = snapshot.paused;
    } else if (this.latestPlayback) {
      const pb = this.latestPlayback;
      if (pb.mode === 'live') {
        if (pb.behindLive && pb.paused) {
          bannerVisible = true;
          bannerText = 'Replay Paused · Behind Live';
        }
      } else if (
        pb.status === 'crashed' ||
        (Boolean(pb.error) && pb.success === false && pb.status !== 'stopped' && pb.status !== 'interrupted')
      ) {
        const rawErr = pb.error || 'Process exited unexpectedly';
        const shortErr = rawErr.length > 54 ? rawErr.slice(0, 53) + '…' : rawErr;
        bannerVisible = true;
        bannerTone = 'error';
        bannerClickable = true;
        bannerText = `Run Crashed: ${shortErr} · Console`;
        bannerTitle = rawErr;
      } else if (pb.status === 'stopped') {
        bannerVisible = true;
        bannerTone = 'warn';
        bannerClickable = true;
        bannerText = 'Run Stopped · Console';
        bannerTitle = 'Click to view Console output';
      } else if (pb.status === 'interrupted') {
        bannerVisible = true;
        bannerTone = 'warn';
        bannerClickable = true;
        bannerText = 'Run Interrupted · Console';
        bannerTitle = pb.error || 'Run exited before finishing';
      } else if (pb.paused && pb.totalEvents > 0 && pb.eventIndex < pb.totalEvents) {
        bannerVisible = true;
        bannerText = 'Replay Paused';
      }
    }

    const bannerSig = `${bannerVisible}|${bannerTone}|${bannerClickable}|${bannerText}|${bannerTitle}`;
    if (bannerSig !== this.lastBannerSig) {
      this.lastBannerSig = bannerSig;
      this.pausedBannerEl.classList.toggle('is-visible', bannerVisible);
      this.pausedBannerEl.classList.toggle('is-error', bannerTone === 'error');
      this.pausedBannerEl.classList.toggle('is-warn', bannerTone === 'warn');
      this.pausedBannerEl.classList.toggle('is-clickable', bannerClickable);
      this.pausedBannerLabelEl.textContent = bannerText;
      this.pausedBannerEl.title = bannerTitle;
    }

    if (this.lastSpeed !== effectiveSpeed) {
      this.lastSpeed = effectiveSpeed;
      this.speedBtn.textContent = `${effectiveSpeed}×`;
      this.speedBtn.classList.toggle('is-fast', effectiveSpeed > 1);
    }
  }

  private syncRoster(snapshot: SceneSnapshot): void {
    const activeIds = new Set(snapshot.ducks.map((d) => d.id));
    for (const [pid, handle] of this.rosterPills) {
      if (!activeIds.has(pid)) {
        handle.btn.remove();
        this.rosterPills.delete(pid);
      }
    }

    for (let i = 0; i < snapshot.ducks.length; i++) {
      const duck = snapshot.ducks[i];
      if (!duck) continue;

      let handle = this.rosterPills.get(duck.id);
      if (!handle) {
        handle = this.createRosterPill(duck.profile);
      } else {
        if (handle.nameEl.textContent !== duck.profile.shortName) {
          handle.nameEl.textContent = duck.profile.shortName;
        }
        handle.swatchEl.style.background = duck.profile.accentHex;
        handle.btn.title = `${duck.profile.name} — ${duck.profile.roleLabel}`;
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
    cameraState: CameraViewState,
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
      this.inspectorCardEl.classList.toggle('is-open', isOpen);
      this.inspectorCardEl.setAttribute('aria-hidden', String(!isOpen));
      this.drawerBackdropEl.classList.toggle('is-open', isOpen);
    }

    if (!selectedDuck) return;

    const isFollowing = cameraState.followingDuckId === selectedDuck.id;
    if (this.lastFollowing !== isFollowing) {
      this.lastFollowing = isFollowing;
      this.inspectorFollowBtn.classList.toggle('is-following', isFollowing);
      this.inspectorFollowBtn.setAttribute('aria-pressed', String(isFollowing));
      this.inspectorFollowLabelEl.textContent = isFollowing ? 'Following' : 'Follow';
    }

    const profile = selectedDuck.profile;
    const profileSig = `${profile.id}|${profile.name}|${profile.roleLabel}|${profile.model}|${profile.personaSummary}|${profile.accentHex}`;
    if (this.lastInspectedProfileSig !== profileSig) {
      this.lastInspectedProfileSig = profileSig;
      this.inspectorCardEl.style.setProperty('--duck-accent', profile.accentHex);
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

    if (this.studioMode === 'runs') {
      this.syncRunAgentSummary(profile.id);
    } else if (
      this.lastInspectorManual !== selectedDuck.manualOverride ||
      this.lastInspectorGoal !== selectedDuck.goal
    ) {
      this.lastInspectorManual = selectedDuck.manualOverride;
      this.lastInspectorGoal = selectedDuck.goal;

      this.inspectorModeChipEl.textContent = selectedDuck.manualOverride ? 'Manual' : 'Auto';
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

    this.syncActivityLog(selectedDuck.activityLog);

    if (this.activeInspectorTab === 'overview') {
      const asset = getAsset(profile.assetUrl);
      this.inspectorCanvas.render(asset, selectedDuck);
    } else if (this.activeInspectorTab === 'brain') {
      this.syncAgentBrainTab(profile.id);
    } else if (this.activeInspectorTab === 'memory') {
      this.syncAgentMemoryTab(profile.id);
    } else if (this.activeInspectorTab === 'edit') {
      this.syncAgentEditTab(profile);
    }
  }

  private syncRunAgentSummary(agentId: string): void {
    const v = this.latestRunView;
    const ownedTasks = v ? v.tasks.filter((t) => t.owner === agentId) : [];
    const activeTid = v?.agentCurrentTask[agentId] ?? null;
    const agentTok = v ? (v.agentTokenTotals[agentId] ?? 0) : 0;
    const entriesCount = v ? v.brainEntries.filter((e) => e.agentId === agentId).length : 0;
    const sig = `${v?.summary.id ?? ''}:${agentId}:${activeTid ?? ''}:${ownedTasks.map((t) => t.status).join(',')}:${agentTok}:${entriesCount}:${v?.summary.has_llm_calls}`;
    if (sig === this.lastRunAgentSig) return;
    this.lastRunAgentSig = sig;

    this.runAgentBoxEl.textContent = '';
    if (!v) {
      this.runAgentBoxEl.append(createEl('p', 'studio-body-text', 'Loading run data…'));
      return;
    }

    const head = createEl('div', 'run-agent-summary-row');
    head.append(
      createEl('span', undefined, activeTid ? `Active: ${activeTid}` : `Assigned: ${ownedTasks.length} task(s)`),
      createEl('span', 'mono-badge', `${formatTokens(agentTok)} tok`)
    );
    this.runAgentBoxEl.append(head);

    for (const t of ownedTasks) {
      const row = createEl('div', 'run-agent-summary-row');
      row.append(
        createEl('span', 'studio-body-text', `${t.id}: ${t.description.slice(0, 70)}${t.description.length > 70 ? '…' : ''}`),
        createEl('span', `mono-badge ${t.status === 'approved' || t.status === 'committed' ? 'is-pass' : t.status === 'failed' ? 'is-fail' : ''}`, t.status)
      );
      this.runAgentBoxEl.append(row);
    }

    const brainBtn = createEl('button', 'tactile-btn', `View Thinking & Outputs (${entriesCount})`);
    brainBtn.type = 'button';
    brainBtn.addEventListener('click', () => this.setInspectorTab('brain'));
    this.runAgentBoxEl.append(brainBtn);

    if (entriesCount === 0 && !v.summary.has_llm_calls && agentTok > 0) {
      this.runAgentBoxEl.append(
        createEl('p', 'studio-body-text', 'Note: token count is from report.json; LLM trace logs were not captured on this run.')
      );
    }
  }

  private syncAgentBrainTab(agentId: string): void {
    const v = this.latestRunView;
    const entries = v ? v.brainEntries.filter((e) => e.agentId === agentId) : [];
    const sig = `${v?.summary.id ?? ''}:${agentId}:${this.brainFilter}:${entries.length}:${entries[entries.length - 1]?.id ?? ''}:${v?.summary.has_llm_calls}`;
    if (sig === this.lastBrainSig) return;
    this.lastBrainSig = sig;

    this.inspectorBrainPaneEl.textContent = '';

    const bar = createEl('div', 'filter-strip');
    for (const opt of [
      { id: 'all' as const, label: `All (${entries.length})` },
      { id: 'thinking' as const, label: 'Thinking' },
      { id: 'tools' as const, label: 'Tools' },
      { id: 'output' as const, label: 'Output' },
    ]) {
      const btn = createEl('button', `filter-chip ${this.brainFilter === opt.id ? 'is-active' : ''}`, opt.label);
      btn.type = 'button';
      btn.addEventListener('click', () => {
        this.brainFilter = opt.id;
        this.lastBrainSig = '';
        this.syncAgentBrainTab(agentId);
      });
      bar.append(btn);
    }

    const wideBtn = createEl('button', 'tactile-btn', 'Open Wide');
    wideBtn.type = 'button';
    wideBtn.style.marginLeft = 'auto';
    wideBtn.addEventListener('click', () => this.callbacks.onOpenAgentInRunPanel(agentId));
    bar.append(wideBtn);
    this.inspectorBrainPaneEl.append(bar);

    if (!v) {
      this.inspectorBrainPaneEl.append(
        createEl('p', 'studio-body-text', 'Switch to Runs mode and load a run to inspect thinking, tool calls, and LLM outputs.')
      );
      return;
    }

    const filtered = entries.filter((entry) => {
      if (this.brainFilter === 'thinking') {
        const th = entry.kind === 'worker_turn' ? entry.thinking : entry.reasoning;
        return Boolean(th.trim());
      }
      if (this.brainFilter === 'tools') {
        return entry.kind === 'worker_turn' && entry.toolCalls.length > 0;
      }
      if (this.brainFilter === 'output') {
        const out = entry.kind === 'worker_turn' ? entry.text : entry.content;
        return Boolean(out.trim());
      }
      return true;
    });

    if (filtered.length === 0) {
      const msg =
        entries.length === 0 && !v.summary.has_llm_calls
          ? 'No brain or worker trace logs were saved for this colleague (older runs logged summary tokens in report.json only).'
          : entries.length === 0
            ? 'No brain traces recorded for this colleague up to the current timeline position.'
            : `No ${this.brainFilter} entries recorded for this colleague.`;
      this.inspectorBrainPaneEl.append(createEl('p', 'studio-body-text', msg));
      return;
    }

    const rosterById = new Map(this.latestRoster.map((p) => [p.id, p]));
    for (const entry of filtered.slice(-40)) {
      this.inspectorBrainPaneEl.append(
        createBrainEntryCard(entry, {
          rosterById,
          expandThinking: this.brainFilter === 'thinking',
          onSelectAgent: (id) => this.callbacks.onSelectDuck(id),
          onLoadPrompt: this.callbacks.onLoadPrompt,
        })
      );
    }
  }

  private syncAgentMemoryTab(agentId: string): void {
    const m = this.latestMemory;
    const snap = m?.by_agent?.[agentId];
    const journalsSig = (m?.available_journals ?? []).map((j) => j.id).join(',');
    const sig = `${m?.path ?? ''}:${m?.replay_until ?? ''}:${journalsSig}:${agentId}:${snap?.recollections.length ?? 0}:${snap?.relationships.length ?? 0}`;
    if (sig === this.lastMemorySig) return;
    this.lastMemorySig = sig;

    this.inspectorMemoryPaneEl.textContent = '';
    if (!this.backendOnline) {
      this.inspectorMemoryPaneEl.append(createEl('p', 'studio-body-text', 'Connect to the backend server to inspect persistent colleague memory.'));
      return;
    }
    const rosterById = new Map(this.latestRoster.map((p) => [p.id, p]));
    if (m) {
      const bar = createEl('div', 'filter-strip');
      if (m.available_journals.length > 0) {
        const sel = createEl('select', 'studio-select');
        sel.setAttribute('aria-label', 'Memory journal');
        sel.style.flex = '1 1 auto';
        for (const j of m.available_journals) {
          const opt = createEl('option', undefined, j.id);
          opt.value = j.id;
          sel.append(opt);
        }
        const match = m.available_journals.find((j) => j.path === m.path || j.name === m.name);
        if (match) sel.value = match.id;
        sel.addEventListener('change', () => this.callbacks.onSelectMemoryJournal(sel.value));
        bar.append(sel);
      } else {
        bar.append(createEl('span', 'mono-badge', `Journal: ${m.name}`));
      }
      if (m.replay_until) {
        bar.append(createEl('span', 'mono-badge is-info', `≤ #${m.replay_until}`));
      }
      this.inspectorMemoryPaneEl.append(bar);
    }
    this.inspectorMemoryPaneEl.append(
      renderAgentMemorySection(agentId, snap, rosterById, (id) => this.callbacks.onSelectDuck(id))
    );
  }

  private syncAgentEditTab(profile: ColleagueProfile): void {
    const sig = `${profile.id}|${profile.name}|${profile.role}|${profile.model}|${profile.specialties.join(',')}|${(profile.personaPrompt ?? []).join('\n')}`;
    if (sig === this.lastEditProfileSig) return;
    this.lastEditProfileSig = sig;

    this.inspectorEditPaneEl.textContent = '';
    const card = createEl('div', 'studio-card');
    card.append(createEl('div', 'studio-card-title', `Edit ${profile.id} in config/agents.json`));

    const fName = createEl('div', 'form-field');
    const idName = `edit-name-${profile.id}`;
    const lblName = createEl('label', 'form-label', 'Name');
    lblName.htmlFor = idName;
    const inName = createEl('input', 'studio-input');
    inName.id = idName;
    inName.value = profile.name;
    fName.append(lblName, inName);

    const fRole = createEl('div', 'form-field');
    const idRole = `edit-role-${profile.id}`;
    const lblRole = createEl('label', 'form-label', 'Role');
    lblRole.htmlFor = idRole;
    const selRole = createEl('select', 'studio-select');
    selRole.id = idRole;
    for (const r of ['worker', 'team_lead', 'final_reviewer'] as const) {
      const opt = createEl('option', undefined, r);
      opt.value = r;
      selRole.append(opt);
    }
    selRole.value = profile.role;
    fRole.append(lblRole, selRole);

    const fModel = createEl('div', 'form-field');
    const idModel = `edit-model-${profile.id}`;
    const lblModel = createEl('label', 'form-label', 'Model');
    lblModel.htmlFor = idModel;
    const inModel = createEl('input', 'studio-input');
    inModel.id = idModel;
    inModel.value = profile.model;
    fModel.append(lblModel, inModel);

    const fSpec = createEl('div', 'form-field');
    const idSpec = `edit-spec-${profile.id}`;
    const lblSpec = createEl('label', 'form-label', 'Specialties (comma-separated)');
    lblSpec.htmlFor = idSpec;
    const inSpec = createEl('input', 'studio-input');
    inSpec.id = idSpec;
    inSpec.value = profile.specialties.join(', ');
    fSpec.append(lblSpec, inSpec);

    const fPrompt = createEl('div', 'form-field');
    const idPrompt = `edit-prompt-${profile.id}`;
    const lblPrompt = createEl('label', 'form-label', 'Persona Prompt (one line per sentence)');
    lblPrompt.htmlFor = idPrompt;
    const inPrompt = createEl('textarea', 'studio-textarea');
    inPrompt.id = idPrompt;
    inPrompt.rows = 5;
    inPrompt.value = (profile.personaPrompt && profile.personaPrompt.length > 0
      ? profile.personaPrompt
      : [profile.personaSummary]
    ).join('\n');
    fPrompt.append(lblPrompt, inPrompt);

    const feedbackEl = createEl('div', 'is-hidden-el');

    const actions = createEl('div', 'filter-strip');
    const saveBtn = createEl('button', 'tactile-btn is-active', 'Save');
    saveBtn.type = 'button';
    saveBtn.addEventListener('click', async () => {
      feedbackEl.className = 'is-hidden-el';
      const updated: ApiAgentProfile = {
        id: profile.id,
        name: inName.value.trim(),
        role: selRole.value as AgentRole,
        model: inModel.value.trim(),
        specialties: inSpec.value.split(',').map((s) => s.trim()).filter(Boolean),
        persona_prompt: inPrompt.value.split('\n').map((s) => s.trim()).filter(Boolean),
      };
      try {
        await this.callbacks.onSaveAgentProfile(updated);
        feedbackEl.className = 'success-banner';
        feedbackEl.textContent = 'Saved to config/agents.json!';
      } catch (err) {
        feedbackEl.className = 'error-banner';
        feedbackEl.textContent = err instanceof Error ? err.message : 'Save failed';
      }
    });

    const fullBtn = createEl('button', 'tactile-btn', 'Full Team Editor');
    fullBtn.type = 'button';
    fullBtn.addEventListener('click', () => this.callbacks.onOpenRosterModal());

    actions.append(saveBtn, fullBtn);
    card.append(fName, fRole, fModel, fSpec, fPrompt, feedbackEl, actions);
    this.inspectorEditPaneEl.append(card);
  }

  private syncActivityLog(log: string[]): void {
    const count = Math.min(MAX_ACTIVITY_ITEMS, log.length);
    let sig = `${count}|`;
    for (let i = 0; i < count; i++) {
      sig += `${log[i] ?? ''}\n`;
    }
    if (sig === this.lastActivitySignature) return;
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

  private readonly onWindowKeyDown = (e: KeyboardEvent): void => {
    if (e.key !== 'Escape') return;
    if (document.querySelector('.studio-modal-backdrop.is-open')) return;
    const target = e.target as HTMLElement | null;
    if (
      target &&
      (target.tagName === 'INPUT' ||
        target.tagName === 'TEXTAREA' ||
        target.tagName === 'SELECT' ||
        target.isContentEditable)
    ) {
      return;
    }
    if (this.currentSelectedId !== null) {
      this.callbacks.onSelectDuck(null);
    }
  };
}
