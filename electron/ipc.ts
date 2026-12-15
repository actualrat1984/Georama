import { BrowserWindow, dialog, ipcMain } from 'electron';
import type { IpcMainInvokeEvent, WebContents } from 'electron';
import { link, mkdtemp, open, readFile, rm, stat, writeFile, type FileHandle } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import {
  IPC,
  MAX_MAP_FILE_BYTES,
  refusalFor,
  type AppInfo,
  type OpenMapResult,
  type OpenRefusal,
  type ReadSymbolsResult,
  type SaveMapResult,
  type SavePngResult,
  type SetDirtyResult,
  type SymbolReadCode,
} from '../src/shared/ipc.ts';
import { resolveRef } from '../src/core/assets/resolve.ts';
import { configFilePath, parseConfig, resolveRoots, type GeoramaConfig } from './assets/config.ts';
import { AssetStoreError, createAssetStore, type AssetStore } from './assets/store.ts';
import { isEditorDocument } from './navigation-guard.ts';
import { createUnsavedGuard, type UnsavedGuard } from './unsaved.ts';

/** Evaluate current authority on every invocation; never trust a resource origin. */
export function isTrustedSender(event: Pick<IpcMainInvokeEvent, 'sender' | 'senderFrame'>, expectedWebContents: WebContents | null, editorUrl: string): boolean {
  const frame = event.senderFrame;
  return expectedWebContents !== null && event.sender === expectedWebContents
    && frame !== null && frame !== undefined && frame === expectedWebContents.mainFrame
    && !frame.parent && isEditorDocument(frame.url, editorUrl);
}

type MapCheck = { ok: true; size: number } | { ok: false; code: 'read' | OpenRefusal };

/** The pre-read check: stat, the file test and refusalFor. No bytes are read here. */
async function checkMap(file: string): Promise<MapCheck> {
  try {
    const info = await stat(file);
    if (!info.isFile()) return { ok: false, code: 'read' };
    const refusal = refusalFor(basename(file), info.size);
    if (refusal !== null) return { ok: false, code: refusal };
    return { ok: true, size: info.size };
  } catch {
    return { ok: false, code: 'read' };
  }
}

/** The read, after checkMap has passed. A size change between the two steps is a read failure. */
async function readMapBytes(file: string, size: number): Promise<OpenMapResult> {
  try {
    const bytes = new Uint8Array(await readFile(file));
    if (bytes.byteLength !== size) return { cancelled: false, ok: false, code: 'read' };
    return { cancelled: false, ok: true, name: basename(file), bytes };
  } catch {
    return { cancelled: false, ok: false, code: 'read' };
  }
}

/** Read one map for the viewer. The path is always the one this process chose, never the renderer's. */
async function readMapForViewer(file: string): Promise<OpenMapResult> {
  const checked = await checkMap(file);
  if (!checked.ok) return { cancelled: false, ok: false, code: checked.code };
  return readMapBytes(file, checked.size);
}

/** A save name the dialog may start from: one segment, .png, nothing from the map's own path. */
function suggestedPngName(value: unknown): string {
  const raw = typeof value === 'string' && value.length > 0 ? basename(value) : 'view.png';
  return raw.toLowerCase().endsWith('.png') ? raw : `${raw}.png`;
}

/** Use only the suggested basename; the extension is checked on the chosen name. */
function suggestedMapName(value: unknown): string {
  const name = typeof value === 'string' ? basename(value) : '';
  return name === '' || name === '.' || name === '..' ? 'map.wonderdraft_map' : name;
}

/** Bytes a map save may write: a Uint8Array of one to MAX_MAP_FILE_BYTES bytes. */
function isMapBytes(value: unknown): value is Uint8Array {
  return value instanceof Uint8Array && value.byteLength > 0 && value.byteLength <= MAX_MAP_FILE_BYTES;
}

function errorCode(error: unknown): unknown {
  return typeof error === 'object' && error !== null && 'code' in error ? (error as { code?: unknown }).code : undefined;
}

/**
 * Exclusive create: the name must not exist as any kind of entry (file, hard link,
 * symbolic link, dangling link). Nothing existing is opened, changed or removed.
 */
