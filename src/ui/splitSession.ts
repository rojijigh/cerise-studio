import type { Layout } from '../core/types.ts';
import { faceLayoutIssues, safeDetail } from '../lib/splitDiagnostics.ts';
import { PART_COLORS, PART_IDS, PART_NAMES, ownershipOverlay } from '../core/segmentation.ts';
import { rawToCanvas } from './imageio.ts';
import { NotSignedInError } from '../platform/index.ts';
import { scaleLayoutHint, type SplitLayoutHint } from '../lib/samples.ts';
import { type DetectedPart, OUTFIT_LAYERS, PACK_EXTRAS, TIERS, type Tier, tierForLayers } from '../lib/splitPlan.ts';
import { type Assembled, assembleSplit, type DoneLayer, detectExtras, drawLayer, layerDefaultPrompt, type PlacedCache, prepareSplit, recalibrateSplit, type SplitCtx, type SplitLayerId } from './nbSplit.ts';

export type LayerStatus = 'idle' | 'queued' | 'running' | 'done' | 'error';

export interface SplitLayerState {
  edited: boolean;
  error: string;
  id: SplitLayerId;
  /** name of a detected accessory, which has no built-in label */
  label?: string;
  /** the layer is drawn but something about it needs a look (a front hair that covers the face) */
  warn: string;
  /** the part of the prompt a person can edit */
  prompt: string;
  status: LayerStatus;
  thumb: string | null;
  version: number;
}

export interface ExtraPart { checked: boolean; id: string; name: string; nameZh: string }

export interface SplitSnapshot {
  assembling: boolean;
  layoutReviewed?: boolean;
  outfitSplit?: boolean;
  assemblyError?: string;
  accessoryAnchors?: Record<string, { x: number; y: number }>;
  /** a vision model is looking for accessories */
  detecting: boolean;
  error: string;
  /** accessories found in the picture (ultra tier): each can be drawn as its own layer */
  extras: ExtraPart[];
  /** the ids of the chosen tier, in the order they are listed */
  ids: SplitLayerId[];
  layers: SplitLayerState[];
  name: string;
  phase: 'preparing' | 'ready' | 'error';
  sourceUrl: string;
  tierId: Tier['id'];
  /** the lowest tier this split can still be switched to: what is drawn already belongs to it or a higher one */
  floorTierId: Tier['id'];
}

async function sourceSize(blob: Blob): Promise<{ height: number; width: number }> {
  const bmp = await createImageBitmap(blob);
  const size = { height: bmp.height, width: bmp.width };
  bmp.close();
  return size;
}

interface Hooks {
  /** a new assembly of the layers drawn so far; `first` is the very first one of the session */
  onAssemble: (split: Assembled, first: boolean) => void;
  onAuthError: () => void;
}

/** Five at once: the five full-canvas layers go out together, the close-ups follow while the first result is already on stage. */
const PARALLEL = 1;
/** A failed draw is tried once more (transient upstream errors, rate limits); a sign-in problem or a stop is not retried. */
const RETRIES = 0;

/**
 * One picture being split with Nano Banana 3, kept open so it can be looked at and changed: layers are drawn one at a time or
 * together, each can be redrawn (with an edited prompt), and after every change the layers drawn so far are assembled again so the
 * studio's preview is always the current result. Nothing here knows about React.
 */
export class SplitSession {
  private abort = new AbortController();
  private readonly cache: PlacedCache = new Map();
  private ctx: SplitCtx | null = null;
  private dirty = false;
  private assembledOnce = false;
  private assembling = false;
  private readonly done = new Map<SplitLayerId, DoneLayer>();
  /** the other reading of the layers that are drawn differently in the ultra tier (the body and front hair), kept while the tier is not the one they belong to */
  private readonly otherReading = new Map<SplitLayerId, { done?: DoneLayer; state?: Omit<SplitLayerState, 'id'> }>();
  private readonly listeners = new Set<() => void>();
  private active = 0;
  private readonly queue: (() => Promise<void>)[] = [];
  private readonly states = new Map<SplitLayerId, Omit<SplitLayerState, 'id'>>();
  private snap: SplitSnapshot;
  private tier: Tier = TIERS[0];
  private extras: DetectedPart[] = [];
  private readonly chosen = new Set<string>();
  private detected = false;
  private outfitSplit = false;
  private accessoryAnchors: Record<string, { x: number; y: number }> = {};
  /** while a split is being opened again, nothing may replace the model on the stage: its fine-tuning is kept until a layer is redrawn */
  private muted = false;

