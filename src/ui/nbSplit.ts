import { createImageTopic, detectParts, fetchGeneratedBlob, generateImage, uploadReference } from '../platform/index.ts';
import { inferOcclusionZOrder, refinePlacedLayer, splitLeftRightCC } from '../core/splitRefine.ts';
import type { PartManifest } from '../core/zip.ts';
import {
  CLOSEUPS,
  type DetectedPart,
  isCustomLayer,
  type CloseupGeom,
  type CloseupId,
  type CloseupSpec,
  closeupGeom,
  closeupToModel,
  type CropId,
  expandRect,
  FACE_COVER_LIMIT,
  LAYER_PREFIX,
  LAYERS,
  OUTFIT_LAYERS,
  nearestRatio,
  opaqueShare,
  layerResolution,
  paddedSize,
  scaleLayout,
  type Ratio,
  type Rect,
  type Tier,
  tierPrompt,
  unionRect,
} from '../lib/splitPlan.ts';
import { blobToRaw, rawToCanvas } from './imageio.ts';
import { inspectLayerImage, REQUIRED_LAYERS, safeDetail, splitStage } from '../lib/splitDiagnostics.ts';
import { type Model, rebuildFromLayout, splitLocal } from './model.ts';
import type { Layout, RawImage } from '../core/types.ts';

const MAX_REFERENCE_BYTES = 3.8 * 1024 * 1024;

const toBlob = (c: HTMLCanvasElement, type: string, quality?: number): Promise<Blob> =>
  new Promise((ok, bad) => c.toBlob((b) => (b ? ok(b) : bad(new Error('encode failed'))), type, quality));

/** The picture on a white canvas of exactly a ratio the model takes, small enough to upload. */
export async function prepareReference(source: Blob): Promise<{ blob: Blob; height: number; ratio: ReturnType<typeof nearestRatio>; width: number; localRaw: RawImage; transform: { scale: number; x: number; y: number } }> {
  const bmp = await createImageBitmap(source);
  const ratio = nearestRatio(bmp.width, bmp.height);
  const { canvasH, canvasW, scale } = paddedSize(bmp.width, bmp.height, ratio);
  const c = document.createElement('canvas');
  c.width = canvasW;
  c.height = canvasH;
  const g = c.getContext('2d', { willReadFrequently: true })!;
  const w = bmp.width * scale;
  const h = bmp.height * scale;
  const x = (canvasW-w)/2, y = (canvasH-h)/2;
  g.imageSmoothingQuality = 'high';
  g.drawImage(bmp, x, y, w, h);
  bmp.close();
  // Distinguish original transparency from transparent padding. Never let the
  // padding make an opaque source look like a transparent rectangular sprite.
  const original = g.getImageData(Math.ceil(x), Math.ceil(y), Math.max(1, Math.floor(w)-1), Math.max(1, Math.floor(h)-1));
  let translucent = 0;
  for (let i=3;i<original.data.length;i+=4) if (original.data[i]<250) translucent++;
  const hasAlpha = translucent > original.width*original.height*.02;
  const localAlpha = hasAlpha ? g.getImageData(0,0,canvasW,canvasH) : null;
  // Google's reference is still white-backed. The local detector sees the
  // original alpha (or the lossless white-backed pixels for opaque sources).
  g.globalCompositeOperation = 'destination-over';
  g.fillStyle = '#fff';
  g.fillRect(0,0,canvasW,canvasH);
  g.globalCompositeOperation = 'source-over';
  const localRaw = {width:canvasW,height:canvasH,data:(localAlpha ?? g.getImageData(0,0,canvasW,canvasH)).data};
  let blob = await toBlob(c, 'image/png');
  if (blob.size > MAX_REFERENCE_BYTES) blob = await toBlob(c, 'image/jpeg', 0.92);
  return { blob, height: canvasH, ratio, width: canvasW, localRaw, transform: {scale,x,y} };
}

/** A close-up of `rect` on a white canvas of `ratio`, enlarged to fit, ready to upload as a reference picture. */
async function cropCloseup(raw: RawImage, rect: Rect, ratio: Ratio): Promise<{ blob: Blob; geom: CloseupGeom }> {
  const geom = closeupGeom(rect, ratio);
  const c = document.createElement('canvas');
  c.width = geom.canvasW;
  c.height = geom.canvasH;
  const g = c.getContext('2d')!;
  g.fillStyle = '#fff';
  g.fillRect(0, 0, c.width, c.height);
  g.imageSmoothingQuality = 'high';
  g.drawImage(rawToCanvas(raw), rect.x, rect.y, rect.w, rect.h, geom.ox, geom.oy, rect.w * geom.u, rect.h * geom.u);
  let blob = await toBlob(c, 'image/png');
  if (blob.size > MAX_REFERENCE_BYTES) blob = await toBlob(c, 'image/jpeg', 0.92);
  return { blob, geom };
}

