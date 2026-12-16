import './styles/studio.css';
import './styles/demo.css';
import { StudioApiClient } from './api/studioClient';
import { ASSET_URLS } from './data/floorplan';
import { COLLEAGUE_ROSTER } from './data/roster';
import { CameraViewport } from './engine/cameraViewport';
import { SceneCompositor, STUDIO_CANVAS_H, STUDIO_CANVAS_W } from './engine/sceneCompositor';
import { VoxelAssetStore } from './engine/voxelLoader';
import { RunDirector } from './sim/runDirector';
import { SandboxSimulation } from './sim/sandboxSim';
import type { RunDetail, LlmCallRecord, WorkerLogResponse, MemoryResponse } from './types/backend';
import { el } from './ui/dom';
import { createPixelDuckEmblem } from './ui/pixelIcons';

interface DemoData {
  detail: RunDetail;
  calls: LlmCallRecord[];
  logs: Record<string, WorkerLogResponse>;
  files: Record<string, string>;
  grade: { acceptance: boolean; heldout: boolean };
  elapsed_s: number;
}

class Recording extends StudioApiClient {
  constructor(private data: DemoData) { super(); }
  async getRunDetail() { return this.data.detail; }
  async getLlmCalls() { return { calls: this.data.calls }; }
  async getWorkerLog(_: string, id: string) { return this.data.logs[id]; }
  async getMemory(): Promise<MemoryResponse> { throw new Error('Memory excluded from recording'); }
}

const clock = (s: number) => Math.floor(s / 60) + ':' + String(Math.floor(s % 60)).padStart(2, '0');
function button(text: string, fn: () => void, label = text) {
  const b = el('button', '', text);
  b.type = 'button';
  b.setAttribute('aria-label', label);
  b.onclick = fn;
  return b;
}

export async function mountDemo() {
  const root = document.getElementById('app')!;
  document.documentElement.classList.add('demo');
  document.title = 'Warehouse replay · Duck Studio';
  const embedded = (window as Window & { __DUCK_DEMO_DATA__?: DemoData }).__DUCK_DEMO_DATA__;
  const loading = el('p', 'demo-loading', 'Opening the studio…');
  root.replaceChildren(loading);
  try {
    const data: DemoData = embedded ?? await (await fetch('/demo.json')).json();
    const store = new VoxelAssetStore();
    const urls = [...new Set([...Object.values(ASSET_URLS), ...COLLEAGUE_ROSTER.map(c => c.assetUrl)])];
    await store.loadAll(urls, (n, total) => { loading.textContent = 'Building the office · ' + n + ' / ' + total; });
    const sim = new SandboxSimulation();
    const director = new RunDirector(new Recording(data), sim, COLLEAGUE_ROSTER);
    await director.loadRun(data.detail.summary.id);
    showReplay(data, sim, store, director, Boolean(embedded));
  } catch (error) {
    loading.textContent = 'Could not open the recording. Reload the page or rebuild the demo.';
    console.error(error);
  }
}

