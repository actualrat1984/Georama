// Card 2.13 G11: hidden synthetic symbol replay (V15 to V19, V25, V30, V32, V34 and the cache proof), revised for the
// orientation amendment; a failing window or box reports its measured numbers before the check stops. Run only with the separately approved G11 set.
// Everything here is synthetic: a map built in memory, a pack of small PNGs in a scratch folder, no real asset.
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { readWdMap, writeWdMap } from '../../src/core/formats/wonderdraft-map-file.ts';
import { wdMapFromGd } from '../../src/core/formats/wonderdraft-map.ts';
import { makePng } from '../helpers/pck-synthetic.ts';
import { makeSyntheticRoot } from '../helpers/wd-synthetic.ts';
import { connect, launchApp, targetAt } from './harness.mjs';

// The synthetic border is an 8 pixel image whose patch insets grow with the view; the fit scale (canvas height over map height)
// must stay below 2.25 or the border layer refuses to draw. A 320 x 200 map fits at 4.1 and failed that way.
const MAP_W = 800;
const MAP_H = 500;
const PACK = 'synthetic';
const ref = (name) => `user://assets/${PACK}/${name}`;
const buttons = 'Array.from(document.querySelectorAll(".toolbar button"))';
const button = (title) => `${buttons}.find(button => button.textContent === ${JSON.stringify(title)})`;
const undo = button('Undo');
const redo = button('Redo');
const save = button('Save map as…');
const FIELD = 'document.querySelector(".label-field input")';
const EXPECTED = 11;

// Every colour is built from the channel values 0, 128 and 255 only, except the third calibration block of V34 (191, 64, 191),
// which is compared with a window of the same picture. The grade after the overlays moved those three values by at most 2 in the
// runs observed on one machine (0 arrived as 0 to 2, 128 as 130, 255 as 253 to 255), so every comparison below allows TOL per channel. TOL and the 2 pixel window margin are choices, not measurements.
const TOL = 6;
const MARGIN = 2;
const RED = [255, 0, 0];
const GREEN = [0, 255, 0];
const BLUE = [0, 0, 255];
const YELLOW = [255, 255, 0];
const VIOLET = [128, 0, 255];
const ORANGE = [255, 128, 0];
const CYAN = [0, 255, 255];
const MAGENTA = [255, 0, 255];
const CORNERS = [RED, GREEN, BLUE, YELLOW]; // top-left, top-right, bottom-left, bottom-right, as the sprite is authored

// The fixture, in map units. A symbol's or label's map y runs DOWN from the top of the map, as the file has it (observed in the diagnostic
// run: a symbol at map y 100 lies at canvas row 100 * scale). Sprite pixels are map units at symbol scale 1.
const CORNER_AT = [60, 200]; // 24 x 18 sprite, 6 x 6 corner blocks: x 48 to 72, y 191 to 209 (y down)
const A_AT = [160, 100];     // V16 lower zIndex, red 16 x 16 at symbol scale 4.5: x 124 to 196, y 64 to 136
const B_AT = [196, 106];     // V16 higher zIndex, green 16 x 16 at symbol scale 2: x 180 to 212, y 90 to 122
const LABEL = [140, 120, 8]; // cyan label x, y, size: its square lies inside the red symbol
const BOX = [100, 360, 420, 440]; // left, top, right, bottom as GEORAMA_VIEWER_BOX takes them, for the band of map y 60 to 140: see the note at main()
const LOW_AT = [240, 10];    // V19 yellow 16 x 16, zIndex 0: y 2 to 18
const HIGH_AT = [240, 20];   // V19 violet 16 x 16, zIndex 0: y 12 to 28
const BLOCKS_AT = [300, 100]; // V34 36 x 12 sprite of three 12 x 12 blocks: x 282 to 318, y 94 to 106
const EDGE_AT = [-40, 30];   // V17 orange 20 x 20: x -50 to -30, crossing the canvas edge at map x -39.6
const DRAG = 60;             // V32 vertical drag in canvas pixels; larger than the corner sprite's 29.5 plus the margin

