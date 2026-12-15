import { Button, Flexbox, Modal, Segmented, Tag, Text, TextArea, Tooltip } from '@lobehub/ui';
import { AlertTriangle, Check, ChevronDown, ChevronRight, Clock, Loader2, Pencil, Plus, RefreshCw, Sparkles, Square, X } from 'lucide-react';
import { useEffect, useRef, useState, useSyncExternalStore } from 'react';

import { configureGemini, geminiStatus } from '../../../platform/gemini.ts';
import { isInsufficientCredits } from '../../../lib/billing.ts';
import { formatUsd } from '../../../lib/imageCost.ts';

// Google Gemini Nano Banana 3 standard output rates, checked 2026-12-15.
// Microdollars for formatting only; these are not LobeHub credits or a billing cap.
const googleOutputPrice = (id: string): number => layerResolution(id) === '2K' ? 50400 : 33600;
import { layerResolution, TIERS, tierImages } from '../../../lib/splitPlan.ts';
import { t } from '../../i18n.ts';
import type { SplitLayerState, SplitSession } from '../../splitSession.ts';
import { useSnapshot } from '../../store.tsx';
import { CreditNotice } from './CreditNotice.tsx';
import { Gate } from './Gate.tsx';
import { FaceCalibration } from './FaceCalibration.tsx';
import { AccessoryAnchors } from './AccessoryAnchors.tsx';
import { downloadBytes } from '../../imageio.ts';
import type { Workbench } from './useWorkbench.ts';

const HAIR_IDS = new Set(['back_hair', 'front_hair', 'hair_side_l', 'hair_side_r', 'hair_tip_l', 'hair_tip_r', 'ahoge']);
const BODY_IDS = new Set(['body', 'body_inner', 'jacket_torso', 'arm_l', 'arm_r', 'skirt', 'leg_l', 'leg_r', 'tail']);
const FACE_IDS = new Set(['face', 'brow', 'nose_shadow', 'blush']);

const GROUPS: { id: 'hair' | 'body' | 'face' | 'eyes' | 'extra'; match: (id: string) => boolean }[] = [
  { id: 'hair', match: (id) => HAIR_IDS.has(id) },
  { id: 'body', match: (id) => BODY_IDS.has(id) },
  { id: 'face', match: (id) => FACE_IDS.has(id) || id.startsWith('mouth') },
  { id: 'eyes', match: (id) => id.startsWith('eye') },
  { id: 'extra', match: (id) => !HAIR_IDS.has(id) && !BODY_IDS.has(id) && !FACE_IDS.has(id) && !id.startsWith('mouth') && !id.startsWith('eye') },
];

const checker = 'repeating-conic-gradient(rgba(128,128,128,.25) 0% 25%, transparent 0% 50%) 50% / 10px 10px';

