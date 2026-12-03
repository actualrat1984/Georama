import { describe, expect, it, vi } from 'vitest';
import { strokeCells } from '../../src/core/edit/stroke-geometry.ts';

// Independent enumeration of a horizontal stroke, in the specified first-visit order.
function horizontal(width: number, height: number, x0: number, x1: number, y: number, radius: number) {
  const cells: Array<{x:number;y:number}> = [];
  const seen = new Set<string>();
  const direction = x0 <= x1 ? 1 : -1;
  for(let cx=x0;;cx+=direction) {
    for(let dx=-radius;dx<=radius;dx++) for(let dy=-radius;dy<=radius;dy++) {
      if(dx*dx+dy*dy>radius*radius) continue;
      const x=cx+dx, yy=y+dy, key=x+','+yy;
      if(x<0||x>=width||yy<0||yy>=height||seen.has(key)) continue;
      seen.add(key); cells.push({x,y:yy});
    }
    if(cx===x1) break;
  }
  return cells;
}
describe('bounded brush occupancy', () => {
  it('avoids hashing every distinct stamped cell on a dense local stroke', () => {
    const options={width:1024,height:1024,radius:16,points:[{x:100,y:100},{x:240,y:100}]};
    const expected=horizontal(1024,1024,100,240,100,16);
    const add=vi.spyOn(Set.prototype,'add');
    let result: ReturnType<typeof strokeCells>, calls:number;
    try { result=strokeCells(options); calls=add.mock.calls.length; }
    finally {add.mockRestore();}
    expect(result).toEqual({ok:true,value:expected});
    expect(calls).toBeLessThan(expected.length/2);
  });
  it.each([[100,240,100],[240,100,100],[-30,70,0],[90,200,119]])('preserves clipped/reversed first-visit order (%i,%i,%i)',(x0,x1,y)=>{
    expect(strokeCells({width:160,height:120,radius:9,points:[{x:x0,y},{x:x1,y}]})).toEqual({ok:true,value:horizontal(160,120,x0,x1,y,9)});
  });
  it('preserves order in huge logical grids and repeated strokes',()=>{
    const options={width:2**40,height:2**40,radius:3,points:[{x:2**39,y:2**39},{x:2**39+120,y:2**39}]};
    const expected=horizontal(options.width,options.height,2**39,2**39+120,2**39,3);
    expect(strokeCells(options)).toEqual({ok:true,value:expected});
    expect(strokeCells(options)).toEqual({ok:true,value:expected});
  });
});
