import { useCallback, useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowUpCircle } from 'lucide-react';
import { serversApi } from '@/api';
import type { CatalogVersion, ChangeBody, ChangePlan, ContentAction, Server, ServerType, WorldFormat } from '@/api/types';
import { useT, type TKey } from '@/i18n';
import { qk } from '@/lib/queries';
import { waitForJob } from '@/lib/serverJob';
import { toast } from '@/stores/toast';
import { hasLoader, LoaderPicker, ModpackVersions, VersionPicker } from '@/pages/create/VersionPickers';
import { WorldFormatField } from '@/pages/create/WorldFormatField';
import { Button, ErrorState, Field, Modal, Spinner, Toggle, WarnBanner } from './ui';

const TARGETS: ServerType[] = ['SOULSHALE', 'PAPER', 'PURPUR', 'FOLIA', 'SPIGOT', 'BUKKIT', 'FABRIC', 'QUILT', 'FORGE', 'NEOFORGE', 'VANILLA'];
const isPack = (t: ServerType) => t === 'CURSEFORGE' || t === 'MODRINTH';
/** What needs attention comes first. */
const ACTIONS: ContentAction[] = ['disable', 'left', 'unknown', 'unconfirmed', 'update', 'install', 'keep'];

/** Whether a server can be moved to another type (modpacks can be left, but not entered). */
export const canMigrate = (type: ServerType) => type !== 'BEDROCK';

function Preview({ plan }: { plan: ChangePlan }) {
  const t = useT();
  return (
    <div className="space-y-3">
      {plan.blockers.map((b) => (
        <div key={b.code} role="alert" className="rounded-md border border-danger/30 bg-danger/5 px-4 py-3 text-sm text-danger">
          {b.message}
        </div>
      ))}
      {plan.warnings.length > 0 && (
        <WarnBanner title={t('change.attention')}>
          <ul className="list-disc space-y-1 pl-4">
            {plan.warnings.map((w) => (
              <li key={w}>{t(`change.warn.${w}`, { version: plan.worldVersion ?? '' })}</li>
            ))}
          </ul>
        </WarnBanner>
      )}
      {plan.outdatedPacks.length > 0 && (
        <WarnBanner title={t('change.packsTitle', { n: plan.outdatedPacks.length })}>
          {t('change.packsBody')} {plan.outdatedPacks.join(', ')}
        </WarnBanner>
      )}
      {ACTIONS.map((a) => {
        const items = plan.content.filter((c) => c.action === a);
        if (!items.length) return null;
        return (
          <details key={a} open={a === 'disable' || a === 'left'} className="rounded-md border border-line px-4 py-2 text-sm">
            <summary className="cursor-pointer font-medium">{t(`change.content.${a}` as TKey, { n: items.length })}</summary>
            <ul className="mt-2 max-h-48 space-y-1 overflow-y-auto text-muted">
              {items.map((c) => (
                <li key={c.file} className="flex flex-wrap justify-between gap-x-3">
                  <span className="min-w-0 break-words text-ink">{c.name}</span>
                  <span className="font-mono text-xs">
                    {c.currentVersion ?? ''}
                    {c.targetVersion && c.targetVersion !== c.currentVersion ? ` → ${c.targetVersion}` : ''}
                  </span>
                </li>
              ))}
            </ul>
          </details>
        );
      })}
    </div>
  );
}