function Row({ layer, perImage, session, canGenerate }: { layer: SplitLayerState; perImage: number | undefined; session: SplitSession; canGenerate: boolean }) {
  const [editing, setEditing] = useState(false);
  const queued = layer.status === 'queued';
  const running = layer.status === 'running' || queued;
  return (
    <Flexbox data-layer={layer.id} data-status={layer.status} gap={6}>
      <Flexbox align={'center'} gap={8} horizontal>
        <div style={{ background: checker, borderRadius: 6, flex: 'none', height: 40, overflow: 'hidden', width: 40 }}>
          {layer.thumb && <img alt="" src={layer.thumb} style={{ height: '100%', objectFit: 'contain', width: '100%' }} />}
        </div>
        <Flexbox flex={1} style={{ minWidth: 0 }}>
          <Text ellipsis fontSize={13} weight={500}>{layer.label ?? (layer.id === 'body_inner' ? 'Inner top / blouse' : layer.id === 'jacket_torso' ? 'Outer jacket / cardigan' : t(`layer.${layer.id}`))}</Text>
          <Flexbox align={'center'} gap={4} horizontal>
            {queued ? <Clock size={12} /> : running ? <Loader2 className="spin" size={12} /> : layer.status === 'done' ? <Check size={12} /> : layer.status === 'error' ? <AlertTriangle size={12} /> : null}
            <Text fontSize={12} type={layer.status === 'error' ? 'danger' : 'secondary'}>{t(`sp.status.${layer.status}`)}</Text>
            {layer.edited && <Tag size={'small'}>{t('sp.edited')}</Tag>}
            {perImage !== undefined && <Text fontSize={11} type={'secondary'}>{layerResolution(layer.id)} · {formatUsd(perImage)} output</Text>}
          </Flexbox>
        </Flexbox>
        <Button disabled={running} icon={Pencil} onClick={() => setEditing((v) => !v)} size={'small'} title={t('sp.edit')} variant={editing ? 'secondary' : 'text'} />
        <Button
          data-testid={`regen-${layer.id}`}
          disabled={running || !canGenerate}
          icon={layer.status === 'idle' ? Sparkles : RefreshCw}
          onClick={() => session.regenerate(layer.id)}
          size={'small'}
          title={perImage === undefined ? 'Generate layer' : `Generate layer · ${formatUsd(perImage)} image output + tokens`}
          variant={'text'}
        />
      </Flexbox>
      {layer.warn && <Text data-testid={`warn-${layer.id}`} fontSize={12} type={'warning'}>{layer.warn === 'faceCovered' ? t('sp.warn.faceCovered') : layer.warn}</Text>}
      {layer.error && !running && <Text fontSize={12} type={'danger'}>{layer.status === 'done' ? 'Redraw failed; previous image kept. ' : ''}{layer.error}</Text>}
      {editing && (
        <Flexbox gap={6}>
          <TextArea autoSize={{ maxRows: 8, minRows: 3 }} onChange={(e) => session.setPrompt(layer.id, e.target.value)} value={layer.prompt} />
          <Text fontSize={12} type={'secondary'}>{t('sp.promptHelp')}</Text>
          {layer.edited && <Button onClick={() => session.resetPrompt(layer.id)} size={'small'} variant={'text'}>{t('sp.reset')}</Button>}
        </Flexbox>
      )}
    </Flexbox>
  );
}

/** splits the source picture of the look on the stage again (it replaces what the split has made so far, so it asks first) */
function Resplit() {
  const hasModel = !!useSnapshot().model;
  const [confirming, setConfirming] = useState(false);
  return (
    <>
      <Button block data-testid="resplit" disabled={!hasModel} icon={RefreshCw} onClick={() => setConfirming(true)} size={'small'}>{t('looks.resplit')}</Button>
      <Modal cancelText={t('art.cancel')} okText={t('resplit.ok')} onCancel={() => setConfirming(false)} onOk={() => { setConfirming(false); window.dispatchEvent(new CustomEvent('studio:resplit')); }} open={confirming} title={t('resplit.ask')} width={360}>
        <Text fontSize={13} type={'secondary'}>{t('resplit.warn')}</Text>
      </Modal>
    </>
  );
}

/**
 * A split in progress, kept open: every layer with its state, a preview that follows the stage, and a way to draw any of them again
 * with an edited prompt. Whatever is drawn is on the stage at once, so the result can be judged while it is being made.
 */
function GeminiSettings() {
  const [key, setKey] = useState('');
  const [limit, setLimit] = useState('1');
  const [notice, setNotice] = useState('');
  return <div style={{ display: 'grid', gap: 8, padding: 12, border: '1px solid currentColor', borderRadius: 8 }}>
    <strong>Google Gemini · direct API</strong>
    <small>Images go directly to Google. Requests may incur charges on your Google account. Your key stays in this page's memory only.</small>
    <input aria-label="Google API key" autoComplete="off" type="password" placeholder="Paste your Gemini API key" value={key} onChange={e => setKey(e.target.value)} style={{ width: '100%', minHeight: 36 }} />
    <label>Authorised image requests (1–40)
      <input type="number" min={1} max={40} value={limit} onChange={e => setLimit(e.target.value)} style={{ width: '100%', minHeight: 36 }} />
    </label>
    <button type="button" onClick={() => { if (!key.trim()) { setNotice('Enter a key first.'); return; } const n = Number(limit); if (!Number.isInteger(n) || n < 1 || n > 40) { setNotice('Enter a whole number from 1 to 40.'); return; } configureGemini(key, n); setKey(''); setNotice('Session configured. No API call made.'); }}>Authorise requests</button>
    <button type="button" onClick={() => { configureGemini('', 0); setKey(''); setNotice('Key removed.'); }}>Remove key</button>
    <button type="button" onClick={() => { const s = geminiStatus(); setNotice(s.connected ? s.remaining + ' image requests remaining.' : 'No key configured.'); }}>Check request allowance</button>
    <small>{notice}</small>
    <a href="https://aistudio.google.com/apikey" target="_blank" rel="noreferrer">Google AI Studio API keys</a>
  </div>;
}

