import { COLLEAGUE_ROSTER } from '../data/roster';
import type { CameraViewState } from '../engine/cameraViewport';
import type {
  ApiAgentProfile,
  DerivedRunView,
  MemoryResponse,
  RunPlaybackState,
} from '../types/backend';
import type {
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
  type InspectorBrainFilter,
  renderAgentBrainTab,
  renderAgentEditTab,
  renderAgentMemoryTab,
  renderRunAgentSummary,
} from './colleagueInspector';
import { brainTraceSignature } from './brainRenderer';
import { el, isEditableEventTarget, isNearScrollEnd, resolveStatusDotClass } from './dom';
import { DuckInspectorCanvas } from './inspectorCanvas';
import { createPixelDuckEmblem, createPixelIcon } from './pixelIcons';

export type InspectorTab = 'overview' | 'brain' | 'memory' | 'edit';

export interface HudCallbacks {
  onModeChange: (mode: StudioMode) => void;
  onOpenRunsModal: () => void;
  onOpenLaunchModal: () => void;
  onOpenSystemMonitor: () => void;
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
  lastName: string;
  lastAccent: string;
  lastTitle: string;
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
  private readonly systemBtn: HTMLButtonElement;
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
  private readonly inspectorScrollEl: HTMLDivElement;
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
  private brainFilter: InspectorBrainFilter = 'all';
  private latestRunView: DerivedRunView | null = null;
  private latestPlayback: RunPlaybackState | null = null;
  private latestMemory: MemoryResponse | null = null;
  private latestRoster: ColleagueProfile[] = COLLEAGUE_ROSTER;
  private lastBrainSig = '';
  private lastBrainContext = '';
  private lastBrainView: DerivedRunView | null = null;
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

    const root = el('div', 'studio-root');
    this.rootEl = root;

    // 1. Full-Bleed Canvas
    this.officeCanvas = el('canvas');
    this.officeCanvas.id = 'office-canvas';
    root.append(this.officeCanvas);

    // 2. Floating HUD Layer
    const hudLayer = el('div', 'hud-layer');
    this.hudLayerEl = hudLayer;

    // ── Top-Left: Studio Brand Nameplate + Mode Switcher + Scenario/Run Controls ──
    const topLeft = el('div', 'hud-top-left');

    const brandPlaque = el('div', 'hud-tray brand-plaque');
    const title = el('h1', 'brand-title', 'Duck Studio');

    const modeSwitch = el('div', 'mode-switch');
    modeSwitch.setAttribute('role', 'group');
    modeSwitch.setAttribute('aria-label', 'Studio mode');
    for (const opt of [
      { id: 'sandbox' as const, label: 'Sandbox' },
      { id: 'runs' as const, label: 'Runs' },
    ]) {
      const mBtn = el('button', `mode-switch-btn ${opt.id === 'sandbox' ? 'is-active' : ''}`, opt.label);
      mBtn.type = 'button';
      mBtn.dataset.mode = opt.id;
      mBtn.addEventListener('click', () => this.callbacks.onModeChange(opt.id));
      this.modeBtns.set(opt.id, mBtn);
      modeSwitch.append(mBtn);
    }

    const experimentsLink = el('a', 'mode-switch-btn experiments-studio-link', 'Experiments');
    experimentsLink.href = '/experiments';
    modeSwitch.append(experimentsLink);
    brandPlaque.append(createPixelDuckEmblem(), title, modeSwitch);

    const scenarioTray = el('div', 'hud-tray scenario-tray');
    this.scenarioTrayEl = scenarioTray;
    scenarioTray.setAttribute('role', 'group');
    scenarioTray.setAttribute('aria-label', 'Studio scenarios');
    for (const opt of SCENARIO_OPTIONS) {
      const btn = el('button', 'tactile-btn scenario-btn', opt.label);
      btn.type = 'button';
      btn.dataset.scenario = opt.id;
      btn.addEventListener('click', () => this.callbacks.onScenarioChange(opt.id));
      this.scenarioBtns.set(opt.id, btn);
      scenarioTray.append(btn);
    }