  constructor(private readonly source: Blob, name: string, private readonly hooks: Hooks) {
    this.snap = { assembling: false, detecting: false, error: '', extras: [], ids: [], layers: [], name, phase: 'preparing', sourceUrl: URL.createObjectURL(source), tierId: this.tier.id, floorTierId: 'standard' };
    this.refresh();
  }

  subscribe = (cb: () => void): (() => void) => {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  };
  getSnapshot = (): SplitSnapshot => this.snap;

  /** Reads the picture and puts the local split on the stage, so there is something to see before anything is drawn. */
  async init(opts: { assemble?: boolean; layout?: SplitLayoutHint } = {}): Promise<void> {
    try {
      this.ctx = await prepareSplit(this.source, opts.layout ? scaleLayoutHint(opts.layout, (await sourceSize(this.source)).width) : undefined);
      this.snap = { ...this.snap, phase: 'ready' };
      this.refresh();
      if (opts.assemble !== false) void this.assemble();
    } catch (e) {
      this.snap = { ...this.snap, error: safeDetail(e), phase: 'error' };
      this.refresh();
    }
  }

  /** The original padded image and exact boxes used to create the AI close-ups. */
  faceCalibration(): { blob: Blob; layout: Layout; width: number; height: number } | null {
    if (!this.ctx) return null;
    return { blob: this.ctx.ref.blob, layout: structuredClone(this.ctx.local.layout), width: this.ctx.raw.width, height: this.ctx.raw.height };
  }

  /** Actual references sent to the image model, never credentials or request payloads. */
  referencePreviews(): { id: string; blob: Blob }[] {
    return this.ctx ? [...this.ctx.crops].map(([id, crop]) => ({ id, blob: crop.blob })) : [];
  }

  /** Local ownership overlay, downscaled for a phone. This is the detector, not AI output. */
  detectionPreview(): { url: string; legend: { id:string; name:string; color:string }[]; issues: string[] } | null {
    const ctx = this.ctx;
    if (!ctx?.local.owner) return null;
    const {width,height}=ctx.raw;
    const k=Math.min(1,650/Math.max(width,height));
    const canvas=document.createElement('canvas');
    canvas.width=Math.max(1,Math.round(width*k));
    canvas.height=Math.max(1,Math.round(height*k));
    const g=canvas.getContext('2d')!;
    g.fillStyle='#fff';
    g.fillRect(0,0,canvas.width,canvas.height);
    g.drawImage(rawToCanvas(ctx.raw),0,0,canvas.width,canvas.height);
    g.drawImage(rawToCanvas(ownershipOverlay(ctx.local.owner,width,height)),0,0,canvas.width,canvas.height);
    return {
      url:canvas.toDataURL('image/png'),
      legend:PART_IDS.map(id=>({id,name:PART_NAMES[id],color:'rgb('+PART_COLORS[id].join(',')+')'})),
      issues:faceLayoutIssues(ctx.local.layout,width,height),
    };
  }

  diagnosticReport(): string {
    const ctx = this.ctx;
    const layout = ctx?.local.layout;
    const counts = new Array<number>(PART_IDS.length+1).fill(0);
    if (ctx?.local.owner) for (const n of ctx.local.owner) if (n<counts.length) counts[n]++;
    return JSON.stringify({
      version: 'cerise-diagnostics-1', time: new Date().toISOString(), tier: this.snap.tierId,
      phase: this.snap.phase, faceConfirmed: !!this.snap.layoutReviewed,
      referenceSize: ctx ? { width: ctx.raw.width, height: ctx.raw.height } : null,
      layout: layout ?? null,
      faceChecks: ctx && layout ? faceLayoutIssues(layout, ctx.raw.width, ctx.raw.height) : [],
      crops: ctx ? [...ctx.crops].map(([id,crop])=>({id,geometry:crop.geom})) : [],
      maskOwnership: ctx?.local.owner ? Object.fromEntries(PART_IDS.map((id,i)=>[id,counts[i+1]])) : null,
      localParts: ctx?.local.parts.map(p=>({id:p.id,x:p.x,y:p.y,w:p.image.width,h:p.image.height})) ?? [],
      error: safeDetail(this.snap.error), assemblyError: safeDetail(this.snap.assemblyError ?? ''),
      layers: this.snap.layers.map(l=>({id:l.id,status:l.status,version:l.version,error:safeDetail(l.error),warning:safeDetail(l.warn)})),
    }, null, 2);
  }