/** Update a server to another version, or migrate it to another type. */
export function ChangeServerDialog({ server, mode, onClose }: { server: Server; mode: 'update' | 'migrate'; onClose: () => void }) {
  const t = useT();
  const navigate = useNavigate();
  const qc = useQueryClient();
  const migrate = mode === 'migrate';
  const pack = isPack(server.type) && !migrate;
  const targets = TARGETS.filter((x) => x !== server.type);
  const [type, setType] = useState<ServerType>(migrate ? targets[0]! : server.type);
  const [mcVersion, setMcVersion] = useState(migrate ? 'LATEST' : server.mcVersion);
  const [all, setAll] = useState(!migrate && !/^(LATEST|\d+(\.\d+)+)$/.test(server.mcVersion));
  const [loader, setLoader] = useState('');
  const [packVersion, setPackVersion] = useState<CatalogVersion | null>(null);
  const [format, setFormat] = useState<WorldFormat>('soulshale');
  const [onCopy, setOnCopy] = useState(migrate);
  const [copyName, setCopyName] = useState(() => `${server.name} (${migrate ? t(`type.${targets[0]!}` as TKey) : t('change.copySuffix')})`.slice(0, 64));
  const [backup, setBackup] = useState(true);
  const [redownload, setRedownload] = useState(false);
  const [busy, setBusy] = useState(false);

  const pickVersion = useCallback((v: string) => {
    setMcVersion(v);
    setLoader('');
  }, []);

  const mp = server.modpack;
  const packFromCatalog = pack && !!mp?.projectId && (mp.source === 'modrinth' || mp.source === 'curseforge');
  const body = useMemo<ChangeBody>(
    () => ({
      ...(migrate ? { type } : {}),
      ...(pack ? (packVersion ? { modpackVersionId: packVersion.id } : {}) : { mcVersion: mcVersion.trim() || 'LATEST', loaderVersion: loader || null }),
      ...(migrate && type === 'SOULSHALE' ? { soulshale: { worldFormat: format } } : {}),
      // A copy is its own backup.
      backup: backup && !onCopy,
      redownload,
    }),
    [migrate, type, pack, packVersion, mcVersion, loader, format, backup, onCopy, redownload],
  );
  const preview = useQuery({
    queryKey: qk.serverSub(server.id, 'change-preview', body),
    queryFn: () => serversApi.previewChange(server.id, body),
    enabled: !busy,
    retry: false,
    staleTime: 60_000,
    refetchOnWindowFocus: false,
  });
  // Working on a copy, "no backup" is not worth a warning.
  const plan = preview.data && onCopy ? { ...preview.data, warnings: preview.data.warnings.filter((w) => w !== 'no_backup') } : preview.data;

  const submit = async () => {
    setBusy(true);
    try {
      let id = server.id;
      if (onCopy) {
        id = (await serversApi.clone(server.id, copyName.trim())).id;
        await waitForJob(server.id);
      }
      await serversApi.change(id, body);
      await qc.invalidateQueries({ queryKey: qk.servers });
      onClose();
      // Packs for the old version are next: their tab opens with them selected at the new one.
      navigate(`/servers/${id}${plan?.outdatedPacks.length ? '/vanilla-tweaks' : ''}`);
    } catch (e) {
      toast.error(e);
      void qc.invalidateQueries({ queryKey: qk.servers });
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      open
      wide
      onClose={onClose}
      title={t(migrate ? 'change.migrateTitle' : 'change.updateTitle')}
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={busy}>
            {t('common.cancel')}
          </Button>
          <Button
            variant="primary"
            loading={busy}
            disabled={!plan || preview.isFetching || plan.blockers.length > 0 || (onCopy && !copyName.trim())}
            onClick={() => void submit()}
            icon={<ArrowUpCircle className="h-4 w-4" />}
          >
            {t(migrate ? 'change.migrateAction' : 'change.updateAction')}
          </Button>
        </>
      }
    >
      <fieldset disabled={busy} className="space-y-4">
        <p className="text-sm text-muted">{t(migrate ? 'change.migrateBody' : 'change.updateBody')}</p>
        <div className="grid gap-4 sm:grid-cols-2">
          {migrate && (
            <Field label={t('change.targetType')} className="sm:col-span-2">
              <select
                className="input"
                value={type}
                onChange={(e) => {
                  const next = e.target.value as ServerType;
                  setType(next);
                  setCopyName(`${server.name} (${t(`type.${next}` as TKey)})`.slice(0, 64));
                  pickVersion('LATEST');
                }}
              >
                {targets.map((x) => (
                  <option key={x} value={x}>
                    {t(`type.${x}` as TKey)}
                  </option>
                ))}
              </select>
            </Field>
          )}
          {packFromCatalog && mp && <ModpackVersions project={{ source: mp.source as 'modrinth' | 'curseforge', id: String(mp.projectId) }} value={packVersion} onChange={setPackVersion} />}
          {pack && !packFromCatalog && <p className="text-sm text-muted sm:col-span-2">{t('change.packFile')}</p>}
          {!pack && type === 'BEDROCK' && (
            <Field label={t('server.mcVersion')} hint={t('change.bedrockHint')}>
              <input className="input font-mono" value={mcVersion} maxLength={64} onChange={(e) => setMcVersion(e.target.value)} />
            </Field>
          )}
          {!pack && type !== 'BEDROCK' && <VersionPicker type={type} value={mcVersion} onChange={pickVersion} all={all} onAll={setAll} />}
          {!pack && hasLoader(type) && <LoaderPicker type={type} mcVersion={mcVersion} value={loader} onChange={setLoader} />}
          {migrate && type === 'SOULSHALE' && (
            <div className="sm:col-span-2">
              <WorldFormatField value={format} onChange={setFormat} />
            </div>
          )}
        </div>
        <div className="space-y-3">
          <div>
            <Toggle checked={onCopy} onChange={setOnCopy} label={t('change.onCopy')} />
            <p className="hint mt-1">{t('change.onCopyHint')}</p>
          </div>
          {onCopy ? (
            <Field label={t('change.copyName')}>
              <input className="input" value={copyName} maxLength={64} onChange={(e) => setCopyName(e.target.value)} />
            </Field>
          ) : (
            <Toggle checked={backup} onChange={setBackup} label={t('change.backup')} />
          )}
          {!migrate && type !== 'SOULSHALE' && type !== 'BEDROCK' && (
            <div>
              <Toggle checked={redownload} onChange={setRedownload} label={t('change.redownload')} />
              <p className="hint mt-1">{t('change.redownloadHint')}</p>
            </div>
          )}
        </div>
        {busy ? (
          <p role="status" className="flex items-center gap-2 text-sm text-muted">
            <Spinner /> {t(onCopy ? 'duplicate.copying' : 'common.loading')}
          </p>
        ) : preview.isFetching ? (
          <p role="status" className="flex items-center gap-2 text-sm text-muted">
            <Spinner /> {t('change.checking')}
          </p>
        ) : preview.error ? (
          <ErrorState error={preview.error} onRetry={() => void preview.refetch()} />
        ) : plan ? (
          <Preview plan={plan} />
        ) : null}
      </fieldset>
    </Modal>
  );
}