async function createNewFile(path: string, bytes: Uint8Array): Promise<'saved' | 'exists' | 'write'> {
  let handle: FileHandle | undefined;
  let outcome: 'saved' | 'exists' | 'write' = 'saved';
  try {
    handle = await open(path, 'wx');
    await handle.writeFile(bytes);
  } catch (error) {
    outcome = errorCode(error) === 'EEXIST' ? 'exists' : 'write';
  } finally {
    if (handle !== undefined) {
      try {
        await handle.close();
      } catch {
        if (outcome === 'saved') outcome = 'write';
      }
    }
  }
  return outcome;
}

function toSaveMapResult(outcome: 'saved' | 'exists' | 'write'): SaveMapResult {
  return outcome === 'saved' ? { saved: true } : { saved: false, code: outcome };
}

/** The open dialog, the pre-read check, the discard question, then the read. Called only after the sender check has passed. */
async function openMapFlow(unsaved: UnsavedGuard): Promise<OpenMapResult> {
  const picked = await dialog.showOpenDialog({
    properties: ['openFile'],
    filters: [{ name: 'Wonderdraft map', extensions: ['wonderdraft_map'] }],
  });
  if (picked.canceled || picked.filePaths.length === 0) return { cancelled: true } satisfies OpenMapResult;
  const file = picked.filePaths[0];
  const checked = await checkMap(file);
  if (!checked.ok) return { cancelled: false, ok: false, code: checked.code } satisfies OpenMapResult;
  // confirmDiscard resolves true without asking when the guard is clean.
  if (!(await unsaved.confirmDiscard())) return { cancelled: true } satisfies OpenMapResult;
  return readMapBytes(file, checked.size);
}

/** The save dialog and the write. Called only after the sender and input checks have passed. */
async function savePngFlow(bytes: Uint8Array, suggestion: unknown): Promise<SavePngResult> {
  const picked = await dialog.showSaveDialog({
    defaultPath: suggestedPngName(suggestion),
    filters: [{ name: 'PNG image', extensions: ['png'] }],
  });
  if (picked.canceled || picked.filePath === undefined || picked.filePath.length === 0) {
    return { saved: false, code: 'cancel' } satisfies SavePngResult;
  }
  try {
    await writeFile(picked.filePath, bytes);
    return { saved: true } satisfies SavePngResult;
  } catch {
    return { saved: false, code: 'write' } satisfies SavePngResult;
  }
}

/**
 * Test hook only: stage the bytes in a private directory beside the target, then publish them with one
 * no-replace link. A failure before publication leaves the requested name absent; an existing name is
 * never opened, changed or removed. Cleanup never decides the outcome.
 */
async function stagedCreate(path: string, bytes: Uint8Array): Promise<'saved' | 'exists' | 'write'> {
  let stage: string;
  try {
    stage = await mkdtemp(join(dirname(path), '.georama-save-'));
  } catch {
    return 'write';
  }
  let outcome: 'saved' | 'exists' | 'write' = 'write';
  try {
    const file = join(stage, 'bytes');
    let handle: FileHandle | undefined;
    let staged = false;
    try {
      handle = await open(file, 'wx', 0o600);
      await handle.writeFile(bytes);
      staged = true;
    } catch {
      staged = false;
    } finally {
      if (handle !== undefined) {
        try {
          await handle.close();
        } catch {
          staged = false;
        }
      }
    }
    if (staged) {
      try {
        await link(file, path);
        outcome = 'saved';
      } catch (error) {
        outcome = errorCode(error) === 'EEXIST' ? 'exists' : 'write';
      }
    }
  } finally {
    try {
      await rm(stage, { recursive: true, force: true });
    } catch {
      // Residue stays in the owned stage; the decided outcome stands.
    }
  }
  return outcome;
}

/** The save dialog, the extension rule and the exclusive create. Called only after the sender and input checks have passed. */
async function saveMapFlow(bytes: Uint8Array, suggestion: unknown): Promise<SaveMapResult> {
  const picked = await dialog.showSaveDialog({
    defaultPath: suggestedMapName(suggestion),
    filters: [{ name: 'Wonderdraft map', extensions: ['wonderdraft_map'] }],
  });
  if (picked.canceled || picked.filePath === undefined || picked.filePath.length === 0) {
    return { saved: false, code: 'cancel' } satisfies SaveMapResult;
  }
  if (!basename(picked.filePath).toLowerCase().endsWith('.wonderdraft_map')) {
    return { saved: false, code: 'ext' } satisfies SaveMapResult;
  }
  return toSaveMapResult(await createNewFile(picked.filePath, bytes));
}

