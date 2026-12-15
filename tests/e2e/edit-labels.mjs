// Card 2.12 G11: hidden synthetic label-editing replay. Run only with the separately approved G11 set.
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { readWdMap, writeWdMap } from '../../src/core/formats/wonderdraft-map-file.ts';
import { wdMapFromGd } from '../../src/core/formats/wonderdraft-map.ts';
import { makeSyntheticRoot } from '../helpers/wd-synthetic.ts';
import { connect, launchApp, targetAt } from './harness.mjs';

const FIELD = 'document.querySelector(".label-field input")';
const buttons = 'Array.from(document.querySelectorAll(".toolbar button"))';
const button = (title) => `${buttons}.find(button => button.textContent === ${JSON.stringify(title)})`;
const undo = button('Undo');
const redo = button('Redo');
const save = button('Save map as…');
let stage = 'fixture';
let passed = 0;
let app;
let directory;
let cleanupPromise;

function cleanup() {
  cleanupPromise ??= (async () => {
    try {
      await app?.shutdown();
    } finally {
      if (directory !== undefined) await rm(directory, { recursive: true, force: true });
    }
  })();
  return cleanupPromise;
}
for (const [signal, code] of [['SIGHUP', 129], ['SIGINT', 130], ['SIGTERM', 143]]) {
  process.once(signal, () => { void cleanup().finally(() => process.exit(code)); });
}

function requireThat(value) {
  if (!value) throw new Error('check');
}

async function check(code, fn) {
  stage = code;
  await fn();
  passed += 1;
  console.log(`PASS ${code}`);
}

async function until(page, expression, timeout = 10_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await page.evaluate(expression, Math.max(1, deadline - Date.now()))) return;
    await delay(50);
  }
  throw new Error('wait');
}

async function mouse(page, type, x, y, down = false) {
  await page.send('Input.dispatchMouseEvent', {
    type, x, y, button: type === 'mouseMoved' && !down ? 'none' : 'left',
    buttons: down ? 1 : 0, clickCount: type === 'mouseMoved' ? 0 : 1,
  });
}

async function key(page, key, code, virtual, modifiers = 0) {
  const args = { key, code, windowsVirtualKeyCode: virtual, nativeVirtualKeyCode: virtual, modifiers };
  await page.send('Input.dispatchKeyEvent', { ...args, type: 'rawKeyDown' });
  await page.send('Input.dispatchKeyEvent', { ...args, type: 'keyUp' });
}

