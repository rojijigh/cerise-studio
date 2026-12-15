import type { Box, Layout } from './types.ts';

export type EyeAnchor = 'eyeL' | 'eyeR';

/** Mirror facial mask geometry, not the character artwork. L/R refer to screen sides. */
export function symmetricFace(layout: Layout, anchor?: EyeAnchor): Layout {
  const f = layout.face;
  const axisX = f.x + f.w / 2;
  if (f.w < 4 || f.h < 4) return { ...layout, axisX };
  const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));
  const centre = (b: Box) => b.x + b.w / 2;
  const average = (a: number, b: number) => (a + b) / 2;
  const a = layout.eyeL, b = layout.eyeR;
  const eye = anchor ? layout[anchor] : { x: 0, y: average(a.y,b.y), w: average(a.w,b.w), h: average(a.h,b.h) };
  const w = clamp(Math.round(eye.w), 1, Math.max(1, Math.floor(f.w / 2) - 1));
  const h = clamp(Math.round(eye.h), 1, Math.max(1, Math.floor(f.h * .45)));
  const y = clamp(Math.round(eye.y), f.y, f.y + f.h - h);
  const distance = anchor ? Math.abs(centre(eye) - axisX) : average(Math.abs(centre(a)-axisX), Math.abs(centre(b)-axisX));
  const lx = clamp(Math.round(axisX - distance - w / 2), f.x, Math.floor(axisX) - w);
  const rx = 2 * axisX - lx - w;
  const mw = clamp(Math.round(layout.mouth.w), 1, f.w);
  const mh = clamp(Math.round(layout.mouth.h), 1, Math.max(1, Math.floor(f.h * .35)));
  const mouth = { x: Math.round(axisX - mw / 2), y: clamp(Math.round(layout.mouth.y), f.y, f.y + f.h - mh), w: mw, h: mh };
  return { ...layout, axisX, eyeL: { x: lx, y, w, h }, eyeR: { x: rx, y, w, h }, mouth };
}