let stage = 'fixture';
let probePage;
const startedAt = Date.now();
let passed = 0;
let directory;
const apps = [];
let cleanupPromise;

function cleanup() {
  cleanupPromise ??= (async () => {
    let failure;
    for (const app of apps) {
      try { await app.shutdown(); } catch (error) { failure ??= error; }
    }
    if (directory !== undefined) await rm(directory, { recursive: true, force: true });
    if (failure !== undefined) throw failure;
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

/** A map whose extents and rasters satisfy viewer preparation, with no labels so cyan comes only from the test mark. */
function baseMap(symbols) {
  const map = wdMapFromGd(makeSyntheticRoot());
  const template = map.symbols[1];
  requireThat(template !== undefined);
  map.mapWidth = MAP_W;
  map.mapHeight = MAP_H;
  for (const raster of [map.mask, map.ground, map.waterTint]) {
    const sample = raster.data.slice(0, 4);
    const data = new Uint8Array(MAP_W * MAP_H * 4);
    for (let index = 0; index < data.length; index += 4) data.set(sample, index);
    Object.assign(raster, { width: MAP_W, height: MAP_H, data });
  }
  map.labels.splice(0);
  map.symbols = symbols.map((spec) => Object.assign(structuredClone(template), {
    texture: spec.texture, position: { x: spec.x, y: spec.y }, rotation: 0, scale: { x: spec.scale ?? 1, y: spec.scale ?? 1 },
    zIndex: spec.z ?? 0, offset: { x: 0, y: 0 }, mirror: false, sample: null, customColors: spec.tint ?? null,
  }));
  return map;
}

const solid = (size, [r, g, b]) => makePng({
  width: size, height: size,
  pixels: Uint8Array.from({ length: size * size * 4 }, (_, i) => [r, g, b, 255][i % 4]),
});

/** A 24 x 18 sprite whose four 6 x 6 corner blocks have the four corner colours and whose middle is transparent. Row 0 is the top. */
function cornersPng() {
  const width = 24;
  const height = 18;
  const block = 6;
  const pixels = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const column = x < block ? 0 : x >= width - block ? 1 : -1;
      const row = y < block ? 0 : y >= height - block ? 1 : -1;
      if (column < 0 || row < 0) continue;
      pixels.set([...CORNERS[row * 2 + column], 255], (y * width + x) * 4);
    }
  }
  return makePng({ width, height, pixels });
}

/**
 * V34: three 12 x 12 blocks side by side. Block one is white at alpha 128. Blocks two and three are opaque calibration colours:
 * the two complete pre-grade pixels the two blends give over the opaque magenta border fill, (255, 128, 255) for the straight-alpha
 * path and (191, 64, 191) for a premultiplied colour blended a second time. Calibration colour three is the only value here that
 * is not built from 0, 128 and 255; it is compared with a window of the same picture, never with a predicted value.
 */
function blocksPng() {
  const width = 36;
  const height = 12;
  const blocks = [[255, 255, 255, 128], [255, 128, 255, 255], [191, 64, 191, 255]];
  const pixels = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y += 1) for (let x = 0; x < width; x += 1) pixels.set(blocks[Math.floor(x / 12)], (y * width + x) * 4);
  return makePng({ width, height, pixels });
}

/** The canvas pixels of one rectangle, flat RGBA, read from the visible canvas. */
const readRect = (page, rect) => page.evaluate(`((x, y, w, h) => {
  const canvas = document.querySelector('canvas.view');
  return Array.from(canvas.getContext('2d').getImageData(x, y, w, h).data);
})(${rect.x}, ${rect.y}, ${rect.w}, ${rect.h})`, 60_000);

