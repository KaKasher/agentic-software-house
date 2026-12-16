import type { LoadedVoxelAsset, VoxelBox } from '../types/studio';

interface RawVoxelAssetJson {
  voxW: number;
  voxL: number;
  voxH: number;
  canvasW?: number;
  canvasH?: number;
  zMidRef?: number;
  pyBase?: number;
  fxStart: number;
  palette: [number, number, number, number][];
  creaseMap: number[];
  actions: Record<string, [number, number, number, number, number, number, string][]>;
}

const ASSET_CONCURRENCY = 6;

function deriveAssetId(url: string): string {
  return url
    .replace(/^\/?assets\//, '')
    .replace(/_voxels\.json(?:\?.*)?$/, '');
}

function base64ToUint8Array(b64: string): Uint8Array<ArrayBuffer> {
  const bin = atob(b64);
  const len = bin.length;
  const bytes = new Uint8Array(new ArrayBuffer(len));
  for (let i = 0; i < len; i++) {
    bytes[i] = bin.charCodeAt(i);
  }
  return bytes;
}

/**
 * Inflates a raw-deflate base64-encoded voxel frame payload using the native
 * browser DecompressionStream('deflate-raw') API without external libraries.
 */
async function inflateDeflateRawBase64(b64: string): Promise<Uint8Array> {
  const compressed = base64ToUint8Array(b64);
  const stream = new Blob([compressed])
    .stream()
    .pipeThrough(new DecompressionStream('deflate-raw'));
  const arrayBuffer = await new Response(stream).arrayBuffer();
  return new Uint8Array(arrayBuffer);
}

/**
 * Fetches, inflates, and caches compiled `*_voxels.json` assets by URL.
 */
export class VoxelAssetStore {
  private readonly cache = new Map<string, LoadedVoxelAsset>();
  private readonly inflight = new Map<string, Promise<LoadedVoxelAsset>>();
  private readonly embeddedAssets?: Record<string, RawVoxelAssetJson>;

  constructor() {
    const embedded = globalThis.document?.getElementById('duck-demo-voxels')?.textContent;
    if (embedded) this.embeddedAssets = JSON.parse(embedded) as Record<string, RawVoxelAssetJson>;
  }

  /**
   * Fetches and inflates all unique URLs in parallel (bounded concurrency per
   * asset, parallelized frame inflation within each asset), reporting progress
   * as each unique asset becomes ready.
   */
  async loadAll(
    urls: string[],
    onProgress?: (loaded: number, total: number) => void
  ): Promise<void> {
    const uniqueUrls: string[] = [];
    const seen = new Set<string>();
    for (const url of urls) {
      if (!seen.has(url)) {
        seen.add(url);
        uniqueUrls.push(url);
      }
    }

    const total = uniqueUrls.length;
    if (total === 0) {
      onProgress?.(0, 0);
      return;
    }

    let loaded = 0;
    const toFetch: string[] = [];
    for (const url of uniqueUrls) {
      if (this.cache.has(url)) {
        loaded++;
      } else {
        toFetch.push(url);
      }
    }

    if (loaded > 0) {
      onProgress?.(loaded, total);
    }

    if (toFetch.length === 0) {
      return;
    }

    let cursor = 0;
    const workerCount = Math.min(ASSET_CONCURRENCY, toFetch.length);

    const runWorker = async (): Promise<void> => {
      while (cursor < toFetch.length) {
        const idx = cursor++;
        const url = toFetch[idx];
        await this.loadOne(url);
        loaded++;
        onProgress?.(loaded, total);
      }
    };

    const workers: Promise<void>[] = [];
    for (let i = 0; i < workerCount; i++) {
      workers.push(runWorker());
    }
    await Promise.all(workers);
  }

  /**
   * Fetches and inflates a single voxel asset URL, deduplicating concurrent
   * requests for the same URL.
   */
  async loadOne(url: string): Promise<LoadedVoxelAsset> {
    const cached = this.cache.get(url);
    if (cached) return cached;

    const existing = this.inflight.get(url);
    if (existing) return existing;

    const promise = this.fetchAndInflate(url)
      .then((asset) => {
        this.cache.set(url, asset);
        this.inflight.delete(url);
        return asset;
      })
      .catch((err) => {
        this.inflight.delete(url);
        throw err;
      });

    this.inflight.set(url, promise);
    return promise;
  }

  get(url: string): LoadedVoxelAsset | undefined {
    return this.cache.get(url);
  }

  has(url: string): boolean {
    return this.cache.has(url);
  }

  private async fetchAndInflate(url: string): Promise<LoadedVoxelAsset> {
    const raw = await this.readAsset(url);

    const actions: Record<string, VoxelBox[]> = {};
    const actionEntries = Object.entries(raw.actions);

    await Promise.all(
      actionEntries.map(async ([actionName, encodedFrames]) => {
        actions[actionName] = await Promise.all(
          encodedFrames.map(async ([x0, y0, z0, w, l, h, b64]) => ({
            x0,
            y0,
            z0,
            w,
            l,
            h,
            data: await inflateDeflateRawBase64(b64),
          }))
        );
      })
    );

    return {
      id: deriveAssetId(url),
      url,
      voxW: raw.voxW,
      voxL: raw.voxL,
      voxH: raw.voxH,
      canvasW: raw.canvasW ?? 256,
      canvasH: raw.canvasH ?? 144,
      zMidRef: raw.zMidRef ?? 49.0,
      pyBase: raw.pyBase ?? 79.0,
      fxStart: raw.fxStart,
      palette: raw.palette,
      creaseMap: new Uint8Array(raw.creaseMap),
      actions,
    };
  }

  private async readAsset(url: string): Promise<RawVoxelAssetJson> {
    if (this.embeddedAssets) {
      const asset = this.embeddedAssets[url];
      if (!asset) throw new Error(`Missing embedded voxel asset "${url}"`);
      return asset;
    }

    const response = await fetch(url);
    if (!response.ok) {
      throw new Error(`Failed to fetch voxel asset "${url}": HTTP ${response.status}`);
    }
    return (await response.json()) as RawVoxelAssetJson;
  }
}
