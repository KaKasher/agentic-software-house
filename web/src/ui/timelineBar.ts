import type { RunPlaybackState, TimelineMarker } from '../types/backend';
import { formatTimeSec } from './brainRenderer';

export interface TimelineBarCallbacks {
  onTogglePause: () => void;
  onCycleSpeed: () => void;
  onStepEvent: (delta: -1 | 1) => void;
  onSeekSeconds: (sec: number) => void;
  onJumpToLive: () => void;
  onStopRun: () => void;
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

export class TimelineBar {
  private readonly callbacks: TimelineBarCallbacks;
  private readonly barEl: HTMLDivElement;
  private readonly modePillEl: HTMLSpanElement;
  private readonly phaseBadgeEl: HTMLSpanElement;
  private readonly prevBtn: HTMLButtonElement;
  private readonly playBtn: HTMLButtonElement;
  private readonly nextBtn: HTMLButtonElement;
  private readonly speedBtn: HTMLButtonElement;
  private readonly markersEl: HTMLDivElement;
  private readonly rangeEl: HTMLInputElement;
  private readonly clockEl: HTMLSpanElement;
  private readonly liveJumpBtn: HTMLButtonElement;
  private readonly stopBtn: HTMLButtonElement;

  private isDraggingScrubber = false;
  private lastDuration = 1;
  private lastMarkerSig = '';

  constructor(mountEl: HTMLElement, callbacks: TimelineBarCallbacks) {
    this.callbacks = callbacks;

    this.barEl = el('div', 'timeline-bar is-hidden-el');
    this.barEl.setAttribute('role', 'region');
    this.barEl.setAttribute('aria-label', 'Run timeline playback');

    this.modePillEl = el('span', 'timeline-mode-pill', 'REPLAY');
    this.phaseBadgeEl = el('span', 'mono-badge', 'idle');

    this.prevBtn = el('button', 'tactile-btn cam-btn', '‹');
    this.prevBtn.type = 'button';
    this.prevBtn.title = 'Previous event';
    this.prevBtn.addEventListener('click', () => this.callbacks.onStepEvent(-1));

    this.playBtn = el('button', 'tactile-btn playback-btn', 'Pause');
    this.playBtn.type = 'button';
    this.playBtn.addEventListener('click', () => this.callbacks.onTogglePause());

    this.nextBtn = el('button', 'tactile-btn cam-btn', '›');
    this.nextBtn.type = 'button';
    this.nextBtn.title = 'Next event';
    this.nextBtn.addEventListener('click', () => this.callbacks.onStepEvent(1));

    this.speedBtn = el('button', 'tactile-btn speed-btn', '1×');
    this.speedBtn.type = 'button';
    this.speedBtn.title = 'Cycle replay speed';
    this.speedBtn.addEventListener('click', () => this.callbacks.onCycleSpeed());

    const scrubberWrap = el('div', 'timeline-scrubber-wrap');
    this.markersEl = el('div', 'timeline-markers');
    this.rangeEl = el('input', 'timeline-range');
    this.rangeEl.type = 'range';
    this.rangeEl.min = '0';
    this.rangeEl.max = '1000';
    this.rangeEl.value = '0';
    this.rangeEl.setAttribute('aria-label', 'Seek run timeline');

    this.rangeEl.addEventListener('pointerdown', () => {
      this.isDraggingScrubber = true;
    });
    const endDrag = () => {
      this.isDraggingScrubber = false;
    };
    this.rangeEl.addEventListener('pointerup', endDrag);
    this.rangeEl.addEventListener('change', endDrag);
    this.rangeEl.addEventListener('input', () => {
      const frac = Number(this.rangeEl.value) / 1000;
      this.callbacks.onSeekSeconds(frac * this.lastDuration);
    });

    scrubberWrap.append(this.markersEl, this.rangeEl);
    this.clockEl = el('span', 'timeline-clock', '00:00 / 00:00');

    this.liveJumpBtn = el('button', 'tactile-btn is-active is-hidden-el', 'Jump to Live');
    this.liveJumpBtn.type = 'button';
    this.liveJumpBtn.addEventListener('click', () => this.callbacks.onJumpToLive());

    this.stopBtn = el('button', 'tactile-btn stop-run-btn is-hidden-el', 'Stop Run');
    this.stopBtn.type = 'button';
    this.stopBtn.addEventListener('click', () => this.callbacks.onStopRun());

    this.barEl.append(
      this.modePillEl,
      this.phaseBadgeEl,
      this.prevBtn,
      this.playBtn,
      this.nextBtn,
      this.speedBtn,
      scrubberWrap,
      this.clockEl,
      this.liveJumpBtn,
      this.stopBtn
    );

    mountEl.append(this.barEl);
  }

