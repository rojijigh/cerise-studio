import { describe, expect, it } from 'vitest';
import { inspectLayerImage, faceLayoutIssues, safeDetail } from '../src/lib/splitDiagnostics.ts';

describe('split diagnostics', () => {
  const empty = {width:20,height:30,data:new Uint8ClampedArray(20*30*4)};
  it('rejects missing core output but permits absent optional accessories', () => {
    expect(inspectLayerImage('arm_l',empty,2/3).issue).toContain('transparent');
    expect(inspectLayerImage('headwear',empty,2/3).issue).toBeUndefined();
  });
  it('rejects opaque output and wrong aspect ratio', () => {
    const solid = {...empty,data:new Uint8ClampedArray(empty.data.length).fill(255)};
    expect(inspectLayerImage('body',solid,2/3).issue).toContain('opaque');
    expect(inspectLayerImage('body',empty,1).issue).toContain('aspect ratio');
  });
  it('explains invalid face geometry and redacts credentials', () => {
    const face={x:10,y:10,w:50,h:50};
    const layout={bounds:{x:0,y:0,w:100,h:200},axisX:35,face,eyeL:{x:15,y:20,w:12,h:10},eyeR:{x:40,y:20,w:12,h:10},mouth:{x:30,y:75,w:10,h:5},neckY:60};
    expect(faceLayoutIssues(layout,100,200)).toContain('Mouth box extends outside the face.');
    expect(safeDetail('key AIza123456789012345678901234')).not.toContain('AIza');
  });
});