const near = (data, i, colour) => Math.abs(data[i] - colour[0]) <= TOL && Math.abs(data[i + 1] - colour[1]) <= TOL && Math.abs(data[i + 2] - colour[2]) <= TOL;

/** Count of pixels within the tolerance of a colour in a rectangle, with the rectangle's area. */
async function countNear(page, rect, colour) {
  const data = await readRect(page, rect);
  let n = 0;
  for (let i = 0; i + 3 < data.length; i += 4) if (near(data, i, colour)) n += 1;
  return { n, area: rect.w * rect.h };
}

/** The mean colour of a rectangle, three numbers. */
async function meanOf(page, rect) {
  const data = await readRect(page, rect);
  const sum = [0, 0, 0];
  for (let i = 0; i + 3 < data.length; i += 4) for (let k = 0; k < 3; k += 1) sum[k] += data[i + k];
  const count = data.length / 4;
  return sum.map((value) => value / count);
}

/** Count, bounding box and centroid of the pixels within the tolerance of each colour, inside one canvas rectangle. */
async function scanRect(page, rect, colours) {
  const data = await readRect(page, rect);
  const out = colours.map(() => ({ n: 0, x0: Infinity, y0: Infinity, x1: -1, y1: -1, sx: 0, sy: 0 }));
  for (let y = 0; y < rect.h; y += 1) {
    for (let x = 0; x < rect.w; x += 1) {
      const i = (y * rect.w + x) * 4;
      colours.forEach((colour, k) => {
        if (!near(data, i, colour)) return;
        const e = out[k];
        e.n += 1; e.sx += rect.x + x; e.sy += rect.y + y;
        e.x0 = Math.min(e.x0, rect.x + x); e.y0 = Math.min(e.y0, rect.y + y);
        e.x1 = Math.max(e.x1, rect.x + x); e.y1 = Math.max(e.y1, rect.y + y);
      });
    }
  }
  return out;
}

/**
 * Map point to canvas pixel for the fitted view the page reports, moved by a canvas offset after a drag. Map y runs down from the
 * top of the map, so the row is y * scale plus the top margin of the fit (the diagnostic run observed the symbols there).
 */
function placer(state, shift = { x: 0, y: 0 }) {
  const s = state.scale;
  const left = (state.width - MAP_W * s) / 2 + shift.x;
  const top = (state.height - MAP_H * s) / 2 + shift.y;
  const at = (x, y) => ({ x: left + x * s, y: y * s + top });
  /** A map rectangle (corners in map units, y down, the first corner above the second) as a canvas rectangle shrunk by the margin, clipped to the canvas. */
  const rectOf = ([x0, y0], [x1, y1]) => {
    const from = at(x0, y0);
    const to = at(x1, y1);
    const x = Math.max(0, Math.ceil(from.x) + MARGIN);
    const y = Math.max(0, Math.ceil(from.y) + MARGIN);
    const w = Math.min(state.width, Math.floor(to.x) - MARGIN) - x;
    const h = Math.min(state.height, Math.floor(to.y) - MARGIN) - y;
    requireThat(w >= 1 && h >= 1);
    return { x, y, w, h };
  };
  return { s, left, top, at, rectOf };
}

/** A window that must be wholly one colour, and optionally wholly free of others. */
async function showsOnly(page, rect, colour, absent = []) {
  const { n, area } = await countNear(page, rect, colour);
  const others = [];
  for (const other of absent) others.push((await countNear(page, rect, other)).n);
  const mean = await meanOf(page, rect);
  console.log(`WINDOW ${stage} at ${rect.x},${rect.y} ${rect.w}x${rect.h} want=${colour.join('/')} near=${n}/${area} mean=${mean.map((v) => v.toFixed(0)).join('/')} absentCounts=${others.join(',')}`);
  requireThat(n === area);
  for (const count of others) requireThat(count === 0);
}

