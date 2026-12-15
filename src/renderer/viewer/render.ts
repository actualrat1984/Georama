// Card 2.1 (detail v1.2, D2 answered): turn a decoded map into pixels for the shell.
// Compose, then grade, then hand back rows ready for an ImageData. No DOM here, no UI here.
//
// The pipeline is deliberately two GPU passes with one readback between them, because the
// merged grade module takes bytes in and returns bytes out (render/grade/program.ts:16).
// Every draw is viewport-sized, so a 8000 x 4000 map never allocates a full-map readback.

import { buildFirstLightLayers, type RgbaRaster } from '../../core/firstlight/layers.ts';
import type { WdMap } from '../../core/formats/wonderdraft-map.ts';
import { R1_BASE, themeToGradeParamsClamped, type ThemeGradeInput } from '../../core/theme/mapping.ts';
import { thresholdFromWaterLevel } from '../render/compose/classify.ts';
import { createCompositor, type Compositor } from '../render/compose/compositor.ts';
import { createFramebuffer, readTexels, type GlFramebuffer } from '../render/gl/fbo.ts';
import { createTexture2D, type GlTexture } from '../render/gl/texture.ts';
import { drawBoxes } from '../render/boxes/program.ts';
import type { BoxRecord } from '../../core/boxes/record.ts';
import { OverlayCompositor } from './overlay-draw.ts';
import { labelLayerKey, overlayKey } from './overlay.ts';
import { toScreenLabel } from './drawlist.ts';
import { toViewSpaceBox } from './elements.ts';
import { createLabelPass, type LabelPass } from '../render/labels/pass.ts';
import { createSymbolLayer, swapSymbolLayer, type SymbolLayer } from '../render/symbols/layer.ts';
import { viewRecords, type SymbolScene } from './symbol-scene.ts';
import { metricOf, type CanvasMetric } from '../render/labels/raster.ts';
import type { PlanLabel } from '../../core/labels/plan.ts';
import { renderGrade, type GradeRenderParams } from '../render/grade/program.ts';
import { uploadRasterLayer } from '../render/layers/raster-upload.ts';
import type { ViewState } from '../render/view/viewport.ts';

export type ViewerStage = 'threshold' | 'layers' | 'upload' | 'compose' | 'grade';

export class ViewerError extends Error {
  readonly stage: ViewerStage;
  readonly code: string;
  constructor(stage: ViewerStage, code: string) {
    super(`viewer: ${stage} ${code}`);
    this.name = 'ViewerError';
    this.stage = stage;
    this.code = code;
  }
}


/** One page is enough for a viewer frame; the pass rebuilds when a glyph is missing. */
const LABEL_OPTIONS = Object.freeze({ scale: 1, pageSide: 1024, maxPages: 4, padding: 1 });

const LABEL_FAMILIES: Readonly<Record<string, string>> = Object.freeze({
  'marko-one': 'Marko One',
  'east-sea-dokdo': 'East Sea Dokdo',
  aladin: 'Aladin',
  'cinzel-decorative': 'Cinzel Decorative',
});

/** The CSS font string the label atlas rasterises with. An unknown key falls back to sans-serif. */
function labelFont(px: number, familyKey: string): string {
  const family = LABEL_FAMILIES[familyKey] ?? 'sans-serif';
  return `${px}px "${family}", sans-serif`;
}

export function labelMetric(codePoint: number, px: number, familyKey: string): CanvasMetric {
  return metricOf(codePoint, labelFont(px, familyKey));
}

export interface PreparedMap {
  readonly mapW: number;
  readonly mapH: number;
  readonly threshold: number;
  readonly gradeParams: GradeRenderParams;
  readonly mask: GlTexture;
  readonly ground: GlTexture;
  readonly water: GlTexture;
}

function asRaster(raster: { width: number; height: number; data: Uint8Array }): RgbaRaster {
  return { width: raster.width, height: raster.height, data: raster.data };
}

/** The upload path wants the format spelled out; the builder's output is always RGBA8. */
function asUpload(raster: { width: number; height: number; data: Uint8Array }): {
  width: number;
  height: number;
  format: 'RGBA8';
  data: Uint8Array;
} {
  return { width: raster.width, height: raster.height, format: 'RGBA8', data: raster.data };
}

/**
 * Build the three first-light layers for the whole map and upload them.
 * The three full-size arrays are local to this function and released when it returns,
 * so opening a second map does not stack them.
 */
