import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useQueryClient } from '@tanstack/react-query';
import { CopyPlus } from 'lucide-react';
import { serversApi } from '@/api';
import type { Server } from '@/api/types';
import { useT } from '@/i18n';
import { serverGame } from '@/lib/games';
import { qk } from '@/lib/queries';
import { waitForJob } from '@/lib/serverJob';
import { toast } from '@/stores/toast';
import { Button, Field, Modal } from './ui';

export function DuplicateDialog({ server, open, onClose }: { server: Server; open: boolean; onClose: () => void }) {
  const t = useT();
  const navigate = useNavigate();
  const qc = useQueryClient();
  const [name, setName] = useState(() => t('duplicate.defaultName', { name: server.name }).slice(0, 64));
  const [busy, setBusy] = useState(false);

  const submit = async () => {
    setBusy(true);
    try {
      const copy = await serversApi.clone(server.id, name.trim());
      await waitForJob(server.id);
      await qc.invalidateQueries({ queryKey: qk.servers });
      toast.success(t('duplicate.done'));
      onClose();
      navigate(`/servers/${copy.id}`);
    } catch (e) {
      toast.error(e);
      void qc.invalidateQueries({ queryKey: qk.servers });
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={t('duplicate.title')}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            {t(busy ? 'common.close' : 'common.cancel')}
          </Button>
          <Button variant="primary" disabled={!name.trim()} loading={busy} onClick={() => void submit()} icon={<CopyPlus className="h-4 w-4" />}>
            {t('duplicate.action')}
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        <p className="text-sm text-muted">{t(serverGame(server) === 'steam' ? 'duplicate.bodySteam' : 'duplicate.body')}</p>
        <Field label={t('server.name')}>
          <input className="input" value={name} maxLength={64} disabled={busy} onChange={(e) => setName(e.target.value)} />
        </Field>
        <p className="hint">{t('duplicate.notCopied')}</p>
        {busy && <p role="status" className="text-sm text-muted">{t('duplicate.copying')}</p>}
      </div>
    </Modal>
  );
}