async function launch(mapPath, outputPath, env) {
  Object.assign(process.env, {
    GEORAMA_VIEWER: '1', GEORAMA_VIEWER_MAP: mapPath, GEORAMA_VIEWER_SAVE: outputPath,
    GEORAMA_WONDERDRAFT_USERDATA: join(directory, 'pack'),
    GEORAMA_VIEWER_BOX: '', GEORAMA_VIEWER_LABEL: '', GEORAMA_VIEWER_LABELCACHE: '0', GEORAMA_VIEWER_SYMBOLCACHE: '0', ...env,
  });
  const app = await launchApp();
  apps.push(app);
  const target = await targetAt(app.rendererPort, (entry) => entry.type === 'page' && entry.url === 'georama://app/index.html', app.child);
  const page = await connect(target.webSocketDebuggerUrl, app.connections);
  probePage = page;
  const run = { page, exceptions: 0, app };
  page.on('Runtime.exceptionThrown', () => { run.exceptions += 1; });
  await page.send('Runtime.enable');
  await until(page, 'window.__viewerState?.().loaded === true', 60_000);
  return run;
}

async function stop(run) {
  await run.app.shutdown();
  apps.splice(apps.indexOf(run.app), 1);
}

async function writeMap(name, map) {
  const path = join(directory, name);
  await writeFile(path, writeWdMap(map), { flag: 'wx' });
  return path;
}

