import type { Box, Layout, RawImage } from '../core/types.ts';

/** Diagnostic reports must never include a key, URL, prompt or raw image. */
export function safeDetail(e: unknown): string {
  return (e instanceof Error ? e.message : String(e)).replace(/AIza[A-Za-z0-9_-]{15,}/g, '[redacted]').replace(/https?:\/\/[^\s]+|blob:[^\s]+/g, '[link]').slice(0, 1200);
}

export async function splitStage<T>(stage: string, action: () => Promise<T>): Promise<T> {
  try { return await action(); }
  catch (e) {
    if (e instanceof Error && (e.name === 'AbortError' || e.name === 'NotSignedInError')) throw e;
    throw new Error(stage + ': ' + safeDetail(e));
  }
}

export function faceLayoutIssues(layout: Layout, width: number, height: number): string[] {
  const { face: f, eyeL: l, eyeR: r, mouth: m, neckY } = layout;
  const inside = (b: Box, outer: Box) => [b.x,b.y,b.w,b.h].every(Number.isFinite) && b.w > 0 && b.h > 0 && b.x >= outer.x && b.y >= outer.y && b.x+b.w <= outer.x+outer.w && b.y+b.h <= outer.y+outer.h;
  const cy = (b: Box) => b.y+b.h/2;
  const issues: string[] = [];
  if (!inside(f,{x:0,y:0,w:width,h:height})) issues.push('Face box is outside the image or has no area.');
  for (const [name,b] of [['Screen-left eye',l],['Screen-right eye',r],['Mouth',m]] as const) {
    if (!inside(b,f)) issues.push(name+' box extends outside the face.');
  }
  if (l.x+l.w>r.x) issues.push('Eye boxes overlap or are reversed.');
  if ([l,r].some(b=>b.h>f.h*.45||b.w>f.w*.55)) issues.push('At least one eye box is too large relative to the face.');
  if (Math.abs(cy(l)-cy(r))>f.h*.23) issues.push('Eye heights differ substantially.');
  if (cy(m)<=Math.max(cy(l),cy(r))||m.h>f.h*.35) issues.push('Mouth is above the eyes or too large.');
  if (!Number.isFinite(neckY)||neckY<m.y+m.h||neckY>f.y+f.h*1.2) issues.push('Chin line is misplaced relative to the mouth and face.');
  return issues;
}

export const REQUIRED_LAYERS = new Set(['body','arm_l','arm_r','face','back_hair','front_hair','eye_l','eye_r','mouth','eye_sclera','eye_iris','eye_lashes','mouth_lip','body_inner','jacket_torso']);

export function inspectLayerImage(id: string, image: RawImage, expectedRatio: number): { empty: boolean; opaqueShare: number; issue?: string } {
  const ratio = image.width/image.height;
  let visible=0, solid=0;
  for (let i=3;i<image.data.length;i+=4) {
    if (image.data[i]>=24) visible++;
    if (image.data[i]>=250) solid++;
  }
  const count=image.width*image.height;
  const empty=visible===0;
  const opaqueShare=solid/Math.max(1,count);
  if (Math.abs(ratio/expectedRatio-1)>.05) return {empty,opaqueShare,issue:'Wrong output aspect ratio ('+image.width+'×'+image.height+'); the reference expects '+expectedRatio.toFixed(3)+'.'};
  if (opaqueShare>.995) return {empty,opaqueShare,issue:'Output is almost entirely opaque; Google did not return an isolated transparent layer.'};
  if (empty && REQUIRED_LAYERS.has(id)) return {empty,opaqueShare,issue:'Required layer is completely transparent; no usable pixels were returned.'};
  return {empty,opaqueShare};
}