    const runsBarTray = el('div', 'hud-tray runs-bar-tray is-hidden-el');
    this.runsBarTrayEl = runsBarTray;
    this.runPickerBtn = el('button', 'tactile-btn run-picker-btn');
    this.runPickerBtn.type = 'button';
    this.runPickerBtn.dataset.control = 'pick-run';
    this.runPickerDotEl = el('span', 'status-dot');
    this.runPickerLabelEl = el('span', 'run-picker-label', 'Select Run…');
    this.runPickerBtn.append(this.runPickerDotEl, this.runPickerLabelEl);
    this.runPickerBtn.addEventListener('click', () => this.callbacks.onOpenRunsModal());

    this.feedToggleBtn = el('button', 'tactile-btn', 'Inspector');
    this.feedToggleBtn.type = 'button';
    this.feedToggleBtn.dataset.control = 'run-panel';
    this.feedToggleBtn.addEventListener('click', () => this.callbacks.onToggleRunPanel());

    const launchBtn = el('button', 'tactile-btn', '+ Run');
    launchBtn.type = 'button';
    launchBtn.dataset.control = 'new-run';
    launchBtn.addEventListener('click', () => this.callbacks.onOpenLaunchModal());

    runsBarTray.append(this.runPickerBtn, this.feedToggleBtn, launchBtn);

    const teamTray = el('div', 'hud-tray controls-tray');
    this.teamBtn = el('button', 'tactile-btn is-hidden-el', 'Team');
    this.teamBtn.type = 'button';
    this.teamBtn.dataset.control = 'team-editor';
    this.teamBtn.title = 'Edit config/agents.json roster';
    this.teamBtn.addEventListener('click', () => this.callbacks.onOpenRosterModal());

    this.systemBtn = el('button', 'tactile-btn is-hidden-el', 'System');
    this.systemBtn.type = 'button';
    this.systemBtn.title = 'Open System Monitor';
    this.systemBtn.setAttribute('aria-haspopup', 'dialog');
    this.systemBtn.addEventListener('click', this.callbacks.onOpenSystemMonitor);

    this.offlineBtn = el('button', 'tactile-btn offline-pill-btn', 'Backend Offline');
    this.offlineBtn.type = 'button';
    this.offlineBtn.title = 'Click to retry connecting to house.web API';
    this.offlineBtn.addEventListener('click', () => this.callbacks.onRetryBackend());

    teamTray.append(this.teamBtn, this.systemBtn, this.offlineBtn);

    topLeft.append(brandPlaque, scenarioTray, runsBarTray, teamTray);

    // ── Top-Right: Isometric Angle, Zoom & Playback Controls ──────────────
    const topRight = el('div', 'hud-top-right');

    const cameraTray = el('div', 'hud-tray controls-tray');
    cameraTray.setAttribute('role', 'group');
    cameraTray.setAttribute('aria-label', 'Camera angle and zoom');
    for (const opt of CAMERA_OPTIONS) {
      const btn = el('button', 'tactile-btn cam-btn', opt.label);
      btn.type = 'button';
      btn.dataset.camera = opt.id;
      btn.title = `Snap camera to Iso ${opt.label}`;
      btn.addEventListener('click', () => this.callbacks.onCameraChange(opt.id));
      this.cameraBtns.set(opt.id, btn);
      cameraTray.append(btn);
    }

    cameraTray.append(el('span', 'tray-sep'));

    const zoomOutBtn = el('button', 'tactile-btn zoom-step-btn', '−');
    zoomOutBtn.type = 'button';
    zoomOutBtn.dataset.control = 'zoom-out';
    zoomOutBtn.title = 'Zoom out (-)';
    zoomOutBtn.setAttribute('aria-label', 'Zoom out');
    zoomOutBtn.addEventListener('click', () => this.callbacks.onZoomStep(-1));

    this.zoomReadoutBtn = el('button', 'tactile-btn zoom-readout-btn', '100%');
    this.zoomReadoutBtn.type = 'button';
    this.zoomReadoutBtn.dataset.control = 'zoom-reset';
    this.zoomReadoutBtn.title = 'Click to reset zoom & pan (0)';
    this.zoomReadoutBtn.addEventListener('click', () => this.callbacks.onResetView());

    const zoomInBtn = el('button', 'tactile-btn zoom-step-btn', '+');
    zoomInBtn.type = 'button';
    zoomInBtn.dataset.control = 'zoom-in';
    zoomInBtn.title = 'Zoom in (+)';
    zoomInBtn.setAttribute('aria-label', 'Zoom in');
    zoomInBtn.addEventListener('click', () => this.callbacks.onZoomStep(1));

