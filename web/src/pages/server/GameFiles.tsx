import { useEffect, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { CheckCircle2, FolderOpen, X } from 'lucide-react';
import { gameFilesApi } from '@/api';
import { useT } from '@/i18n';
import { formatBytes } from '@/lib/format';
import { qk } from '@/lib/queries';
import { toast } from '@/stores/toast';
import { Button, ErrorState, Loading, Meter, Section, WarnBanner } from '@/components/ui';
import { useServerCtx } from './ServerLayout';

interface Upload {
  name: string;
  done: number;
  total: number;
}

/** Call of Duty 2 and 4: the files of the user's own copy of the game, picked as a folder and sent in pieces. */
export default function GameFiles() {
  const t = useT();
  const qc = useQueryClient();
  const { server, live } = useServerCtx();
  const input = useRef<HTMLInputElement>(null);
  const abort = useRef<AbortController | null>(null);
  const [upload, setUpload] = useState<Upload | null>(null);
  const [copying, setCopying] = useState(false);
  const key = qk.serverSub(server.id, 'game-files');
  const q = useQuery({ queryKey: key, queryFn: () => gameFilesApi.files(server.id) });
  const status = live.status ?? server.status;
  const stopped = status === 'stopped' || status === 'crashed';
  const uploading = !!upload;

  useEffect(() => () => abort.current?.abort(), []);
  // Leaving the page would end the upload.
  useEffect(() => {
    if (!uploading) return;
    const warn = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [uploading]);

  if (q.isLoading) return <Loading />;
  if (q.error || !q.data) return <ErrorState error={q.error} onRetry={() => void q.refetch()} />;
  const data = q.data;
  const { game } = data;

  const send = async (list: File[]) => {
    const wanted = data.patterns.map((p) => new RegExp(p.match));
    const picked = new Map(
      list.flatMap((f) => {
        const rel = (f.webkitRelativePath || f.name).toLowerCase();
        // The match without the folder in front of it is the path on the server.
        const m = wanted.map((re) => re.exec(rel)?.[0]).find(Boolean);
        return m ? [[m.replace(/^\//, ''), f] as const] : [];
      }),
    );
    if (!picked.size) {
      toast.error(t('gameFiles.nothingFound', { name: game.name }));
      return;
    }
    // Files that are already there are not sent again, so a stopped upload goes on where it was.
    // With everything there, the user wants to replace the files.
    const have = new Map(data.ready ? [] : data.files.map((f) => [f.path, f.size]));
    const todo = [...picked].filter(([path, f]) => have.get(path) !== f.size);
    const total = todo.reduce((n, [, f]) => n + f.size, 0);
    const ctl = new AbortController();
    abort.current = ctl;
    let sent = 0;
    try {
      for (const [path, f] of todo) {
        setUpload({ name: path, done: sent, total });
        await gameFilesApi.upload(server.id, path, f, (n) => setUpload({ name: path, done: sent + n, total }), ctl.signal);
        sent += f.size;
      }
      const now = await gameFilesApi.files(server.id);
      if (now.ready) toast.success(t('gameFiles.uploaded'));
      else toast.error(t('gameFiles.stillMissing', { n: now.missing.length }));
    } catch (e) {
      if (!ctl.signal.aborted) toast.error(e);
    } finally {
      setUpload(null);
      void qc.invalidateQueries({ queryKey: key });
    }
  };

  const copyFrom = async (from: string) => {
    setCopying(true);
    try {
      await gameFilesApi.copyFrom(server.id, from);
      toast.success(t('gameFiles.uploaded'));
      await qc.invalidateQueries({ queryKey: key });
    } catch (e) {
      toast.error(e);
    } finally {
      setCopying(false);
    }
  };

  const pct = upload && upload.total ? Math.floor((upload.done / upload.total) * 100) : 0;
  const size = data.files.reduce((n, f) => n + f.size, 0);

  return (
    <div className="space-y-4">
      <Section title={t('tab.gameFiles')} description={t('gameFiles.intro', { name: game.name, version: game.version })}>
        <div className="space-y-4">
          {data.ready ? (
            <p className="flex items-center gap-2 text-sm">
              <CheckCircle2 className="h-5 w-5 shrink-0 text-accent" aria-hidden="true" />
              {t('gameFiles.ready', { n: data.files.length, size: formatBytes(size), language: data.language ?? '' })}
            </p>
          ) : (
            <WarnBanner title={t('gameFiles.missingTitle')}>{t(data.files.length ? 'gameFiles.missingSome' : 'gameFiles.missingAll')}</WarnBanner>
          )}

          {!data.ready && (
            <ol className="list-decimal space-y-1 pl-5 text-sm text-muted">
              <li>{t('gameFiles.step1', { name: game.name })}</li>
              <li>{t('gameFiles.step2')}</li>
              <li>{t('gameFiles.step3')}</li>
            </ol>
          )}

          {upload ? (
            <div className="space-y-2" aria-live="polite">
              <p className="flex flex-wrap justify-between gap-2 text-sm">
                <span className="font-mono">{upload.name}</span>
                <span className="text-muted">
                  {formatBytes(upload.done)} / {formatBytes(upload.total)} · {pct}%
                </span>
              </p>
              <Meter value={pct} max={100} />
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="text-sm text-muted">{t('gameFiles.keepOpen')}</p>
                <Button size="sm" icon={<X className="h-4 w-4" />} onClick={() => abort.current?.abort()}>
                  {t('common.cancel')}
                </Button>
              </div>
            </div>
          ) : (
            <div className="flex flex-wrap items-center gap-3">
              <Button variant={data.ready ? 'secondary' : 'primary'} disabled={!stopped || copying} onClick={() => input.current?.click()} icon={<FolderOpen className="h-4 w-4" />}>
                {t(data.ready ? 'gameFiles.replace' : 'gameFiles.choose')}
              </Button>
              {data.sources.map((s) => (
                <Button key={s.id} disabled={!stopped} loading={copying} onClick={() => void copyFrom(s.id)}>
                  {t('gameFiles.useFrom', { name: s.name })}
                </Button>
              ))}
              {!stopped && <p className="text-sm text-warn">{t('gameFiles.stopFirst')}</p>}
            </div>
          )}
          <input
            ref={input}
            type="file"
            multiple
            hidden
            aria-label={t('gameFiles.choose')}
            // Picks a folder; React has no prop for it.
            {...{ webkitdirectory: '' }}
            onChange={(e) => {
              const files = [...(e.target.files ?? [])];
              e.target.value = '';
              if (files.length) void send(files);
            }}
          />

          {!data.ready && data.files.length > 0 && !upload && (
            <details className="text-sm">
              <summary className="cursor-pointer text-muted">{t('gameFiles.showMissing', { n: data.missing.length })}</summary>
              <ul className="mt-2 space-y-0.5 font-mono text-xs">
                {data.missing.map((m) => (
                  <li key={m}>{m}</li>
                ))}
              </ul>
            </details>
          )}
        </div>
      </Section>

      {data.maps.length > 0 && (
        <Section title={t('gameFiles.maps', { n: data.maps.length })} description={t('gameFiles.mapsBody')}>
          <ul className="flex flex-wrap gap-2 font-mono text-xs">
            {data.maps.map((m) => (
              <li key={m} className="rounded-block border border-line px-2 py-1">
                {m}
              </li>
            ))}
          </ul>
        </Section>
      )}

      <Section title={t('gameFiles.ownTitle')}>
        <ul className="list-disc space-y-1 pl-5 text-sm text-muted">
          <li>{t('gameFiles.ownMods', { dir: game.dir })}</li>
          <li>{t(game.folders.includes('usermaps') ? 'gameFiles.ownMaps' : 'gameFiles.ownMapsInMod', { dir: game.dir })}</li>
          <li>{t('gameFiles.ownCfg', { dir: game.dir })}</li>
        </ul>
      </Section>
    </div>
  );
}