export type SplitLayerId = string;

/** What is known about the picture before anything is drawn: its reference canvas, the local split and the close-up crops. */
export interface SplitCtx {
  crops: Map<CropId, { blob: Blob; geom: CloseupGeom }>;
  local: Model;
  raw: RawImage;
  ref: { blob: Blob; height: number; ratio: Ratio; width: number };
  /** reference pictures already uploaded (one upload each, shared by every layer that needs it) */
  uploads: Map<string, Promise<string>>;
  topic?: Promise<string>;
}

const CROP_RATIO: Record<CropId, Ratio> = { eyes: '16:9', face: '3:4' };

/** Everything that can fail without costing anything: decode the picture, find the face, cut the close-ups. */
export async function prepareSplit(source: Blob, layout?: Partial<Layout>): Promise<SplitCtx> {
  const { localRaw: raw, transform, ...ref } = await splitStage('Import / reference preparation', () => prepareReference(source));
  let local = await splitStage('Local detection / masks', async () => splitLocal('source', raw));
  // a layout given in pixels of the source picture replaces the one found in it (local detection is unreliable on pale hair).
  // Layout hints are in original-image coordinates, including the padding translation.
  if (layout) {
    const k = transform.scale;
    const box = (r: Rect): Rect => ({ h: r.h * k, w: r.w * k, x: r.x * k + transform.x, y: r.y * k + transform.y });
    const l = structuredClone(local.layout);
    if (layout.face) l.face = box(layout.face);
    if (layout.eyeL) l.eyeL = box(layout.eyeL);
    if (layout.eyeR) l.eyeR = box(layout.eyeR);
    if (layout.mouth) l.mouth = box(layout.mouth);
    l.axisX = layout.axisX !== undefined ? layout.axisX * k + transform.x : l.face.x + l.face.w / 2;
    l.neckY = layout.neckY !== undefined ? layout.neckY * k + transform.y : l.face.y + l.face.h;
    local = rebuildFromLayout(local, l);
  }
  return { crops: await splitStage('Face / eye crop preparation', () => makeCloseups(raw, local.layout)), local, raw, ref, uploads: new Map() };
}

/** Rebuild both local segmentation and the actual references sent to Google. Coordinates are on the padded reference. */
export async function recalibrateSplit(ctx: SplitCtx, layout: Layout): Promise<SplitCtx> {
  const local = rebuildFromLayout(ctx.local, layout);
  return { ...ctx, local, crops: await makeCloseups(ctx.raw, local.layout), uploads: new Map() };
}

async function makeCloseups(raw: RawImage, lay: Layout): Promise<SplitCtx['crops']> {
  const rects = {
    eyes: expandRect(unionRect(lay.eyeL, lay.eyeR), 0.25, 1.2, raw.width, raw.height),
    face: expandRect(lay.face, 0.3, 0.3, raw.width, raw.height),
  };
  const crops = new Map<CropId, { blob: Blob; geom: CloseupGeom }>();
  for (const id of ['face', 'eyes'] as CropId[]) crops.set(id, await cropCloseup(raw, rects[id], CROP_RATIO[id]));
  return crops;
}

/** What a layer is, in words: the part of its prompt a person can edit. */
export const layerDefaultPrompt = (id: SplitLayerId, tierId: Tier['id'] = 'standard', extras: DetectedPart[] = []): string => tierPrompt(id, tierId, extras) ?? (id in LAYERS ? LAYERS[id as keyof typeof LAYERS] : CLOSEUPS[id as CloseupId].prompt);

const referenceUrl = (ctx: SplitCtx, which: 'full' | CropId): Promise<string> => {
  let p = ctx.uploads.get(which);
  if (!p) {
    const blob = which === 'full' ? ctx.ref.blob : ctx.crops.get(which)!.blob;
    p = uploadReference(blob, `${which === 'full' ? 'live2d-source' : `closeup-${which}`}.${blob.type === 'image/png' ? 'png' : 'jpg'}`);
    // a failed upload is tried again next time, not remembered
    p.catch(() => ctx.uploads.delete(which));
    ctx.uploads.set(which, p);
  }
  return p;
};