    this.zoomFitBtn = el('button', 'tactile-btn zoom-fit-btn', 'Fit');
    this.zoomFitBtn.type = 'button';
    this.zoomFitBtn.dataset.control = 'fit-view';
    this.zoomFitBtn.title = 'Fit whole studio (0)';
    this.zoomFitBtn.addEventListener('click', () => this.callbacks.onResetView());

    cameraTray.append(zoomOutBtn, this.zoomReadoutBtn, zoomInBtn, this.zoomFitBtn);

    const timeTray = el('div', 'hud-tray controls-tray');
    timeTray.setAttribute('role', 'group');
    timeTray.setAttribute('aria-label', 'Simulation playback');

    this.pauseBtn = el('button', 'tactile-btn playback-btn');
    this.pauseBtn.type = 'button';
    this.pauseBtn.dataset.control = 'pause';
    this.pauseBtn.setAttribute('aria-pressed', 'false');
    this.pauseIconSlot = el('span');
    this.pauseIconSlot.style.display = 'inline-flex';
    this.pauseIconSlot.append(createPixelIcon('pause'));
    this.pauseLabelEl = el('span', undefined, 'Pause');
    this.pauseBtn.append(this.pauseIconSlot, this.pauseLabelEl);
    this.pauseBtn.addEventListener('click', () => this.callbacks.onTogglePause());

    this.speedBtn = el('button', 'tactile-btn speed-btn', '1×');
    this.speedBtn.type = 'button';
    this.speedBtn.dataset.control = 'speed';
    this.speedBtn.title = 'Cycle simulation speed';
    this.speedBtn.addEventListener('click', () => this.callbacks.onCycleSpeed());

    this.muteBtn = el('button', 'tactile-btn mute-btn');
    this.muteBtn.type = 'button';
    this.muteBtn.dataset.control = 'mute';
    this.muteBtn.setAttribute('aria-pressed', 'false');
    this.muteBtn.setAttribute('aria-label', 'Mute sound effects');
    this.muteBtn.title = 'Mute sound (M)';
    this.muteIconSlot = el('span');
    this.muteIconSlot.style.display = 'inline-flex';
    this.muteIconSlot.append(createPixelIcon('sound-on'));
    this.muteBtn.append(this.muteIconSlot);
    this.muteBtn.addEventListener('click', () => this.callbacks.onToggleMute());

    timeTray.append(this.pauseBtn, this.speedBtn, this.muteBtn);
    topRight.append(cameraTray, timeTray);

    // ── Paused / Status Stamp + Quiet Navigation Hint + Floor Swatch Picker ──
    this.pausedBannerEl = el('button', 'paused-banner');
    this.pausedBannerEl.type = 'button';
    this.pausedBannerEl.setAttribute('aria-live', 'polite');
    this.pausedBannerDotEl = el('span', 'paused-dot');
    this.pausedBannerLabelEl = el('span', undefined, 'Paused');
    this.pausedBannerEl.append(this.pausedBannerDotEl, this.pausedBannerLabelEl);
    this.pausedBannerEl.addEventListener('click', () => {
      if (this.studioMode === 'runs' && this.pausedBannerEl.classList.contains('is-clickable')) {
        this.callbacks.onOpenConsoleError();
      }
    });

    this.navHintEl = el('div', 'nav-hint', 'Drag to pan · Scroll to zoom · Click a duck');

    const floorTray = el('div', 'hud-tray floor-tray');
    floorTray.setAttribute('role', 'group');
    floorTray.setAttribute('aria-label', 'Studio floor material');
    floorTray.append(el('span', 'floor-label', 'Floor'));
    for (const opt of FLOOR_OPTIONS) {
      const btn = el('button', 'tactile-btn floor-swatch-btn');
      btn.type = 'button';
      btn.dataset.floor = opt.id;
      btn.title = `Floor: ${opt.label}`;
      btn.setAttribute('aria-label', `Floor: ${opt.label}`);
      const chip = el('span', 'floor-swatch-chip');
      chip.style.background = opt.swatchHex;
      btn.append(chip);
      btn.addEventListener('click', () => this.callbacks.onFloorChange(opt.id));
      this.floorBtns.set(opt.id, btn);
      floorTray.append(btn);
    }

    // ── Bottom-Center Floating Colleague Dock ─────────────────────────────
    this.rosterDockEl = el('nav', 'hud-tray roster-dock');
    this.rosterDockEl.setAttribute('aria-label', 'Colleague roster');
    for (const profile of COLLEAGUE_ROSTER) {
      this.createRosterPill(profile);
    }

