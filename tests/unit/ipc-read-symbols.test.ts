// Card 2.13 RED at 3615a507d4dc. No Electron launch or real asset roots.
import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RootsResult } from '../../electron/assets/config.ts';
import type { AssetStore, ImageAsset } from '../../electron/assets/store.ts';
import type { AppInfo } from '../../src/shared/ipc.ts';

const mock = vi.hoisted(() => ({
  handle: vi.fn(), expose: vi.fn(), invoke: vi.fn(), fromWebContents: vi.fn(),
  resolveRoots: vi.fn(), createAssetStore: vi.fn(),
}));
vi.mock('electron', () => ({
  ipcMain: { handle: mock.handle }, dialog: {}, BrowserWindow: { fromWebContents: mock.fromWebContents },
  contextBridge: { exposeInMainWorld: mock.expose }, ipcRenderer: { invoke: mock.invoke },
}));
vi.mock('../../electron/assets/config.ts', async importOriginal => ({
  ...await importOriginal<typeof import('../../electron/assets/config.ts')>(), resolveRoots: mock.resolveRoots,
}));
vi.mock('../../electron/assets/store.ts', async importOriginal => ({
  ...await importOriginal<typeof import('../../electron/assets/store.ts')>(), createAssetStore: mock.createAssetStore,
}));
import { registerIpc } from '../../electron/ipc.ts';
import { AssetStoreError } from '../../electron/assets/store.ts';
import { assetKey, resolveRef } from '../../src/core/assets/resolve.ts';
import { validatePng } from '../../src/core/assets/png.ts';
import { makePng } from '../helpers/pck-synthetic.ts';

const channel = 'app:read-symbols';
const ref = (name: string) => `user://assets/synthetic/${name}`;
const absent: RootsResult = { install: null, userData: null, rejected: [], alsoFound: [] };
const present: RootsResult = { ...absent, userData: { path: '/synthetic-assets', origin: 'env' } };
const editor = 'georama://app/index.html';
const bytes = makePng();
const info = validatePng(bytes);
function image(reference: string, payload = bytes): ImageAsset {
  const asset = resolveRef('symbol', reference);
  return { key: assetKey(asset), ref: asset, info, bytes: payload };
}
function fixture(read: AssetStore['readImage'] = async (_kind, reference) => image(reference)) {
  const store = { readImage: vi.fn(read), close: vi.fn(async () => undefined) };
  mock.createAssetStore.mockResolvedValue(store);
  const window = new EventEmitter();
  mock.fromWebContents.mockReturnValue(window);
  const frame = { url: editor, parent: null };
  const sender = { mainFrame: frame };
  const event = { sender, senderFrame: frame };
  registerIpc(() => ({ id: 'georama' }) as AppInfo, () => sender as never, editor);
  function invoke(input: unknown, source: unknown = event): unknown {
    const registered = mock.handle.mock.calls.find(([name]) => name === channel);
    expect(registered, `${channel} must be registered by registerIpc`).toBeDefined();
    if (!registered) throw new Error(`missing IPC registration ${channel}`);
    return registered[1](source, input);
  }
  return { invoke, window, store };
}
function heldReads() {
  const pending = new Map<string, () => void>();
  let peak = 0;
  let closed = false;
  const read: AssetStore['readImage'] = async (_kind, reference) => {
    if (closed) throw new AssetStoreError('CLOSED', 'synthetic close');
    if (pending.size === 4) throw new AssetStoreError('BUSY', 'synthetic overbooking');
    return new Promise<ImageAsset>(resolve => {
      pending.set(reference, () => { pending.delete(reference); resolve(image(reference)); });
      peak = Math.max(peak, pending.size);
    });
  };
  function settle(reference: string) {
    const finish = pending.get(reference);
    expect(finish).toBeDefined();
    finish?.();
  }
  return { read, pending, settle, peak: () => peak, markClosed: () => { closed = true; } };
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.resetModules();
  mock.resolveRoots.mockResolvedValue(present);
});
afterEach(() => { vi.unstubAllEnvs(); });

