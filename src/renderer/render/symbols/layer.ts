// Card 2.13 (detail D5, D6): the retained symbol pass. The atlas page is uploaded once per scene and the
// canvas-sized target is replaced only when the frame size changes, so a still frame pays one draw and
// one readback. The shaders and the draw arithmetic are those of `drawSymbols`, which stays untouched.

import { checkGl, GlError } from '../gl/errors.ts';
import { createFramebuffer, readTexels, type GlFramebuffer } from '../gl/fbo.ts';
import { createProgram, type GlProgram } from '../gl/shader.ts';
import { createTexture2D, type GlTexture } from '../gl/texture.ts';
import type { SymbolScene } from '../../viewer/symbol-scene.ts';
import { SYMBOL_FRAGMENT, SYMBOL_VERTEX } from './shaders.ts';

export type SymbolLayer = {
  /** Draws `records` (one frame, in pixels) over the scene's page; returns straight-alpha RGBA8 rows in the readback's order (the first row is the framebuffer's bottom). */
  draw(scene: SymbolScene, records: Float32Array, width: number, height: number): Uint8Array;
  /** Deletes exactly what the layer created. Safe to call twice. */
  dispose(): void;
};

/**
 * Converts premultiplied RGBA8 rows to straight alpha. The pass blends with ONE, ONE_MINUS_SRC_ALPHA and its
 * fragment writes colour times alpha, so the readback is premultiplied, while the overlay blit blends layer rows
 * with SRC_ALPHA as straight alpha. A texel of alpha 0 becomes four zero bytes; otherwise each colour byte is
 * `min(255, round(c * 255 / a))` (a half rounds up) and alpha is kept. Returns a new array; the input is not modified.
 */
export function unpremultiplyRows(rgba: Uint8Array): Uint8Array {
  if (rgba.length % 4 !== 0) throw new RangeError(`unpremultiplyRows: ${rgba.length} bytes is not a multiple of four`);
  const out = new Uint8Array(rgba.length);
  for (let i = 0; i < rgba.length; i += 4) {
    const a = rgba[i + 3] as number;
    if (a === 0) continue;
    out[i + 3] = a;
    if (a === 255) {
      out[i] = rgba[i] as number;
      out[i + 1] = rgba[i + 1] as number;
      out[i + 2] = rgba[i + 2] as number;
      continue;
    }
    out[i] = Math.min(255, Math.round(((rgba[i] as number) * 255) / a));
    out[i + 1] = Math.min(255, Math.round(((rgba[i + 1] as number) * 255) / a));
    out[i + 2] = Math.min(255, Math.round(((rgba[i + 2] as number) * 255) / a));
  }
  return out;
}

function isSafeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value);
}

