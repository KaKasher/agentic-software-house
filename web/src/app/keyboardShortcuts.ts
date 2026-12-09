import type { CameraPreset } from '../types/studio';
import { isEditableEventTarget } from '../ui/dom';

const CAMERA_KEY_MAP: Readonly<Record<string, CameraPreset>> = {
  '1': 'se',
  '2': 'sw',
  '3': 'nw',
  '4': 'ne',
};

export interface KeyboardShortcutDeps {
  isModalOpen: () => boolean;
  closeModal: () => void;
  onCameraPreset: (preset: CameraPreset) => void;
  onZoomStep: (dir: 1 | -1) => void;
  onResetView: () => void;
  onToggleFollowSelected: () => void;
  onToggleMute: () => void;
  onTogglePause: () => void;
}

export class KeyboardShortcutController {
  private readonly deps: KeyboardShortcutDeps;

  constructor(deps: KeyboardShortcutDeps) {
    this.deps = deps;
  }

  attach(): void {
    window.addEventListener('keydown', this.onKeyDown);
  }

  dispose(): void {
    window.removeEventListener('keydown', this.onKeyDown);
  }

  private readonly onKeyDown = (e: KeyboardEvent): void => {
    if (e.key === 'Escape' && this.deps.isModalOpen()) {
      e.preventDefault();
      this.deps.closeModal();
      return;
    }
    if (this.deps.isModalOpen()) return;
    if (isEditableEventTarget(e.target)) return;

    const preset = CAMERA_KEY_MAP[e.key];
    if (preset && !e.ctrlKey && !e.metaKey && !e.altKey) {
      this.deps.onCameraPreset(preset);
      return;
    }

    if (e.key === '+' || e.key === '=') {
      e.preventDefault();
      this.deps.onZoomStep(1);
      return;
    }
    if (e.key === '-' || e.key === '_') {
      e.preventDefault();
      this.deps.onZoomStep(-1);
      return;
    }
    if (e.key === '0') {
      e.preventDefault();
      this.deps.onResetView();
      return;
    }
    if ((e.key === 'f' || e.key === 'F') && !e.ctrlKey && !e.metaKey && !e.altKey) {
      this.deps.onToggleFollowSelected();
      return;
    }
    if ((e.key === 'm' || e.key === 'M') && !e.ctrlKey && !e.metaKey && !e.altKey) {
      this.deps.onToggleMute();
      return;
    }
    const target = e.target as HTMLElement | null;
    if (e.code === 'Space' && (!target || target === document.body)) {
      e.preventDefault();
      this.deps.onTogglePause();
    }
  };
}