/**
 * A map that does not carry a theme field still has to be viewable. The mapping itself never
 * defaults (it would hide bad data in the export path), so the fallback lives here, in the
 * viewer: a missing or non-finite field takes the documented base value for that field, and a
 * present but out-of-range value is still refused by `themeToGradeParams`.
 */
function gradeInputFor(theme: WdMap['theme']): ThemeGradeInput {
  const pick = (key: keyof ThemeGradeInput): number => {
    const value = theme[key];
    return typeof value === 'number' && Number.isFinite(value) ? value : R1_BASE[key];
  };
  return {
    waterHue: pick('waterHue'),
    waterSaturation: pick('waterSaturation'),
    waterValue: pick('waterValue'),
    vignetteStrength: pick('vignetteStrength'),
  };
}

function gradeParamsFor(theme: WdMap['theme']): GradeRenderParams {
  try {
    return themeToGradeParamsClamped(gradeInputFor(theme));
  } catch (error) {
    // The field name is not map content: it says which of the four refused, never its value.
    const message = error instanceof Error ? error.message : '';
    const field = ['waterHue', 'waterSaturation', 'waterValue', 'vignetteStrength']
      .find((name) => message.includes(name));
    const code = (error as { code?: string } | null)?.code ?? 'GL';
    throw new ViewerError('grade', field === undefined ? code : `${code}:${field}`);
  }
}

export async function prepareMap(gl: WebGL2RenderingContext, map: WdMap): Promise<PreparedMap> {
  const verdict = thresholdFromWaterLevel(map.waterLevel);
  if (!verdict.ok) throw new ViewerError('threshold', verdict.code);
  const built = buildFirstLightLayers({
    mask: asRaster(map.mask),
    ground: asRaster(map.ground),
    tint: asRaster(map.waterTint),
    threshold: verdict.threshold,
    x0: 0,
    y0: 0,
    width: map.mapWidth,
    height: map.mapHeight,
  });
  try {
    const maskLayer = await uploadRasterLayer(gl, asUpload(built.mask), { label: 'viewer-mask' });
    const groundLayer = await uploadRasterLayer(gl, asUpload(built.ground), { label: 'viewer-ground' });
    const waterLayer = await uploadRasterLayer(gl, asUpload(built.water), { label: 'viewer-water' });
    return {
      mapW: map.mapWidth,
      mapH: map.mapHeight,
      threshold: verdict.threshold,
      gradeParams: gradeParamsFor(map.theme),
      mask: maskLayer.texture,
      ground: groundLayer.texture,
      water: waterLayer.texture,
    };
  } catch (error) {
    throw new ViewerError('upload', (error as { code?: string } | null)?.code ?? 'GL');
  }
}

/**
 * Draws the view at the given pixel size and returns RGBA8 rows in top-down order,
 * ready for `new ImageData(...)`. The compose readback is bottom-up, so this is the one
 * place the rows are reversed; the export path takes the finished canvas, never these rows.
 */
export class ViewRenderer {
  private readonly gl: WebGL2RenderingContext;
  private readonly prepared: PreparedMap;
  private readonly compositor: Compositor;
  private target: GlTexture | null = null;
  private fb: GlFramebuffer | null = null;
  private width = 0;
  private height = 0;

  private readonly boxes: readonly BoxRecord[];
  private overlayCompositor: OverlayCompositor | null = null;
  private labelPass: LabelPass | null = null;
  private boxKey: string | null = null;
  private labelKey: string | null = null;
  private labelRows: Uint8Array | null = null;
  private boxRows: Uint8Array | null = null;
  private labels: readonly PlanLabel[];
  // Card 2.2 proof counters (detail v3.1, T1): one increment per cache miss, read through the getters.
  private labelComputeCount = 0;
  private boxComputeCount = 0;
  // Card 2.13 (D6): the retained symbol layer, drawn between the boxes and the labels.
  private symbolScene: SymbolScene | null = null;
  private symbolLayer: SymbolLayer | null = null;
  private symbolRefused = false;
  private symbolKey: string | null = null;
  private symbolRows: Uint8Array | null = null;
  private symbolComputeCount = 0;
  private symbolDrawn = 0;