export function createSymbolLayer(gl: WebGL2RenderingContext): SymbolLayer {
  if (typeof gl !== 'object' || gl === null) {
    throw new GlError('CONTEXT', 'symbols: gl must be a WebGL2RenderingContext');
  }
  const program: GlProgram = createProgram(gl, {
    label: 'symbols-layer',
    vertex: SYMBOL_VERTEX,
    fragment: SYMBOL_FRAGMENT,
    uniforms: ['u_size', 'u_atlas'],
  });
  let vao: WebGLVertexArrayObject | null = null;
  let buffer: WebGLBuffer | null = null;
  try {
    vao = gl.createVertexArray();
    if (vao === null) throw new GlError('PROGRAM', 'symbols: createVertexArray returned null');
    buffer = gl.createBuffer();
    if (buffer === null) throw new GlError('PROGRAM', 'symbols: createBuffer returned null');
    gl.bindVertexArray(vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    for (let loc = 0; loc < 4; loc++) {
      gl.enableVertexAttribArray(loc);
      gl.vertexAttribPointer(loc, 4, gl.FLOAT, false, 64, loc * 16);
      gl.vertexAttribDivisor(loc, 1);
    }
    gl.bindVertexArray(null);
  } catch (error) {
    if (buffer !== null) gl.deleteBuffer(buffer);
    if (vao !== null) gl.deleteVertexArray(vao);
    program.dispose();
    throw error;
  }
  const vertexArray = vao;
  const records = buffer;

  let atlas: GlTexture | null = null;
  let atlasOf: SymbolScene | null = null;
  let target: GlTexture | null = null;
  let fb: GlFramebuffer | null = null;
  let disposed = false;

  function releaseTarget(): void {
    if (fb !== null) {
      fb.dispose();
      fb = null;
    }
    if (target !== null) {
      target.dispose();
      target = null;
    }
  }

  function releaseAtlas(): void {
    if (atlas !== null) {
      atlas.dispose();
      atlas = null;
    }
    atlasOf = null;
  }

  return {
    draw(scene, frame, width, height) {
      if (disposed) throw new GlError('UPLOAD', 'symbols: the layer is disposed');
      if (!isSafeInt(width) || width < 1 || !isSafeInt(height) || height < 1) {
        throw new GlError('UPLOAD', 'symbols: width and height must be safe ints >= 1');
      }
      if (!(frame instanceof Float32Array) || frame.length % 16 !== 0) {
        throw new GlError('UPLOAD', 'symbols: records must hold 16 floats per instance');
      }
      const side = scene.pageSize;
      if (!isSafeInt(side) || side < 1 || !(scene.page instanceof Uint8Array) || scene.page.length !== side * side * 4) {
        throw new GlError('UPLOAD', 'symbols: page must hold pageSize * pageSize RGBA8 texels');
      }
      if (atlasOf !== scene) {
        releaseAtlas();
        atlas = createTexture2D(gl, {
          width: side, height: side, format: 'RGBA8', filter: 'nearest', wrap: 'clamp', data: scene.page, label: 'symbols-atlas',
        });
        atlasOf = scene;
      }
      if (target === null || fb === null || target.width !== width || target.height !== height) {
        releaseTarget();
        const fresh = createTexture2D(gl, { width, height, format: 'RGBA8', label: 'symbols-target' });
        try {
          fb = createFramebuffer(gl, [fresh]);
        } catch (error) {
          fresh.dispose();
          throw error;
        }
        target = fresh;
      }
      const instances = frame.length / 16;
      gl.bindBuffer(gl.ARRAY_BUFFER, records);
      gl.bufferData(gl.ARRAY_BUFFER, frame, gl.DYNAMIC_DRAW);
      program.use();
      gl.uniform2f(program.uniforms['u_size'], width, height);
      gl.uniform1i(program.uniforms['u_atlas'], 0);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, (atlas as GlTexture).texture);
      fb.bind();
      gl.viewport(0, 0, width, height);
      gl.clearColor(0, 0, 0, 0);
      gl.clear(gl.COLOR_BUFFER_BIT);
      gl.enable(gl.BLEND);
      gl.blendEquation(gl.FUNC_ADD);
      gl.blendFuncSeparate(gl.ONE, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
      gl.bindVertexArray(vertexArray);
      if (instances > 0) gl.drawArraysInstanced(gl.TRIANGLES, 0, 6, instances);
      gl.bindVertexArray(null);
      gl.disable(gl.BLEND);
      const back = readTexels(gl, fb, 0, 0, 0, width, height);
      if (!(back instanceof Uint8Array) || back.length !== width * height * 4) {
        throw new GlError('FRAMEBUFFER', 'symbols: readback must be RGBA8 bytes');
      }
      checkGl(gl, 'symbols: draw');
      return unpremultiplyRows(back);
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      releaseTarget();
      releaseAtlas();
      gl.deleteBuffer(records);
      gl.deleteVertexArray(vertexArray);
      program.dispose();
    },
  };
}

/**
 * Replaces the viewer's symbol layer. The previous layer is disposed first; a setup failure in `create`
 * is caught and reported as `refused`, never rethrown, so a late scene cannot become an unhandled rejection.
 */
export function swapSymbolLayer(
  previous: SymbolLayer | null,
  scene: SymbolScene | null,
  create: () => SymbolLayer,
): { layer: SymbolLayer | null; refused: boolean } {
  if (previous !== null) previous.dispose();
  if (scene === null) return { layer: null, refused: false };
  try {
    return { layer: create(), refused: false };
  } catch {
    return { layer: null, refused: true };
  }
}
