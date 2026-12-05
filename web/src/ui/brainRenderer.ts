import type { BrainEntry, MemoryAgentSnapshot, MemoryResponse } from '../types/backend';
import type { ColleagueProfile } from '../types/studio';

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

export function formatTimeSec(sec: number): string {
  const total = Math.max(0, Math.floor(sec));
  const mins = Math.floor(total / 60);
  const rem = total % 60;
  return `${String(mins).padStart(2, '0')}:${String(rem).padStart(2, '0')}`;
}

export function formatTokens(n: number | undefined | null): string {
  if (!n || n <= 0) return '0';
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(n);
}

function shortenWorkspacePaths(raw: string): string {
  return raw.replace(
    /(?:\/[^\s'"]+)?\/runs\/(?:[^/\s]+\/){1,2}(?:worktrees\/[^/\s]+|candidate)(?:\/|$)/g,
    './'
  );
}

function summarizeToolArgs(name: string, args: unknown): { preview: string; full: string } {
  if (!args || typeof args !== 'object') return { preview: '', full: '' };
  const obj = args as Record<string, unknown>;
  if (typeof obj.path === 'string') {
    return { preview: shortenWorkspacePaths(obj.path), full: obj.path };
  }
  if (typeof obj.command === 'string') {
    return { preview: shortenWorkspacePaths(obj.command), full: obj.command };
  }
  if (name === 'send_message' && typeof obj.to === 'string') {
    const msg = `-> ${obj.to} (${String(obj.kind ?? 'chat')})`;
    return { preview: msg, full: msg };
  }
  const keys = Object.keys(obj);
  if (keys.length === 0) return { preview: '', full: '' };
  const raw = JSON.stringify(obj);
  return { preview: shortenWorkspacePaths(raw).slice(0, 64), full: raw };
}

function appendInlineMarkdown(parent: HTMLElement, text: string): void {
  const tokenRe = /(\*\*[^*\n]+\*\*|`[^`\n]+`|\*[^*\n]+\*)/g;
  let lastIdx = 0;
  let match: RegExpExecArray | null;
  while ((match = tokenRe.exec(text)) !== null) {
    if (match.index > lastIdx) {
      parent.append(document.createTextNode(text.slice(lastIdx, match.index)));
    }
    const tok = match[0];
    if (tok.startsWith('**') && tok.endsWith('**')) {
      parent.append(el('strong', undefined, tok.slice(2, -2)));
    } else if (tok.startsWith('`') && tok.endsWith('`')) {
      parent.append(el('code', 'inline-code', tok.slice(1, -1)));
    } else if (tok.startsWith('*') && tok.endsWith('*')) {
      parent.append(el('em', undefined, tok.slice(1, -1)));
    } else {
      parent.append(document.createTextNode(tok));
    }
    lastIdx = match.index + tok.length;
  }
  if (lastIdx < text.length) {
    parent.append(document.createTextNode(text.slice(lastIdx)));
  }
}

export function renderFormattedText(container: HTMLElement, raw: string, className = 'studio-body-text'): void {
  const trimmed = raw.trim();
  if (!trimmed) return;

  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const obj = parsed as Record<string, unknown>;
        const bodyKeys = ['detail', 'message', 'summary', 'comment', 'suggestion', 'reason'] as const;
        const box = el('div', 'structured-comment');
        const headRow = el('div', 'studio-card-title');
        let renderedStructured = false;

        if (typeof obj.severity === 'string' && obj.severity.trim()) {
          headRow.append(el('span', 'mono-badge is-warn', obj.severity.trim()));
          renderedStructured = true;
        }
        if (typeof obj.file === 'string' && obj.file.trim()) {
          const lineSuffix = obj.line !== undefined ? `:${String(obj.line)}` : '';
          headRow.append(el('code', 'inline-code', `${obj.file.trim()}${lineSuffix}`));
          renderedStructured = true;
        }
        const headingText =
          typeof obj.issue === 'string' ? obj.issue :
          typeof obj.title === 'string' ? obj.title : '';
        if (headingText.trim()) {
          const strong = el('strong', 'structured-comment-title');
          appendInlineMarkdown(strong, headingText.trim());
          headRow.append(strong);
          renderedStructured = true;
        }
        if (headRow.childElementCount > 0) {
          box.append(headRow);
        }

        for (const k of bodyKeys) {
          const val = obj[k];
          if (typeof val === 'string' && val.trim()) {
            const p = el('p', className);
            appendInlineMarkdown(p, val.trim());
            box.append(p);
            renderedStructured = true;
          }
        }

        if (renderedStructured) {
          container.append(box);
          return;
        }
      }
    } catch {
      // fall back to prose/markdown rendering
    }
  }

  const lines = trimmed.split('\n');
  for (const line of lines) {
    const clean = line.trimEnd();
    if (!clean.trim()) continue;
    const p = el('p', className);
    appendInlineMarkdown(p, clean.replace(/^#{1,4}\s+/, ''));
    container.append(p);
  }
}

function formatJsonPretty(val: unknown): string {
  if (val === undefined) return '';
  if (typeof val === 'string') return val;
  try {
    return JSON.stringify(val, null, 2);
  } catch {
    return String(val);
  }
}

export interface BrainCardOptions {
  rosterById: Map<string, ColleagueProfile>;
  expandThinking?: boolean;
  onSelectAgent?: (agentId: string) => void;
  onLoadPrompt?: (seq: number) => Promise<Array<{ role: string; content: string }> | null>;
}

export function createBrainEntryCard(entry: BrainEntry, opts: BrainCardOptions): HTMLElement {
  const agent = entry.agentId ? opts.rosterById.get(entry.agentId) : undefined;
  const card = el('article', 'brain-card');
  if (agent) {
    card.style.setProperty('--duck-accent', agent.accentHex);
  }

  const head = el('div', 'studio-card-head');
  const left = el('div', 'studio-card-title');

  if (agent) {
    const btn = el('button', 'agent-chip-btn');
    btn.type = 'button';
    const sw = el('span', 'roster-swatch');
    sw.style.background = agent.accentHex;
    btn.append(sw, el('span', undefined, agent.shortName));
    if (opts.onSelectAgent) {
      btn.addEventListener('click', () => opts.onSelectAgent?.(agent.id));
    }
    left.append(btn);
  } else if (entry.agentId) {
    left.append(el('span', 'mono-badge', entry.agentId));
  }

  if (entry.kind === 'worker_turn') {
    left.append(el('span', 'mono-badge is-info', `Turn ${entry.turn}`));
    if (entry.taskId) {
      left.append(el('span', 'mono-badge', entry.taskId));
    }
    if (entry.stopReason) {
      const tone = entry.stopReason === 'stop' ? 'is-pass' : entry.stopReason === 'length' ? 'is-fail' : '';
      left.append(el('span', `mono-badge ${tone}`.trim(), entry.stopReason));
    }
  } else {
    left.append(el('span', 'mono-badge is-warn', entry.phase));
    if (entry.taskId) {
      left.append(el('span', 'mono-badge', entry.taskId));
    }
    left.append(el('span', 'mono-badge', entry.model));
    if (entry.fallback) {
      left.append(el('span', 'mono-badge is-warn', entry.fallback));
    }
  }

  const right = el('div', 'studio-card-title');
  if (entry.usage && entry.usage.total_tokens > 0) {
    right.append(el('span', 'mono-badge', `${formatTokens(entry.usage.total_tokens)} tok`));
  }
  right.append(el('span', 'mono-badge', formatTimeSec(entry.seconds)));

  head.append(left, right);
  card.append(head);

  if (entry.kind === 'worker_turn' && entry.loopNotice) {
    const notice = el('div', 'brain-block is-error');
    notice.append(el('div', 'brain-text-prose', entry.loopNotice));
    card.append(notice);
  }

  if (entry.error) {
    const errBlock = el('div', 'brain-block is-error');
    errBlock.append(el('div', 'brain-block-head', 'Error'));
    errBlock.append(el('pre', 'brain-pre', entry.error));
    card.append(errBlock);
  }

  const thinkingText = entry.kind === 'worker_turn' ? entry.thinking : entry.reasoning;
  if (thinkingText.trim()) {
    const details = el('details', 'brain-block is-thinking');
    if (opts.expandThinking) details.open = true;
    const summary = el('summary', 'brain-summary');
    summary.append(
      el('span', undefined, entry.kind === 'worker_turn' ? 'Thinking' : 'Reasoning'),
      el('span', 'mono-badge is-think', `${thinkingText.length} chars`)
    );
    details.append(summary, el('pre', 'brain-pre', thinkingText));
    card.append(details);
  }

  if (entry.kind === 'worker_turn' && entry.toolCalls.length > 0) {
    const toolsList = el('div', 'brain-tools-list');
    for (const tc of entry.toolCalls) {
      const det = el('details', 'tool-call-card');
      const sum = el('summary', 'tool-call-summary');
      sum.append(el('span', 'mono-badge is-info', tc.name));
      const argInfo = summarizeToolArgs(tc.name, tc.args);
      if (argInfo.preview) {
        const argEl = el('span', 'tool-arg-preview', argInfo.preview);
        argEl.title = argInfo.full;
        sum.append(argEl);
      }
      if (typeof tc.durationMs === 'number') {
        sum.append(el('span', 'mono-badge', `${tc.durationMs}ms`));
      }
      if (tc.resultText !== undefined || tc.isError !== undefined) {
        sum.append(el('span', `mono-badge ${tc.isError ? 'is-fail' : 'is-pass'}`, tc.isError ? 'ERR' : 'OK'));
      }
      det.append(sum);

      if (tc.args !== undefined) {
        det.append(el('div', 'brain-block-head', 'Arguments'));
        det.append(el('pre', 'brain-pre', formatJsonPretty(tc.args)));
      }
      if (tc.resultText !== undefined) {
        det.append(el('div', 'brain-block-head', tc.truncated ? 'Result (truncated)' : 'Result'));
        det.append(el('pre', 'brain-pre', tc.resultText || '(empty)'));
      }
      toolsList.append(det);
    }
    card.append(toolsList);
  }

  if (entry.kind === 'worker_turn' && entry.text.trim()) {
    const out = el('div', 'brain-block is-output');
    out.append(el('div', 'brain-block-head', 'Output'));
    out.append(el('div', 'brain-text-prose', entry.text));
    card.append(out);
  }

  if (entry.kind === 'llm_call') {
    const outContent =
      entry.parsed !== undefined ? formatJsonPretty(entry.parsed) : entry.content;
    if (outContent.trim()) {
      const out = el('div', 'brain-block is-output');
      const label = entry.schema ? `Output (${entry.schema})` : 'Output';
      out.append(el('div', 'brain-block-head', label));
      out.append(el('pre', 'brain-pre', outContent));
      card.append(out);
    }

    if (entry.hasMessages && opts.onLoadPrompt) {
      const promptDet = el('details', 'brain-block');
      const promptSum = el('summary', 'brain-summary');
      promptSum.append(el('span', undefined, 'Prompt Messages'), el('span', 'mono-badge', 'Inspect'));
      const promptBody = el('div', 'panel-scroll');
      promptBody.style.maxHeight = '260px';
      promptDet.append(promptSum, promptBody);

      let loaded = false;
      promptDet.addEventListener('toggle', () => {
        if (!promptDet.open || loaded) return;
        loaded = true;
        promptBody.textContent = 'Loading prompt messages…';
        opts
          .onLoadPrompt?.(entry.seq)
          .then((msgs) => {
            promptBody.textContent = '';
            if (!msgs || msgs.length === 0) {
              promptBody.append(el('p', 'studio-body-text', 'No prompt messages recorded.'));
              return;
            }
            for (const m of msgs) {
              const msgCard = el('div', 'brain-block');
              msgCard.append(el('div', 'brain-block-head', m.role));
              msgCard.append(el('pre', 'brain-pre', m.content));
              promptBody.append(msgCard);
            }
          })
          .catch(() => {
            promptBody.textContent = 'Failed to load prompt.';
          });
      });
      card.append(promptDet);
    }
  }

  return card;
}

function createScoreMeter(label: string, score: number): HTMLElement {
  const row = el('div', 'memory-meter-row');
  row.append(el('span', 'memory-meter-label', label));

  const track = el('div', 'memory-meter-track');
  track.append(el('div', 'memory-meter-center'));
  const clamped = Math.max(-5, Math.min(5, score));
  if (clamped !== 0) {
    const fill = el('div', `memory-meter-fill ${clamped > 0 ? 'is-pos' : 'is-neg'}`);
    fill.style.width = `${(Math.abs(clamped) / 5) * 50}%`;
    track.append(fill);
  }
  row.append(track);
  const valText = clamped > 0 ? `+${clamped}` : String(clamped);
  const tone = clamped > 0 ? 'is-pass' : clamped < 0 ? 'is-fail' : '';
  row.append(el('span', `mono-badge ${tone}`.trim(), valText));
  return row;
}

export function renderAgentMemorySection(
  observerId: string,
  snap: MemoryAgentSnapshot | undefined,
  rosterById: Map<string, ColleagueProfile>,
  onSelectAgent?: (agentId: string) => void
): HTMLElement {
  const wrap = el('div', 'inspector-tab-pane');
  const observer = rosterById.get(observerId);

  if (!snap) {
    wrap.append(el('p', 'studio-body-text', `No memory records yet for ${observer?.name ?? observerId}.`));
    return wrap;
  }

  const statRow = el('div', 'filter-strip');
  statRow.append(
    el('span', 'mono-badge', `Observed: ${snap.observed_count}`),
    el('span', 'mono-badge', `Unprocessed: ${snap.unprocessed_count}`),
    el('span', 'mono-badge', `Coworkers: ${snap.relationships.length}`),
    el('span', 'mono-badge', `Notes: ${snap.recollections.length}`)
  );
  wrap.append(statRow);

  for (const rel of snap.relationships) {
    const cw = rosterById.get(rel.coworker);
    const card = el('div', 'studio-card');
    const head = el('div', 'studio-card-head');
    const title = el('div', 'studio-card-title');
    if (cw) {
      const btn = el('button', 'agent-chip-btn');
      btn.type = 'button';
      const sw = el('span', 'roster-swatch');
      sw.style.background = cw.accentHex;
      btn.append(sw, el('span', undefined, `→ ${cw.name}`));
      if (onSelectAgent) btn.addEventListener('click', () => onSelectAgent(cw.id));
      title.append(btn);
    } else {
      title.append(el('span', undefined, `→ ${rel.coworker}`));
    }
    head.append(
      title,
      el('span', 'mono-badge', `${rel.evidence_runs.length} runs · ${rel.evidence_events.length} ev`)
    );
    card.append(head);
    card.append(createScoreMeter('Technical', rel.technical_score));
    card.append(createScoreMeter('Comfort', rel.comfort_score));

    if (rel.patterns.length > 0) {
      for (const pat of rel.patterns) {
        const pRow = el('div', 'studio-body-text');
        const badge = el('span', 'mono-badge is-warn', `PATTERN #${pat.id}`);
        pRow.append(badge, document.createTextNode(` ${pat.summary}`));
        card.append(pRow);
      }
    }
    wrap.append(card);
  }

  if (snap.recollections.length > 0) {
    for (const rec of [...snap.recollections].reverse()) {
      const card = el('div', 'studio-card');
      const head = el('div', 'studio-card-head');
      const left = el('div', 'studio-card-title');
      left.append(
        el('span', `mono-badge ${rec.status === 'resolved' ? 'is-pass' : 'is-warn'}`, rec.status),
        el('span', 'mono-badge', rec.project)
      );
      if (rec.coworker) {
        left.append(el('span', 'mono-badge', rosterById.get(rec.coworker)?.shortName ?? rec.coworker));
      }
      head.append(left, el('span', 'mono-badge', `#${rec.id} · ev ${rec.event_ids.join(',')}`));
      card.append(head, el('p', 'studio-body-text', rec.summary));
      wrap.append(card);
    }
  }

  return wrap;
}