describe('app:read-symbols in the registered bridge', () => {
  it('V9 rejects untrusted senders synchronously and rejects malformed request shapes before opening a store', async () => {
    const { invoke, store } = fixture();
    expect(() => invoke([ref('valid')], { senderFrame: null })).toThrow('untrusted sender');
    const sparse: unknown[] = new Array(2); // a hole in the array: `every` skips it, so it must be refused by its own check
    sparse[0] = ref('valid');
    for (const input of [{}, [1], Array.from({ length: 4097 }, (_, i) => ref(`r${i}`)), ['x'.repeat(513)], sparse]) {
      expect(await invoke(input)).toEqual({ ok: false, code: 'input' });
    }
    expect(mock.createAssetStore).not.toHaveBeenCalled();
    expect(store.readImage).not.toHaveBeenCalled();
  });

  it('V10 reports both root flags false and returns root codes with no images', async () => {
    mock.resolveRoots.mockResolvedValue(absent);
    const { invoke } = fixture(async () => { throw new AssetStoreError('ROOT', 'synthetic absent root'); });
    const refs = [ref('one'), 'res://sprites/two'];
    expect(await invoke(refs)).toEqual({ ok: true, install: false, userData: false, images: [],
      failed: refs.map(reference => ({ reference, code: 'root' })) });
    expect(mock.createAssetStore).toHaveBeenCalledWith({});  // no root found: the store is asked for none
  });

  it('V11 maps read and reference failures to exact code-only rows', async () => {
    const { invoke } = fixture(async (_kind, reference) => {
      resolveRef('symbol', reference);
      throw new Error('synthetic read failure includes a diagnostic');
    });
    const missing = ref('absent');
    expect(await invoke([missing, 'invalid'])).toEqual({ ok: true, install: false, userData: true, images: [],
      failed: [{ reference: missing, code: 'read' }, { reference: 'invalid', code: 'ref' }] });
    expect(mock.createAssetStore).toHaveBeenCalledWith({ userDataRoot: '/synthetic-assets' });  // the root found is the root handed on
  });

  it('V12 admits the byte limit exactly and gives a later image that would exceed the total the limit code', async () => {
    const limit = new Uint8Array(2 ** 26);
    const first = ref('cap');
    const later = ref('subsequent');
    const { invoke } = fixture(async (_kind, reference) => image(reference, reference === first ? limit : bytes));
    const result = await invoke([first, later]) as { ok: boolean; images: { reference: string; bytes: Uint8Array }[]; failed: unknown[] };
    expect(result.ok).toBe(true);
    expect(result.images.map(row => [row.reference, row.bytes.byteLength])).toEqual([[first, 2 ** 26]]);
    expect(result.failed).toEqual([{ reference: later, code: 'limit' }]);
  });

  it('V13 exposes the exact viewer surface and adds the cache-proof flag only for the test surface', async () => {
    vi.stubEnv('GEORAMA_E2E', '0');
    vi.stubEnv('GEORAMA_VIEWER', '1');
    await import('../../electron/preload.ts');
    const viewer = mock.expose.mock.calls.find(([name]) => name === 'georamaViewer')?.[1];
    expect(Object.keys(viewer).sort()).toEqual(['openMap', 'readSymbols', 'saveMap', 'savePng', 'setDirty']);
    const refs = [ref('visible')];
    await viewer.readSymbols(refs);
    expect(mock.invoke).toHaveBeenCalledExactlyOnceWith(channel, refs);
    expect(mock.expose.mock.calls.map(([name]) => name)).not.toContain('georamaTest');
    mock.expose.mockClear();
    vi.resetModules();
    vi.stubEnv('GEORAMA_E2E', '1');
    vi.stubEnv('GEORAMA_VIEWER_SYMBOLCACHE', '1');
    await import('../../electron/preload.ts');
    const surface = mock.expose.mock.calls.find(([name]) => name === 'georamaTest')?.[1];
    expect(Object.keys(surface).sort()).toEqual(['labelCacheProof', 'mapPath', 'openPath', 'saveMap',
      'symbolCacheProof', 'syntheticBox', 'syntheticLabel']);
    expect(surface.symbolCacheProof).toBe(true);
  });

  it('V14 characterizes the unchanged app-info surface, also pinned by the existing smoke probe', async () => {
    vi.stubEnv('GEORAMA_E2E', '0');
    await import('../../electron/preload.ts');
    const bridge = mock.expose.mock.calls.find(([name]) => name === 'georama')?.[1];
    expect(Object.keys(bridge)).toEqual(['getAppInfo']);
  });

  it('V20 holds four slots, then reports a read scheduled after the store closes as closed', async () => {
    const gate = heldReads();
    const { invoke, store } = fixture(gate.read);
    const refs = ['a', 'b', 'c', 'd', 'e'].map(ref);
    const result = invoke(refs);
    await vi.waitFor(() => expect([...gate.pending.keys()]).toEqual(refs.slice(0, 4)));
    gate.markClosed();
    for (const first of refs.slice(0, 4)) gate.settle(first);
    expect(await result).toEqual({ ok: true, install: false, userData: true, images: refs.slice(0, 4).map(reference => ({ reference, bytes })),
      failed: [{ reference: refs[4], code: 'closed' }] });
    expect(store.readImage).toHaveBeenCalledTimes(5);
    expect(gate.peak()).toBe(4);
  });

  it('V21 drops the superseded queue and waits for all old slots before reading the new request', async () => {
    const gate = heldReads();
    const { invoke, store } = fixture(gate.read);
    const refs = ['old-a', 'old-b', 'old-c', 'old-d', 'never-scheduled'].map(ref);
    const next = ref('valid-not-in-map');
    const invalid = 'user://assets/synthetic/./symbol';
    const older = invoke(refs);
    await vi.waitFor(() => expect([...gate.pending.keys()]).toEqual(refs.slice(0, 4)));
    const newer = invoke([invalid, next]);
    for (const first of refs.slice(0, 3)) gate.settle(first);
    await new Promise<void>(resolve => setImmediate(resolve));
    expect([...gate.pending.keys()]).toEqual([refs[3]]);
    expect(store.readImage.mock.calls.map(call => call[1])).toEqual(refs.slice(0, 4));
    gate.settle(refs[3]);
    await vi.waitFor(() => expect([...gate.pending.keys()]).toEqual([next]));
    gate.settle(next);
    expect(await older).toEqual({ ok: false, code: 'superseded' });
    expect(await newer).toEqual({ ok: true, install: false, userData: true, images: [{ reference: next, bytes }],
      failed: [{ reference: invalid, code: 'ref' }] });
    expect(store.readImage.mock.calls.map(call => call[1])).toEqual([...refs.slice(0, 4), next]);
    expect(gate.peak()).toBe(4);
  });

  it('V28 shares one lazily opened store and closes it exactly once with the window', async () => {
    const { invoke, store, window } = fixture();
    expect(mock.createAssetStore).not.toHaveBeenCalled();
    let finish: (value: typeof store) => void = () => { throw new Error('store opener not called'); };
    const opening = new Promise<typeof store>(resolve => { finish = resolve; });
    mock.createAssetStore.mockReturnValue(opening);
    const a = invoke([ref('first')]);
    const b = invoke([ref('second')]);
    await vi.waitFor(() => expect(mock.createAssetStore).toHaveBeenCalledTimes(1));
    expect(store.readImage).not.toHaveBeenCalled();
    finish(store);
    expect(await a).toEqual({ ok: false, code: 'superseded' });
    expect(await b).toMatchObject({ ok: true, images: [{ reference: ref('second'), bytes }] });
    expect(mock.createAssetStore).toHaveBeenCalledTimes(1);
    window.emit('closed');
    await vi.waitFor(() => expect(store.close).toHaveBeenCalledTimes(1));
  });

  it('V28b reports an opener rejection for all callers without retrying', async () => {
    const { invoke, store } = fixture();
    mock.createAssetStore.mockRejectedValue(new Error('synthetic unreadable install'));
    const expected = { ok: false, code: 'store' };
    expect(await Promise.all([invoke([ref('a')]), invoke([ref('b')])])).toEqual([expected, expected]);
    expect(await invoke([ref('c')])).toEqual(expected);
    expect(mock.createAssetStore).toHaveBeenCalledTimes(1);
    expect(store.readImage).not.toHaveBeenCalled();
  });
});
