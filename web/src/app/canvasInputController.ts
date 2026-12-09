import type { StudioAudio } from '../audio/studioAudio';
import type { CameraViewport } from '../engine/cameraViewport';
import type { SceneCompositor } from '../engine/sceneCompositor';
import type { SandboxSimulation } from '../sim/sandboxSim';

const DRAG_THRESHOLD_PX = 5;

export interface CanvasInputDeps {
  canvas: HTMLCanvasElement;
  isReady: () => boolean;
  getCompositor: () => SceneCompositor | null;
  camera: CameraViewport;
  sim: SandboxSimulation;
  audio: StudioAudio;
  onNavHintDismissed: () => void;
  onSelectDuck: (duckId: string | null) => void;
  onFollowDuck: (duckId: string) => void;
  onResetView: () => void;
}

export class CanvasInputController {
  private readonly deps: CanvasInputDeps;
  private readonly activePointers = new Map<number, { x: number; y: number }>();

  private primaryPointerId: number | null = null;
  private downX = 0;
  private downY = 0;
  private prevX = 0;
  private prevY = 0;
  private isDragging = false;
  private suppressNextClick = false;
  private pinchPrevDist = 0;
  private pinchPrevMidX = 0;
  private pinchPrevMidY = 0;
  private pointerOnCanvas = false;
  private lastPointerX = 0;
  private lastPointerY = 0;

  constructor(deps: CanvasInputDeps) {
    this.deps = deps;
  }

  attach(): void {
    const { canvas } = this.deps;
    canvas.addEventListener('pointerdown', this.onPointerDown);
    canvas.addEventListener('pointermove', this.onPointerMove);
    canvas.addEventListener('pointerup', this.endPointer);
    canvas.addEventListener('pointercancel', this.endPointer);
    canvas.addEventListener('pointerleave', this.onPointerLeave);
    canvas.addEventListener('click', this.onClick);
    canvas.addEventListener('dblclick', this.onDblClick);
    canvas.addEventListener('wheel', this.onWheel, { passive: false });
  }

  dispose(): void {
    const { canvas } = this.deps;
    canvas.removeEventListener('pointerdown', this.onPointerDown);
    canvas.removeEventListener('pointermove', this.onPointerMove);
    canvas.removeEventListener('pointerup', this.endPointer);
    canvas.removeEventListener('pointercancel', this.endPointer);
    canvas.removeEventListener('pointerleave', this.onPointerLeave);
    canvas.removeEventListener('click', this.onClick);
    canvas.removeEventListener('dblclick', this.onDblClick);
    canvas.removeEventListener('wheel', this.onWheel);
    this.activePointers.clear();
  }

  isDraggingActive(): boolean {
    return this.isDragging;
  }

  refreshHover(): void {
    const compositor = this.deps.getCompositor();
    if (!this.deps.isReady() || !compositor || !this.pointerOnCanvas || this.isDragging) {
      return;
    }
    const hit = compositor.hitTest(this.lastPointerX, this.lastPointerY);
    if (hit.kind === 'duck' && hit.id) {
      this.deps.sim.setHoveredDuck(hit.id);
      this.deps.canvas.classList.add('is-hover-duck');
      this.deps.audio.playHoverDuck(hit.id);
    } else {
      this.deps.sim.setHoveredDuck(null);
      this.deps.canvas.classList.remove('is-hover-duck');
    }
  }