  async confirmFaceLayout(layout: Layout): Promise<void> {
    if (!this.ctx || this.active || this.queue.length || this.assembling) throw new Error('Finish the current assembly before confirming.');
    if (this.done.size) throw new Error('Existing generated layers use the earlier crop. Export them before starting a new split.');
    const issues = faceLayoutIssues(layout, this.ctx.raw.width, this.ctx.raw.height);
    if (issues.length) throw new Error(issues.join(' '));
    const f = layout.face;
    this.snap = { ...this.snap, layoutReviewed: false, phase: 'preparing' };
    this.refresh();
    try {
      this.ctx = await recalibrateSplit(this.ctx, { ...layout, axisX: f.x + f.w / 2 });
      this.cache.clear();
      this.snap = { ...this.snap, layoutReviewed: true, phase: 'ready', error: '' };
      this.refresh();
      await this.assemble();
    } catch (e) {
      this.snap = { ...this.snap, phase: 'ready', layoutReviewed: false, error: e instanceof Error ? e.message : String(e) };
      this.refresh();
      throw e;
    }
  }

  /** Puts layers that were drawn earlier (read back from the history) in place, so nothing is drawn or paid for again. */
  async restore(layers: Map<SplitLayerId, File>, opts: { assemble?: boolean; tierId?: string } = {}): Promise<void> {
    if (!this.ctx) return;
    // the accessories of an ultra split are not looked for again: that would be another paid call over what was already drawn
    this.detected = true;
    this.snap = { ...this.snap, layoutReviewed: true };
    this.muted = opts.assemble === false;
    this.outfitSplit = OUTFIT_LAYERS.some(id => layers.has(id));
    this.setTier(this.outfitSplit ? 'ultra' : (opts.tierId as Tier['id'] | undefined) ?? tierForLayers([...layers.keys()]));
    // accessories that came with the layers (a sample pack's ahoge, ears, tail) are listed and kept, as if they had been found
    if (this.tier.id === 'ultra') {
      for (const id of layers.keys()) {
        const part = PACK_EXTRAS[id];
        if (part && !this.extras.some((e) => e.id === id)) { this.extras.push(part); this.chosen.add(id); }
      }
      this.syncPrompts();
    }
    for (const [id, file] of layers) {
      if (!this.ids().includes(id)) continue;
      this.done.set(id, { file, version: 1 });
      this.patch(id, { status: 'done', thumb: URL.createObjectURL(file), version: 1 });
    }
    this.muted = false;
    if (opts.assemble !== false) await this.assemble();
  }

  /** What is needed to open this split again later: the picture it started from and the layers drawn so far. */
  exportState(): { layers: { file: File; id: SplitLayerId }[]; source: Blob; tierId: string } {
    return { layers: [...this.done].filter(([id]) => this.outfitSplit || !(OUTFIT_LAYERS as readonly string[]).includes(id)).map(([id, d]) => ({ file: d.file, id })), source: this.source, tierId: this.tier.id };
  }

  dispose(): void {
    this.abort.abort();
    this.queue.length = 0;
    for (const s of this.states.values()) if (s.thumb) URL.revokeObjectURL(s.thumb);
    URL.revokeObjectURL(this.snap.sourceUrl);
    this.listeners.clear();
  }

  setTier(id: Tier['id']): void {
    const next = TIERS.find((t) => t.id === id);
    if (!next || !next.available || next.id === this.tier.id) return;
    // drawn layers are not thrown away by going down a tier: the lower tiers are no use once the higher one has been drawn
    if (TIERS.indexOf(next) < TIERS.findIndex((t) => t.id === this.floorTier())) return;
    const crossesUltra = (next.id === 'ultra') !== (this.tier.id === 'ultra');
    this.tier = next;
    if (crossesUltra) this.swapReadings();
    this.syncPrompts();
    this.refresh();
    if (next.id === 'ultra' && !this.detected) void this.detect();
    void this.assemble();
  }

  private floorTier(): Tier['id'] {
    return tierForLayers([...this.done.keys()]);
  }

  /**
   * The ultra tier redraws the body and front hair without the skirt, legs and headwear that have their own layers there. Those drawings
   * are not the body and front hair of the other tiers (which must carry all of it), so each reading is kept apart: moving between ultra
   * and the rest puts the other one back, and a layer with none yet waits to be drawn (the local split stands in for it until then).
   */
  private swapReadings(): void {
    for (const id of ['body', 'front_hair'] as const) {
      const kept = this.otherReading.get(id);
      this.otherReading.set(id, { done: this.done.get(id), state: this.states.get(id) });
      if (kept?.done) this.done.set(id, kept.done);
      else this.done.delete(id);
      if (kept?.state) this.states.set(id, kept.state);
      else this.states.delete(id);
    }
  }