/** Limits of `app:read-symbols` (D1): request shape, reads in the store at once, and bytes returned. */
const SYMBOL_REQUEST_MAX = 4096;
const SYMBOL_REFERENCE_MAX_CHARS = 512;
const SYMBOL_READ_SLOTS = 4;
const SYMBOL_RETURN_MAX_BYTES = 2 ** 26;

function isSymbolRequest(value: unknown): value is readonly string[] {
  if (!Array.isArray(value) || value.length > SYMBOL_REQUEST_MAX) return false;
  // An index loop, not `every`: `every` skips the holes of a sparse array, and a hole would pass as a reference.
  for (let i = 0; i < value.length; i += 1) {
    const item: unknown = value[i];
    if (typeof item !== 'string' || item.length > SYMBOL_REFERENCE_MAX_CHARS) return false;
  }
  return true;
}

interface OpenedSymbolStore {
  readonly store: AssetStore;
  readonly install: boolean;
  readonly userData: boolean;
}

interface SymbolWindowState {
  /** The one creation of this window's store; resolves to null when the creation failed, and is never retried. */
  opening: Promise<OpenedSymbolStore | null> | null;
  generation: number;
  /** Reads already started in the store, which a newer call waits out so the store's own limit holds. */
  readonly inflight: Set<Promise<void>>;
}

const symbolStates = new WeakMap<object, SymbolWindowState>();

async function readConfigFile(env: Readonly<Record<string, string | undefined>>, home: string): Promise<GeoramaConfig> {
  try {
    return parseConfig(await readFile(configFilePath(env, home), 'utf8'));
  } catch {
    return {};
  }
}

async function openSymbolStore(): Promise<OpenedSymbolStore | null> {
  try {
    const env = process.env;
    const home = homedir();
    const roots = await resolveRoots({ env, home, config: await readConfigFile(env, home) });
    const options: { installRoot?: string; userDataRoot?: string } = {};
    if (roots.install !== null) options.installRoot = roots.install.path;
    if (roots.userData !== null) options.userDataRoot = roots.userData.path;
    const store = await createAssetStore(options);
    return { store, install: roots.install !== null, userData: roots.userData !== null };
  } catch {
    return null;
  }
}

function symbolStateFor(window: BrowserWindow): SymbolWindowState {
  const known = symbolStates.get(window);
  if (known !== undefined) return known;
  const state: SymbolWindowState = { opening: null, generation: 0, inflight: new Set() };
  symbolStates.set(window, state);
  window.once('closed', () => {
    symbolStates.delete(window);
    state.generation += 1;
    const opening = state.opening;
    if (opening !== null) void opening.then(opened => opened?.store.close()).catch(() => undefined);
  });
  return state;
}

function readFailureCode(error: unknown): SymbolReadCode {
  if (error instanceof AssetStoreError) {
    if (error.code === 'ROOT') return 'root';
    if (error.code === 'CLOSED') return 'closed';
  }
  return 'read';
}

type SymbolRow = { readonly image: { readonly reference: string; readonly bytes: Uint8Array } } | { readonly code: SymbolReadCode };

/**
 * One call of `app:read-symbols`. A newer call supersedes an older one: the older call starts no further
 * read, and the newer one starts its first read only when every read already in the store has settled.
 */
async function readSymbols(window: BrowserWindow, references: readonly string[]): Promise<ReadSymbolsResult> {
  const state = symbolStateFor(window);
  state.generation += 1;
  const mine = state.generation;
  state.opening ??= openSymbolStore();
  const opened = await state.opening;
  if (opened === null) return { ok: false, code: 'store' };
  if (state.generation !== mine) return { ok: false, code: 'superseded' };
  while (state.inflight.size > 0) {
    await Promise.all([...state.inflight]);
    if (state.generation !== mine) return { ok: false, code: 'superseded' };
  }

  const rows: (SymbolRow | undefined)[] = new Array(references.length);
  let next = 0;
  let returned = 0;
  const worker = async (): Promise<void> => {
    for (;;) {
      if (state.generation !== mine) return;
      const index = next;
      next += 1;
      if (index >= references.length) return;
      const reference = references[index] as string;
      try {
        resolveRef('symbol', reference);
      } catch {
        rows[index] = { code: 'ref' };
        continue;
      }
      const done = (async (): Promise<SymbolRow> => {
        try {
          const asset = await opened.store.readImage('symbol', reference);
          return { image: { reference, bytes: asset.bytes } };
        } catch (error) {
          return { code: readFailureCode(error) };
        }
      })();
      const tracked: Promise<void> = done.then(() => { state.inflight.delete(tracked); });
      state.inflight.add(tracked);
      const row = await done;
      if ('image' in row) {
        if (returned + row.image.bytes.byteLength > SYMBOL_RETURN_MAX_BYTES) {
          rows[index] = { code: 'limit' };
        } else {
          returned += row.image.bytes.byteLength;
          rows[index] = row;
        }
      } else {
        rows[index] = row;
      }
    }
  };
  await Promise.all(Array.from({ length: SYMBOL_READ_SLOTS }, worker));
  if (state.generation !== mine) return { ok: false, code: 'superseded' };

  const images: { reference: string; bytes: Uint8Array }[] = [];
  const failed: { reference: string; code: SymbolReadCode }[] = [];
  references.forEach((reference, index) => {
    const row = rows[index];
    if (row !== undefined && 'image' in row) images.push(row.image);
    else failed.push({ reference, code: row?.code ?? 'read' });
  });
  return { ok: true, install: opened.install, userData: opened.userData, images, failed };
}

