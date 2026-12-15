/// <reference lib="dom" />
// Card 2.13 RED at 3615a507d4dc, orientation amendment (V33, V35): retained layer lifetime and straight-alpha readback, not a GPU proof.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createSymbolLayer, swapSymbolLayer, unpremultiplyRows } from '../../src/renderer/render/symbols/layer.ts';
import type { SymbolScene } from '../../src/renderer/viewer/symbol-scene.ts';

const scene: SymbolScene = {
  pageSize: 32, page: new Uint8Array(32 * 32 * 4),
  records: Float32Array.of(1, 0, 0, 1, 2, 2, 0, 0, 2, 2, 0, 1, 1, 1, 1, 0),
  counts: { drawn: 1, unresolved: 0, invalid: 0, embedded: 0, oversize: 0, tinted: 0 },
};
type Name = 'texture' | 'framebuffer' | 'program' | 'shader' | 'vertex array' | 'buffer';
class Handle {
  readonly kind: Name;
  constructor(kind: Name) { this.kind = kind; }
}
class Texture extends Handle { constructor() { super('texture'); } }

function countingGl(failProgram = false, readback: Uint8Array | null = null) {
  const live = new Set<Handle>();
  const made: Handle[] = [];
  const deleted: Handle[] = [];
  const attachments = new Map<Handle, Handle>();
  let bound: Handle | null = null;
  const remember = <T extends Handle>(obj: T): T => { live.add(obj); made.push(obj); return obj; };
  const dispose = (obj: Handle) => { expect(live.delete(obj)).toBe(true); deleted.push(obj); };
  vi.stubGlobal('WebGLTexture', Texture);
  const constants = Object.fromEntries(`ARRAY_BUFFER STATIC_DRAW DYNAMIC_DRAW FLOAT RGBA8 RGBA UNSIGNED_BYTE UNSIGNED_SHORT
    TEXTURE_2D TEXTURE_MIN_FILTER TEXTURE_MAG_FILTER TEXTURE_WRAP_S TEXTURE_WRAP_T NEAREST LINEAR CLAMP_TO_EDGE REPEAT
    MAX_TEXTURE_SIZE UNPACK_ALIGNMENT TEXTURE0 VERTEX_SHADER FRAGMENT_SHADER COMPILE_STATUS LINK_STATUS
    MAX_COLOR_ATTACHMENTS DRAW_FRAMEBUFFER_BINDING READ_FRAMEBUFFER_BINDING DRAW_FRAMEBUFFER READ_FRAMEBUFFER FRAMEBUFFER
    COLOR_ATTACHMENT0 FRAMEBUFFER_COMPLETE BLEND FUNC_ADD ONE ONE_MINUS_SRC_ALPHA COLOR_BUFFER_BIT TRIANGLES NO_ERROR`.trim().split(/\s+/).map((name, index) => [name, index + 1]));
  const fake = {
    ...constants,
    createTexture: () => remember(new Texture()), deleteTexture: dispose,
    isTexture: (tex: Handle) => tex instanceof Texture && live.has(tex),
    createFramebuffer: () => remember(new Handle('framebuffer')), deleteFramebuffer: dispose,
    bindFramebuffer: (_target: number, fb: Handle | null) => { bound = fb; },
    framebufferTexture2D: (_target: number, _attachment: number, _textarget: number, texture: Handle) => {
      if (!bound) throw new Error('no framebuffer bound');
      attachments.set(bound, texture);
    },
    createShader: () => remember(new Handle('shader')), deleteShader: dispose,
    createProgram: () => failProgram ? null : remember(new Handle('program')), deleteProgram: dispose,
    createVertexArray: () => remember(new Handle('vertex array')), deleteVertexArray: dispose,
    createBuffer: () => remember(new Handle('buffer')), deleteBuffer: dispose,
    getShaderParameter: () => true, getProgramParameter: () => true, getUniformLocation: () => ({}),
    getError: () => constants.NO_ERROR, isContextLost: () => false,
    checkFramebufferStatus: () => constants.FRAMEBUFFER_COMPLETE,
    getParameter: (key: number) => {
      if (key === constants.MAX_TEXTURE_SIZE) return 4096;
      if (key === constants.MAX_COLOR_ATTACHMENTS || key === constants.UNPACK_ALIGNMENT) return 4;
      return null;
    },
    readPixels: (_x: number, _y: number, _w: number, _h: number, _format: number, _type: number, bytes: Uint8Array) => {
      bytes.fill(0);
      if (readback !== null) bytes.set(readback.subarray(0, bytes.length));
    },
  };
  const operations = `shaderSource compileShader attachShader bindAttribLocation linkProgram detachShader useProgram
    bindTexture texParameteri texStorage2D texSubImage2D texImage2D pixelStorei activeTexture
    drawBuffers readBuffer bindVertexArray bindBuffer bufferData bufferSubData enableVertexAttribArray
    vertexAttribPointer vertexAttribDivisor uniform2f uniform1i viewport clearColor enable disable blendEquation
    blendFuncSeparate clear drawArraysInstanced`.trim().split(/\s+/);
  for (const method of operations) Object.defineProperty(fake, method, { value: vi.fn() });
  return { gl: fake as unknown as WebGL2RenderingContext, live, made, deleted, attachments };
}
function handles(live: Iterable<Handle>, name: Name): Handle[] {
  return [...live].filter(obj => obj.kind === name);
}