/** Draws one layer with Nano Banana 3 (one billed generation) and returns it as a PNG file. */
export async function drawLayer(ctx: SplitCtx, id: SplitLayerId, prompt: string, signal: AbortSignal, onStatus?: (s: string) => void): Promise<File> {
  const full = id in LAYERS || isCustomLayer(id);
  const crop = full ? null : CLOSEUPS[id as CloseupId].crop;
  const reference = await splitStage('Reference preparation', () => referenceUrl(ctx, crop ?? 'full'));
  ctx.topic ??= createImageTopic();
  const topicId = await splitStage('Image session', () => ctx.topic!);
  const img = await splitStage('Google generation', () => generateImage({ aspectRatio: crop ? CROP_RATIO[crop] : ctx.ref.ratio, imageUrls: [reference], prompt: LAYER_PREFIX + prompt, resolution: layerResolution(id), topicId }, { onStatus, signal }));
  const blob = await splitStage('Image retrieval (request may be billed)', () => fetchGeneratedBlob(img.url));
  const geometry = crop ? ctx.crops.get(crop)!.geom : null;
  const ratio = geometry ? geometry.canvasW / geometry.canvasH : ctx.ref.width / ctx.ref.height;
  await splitStage('Output validation (request may be billed)', async () => {
    const raw = await blobToRaw(blob, 512);
    const check = inspectLayerImage(id, raw, ratio);
    if (check.issue) throw new Error(check.issue);
  });
  return new File([blob], `${id}.png`, { type: 'image/png' });
}

export interface DoneLayer { file: File; version: number }

/** A number for each drawn file, so a placed layer is found again only for the very drawing it was made from (two tiers can both have a version 1 of the body). */
const fileIds = new WeakMap<File, number>();
let lastFileId = 0;
const fileKey = (f: File): number => {
  let n = fileIds.get(f);
  if (!n) fileIds.set(f, (n = ++lastFileId));
  return n;
};
export interface Assembled { entries: { image: RawImage; name: string }[]; manifest: PartManifest; warnings: Record<string, string> }
type Placed = { parts: PlacedLayer[]; warn?: string };
/** Layers already cut and placed, so reassembling after one layer changes does not redo the others. */
export type PlacedCache = Map<string, Placed>;

const EYE_SPLIT_BASE = ['eye_sclera', 'eye_iris', 'eye_lashes'];
/** local parts a drawn layer replaces */
const SUPERSEDES: Record<string, string[]> = {
  back_hair: ['back_hair', 'back_hair_low', 'twintail_l', 'twintail_r'],
  body: ['body'],
  face: ['face'],
  front_hair: ['front_hair'],
  mouth: ['mouth'],
  mouth_lip: ['mouth'],
};

/**
 * Builds the layer set from whatever has been drawn so far: drawn layers where there are some, the local split's pieces where there
 * are not yet. So the picture is always a complete (if rougher) model, and gets better as each layer arrives.
 */