    // ── Floating Illustrated Colleague ID Card ────────────────────────────
    this.drawerBackdropEl = el('div', 'drawer-backdrop');
    this.drawerBackdropEl.setAttribute('aria-hidden', 'true');
    this.drawerBackdropEl.addEventListener('click', () => this.callbacks.onSelectDuck(null));

    this.inspectorCardEl = el('aside', 'inspector-card');
    this.inspectorCardEl.setAttribute('aria-label', 'Colleague Card');
    this.inspectorCardEl.setAttribute('aria-hidden', 'true');

    const drawerHandle = el('div', 'drawer-handle');
    drawerHandle.setAttribute('aria-hidden', 'true');

    const header = el('div', 'inspector-header');
    const eyebrow = el('div', 'inspector-eyebrow');
    eyebrow.append(
      el('span', 'inspector-eyebrow-swatch'),
      el('span', undefined, 'Colleague Card')
    );

    const headerActions = el('div', 'inspector-header-actions');
    this.inspectorFollowBtn = el('button', 'tactile-btn follow-btn');
    this.inspectorFollowBtn.type = 'button';
    this.inspectorFollowBtn.dataset.control = 'follow';
    this.inspectorFollowBtn.title = 'Follow this colleague with the camera (F)';
    this.inspectorFollowLabelEl = el('span', undefined, 'Follow');
    this.inspectorFollowBtn.append(createPixelIcon('follow'), this.inspectorFollowLabelEl);
    this.inspectorFollowBtn.addEventListener('click', () => {
      if (this.currentSelectedId) {
        this.callbacks.onToggleFollow(this.currentSelectedId);
      }
    });

    const closeBtn = el('button', 'tactile-btn inspector-close', '×');
    closeBtn.type = 'button';
    closeBtn.setAttribute('aria-label', 'Close colleague card');
    closeBtn.addEventListener('click', () => this.callbacks.onSelectDuck(null));

    headerActions.append(this.inspectorFollowBtn, closeBtn);
    header.append(eyebrow, headerActions);

    this.inspectorTabsEl = el('div', 'inspector-tabs');
    for (const tab of [
      { id: 'overview' as const, label: 'Overview' },
      { id: 'brain' as const, label: 'Brain' },
      { id: 'memory' as const, label: 'Memory' },
      { id: 'edit' as const, label: 'Edit' },
    ]) {
      const tBtn = el('button', `inspector-tab-btn ${tab.id === 'overview' ? 'is-active' : ''}`, tab.label);
      tBtn.type = 'button';
      tBtn.dataset.inspectorTab = tab.id;
      tBtn.addEventListener('click', () => this.setInspectorTab(tab.id));
      this.inspectorTabBtns.set(tab.id, tBtn);
      this.inspectorTabsEl.append(tBtn);
    }

    const scrollBody = this.inspectorScrollEl = el('div', 'inspector-scroll');
    this.inspectorOverviewPaneEl = el('div', 'inspector-tab-pane');
    this.inspectorBrainPaneEl = el('div', 'inspector-tab-pane is-hidden-el');
    this.inspectorMemoryPaneEl = el('div', 'inspector-tab-pane is-hidden-el');
    this.inspectorEditPaneEl = el('div', 'inspector-tab-pane is-hidden-el');

    // Live 1.0x Polaroid Portrait
    const previewWrap = el('div', 'inspector-preview-wrap');
    const previewFrame = el('div', 'inspector-preview-frame');
    const previewCanvasEl = el('canvas', 'inspector-canvas');
    previewCanvasEl.width = 256;
    previewCanvasEl.height = 144;
    this.inspectorCanvas = new DuckInspectorCanvas(previewCanvasEl, {
      onSpinTick: () => this.callbacks.onInspectorSpinTick?.(),
      onResetView: () => this.callbacks.onInspectorResetView?.(),
    });

    this.inspectorActionChipEl = el('span', 'inspector-action-chip', 'idle');
    const dragHint = el('span', 'inspector-drag-hint', 'Drag to spin');
    previewFrame.append(previewCanvasEl, this.inspectorActionChipEl, dragHint);
    previewWrap.append(previewFrame);

    // Identity
    const identity = el('div', 'inspector-identity');
    this.inspectorNameEl = el('h2', 'inspector-name');