export function registerIpc(
  info: () => AppInfo,
  expectedWebContents: () => WebContents | null,
  editorUrl: string,
  unsaved: UnsavedGuard = createUnsavedGuard(async () => false),
): void {
  // Every handler below refuses an untrusted sender synchronously, before any async work,
  // so a rejected event never reaches a provider and never starts a dialog.
  const trusted = (event: IpcMainInvokeEvent): boolean =>
    isTrustedSender(event, expectedWebContents(), editorUrl);

  ipcMain.handle(IPC.getInfo, event => {
    if (!trusted(event)) throw new Error('untrusted sender');
    return info();
  });

  ipcMain.handle(IPC.openMap, event => {
    if (!trusted(event)) throw new Error('untrusted sender');
    return openMapFlow(unsaved);
  });

  ipcMain.handle(IPC.savePng, (event, bytes: unknown, suggestion: unknown) => {
    if (!trusted(event)) throw new Error('untrusted sender');
    if (!(bytes instanceof Uint8Array) || bytes.byteLength === 0) {
      return { saved: false, code: 'input' } satisfies SavePngResult;
    }
    return savePngFlow(bytes, suggestion);
  });

  ipcMain.handle(IPC.testOpenMap, (event, path: unknown) => {
    if (!trusted(event)) throw new Error('untrusted sender');
    if (process.env.GEORAMA_E2E !== '1' || process.env.GEORAMA_VIEWER !== '1') {
      throw new Error('test surface is not available');
    }
    const allowed = process.env.GEORAMA_VIEWER_MAP;
    if (typeof path !== 'string' || allowed === undefined || path !== allowed) {
      throw new Error('test surface accepts one path');
    }
    return readMapForViewer(allowed);
  });

  ipcMain.handle(IPC.saveMap, (event, bytes: unknown, suggestion: unknown) => {
    if (!trusted(event)) throw new Error('untrusted sender');
    if (!isMapBytes(bytes)) return { saved: false, code: 'input' } satisfies SaveMapResult;
    return saveMapFlow(bytes, suggestion);
  });

  ipcMain.handle(IPC.setDirty, (event, dirty: unknown) => {
    if (!trusted(event)) throw new Error('untrusted sender');
    return (unsaved.set(dirty) ? { ok: true } : { ok: false }) satisfies SetDirtyResult;
  });

  ipcMain.handle(IPC.testSaveMap, (event, bytes: unknown) => {
    if (!trusted(event)) throw new Error('untrusted sender');
    if (process.env.GEORAMA_E2E !== '1' || process.env.GEORAMA_VIEWER !== '1') {
      throw new Error('test surface is not available');
    }
    const target = process.env.GEORAMA_VIEWER_SAVE;
    if (target === undefined || target.length === 0) throw new Error('test surface accepts one path');
    if (!isMapBytes(bytes)) return { saved: false, code: 'input' } satisfies SaveMapResult;
    return stagedCreate(target, bytes).then(toSaveMapResult);
  });

  ipcMain.handle(IPC.readSymbols, (event, references: unknown) => {
    if (!trusted(event)) throw new Error('untrusted sender');
    if (!isSymbolRequest(references)) return { ok: false, code: 'input' } satisfies ReadSymbolsResult;
    const window = BrowserWindow.fromWebContents(event.sender);
    if (window === null) return { ok: false, code: 'store' } satisfies ReadSymbolsResult;
    return readSymbols(window, references);
  });
}