export async function assembleSplit(ctx: SplitCtx, name: string, ids: SplitLayerId[], done: Map<SplitLayerId, DoneLayer>, cache: PlacedCache, accessoryAnchors: Record<string, { x: number; y: number }> = {}): Promise<Assembled> {
  const { local, raw } = ctx;
  // the model canvas is the size the model returned for a full-picture layer (the reference canvas until there is one)
  let aiW = ctx.ref.width;
  let aiH = ctx.ref.height;
  const firstFull = ids.find((id) => (id in LAYERS || isCustomLayer(id)) && layerResolution(id) === '2K' && done.has(id));
  if (firstFull) {
    const bmp = await createImageBitmap(done.get(firstFull)!.file);
    aiW = bmp.width;
    aiH = bmp.height;
    bmp.close();
  }
  const k = aiW / raw.width;
  const axisX = local.layout.axisX * k;
  const faceRect: Rect = { h: local.layout.face.h * k, w: local.layout.face.w * k, x: local.layout.face.x * k, y: local.layout.face.y * k };
  let scaledSource: RawImage | null = null;
  const getScaledSource = (): RawImage => {
    if (scaledSource) return scaledSource;
    if (aiW === raw.width && aiH === raw.height) {
      scaledSource = raw;
      return raw;
    }
    const sc = document.createElement('canvas');
    sc.width = aiW;
    sc.height = aiH;
    const sg = sc.getContext('2d', { willReadFrequently: true })!;
    sg.imageSmoothingQuality = 'high';
    sg.drawImage(rawToCanvas(raw), 0, 0, aiW, aiH);
    scaledSource = canvasToRaw(sc);
    return scaledSource;
  };
  const toPlaced = (id: string, piece: { image: RawImage; x: number; y: number }): PlacedLayer => ({
    canvas: rawToCanvas(piece.image),
    h: piece.image.height,
    id,
    w: piece.image.width,
    x: piece.x,
    y: piece.y,
  });

  const placeLayer = async (id: SplitLayerId): Promise<Placed> => {
    const entry = done.get(id)!;
    const key = `${id}:${fileKey(entry.file)}:${aiW}x${aiH}`;
    const hit = cache.get(key);
    if (hit) return hit;
    const bmp = await createImageBitmap(entry.file);
    const parts: PlacedLayer[] = [];
    let warn: string | undefined;
    const refineCtx = { face: faceRect, source: getScaledSource() };
    if (id in LAYERS || isCustomLayer(id)) {
      // All full-reference outputs share a coordinate system, even when Google returns different resolutions.
      const t = trimLayer(bmp, aiW, aiH);
      if (t) {
        const refined = refinePlacedLayer(id, canvasToRaw(t.canvas), t.x, t.y, refineCtx);
        if (refined) {
          const placed = toPlaced(id, refined);
          parts.push(placed);
          if (id === 'front_hair') {
            if (opaqueShare(refined.image.data, refined.image.width, refined.image.height, { h: faceRect.h, w: faceRect.w, x: faceRect.x - refined.x, y: faceRect.y - refined.y }) > FACE_COVER_LIMIT) warn = 'faceCovered';
          }
        }
      }
    } else {
      const spec: CloseupSpec = CLOSEUPS[id as CloseupId];
      const placed = placeCloseup(bmp, ctx.crops.get(spec.crop)!.geom, k);
      if (placed && spec.split) {
        const [left, right] = splitLeftRightCC(canvasToRaw(placed.canvas), placed.x, placed.y, axisX);
        const name = (side: 'l' | 'r') => (spec.split!.part === 'brow' ? `brow_${side}` : `eye_${side}_${spec.split!.role}`);
        if (left) {
          const r = refinePlacedLayer(name('l'), left.image, left.x, left.y, refineCtx);
          if (r) parts.push(toPlaced(name('l'), r));
        }
        if (right) {
          const r = refinePlacedLayer(name('r'), right.image, right.x, right.y, refineCtx);
          if (r) parts.push(toPlaced(name('r'), r));
        }
      } else if (placed) {
        const refined = refinePlacedLayer(id, canvasToRaw(placed.canvas), placed.x, placed.y, refineCtx);
        if (refined) parts.push(toPlaced(id, refined));
      }
    }
    bmp.close();
    if (!parts.length) warn = REQUIRED_LAYERS.has(id) ? 'No usable pixels remained after trimming / alignment. Local fallback retained where available.' : 'No usable pixels remained; this optional feature may be absent.';
    const out = { parts, ...(warn ? { warn } : {}) };
    cache.set(key, out);
    return out;
  };

  const has = (id: string) => done.has(id);
  const parts: PlacedLayer[] = [];
  const warnings: Record<string, string> = {};
  for (const id of ids) {
    if (!done.has(id)) continue;
    let placed: Placed;
    try { placed = await placeLayer(id); }
    catch (e) { warnings[id] = 'Layer decode / placement failed: ' + safeDetail(e); continue; }
    parts.push(...placed.parts.map(p => {
      const a = accessoryAnchors[p.id];
      if (!a) return p;
      return { ...p, x: Math.round(Math.max(0, Math.min(aiW - p.w, a.x * aiW - p.w / 2))), y: Math.round(Math.max(0, Math.min(aiH - p.h, a.y * aiH - p.h / 2))) };
    }));
    if (placed.warn) warnings[id] = placed.warn;
  }

  const eyeSplitComplete = EYE_SPLIT_BASE.every(id => ['l','r'].every(side => parts.some(p => p.id === 'eye_'+side+'_'+id.slice(4))));
  if (!eyeSplitComplete) {
    for (let i=parts.length-1;i>=0;i--) if (/^eye_[lr]_(sclera|iris|highlight|lashes)$/.test(parts[i].id)) parts.splice(i,1);
    for (const id of EYE_SPLIT_BASE) if (has(id) && !warnings[id]) warnings[id] = 'Waiting for all six usable left/right eye base pieces; local eye retained.';
  }
  // Do not replace the intact torso until BOTH new garments contain actual pixels.
  // Partial or empty generations leave the existing body visible.
  const outfitParts = new Set<string>(OUTFIT_LAYERS);
  const outfitComplete = OUTFIT_LAYERS.every(id => parts.some(p => p.id === id));
  if (outfitComplete) {
    for (let i = parts.length - 1; i >= 0; i--) if (parts[i].id === 'body') parts.splice(i, 1);
  } else {
    for (let i = parts.length - 1; i >= 0; i--) if (outfitParts.has(parts[i].id)) parts.splice(i, 1);
  }
  const drawnIds = new Set(ids.filter(id => parts.some(p=>p.id===id) || (eyeSplitComplete && EYE_SPLIT_BASE.includes(id))));
  if (outfitComplete) drawnIds.add('body');
  const replaced = new Set<string>();
  for (const id of drawnIds) for (const r of SUPERSEDES[id] ?? []) replaced.add(r);
  if (drawnIds.has('eye_l')) replaced.add('eye_l');
  if (drawnIds.has('eye_r')) replaced.add('eye_r');
  if (eyeSplitComplete) { replaced.add('eye_l'); replaced.add('eye_r'); }
  for (const part of local.parts) {
    if (replaced.has(part.id)) continue;
    const w = Math.max(1, Math.round(part.image.width * k));
    const h = Math.max(1, Math.round(part.image.height * k));
    const c = document.createElement('canvas');
    c.width = w;
    c.height = h;
    c.getContext('2d')!.drawImage(rawToCanvas(part.image), 0, 0, w, h);
    parts.push({
      canvas: c,
      h,
      id: part.id,
      local: true,
      meta: { depth: part.depth, group: part.group ?? 'body', head: part.head, name: part.name, nameZh: part.nameZh ?? part.name, pivot: part.pivot ? [part.pivot.x * k, part.pivot.y * k] : undefined, z: part.z },
      w,
      x: Math.round(part.x * k),
      y: Math.round(part.y * k),
    });
  }

  // pixels go straight to the assembler: no PNG is written and read back
  const entries = parts.map((p) => ({ image: canvasToRaw(p.canvas), name: `${p.id}.png` }));
  const layerInputs = parts.map((p, i) => ({
    id: p.id,
    image: entries[i].image,
    restore: !p.local,
    x: p.x,
    y: p.y,
    z: (p.meta ?? metaOf(p.id)).z,
  }));
  if (drawnIds.size > 0) {
    inferOcclusionZOrder(layerInputs, getScaledSource());
  }
  const manifest: PartManifest = {
    canvas: { height: aiH, width: aiW },
    format: 'lobehub-live2d-studio/parts@1',
    name,
    // the positions found in the picture itself, scaled to this canvas: they do not depend on which layers happen to be drawn yet
    layout: scaleLayout(local.layout, k),
    parts: parts.map((p, i) => {
      const m = p.meta ?? metaOf(p.id);
      const pivot = p.meta?.pivot ?? (p.id === 'arm_l' || p.id === 'arm_r' ? shoulder(p) : undefined);
      return { file: `${p.id}.png`, group: m.group, id: p.id, name: m.name, nameZh: m.nameZh, x: p.x, y: p.y, z: layerInputs[i].z, ...(m.depth !== undefined ? { depth: m.depth } : {}), ...(m.head !== undefined ? { head: m.head } : {}), ...(pivot ? { pivot } : {}) };
    }),
  };
  return { entries, manifest, warnings };
}

