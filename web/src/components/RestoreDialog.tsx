import { useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ArchiveRestore } from 'lucide-react';
import { restoreApi, type RestorePreview } from '@/api';
import { useT, type TKey } from '@/i18n';
import { formatBytes, formatDate } from '@/lib/format';
import { useGameDefs } from '@/lib/gameDefs';
import { qk } from '@/lib/queries';
import { toast } from '@/stores/toast';
import { Button, ErrorState, Field, Loading, Meter, Modal } from './ui';

type Phase = 'choose' | 'uploading' | 'restoring';

/** Creates a server from a complete backup: a stored one (`source`), or a file the user has. */
export function RestoreDialog({ source, onClose }: { source?: { serverId: string; backupId: string }; onClose: () => void }) {
  const t = useT();
  const navigate = useNavigate();
  const qc = useQueryClient();
  const [phase, setPhase] = useState<Phase>('choose');
  const [file, setFile] = useState<File | null>(null);
  const [sent, setSent] = useState(0);
  const [uploaded, setUploaded] = useState<RestorePreview | null>(null);
  const uploadId = useRef('');
  const abort = useRef<AbortController | null>(null);
  const keep = useRef(false);
  const closed = useRef(false);

  // A closed dialog leaves nothing behind on the server, unless a restore is using it.
  useEffect(() => {
    closed.current = false;
    return () => {
      closed.current = true;
      abort.current?.abort();
      if (uploadId.current && !keep.current) void restoreApi.discardUpload(uploadId.current).catch(() => undefined);
    };
  }, []);

  const stored = useQuery({
    queryKey: ['restorePreview', source?.backupId],
    queryFn: () => restoreApi.previewBackup(source!.serverId, source!.backupId),
    enabled: !!source,
  });
  const preview = source ? stored.data : uploaded;

  const upload = async () => {
    if (!file) return;
    setPhase('uploading');
    setSent(0);
    uploadId.current = randomId();
    const ctl = (abort.current = new AbortController());
    try {
      await restoreApi.upload(uploadId.current, file, setSent, ctl.signal);
      const p = await restoreApi.previewUpload(uploadId.current);
      if (!closed.current) setUploaded(p);
    } catch (e) {
      if (!ctl.signal.aborted) toast.error(e);
    } finally {
      if (!closed.current) setPhase('choose');
    }
  };

  const restore = async (opts: { name: string; memoryMb: number; cpu: number }) => {
    setPhase('restoring');
    keep.current = true;
    try {
      const { server, job } = source ? await restoreApi.fromBackup(source.serverId, source.backupId, opts) : await restoreApi.fromUpload(uploadId.current, opts);
      void qc.invalidateQueries({ queryKey: qk.servers });
      try {
        await restoreApi.wait(job.id);
      } catch (e) {
        // The uploaded file is gone with the failed restore.
        uploadId.current = '';
        if (!closed.current) setUploaded(null);
        throw e;
      }
      toast.success(t('restoreNew.done'));
      if (!closed.current) {
        onClose();
        navigate(`/servers/${server.id}`);
      }
    } catch (e) {
      keep.current = false;
      toast.error(e);
      if (!closed.current) setPhase('choose');
    } finally {
      void qc.invalidateQueries({ queryKey: qk.servers });
      void qc.invalidateQueries({ queryKey: qk.quota });
    }
  };

  if (preview) return <Options preview={preview} busy={phase === 'restoring'} onClose={onClose} onRestore={(o) => void restore(o)} />;
  return (
    <Modal
      open
      onClose={onClose}
      title={t('restoreNew.title')}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            {t('common.cancel')}
          </Button>
          {!source && (
            <Button variant="primary" disabled={!file} loading={phase === 'uploading'} onClick={() => void upload()} icon={<ArchiveRestore className="h-4 w-4" />}>
              {t('restoreNew.upload')}
            </Button>
          )}
        </>
      }
    >
      {source ? (
        stored.error ? <ErrorState error={stored.error} onRetry={() => void stored.refetch()} /> : <Loading />
      ) : (
        <div className="space-y-4">
          <p className="text-sm text-muted">{t('restoreNew.body')}</p>
          <Field label={t('restoreNew.file')} hint=".tar.gz">
            <input
              type="file"
              accept=".gz,.tgz,application/gzip"
              disabled={phase === 'uploading'}
              className="input file:mr-3 file:rounded-[2px] file:border-0 file:bg-raised file:px-2 file:py-1 file:text-ink"
              onChange={(e) => setFile(e.target.files?.[0] ?? null)}
            />
          </Field>
          {phase === 'uploading' && file && (
            <div role="status">
              <p className="mb-1.5 text-sm text-muted">{t('restoreNew.uploading', { sent: formatBytes(sent), size: formatBytes(file.size) })}</p>
              <Meter value={sent} max={file.size} />
            </div>
          )}
        </div>
      )}
    </Modal>
  );
}

