import { COLLEAGUE_ROSTER } from '../data/roster';
import type { CameraViewState } from '../engine/cameraViewport';
import type {
  CameraPreset,
  ColleagueProfile,
  DuckCommand,
  DuckEntity,
  FloorStyle,
  LoadedVoxelAsset,
  ScenarioPreset,
  SceneSnapshot,
} from '../types/studio';
import { DuckInspectorCanvas } from './inspectorCanvas';

export interface HudCallbacks {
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
  { id: 'sandbox', label: 'Sandbox' },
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

  private readonly officeCanvas: HTMLCanvasElement;
  private readonly pausedBannerEl: HTMLDivElement;
  private readonly navHintEl: HTMLDivElement;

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
  private readonly inspectorModeChipEl: HTMLSpanElement;
  private readonly commandBtns = new Map<DuckCommand, HTMLButtonElement>();
  private readonly activityRows: ActivityRowHandle[] = [];
  private readonly activityEmptyEl: HTMLParagraphElement;

  private readonly loadingOverlayEl: HTMLDivElement;
  private readonly loadingFillEl: HTMLDivElement;
  private readonly loadingCountEl: HTMLSpanElement;
  private readonly loadingPctEl: HTMLSpanElement;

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

    // 1. Full-Bleed Canvas
    this.officeCanvas = createEl('canvas');
    this.officeCanvas.id = 'office-canvas';
    root.append(this.officeCanvas);

    // 2. Floating HUD Layer
    const hudLayer = createEl('div', 'hud-layer');

    // ── Top-Left: Studio Brand Nameplate + Scenario Switcher ──────────────
    const topLeft = createEl('div', 'hud-top-left');

    const brandPlaque = createEl('div', 'hud-tray brand-plaque');
    const title = createEl('h1', 'brand-title', 'Duck House');
    const tag = createEl('span', 'brand-tag', 'Sandbox');
    brandPlaque.append(createPixelDuckEmblem(), title, tag);

    const scenarioTray = createEl('div', 'hud-tray scenario-tray');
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

    topLeft.append(brandPlaque, scenarioTray);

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

    // ── Paused Stamp + Quiet Navigation Hint + Floor Swatch Picker ────────
    this.pausedBannerEl = createEl('div', 'paused-banner');
    this.pausedBannerEl.setAttribute('aria-live', 'polite');
    this.pausedBannerEl.append(createEl('span', 'paused-dot'), createEl('span', undefined, 'Paused'));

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

    const scrollBody = createEl('div', 'inspector-scroll');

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

    // Quick Commands
    const cmdSection = createEl('section', 'inspector-section');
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

    scrollBody.append(previewWrap, identity, cmdSection, activitySection);
    this.inspectorCardEl.append(drawerHandle, header, scrollBody);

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

    if (this.lastPaused !== snapshot.paused) {
      this.lastPaused = snapshot.paused;
      this.pauseBtn.classList.toggle('is-paused', snapshot.paused);
      this.pauseBtn.setAttribute('aria-pressed', String(snapshot.paused));
      this.pauseIconSlot.replaceChildren(createPixelIcon(snapshot.paused ? 'play' : 'pause'));
      this.pauseLabelEl.textContent = snapshot.paused ? 'Play' : 'Pause';
      this.pausedBannerEl.classList.toggle('is-visible', snapshot.paused);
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
    if (this.lastInspectedProfileId !== profile.id) {
      this.lastInspectedProfileId = profile.id;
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

    if (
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

    const asset = getAsset(profile.assetUrl);
    this.inspectorCanvas.render(asset, selectedDuck);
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
    const target = e.target as HTMLElement | null;
    if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA')) return;
    if (this.currentSelectedId !== null) {
      this.callbacks.onSelectDuck(null);
    }
  };
}