/** A close-up layer the model returned, cropped to what is drawn and scaled to where it belongs on the model canvas. */
function placeCloseup(bmp: ImageBitmap, geom: CloseupGeom, k: number): Omit<PlacedLayer, 'id'> | null {
  const trimmed = trimLayer(bmp);
  if (!trimmed) return null;
  const q = bmp.width / geom.canvasW;
  const box = closeupToModel(geom, k, { h: trimmed.h, w: trimmed.w, x: trimmed.x, y: trimmed.y }, q);
  const w = Math.max(1, Math.round(box.w));
  const h = Math.max(1, Math.round(box.h));
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  const g = c.getContext('2d')!;
  g.imageSmoothingQuality = 'high';
  g.drawImage(trimmed.canvas, 0, 0, w, h);
  return { canvas: c, h, w, x: Math.round(box.x), y: Math.round(box.y) };
}

const canvasToRaw = (c: HTMLCanvasElement): RawImage => {
  const d = c.getContext('2d', { willReadFrequently: true })!.getImageData(0, 0, c.width, c.height);
  return { data: d.data, height: c.height, width: c.width };
};

interface PlacedLayer { canvas: HTMLCanvasElement; h: number; id: string; local?: boolean; meta?: Meta & { depth?: number; head?: boolean; pivot?: [number, number] }; w: number; x: number; y: number }