async function main() {
  directory = await mkdtemp(join(tmpdir(), 'georama-symbols-'));
  await mkdir(join(directory, 'pack', 'assets', PACK), { recursive: true });
  const sprites = {
    corners: cornersPng(), blocks: blocksPng(), solidA: solid(16, RED), solidB: solid(16, GREEN),
    solidP: solid(16, YELLOW), solidQ: solid(16, VIOLET), edge: solid(20, ORANGE),
  };
  for (const [name, bytes] of Object.entries(sprites)) await writeFile(join(directory, 'pack', 'assets', PACK, `${name}.png`), bytes);

  // Eight symbols are kept: seven reach the canvas (the red one is tinted, colour not applied) and one lies far outside it, kept but
  // never drawn. A ninth names a file the pack does not hold.
  const white = { r: 1, g: 1, b: 1, a: 1 };
  const main = baseMap([
    { texture: ref('corners'), x: CORNER_AT[0], y: CORNER_AT[1] },
    { texture: ref('solidA'), x: A_AT[0], y: A_AT[1], z: 0, scale: 4.5, tint: [white] },
    { texture: ref('solidB'), x: B_AT[0], y: B_AT[1], z: 1, scale: 2 },
    { texture: ref('solidP'), x: LOW_AT[0], y: LOW_AT[1] },
    { texture: ref('solidQ'), x: HIGH_AT[0], y: HIGH_AT[1] },
    { texture: ref('solidA'), x: -5000, y: 100 },
    { texture: ref('edge'), x: EDGE_AT[0], y: EDGE_AT[1] },
    { texture: ref('blocks'), x: BLOCKS_AT[0], y: BLOCKS_AT[1] },
    { texture: ref('ghost'), x: 20, y: 20 },
  ]);
  const sourceBytes = writeWdMap(main);
  const sourcePath = await writeMap('source.wonderdraft_map', main);
  const outputPath = join(directory, 'saved.wonderdraft_map');
  stage = 'launch-and-load';
  // The border pass renders vertically mirrored and this card does not change it: GEORAMA_VIEWER_BOX takes `left,top,right,bottom` in
  // map units and the fill lands at canvas rows (mapH - m) * scale for each margin m (the diagnostic run observed margins 60 and 140
  // on this 500 high map at rows 590 to 720). So for a wanted band of map y from y1 down to y2 (y down from the top, y1 < y2) the
  // top margin is mapH - y2 and the bottom margin is mapH - y1, here 360 and 440 for the band 60 to 140, which lies under the symbols
  // of V16 and V34. If the border orientation is fixed later, this placement changes with it.
  const first = await launch(sourcePath, outputPath, {
    GEORAMA_VIEWER_BOX: BOX.join(','), GEORAMA_VIEWER_LABEL: LABEL.join(','), GEORAMA_VIEWER_SYMBOLCACHE: '1',
  });
  const { page } = first;
  stage = 'wait-symbols-status';
  await until(page, 'window.__viewerState().symbols !== ""', 60_000);
  const state = await page.evaluate('window.__viewerState()');
  requireThat(state.hook && state.width > 0 && state.height > 0);
  const place = placer(state);

  await check('status-line', async () => {
    // V30: the drawn count (kept records, the far one included), the tinted count and the unresolved reason.
    requireThat(state.status === `${MAP_W} x ${MAP_H}`);
    requireThat(state.symbols === 'symbols: 8 drawn, 1 tinted (colour not applied), 1 not found or unreadable');
    // The symbols line must not change the page layout: the canvas stays inside the stage that holds it (a wrapped toolbar once
    // shrank the stage and put the drag start of the pan check outside it).
    const [canvas, stageBox] = await page.evaluate('(() => { const b = (q) => { const r = document.querySelector(q).getBoundingClientRect(); return [r.left, r.top, r.right, r.bottom]; }; return [b("canvas.view"), b(".stage")]; })()');
    console.log(`LAYOUT canvas=${canvas.join(',')} stage=${stageBox.join(',')}`);
    requireThat(canvas[0] >= stageBox[0] - 0.5 && canvas[1] >= stageBox[1] - 0.5 && canvas[2] <= stageBox[2] + 0.5 && canvas[3] <= stageBox[3] + 0.5);
  });

  await check('cache-proof-and-outside-record', async () => {
    // V18 and V17: the first paint computed once, a repeat did not, the pan did; the symbol far outside is no drawn record.
    await until(page, 'window.__symbolCacheProof !== undefined', 30_000);
    const proof = await page.evaluate('window.__symbolCacheProof');
    requireThat(Array.isArray(proof.paints) && proof.paints.length === 3);
    requireThat(proof.paints.map((paint) => paint.computes).join() === '1,1,2');
    requireThat(proof.paints.every((paint) => paint.drawn === 7));
  });

  await check('corner-order-and-box', async () => {
    // V15: the asymmetric sprite is upright. Its bounding box is the arithmetic's, each corner colour fills its own block window
    // and is absent from the other three blocks' windows, and the centroids sit in the upright order.
    const [cx, cy] = CORNER_AT;
    const crop = place.rectOf([cx - 16, cy - 13], [cx + 16, cy + 13]);
    const found = await scanRect(page, { x: crop.x - MARGIN, y: crop.y - MARGIN, w: crop.w + 2 * MARGIN, h: crop.h + 2 * MARGIN }, CORNERS);
    requireThat(found.every((entry) => entry.n > 0));
    const centre = place.at(cx, cy);
    const bounds = {
      x0: Math.min(...found.map((entry) => entry.x0)), x1: Math.max(...found.map((entry) => entry.x1)),
      y0: Math.min(...found.map((entry) => entry.y0)), y1: Math.max(...found.map((entry) => entry.y1)),
    };
    const tolerance = 3;
    console.log(`BOUNDS ${bounds.x0},${bounds.y0},${bounds.x1},${bounds.y1} predicted ${(centre.x - 12 * place.s).toFixed(1)},${(centre.y - 9 * place.s).toFixed(1)},${(centre.x + 12 * place.s).toFixed(1)},${(centre.y + 9 * place.s).toFixed(1)}`);
    requireThat(Math.abs(bounds.x0 - (centre.x - 12 * place.s)) <= tolerance && Math.abs(bounds.x1 - (centre.x + 12 * place.s)) <= tolerance);
    requireThat(Math.abs(bounds.y0 - (centre.y - 9 * place.s)) <= tolerance && Math.abs(bounds.y1 - (centre.y + 9 * place.s)) <= tolerance);
    const at = (entry) => ({ x: entry.sx / entry.n, y: entry.sy / entry.n });
    const [tl, tr, bl, br] = found.map(at);
    requireThat(tl.x < centre.x && tl.y < centre.y && tr.x > centre.x && tr.y < centre.y);
    requireThat(bl.x < centre.x && bl.y > centre.y && br.x > centre.x && br.y > centre.y);
    const blockWindows = [
      [[cx - 12, cy - 9], [cx - 6, cy - 3]], [[cx + 6, cy - 9], [cx + 12, cy - 3]],
      [[cx - 12, cy + 3], [cx - 6, cy + 9]], [[cx + 6, cy + 3], [cx + 12, cy + 9]],
    ].map(([from, to]) => place.rectOf(from, to));
    for (let k = 0; k < 4; k += 1) {
      await showsOnly(page, blockWindows[k], CORNERS[k], CORNERS.filter((_, j) => j !== k));
    }
    console.log(`SPRITE counts=${found.map((entry) => entry.n).join(',')} bbox=${bounds.x0},${bounds.y0},${bounds.x1},${bounds.y1}`);
  });

  await check('draw-order-three-kinds', async () => {
    // V16: border under symbols, symbols by zIndex, label over the symbols. Each window lies wholly inside one region.
    await showsOnly(page, place.rectOf([130, 66], [176, 88]), RED, [GREEN, MAGENTA, CYAN]);   // the lower zIndex symbol, over the border fill
    await showsOnly(page, place.rectOf([182, 92], [194, 120]), GREEN, [RED, MAGENTA, CYAN]);  // the overlap: the higher zIndex symbol only
    await showsOnly(page, place.rectOf([198, 92], [208, 120]), GREEN, [MAGENTA]);             // the higher symbol over the border fill
    await showsOnly(page, place.rectOf([104, 70], [118, 100]), MAGENTA);                      // the border fill itself, beside the symbols
    // The label is over the symbol: cyan stroke pixels lie in the square of side 2 * size * scale centred on the label's landing point,
    // and that square lies inside the red symbol (36 map units either side of its centre: 16 wide at scale 4.5). A symbol drawn over
    // the label would leave no cyan pixel.
    const landing = place.at(LABEL[0], LABEL[1]);
    const half = LABEL[2] * place.s;
    const square = { x: Math.round(landing.x - half), y: Math.round(landing.y - half), w: Math.round(2 * half), h: Math.round(2 * half) };
    const redFrom = place.at(A_AT[0] - 36, A_AT[1] - 36);
    const redTo = place.at(A_AT[0] + 36, A_AT[1] + 36);
    requireThat(square.x >= redFrom.x && square.y >= redFrom.y && square.x + square.w <= redTo.x && square.y + square.h <= redTo.y);
    const { n } = await countNear(page, square, CYAN);
    console.log(`LABEL cyan=${n} in ${square.w}x${square.h}`);
    requireThat(n > 0);
  });

  await check('equal-z-higher-y-on-top', async () => {
    // V19: equal zIndex at map y 10 and 20 overlap; the y 20 symbol (violet, the lower one on the canvas) is drawn over the y 10 one (yellow).
    await showsOnly(page, place.rectOf([233, 12], [247, 18]), VIOLET, [YELLOW]);
    await showsOnly(page, place.rectOf([233, 2], [247, 12]), YELLOW, [VIOLET]);
  });

  await check('half-alpha-block', async () => {
    // V34: white at alpha 128 over the opaque magenta fill must land on calibration block two (the straight-alpha result) and
    // not on block three (the premultiplied colour blended twice). The three windows share canvas rows, so the grade, a function
    // of the complete pre-grade colour (not measured to be position independent), cancels between blocks of equal pre-grade colour.
    const [bx, by] = BLOCKS_AT;
    const [b1, b2, b3] = [0, 1, 2].map((k) => place.rectOf([bx - 18 + 12 * k, by - 6], [bx - 6 + 12 * k, by + 6]));
    requireThat(b1.y === b2.y && b2.y === b3.y && b1.h === b2.h && b2.h === b3.h);
    const [m1, m2, m3] = [await meanOf(page, b1), await meanOf(page, b2), await meanOf(page, b3)];
    const d = (p, q) => Math.abs(p[0] - q[0]) + Math.abs(p[1] - q[1]) + Math.abs(p[2] - q[2]);
    const d12 = d(m1, m2);
    const d23 = d(m2, m3);
    const d13 = d(m1, m3);
    console.log(`HALFALPHA d12=${d12.toFixed(1)} d23=${d23.toFixed(1)} d13=${d13.toFixed(1)}`);
    requireThat(d23 > 0);
    requireThat(d12 <= d23 / 4);
    requireThat(d13 - d12 >= d23 / 2);
  });

  await check('editing-state-and-save-as', async () => {
    // V25: after the symbols scene has arrived the dirty value, the history buttons and the label field show their initial values
    // (clean, both buttons disabled, field disabled and empty), which is what a map without symbols shows; the script cannot read
    // them between the open and the arrival. And Save As of the same map still writes the same map (compared by bytes with the decode-and-write baseline, and by re-reading).
    requireThat(await page.evaluate(`${undo}.disabled && ${redo}.disabled && ${FIELD}.disabled && ${FIELD}.value === ""`));
    requireThat((await page.evaluate('window.__viewerState().dirty')) === false);
    await page.evaluate(`(() => { ${save}.click(); return true; })()`);
    await until(page, `window.__viewerState().status === 'Map saved.' && !${save}.disabled`, 30_000);
    const saved = await readFile(outputPath);
    const reread = readWdMap(saved);
    const original = readWdMap(sourceBytes);
    // The detail asks for the same bytes as a save without symbols: that save is the map decoded and written again.
    requireThat(Buffer.from(writeWdMap(original)).equals(saved));
    console.log(`SAVE bytes=${saved.length} equals_source=${Buffer.from(sourceBytes).equals(saved)}`);
    requireThat(reread.symbols.length === original.symbols.length);
    requireThat(reread.symbols.every((symbol, i) => symbol.texture === original.symbols[i].texture
      && symbol.position.x === original.symbols[i].position.x && symbol.position.y === original.symbols[i].position.y));
    requireThat(Buffer.from(sourceBytes).equals(await readFile(sourcePath)));
    requireThat(await page.evaluate(`${undo}.disabled && ${redo}.disabled`));
    requireThat((await page.evaluate('window.__viewerState().dirty')) === false);
  });

  await check('straddling-edge-inside-part', async () => {
    // V17: at the unpanned fit the canvas's left edge is at map x of minus tx over scale, about minus 39.6, so the 20 wide sprite
    // at map x -40 shows only its inside part. A coarse count (within a quarter of the arithmetic's) and a window wholly inside
    // the expected inside part; the exact claim is the drawn-record count that the cache proof pins.
    const edgeX = -place.left / place.s;
    const inside = place.rectOf([edgeX, EDGE_AT[1] - 10], [EDGE_AT[0] + 10, EDGE_AT[1] + 10]);
    const expected = (place.at(EDGE_AT[0] + 10, 0).x - 0) * 20 * place.s;
    const [found] = await scanRect(page, { x: 0, y: Math.max(0, inside.y - 6), w: Math.ceil(place.at(EDGE_AT[0] + 10, 0).x) + 8, h: Math.ceil(20 * place.s) + 12 }, [ORANGE]);
    console.log(`EDGE n=${found.n} expected=${expected.toFixed(0)} x0=${found.x0}`);
    requireThat(found.n > 0 && Math.abs(found.n - expected) <= expected / 4);
    requireThat(found.x0 === 0);
    await showsOnly(page, inside, ORANGE);
  });

  await check('vertical-pan', async () => {
    // V32: drag the map up by DRAG canvas pixels (content follows the pointer, so canvas rows fall by DRAG). Each corner colour is
    // present at its shifted window and absent at its unshifted one; the drag exceeds the sprite's height plus the margin, so no
    // unshifted window lies inside the moved footprint.
    const rect = await page.evaluate('document.querySelector("canvas.view").getBoundingClientRect().toJSON()');
    const startX = Math.round(rect.left + state.width - 20);
    const startY = Math.round(rect.top + state.height - 20);
    await mouse(page, 'mousePressed', startX, startY, true);
    await mouse(page, 'mouseMoved', startX, startY - Math.round(DRAG / 2), true);
    await mouse(page, 'mouseMoved', startX, startY - DRAG, true);
    await mouse(page, 'mouseReleased', startX, startY - DRAG);
    await delay(500);
    const moved = placer(state, { x: 0, y: -DRAG });
    const [cx, cy] = CORNER_AT;
    const blocks = [[[cx - 12, cy - 9], [cx - 6, cy - 3]], [[cx + 6, cy - 9], [cx + 12, cy - 3]], [[cx - 12, cy + 3], [cx - 6, cy + 9]], [[cx + 6, cy + 3], [cx + 12, cy + 9]]];
    for (let k = 0; k < 4; k += 1) {
      const [from, to] = blocks[k];
      await showsOnly(page, moved.rectOf(from, to), CORNERS[k]);
      requireThat((await countNear(page, place.rectOf(from, to), CORNERS[k])).n === 0);
    }
    requireThat(first.exceptions === 0);
  });
  await stop(first);

  await check('status-missing-file', async () => {
    // V30, one valid reference whose file the pack lacks: drawn 0 and one unresolved, not deferred or refused.
    const only = baseMap([{ texture: ref('absent'), x: 100, y: 100 }]);
    const run = await launch(await writeMap('missing.wonderdraft_map', only), join(directory, 'missing-out.wonderdraft_map'), {});
    await until(run.page, 'window.__viewerState().symbols !== ""', 60_000);
    const status = (await run.page.evaluate('window.__viewerState()')).symbols;
    requireThat(status.includes('symbols: 0 drawn') && status.includes('1 not found or unreadable'));
    requireThat(!status.includes('deferred') && !status.includes('refused'));
    requireThat(run.exceptions === 0);
    await stop(run);
  });

  await check('status-input-limit', async () => {
    // V30, 4097 distinct valid references trip the channel's input limit before any read: refused, not deferred or undrawn.
    const many = baseMap(Array.from({ length: 4097 }, (_, i) => ({ texture: ref(`n${i}`), x: 1 + (i % 300), y: 1 + (i % 190) })));
    const run = await launch(await writeMap('many.wonderdraft_map', many), join(directory, 'many-out.wonderdraft_map'), {});
    await until(run.page, 'window.__viewerState().symbols !== ""', 60_000);
    const status = (await run.page.evaluate('window.__viewerState()')).symbols;
    requireThat(status === 'symbols refused');
    requireThat(run.exceptions === 0);
    await stop(run);
  });
}

let failure;
try {
  await main();
} catch {
  failure = stage;
  // Synthetic values only: the stage that failed, the time spent, and what the page itself reported at that moment.
  console.log(`ELAPSED_MS ${Date.now() - startedAt}`);
  try {
    const seen = await probePage.evaluate('window.__viewerState ? window.__viewerState() : null', 5_000);
    console.log(`STATE ${JSON.stringify(seen)}`);
  } catch { console.log('STATE unavailable'); }
} finally {
  try { await cleanup(); } catch { failure ??= 'cleanup'; }
}
if (failure !== undefined) console.log(`FAIL ${failure}`);
console.log(`RESULT symbols passed=${passed} expected=${EXPECTED}`);
process.exitCode = failure === undefined && passed === EXPECTED ? 0 : 1;
