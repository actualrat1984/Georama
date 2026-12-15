// Card 2.12 v1j, I1–I12: main-process contract with a mocked dialog and synthetic temporary files.
// The static unsaved.ts import is deliberately absent at the S4 base.
import { link, lstat, mkdir, mkdtemp, open, readFile, readdir, readlink, rm, symlink, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerIpc } from '../../electron/ipc.ts';
import { createUnsavedGuard } from '../../electron/unsaved.ts';
import { MAX_MAP_FILE_BYTES, type AppInfo } from '../../src/shared/ipc.ts';

type Handler = (event: unknown, ...args: unknown[]) => unknown;
const mocks = vi.hoisted(() => ({
  handle: vi.fn<(channel: string, handler: Handler) => void>(),
  openDialog: vi.fn<() => Promise<{ canceled: boolean; filePaths: string[] }>>(),
  saveDialog: vi.fn<(options: unknown) => Promise<{ canceled: boolean; filePath?: string }>>(),
}));
vi.mock('electron', () => ({
  ipcMain: { handle: mocks.handle },
  dialog: { showOpenDialog: mocks.openDialog, showSaveDialog: mocks.saveDialog },
}));
// Delegate to the real reader unless the test supplies a controlled refusal.
vi.mock('node:fs/promises', async () => {
  const fs = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
  return {
    ...fs,
    readFile: vi.fn(fs.readFile),
    mkdtemp: vi.fn(fs.mkdtemp),
    open: vi.fn(fs.open),
    link: vi.fn(fs.link),
    rm: vi.fn(fs.rm),
  };
});
const real = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
const reader = vi.mocked(readFile);
const editorUrl = 'georama://app/index.html';
const bytes = Uint8Array.of(11, 22, 33);
const originalBytes = Uint8Array.of(7, 8, 9);
let dir: string | undefined;

// Real defaults for the filesystem seams that only the test-hook cases (I13-I20) inject into.
function restoreFs() {
  vi.mocked(mkdtemp).mockReset().mockImplementation(real.mkdtemp as typeof mkdtemp);
  vi.mocked(open).mockReset().mockImplementation(real.open as typeof open);
  vi.mocked(link).mockReset().mockImplementation(real.link as typeof link);
  vi.mocked(rm).mockReset().mockImplementation(real.rm as typeof rm);
}
beforeEach(async () => {
  restoreFs();
  mocks.handle.mockClear();
  mocks.openDialog.mockReset();
  mocks.saveDialog.mockReset();
  reader.mockReset();
  vi.stubEnv('GEORAMA_E2E', undefined);
  vi.stubEnv('GEORAMA_VIEWER', undefined);
  vi.stubEnv('GEORAMA_VIEWER_SAVE', undefined);
  dir = await mkdtemp(join(tmpdir(), 'georama-save-contract-'));
  vi.mocked(mkdtemp).mockClear();
});
afterEach(async () => {
  restoreFs();
  vi.unstubAllEnvs();
  const path = dir;
  dir = undefined;
  if (path !== undefined) await rm(path, { recursive: true, force: true });
});
function folder(): string {
  if (dir === undefined) throw new Error('missing temporary fixture directory');
  return dir;
}
function fixture(discard = false) {
  const ask = vi.fn(async () => discard);
  const guard = createUnsavedGuard(ask);
  const frame = { url: editorUrl, parent: null };
  const contents = { mainFrame: frame };
  const event = { sender: contents, senderFrame: frame };
  const handlers = new Map<string, Handler>();
  mocks.handle.mockImplementation((channel, handler) => { handlers.set(channel, handler); });
  // v1j §5: the approved fourth argument targets the S5 signature, not today's S4 arity.
  Reflect.apply(registerIpc, undefined, [() => ({ id: 'georama' }) as AppInfo, () => contents, editorUrl, guard]);
  function invoke(channel: string, args: unknown[] = [], sender: unknown = event): unknown {
    const handler = handlers.get(channel);
    if (handler === undefined) throw new Error(`unregistered channel: ${channel}`);
    return handler(sender, ...args);
  }
  return { ask, guard, event, invoke };
}
function pickOpen(path: string) {
  mocks.openDialog.mockResolvedValue({ canceled: false, filePaths: [path] });
}
function pickSave(path: string) {
  mocks.saveDialog.mockResolvedValue({ canceled: false, filePath: path });
}
function enableTestSave(path?: string) {
  vi.stubEnv('GEORAMA_E2E', '1');
  vi.stubEnv('GEORAMA_VIEWER', '1');
  vi.stubEnv('GEORAMA_VIEWER_SAVE', path);
}
async function expectBytes(path: string, expected: Uint8Array) {
  expect(new Uint8Array(await real.readFile(path))).toEqual(expected);
}