type Meta = { depth?: number; group: string; head?: boolean; name: string; nameZh: string; z: number };

/** z order, labels and group of each part, as the sample model declares them */
const BASE_META: Record<string, Meta> = {
  arm_l: { group: 'body', name: 'Left Arm', nameZh: '左臂', z: 4.5 },
  arm_r: { group: 'body', name: 'Right Arm', nameZh: '右臂', z: 4.5 },
  back_hair: { group: 'hair', name: 'Back Hair', nameZh: '后发', z: 1 },
  body: { group: 'body', name: 'Body & Legs', nameZh: '身体与双腿', z: 3 },
  body_inner: { group: 'body', name: 'Inner top / blouse', nameZh: '内搭上衣', z: 3 },
  jacket_torso: { group: 'body', name: 'Outer jacket / cardigan', nameZh: '外套衣身', z: 4.6 },
  eye_l: { group: 'face', name: 'Left Eye', nameZh: '左眼', z: 9 },
  eye_r: { group: 'face', name: 'Right Eye', nameZh: '右眼', z: 9 },
  blush: { group: 'face', name: 'Blush', nameZh: '腮红', z: 7.5 },
  brow_l: { group: 'face', name: 'Left Brow', nameZh: '左眉', z: 9.6 },
  brow_r: { group: 'face', name: 'Right Brow', nameZh: '右眉', z: 9.6 },
  mouth_cavity: { group: 'face', name: 'Mouth Cavity', nameZh: '口腔', z: 8.8 },
  mouth_lip: { group: 'face', name: 'Lips', nameZh: '嘴唇', z: 9.4 },
  nose_shadow: { group: 'face', name: 'Nose Shadow', nameZh: '鼻影', z: 7.6 },
  face: { group: 'head', name: 'Face Base', nameZh: '脸底', z: 7 },
  front_hair: { group: 'hair', name: 'Front Hair', nameZh: '前发', z: 11 },
  hair_side_l: { group: 'hair', name: 'Left Side Hair', nameZh: '左侧发', z: 10.5 },
  hair_side_r: { group: 'hair', name: 'Right Side Hair', nameZh: '右侧发', z: 10.5 },
  hair_tip_l: { group: 'hair', name: 'Left Hair Tips', nameZh: '左发梢', z: 5 },
  hair_tip_r: { group: 'hair', name: 'Right Hair Tips', nameZh: '右发梢', z: 5 },
  mouth: { group: 'face', name: 'Mouth', nameZh: '嘴', z: 9 },
  tail: { group: 'body', name: 'Tail', nameZh: '尾巴', z: 2.5 },
  skirt: { group: 'body', name: 'Skirt', nameZh: '裙子', z: 4 },
  leg_l: { group: 'body', name: 'Left Leg', nameZh: '左腿', z: 2.8 },
  leg_r: { group: 'body', name: 'Right Leg', nameZh: '右腿', z: 2.8 },
  headwear: { group: 'accessory', name: 'Headwear', nameZh: '头饰', z: 12 },
  hair_ornament: { group: 'accessory', name: 'Hair Ornaments', nameZh: '发饰挂件', z: 11.5 },
  chest_bow: { group: 'accessory', name: 'Neck Bow', nameZh: '胸前蝴蝶结', z: 5 },
  waist_ornament: { group: 'accessory', name: 'Waist Ornaments', nameZh: '腰间挂饰', z: 4.8 },
  ahoge: { group: 'hair', name: 'Ahoge', nameZh: '呆毛', z: 11.2 },
  cat_ear_l: { group: 'accessory', name: 'Left Ear', nameZh: '左耳', z: 6.5 },
  cat_ear_r: { group: 'accessory', name: 'Right Ear', nameZh: '右耳', z: 6.5 },
};
const ROLE_ZH: Record<string, string> = { closed: '闭眼', highlight: '高光', iris: '虹膜', lashes: '睫毛', sclera: '眼白', smile: '笑眼', starry: '星星眼' };
const MOUTH_ZH: Record<string, string> = { mouth_a: '嘴 啊', mouth_i: '嘴 咿', mouth_o: '嘴 哦', mouth_open: '嘴 张开', mouth_smile: '嘴 微笑' };