    const pillsRow = el('div', 'inspector-pills');
    this.inspectorRoleEl = el('span', 'meta-pill role-pill');
    this.inspectorModelEl = el('span', 'meta-pill model-pill');
    pillsRow.append(this.inspectorRoleEl, this.inspectorModelEl);

    const accessoryRow = el('div', 'inspector-accessory');
    accessoryRow.append(el('span', 'inspector-accessory-label', 'Gear'));
    this.inspectorAccessoryEl = el('span', 'inspector-accessory-val');
    accessoryRow.append(this.inspectorAccessoryEl);

    this.inspectorStatusEl = el('div', 'inspector-status-line');
    this.inspectorPersonaEl = el('p', 'inspector-persona');

    identity.append(
      this.inspectorNameEl,
      pillsRow,
      accessoryRow,
      this.inspectorStatusEl,
      this.inspectorPersonaEl
    );

    // Active Run Task & Tokens (visible in Runs mode)
    this.runAgentBoxEl = el('div', 'run-agent-summary-box is-hidden-el');

    // Quick Commands (visible in Sandbox mode)
    const cmdSection = el('section', 'inspector-section');
    this.cmdSectionEl = cmdSection;
    const cmdHead = el('div', 'inspector-section-head');
    cmdHead.append(el('h3', 'inspector-section-title', 'Send To'));
    this.inspectorModeChipEl = el('span', 'mode-chip', 'Auto');
    cmdHead.append(this.inspectorModeChipEl);