afterEach(() => vi.unstubAllGlobals());

describe('symbol layer resource ownership', () => {
  it('V22 replaces the canvas-sized pair on resize and disposes every owned object across two layers', () => {
    const { gl, live, made, deleted, attachments } = countingGl();
    gl.createTexture();
    const callerTexture = made[made.length - 1];
    const first = createSymbolLayer(gl);
    first.draw(scene, scene.records, 8, 8);
    const [framebuffer] = handles(live, 'framebuffer');
    const target = attachments.get(framebuffer);
    const [atlas] = handles(live, 'texture').filter(obj => obj !== callerTexture && obj !== target);
    expect(atlas).toBeDefined();
    expect(target).toBeDefined();
    expect(framebuffer).toBeDefined();
    first.draw(scene, scene.records, 10, 8);
    expect(deleted).toContain(target);
    expect(deleted).toContain(framebuffer);
    expect(handles(live, 'texture')).toHaveLength(3); // caller, retained atlas and one new target
    expect(handles(live, 'framebuffer')).toHaveLength(1);
    expect(live.has(atlas)).toBe(true);
    first.dispose();
    const second = createSymbolLayer(gl);
    second.draw(scene, scene.records, 10, 8);
    expect(deleted).toContain(atlas);
    expect(live.has(atlas)).toBe(false);
    second.dispose();
    expect([...live]).toEqual([callerTexture]);
    expect(new Set(deleted)).toEqual(new Set(made.filter(obj => obj !== callerTexture)));
  });

  it('V26 returns a coded program-setup error when program creation fails', () => {
    const { gl, live } = countingGl(true);
    expect(() => createSymbolLayer(gl)).toThrow(expect.objectContaining({ code: 'PROGRAM' }));
    expect(live.size).toBe(0);
  });

  it('V29 disposes before a successful replacement, and catches the next setup failure', () => {
    const { gl } = countingGl();
    const prior = createSymbolLayer(gl);
    const replacement = createSymbolLayer(gl);
    const disposed = vi.spyOn(prior, 'dispose');
    const create = vi.fn(() => {
      expect(disposed).toHaveBeenCalledTimes(1);
      return replacement;
    });
    expect(swapSymbolLayer(prior, scene, create)).toEqual({ layer: replacement, refused: false });
    const disposeReplacement = vi.spyOn(replacement, 'dispose');
    const setupError = new Error('synthetic program setup refusal');
    const refuse = vi.fn(() => { throw setupError; });
    expect(swapSymbolLayer(replacement, scene, refuse)).toEqual({ layer: null, refused: true });
    expect(disposeReplacement).toHaveBeenCalledTimes(1);
    expect(refuse).toHaveBeenCalledTimes(1);
    expect(disposeReplacement.mock.invocationCallOrder[0]).toBeLessThan(refuse.mock.invocationCallOrder[0]);
  });
});

describe('straight-alpha readback', () => {
  const rgba = (...texels: number[][]) => Uint8Array.from(texels.flat());

  it('V33 unpremultiplyRows converts premultiplied rows to straight alpha', () => {
    expect(Array.from(unpremultiplyRows(rgba([10, 20, 30, 255])))).toEqual([10, 20, 30, 255]);
    expect(Array.from(unpremultiplyRows(rgba([9, 8, 7, 0])))).toEqual([0, 0, 0, 0]);
    expect(Array.from(unpremultiplyRows(rgba([64, 0, 0, 128])))).toEqual([128, 0, 0, 128]);
    expect(Array.from(unpremultiplyRows(rgba([200, 1, 0, 100])))).toEqual([255, 3, 0, 100]);
    const input = rgba([64, 0, 0, 128], [1, 2, 3, 255]);
    const copy = Uint8Array.from(input);
    const out = unpremultiplyRows(input);
    expect(out).not.toBe(input);
    expect(Array.from(input)).toEqual(Array.from(copy));
    expect(unpremultiplyRows(new Uint8Array(0))).toHaveLength(0);
    expect(() => unpremultiplyRows(new Uint8Array(6))).toThrow(RangeError);
  });

  it('V35 draw returns straight-alpha rows in the readback order, unflipped', () => {
    const premultiplied = rgba([64, 0, 0, 128], [64, 0, 0, 128], [1, 2, 3, 255], [0, 0, 0, 0]);
    const { gl } = countingGl(false, premultiplied);
    const layer = createSymbolLayer(gl);
    const rows = layer.draw(scene, scene.records, 2, 2);
    expect(Array.from(rows)).toEqual([128, 0, 0, 128, 128, 0, 0, 128, 1, 2, 3, 255, 0, 0, 0, 0]);
    layer.dispose();
    const uniform = countingGl(false, rgba([64, 0, 0, 128], [64, 0, 0, 128], [64, 0, 0, 128], [64, 0, 0, 128]));
    const flat = createSymbolLayer(uniform.gl).draw(scene, scene.records, 2, 2);
    expect(Array.from(flat)).toEqual(new Array(4).fill([128, 0, 0, 128]).flat());
    const zero = countingGl();
    const blank = createSymbolLayer(zero.gl).draw(scene, scene.records, 2, 2);
    expect(Array.from(blank)).toEqual(new Array(16).fill(0));
  });
});