/** names of detected accessories, set by the session so the layers panel and the manifest show them */
const customNames = new Map<string, { name: string; nameZh: string }>();
export const setCustomNames = (parts: DetectedPart[]): void => { for (const p of parts) customNames.set(p.id, { name: p.name, nameZh: p.nameZh }); };

/** Looks at the picture once and lists the extra accessories it has (props, bags, capes, tails ...); never throws. */
export async function detectExtras(ctx: SplitCtx): Promise<DetectedPart[]> {
  try {
    const found = await detectParts(await referenceUrl(ctx, 'full'));
    setCustomNames(found);
    return found;
  } catch {
    return [];
  }
}

const metaOf = (id: string): Meta => {
  const known = BASE_META[id];
  if (known) return known;
  if (isCustomLayer(id)) {
    const n = customNames.get(id);
    return { group: 'accessory', name: n?.name ?? id, nameZh: n?.nameZh ?? n?.name ?? id, z: id.includes('_head_') ? 11.4 : 5.1 };
  }
  const eye = /^eye_([lr])_(\w+)$/.exec(id);
  if (eye) {
    const role = eye[2];
    const spec = Object.values(CLOSEUPS).find((c) => (c as CloseupSpec).split?.role === role) as CloseupSpec | undefined;
    const side = eye[1] === 'l' ? '左' : '右';
    return { group: 'face', name: `${eye[1].toUpperCase()} eye ${role}`, nameZh: `${side}眼 ${ROLE_ZH[role] ?? role}`, z: spec?.split?.z ?? 10 };
  }
  return { group: 'face', name: id, nameZh: MOUTH_ZH[id] ?? id, z: 10 };
};

/** An arm swings about its shoulder: the top corner nearest the body. */
const shoulder = (p: PlacedLayer): [number, number] => {
  const inner = p.id === 'arm_l' ? p.x + p.w * 0.92 : p.x + p.w * 0.08;
  return [inner, p.y + p.h * 0.08];
};

/** Drops the model's faint stray pixels, then crops the layer to what is really drawn. Null when nothing is left. */
function trimLayer(bmp: ImageBitmap, width = bmp.width, height = bmp.height): Omit<PlacedLayer, 'id'> | null {
  const c = document.createElement('canvas');
  c.width = width;
  c.height = height;
  const g = c.getContext('2d', { willReadFrequently: true })!;
  g.imageSmoothingQuality = 'high';
  g.drawImage(bmp, 0, 0, width, height);
  return trimCanvas(c);
}

function trimCanvas(c: HTMLCanvasElement): Omit<PlacedLayer, 'id'> | null {
  const g = c.getContext('2d', { willReadFrequently: true })!;
  const img = g.getImageData(0, 0, c.width, c.height);
  // one 32-bit read per pixel; the alpha byte is the top one (little-endian RGBA)
  const px = new Uint32Array(img.data.buffer);
  const W = c.width;
  let x0 = W, y0 = c.height, x1 = -1, y1 = -1;
  for (let y = 0, i = 0; y < c.height; y++) {
    for (let x = 0; x < W; x++, i++) {
      if (px[i] >>> 24 < NOISE_ALPHA) { px[i] = 0; continue; }
      if (x < x0) x0 = x;
      if (x > x1) x1 = x;
      if (y < y0) y0 = y;
      y1 = y;
    }
  }
  if (x1 < 0) return null;
  const w = x1 - x0 + 1;
  const h = y1 - y0 + 1;
  const out = document.createElement('canvas');
  out.width = w;
  out.height = h;
  // only the drawn rectangle is copied across
  out.getContext('2d')!.putImageData(img, -x0, -y0, x0, y0, w, h);
  return { canvas: out, h, w, x: x0, y: y0 };
}

/** alpha below this is the model's faint noise, not drawing */
const NOISE_ALPHA = 24;
