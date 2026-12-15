import { useEffect, useState } from 'react';
import { symmetricFace } from '../../../core/faceSymmetry.ts';
import type { Box, Layout } from '../../../core/types.ts';
import type { SplitSession } from '../../splitSession.ts';

type Feature = 'face' | 'eyeL' | 'eyeR' | 'mouth' | 'neckY';
const features: { id: Feature; label: string; color: string }[] = [
  { id: 'face', label: 'Face', color: '#ff7aa8' },
  { id: 'eyeL', label: 'Eye (screen left)', color: '#39e9a2' },
  { id: 'eyeR', label: 'Eye (screen right)', color: '#c8ef44' },
  { id: 'mouth', label: 'Mouth', color: '#ff5050' },
  { id: 'neckY', label: 'Chin line', color: '#ffd24a' },
];

export function FaceCalibration({ session, busy }: { session: SplitSession; busy: boolean }) {
  const [initial] = useState(() => session.faceCalibration());
  const [layout, setLayout] = useState<Layout | null>(() => initial ? symmetricFace(structuredClone(initial.layout)) : null);
  const [symmetry, setSymmetry] = useState(true);
  const [url, setUrl] = useState('');
  const [feature, setFeature] = useState<Feature>('face');
  const [start, setStart] = useState<{x:number;y:number} | null>(null);
  const [full, setFull] = useState(false);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    if (!initial) return;
    const u = URL.createObjectURL(initial.blob);
    setUrl(u);
    return () => URL.revokeObjectURL(u);
  }, [initial]);
  if (!initial || !layout) return null;
  const { width, height } = initial;
  const b = layout.bounds;
  const vw = Math.min(width, Math.max(b.w * .72, b.h * .30));
  const vh = Math.min(height, b.h * .36);
  const vx = Math.max(0, Math.min(width - vw, b.x + b.w / 2 - vw / 2));
  const vy = Math.max(0, Math.min(height - vh, b.y));
  const view = full ? { x: 0, y: 0, w: width, h: height } : { x: vx, y: vy, w: vw, h: vh };
  const stroke = view.w / 165;
  const select = (f: Feature) => { setFeature(f); setStart(null); setError(''); };
  return <section style={{ display: 'grid', gap: 10, border: '1px solid #a76b79', borderRadius: 10, padding: 10 }}>
    <strong>Check face detection · free</strong>
    <small>Correct the boxes on the original picture before any paid layer requests. Choose a feature, then tap its top-left and bottom-right corners. For the chin line, tap once just beneath the chin.</small>
    <label style={{ display: 'flex', alignItems: 'center', gap: 8, minHeight: 36 }}><input type="checkbox" checked={symmetry} onChange={e => { const enabled = e.target.checked; setSymmetry(enabled); setStart(null); setError(''); if (enabled) setLayout(symmetricFace(layout)); }} /> Symmetry lock (mirror eyes, centre mouth)</label>
    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
      {features.map(f => <button type="button" key={f.id} onClick={() => select(f.id)} aria-pressed={feature === f.id} style={{ padding: '7px', border: '2px solid ' + f.color, background: feature === f.id ? '#75545f' : 'transparent', color: 'inherit', borderRadius: 6 }}>{f.label}</button>)}
    </div>
    <small>{features.find(f => f.id === feature)?.label}: {feature === 'neckY' ? 'Tap just below the chin' : start ? 'Tap the opposite corner' : 'Tap the first corner'}</small>
    <svg aria-label="Tap to adjust face boxes" viewBox={view.x+' '+view.y+' '+view.w+' '+view.h} style={{ width:'100%', maxHeight: 370, background:'#ddd', touchAction:'manipulation', borderRadius: 6, cursor:'crosshair' }} onClick={e => {
      const matrix = e.currentTarget.getScreenCTM();
      if (!matrix) return;
      const p = new DOMPoint(e.clientX,e.clientY).matrixTransform(matrix.inverse());
      const point = { x:Math.round(Math.max(0,Math.min(width,p.x))), y:Math.round(Math.max(0,Math.min(height,p.y))) };
      setError('');
      if (feature === 'neckY') { setLayout({ ...layout, neckY:point.y }); return; }
      if (!start) { setStart(point); return; }
      const box:Box = { x:Math.min(start.x,point.x), y:Math.min(start.y,point.y), w:Math.abs(start.x-point.x), h:Math.abs(start.y-point.y) };
      if (box.w < 2 || box.h < 2) { setStart(null); return; }
      const updated = { ...layout, [feature]:box, ...(feature === 'face' ? { neckY:box.y+box.h, axisX:box.x+box.w/2 } : {}) };
      setLayout(symmetry ? symmetricFace(updated, feature === 'eyeL' || feature === 'eyeR' ? feature : undefined) : updated);
      setStart(null);
      const next = symmetry && (feature === 'eyeL' || feature === 'eyeR') ? features.find(f=>f.id==='mouth') : features[features.findIndex(f=>f.id===feature)+1];
      if(next) setFeature(next.id);
    }}>
      <image href={url} width={width} height={height} />
      {symmetry && <line x1={layout.face.x+layout.face.w/2} x2={layout.face.x+layout.face.w/2} y1={layout.face.y} y2={layout.neckY} stroke="#62cfff" strokeWidth={stroke} strokeDasharray={stroke*3+' '+stroke*2} pointerEvents="none" />}
      {features.map(f => {
        if(f.id==='neckY') return <line key={f.id} x1={view.x} x2={view.x+view.w} y1={layout.neckY} y2={layout.neckY} stroke={f.color} strokeWidth={stroke} strokeDasharray={stroke*4+' '+stroke*2}/>;
        const box=layout[f.id];
        return <rect key={f.id} x={box.x} y={box.y} width={box.w} height={box.h} stroke={f.color} strokeWidth={stroke} strokeDasharray={f.id==='face'?stroke*3+' '+stroke*2:undefined} fill="none" />;
      })}
      {start && <circle cx={start.x} cy={start.y} r={stroke*2} fill={features.find(f=>f.id===feature)?.color}/>}
    </svg>
    <div style={{ display:'flex', gap:8, flexWrap:'wrap' }}>
      <button type="button" onClick={()=>{setFull(v=>!v);setStart(null);}}>{full?'Zoom to head':'Full image'}</button>
      <button type="button" onClick={()=>{setLayout(symmetry ? symmetricFace(structuredClone(initial.layout)) : structuredClone(initial.layout));select('face');}}>Reset boxes</button>
    </div>
    <button type="button" disabled={busy || saving || !!start} style={{ padding:10, fontWeight:600 }} onClick={async()=>{
      setSaving(true);
      setError('');
      try { await session.confirmFaceLayout(symmetry ? symmetricFace(layout) : layout); }
      catch(e) { setError(e instanceof Error ? e.message : String(e)); }
      finally { setSaving(false); }
    }}>{saving?'Rebuilding crops…':busy?'Preparing preview…':'Confirm face and rebuild crops'}</button>
    {error && <small role="alert" style={{color:'#ff8585'}}>{error}</small>}
    <small>No Google requests are made by this step.</small>
  </section>;
}