// All fixtures are disposable and inside folder(); no application or external files are opened.
describe('Save As and dirty-state IPC', () => {
  it('I1 rejects an untrusted event before any dialog', () => {
    const { event, invoke } = fixture();
    const rejected = { ...event, senderFrame: null };
    expect(() => invoke('app:save-map', [bytes, 'world.wonderdraft_map'], rejected)).toThrow('untrusted sender');
    expect(() => invoke('app:set-dirty', [true], rejected)).toThrow('untrusted sender');
    expect(() => invoke('test:save-map', [bytes], rejected)).toThrow('untrusted sender');
    expect(mocks.saveDialog).not.toHaveBeenCalled();
    expect(mocks.openDialog).not.toHaveBeenCalled();
  });

  it('I2 refuses all four invalid inputs without opening a save dialog', async () => {
    const { invoke } = fixture();
    // Owner ruling: the allocation is one byte above the cap; do not touch its contents.
    for (const input of ['text', [], new Uint8Array(0), new Uint8Array(MAX_MAP_FILE_BYTES + 1)]) {
      expect(await invoke('app:save-map', [input, 'world.wonderdraft_map'])).toEqual({ saved: false, code: 'input' });
    }
    expect(mocks.saveDialog).not.toHaveBeenCalled();
  });

  it('I3 reports cancel and creates nothing', async () => {
    const { invoke } = fixture();
    mocks.saveDialog.mockResolvedValue({ canceled: true });
    expect(await invoke('app:save-map', [bytes, 'world.wonderdraft_map'])).toEqual({ saved: false, code: 'cancel' });
    expect(await readdir(folder())).toEqual([]);
  });

  it('I4 refuses a wrong suffix without writing and accepts the uppercase map suffix', async () => {
    const { invoke } = fixture();
    pickSave(join(folder(), 'world.txt'));
    expect(await invoke('app:save-map', [bytes, 'world.wonderdraft_map'])).toEqual({ saved: false, code: 'ext' });
    expect(await readdir(folder())).toEqual([]);
    const uppercase = join(folder(), 'WORLD.WONDERDRAFT_MAP');
    pickSave(uppercase);
    expect(await invoke('app:save-map', [bytes, 'world.wonderdraft_map'])).toEqual({ saved: true });
    await expectBytes(uppercase, bytes);
  });

  it('I5 writes the exact bytes to a new path and starts the dialog from a basename', async () => {
    const { invoke } = fixture();
    const target = join(folder(), 'new.wonderdraft_map');
    pickSave(target);
    const suggestion = join(folder(), 'suggested.wonderdraft_map');
    expect(await invoke('app:save-map', [bytes, suggestion])).toEqual({ saved: true });
    expect(mocks.saveDialog).toHaveBeenCalledWith(expect.objectContaining({
      defaultPath: basename(suggestion),
      filters: [expect.objectContaining({ extensions: ['wonderdraft_map'] })],
    }));
    await expectBytes(target, bytes);
  });

  it('I6 refuses all occupied synthetic filenames, leaving content and links intact', async () => {
    const { invoke } = fixture();
    const original = join(folder(), 'existing.wonderdraft_map');
    const hard = join(folder(), 'hard.wonderdraft_map');
    const soft = join(folder(), 'soft.wonderdraft_map');
    const dangling = join(folder(), 'dangling.wonderdraft_map');
    const absent = join(folder(), 'absent.wonderdraft_map');
    await writeFile(original, originalBytes);
    await link(original, hard);
    await symlink(original, soft, 'file');
    await symlink(absent, dangling, 'file');
    const entries = (await readdir(folder())).sort();
    for (const target of [original, hard, soft, dangling]) {
      pickSave(target);
      expect(await invoke('app:save-map', [bytes, 'world.wonderdraft_map'])).toEqual({ saved: false, code: 'exists' });
      await expectBytes(original, originalBytes);
    }
    expect((await lstat(hard)).ino).toBe((await lstat(original)).ino);
    expect(await readlink(soft)).toBe(original);
    expect(await readlink(dangling)).toBe(absent);
    expect((await readdir(folder())).sort()).toEqual(entries);
  });

  it('I7 refuses Save As over the opened file and preserves its original bytes', async () => {
    const { invoke } = fixture();
    const source = join(folder(), 'source.wonderdraft_map');
    await writeFile(source, originalBytes);
    pickOpen(source);
    expect(await invoke('app:open-map')).toMatchObject({ cancelled: false, ok: true, bytes: originalBytes });
    pickSave(source);
    expect(await invoke('app:save-map', [bytes, basename(source)])).toEqual({ saved: false, code: 'exists' });
    await expectBytes(source, originalBytes);
  });

  it('I8 accepts both booleans and refuses non-booleans without changing dirty state', async () => {
    const { guard, invoke } = fixture();
    expect(await invoke('app:set-dirty', [true])).toEqual({ ok: true });
    expect(guard.isDirty()).toBe(true);
    for (const value of ['true', 1, null]) {
      expect(await invoke('app:set-dirty', [value])).toEqual({ ok: false });
      expect(guard.isDirty()).toBe(true);
    }
    expect(await invoke('app:set-dirty', [false])).toEqual({ ok: true });
    expect(guard.isDirty()).toBe(false);
  });

  it('I9 cancelling a dirty open skips the read; discarding reads after the question', async () => {
    const source = join(folder(), 'source.wonderdraft_map');
    await writeFile(source, originalBytes);
    pickOpen(source);
    const cancel = fixture(false);
    cancel.guard.set(true);
    expect(await cancel.invoke('app:open-map')).toEqual({ cancelled: true });
    expect(cancel.ask).toHaveBeenCalledTimes(1);
    expect(reader).not.toHaveBeenCalled();
    const proceed = fixture(true);
    proceed.guard.set(true);
    expect(await proceed.invoke('app:open-map')).toMatchObject({ cancelled: false, ok: true, bytes: originalBytes });
    expect(proceed.ask).toHaveBeenCalledTimes(1);
    expect(reader).toHaveBeenCalledTimes(1);
    expect(reader.mock.calls[0]?.[0]).toBe(source);
    expect(proceed.ask.mock.invocationCallOrder[0]).toBeLessThan(reader.mock.invocationCallOrder[0]!);
    expect(proceed.guard.isDirty()).toBe(true);
  });

  it('I9 validates the picked filename, length and kind before asking or reading', async () => {
    const { ask, guard, invoke } = fixture(true);
    guard.set(true);
    const wrongExt = join(folder(), 'wrong.txt');
    const empty = join(folder(), 'empty.wonderdraft_map');
    const large = join(folder(), 'large.wonderdraft_map');
    const directory = join(folder(), 'dir.wonderdraft_map');
    await writeFile(wrongExt, bytes);
    await writeFile(empty, new Uint8Array(0));
    await writeFile(large, new Uint8Array(0));
    await truncate(large, MAX_MAP_FILE_BYTES + 1); // Sparse; no large payload is written or read.
    await mkdir(directory);
    for (const [path, code] of [[wrongExt, 'ext'], [empty, 'empty'], [large, 'size'],
      [join(folder(), 'absent.wonderdraft_map'), 'read'], [directory, 'read']]) {
      pickOpen(path);
      expect(await invoke('app:open-map')).toEqual({ cancelled: false, ok: false, code });
    }
    expect(ask).not.toHaveBeenCalled();
    expect(reader).not.toHaveBeenCalled();
  });

  it('I9 reports read after the question when the picked file passes stat but the read is denied', async () => {
    const { ask, guard, invoke } = fixture(true);
    guard.set(true);
    const source = join(folder(), 'source.wonderdraft_map');
    await writeFile(source, originalBytes);
    pickOpen(source);
    reader.mockRejectedValueOnce(Object.assign(new Error('fixture read denied'), { code: 'EACCES' }));
    expect(await invoke('app:open-map')).toEqual({ cancelled: false, ok: false, code: 'read' });
    expect(ask).toHaveBeenCalledTimes(1);
    expect(reader).toHaveBeenCalledTimes(1);
    expect(reader.mock.calls[0]?.[0]).toBe(source);
    expect(ask.mock.invocationCallOrder[0]).toBeLessThan(reader.mock.invocationCallOrder[0]!);
    expect(guard.isDirty()).toBe(true);
  });

  it('I10 requires both flags and a configured target, and refuses non-bytes', async () => {
    const { invoke } = fixture();
    const target = join(folder(), 'test.wonderdraft_map');
    for (const [e2e, viewer] of [[undefined, undefined], ['1', undefined], [undefined, '1']]) {
      vi.stubEnv('GEORAMA_E2E', e2e);
      vi.stubEnv('GEORAMA_VIEWER', viewer);
      vi.stubEnv('GEORAMA_VIEWER_SAVE', target);
      expect(() => invoke('test:save-map', [bytes])).toThrow('test surface is not available');
    }
    enableTestSave();
    expect(() => invoke('test:save-map', [bytes])).toThrow();
    enableTestSave(target);
    expect(await invoke('test:save-map', ['text'])).toEqual({ saved: false, code: 'input' });
    expect(await readdir(folder())).toEqual([]);
  });

  it('I10 writes exactly to the configured target, refuses an existing name and reports write failure', async () => {
    const { invoke } = fixture();
    const target = join(folder(), 'test.wonderdraft_map');
    enableTestSave(target);
    expect(await invoke('test:save-map', [bytes])).toEqual({ saved: true });
    await expectBytes(target, bytes);
    expect(await invoke('test:save-map', [originalBytes])).toEqual({ saved: false, code: 'exists' });
    await expectBytes(target, bytes);
    enableTestSave(join(folder(), 'missing', 'test.wonderdraft_map'));
    expect(await invoke('test:save-map', [bytes])).toEqual({ saved: false, code: 'write' });
    expect(await readdir(folder())).toEqual(['test.wonderdraft_map']);
  });

  it('I11 preserves the seven existing channels and registers read-symbols eighth, even with test flags unset', () => {
    fixture();
    expect(mocks.handle.mock.calls.map(([channel]) => channel)).toEqual([
      'app:get-info', 'app:open-map', 'app:save-png', 'test:open-map',
      'app:save-map', 'app:set-dirty', 'test:save-map', 'app:read-symbols',
    ]);
  });

  it('I12 reports write for a target in a missing directory and creates nothing', async () => {
    const { invoke } = fixture();
    pickSave(join(folder(), 'missing', 'new.wonderdraft_map'));
    expect(await invoke('app:save-map', [bytes, 'world.wonderdraft_map'])).toEqual({ saved: false, code: 'write' });
    expect(await readdir(folder())).toEqual([]);
  });
});