  constructor(gl: WebGL2RenderingContext, prepared: PreparedMap, options: { boxes?: readonly BoxRecord[]; labels?: readonly PlanLabel[] } = {}) {
    this.gl = gl;
    this.prepared = prepared;
    this.compositor = createCompositor(gl);
    this.boxes = options.boxes ?? [];
    this.labels = options.labels ?? [];
  }

  setLabels(labels: readonly PlanLabel[]): void {
    this.labels = labels;
    this.labelRows = null;
    this.labelKey = null;
  }

  /**
   * Hands the renderer a symbol scene, or none. The previous layer is disposed first and a setup failure
   * is caught: it leaves no layer and sets the refused flag, so a late scene never becomes an unhandled rejection.
   */
  setSymbols(scene: SymbolScene | null): void {
    const swapped = swapSymbolLayer(this.symbolLayer, scene, () => createSymbolLayer(this.gl));
    this.symbolLayer = swapped.layer;
    this.symbolRefused = swapped.refused;
    this.symbolScene = swapped.layer === null ? null : scene;
    this.symbolRows = null;
    this.symbolKey = null;
    this.symbolDrawn = 0;
  }

  /** Label layers computed so far (cache misses). Read-only: the label-cache proof reads it. */
  get labelComputes(): number {
    return this.labelComputeCount;
  }

  /** Symbol layers computed so far (cache misses). Read-only: the symbol-cache proof reads it. */
  get symbolComputes(): number {
    return this.symbolComputeCount;
  }

  /** True when the last `setSymbols` could not create its layer. */
  get symbolsRefused(): boolean {
    return this.symbolRefused;
  }

  /** Sprite records that reached the canvas in the last frame (after culling). */
  get symbolsDrawn(): number {
    return this.symbolDrawn;
  }

  /** Border layers computed so far (cache misses). Read-only: the label-cache proof reads it. */
  get boxComputes(): number {
    return this.boxComputeCount;
  }

  private ensureTarget(width: number, height: number): void {
    if (this.target !== null && this.width === width && this.height === height) return;
    this.releaseTarget();
    this.target = createTexture2D(this.gl, { width, height, format: 'RGBA8', label: 'viewer-target' });
    this.fb = createFramebuffer(this.gl, [this.target]);
    this.width = width;
    this.height = height;
  }

  private releaseTarget(): void {
    if (this.fb !== null) {
      this.fb.dispose();
      this.fb = null;
    }
    if (this.target !== null) {
      this.gl.deleteTexture(this.target.texture);
      this.target = null;
    }
    this.width = 0;
    this.height = 0;
  }

