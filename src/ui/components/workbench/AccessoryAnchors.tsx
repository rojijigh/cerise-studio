import { useEffect, useState } from 'react';
import type { SplitSession } from '../../splitSession.ts';

const choices = [
  { id: 'hair_ornament', name: 'Hair clip / ornaments', color: '#ff7aa8' },
  { id: 'headwear', name: 'Hat / headwear', color: '#65c8ff' },
  { id: 'chest_bow', name: 'Necklace / neck ornament', color: '#ffd45c' },
  { id: 'waist_ornament', name: 'Waist ornament', color: '#76e0a5' },
] as const;

export function AccessoryAnchors({ session, anchors }: { session: SplitSession; anchors: Record<string, { x: number; y: number }> }) {
  const [open, setOpen] = useState(false);
  const [selected, setSelected] = useState<string>('hair_ornament');
  const [url, setUrl] = useState('');
  useEffect(() => {
    if (!open) return;
    const source = session.faceCalibration();
    if (!source) return;
    const u = URL.createObjectURL(source.blob);
    setUrl(u);
    return () => { URL.revokeObjectURL(u); setUrl(''); };
  }, [session, open]);
  return <section style={{ border: '1px solid currentColor', borderRadius: 8, padding: 10, display: 'grid', gap: 8 }}>
    <button type="button" aria-expanded={open} onClick={() => setOpen(!open)} style={{ textAlign: 'left', minHeight: 36 }}>Accessory placement · free {open ? '−' : '+'}</button>
    {open && <>
      <small>Choose an accessory and tap the centre of its intended position on the original image. This moves the generated layer, including its rig on assembly, without drawing it again. You can set the position before or after generation.</small>
      <select aria-label="Accessory" value={selected} onChange={e => setSelected(e.target.value)} style={{ minHeight: 36, width: '100%' }}>
        {choices.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
      </select>
      {url && <div style={{ position: 'relative', width: '100%', maxWidth: 380, margin: '0 auto' }}>
        <img alt="Tap the intended accessory centre" src={url} style={{ display: 'block', width: '100%', height: 'auto', cursor: 'crosshair', touchAction: 'manipulation' }} onClick={e => {
          const r = e.currentTarget.getBoundingClientRect();
          if (r.width && r.height) session.setAccessoryAnchor(selected, { x: (e.clientX - r.left) / r.width, y: (e.clientY - r.top) / r.height });
        }} />
        {choices.map(c => {
          const p = anchors[c.id];
          return p && <span key={c.id} title={c.name} style={{ position: 'absolute', left: (p.x * 100) + '%', top: (p.y * 100) + '%', width: 14, height: 14, border: '2px solid ' + c.color, background: '#0007', borderRadius: '50%', transform: 'translate(-50%, -50%)', pointerEvents: 'none' }} />;
        })}
      </div>}
      <button type="button" disabled={!anchors[selected]} onClick={() => session.setAccessoryAnchor(selected, null)}>Reset selected position</button>
      <small>Positions are included in exported model files. Manual overrides apply to this open split; they do not create new accessories or fix an incorrectly drawn texture.</small>
    </>}
  </section>;
}