    const cmdGrid = el('div', 'command-grid');
    for (const opt of COMMAND_OPTIONS) {
      const btn = el('button', 'cmd-btn', opt.label);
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
    const activitySection = el('section', 'inspector-section');
    const activityHead = el('div', 'inspector-section-head');
    activityHead.append(el('h3', 'inspector-section-title', 'Studio Notes'));

    const activityList = el('ul', 'activity-list');
    for (let i = 0; i < MAX_ACTIVITY_ITEMS; i++) {
      const li = el('li', 'activity-item is-empty');
      const bullet = el('span', 'activity-bullet');
      bullet.setAttribute('aria-hidden', 'true');
      const timeEl = el('span', 'activity-time');
      const textEl = el('span', 'activity-text');
      li.append(bullet, timeEl, textEl);
      activityList.append(li);
      this.activityRows.push({ li, timeEl, textEl });
    }
    this.activityEmptyEl = el('p', 'activity-empty-msg', 'No recent notes yet.');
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
    this.loadingOverlayEl = el('div', 'loading-overlay');
    this.loadingOverlayEl.setAttribute('role', 'status');
    this.loadingOverlayEl.setAttribute('aria-live', 'polite');

    const loadingCard = el('div', 'loading-card');
    const loadingTitleRow = el('div', 'loading-title-row');
    loadingTitleRow.append(
      createPixelDuckEmblem(),
      el('h2', 'loading-title', 'Duck Studio')
    );

    const loadingSub = el('p', 'loading-sub', 'Setting up the sunlit voxel studio…');
    const loadingTrack = el('div', 'loading-track');
    this.loadingFillEl = el('div', 'loading-bar-fill');
    loadingTrack.append(this.loadingFillEl);

    const loadingMeta = el('div', 'loading-meta');
    this.loadingCountEl = el('span', undefined, '0 / 0 assets');
    this.loadingPctEl = el('span', undefined, '0%');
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
    this.systemBtn.classList.toggle('is-hidden-el', !online);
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
      this.runPickerDotEl.className = resolveStatusDotClass({
        isLive: Boolean(playback?.mode === 'live' && playback.connected),
        success: view.summary.success,
      });
    } else {
      this.runPickerLabelEl.textContent = 'Select Run…';
      this.runPickerDotEl.className = 'status-dot';
    }
  }

  public setInspectorTab(tab: InspectorTab): void {
    if (this.activeInspectorTab !== tab) this.lastBrainContext = '';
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
    const title = `${profile.name} — ${profile.roleLabel}`;
    const btn = el('button', 'roster-pill');
    btn.type = 'button';
    btn.dataset.duckId = profile.id;
    btn.title = title;

    const swatch = el('span', 'roster-swatch');
    swatch.style.background = profile.accentHex;

    const nameEl = el('span', 'roster-name', profile.shortName);
    const badgeEl = el('span', 'roster-badge', 'idle');
    badgeEl.dataset.tone = 'idle';

    btn.append(swatch, nameEl, badgeEl);
    btn.addEventListener('click', () => this.callbacks.onSelectDuck(profile.id, true));
    this.rosterDockEl.append(btn);

    const handle: RosterPillHandle = {
      btn,
      swatchEl: swatch,
      nameEl,
      badgeEl,
      lastName: profile.shortName,
      lastAccent: profile.accentHex,
      lastTitle: title,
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
        if (handle.lastName !== duck.profile.shortName) {
          handle.lastName = duck.profile.shortName;
          handle.nameEl.textContent = duck.profile.shortName;
        }
        if (handle.lastAccent !== duck.profile.accentHex) {
          handle.lastAccent = duck.profile.accentHex;
          handle.swatchEl.style.background = duck.profile.accentHex;
        }
        const title = `${duck.profile.name} — ${duck.profile.roleLabel}`;
        if (handle.lastTitle !== title) {
          handle.lastTitle = title;
          handle.btn.title = title;
        }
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

    if (!selectedDuck) {
      this.lastBrainContext = '';
      return;
    }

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
    renderRunAgentSummary(this.runAgentBoxEl, v, agentId, () => this.setInspectorTab('brain'));
  }

  private syncAgentBrainTab(agentId: string): void {
    const v = this.latestRunView;
    const context = `${v?.summary.id ?? ''}:${agentId}`;
    const opened = context !== this.lastBrainContext;
    if (!opened && v === this.lastBrainView && this.lastBrainSig) return;
    this.lastBrainView = v;

    const entries = v ? v.brainEntries.filter((e) => e.agentId === agentId) : [];
    const sig = `${context}:${this.brainFilter}:${v?.summary.has_llm_calls}:${brainTraceSignature(entries)}`;
    if (!opened && sig === this.lastBrainSig) return;
    this.lastBrainContext = context;
    this.lastBrainSig = sig;

    const scrollTop = this.inspectorScrollEl.scrollTop;
    const followLatest = opened || isNearScrollEnd(this.inspectorScrollEl);
    renderAgentBrainTab(
      this.inspectorBrainPaneEl,
      v,
      agentId,
      this.brainFilter,
      this.latestRoster,
      {
        onFilterChange: (nextFilter) => {
          this.brainFilter = nextFilter;
          this.lastBrainSig = '';
          this.syncAgentBrainTab(agentId);
        },
        onOpenWide: () => this.callbacks.onOpenAgentInRunPanel(agentId),
        onSelectAgent: (id) => this.callbacks.onSelectDuck(id),
        onLoadPrompt: this.callbacks.onLoadPrompt,
      }
    );
    this.inspectorScrollEl.scrollTop = followLatest ? this.inspectorScrollEl.scrollHeight : scrollTop;
  }

  private syncAgentMemoryTab(agentId: string): void {
    const m = this.latestMemory;
    const snap = m?.by_agent?.[agentId];
    const journalsSig = (m?.available_journals ?? []).map((j) => j.id).join(',');
    const sig = `${m?.path ?? ''}:${m?.replay_until ?? ''}:${journalsSig}:${agentId}:${snap?.recollections.length ?? 0}:${snap?.relationships.length ?? 0}`;
    if (sig === this.lastMemorySig) return;
    this.lastMemorySig = sig;

    renderAgentMemoryTab(
      this.inspectorMemoryPaneEl,
      this.backendOnline,
      m,
      agentId,
      this.latestRoster,
      {
        onSelectJournal: (journal) => this.callbacks.onSelectMemoryJournal(journal),
        onSelectAgent: (id) => this.callbacks.onSelectDuck(id),
      }
    );
  }

  private syncAgentEditTab(profile: ColleagueProfile): void {
    const sig = `${profile.id}|${profile.name}|${profile.role}|${profile.model}|${profile.specialties.join(',')}|${(profile.personaPrompt ?? []).join('\n')}`;
    if (sig === this.lastEditProfileSig) return;
    this.lastEditProfileSig = sig;

    renderAgentEditTab(this.inspectorEditPaneEl, profile, {
      onSaveAgentProfile: this.callbacks.onSaveAgentProfile,
      onOpenRosterModal: this.callbacks.onOpenRosterModal,
    });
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
    if (isEditableEventTarget(e.target)) return;
    if (this.currentSelectedId !== null) {
      this.callbacks.onSelectDuck(null);
    }
  };
}
