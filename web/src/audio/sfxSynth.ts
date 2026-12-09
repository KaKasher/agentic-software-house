import type {
  BubbleKind,
  DuckCommand,
  FloorStyle,
  ScenarioPreset,
} from '../types/studio';
import { playCommandCue, playDuckQuack, type QuackStyle } from './cues/duckQuackCues';
import {
  playButtonPop,
  playCameraSnap,
  playCardClose,
  playCardOpen,
  playFloorKnock,
  playFollowPin,
  playPauseToggle,
  playSoftTick,
  playSpeedPip,
  playZoomPip,
} from './cues/uiCues';
import {
  playBubblePop,
  playConfettiBurst,
  playEspressoBrew,
  playJumpBoing,
  playKeyClackBurst,
  playScenarioSting,
  playSplash,
  playWaddleTap,
} from './cues/worldCues';
import type { DuckVoiceProfile } from './duckVoices';
import { SfxEngine } from './sfxEngine';

export type { QuackStyle };

/**
 * Facade over SfxEngine and modular UI / world / duck-voice cue banks.
 * Preserves exact public synthesizer API while keeping cue DSP isolated.
 */
export class SfxSynth {
  private readonly engine = new SfxEngine();

  unlock(): boolean {
    return this.engine.unlock();
  }

  isUnlocked(): boolean {
    return this.engine.isUnlocked();
  }

  setMuted(muted: boolean): void {
    this.engine.setMuted(muted);
  }

  dispose(): void {
    this.engine.dispose();
  }

  playButtonPop(pitchScale = 1, gain = 0.42, pan = 0): void {
    playButtonPop(this.engine, pitchScale, gain, pan);
  }

  playSoftTick(pitchScale = 1, gain = 0.22, pan = 0): void {
    playSoftTick(this.engine, pitchScale, gain, pan);
  }

  playCardOpen(): void {
    playCardOpen(this.engine);
  }

  playCardClose(): void {
    playCardClose(this.engine);
  }

  playCameraSnap(): void {
    playCameraSnap(this.engine);
  }

  playFloorKnock(style: FloorStyle): void {
    playFloorKnock(this.engine, style);
  }

  playZoomPip(dir: 1 | -1 | 0, gain = 0.3): void {
    playZoomPip(this.engine, dir, gain);
  }

  playPauseToggle(paused: boolean): void {
    playPauseToggle(this.engine, paused);
  }

  playSpeedPip(speed: number): void {
    playSpeedPip(this.engine, speed);
  }

  playFollowPin(following: boolean): void {
    playFollowPin(this.engine, following);
  }

  playScenarioSting(preset: ScenarioPreset): void {
    playScenarioSting(this.engine, preset);
  }

  playDuckQuack(voiceProfile: DuckVoiceProfile, style: QuackStyle, gain = 0.42, pan = 0): void {
    playDuckQuack(this.engine, voiceProfile, style, gain, pan);
  }

  playCommandCue(cmd: DuckCommand, voiceProfile: DuckVoiceProfile): void {
    playCommandCue(this.engine, cmd, voiceProfile);
  }

  playSplash(enteringWater: boolean, gain = 0.34, pan = 0): void {
    playSplash(this.engine, enteringWater, gain, pan);
  }

  playBubblePop(kind: BubbleKind, gain = 0.26, pan = 0): void {
    playBubblePop(this.engine, kind, gain, pan);
  }

  playJumpBoing(pitchScale = 1, gain = 0.32, pan = 0): void {
    playJumpBoing(this.engine, pitchScale, gain, pan);
  }

  playEspressoBrew(gain = 0.28, pan = 0): void {
    playEspressoBrew(this.engine, gain, pan);
  }

  playConfettiBurst(gain = 0.42): void {
    playConfettiBurst(this.engine, gain);
  }

  playKeyClackBurst(gain = 0.18, pan = 0): void {
    playKeyClackBurst(this.engine, gain, pan);
  }

  playWaddleTap(inWater: boolean, gain = 0.16, pan = 0): void {
    playWaddleTap(this.engine, inWater, gain, pan);
  }
}
