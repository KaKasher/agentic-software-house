import type { StudioApiClient } from '../../api/studioClient';
import type { DerivedRunView } from '../../types/backend';
import { el } from '../dom';

const MAX_FILE_CACHE_ENTRIES = 50;

export interface CachedCandidateFile {
  content: string;
  truncated: boolean;
  size: number;
}

export class RunFileCache {
  private runId: string | null = null;
  private readonly entries = new Map<string, CachedCandidateFile>();

  syncRun(runId: string | null): boolean {
    if (this.runId === runId) return false;
    this.runId = runId;
    this.entries.clear();
    return true;
  }

  get size(): number {
    return this.entries.size;
  }

  get(key: string): CachedCandidateFile | undefined {
    const existing = this.entries.get(key);
    if (!existing) return undefined;
    // Refresh recency for bounded LRU eviction
    this.entries.delete(key);
    this.entries.set(key, existing);
    return existing;
  }

  set(key: string, val: CachedCandidateFile): void {
    if (this.entries.has(key)) {
      this.entries.delete(key);
    } else if (this.entries.size >= MAX_FILE_CACHE_ENTRIES) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey !== undefined) {
        this.entries.delete(oldestKey);
      }
    }
    this.entries.set(key, val);
  }
}

export interface FilesTabContext {
  api: StudioApiClient;
  cache: RunFileCache;
  selectedFilePath: string | null;
  onSelectFile: (path: string) => void;
  onFileLoaded: (runId: string, path: string) => void;
}

export function renderFilesTab(
  container: HTMLElement,
  v: DerivedRunView,
  ctx: FilesTabContext
): void {
  const files = v.candidateFiles;
  if (files.length === 0) {
    container.append(el('p', 'studio-body-text', 'No candidate files generated yet.'));
    return;
  }

  let selectedPath = ctx.selectedFilePath;
  if (!selectedPath || !files.some((f) => f.path === selectedPath)) {
    selectedPath = files[0].path;
  }

  const split = el('div', 'files-split');
  const listWrap = el('div', 'studio-card');
  listWrap.append(el('div', 'studio-card-title', `Candidate Output (${files.length} files)`));
  for (const f of files) {
    const btn = el('button', `file-item-btn ${selectedPath === f.path ? 'is-active' : ''}`);
    btn.type = 'button';
    btn.append(el('span', undefined, f.path), el('span', 'mono-badge', `${f.size} B`));
    btn.addEventListener('click', () => {
      ctx.onSelectFile(f.path);
    });
    listWrap.append(btn);
  }
  split.append(listWrap);

  if (selectedPath) {
    const targetPath = selectedPath;
    const targetRunId = v.summary.id;
    const cacheKey = `${targetRunId}::${targetPath}`;
    const viewer = el('div', 'code-viewer-wrap');
    const vHead = el('div', 'code-viewer-head');
    vHead.append(el('span', undefined, targetPath));
    const copyBtn = el('button', 'tactile-btn', 'Copy');
    copyBtn.type = 'button';
    vHead.append(copyBtn);
    const pre = el('pre', 'code-viewer-pre', 'Loading file…');
    viewer.append(vHead, pre);
    split.append(viewer);

    const cached = ctx.cache.get(cacheKey);
    if (cached) {
      pre.textContent =
        cached.content + (cached.truncated ? '\n\n…[file truncated at 256 KB]' : '');
      copyBtn.addEventListener('click', () => {
        void navigator.clipboard?.writeText(cached.content);
        copyBtn.textContent = 'Copied!';
      });
    } else {
      ctx.api
        .readCandidateFile(targetRunId, targetPath)
        .then((res) => {
          ctx.cache.set(cacheKey, {
            content: res.content,
            truncated: res.truncated,
            size: res.size,
          });
          ctx.onFileLoaded(targetRunId, targetPath);
        })
        .catch(() => {
          pre.textContent = 'Failed to read file.';
        });
    }
  }

  container.append(split);
}