export function renderTeamMemoryOverview(
  memory: MemoryResponse | null,
  rosterById: Map<string, ColleagueProfile>,
  onSelectAgent?: (agentId: string) => void
): HTMLElement {
  const wrap = el('div', 'inspector-tab-pane');
  if (!memory || !memory.exists) {
    wrap.append(el('p', 'studio-body-text', 'No memory journal found yet. Enable Persistent Memory on a live run to build colleague relationships.'));
    return wrap;
  }

  const stats = el('div', 'usage-grid');
  stats.append(
    makeStat('Events', String(memory.stats.events)),
    makeStat('Relations', String(memory.stats.relationships)),
    makeStat('Open / OK', `${memory.stats.open} / ${memory.stats.resolved}`)
  );
  wrap.append(stats);

  for (const [agentId, snap] of Object.entries(memory.by_agent)) {
    const profile = rosterById.get(agentId);
    const det = el('details', 'studio-card');
    det.open = true;
    const sum = el('summary', 'tool-call-summary');
    if (profile) {
      const sw = el('span', 'roster-swatch');
      sw.style.background = profile.accentHex;
      sum.append(sw);
    }
    sum.append(
      el('span', undefined, profile?.name ?? agentId),
      el('span', 'mono-badge', `${snap.relationships.length} rel · ${snap.recollections.length} notes`)
    );
    det.append(sum, renderAgentMemorySection(agentId, snap, rosterById, onSelectAgent));
    wrap.append(det);
  }
  return wrap;
}

function makeStat(label: string, value: string): HTMLElement {
  const box = el('div', 'usage-stat');
  box.append(el('span', 'usage-stat-label', label), el('span', 'usage-stat-val', value));
  return box;
}