async function main() {
  directory = await mkdtemp(join(tmpdir(), 'georama-label-edit-'));
  const sourcePath = join(directory, 'source.wonderdraft_map');
  const outputPath = join(directory, 'edited.wonderdraft_map');
  const map = wdMapFromGd(makeSyntheticRoot());
  // The serializer fixture has fractional map extents and 2 x 2 rasters.
  // Viewer preparation needs matching integer extents and full RGBA layers.
  map.mapWidth = 320;
  map.mapHeight = 200;
  for (const raster of [map.mask, map.ground, map.waterTint]) {
    const sample = raster.data.slice(0, 4);
    const data = new Uint8Array(map.mapWidth * map.mapHeight * 4);
    for (let index = 0; index < data.length; index += 4) data.set(sample, index);
    Object.assign(raster, { width: map.mapWidth, height: map.mapHeight, data });
  }
  const initialText = 'Aster';
  const editedText = 'Aster Vale';
  const label = map.labels[0];
  requireThat(label !== undefined);
  map.labels.splice(1);
  Object.assign(label, { position: { x: 128, y: 96 }, rotation: 0, curve: 0, text: initialText });
  const source = writeWdMap(map);
  const original = readWdMap(source).labels[0];
  requireThat(original?.text === initialText);
  await writeFile(sourcePath, source, { flag: 'wx' });

  // launchApp always sets GEORAMA_E2E=1 and uses a separate hidden profile. No real map is read.
  Object.assign(process.env, {
    GEORAMA_VIEWER: '1', GEORAMA_VIEWER_MAP: sourcePath, GEORAMA_VIEWER_SAVE: outputPath,
    GEORAMA_VIEWER_BOX: '', GEORAMA_VIEWER_LABEL: '', GEORAMA_VIEWER_LABELCACHE: '0',
  });
  stage = 'launch';
  app = await launchApp();
  const target = await targetAt(app.rendererPort, (entry) => entry.type === 'page' && entry.url === 'georama://app/index.html', app.child);
  const page = await connect(target.webSocketDebuggerUrl, app.connections);
  let exceptions = 0;
  page.on('Runtime.exceptionThrown', () => { exceptions += 1; });
  await page.send('Runtime.enable');

  let x, y, scale;
  await check('open', async () => {
    await until(page, `window.__viewerState?.().loaded === true && ${save}?.disabled === false`, 30_000);
    const state = await page.evaluate('window.__viewerState()');
    const rect = await page.evaluate('document.querySelector("canvas.view").getBoundingClientRect().toJSON()');
    requireThat(state.hook && state.width > 0 && state.height > 0);
    scale = Math.min(state.width / map.mapWidth, state.height / map.mapHeight);
    requireThat(state.scale === scale);
    const left = (state.width - map.mapWidth * scale) / 2;
    const top = (state.height - map.mapHeight * scale) / 2;
    // A point just off the horizontal baseline origin, so the drag also checks the grab offset.
    x = Math.round(rect.left + left + original.position.x * scale + 1);
    y = Math.round(rect.top + state.height - top - original.position.y * scale - 1);
  });

  const fieldIs = (value) => `${FIELD}?.value === ${JSON.stringify(value)}`;
  const dx = 42;
  const dy = -28;
  let xDropped;
  let yDropped;
  await check('click-under-threshold', async () => {
    await mouse(page, 'mousePressed', x, y, true);
    await mouse(page, 'mouseMoved', x + 2, y, true);
    await mouse(page, 'mouseReleased', x + 2, y);
    await until(page, `${fieldIs(initialText)} && ${undo}.disabled && ${redo}.disabled`);
  });
  await check('drag-one-undo-step', async () => {
    await mouse(page, 'mousePressed', x, y, true);
    await mouse(page, 'mouseMoved', x + 12, y - 8, true);
    await mouse(page, 'mouseMoved', x + dx, y + dy, true);
    await mouse(page, 'mouseReleased', x + dx, y + dy);
    xDropped = Math.fround(original.position.x + dx / scale);
    yDropped = Math.fround(original.position.y - dy / scale);
    await until(page, `!${undo}.disabled && ${redo}.disabled`);
    await key(page, 'z', 'KeyZ', 90, 2);
    await until(page, `${undo}.disabled && !${redo}.disabled`);
    await key(page, 'Z', 'KeyZ', 90, 10);
    await until(page, `!${undo}.disabled && ${redo}.disabled`);
  });
  const enter = () => key(page, 'Enter', 'Enter', 13);
  const type = async (text) => {
    await page.evaluate(`(() => { const field = ${FIELD}; field.focus(); field.select(); return true; })()`);
    await page.send('Input.insertText', { text });
    await until(page, fieldIs(text));
  };
  await check('field-keeps-native-undo', async () => {
    await type('Draft');
    await key(page, 'z', 'KeyZ', 90, 2);
    await until(page, `${fieldIs(initialText)} && !${undo}.disabled && ${redo}.disabled`);
  });
  await check('escape-and-enter', async () => {
    await type('Discard me');
    await key(page, 'Escape', 'Escape', 27);
    await until(page, fieldIs(initialText));
    await type(editedText);
    await enter();
    await page.evaluate(`(() => { ${FIELD}.blur(); return true; })()`);
    await key(page, 'z', 'KeyZ', 90, 2);
    await until(page, `${fieldIs(initialText)} && !${redo}.disabled`);
    await key(page, 'Z', 'KeyZ', 90, 10);
    await until(page, `${fieldIs(editedText)} && ${redo}.disabled`);
  });
  await check('save-as-reread', async () => {
    await page.evaluate(`(() => { ${save}.click(); return true; })()`);
    await until(page, `window.__viewerState().status === 'Map saved.' && !${save}.disabled`);
    const reread = readWdMap(await readFile(outputPath));
    requireThat(reread.labels.length === 1 && reread.labels[0].text === editedText);
    requireThat(reread.labels[0].position.x === xDropped && reread.labels[0].position.y === yDropped);
    requireThat(Buffer.from(source).equals(await readFile(sourcePath)));
    requireThat(exceptions === 0);
  });
}

let failure;
try {
  await main();
} catch {
  failure = stage;
} finally {
  try { await cleanup(); } catch { failure ??= 'cleanup'; }
}
if (failure !== undefined) console.log(`FAIL ${failure}`);
console.log(`RESULT label-editing passed=${passed} expected=6`);
process.exitCode = failure === undefined && passed === 6 ? 0 : 1;
