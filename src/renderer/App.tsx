// Viewer shell and Card 2.12 label editing. The session owns edits and history;
// the page owns input, painting and the lifetime of the open document.
import { useCallback, useEffect, useRef, useState } from 'preact/hooks';
import { collectMapAssetRefs } from '../core/assets/map-refs.ts';
import { labelBox, pickLabel } from '../core/labels/hit.ts';
import type { PlanLabel } from '../core/labels/plan.ts';
import type { WdMap } from '../core/formats/wonderdraft-map.ts';
import { BRAND } from '../shared/brand';
import type { AppInfo, OpenMapResult, ReadSymbolsResult } from '../shared/ipc';
import { createGlContext, type GlContext } from './render/gl/context.ts';
import { panBy, screenToMap, type ViewState } from './render/view/viewport.ts';
import { toScreenLabel } from './viewer/drawlist.ts';
import { fieldKeyFor, shortcutFor, type EditShortcut } from './viewer/edit-keys.ts';
import { boxesFor, syntheticBoxRecord, syntheticLabelRecord } from './viewer/elements.ts';
import { exportCanvas } from './viewer/export.ts';
import { proveLabelCache } from './viewer/labelcache-proof.ts';
import { LabelSession, type SessionVerdict } from './viewer/label-session.ts';
import { decodeForDisplay } from './viewer/open.ts';
import { planOverlay } from './viewer/overlay.ts';
import { labelMetric, prepareMap, ViewRenderer, type PreparedMap } from './viewer/render.ts';
import { buildSymbolScene, createSymbolLoadGate, interpretReadResult, type SymbolCounts, type SymbolScene } from './viewer/symbol-scene.ts';
import { fitFor, panFromDrag, toViewportY, zoomFromWheel } from './viewer/view.ts';

type Status = { kind: 'idle' | 'busy' | 'ok' | 'error'; text: string };
type SymbolToken = { readonly id: number; readonly key: unknown };
type Point = { x: number; y: number };
type Gesture =
  | { kind: 'pan'; id: number; last: Point }
  | { kind: 'label'; id: number; start: Point; offset: Point; moved: boolean; preview: boolean; last?: Point };

interface Loaded {
  readonly prepared: PreparedMap;
  readonly renderer: ViewRenderer;
  readonly view: ViewState;
  readonly name: string;
  readonly session: LabelSession;
  readonly syntheticLabel: PlanLabel | null;
}

function canvasPoint(canvas: HTMLCanvasElement, event: PointerEvent): Point {
  const rect = canvas.getBoundingClientRect();
  return { x: event.clientX - rect.left, y: event.clientY - rect.top };
}

function withSynthetic(labels: readonly PlanLabel[], synthetic: PlanLabel | null): readonly PlanLabel[] {
  return synthetic === null ? labels : [...labels, synthetic];
}

/** The status wording of the symbols state (D7); `none` adds nothing, and the unresolved reason says what the store cannot tell apart (R5). */
function symbolsText(state: ReturnType<typeof planOverlay>['symbols'], counts: SymbolCounts | null): string {
  if (state === 'none') return '';
  if (state === 'deferred') return 'symbols deferred (no pack found)';
  if (state === 'refused' || counts === null) return 'symbols refused';
  const reasons = ([['unresolved', 'not found or unreadable'], ['invalid', 'invalid'], ['embedded', 'embedded'], ['oversize', 'too large']] as const)
    .filter(([key]) => counts[key] > 0).map(([key, words]) => `, ${counts[key]} ${words}`).join('');
  return `symbols: ${counts.drawn} drawn, ${counts.tinted} tinted (colour not applied)${reasons}`;
}

/**
 * Card 2.13 cache proof (test surface only): two paints of one view, one pan, one more paint. Returns the recompute
 * and drawn-record counts after each paint for the hidden script to read; it draws nothing the app keeps.
 */
function proveSymbolCache(renderer: ViewRenderer, view: ViewState, canvas: HTMLCanvasElement | null): unknown {
  try {
    if (canvas === null) return { error: 'canvas' };
    const panned = panBy(view, 37, 19);
    if (!panned.ok) return { error: 'view' };
    const paints: { computes: number; drawn: number }[] = [];
    for (const next of [view, view, panned.view]) {
      renderer.render(next, canvas.width, canvas.height);
      paints.push({ computes: renderer.symbolComputes, drawn: renderer.symbolsDrawn });
    }
    return { paints };
  } catch (error) {
    return { error: (error as { code?: string } | null)?.code ?? 'proof' };
  }
}