  private readonly onPointerDown = (e: PointerEvent): void => {
    if (e.button !== 0 && e.pointerType === 'mouse') return;
    this.deps.canvas.setPointerCapture(e.pointerId);
    this.activePointers.set(e.pointerId, { x: e.clientX, y: e.clientY });

    if (this.activePointers.size === 1) {
      this.primaryPointerId = e.pointerId;
      this.downX = e.clientX;
      this.downY = e.clientY;
      this.prevX = e.clientX;
      this.prevY = e.clientY;
      this.isDragging = false;
    } else if (this.activePointers.size === 2) {
      this.isDragging = true;
      this.suppressNextClick = true;
      const pts = Array.from(this.activePointers.values());
      this.pinchPrevDist = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y);
      this.pinchPrevMidX = (pts[0].x + pts[1].x) * 0.5;
      this.pinchPrevMidY = (pts[0].y + pts[1].y) * 0.5;
      this.deps.onNavHintDismissed();
    }
  };

  private readonly onPointerMove = (e: PointerEvent): void => {
    const { canvas, camera, sim } = this.deps;
    this.pointerOnCanvas = true;
    this.lastPointerX = e.clientX;
    this.lastPointerY = e.clientY;

    if (this.activePointers.has(e.pointerId)) {
      this.activePointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    }

    if (this.activePointers.size === 2) {
      const pts = Array.from(this.activePointers.values());
      const dist = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y);
      const midX = (pts[0].x + pts[1].x) * 0.5;
      const midY = (pts[0].y + pts[1].y) * 0.5;

      if (this.pinchPrevDist > 12 && dist > 12) {
        const factor = dist / this.pinchPrevDist;
        camera.zoomAtClient(factor, midX, midY, canvas.getBoundingClientRect(), true);
      }
      camera.panByScreenDelta(midX - this.pinchPrevMidX, midY - this.pinchPrevMidY);
      this.pinchPrevDist = dist;
      this.pinchPrevMidX = midX;
      this.pinchPrevMidY = midY;
      return;
    }

    if (this.primaryPointerId === e.pointerId && this.activePointers.size === 1) {
      const totalMove = Math.hypot(e.clientX - this.downX, e.clientY - this.downY);
      if (!this.isDragging && totalMove >= DRAG_THRESHOLD_PX) {
        this.isDragging = true;
        this.suppressNextClick = true;
        canvas.classList.add('is-dragging');
        canvas.classList.remove('is-hover-duck');
        sim.setHoveredDuck(null);
        this.deps.onNavHintDismissed();
      }
      if (this.isDragging) {
        camera.panByScreenDelta(e.clientX - this.prevX, e.clientY - this.prevY);
        this.prevX = e.clientX;
        this.prevY = e.clientY;
        return;
      }
    }

    this.refreshHover();
  };

  private readonly endPointer = (e: PointerEvent): void => {
    this.activePointers.delete(e.pointerId);
    if (e.pointerId === this.primaryPointerId) {
      this.primaryPointerId = null;
      this.isDragging = false;
      this.deps.canvas.classList.remove('is-dragging');
    }
    if (this.activePointers.size === 1) {
      const [remainingId, pos] = Array.from(this.activePointers.entries())[0];
      this.primaryPointerId = remainingId;
      this.prevX = pos.x;
      this.prevY = pos.y;
      this.pinchPrevDist = 0;
    } else if (this.activePointers.size === 0) {
      this.pinchPrevDist = 0;
    }
  };

  private readonly onPointerLeave = (): void => {
    this.pointerOnCanvas = false;
    this.deps.sim.setHoveredDuck(null);
    this.deps.canvas.classList.remove('is-hover-duck');
  };

  private readonly onClick = (e: MouseEvent): void => {
    if (this.suppressNextClick) {
      this.suppressNextClick = false;
      return;
    }
    const compositor = this.deps.getCompositor();
    if (!this.deps.isReady() || !compositor) return;
    const hit = compositor.hitTest(e.clientX, e.clientY);
    if (hit.kind === 'duck' && hit.id) {
      this.deps.onSelectDuck(hit.id);
    } else {
      this.deps.onSelectDuck(null);
    }
  };

  private readonly onDblClick = (e: MouseEvent): void => {
    const compositor = this.deps.getCompositor();
    if (!this.deps.isReady() || !compositor) return;
    const hit = compositor.hitTest(e.clientX, e.clientY);
    if (hit.kind === 'duck' && hit.id) {
      this.deps.onFollowDuck(hit.id);
    } else {
      this.deps.onResetView();
    }
  };

  private readonly onWheel = (e: WheelEvent): void => {
    e.preventDefault();
    if (!this.deps.isReady()) return;
    this.deps.onNavHintDismissed();
    const clampedDelta = Math.max(-160, Math.min(160, e.deltaY));
    const sensitivity = e.ctrlKey ? 0.0085 : 0.0022;
    const factor = Math.exp(-clampedDelta * sensitivity);
    this.deps.camera.zoomAtClient(
      factor,
      e.clientX,
      e.clientY,
      this.deps.canvas.getBoundingClientRect()
    );
    if (Math.abs(clampedDelta) > 2) {
      this.deps.audio.playZoom(clampedDelta < 0 ? 1 : -1, true);
    }
  };
}