export function SplitPane({ onPick, onClose, session, wb }: { onClose: () => void; onPick: () => void; session: SplitSession | null; wb: Workbench }) {
  return (
    <>
    <Gate wb={wb}>
      <GeminiSettings />
      {session ? <Body onClose={onClose} session={session} wb={wb} /> : (
        <Flexbox data-testid="split-empty" gap={10}>
          <Text fontSize={12} type={'secondary'}>{t('sp.emptyBody')}</Text>
          <Button block data-testid="split-open-new" icon={Plus} onClick={() => window.dispatchEvent(new CustomEvent('studio:create', { detail: 'character' }))} size={'small'}>{t('create.character')}</Button>
          <Resplit />
        </Flexbox>
      )}
    </Gate>
    </>
  );
}

function DetectionDiagnostics({ session, reviewed }: { session: SplitSession; reviewed: boolean }) {
  const [open, setOpen] = useState(false);
  const [refs, setRefs] = useState<{ id: string; url: string }[]>([]);
  const [mask, setMask] = useState<ReturnType<SplitSession['detectionPreview']>>(null);
  useEffect(() => {
    if (!open) return;
    const urls = session.referencePreviews().map(p=>({id:p.id,url:URL.createObjectURL(p.blob)}));
    setRefs(urls);
    try { setMask(session.detectionPreview()); } catch { setMask(null); }
    return () => { urls.forEach(p=>URL.revokeObjectURL(p.url)); };
  }, [session, reviewed, open]);
  return <section style={{display:'grid',gap:8,padding:10,border:'1px solid currentColor',borderRadius:8}}>
    <button type="button" onClick={()=>setOpen(!open)} aria-expanded={open}>Detection & failure diagnostics {open?'−':'+'}</button>
    {open && <>
      {mask && <>
        <strong>Local detection mask</strong>
        <img alt="Colour-coded local segmentation" src={mask.url} style={{width:'100%',maxHeight:440,objectFit:'contain'}}/>
        <div style={{display:'flex',flexWrap:'wrap',gap:8}}>{mask.legend.map(c=><span key={c.id} style={{fontSize:11,display:'flex',alignItems:'center',gap:4}}><span style={{display:'inline-block',width:12,height:12,background:c.color}}/>{c.name}</span>)}</div>
        {mask.issues.length ? <div role="status" style={{fontSize:12,color:'#e4a757'}}>{mask.issues.join(' ')}</div> : <small>Face geometry checks passed; visual inspection is still necessary.</small>}
      </>}
      <small>Actual AI reference crops. If an eye or mouth is missing, correct the face boxes before paying. These checks are geometric, not semantic proof that every mask is correct.</small>
      {refs.map(p=><div key={p.id}><small>{p.id === 'eyes'?'Eye reference':'Face reference'}</small><img alt={p.id+' reference'} src={p.url} style={{display:'block',width:'100%',maxHeight:280,objectFit:'contain',background:'#fff'}}/></div>)}
      <small>{reviewed?'Face confirmed.':'Unconfirmed automatic layout.'} Reports include coordinates, statuses and sanitised error messages. Images, prompts and credentials are not deliberately collected.</small>
    </>}
    <button type="button" onClick={()=>downloadBytes(session.diagnosticReport(),'cerise-diagnostics.json','application/json')}>Export diagnostic report · free</button>
  </section>;
}