  /** body, front hair and detected accessories read differently in the ultra tier: an unedited prompt follows the tier and the choice */
  private syncPrompts(): void {
    for (const id of ['body', 'front_hair', ...this.extras.map((e) => e.id)]) {
      const st = this.states.get(id);
      if (st && !st.edited) this.states.set(id, { ...st, prompt: layerDefaultPrompt(id, this.tier.id, this.chosenExtras()) });
    }
  }

  private chosenExtras(): DetectedPart[] {
    return this.extras.filter((e) => this.chosen.has(e.id));
  }

  /** Looks for accessories once, when the ultra tier is first chosen. A failure just means there are none to offer. */
  private async detect(): Promise<void> {
    if (!this.ctx || this.detected || this.snap.detecting) return;
    this.snap = { ...this.snap, detecting: true };
    this.refresh();
    const found = await detectExtras(this.ctx);
    this.detected = true;
    this.extras = found;
    for (const e of found) this.chosen.add(e.id);
    this.snap = { ...this.snap, detecting: false };
    this.syncPrompts();
    this.refresh();
    void this.assemble();
  }

  /** Includes or leaves out a detected accessory (and so whether it is drawn and paid for). */
  toggleExtra(id: string): void {
    if (!this.extras.some((e) => e.id === id)) return;
    if (this.chosen.has(id)) this.chosen.delete(id);
    else this.chosen.add(id);
    this.syncPrompts();
    this.refresh();
    void this.assemble();
  }

  /** Manually place a generated accessory by its centre on the padded reference (normalised 0..1). No AI request. */
  setAccessoryAnchor(id: string, point: { x: number; y: number } | null): void {
    if (this.tier.id !== 'ultra' || !['headwear', 'hair_ornament', 'chest_bow', 'waist_ornament'].includes(id)) return;
    if (point && (!Number.isFinite(point.x) || !Number.isFinite(point.y))) return;
    const next = { ...this.accessoryAnchors };
    if (point) next[id] = { x: Math.max(0, Math.min(1, point.x)), y: Math.max(0, Math.min(1, point.y)) };
    else delete next[id];
    this.accessoryAnchors = next;
    this.refresh();
    void this.assemble();
  }

  /** Optional paired clothing split. Never queues paid work by itself. */
  setOutfitSplit(enabled: boolean): void {
    if (this.tier.id !== 'ultra' || this.active || this.queue.length || this.assembling) return;
    this.outfitSplit = enabled;
    this.refresh();
    void this.assemble();
  }

  setPrompt(id: SplitLayerId, text: string): void {
    const s = this.state(id);
    this.states.set(id, { ...s, edited: text !== layerDefaultPrompt(id, this.tier.id, this.chosenExtras()), prompt: text });
    this.refresh();
  }

  resetPrompt(id: SplitLayerId): void {
    this.setPrompt(id, layerDefaultPrompt(id, this.tier.id, this.chosenExtras()));
  }

  /** the layers of the chosen tier that are not drawn yet (or failed) */
  pending(): SplitLayerId[] {
    return this.ids().filter((id) => {
      const st = this.state(id).status;
      return st === 'idle' || st === 'error';
    });
  }

  /** Draws the layers (the missing ones by default). A layer already queued or running is left alone. */
  run(ids: SplitLayerId[] = this.pending()): void {
    if (!this.ctx || !this.snap.layoutReviewed) return;
    for (const id of ids) {
      const cur = this.state(id).status;
      if (cur === 'running' || cur === 'queued') continue;
      this.patch(id, { error: '', status: 'queued' });
      this.queue.push(() => this.draw(id));
    }
    this.pump();
  }

  /** Stops what is being drawn: layers not finished go back to waiting. Images already requested from LobeHub may still be billed. */
  stop(): void {
    this.abort.abort();
    this.abort = new AbortController();
    this.queue.length = 0;
    for (const [id, st] of [...this.states]) {
      if (st.status === 'running' || st.status === 'queued') this.patch(id, { status: this.done.has(id) ? 'done' : 'idle' });
    }
  }

  /** Draws one layer again, with the prompt as it is now. */
  regenerate(id: SplitLayerId): void {
    this.run([id]);
  }

  private ids(): SplitLayerId[] {
    return [...this.tier.layers, ...(this.tier.id === 'ultra' ? [...this.chosenExtras().map((e) => e.id), ...(this.outfitSplit ? OUTFIT_LAYERS : [])] : []), ...this.tier.closeups];
  }