  setVisible(visible: boolean): void {
    this.barEl.classList.toggle('is-hidden-el', !visible);
  }

  sync(playback: RunPlaybackState | null, markers: TimelineMarker[]): void {
    if (!playback) {
      this.setVisible(false);
      return;
    }
    this.setVisible(true);
    this.lastDuration = Math.max(0.1, playback.durationSec);

    this.modePillEl.className = 'timeline-mode-pill';
    if (playback.mode === 'live') {
      this.modePillEl.classList.add('is-live');
      this.modePillEl.textContent = playback.behindLive ? 'BEHIND LIVE' : 'LIVE';
    } else if (playback.status === 'crashed') {
      this.modePillEl.classList.add('is-fail');
      this.modePillEl.textContent = 'CRASHED';
    } else if (playback.status === 'stopped' || playback.status === 'interrupted') {
      this.modePillEl.classList.add('is-warn');
      this.modePillEl.textContent = playback.status.toUpperCase();
    } else if (playback.success === false) {
      this.modePillEl.classList.add('is-fail');
      this.modePillEl.textContent = playback.status.toUpperCase();
    } else {
      this.modePillEl.textContent = 'REPLAY';
    }

    const roundSuffix = playback.round > 0 ? ` · R${playback.round}` : '';
    this.phaseBadgeEl.textContent = `${playback.phase}${roundSuffix}`;

    const summaryOnly = playback.mode === 'replay' && playback.totalEvents === 0;
    const atReplayEnd = playback.mode === 'replay' && playback.totalEvents > 0 && playback.eventIndex >= playback.totalEvents;
    this.playBtn.disabled = summaryOnly;
    this.playBtn.textContent = summaryOnly ? 'Replay' : playback.paused ? (atReplayEnd ? 'Replay' : 'Play') : 'Pause';
    this.playBtn.title = atReplayEnd ? 'Restart replay from 00:00' : playback.paused ? 'Play' : 'Pause';
    this.playBtn.classList.toggle('is-paused', playback.paused && !summaryOnly);
    this.speedBtn.textContent = `${playback.speed}×`;
    this.speedBtn.classList.toggle('is-fast', playback.speed > 1);

    this.prevBtn.disabled = playback.totalEvents === 0 || playback.eventIndex <= 0;
    this.nextBtn.disabled = playback.totalEvents === 0 || playback.eventIndex >= playback.totalEvents;
    this.rangeEl.disabled = summaryOnly;

    if (!this.isDraggingScrubber) {
      const frac = summaryOnly ? 1 : Math.max(0, Math.min(1, playback.playheadSec / this.lastDuration));
      this.rangeEl.value = String(Math.round(frac * 1000));
    }

    this.clockEl.textContent = summaryOnly
      ? `${playback.status} (summary only)`
      : `${formatTimeSec(playback.playheadSec)} / ${formatTimeSec(playback.durationSec)} (${playback.eventIndex}/${playback.totalEvents})`;
    this.liveJumpBtn.classList.toggle('is-hidden-el', !(playback.mode === 'live' && playback.behindLive));
    this.stopBtn.classList.toggle('is-hidden-el', !playback.isLiveManaged);

    const markerSig = `${this.lastDuration.toFixed(2)}:${markers.length}:${markers[markers.length - 1]?.seconds ?? 0}`;
    if (markerSig !== this.lastMarkerSig) {
      this.lastMarkerSig = markerSig;
      this.markersEl.textContent = '';
      for (const m of markers) {
        const pct = Math.max(0, Math.min(100, (m.seconds / this.lastDuration) * 100));
        const tick = el('span', `timeline-tick is-${m.kind}`);
        tick.style.left = `${pct}%`;
        tick.title = `${formatTimeSec(m.seconds)} · ${m.label}`;
        this.markersEl.append(tick);
      }
    }
  }
}