function Body({ onClose, session, wb }: { onClose: () => void; session: SplitSession; wb: Workbench }) {
  const snap = useSyncExternalStore(session.subscribe, session.getSnapshot);
  const [extrasOpen, setExtrasOpen] = useState(false);
  const calibrationRef = useRef<HTMLDivElement>(null);
  const priceOf = googleOutputPrice;
  const pending = snap.layers.filter((l) => l.status === 'idle' || l.status === 'error').length;
  const todo = snap.layers.filter((l) => l.status !== 'done').length;
  const running = snap.layers.filter((l) => l.status === 'running' || l.status === 'queued').length;
  const doneCount = snap.layers.filter((l) => l.status === 'done').length;
  const tier = TIERS.find((x) => x.id === snap.tierId)!;
  const todoIds = snap.layers.filter((l) => l.status !== 'done').map((l) => l.id);
  const cost = todoIds.reduce((sum, id) => sum + priceOf(id), 0);
  const pendingCost = snap.layers.filter(l => l.status === 'idle' || l.status === 'error').reduce((sum, l) => sum + priceOf(l.id), 0);

  return (
    <Flexbox data-testid="split-session" gap={12}>
      <Flexbox align={'center'} gap={10} horizontal>
        <img alt="" src={snap.sourceUrl} style={{ borderRadius: 6, height: 56, objectFit: 'contain', width: 42 }} />
        <Flexbox flex={1} style={{ minWidth: 0 }}>
          <Text ellipsis weight={600}>{snap.name}</Text>
          <Text fontSize={12} type={'secondary'}>{t('sp.live')}</Text>
        </Flexbox>
        <Button icon={X} onClick={onClose} size={'small'} title={t('sp.close')} variant={'text'} />
      </Flexbox>

      {snap.phase === 'preparing' && <Text type={'secondary'}>{t('sp.preparing')}</Text>}
      {snap.phase === 'error' && (snap.error === 'noForeground' ? <Text data-testid="split-error" type={'danger'}>{t('noForeground')}</Text> : <CreditNotice error={snap.error ?? ''} wb={wb} />)}

      {snap.phase !== 'preparing' && <DetectionDiagnostics key={snap.sourceUrl} session={session} reviewed={!!snap.layoutReviewed} />}
      {snap.phase === 'error' && <Text type={'danger'}>{snap.error}</Text>}
      {snap.assemblyError && <Text type={'danger'}>{snap.assemblyError} — no automatic redraw was requested.</Text>}
      {snap.phase === 'ready' && snap.layers.some((l) => l.status === 'error' && isInsufficientCredits(l.error)) && <CreditNotice error="insufficient credits" wb={wb} />}
      {snap.phase === 'ready' && (
        <>
          {!snap.layoutReviewed && <div ref={calibrationRef}><FaceCalibration key={snap.sourceUrl} session={session} busy={snap.assembling} /></div>}
          {snap.layoutReviewed && <Text fontSize={12} type={'secondary'}>Face reference checked. Paid layer generation enabled.</Text>}
          {todo > 0 && <Text fontSize={12} type={'secondary'}>Unfinished preview: missing layers use rough local cuts, which may misclassify armour, hair or facial features. Inspect the completed layers before paying to redraw anything.</Text>}
          <Flexbox gap={6}>
            <Tooltip title={`${t('sp.tier')}\n${t(`split.tier.${tier.id}.body`)}`}>
              <div>
                <Segmented
                  block
                  data-testid="split-tier"
                  onChange={(v) => session.setTier(v as 'standard' | 'fine' | 'ultra')}
                  options={TIERS.map((x) => {
                    const locked = TIERS.indexOf(x) < TIERS.findIndex((y) => y.id === snap.floorTierId);
                    const label = `${t(`split.tier.${x.id}`).replace(/（.*）/, '')} · ${tierImages(x)}`;
                    return { disabled: !x.available || locked, label: locked ? <Tooltip title={t('sp.tierLocked')}><span>{label}</span></Tooltip> : label, value: x.id };
                  })}
                  size={'small'}
                  value={snap.tierId}
                />
              </div>
            </Tooltip>
            {tier.id === 'ultra' && (
              <div style={{ border: '1px solid currentColor', borderRadius: 8, padding: 10, display: 'grid', gap: 6 }}>
                <label style={{ display: 'flex', alignItems: 'center', gap: 8, minHeight: 36 }}>
                  <input type="checkbox" checked={!!snap.outfitSplit} disabled={running > 0 || snap.assembling} onChange={e => session.setOutfitSplit(e.target.checked)} />
                  Separate layered clothing
                </label>
                <Text fontSize={12} type={'secondary'}>For an open cardigan, jacket or vest over a shirt. Adds two 2K generations ({formatUsd(2 * googleOutputPrice('body_inner'))} image output + tokens). The original body stays intact until both new layers are drawn. The shirt sits behind the skirt, and the jacket sits in front. Leave off for single-piece outfits.</Text>
              </div>
            )}
            {tier.id === 'ultra' && <AccessoryAnchors key={snap.sourceUrl} session={session} anchors={snap.accessoryAnchors ?? {}} />}
            {tier.id === 'ultra' && (snap.detecting || snap.extras.length > 0) && (
              <Flexbox data-testid="split-extras" gap={6}>
                <Flexbox align={'center'} aria-expanded={extrasOpen} data-testid="split-extras-toggle" gap={4} horizontal onClick={() => setExtrasOpen(!extrasOpen)} role={'button'} style={{ cursor: 'pointer' }}>
                  {extrasOpen ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                  <Text fontSize={12} type={'secondary'} weight={600}>{t('sp.extrasGroup')} · {snap.extras.filter((e) => e.checked).length}/{snap.extras.length}</Text>
                  {snap.detecting && <Text fontSize={12} type={'secondary'}>{t('sp.detecting')}</Text>}
                </Flexbox>
                {extrasOpen && (
                  <>
                    <Text fontSize={12} type={'secondary'}>{t('sp.extras')}</Text>
                    <Flexbox gap={8} horizontal wrap={'wrap'}>
                      {snap.extras.map((e) => (
                        <label key={e.id} style={{ alignItems: 'center', cursor: 'pointer', display: 'flex', fontSize: 13, gap: 4 }}>
                          <input checked={e.checked} onChange={() => session.toggleExtra(e.id)} type="checkbox" />
                          {e.nameZh || e.name}
                        </label>
                      ))}
                    </Flexbox>
                  </>
                )}
              </Flexbox>
            )}
          </Flexbox>

          <Flexbox gap={6}>
            {!snap.layoutReviewed && <div role="status" style={{ padding: 10, border: '1px solid #d6a34d', borderRadius: 8 }}><strong>Generation locked: confirm face first</strong><p style={{ margin: '6px 0' }}>Your Google request allowance is separate. Review the face masks and press Confirm face and rebuild crops to unlock generation.</p><button type="button" onClick={() => calibrationRef.current?.scrollIntoView({ block: 'start', behavior: 'smooth' })}>Go to face calibration</button></div>}
            {!snap.layoutReviewed && snap.error && <Text type={'danger'}>{snap.error}</Text>}
            <Text data-testid="split-cost" fontSize={12} type={'secondary'}>
              {todo === 0 ? t('sp.allDone') : `${todo} layers remaining · ${formatUsd(cost)} estimated image output cost`}
            </Text>
            <Text fontSize={12} type={'secondary'}>Google also bills reference images, prompt and thinking tokens. Estimate excludes these, taxes and any redraws; not a spending cap. <a href="https://ai.google.dev/gemini-api/docs/pricing#gemini-nano-banana-3" target="_blank" rel="noreferrer">Google pricing</a>
            </Text>
            <Flexbox gap={6} horizontal>
              {running > 0 && (
                <Button data-testid="split-stop" icon={Square} onClick={() => session.stop()} size={'small'}>{t('sp.stop')}</Button>
              )}
              <Button block disabled={pending === 0 || !snap.layoutReviewed} icon={Sparkles} id="split-run" loading={running > 0} onClick={() => { if (window.confirm('Send up to ' + pending + ' image requests to Google? Estimated image output: ' + formatUsd(pendingCost) + ' for all pending layers, plus variable token charges. Your session request limit still applies.')) session.run(); }} size={'small'} variant={'primary'}>
                {running > 0 ? t('sp.running').replace('{done}', String(doneCount)).replace('{total}', String(snap.layers.length)) : t('sp.run').replace('{n}', String(pending))}
              </Button>
            </Flexbox>
          </Flexbox>

          {GROUPS.map((g) => {
            const layers = snap.layers.filter((l) => g.match(l.id));
            if (!layers.length) return null;
            return (
              <Flexbox gap={8} key={g.id}>
                <Text fontSize={12} type={'secondary'} weight={600}>{t(`sp.group.${g.id}`)}</Text>
                {layers.map((l) => <Row key={l.id} layer={l} perImage={priceOf(l.id)} session={session} canGenerate={!!snap.layoutReviewed} />)}
              </Flexbox>
            );
          })}
          <Text fontSize={12} type={'secondary'}>{t('sp.note')}</Text>
        </>
      )}
    </Flexbox>
  );
}