function showReplay(data: DemoData, sim: SandboxSimulation, store: VoxelAssetStore, director: RunDirector, standalone: boolean) {
  const root = document.getElementById('app')!;
  const state = () => director.getPlaybackState()!;
  const duration = state().durationSec;
  const events = data.detail.events;
  const when = (type: string, n = 0) => events.filter(e => e.type === type)[n].seconds;
  const peerReview = events.find(e => e.type === 'phase_changed' && e.data?.phase === 'peer_review')!;
  const passed = data.grade.acceptance && data.grade.heldout;
  const chapters: [number, string, string][] = [
    [0, 'Four workers start together', 'Four coding agents split a daily warehouse report. Select a duck to meet the agent and inspect its work.'],
    [when('task_started', 4), 'Connect the modules', 'Michał combines receipts, shipments, damage and stock counts into one command-line tool.'],
    [peerReview.seconds, 'Peer review', 'The workers read each other’s changes. Żaneta spots a gap in how the CLI handles unreadable files.'],
    [when('check_finished'), 'Tests fail', 'Running the CLI directly breaks its relative imports. The team needs another pass.'],
    [when('final_reviewed'), 'Two tasks reopen', 'The reviewer also caught a data loss bug. A second damage reason could overwrite the first for the same SKU.'],
    [when('check_finished', 1), 'Tests pass', 'The repaired CLI passes the visible checks. The final reviewer checks the integrated code again.'],
    [duration, 'Final result', passed ? 'Approved. The independent grader reran acceptance and all five held-out checks from this run. Both suites passed.' : 'The independent grade failed.'],
  ];
  const head = el('header');
  head.append(createPixelDuckEmblem(), el('strong', '', 'Duck Studio'), el('span', 'demo-tag', 'Recorded run'));
  if (!standalone) {
    const back = el('a', '', 'Back to Studio');
    back.href = '/';
    head.append(back);
  }
  const main = el('main');
  const stage = el('section', 'demo-stage');
  const canvas = el('canvas');
  canvas.setAttribute('aria-label', 'Animated office. Select a duck here or in the Team tab.');
  const camera = new CameraViewport(STUDIO_CANVAS_W, STUDIO_CANVAS_H, 540, 352);
  const scene = new SceneCompositor(canvas, store, camera);
  const directions = ['se', 'sw', 'nw', 'ne'] as const;
  let angle = 0;
  const rotate = button('↻', () => {
    angle = (angle + 1) % directions.length;
    scene.setCameraPreset(directions[angle]);
    scene.bakeCameraPreset(directions[angle]);
  }, 'Rotate office');
  const tools = el('div', 'demo-tools');
  tools.append(rotate, button('−', () => camera.zoomStep(-1), 'Zoom out'), button('+', () => camera.zoomStep(1), 'Zoom in'));
  const box = el('div', 'demo-world');
  box.append(canvas, tools);
  const caption = el('div', 'demo-caption');
  const title = el('h2');
  const subtitle = el('p');
  caption.append(title, subtitle);
  const tourStart = button('Take the tour', () => showStop(0));
  tourStart.className = 'demo-tour-start';
  caption.prepend(tourStart);
  const tour = el('section', 'demo-tour');
  tour.hidden = true;
  tour.setAttribute('aria-label', 'Guided replay');
  const controls = el('div', 'demo-controls');
  const play = button('Pause', () => {
    endTour();
    director.setPaused(!state().paused);
    sync();
  });
  const progress = el('input');
  progress.type = 'range';
  progress.setAttribute('aria-label', 'Run time');
  progress.min = '0';
  progress.max = String(duration);
  progress.step = 'any';
  progress.oninput = () => seek(Number(progress.value));
  const time = el('output');
  const speed = el('select');
  speed.setAttribute('aria-label', 'Playback speed');
  for (const n of [1, 2, 5, 10]) speed.add(new Option(n + '×', String(n)));
  speed.value = '5';
  director.setSpeed(5);
  speed.onchange = () => director.setSpeed(Number(speed.value));
  controls.append(play, time, progress, speed);
  stage.append(box, caption, tour, controls);
  const side = el('aside');
  const intro = el('div', 'demo-intro');
  intro.append(el('h1', '', 'Warehouse CLI'), el('p', '', '5 tasks · 4 workers · 1 RTX 3090'));
  const tabs = el('nav');
  const panel = el('div', 'demo-panel');
  const footer = el('div', 'demo-total');
  const tokens = data.detail.summary.usage?.total.completion_tokens;
  footer.append(el('strong', '', 'Run totals'), el('span', '', clock(Math.round(data.elapsed_s)) + (tokens ? ' · ' + tokens.toLocaleString('en-US') + ' output tokens' : '')));
  side.append(intro, tabs, panel, footer);
  main.append(stage, side);
  root.replaceChildren(head, main);

  let selected = '';
  let tab = '';
  let chapter = -1;
  const buttons = chapters.map(([sec, name], i) => {
    const b = button('', () => seek(sec), name);
    b.append(el('time', '', clock(sec)), el('span', '', name));
    if (i === 3) b.className = 'demo-fail';
    if (i === chapters.length - 1) b.className = 'demo-end';
    return b;
  });
  const team = director.getRosterProfiles();
  // The tour uses the same event timestamps and source files as free playback.
  const stops = [
    { at: when('task_started', 4), title: 'Who puts the report together?',
      text: 'Follow Michał’s task history. He takes stock counts first, then connects all four modules to the CLI.',
      next: 'Read the discussion' },
    { at: when('peer_debate_turn', 2), title: 'Did the fix actually land?',
      text: 'Żaneta spots a missing error handler. Michał promises to catch OSError. Read her last reply. What evidence did she have that the code had changed?',
      next: 'See the test failure' },
    { at: when('check_finished'), title: 'The program never reaches the file',
      text: 'The tests run warehouse_report.py directly. Its relative imports fail at startup, before the error handler can even run.',
      next: 'See Tomek’s review' },
    { at: when('final_reviewed'), title: 'The promised fix is missing',
      text: 'Tomek still finds FileNotFoundError in the CLI. He also spots a second bug. If three boxes were wet and one was crushed, only the crushed box made it into the report.',
      next: 'Inspect the repair' },
    { at: when('check_finished', 1), title: 'One SKU, two damage reasons',
      text: 'Look at the highlighted lines in damage.py. Jan now adds each reason to the existing entry for that SKU. The report keeps both counts.',
      next: 'See the result' },
    { at: duration, title: 'Two repairs, one approved build',
      text: 'Jan repaired the damage report and Michał fixed the CLI. The other three modules stayed in place. Both the acceptance suite and the independent checks passed.',
      next: 'Finish tour' },
  ];
  function showStop(index: number) {
    const stop = stops[index];
    seek(stop.at);
    renderTab('Timeline');
    if (index === 0) inspect('michal-taczka');
    if (index === 1 || index === 3) {
      const notes = panel.querySelector<HTMLDetailsElement>(index === 1 ? '.peer-discussion' : '.review-notes')!;
      notes.open = true;
      panel.scrollTop = notes.getBoundingClientRect().top - panel.getBoundingClientRect().top;
    }
    if (index === 4) {
      renderTab('Code');
      const picker = panel.querySelector('select')!;
      picker.value = 'damage.py';
      picker.dispatchEvent(new Event('change'));
      const code = panel.querySelector('pre')!;
      const source = data.files['damage.py'];
      const start = source.indexOf('        if sku not in result:');
      if (start >= 0) code.replaceChildren(source.slice(0, start), el('mark', '', source.slice(start)));
      panel.scrollTop = panel.scrollHeight;
    }
    caption.hidden = true;
    tour.hidden = false;
    const heading = el('h2', '', stop.title);
    heading.tabIndex = -1;
    const actions = el('div', 'tour-actions');
    const exit = () => {
      endTour();
      tourStart.focus({ preventScroll: true });
    };
    actions.append(button('Exit tour', exit));
    if (index > 0) actions.append(button('Back', () => showStop(index - 1)));
    actions.append(button(stop.next, index === stops.length - 1 ? exit : () => showStop(index + 1)));
    tour.replaceChildren(el('small', '', 'Guided replay  ·  ' + (index + 1) + ' / ' + stops.length),
      heading, el('p', '', stop.text), actions);
    heading.focus({ preventScroll: true });
    if (matchMedia('(max-width: 850px)').matches) tour.scrollIntoView({ block: 'start' });
  }
  function endTour() {
    tour.hidden = true;
    caption.hidden = false;
  }
  document.addEventListener('keydown', e => {
    if (e.key === 'Escape' && !tour.hidden) {
      endTour();
      tourStart.focus();
    }
  });
  function seek(sec: number) {
    endTour();
    director.seekToSeconds(sec);
    director.setPaused(true);
    sync();
  }
  function inspect(id: string) {
    endTour();
    director.setPaused(true);
    selected = id;
    sim.setSelectedDuck(id);
    renderTab('Team');
  }
  function renderTab(name: string) {
    tab = name;
    for (const b of tabs.children) b.setAttribute('aria-pressed', String(b.textContent === tab));
    panel.replaceChildren();
    if (tab !== 'Team') sim.setSelectedDuck(null);
    if (tab === 'Timeline') {
      panel.append(...buttons);
      const debate = events.filter(e => e.type === 'peer_debate_turn');
      const discussion = el('details', 'peer-discussion');
      discussion.append(el('summary', '', 'Peer discussion'));
      for (const e of debate) {
        const name = team.find(a => a.id === e.agent_id)?.shortName ?? '';
        discussion.append(button(clock(e.seconds) + ' · ' + name, () => seek(e.seconds)),
          el('p', '', String(e.data?.text ?? '').replaceAll('**', '')));
      }
      panel.append(discussion);
      const review = events.find(e => e.type === 'final_reviewed');
      const findings = review?.data?.findings as { message: string }[] | undefined;
      if (findings?.length) {
        const details = el('details', 'review-notes');
        details.append(el('summary', '', 'Reviewer’s notes'), ...findings.map(f => el('p', '', f.message)));
        panel.insertBefore(details, discussion);
      }
    } else if (tab === 'Team') {
      const row = el('div', 'demo-roster');
      for (const agent of team) {
        const b = button(agent.shortName, () => inspect(agent.id));
        b.style.setProperty('--accent', agent.accentHex);
        b.setAttribute('aria-pressed', String(selected === agent.id));
        row.append(b);
      }
      panel.append(row);
      const agent = team.find(a => a.id === selected);
      if (!agent) return;
      sim.setSelectedDuck(agent.id);
      panel.append(el('h3', '', agent.name), el('p', '', agent.roleLabel + ' · ' + agent.model));
      panel.append(el('p', 'demo-persona', agent.personaSummary));
      if (agent.role === 'worker') panel.append(el('small', '', 'Tool times are estimates within each task attempt.'));
      const activity: [number, string][] = [];
      for (const e of events.filter(e => e.agent_id === selected)) {
        const label = ({plan_created:'Fixed plan loaded', task_started:'Started', task_completed:'Committed',
          peer_reviewed:'Reviewed', peer_debate_turn:'Discussed', check_finished:e.data?.passed ? 'Tests passed' : 'Tests failed',
          final_reviewed:e.data?.accepted ? 'Approved' : 'Requested changes'} as Record<string,string>)[e.type];
        if (label) activity.push([e.seconds, label + ' ' + (e.task_id ?? '')]);
      }
      for (const {attempt, steps} of Object.values(data.logs)) {
        if (attempt.agent_id !== selected) continue;
        for (const s of steps) {
          if (s.type !== 'tool_start' || s.seconds == null || !s.toolName) continue;
          const path = (s.args as {path?:string})?.path;
          activity.push([s.seconds, s.toolName + ' ' + (path ?? '')]);
        }
      }
      for (const [sec, note] of activity.sort((a,b) => a[0]-b[0])) {
        const b = button('', () => seek(sec), note);
        b.append(el('time', '', clock(sec)), el('span', '', note));
        panel.append(b);
      }
    } else {
      panel.append(el('p', '', 'Final files from the approved commit'));
      const select = el('select');
      select.setAttribute('aria-label', 'Source file');
      for (const path of Object.keys(data.files).sort()) select.add(new Option(path, path));
      const code = el('pre');
      const update = () => { code.textContent = data.files[select.value]; };
      select.onchange = update;
      update();
      panel.append(select, code);
    }
    panel.scrollTop = 0;
  }
  for (const name of ['Timeline','Team','Code']) tabs.append(button(name, () => {
    endTour();
    if (name === 'Team' && !selected) selected = team.find(a => a.role === 'worker')!.id;
    renderTab(name);
  }));
  renderTab('Timeline');
  canvas.onclick = e => {
    const hit = scene.hitTest(e.clientX, e.clientY);
    if (hit.kind === 'duck' && hit.id) inspect(hit.id);
  };
  canvas.onpointermove = e => {
    const hit = scene.hitTest(e.clientX, e.clientY);
    canvas.style.cursor = hit.id ? 'pointer' : '';
    sim.setHoveredDuck(hit.id);
  };
  canvas.onpointerleave = () => sim.setHoveredDuck(null);
  function sync() {
    const {playheadSec: pos, paused} = state();
    const next = chapters.filter(([sec]) => sec <= pos).length - 1;
    if (next !== chapter) {
      chapter = next;
      title.textContent = chapters[next][1];
      subtitle.textContent = chapters[next][2];
      buttons.forEach((b, i) => b.setAttribute('aria-current', String(i === next)));
    }
    const label = pos >= duration ? 'Replay' : paused ? 'Play' : 'Pause';
    if (play.textContent !== label) {
      play.textContent = label;
      play.setAttribute('aria-label', label);
    }
    if (pos >= duration && !paused) director.setPaused(true);
    progress.value = String(pos);
    time.textContent = clock(pos) + ' / ' + clock(duration);
  }
  const resize = () => {
    scene.resizeDisplay(box.clientWidth, box.clientHeight);
    camera.setViewImmediate(540, 352, Math.min(box.clientWidth / 990, box.clientHeight / 570));
  };
  new ResizeObserver(() => {
    resize();
    scene.render(sim.getSnapshot());
  }).observe(box);
  resize();
  scene.bakeCameraPreset('se');
  director.seekToSeconds(0.5);
  director.setPaused(matchMedia('(prefers-reduced-motion: reduce)').matches);
  let last = performance.now();
  function frame(now: number) {
    const dt = Math.min(0.15, (now-last)/1000);
    last = now;
    director.tick(dt);
    if (!state().paused) sim.update(dt);
    camera.update(dt);
    scene.render(sim.getSnapshot());
    sync();
    requestAnimationFrame(frame);
  }
  requestAnimationFrame(frame);
}