// Card 2.12 D12 revision 2, I13-I20: the test hook stages the bytes in a private directory
// beside the target and publishes them with one no-replace link. Faults are injected only into
// the seams above; every other call reaches the real filesystem in the disposable folder.
const refusal = (code: string) => Object.assign(new Error(`injected ${code}`), { code });
const insideStage = (path: unknown): path is string => typeof path === 'string' && dirname(dirname(path)) === folder();
async function stagingDirectory(): Promise<string> {
  const calls = vi.mocked(mkdtemp).mock.results;
  expect(calls.length).toBeGreaterThan(0);
  return calls[0]!.value as Promise<string>;
}
function stageRemovals(stage: string): number {
  return vi.mocked(rm).mock.calls.filter(([path]) => path === stage).length;
}
// A real stage handle whose write puts two bytes on disk and then refuses. Both write forms are covered.
function failStageWrite(observed: { partial?: Uint8Array; handles: Array<{ close: ReturnType<typeof vi.fn> }> }) {
  vi.mocked(open).mockImplementation((async (path: string, flags?: string, mode?: number) => {
    const handle = await real.open(path, flags, mode);
    if (!insideStage(path)) return handle;
    const close = vi.spyOn(handle, 'close');
    observed.handles.push({ close });
    const partial = async () => {
      await real.writeFile(path, bytes.subarray(0, 2));
      observed.partial = new Uint8Array(await real.readFile(path));
      throw refusal('EIO');
    };
    Object.assign(handle, { writeFile: partial, write: partial });
    return handle;
  }) as unknown as typeof open);
}
describe('Test-hook staged publication', () => {
  it('I13 reports write and removes nothing when no staging directory can be allocated', async () => {
    const { invoke } = fixture();
    const target = join(folder(), 'out.wonderdraft_map');
    enableTestSave(target);
    vi.mocked(mkdtemp).mockRejectedValueOnce(refusal('EACCES'));
    expect(await invoke('test:save-map', [bytes])).toEqual({ saved: false, code: 'write' });
    expect(mkdtemp).toHaveBeenCalledTimes(1);
    expect(link).not.toHaveBeenCalled();
    expect(rm).not.toHaveBeenCalled();
    expect(await readdir(folder())).toEqual([]);
  });

  it('I14 reports write when the stage file cannot be opened, publishes nothing and cleans the stage', async () => {
    const { invoke } = fixture();
    const target = join(folder(), 'out.wonderdraft_map');
    enableTestSave(target);
    vi.mocked(open).mockImplementation((async (path: string, flags?: string, mode?: number) => {
      if (insideStage(path)) throw refusal('EMFILE');
      return real.open(path, flags, mode);
    }) as unknown as typeof open);
    expect(await invoke('test:save-map', [bytes])).toEqual({ saved: false, code: 'write' });
    const stage = await stagingDirectory();
    expect(link).not.toHaveBeenCalled();
    expect(stageRemovals(stage)).toBeGreaterThan(0);
    expect(await readdir(folder())).toEqual([]);
  });

  it('I15 reports write after a short stage write, closes the handle, publishes nothing and cleans the stage', async () => {
    const { invoke } = fixture();
    const target = join(folder(), 'out.wonderdraft_map');
    enableTestSave(target);
    const observed: { partial?: Uint8Array; handles: Array<{ close: ReturnType<typeof vi.fn> }> } = { handles: [] };
    failStageWrite(observed);
    expect(await invoke('test:save-map', [bytes])).toEqual({ saved: false, code: 'write' });
    expect(observed.partial).toEqual(bytes.subarray(0, 2));
    expect(observed.handles).toHaveLength(1);
    expect(observed.handles[0]!.close).toHaveBeenCalledTimes(1);
    expect(link).not.toHaveBeenCalled();
    expect(stageRemovals(await stagingDirectory())).toBeGreaterThan(0);
    expect(await readdir(folder())).toEqual([]);
  });

  it('I16 reports write when closing the written stage file refuses, publishes nothing and cleans the stage', async () => {
    const { invoke } = fixture();
    const target = join(folder(), 'out.wonderdraft_map');
    enableTestSave(target);
    let closes = 0;
    vi.mocked(open).mockImplementation((async (path: string, flags?: string, mode?: number) => {
      const handle = await real.open(path, flags, mode);
      if (!insideStage(path)) return handle;
      const realClose = handle.close.bind(handle);
      // The descriptor is really closed first so this injection leaks nothing.
      Object.assign(handle, { close: async () => { closes += 1; await realClose(); throw refusal('EIO'); } });
      return handle;
    }) as unknown as typeof open);
    expect(await invoke('test:save-map', [bytes])).toEqual({ saved: false, code: 'write' });
    expect(closes).toBe(1);
    expect(link).not.toHaveBeenCalled();
    expect(stageRemovals(await stagingDirectory())).toBeGreaterThan(0);
    expect(await readdir(folder())).toEqual([]);
  });

  it('I17 reports write when the one publication link is refused for a reason other than an existing name', async () => {
    const { invoke } = fixture();
    const target = join(folder(), 'out.wonderdraft_map');
    enableTestSave(target);
    vi.mocked(link).mockRejectedValueOnce(refusal('EPERM'));
    expect(await invoke('test:save-map', [bytes])).toEqual({ saved: false, code: 'write' });
    const stage = await stagingDirectory();
    expect(link).toHaveBeenCalledTimes(1);
    expect(dirname(String(vi.mocked(link).mock.calls[0]![0]))).toBe(stage);
    expect(vi.mocked(link).mock.calls[0]![1]).toBe(target);
    expect(stageRemovals(stage)).toBeGreaterThan(0);
    expect(await readdir(folder())).toEqual([]);
  });

  it('I18 answers exists at publication for a file, a hard link, a live symlink and a dangling symlink, leaving each untouched', async () => {
    const { invoke } = fixture();
    const taken = join(folder(), 'taken');
    const missing = join(folder(), 'missing');
    const names = { regular: taken, hard: join(folder(), 'hard'), live: join(folder(), 'live'), dangling: join(folder(), 'dangling') };
    await writeFile(taken, originalBytes);
    await link(taken, names.hard);
    await symlink(taken, names.live);
    await symlink(missing, names.dangling);
    const before = (await readdir(folder())).sort();
    vi.mocked(link).mockClear();
    for (const target of Object.values(names)) {
      enableTestSave(target);
      expect(await invoke('test:save-map', [bytes])).toEqual({ saved: false, code: 'exists' });
    }
    expect(vi.mocked(link).mock.calls.map(([, to]) => to)).toEqual(Object.values(names));
    expect((await readdir(folder())).sort()).toEqual(before);
    await expectBytes(taken, originalBytes);
    expect((await lstat(taken)).ino).toBe((await lstat(names.hard)).ino);
    expect(await readlink(names.live)).toBe(taken);
    expect(await readlink(names.dangling)).toBe(missing);
    await expect(lstat(missing)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('I19 keeps the publication outcome when cleaning the stage fails and leaves only the owned stage behind', async () => {
    const { invoke } = fixture();
    const target = join(folder(), 'out.wonderdraft_map');
    enableTestSave(target);
    const refuseStageRemoval = () => vi.mocked(rm).mockImplementation((async (path: string, options?: object) => {
      if (dirname(String(path)) === folder() && path !== target) throw refusal('EBUSY');
      return real.rm(path, options);
    }) as unknown as typeof rm);
    refuseStageRemoval();
    expect(await invoke('test:save-map', [bytes])).toEqual({ saved: true });
    await expectBytes(target, bytes);
    const stage = await stagingDirectory();
    expect(stageRemovals(stage)).toBeGreaterThan(0);
    expect((await readdir(folder())).sort()).toEqual([basename(stage), basename(target)].sort());

    const refused = join(folder(), 'refused.wonderdraft_map');
    enableTestSave(refused);
    vi.mocked(mkdtemp).mockClear();
    vi.mocked(link).mockRejectedValueOnce(refusal('EPERM'));
    refuseStageRemoval();
    expect(await invoke('test:save-map', [bytes])).toEqual({ saved: false, code: 'write' });
    const second = await stagingDirectory();
    expect(stageRemovals(second)).toBeGreaterThan(0);
    await expect(lstat(refused)).rejects.toMatchObject({ code: 'ENOENT' });
    expect((await readdir(folder())).sort()).toEqual([basename(second), basename(stage), basename(target)].sort());
  });

  it('I20 gives a staging failure precedence over an occupied name and leaves the occupant untouched', async () => {
    const { invoke } = fixture();
    const target = join(folder(), 'taken.wonderdraft_map');
    await writeFile(target, originalBytes);
    enableTestSave(target);
    failStageWrite({ handles: [] });
    expect(await invoke('test:save-map', [bytes])).toEqual({ saved: false, code: 'write' });
    expect(link).not.toHaveBeenCalled();
    await expectBytes(target, originalBytes);
    expect(stageRemovals(await stagingDirectory())).toBeGreaterThan(0);
    expect(await readdir(folder())).toEqual(['taken.wonderdraft_map']);
  });
});