function Options({ preview: p, busy, onClose, onRestore }: { preview: RestorePreview; busy: boolean; onClose: () => void; onRestore: (o: { name: string; memoryMb: number; cpu: number }) => void }) {
  const t = useT();
  const games = useGameDefs(!!p.gameId);
  const [name, setName] = useState(p.name);
  const [memoryMb, setMemoryMb] = useState(p.memoryMb);
  const [cpu, setCpu] = useState(p.cpu);
  const what = p.gameId ? (games.data?.find((g) => g.id === p.gameId)?.name ?? p.gameId) : `${t(`type.${p.type}` as TKey)} ${p.mcVersion}`;
  const extras = [
    p.schedules > 0 && t('restoreNew.schedules', { n: p.schedules }),
    p.webhooks > 0 && t('restoreNew.webhooks', { n: p.webhooks }),
    p.bluemap && t('restoreNew.bluemap'),
  ].filter(Boolean);
  const valid = !!name.trim() && memoryMb >= 512 && cpu >= 0.1;
  return (
    <Modal
      open
      onClose={onClose}
      title={t('restoreNew.title')}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            {t(busy ? 'common.close' : 'common.cancel')}
          </Button>
          <Button variant="primary" disabled={!valid} loading={busy} onClick={() => onRestore({ name: name.trim(), memoryMb, cpu })} icon={<ArchiveRestore className="h-4 w-4" />}>
            {t('restoreNew.action')}
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        <p className="text-sm">{t('restoreNew.found', { what, date: formatDate(p.createdAt) })}</p>
        <p className="text-sm text-muted">
          {t('restoreNew.includes')} {extras.length ? t('restoreNew.also', { list: extras.join(', ') }) : ''}
        </p>
        {p.gameId && !p.includesGame && <p className="text-sm text-muted">{t('restoreNew.noGame')}</p>}
        <Field label={t('server.name')}>
          <input className="input" value={name} maxLength={64} disabled={busy} onChange={(e) => setName(e.target.value)} />
        </Field>
        <div className="grid grid-cols-2 gap-3">
          <Field label={`${t('server.memory')} (MB)`}>
            <input className="input" type="number" min={512} step={256} value={memoryMb} disabled={busy} onChange={(e) => setMemoryMb(Number(e.target.value))} />
          </Field>
          <Field label={t('quota.cpu')}>
            <input className="input" type="number" min={0.1} step={0.5} value={cpu} disabled={busy} onChange={(e) => setCpu(Number(e.target.value))} />
          </Field>
        </div>
        <p className="hint">{t('restoreNew.notes')}</p>
        {busy && (
          <p role="status" className="text-sm text-muted">
            {t('restoreNew.working')}
          </p>
        )}
      </div>
    </Modal>
  );
}

/** crypto.randomUUID only exists on https and localhost; the panel is often opened over plain http on the LAN. */
function randomId(): string {
  const b = crypto.getRandomValues(new Uint8Array(16));
  b[6] = (b[6]! & 0x0f) | 0x40;
  b[8] = (b[8]! & 0x3f) | 0x80;
  const h = [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}