  render(view: ViewState, width: number, height: number): Uint8Array {
    if (!Number.isInteger(width) || width < 1 || !Number.isInteger(height) || height < 1) {
      throw new ViewerError('compose', 'size');
    }
    this.ensureTarget(width, height);
    const target = this.target;
    const fb = this.fb;
    if (target === null || fb === null) throw new ViewerError('compose', 'target');
    try {
      this.compositor.draw({
        mask: this.prepared.mask,
        ground: this.prepared.ground,
        water: this.prepared.water,
        threshold: this.prepared.threshold,
        mapW: this.prepared.mapW,
        mapH: this.prepared.mapH,
        view,
        target,
      });
    } catch (error) {
      throw new ViewerError('compose', (error as { code?: string } | null)?.code ?? 'GL');
    }

    // Card 2.2 D1/D3: borders are drawn in view space and composited into the same framebuffer,
    // before the single readback below. A failure here is a ViewerError like any other, and the
    // map still shows terrain rather than nothing.
    if (this.boxes.length > 0) {
      const records: BoxRecord[] = [];
      for (const box of this.boxes) {
        const transformed = toViewSpaceBox(box, view, height, this.prepared.mapH);
        if (transformed !== null) records.push(transformed);
      }
      if (records.length > 0) {
        // The layer is a function of the view and the canvas, so a still frame reuses it instead
        // of paying a readback and an upload per paint. A change of map creates a new renderer,
        // which resets the cache.
        const key = overlayKey(view, width, height);
        if (this.boxRows === null || this.boxKey !== key) {
          try {
            this.boxRows = drawBoxes(this.gl, records, width, height);
            this.boxKey = key;
            this.boxComputeCount += 1;
          } catch (error) {
            throw new ViewerError('compose', (error as { code?: string } | null)?.code ?? 'GL');
          }
        }
        try {
          this.overlayCompositor ??= new OverlayCompositor(this.gl);
          this.overlayCompositor.draw(fb, target, { width, height, rows: this.boxRows });
        } catch (error) {
          throw new ViewerError('compose', (error as { code?: string } | null)?.code ?? 'GL');
        }
      }
    }

    // Card 2.13 D6: symbols over borders and under labels, in the same framebuffer. The frame's records are
    // culled and projected here; the layer is a function of the view, the canvas and the instance count,
    // so a still frame reuses its rows instead of paying a draw and a readback.
    this.symbolDrawn = 0;
    if (this.symbolLayer !== null && this.symbolScene !== null) {
      try {
        const records = viewRecords(this.symbolScene, view, width, height, this.prepared.mapH);
        if (records.length > 0) {
          const key = `${overlayKey(view, width, height)}|${records.length / 16}`;
          if (this.symbolRows === null || this.symbolKey !== key) {
            this.symbolRows = this.symbolLayer.draw(this.symbolScene, records, width, height);
            this.symbolKey = key;
            this.symbolComputeCount += 1;
          }
          this.overlayCompositor ??= new OverlayCompositor(this.gl);
          this.overlayCompositor.draw(fb, target, { width, height, rows: this.symbolRows });
          this.symbolDrawn = records.length / 16;
        }
      } catch (error) {
        throw new ViewerError('compose', (error as { code?: string } | null)?.code ?? 'GL');
      }
    }

    // Card 2.2 D2: labels over borders, in the same framebuffer. Anchors are converted to screen
    // space here, because the pass lays text out at page scale and knows nothing of the view.
    if (this.labels.length > 0) {
      try {
        const screenLabels = this.labels.map((plan) => toScreenLabel(plan, view, height));
        // Like the border layer, this is a function of the view and the canvas, so a still frame
        // reuses it. Text is the expensive one: the pass re-rasterises and re-packs glyphs.
        const key = labelLayerKey(view, width, height, screenLabels.length);
        if (this.labelRows === null || this.labelKey !== key) {
          this.labelPass ??= createLabelPass();
          const frame = this.labelPass.frame(this.gl, {
            labels: screenLabels,
            font: labelFont,
            options: LABEL_OPTIONS,
            width,
            height,
            readback: true,
          });
          this.labelRows = frame.pixels ?? null;
          this.labelKey = this.labelRows === null ? null : key;
          this.labelComputeCount += 1;
        }
        if (this.labelRows !== null) {
          this.overlayCompositor ??= new OverlayCompositor(this.gl);
          this.overlayCompositor.draw(fb, target, { width, height, rows: this.labelRows });
        }
      } catch (error) {
        throw new ViewerError('compose', (error as { code?: string } | null)?.code ?? 'GL');
      }
    }

    let composed: Uint8Array;
    try {
      const read = readTexels(this.gl, fb, 0, 0, 0, width, height);
      if (!(read instanceof Uint8Array)) throw new ViewerError('compose', 'format');
      composed = read;
    } catch (error) {
      if (error instanceof ViewerError) throw error;
      throw new ViewerError('compose', (error as { code?: string } | null)?.code ?? 'GL');
    }
    let graded: Uint8Array;
    try {
      graded = renderGrade(this.gl, composed, width, height, this.prepared.gradeParams);
    } catch (error) {
      throw new ViewerError('grade', (error as { code?: string } | null)?.code ?? 'GL');
    }
    if (graded.length !== width * height * 4) throw new ViewerError('grade', 'length');
    const rowBytes = width * 4;
    const out = new Uint8Array(graded.length);
    for (let y = 0; y < height; y++) {
      out.set(graded.subarray(y * rowBytes, (y + 1) * rowBytes), (height - 1 - y) * rowBytes);
    }
    return out;
  }

  dispose(): void {
    this.releaseTarget();
    this.compositor.dispose();
    if (this.overlayCompositor !== null) {
      this.overlayCompositor.dispose();
      this.overlayCompositor = null;
    }
    if (this.labelPass !== null) {
      this.labelPass.dispose(this.gl);
      this.labelPass = null;
    }
    if (this.symbolLayer !== null) {
      this.symbolLayer.dispose();
      this.symbolLayer = null;
    }
    this.symbolScene = null;
    this.symbolRows = null;
    this.symbolKey = null;
    this.boxRows = null;
    this.boxKey = null;
    this.labelRows = null;
    this.labelKey = null;
  }
}