function paintSelection(context: CanvasRenderingContext2D, loaded: Loaded, height: number): void {
  const selected = loaded.session.selected();
  if (selected === undefined) return;
  const plan = loaded.session.plan().find((label) => label.id === selected.id);
  if (plan === undefined) return;
  const box = labelBox(toScreenLabel(plan, loaded.view, height), labelMetric);
  if (box === undefined) return;
  context.save();
  context.translate(box.ax, box.ay);
  context.rotate(box.angle);
  context.strokeStyle = '#e6c67b';
  context.lineWidth = 2;
  context.strokeRect(-box.halfW, -box.up, 2 * box.halfW, box.up + box.down);
  context.restore();
}

export function App() {
  const glCanvas = useRef<HTMLCanvasElement | null>(null);
  const viewCanvas = useRef<HTMLCanvasElement | null>(null);
  const glRef = useRef<GlContext | null>(null);
  const loadedRef = useRef<Loaded | null>(null);
  const stage = useRef<HTMLElement | null>(null);
  const gesture = useRef<Gesture | null>(null);
  const textField = useRef<HTMLInputElement | null>(null);
  const io = useRef(false);
  const frameRef = useRef<number | null>(null);
  const openedRef = useRef(false);
  const symbolGate = useRef(createSymbolLoadGate());

  const [status, setStatus] = useState<Status>({ kind: 'idle', text: 'No map open.' });
  const statusRef = useRef<Status>(status);
  // The symbols line is its own state: another status written while the pack is read (a label edit, a save) cannot drop it.
  const [symbolsLine, setSymbolsLine] = useState('');
  const symbolsLineRef = useRef('');
  const [loadedName, setLoadedName] = useState<string | null>(null);
  const [info, setInfo] = useState<AppInfo | null>(null);
  const [infoUnavailable, setInfoUnavailable] = useState(false);
  const [busy, setBusy] = useState(false);
  const [tools, setTools] = useState({ selected: false, undo: false, redo: false });
  const [text, setText] = useState('');

  const update = useCallback((next: Status) => {
    statusRef.current = next;
    setStatus(next);
  }, []);
  const showSymbols = useCallback((text: string) => {
    symbolsLineRef.current = text;
    setSymbolsLine(text);
  }, []);

  const paint = useCallback(() => {
    const loaded = loadedRef.current;
    const canvas = viewCanvas.current;
    if (loaded === null || canvas === null) return;
    const { width, height } = canvas;
    if (width < 1 || height < 1) return;
    try {
      const rgba = loaded.renderer.render(loaded.view, width, height);
      const context = canvas.getContext('2d');
      if (context === null) return;
      const pixels = new Uint8ClampedArray(rgba.byteLength);
      pixels.set(rgba);
      context.putImageData(new ImageData(pixels, width, height), 0, 0);
      paintSelection(context, loaded, height);
    } catch (error) {
      const code = (error as { code?: string }).code ?? 'GL';
      update({ kind: 'error', text: `draw ${code}` });
    }
  }, [update]);

  const schedulePaint = useCallback(() => {
    if (frameRef.current !== null) return;
    frameRef.current = requestAnimationFrame(() => {
      frameRef.current = null;
      paint();
    });
  }, [paint]);

  const refreshTools = useCallback((session: LabelSession) => {
    setTools({ selected: session.selected() !== undefined, undo: session.canUndo(), redo: session.canRedo() });
    setText(session.fieldText());
  }, []);

  const syncPlan = useCallback((loaded: Loaded, generation: number) => {
    if (generation === loaded.session.generation()) return;
    loaded.renderer.setLabels(withSynthetic(loaded.session.plan(), loaded.syntheticLabel));
    schedulePaint();
  }, [schedulePaint]);

  const reportDirty = useCallback(async (loaded: Loaded) => {
    try {
      const result = await window.georamaViewer.setDirty(loaded.session.dirty());
      if (!result.ok && loadedRef.current?.session === loaded.session) update({ kind: 'error', text: 'dirty input' });
    } catch {
      if (loadedRef.current?.session === loaded.session) update({ kind: 'error', text: 'dirty ipc' });
    }
  }, [update]);

  const finishEdit = useCallback((loaded: Loaded, generation: number, result: SessionVerdict<void>) => {
    syncPlan(loaded, generation);
    if (!result.ok) {
      update({ kind: 'error', text: `edit ${result.code}` });
      return;
    }
    refreshTools(loaded.session);
    update({ kind: 'ok', text: 'Edited.' });
    void reportDirty(loaded);
  }, [refreshTools, reportDirty, syncPlan, update]);

  const cancelGesture = useCallback(() => {
    const current = gesture.current;
    gesture.current = null;
    if (current === null) return;
    const loaded = loadedRef.current;
    if (current.kind === 'label' && loaded !== null) {
      const generation = loaded.session.generation();
      loaded.session.cancelDrag();
      syncPlan(loaded, generation);
    }
    if (stage.current?.hasPointerCapture(current.id)) stage.current.releasePointerCapture(current.id);
  }, [syncPlan]);

  const beginIO = useCallback(() => {
    if (io.current) return false;
    io.current = true;
    setBusy(true);
    cancelGesture();
    return true;
  }, [cancelGesture]);

  const endIO = useCallback(() => {
    io.current = false;
    setBusy(false);
  }, []);

  /**
   * D7: the pack read runs after the terrain is shown and is detached from `load`. A result touches nothing but the
   * symbol layer and the status line, and only while its token is still the latest one for the same document.
   */
  const loadSymbols = useCallback(async (map: WdMap, loaded: Loaded, token: SymbolToken) => {
    const mapSymbolCount = map.symbols.length;
    if (mapSymbolCount === 0) return;
    let result: ReadSymbolsResult;
    try {
      const references = collectMapAssetRefs(map).groups.filter(group => group.kind === 'symbol').map(group => group.reference);
      result = await window.georamaViewer.readSymbols(references);
    } catch {
      result = { ok: false, code: 'store' };
    }
    if (!symbolGate.current.isCurrent(token, loadedRef.current?.prepared)) return;
    const route = interpretReadResult(result);
    if (route === 'drop') return;
    let scene: SymbolScene | null = null;
    let refused = route === 'refused';
    if (route === 'build' && result.ok) {
      try {
        const built = buildSymbolScene(map, result);
        if (built.ok) {
          loaded.renderer.setSymbols(built.scene);
          scene = loaded.renderer.symbolsRefused ? null : built.scene;
          refused = loaded.renderer.symbolsRefused;
        } else {
          refused = true;
        }
      } catch {
        refused = true;
      }
    }
    const plan = planOverlay({
      boxes: [], labels: [], symbols: scene?.counts.drawn ?? 0, mapSymbolCount,
      symbolRootReachable: result.ok && (result.install || result.userData), symbolSceneRefused: refused,
    });
    showSymbols(symbolsText(plan.symbols, scene?.counts ?? null));
    if (scene === null) return;
    paint();
    schedulePaint();
    if (window.georamaTest?.symbolCacheProof === true) {
      window.__symbolCacheProof = proveSymbolCache(loaded.renderer, loadedRef.current?.view ?? loaded.view, viewCanvas.current);
    }
  }, [paint, schedulePaint, showSymbols]);

  const load = useCallback(async (result: OpenMapResult) => {
    if (result.cancelled) {
      update({ kind: 'idle', text: 'Open cancelled.' });
      return;
    }
    if (!result.ok) {
      update({ kind: 'error', text: `open ${result.code}` });
      return;
    }
    const decoded = decodeForDisplay(result.bytes);
    if (!decoded.ok) {
      update({ kind: 'error', text: `decode ${decoded.code}` });
      return;
    }
    const gl = glRef.current;
    const canvas = viewCanvas.current;
    if (gl === null || canvas === null) {
      update({ kind: 'error', text: 'no canvas' });
      return;
    }
    update({ kind: 'busy', text: 'Building layers…' });
    try {
      const elements = boxesFor(decoded.map);
      const synthetic = syntheticBoxRecord(window.georamaTest?.syntheticBox ?? '');
      const session = new LabelSession(decoded.map, result.bytes, result.name);
      const syntheticLabel = syntheticLabelRecord(window.georamaTest?.syntheticLabel ?? '');
      const boxes = synthetic === null ? elements.boxes : [...elements.boxes, synthetic];
      const labels = withSynthetic(session.plan(), syntheticLabel);
      const prepared = await prepareMap(gl.gl, decoded.map);
      const renderer = new ViewRenderer(gl.gl, prepared, { boxes, labels });
      const fit = fitFor(prepared.mapW, prepared.mapH, canvas.width, canvas.height);
      if (!fit.ok) {
        renderer.dispose();
        update({ kind: 'error', text: `fit ${fit.code}` });
        return;
      }
      const previous = loadedRef.current;
      const loaded = { prepared, renderer, view: fit.view, name: result.name, session, syntheticLabel };
      loadedRef.current = loaded;
      // The token is taken right after the document is installed and before the first await, so a failed
      // open (which never reaches here) leaves the previous map's token live.
      const token = symbolGate.current.begin(prepared);
      showSymbols('');  // the previous map's line goes with the previous document, before anything below can throw
      previous?.renderer.dispose();
      setLoadedName(result.name);
      refreshTools(session);
      update({ kind: 'ok', text: `${prepared.mapW} x ${prepared.mapH}` });
      schedulePaint();
      void loadSymbols(decoded.map, loaded, token).catch(() => {
        if (symbolGate.current.isCurrent(token, loadedRef.current?.prepared)) showSymbols('symbols refused');
      });
      await reportDirty(loaded);
      if (window.georamaTest?.labelCacheProof === true) {
        window.__labelCacheProof = proveLabelCache(gl.gl, prepared, { boxes, labels }, fit.view, canvas.width, canvas.height);
      }
    } catch (error) {
      const code = (error as { code?: string }).code ?? 'GL';
      update({ kind: 'error', text: `layers ${code}` });
    }
  }, [loadSymbols, refreshTools, reportDirty, schedulePaint, showSymbols, update]);

  const openWith = useCallback(async (read: () => Promise<OpenMapResult>, errorCode: string) => {
    if (!beginIO()) return;
    update({ kind: 'busy', text: 'Opening map…' });
    try {
      await load(await read());
    } catch {
      update({ kind: 'error', text: errorCode });
    } finally {
      endIO();
    }
  }, [beginIO, endIO, load, update]);

  const open = () => void openWith(() => window.georamaViewer.openMap(), 'open ipc');

  const saveView = async () => {
    const canvas = viewCanvas.current;
    const loaded = loadedRef.current;
    if (canvas === null || loaded === null || !beginIO()) return;
    try {
      const result = await exportCanvas(canvas);
      if (!result.ok) {
        update({ kind: 'error', text: `export ${result.code}` });
        return;
      }
      const saved = await window.georamaViewer.savePng(result.bytes, `${loaded.name}.png`);
      update(saved.saved ? { kind: 'ok', text: 'Saved.' } : { kind: 'error', text: `save ${saved.code}` });
    } catch {
      update({ kind: 'error', text: 'save ipc' });
    } finally {
      endIO();
    }
  };

  const saveMapAs = async () => {
    const loaded = loadedRef.current;
    if (loaded === null || !beginIO()) return;
    try {
      const payload = loaded.session.save();
      if (!payload.ok) {
        update({ kind: 'error', text: `save ${payload.code}` });
        return;
      }
      const test = window.georamaTest;
      const saved = test === undefined
        ? await window.georamaViewer.saveMap(payload.bytes, payload.suggestedName)
        : await test.saveMap(payload.bytes);
      if (saved.saved) {
        loaded.session.markSaved(payload.revision);
        update({ kind: 'ok', text: 'Map saved.' });
        await reportDirty(loaded);
      } else if (saved.code === 'cancel') {
        update({ kind: 'idle', text: 'Save cancelled.' });
      } else {
        update({ kind: 'error', text: `save ${saved.code}` });
      }
    } catch {
      update({ kind: 'error', text: 'save ipc' });
    } finally {
      endIO();
    }
  };

  const history = useCallback((command: EditShortcut) => {
    const loaded = loadedRef.current;
    if (io.current || loaded === null) return;
    const generation = loaded.session.generation();
    const result = command === 'undo' ? loaded.session.undo() : loaded.session.redo();
    finishEdit(loaded, generation, result);
  }, [finishEdit]);

  useEffect(() => {
    // Welcome line, the public main's pattern: the info is read once, and a rejected read is shown.
    let active = true;
    void window.georama.getAppInfo().then(
      (result) => { if (active) setInfo(result); },
      () => { if (active) setInfoUnavailable(true); },
    );
    return () => { active = false; };
  }, []);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (io.current) return;
      const command = shortcutFor({ key: event.key, ctrlKey: event.ctrlKey, shiftKey: event.shiftKey,
        altKey: event.altKey, metaKey: event.metaKey, inTextField: event.target === textField.current });
      if (command === undefined) return;
      event.preventDefault();
      history(command);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [history]);

  const onFieldKey = (event: KeyboardEvent) => {
    const loaded = loadedRef.current;
    const field = textField.current;
    if (io.current || loaded === null || field === null) return;
    const action = fieldKeyFor(event.key);
    if (action === undefined) return;
    event.preventDefault();
    if (action === 'revert') {
      setText(loaded.session.fieldText());
      return;
    }
    const generation = loaded.session.generation();
    finishEdit(loaded, generation, loaded.session.applyText(field.value));
  };

  useEffect(() => {
    // Keep the existing read-only viewer reporter and harness surface.
    const phase = { value: 'init' };
    const host = window as unknown as { __viewerState?: () => unknown };
    host.__viewerState = () => {
      const loaded = loadedRef.current;
      const canvas = viewCanvas.current;
      const base = {
        phase: phase.value,
        hook: window.georamaTest !== undefined,
        width: canvas?.width ?? 0,
        height: canvas?.height ?? 0,
        status: statusRef.current.text,
        symbols: symbolsLineRef.current,
      };
      return loaded === null ? { ...base, loaded: false } : {
        ...base, loaded: true, mapW: loaded.prepared.mapW, mapH: loaded.prepared.mapH, scale: loaded.view.scale,
        dirty: loaded.session.dirty(),
      };
    };

    const canvas = viewCanvas.current;
    const hidden = glCanvas.current;
    if (canvas === null || hidden === null) {
      phase.value = 'no-canvas';
      return () => { host.__viewerState = undefined; };
    }
    let gl: GlContext;
    try {
      gl = createGlContext(hidden);
    } catch (error) {
      const detail = error instanceof Error ? error.message.slice(0, 60) : String(error).slice(0, 60);
      phase.value = `gl-failed: ${detail}`;
      update({ kind: 'error', text: `draw ${detail}` });
      return () => { host.__viewerState = undefined; };
    }
    glRef.current = gl;

    const resize = () => {
      const rect = canvas.parentElement?.getBoundingClientRect();
      const width = Math.max(1, Math.floor(rect?.width || window.innerWidth || 1280));
      const height = Math.max(1, Math.floor(rect?.height || window.innerHeight || 720));
      canvas.width = width;
      canvas.height = height;
      hidden.width = width;
      hidden.height = height;
      const loaded = loadedRef.current;
      if (loaded !== null) {
        const fit = fitFor(loaded.prepared.mapW, loaded.prepared.mapH, width, height);
        if (fit.ok) loadedRef.current = { ...loaded, view: fit.view };
      }
      schedulePaint();
    };
    resize();
    window.addEventListener('resize', resize);
    phase.value = 'ready';
    const test = window.georamaTest;
    if (test !== undefined && test.mapPath.length > 0 && !openedRef.current) {
      openedRef.current = true;
      phase.value = 'opening';
      void openWith(() => test.openPath(test.mapPath), 'harness open');
    }
    return () => {
      window.removeEventListener('resize', resize);
      if (frameRef.current !== null) cancelAnimationFrame(frameRef.current);
      frameRef.current = null;
      loadedRef.current?.renderer.dispose();
      loadedRef.current = null;
      gl.dispose();
      glRef.current = null;
      host.__viewerState = undefined;
    };
  }, [openWith, schedulePaint, update]);

  const onPointerDown = (event: PointerEvent) => {
    const loaded = loadedRef.current;
    const canvas = viewCanvas.current;
    if (io.current || gesture.current !== null || event.button !== 0 || loaded === null || canvas === null) return;
    const point = canvasPoint(canvas, event);
    const plan = loaded.session.plan();
    const id = pickLabel(plan.map((label) => toScreenLabel(label, loaded.view, canvas.height)), point.x, point.y, 4, labelMetric);
    const selected = id === undefined ? undefined : plan.find((label) => label.id === id);
    if (selected === undefined) {
      loaded.session.select(undefined);
      gesture.current = { kind: 'pan', id: event.pointerId, last: point };
    } else {
      const picked = loaded.session.select(selected.id);
      if (!picked.ok) {
        update({ kind: 'error', text: `edit ${picked.code}` });
        return;
      }
      const map = screenToMap(loaded.view, point.x, toViewportY(point.y, canvas.height));
      if (map.ok) {
        gesture.current = { kind: 'label', id: event.pointerId, start: point,
          offset: { x: selected.anchor.x - map.u, y: selected.anchor.y - map.v }, moved: false, preview: false };
      }
    }
    refreshTools(loaded.session);
    schedulePaint();
    if (gesture.current !== null) stage.current?.setPointerCapture(event.pointerId);
  };

  const onPointerMove = (event: PointerEvent) => {
    const drag = gesture.current;
    const loaded = loadedRef.current;
    const canvas = viewCanvas.current;
    if (io.current || drag === null || drag.id !== event.pointerId || loaded === null || canvas === null) return;
    const point = canvasPoint(canvas, event);
    if (drag.kind === 'label') {
      if (!drag.moved && Math.hypot(point.x - drag.start.x, point.y - drag.start.y) < 4) return;
      drag.moved = true;
      const map = screenToMap(loaded.view, point.x, toViewportY(point.y, canvas.height));
      if (!map.ok) return;
      const anchor = { x: map.u + drag.offset.x, y: map.v + drag.offset.y };
      const generation = loaded.session.generation();
      drag.last = anchor;
      const result = loaded.session.dragTo(anchor.x, anchor.y);
      if (result.ok) drag.preview = true;
      else update({ kind: 'error', text: `edit ${result.code}` });
      syncPlan(loaded, generation);
      return;
    }
    const moved = panFromDrag(loaded.view, point.x - drag.last.x, point.y - drag.last.y);
    drag.last = point;
    if (moved.ok) {
      loadedRef.current = { ...loaded, view: moved.view };
      schedulePaint();
    }
  };

  const onPointerUp = (event: PointerEvent) => {
    const drag = gesture.current;
    if (drag === null || drag.id !== event.pointerId) return;
    gesture.current = null;
    const loaded = loadedRef.current;
    if (drag.kind === 'label' && drag.preview && drag.last !== undefined && loaded !== null && !io.current) {
      const generation = loaded.session.generation();
      finishEdit(loaded, generation, loaded.session.dropAt(drag.last.x, drag.last.y));
    }
  };

  const onPointerCancel = (event: PointerEvent) => {
    if (gesture.current?.id === event.pointerId) cancelGesture();
  };

  const onWheel = (event: WheelEvent) => {
    event.preventDefault();
    const loaded = loadedRef.current;
    const canvas = viewCanvas.current;
    if (io.current || loaded === null || canvas === null) return;
    const rect = canvas.getBoundingClientRect();
    const factor = event.deltaY < 0 ? 1.15 : 1 / 1.15;
    const zoomed = zoomFromWheel(loaded.view, factor, event.clientX - rect.left, event.clientY - rect.top, canvas.height);
    if (zoomed.ok) {
      loadedRef.current = { ...loaded, view: zoomed.view };
      schedulePaint();
    }
  };

  return (
    <main class="viewer">
      <header class="toolbar">
        <h1>{BRAND.name}</h1>
        <button type="button" onClick={open} disabled={busy}>Open map…</button>
        <button type="button" onClick={saveView} disabled={busy || loadedName === null}>Save view as PNG…</button>
        <button type="button" onClick={saveMapAs} disabled={busy || loadedName === null}>Save map as…</button>
        <button type="button" onClick={() => history('undo')} disabled={busy || !tools.undo}>Undo</button>
        <button type="button" onClick={() => history('redo')} disabled={busy || !tools.redo}>Redo</button>
        <label class="label-field">Label text
          <input ref={textField} type="text" value={text} disabled={busy || !tools.selected}
            onInput={(event) => { if (!io.current) setText(event.currentTarget.value); }} onKeyDown={onFieldKey} />
        </label>
        <span class="app-info" aria-live="polite">
          {info
            ? `v${info.version} · Electron ${info.electron} · Chromium ${info.chrome}`
            : infoUnavailable ? 'App information unavailable.' : 'Starting…'}
        </span>
        {/* One element that never wraps the toolbar: a longer status shrinks the stage under a canvas sized at load, so the text is cut with an ellipsis and the title holds it whole. */}
        <span class="status" aria-live="polite" data-kind={status.kind} title={symbolsLine === '' ? status.text : `${status.text} — ${symbolsLine}`}>{symbolsLine === '' ? status.text : `${status.text} — ${symbolsLine}`}</span>
      </header>
      <section ref={stage} class="stage" onPointerDown={onPointerDown} onPointerMove={onPointerMove}
        onPointerUp={onPointerUp} onPointerCancel={onPointerCancel} onLostPointerCapture={onPointerCancel} onWheel={onWheel}>
        <canvas ref={glCanvas} class="gl" aria-hidden="true" />
        <canvas ref={viewCanvas} class="view" aria-label="Map view" />
      </section>
      <footer class="hint">
        {loadedName === null ? 'Open a .wonderdraft_map to begin.' : `${loadedName} — drag labels to move them; drag the map to pan, wheel to zoom.`}
      </footer>
    </main>
  );
}
