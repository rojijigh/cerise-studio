import { Button, Flexbox } from '@lobehub/ui';
import { ToggleButton } from './ToggleButton.tsx';
import { Box, Camera, Crop, Hand, Volume2, Images, Scan, Layers, RotateCcw, Save } from 'lucide-react';
import { useState } from 'react';

import { useAccount } from '../account.tsx';
import { NameModal } from './NameModal.tsx';
import { useSlots } from '../slots.tsx';

import { useSnapshot, useStudio } from '../store.tsx';
import { styles } from '../styles.ts';

export function TopBar() {
  const studio = useStudio();
  const s = useSnapshot();
  const account = useAccount();
  const [naming, setNaming] = useState(false);
  const slots = useSlots();
  const canSave = !!s.model && !!account.user;
  return (
    <Flexbox className={styles.top} data-top="" data-toolbar-revision="english-1" horizontal>
      <ToggleButton data-toggle="mesh" onClick={() => studio.setMesh(!s.mesh)} pressed={s.mesh} shape={'round'} size={'small'}>
        Mesh
      </ToggleButton>
      <ToggleButton data-toggle="explode" disabled={!s.model} onClick={() => studio.setExplode(!s.explode)} pressed={s.explode} shape={'round'} size={'small'} title="Inspect the layers in 3D">
        <Box size={14} /> 3D layers
      </ToggleButton>
      <Button data-testid="stage-bg" icon={Layers} onClick={studio.cycleStageBg} shape={'round'} size={'small'} title="Stage background" variant={'outline'}>
        {{ grid: 'Grid lines', alpha: 'Transparent', green: 'Green screen', dark: 'Dark' }[s.stageBg] ?? 'Background'}
      </Button>
      {canSave && (
        <>
          <Button
            data-primary={s.unsaved ? '' : undefined}
            data-testid="save-project"
            disabled={!!s.saving}
            icon={Save}
            loading={!!s.saving}
            onClick={() => (s.projectId ? void studio.saveProject(s.projectName || s.model!.name) : setNaming(true))}
            shape={'round'}
            size={'small'}
            title={s.projectId ? 'Save to this project' : 'Save as project'}
            variant={s.unsaved ? 'primary' : 'outline'}
          >
            {s.saving ? `Saving ${s.saving.done} / ${s.saving.total}…` : 'Save'}
          </Button>
          <NameModal busy={!!s.saving} initial={s.model!.name} note onClose={() => setNaming(false)} onOk={(name, note) => { void studio.saveProject(name, note).then((ok) => ok && setNaming(false)); }} open={naming} title="Save as project" />
        </>
      )}
      <Button data-testid="gallery-open" icon={Images} onClick={() => window.dispatchEvent(new CustomEvent('studio:gallery'))} shape={'round'} size={'small'} variant={'outline'}>
        Gallery
      </Button>
      {slots.topBar}
      <Button data-testid="snapshot" disabled={!s.model} icon={Camera} onClick={() => void studio.takeSnapshot()} shape={'round'} size={'small'} variant={'outline'}>
        Snapshot
      </Button>
      <Button data-testid="framing" disabled={!s.model} icon={s.framing === 'half' ? Crop : Scan} onClick={() => studio.setFraming(s.framing === 'half' ? 'full' : 'half')} shape={'round'} size={'small'} title="Switch between full and half body" variant={'outline'}>
        {s.framing === 'half' ? 'Half body' : 'Full body'}
      </Button>
      <ToggleButton data-testid="touch-try" disabled={!s.model} onClick={() => studio.setTouch(!s.touch)} pressed={s.touch} shape={'round'} size={'small'} title="Toggle touch reactions">
        <Hand size={14} /> Touch response
      </ToggleButton>
      <ToggleButton data-testid="touch-voice" disabled={!s.model || !s.touch} onClick={() => studio.setTouchVoice(!s.touchVoice)} pressed={s.touchVoice} shape={'round'} size={'small'} title="Toggle touch voice">
        <Volume2 size={14} /> Touch voice
      </ToggleButton>
      <Button data-toggle="view" icon={RotateCcw} onClick={studio.fitView} shape={'round'} size={'small'} variant={'outline'}>
        Reset view
      </Button>
    </Flexbox>
  );
}
