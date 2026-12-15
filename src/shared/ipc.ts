export const IPC = {
  getInfo: 'app:get-info',
  openMap: 'app:open-map',
  savePng: 'app:save-png',
  testOpenMap: 'test:open-map',
  saveMap: 'app:save-map',
  setDirty: 'app:set-dirty',
  testSaveMap: 'test:save-map',
  readSymbols: 'app:read-symbols',
} as const;

export interface AppInfo {
  name: string;
  id: string;
  version: string;
  electron: string;
  chrome: string;
  node: string;
  platform: string;
  e2e: boolean;
}

/** The shell's own file-size bound. WD_LIMITS bounds structure, not bytes. */
export const MAX_MAP_FILE_BYTES = 512 * 1024 * 1024;

export type OpenRefusal = 'ext' | 'empty' | 'size';

/**
 * The pre-read refusal: null means "go ahead", anything else is the reason not to.
 * Shared so the main process and the renderer apply one rule, not two.
 */
export function refusalFor(name: string, byteLength: number): OpenRefusal | null {
  if (!Number.isSafeInteger(byteLength) || byteLength < 0 || byteLength > MAX_MAP_FILE_BYTES) {
    return 'size';
  }
  if (byteLength === 0) return 'empty';
  if (!name.toLowerCase().endsWith('.wonderdraft_map')) return 'ext';
  return null;
}

export type OpenMapResult =
  | { cancelled: true }
  | { cancelled: false; ok: true; name: string; bytes: Uint8Array }
  | { cancelled: false; ok: false; code: OpenRefusal | 'read' };

export type SavePngResult =
  | { saved: true }
  | { saved: false; code: 'cancel' | 'input' | 'write' };

export type SaveMapResult =
  | { saved: true }
  | { saved: false; code: 'cancel' | 'input' | 'ext' | 'exists' | 'write' };

export type SetDirtyResult = { ok: true } | { ok: false };

export type SymbolReadCode = 'ref' | 'root' | 'closed' | 'read' | 'limit';

export type ReadSymbolsResult =
  | {
    readonly ok: true;
    readonly install: boolean;
    readonly userData: boolean;
    readonly images: readonly { readonly reference: string; readonly bytes: Uint8Array }[];
    readonly failed: readonly { readonly reference: string; readonly code: SymbolReadCode }[];
  }
  | { readonly ok: false; readonly code: 'input' | 'store' | 'superseded' };

export interface GeoramaApi {
  getAppInfo(): Promise<AppInfo>;
}

/** The viewer's file calls: their own surface, so window.georama stays getAppInfo-only. */
export interface ViewerApi {
  openMap(): Promise<OpenMapResult>;
  savePng(bytes: Uint8Array, suggestedName: string): Promise<SavePngResult>;
  saveMap(bytes: Uint8Array, suggestedName: string): Promise<SaveMapResult>;
  setDirty(dirty: boolean): Promise<SetDirtyResult>;
  readSymbols(references: readonly string[]): Promise<ReadSymbolsResult>;
}

/** Present only when both e2e flags are set; it is the shell's only test surface. */
export interface GeoramaTestApi {
  readonly mapPath: string;
  /** "left,top,right,bottom" in map units: a synthetic border for the orientation window. */
  readonly syntheticBox: string;
  /** "x,y,size" in map units: a synthetic label for the label-pass window. */
  readonly syntheticLabel: string;
  /** Test-only (card 2.2 label-cache proof): set only by the hidden LABELCACHE mode. */
  readonly labelCacheProof?: boolean;
  readonly symbolCacheProof?: boolean;
  openPath(path: string): Promise<OpenMapResult>;
  saveMap(bytes: Uint8Array): Promise<SaveMapResult>;
}
