import { useEffect, useMemo } from 'react';
import { useQuery } from '@tanstack/react-query';
import { catalogApi } from '@/api';
import type { CatalogProject, CatalogVersion, ServerType } from '@/api/types';
import { Combobox, type ComboOption } from '@/components/Combobox';
import { ErrorState, Field, Spinner } from '@/components/ui';
import { useT, type TKey } from '@/i18n';
import { formatDate } from '@/lib/format';

export const hasLoader = (t: ServerType) => ['FABRIC', 'QUILT', 'FORGE', 'NEOFORGE', 'SOULSHALE'].includes(t);
export const loaderLabel = (t: ServerType): TKey => (t === 'SOULSHALE' ? 'soulshale.build' : 'server.loaderVersion');

/** Server types whose version list changes with the "snapshots and other versions" switch. */
const HAS_SNAPSHOTS: ServerType[] = ['VANILLA', 'PAPER', 'FOLIA', 'FABRIC', 'QUILT'];

export function VersionPicker({
  type,
  value,
  onChange,
  all,
  onAll,
}: {
  type: ServerType;
  value: string;
  onChange: (v: string) => void;
  all: boolean;
  onAll: (v: boolean) => void;
}) {
  const t = useT();
  const withAll = all && HAS_SNAPSHOTS.includes(type);
  const { data, isLoading, error, refetch } = useQuery({
    queryKey: ['mc-versions', type, withAll],
    queryFn: () => catalogApi.minecraftVersions(type, withAll),
    staleTime: 10 * 60_000,
  });
  // A version kept from another server type may not exist for this one; the <select> would show
  // "Latest" while the old version is still what gets sent, so fall back to Latest for real.
  useEffect(() => {
    if (data && value !== 'LATEST' && !data.includes(value)) onChange('LATEST');
  }, [data, value, onChange]);
  if (isLoading) return <Spinner />;
  if (error) return <ErrorState error={error} onRetry={() => void refetch()} />;
  return (
    <Field label={t('server.mcVersion')} hint={withAll ? t('wizard.otherVersionsHint') : undefined}>
      <select className="input" value={value} onChange={(e) => onChange(e.target.value)}>
        <option value="LATEST">{t('wizard.latest')}</option>
        {data?.map((v) => (
          <option key={v} value={v}>
            {v}
          </option>
        ))}
      </select>
      {HAS_SNAPSHOTS.includes(type) && (
        <label className="mt-2 flex items-center gap-2 text-sm">
          <input type="checkbox" className="h-4 w-4 accent-[rgb(var(--accent))]" checked={all} onChange={(e) => onAll(e.target.checked)} />
          {t('wizard.otherVersions')}
        </label>
      )}
    </Field>
  );
}

export function LoaderPicker({ type, mcVersion, value, onChange }: { type: ServerType; mcVersion: string; value: string; onChange: (v: string) => void }) {
  const t = useT();
  // "Latest" Minecraft means the newest entry of the same cached list the version picker shows.
  const mcList = useQuery({ queryKey: ['mc-versions', type], queryFn: () => catalogApi.minecraftVersions(type), staleTime: 10 * 60_000 });
  const resolvedMc = mcVersion === 'LATEST' ? mcList.data?.[0] : mcVersion;
  const { data, isFetching, error } = useQuery({
    queryKey: ['loader-versions', type, resolvedMc],
    queryFn: () => catalogApi.loaderVersions(type, resolvedMc as string),
    enabled: !!resolvedMc,
    staleTime: 10 * 60_000,
  });
  const options = useMemo<ComboOption[]>(() => {
    const list = data ?? [];
    return list.map((v, i) => ({
      value: v,
      // Forge lists [recommended, latest] (one entry when there is no recommended build or both are the same);
      // every other loader is newest-first.
      badge:
        type === 'FORGE' && list.length === 2
          ? i === 0
            ? t('wizard.badgeRecommended')
            : t('wizard.badgeNewest')
          : i === 0
            ? t('wizard.badgeNewest')
            : undefined,
    }));
  }, [data, type, t]);
  return (
    <Field
      label={t(loaderLabel(type))}
      hint={!error && data && !data.length && !isFetching ? t('wizard.loaderNone') : t(type === 'SOULSHALE' ? 'soulshale.buildHint' : 'wizard.loaderHint')}
    >
      <Combobox options={options} value={value} onChange={onChange} emptyLabel={t('wizard.latest')} ariaLabel={t(loaderLabel(type))} loading={isFetching || mcList.isFetching} allowCustom />
    </Field>
  );
}

export function ModpackVersions({ project, value, onChange }: { project: Pick<CatalogProject, 'source' | 'id'>; value: CatalogVersion | null; onChange: (v: CatalogVersion) => void }) {
  const t = useT();
  const { data, isLoading, error, refetch } = useQuery({
    queryKey: ['catalog-versions', project.source, project.id],
    queryFn: () => catalogApi.versions(project.source, project.id),
    staleTime: 5 * 60_000,
  });
  if (isLoading) return <Spinner />;
  if (error) return <ErrorState error={error} onRetry={() => void refetch()} />;
  if (!data?.length) return <p className="text-sm text-muted">{t('wizard.noVersions')}</p>;
  return (
    <Field label={t('wizard.packVersion')}>
      <select
        className="input"
        value={value?.id ?? ''}
        onChange={(e) => {
          const v = data.find((x) => x.id === e.target.value);
          if (v) onChange(v);
        }}
      >
        <option value="" disabled>
          {t('wizard.chooseVersion')}
        </option>
        {data.map((v) => (
          <option key={v.id} value={v.id}>
            {v.name}
            {v.mcVersions?.length ? ` · MC ${v.mcVersions.filter((x) => /^\d/.test(x)).slice(0, 2).join(', ')}` : ''}
            {v.date ? ` · ${formatDate(v.date)}` : ''}
          </option>
        ))}
      </select>
    </Field>
  );
}
