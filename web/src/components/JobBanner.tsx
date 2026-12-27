import { useState } from 'react';
import { CheckCircle2, X, XCircle } from 'lucide-react';
import { useT } from '@/i18n';
import { useServerJob } from '@/lib/serverJob';
import { IconButton, Spinner } from './ui';

const DISMISSED = 'scf.dismissedJob';

const FAILED = { duplicate: 'job.duplicateFailed', change: 'job.changeFailed', backup: 'job.backupFailed', restore: 'job.restoreFailed' } as const;

/** Progress and outcome of the background work on a server, above its tabs. */
export function JobBanner({ serverId }: { serverId: string }) {
  const t = useT();
  const job = useServerJob(serverId);
  const [dismissed, setDismissed] = useState(() => sessionStorage.getItem(DISMISSED));
  if (!job || job.id === dismissed || (job.state === 'done' && job.kind !== 'change' && !job.notes.length)) return null;
  const running = job.state === 'running';
  const failed = job.state === 'failed';
  return (
    <div role="status" className={`mb-5 flex gap-3 rounded-md border px-4 py-3 text-sm ${failed ? 'border-danger/30 bg-danger/5' : 'border-line bg-surface'}`}>
      {running ? <Spinner className="mt-0.5 h-4 w-4 shrink-0" /> : failed ? <XCircle className="mt-0.5 h-4 w-4 shrink-0 text-danger" aria-hidden="true" /> : <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-ok" aria-hidden="true" />}
      <div className="min-w-0 flex-1">
        <p className="font-medium">
          {running ? (job.step ? t(`job.step.${job.step}`) : t('common.loading')) : t(failed ? FAILED[job.kind] : job.kind === 'restore' ? 'restoreNew.done' : 'job.changeDone')}
        </p>
        {job.error && <p className="mt-0.5 break-words text-muted">{job.error}</p>}
        {job.notes.length > 0 && (
          <ul className="mt-1 max-h-40 list-disc overflow-y-auto pl-4 text-muted">
            {job.notes.map((n, i) => (
              <li key={i} className="break-words">{n}</li>
            ))}
          </ul>
        )}
      </div>
      {!running && (
        <IconButton
          label={t('common.close')}
          onClick={() => {
            sessionStorage.setItem(DISMISSED, job.id);
            setDismissed(job.id);
          }}
        >
          <X className="h-4 w-4" />
        </IconButton>
      )}
    </div>
  );
}