  private state(id: SplitLayerId): Omit<SplitLayerState, 'id'> {
    let s = this.states.get(id);
    if (!s) {
      s = { edited: false, error: '', prompt: layerDefaultPrompt(id, this.tier.id, this.chosenExtras()), status: 'idle', thumb: null, version: 0, warn: '' };
      this.states.set(id, s);
    }
    return s;
  }

  private patch(id: SplitLayerId, change: Partial<Omit<SplitLayerState, 'id'>>): void {
    this.states.set(id, { ...this.state(id), ...change });
    this.refresh();
  }

  private pump(): void {
    while (this.active < PARALLEL && this.queue.length) {
      const job = this.queue.shift()!;
      this.active++;
      void job().finally(() => {
        this.active--;
        this.pump();
      });
    }
  }

  private async draw(id: SplitLayerId): Promise<void> {
    try {
      const signal = this.abort.signal;
      // our own slot is free: from here on LobeHub may still hold the image in its queue (pending) before it starts drawing
      this.patch(id, { status: 'running' });
      const onStatus = (s: string) => {
        const cur = this.state(id).status;
        if (signal.aborted || (cur !== 'running' && cur !== 'queued')) return;
        const next = s === 'pending' ? 'queued' : 'running';
        if (next !== cur) this.patch(id, { status: next });
      };
      let file: File;
      for (let attempt = 0; ; attempt++) {
        try {
          file = await drawLayer(this.ctx!, id, this.state(id).prompt, signal, onStatus);
          break;
        } catch (e) {
          if (attempt >= RETRIES || signal.aborted || (e as Error).name === 'AbortError' || e instanceof NotSignedInError) throw e;
        }
      }
      if (signal.aborted) return;
      const prev = this.state(id);
      if (prev.thumb) URL.revokeObjectURL(prev.thumb);
      const version = prev.version + 1;
      this.done.set(id, { file, version });
      this.patch(id, { error: '', status: 'done', thumb: URL.createObjectURL(file), version, warn: '' });
      void this.assemble();
    } catch (e) {
      if ((e as Error).name === 'AbortError') return;
      if (e instanceof NotSignedInError) this.hooks.onAuthError();
      // a layer that was drawn before keeps showing while its redraw failed
      this.patch(id, { error: safeDetail(e), status: this.done.has(id) ? 'done' : 'error' });
    }
  }

  /** Assembles the layers drawn so far into the studio. Calls made while one is running are folded into one more pass. */
  private async assemble(): Promise<void> {
    if (!this.ctx || this.muted) return;
    if (this.assembling) {
      this.dirty = true;
      return;
    }
    this.assembling = true;
    this.snap = { ...this.snap, assembling: true };
    this.refresh();
    do {
      this.dirty = false;
      try {
        const ids = this.ids();
        const usable = new Map([...this.done].filter(([id]) => ids.includes(id)));
        const split = await assembleSplit(this.ctx, this.snap.name, ids, usable, this.cache, this.accessoryAnchors);
        if (this.abort.signal.aborted) break;
        for (const id of ids) {
          const s = this.states.get(id);
          if (s && s.status === 'done') this.states.set(id, { ...s, warn: split.warnings[id] ?? '' });
        }
        this.hooks.onAssemble(split, !this.assembledOnce);
        this.assembledOnce = true;
        this.snap = { ...this.snap, assemblyError: '' };
      } catch (e) {
        this.snap = { ...this.snap, assemblyError: 'Assembly / rig build: ' + safeDetail(e) };
      }
    } while (this.dirty && !this.abort.signal.aborted);
    this.assembling = false;
    this.snap = { ...this.snap, assembling: false };
    this.refresh();
  }

  private refresh(): void {
    const ids = this.ids();
    const names = new Map(this.extras.map((e) => [e.id, e.nameZh || e.name]));
    this.snap = {
      ...this.snap,
      extras: this.tier.id === 'ultra' ? this.extras.map((e) => ({ checked: this.chosen.has(e.id), id: e.id, name: e.name, nameZh: e.nameZh })) : [],
      ids,
      layers: ids.map((id) => ({ id, ...this.state(id), ...(names.has(id) ? { label: names.get(id) } : {}) })),
      tierId: this.tier.id,
      outfitSplit: this.outfitSplit && this.tier.id === 'ultra',
      accessoryAnchors: this.accessoryAnchors,
      floorTierId: this.floorTier(),
    };
    for (const l of [...this.listeners]) l();
  }
}
