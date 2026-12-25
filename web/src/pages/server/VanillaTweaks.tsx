import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { keepPreviousData, useQuery, useQueryClient } from '@tanstack/react-query';
import clsx from 'clsx';
import { ChevronDown, Download, ExternalLink, Package, Play, Trash2, Upload, X } from 'lucide-react';
import { vanillaTweaksApi, type VtInstalled, type VtResult, type VtType } from '@/api';
import { useT, type TKey } from '@/i18n';
import { qk } from '@/lib/queries';
import { useServerJob } from '@/lib/serverJob';
import { toast } from '@/stores/toast';
import { confirm } from '@/components/feedback';
import { Badge, Button, ErrorState, IconButton, Loading, Modal, Section, WarnBanner } from '@/components/ui';
import { useServerCtx } from './ServerLayout';

const SITE = 'https://vanillatweaks.net';
const TYPES: VtType[] = ['resourcepacks', 'datapacks', 'craftingtweaks'];
/** Their site hands out a resource pack with the textures these datapacks use. */
const WRENCH = ['redstone rotation wrench', 'terracotta rotation wrench'];

/** Packs of a type that are on the server, in the order they were picked. */
function installedIds(d: VtInstalled, type: VtType): string[] {
  if (type === 'datapacks') return d.datapacks.flatMap((x) => (x.pack ? [x.pack.id] : []));
  // Their file lists the pack that wins first; the last one picked wins.
  return [...((type === 'craftingtweaks' ? d.craftingTweaks : d.resourcePack)?.packs ?? [])].reverse();
}

/** Box to drop a file on, or to click to choose one. `anywhere`: files dropped next to it count too. */
function DropBox({ onFile, busy, big, accept, anywhere, children }: { onFile: (f: File) => void; busy?: boolean; big?: boolean; accept: string; anywhere?: boolean; children: ReactNode }) {
  const input = useRef<HTMLInputElement>(null);
  const [over, setOver] = useState(false);
  const handler = useRef(onFile);
  handler.current = onFile;
  useEffect(() => {
    if (!anywhere) return;
    const move = (e: DragEvent) => {
      e.preventDefault();
      setOver(true);
    };
    const leave = (e: DragEvent) => {
      if (!e.relatedTarget) setOver(false);
    };
    const drop = (e: DragEvent) => {
      e.preventDefault();
      setOver(false);
      const f = e.dataTransfer?.files[0];
      if (f) handler.current(f);
    };
    window.addEventListener('dragover', move);
    window.addEventListener('dragleave', leave);
    window.addEventListener('drop', drop);
    return () => {
      window.removeEventListener('dragover', move);
      window.removeEventListener('dragleave', leave);
      window.removeEventListener('drop', drop);
    };
  }, [anywhere]);
  return (
    <button
      type="button"
      disabled={busy}
      onClick={() => input.current?.click()}
      onDragOver={(e) => {
        e.preventDefault();
        setOver(true);
      }}
      onDragLeave={() => setOver(false)}
      onDrop={(e) => {
        e.preventDefault();
        if (anywhere) return; // the window handles it
        setOver(false);
        const f = e.dataTransfer.files[0];
        if (f) onFile(f);
      }}
      className={clsx(
        'flex w-full flex-col items-center justify-center gap-2 rounded-md border-2 border-dashed px-4 text-center text-sm transition-colors disabled:opacity-60',
        big ? 'min-h-[14rem] py-10' : 'py-5',
        over ? 'border-accent bg-accent/10' : 'border-line text-muted hover:border-accent hover:text-ink',
      )}
    >
      <Upload className={big ? 'h-8 w-8' : 'h-5 w-5'} aria-hidden="true" />
      {children}
      <input
        ref={input}
        type="file"
        accept={accept}
        hidden
        onClick={(e) => e.stopPropagation()}
        onChange={(e) => {
          const f = e.target.files?.[0];
          e.target.value = '';
          if (f) onFile(f);
        }}
      />
    </button>
  );
}

/** Their download button: the big half goes through the ad page, the small one opens the direct download. */
function DownloadButton({ disabled, busy, onAd, onDirect }: { disabled: boolean; busy: boolean; onAd: () => void; onDirect: () => void }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent) => !box.current?.contains(e.target as Node) && setOpen(false);
    const esc = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(false);
    document.addEventListener('mousedown', close);
    document.addEventListener('keydown', esc);
    return () => {
      document.removeEventListener('mousedown', close);
      document.removeEventListener('keydown', esc);
    };
  }, [open]);
  return (
    <div ref={box} className="relative flex">
      <Button variant="primary" className="flex-1 rounded-r-none" disabled={disabled} loading={busy} onClick={onAd} title={t('vt.adHint')} icon={<Download className="h-4 w-4" />}>
        {t('common.download')}
      </Button>
      <Button variant="primary" className="rounded-l-none border-l border-l-black/20 !px-2.5" disabled={disabled || busy} onClick={() => setOpen((o) => !o)} aria-label={t('vt.moreDownloads')} aria-expanded={open}>
        <ChevronDown className="h-4 w-4" />
      </Button>
      {open && (
        <div className="absolute right-0 top-full z-20 mt-1 rounded-md border border-line bg-surface p-1 shadow-lg">
          <button
            type="button"
            className="whitespace-nowrap rounded-block px-3 py-2 text-sm hover:bg-raised"
            onClick={() => {
              setOpen(false);
              onDirect();
            }}
          >
            {t('vt.direct')}
          </button>
        </div>
      )}
    </div>
  );
}

interface Waiting {
  type: VtType;
  version: string;
  remove: string[];
  /** Null while their site puts the zip together. */
  adUrl: string | null;
}

export default function VanillaTweaks() {
  const t = useT();
  const qc = useQueryClient();
  const { server } = useServerCtx();
  const [type, setType] = useState<VtType>('datapacks');
  const [pickedVersion, setPickedVersion] = useState<string | null>(null);
  /** Selections the user changed; the others follow what is installed. */
  const [edited, setEdited] = useState<Partial<Record<VtType, string[]>>>({});
  const [search, setSearch] = useState('');
  const [busy, setBusy] = useState(false);
  const [waiting, setWaiting] = useState<Waiting | null>(null);
  const [progress, setProgress] = useState<number | null>(null);
  const [loaded, setLoaded] = useState<File | null>(null);
  const changing = useServerJob(server.id)?.state === 'running';

  const key = qk.serverSub(server.id, 'vanilla-tweaks');
  const installed = useQuery({ queryKey: key, queryFn: () => vanillaTweaksApi.installed(server.id) });
  const versions = useQuery({ queryKey: ['vanilla-tweaks', 'versions'], queryFn: vanillaTweaksApi.versions, staleTime: 3600_000 });
  const version = pickedVersion ?? installed.data?.version ?? null;
  const cats = useQuery({
    queryKey: ['vanilla-tweaks', type, version],
    queryFn: () => vanillaTweaksApi.categories(type, version!),
    enabled: !!version,
    staleTime: 3600_000,
    retry: false,
    placeholderData: keepPreviousData,
  });

  const byId = useMemo(() => new Map((cats.data ?? []).flatMap((c) => c.packs.map((p) => [p.id, p] as const))), [cats.data]);
  const current = useMemo(() => (installed.data ? installedIds(installed.data, type) : []), [installed.data, type]);
  const selection = edited[type] ?? current;
  const ready = !!cats.data && !cats.isPlaceholderData;
  const available = ready ? selection.filter((id) => byId.has(id)) : [];
  const gone = ready ? selection.filter((id) => !byId.has(id)) : [];
  const removed = type === 'datapacks' ? current.filter((id) => !selection.includes(id)) : [];
  const has = new Set(selection);
  const clash = (id: string) => (byId.get(id)?.incompatible ?? []).filter((x) => has.has(x));

  if (installed.isLoading) return <Loading />;
  if (installed.error || !installed.data) return <ErrorState error={installed.error} onRetry={() => void installed.refetch()} />;
  const data = installed.data;

  const outdated =
    type === 'datapacks'
      ? data.datapacks.flatMap((d) => (d.pack && version && d.pack.mc !== version ? [d.pack.id] : []))
      : (() => {
          const one = type === 'craftingtweaks' ? data.craftingTweaks : data.resourcePack;
          return one?.mc && version && one.mc !== version ? one.packs : [];
        })();
  const newer =
    type === 'datapacks' && ready
      ? data.datapacks.flatMap((d) => (d.pack && d.pack.mc === version && byId.get(d.pack.id)?.version && byId.get(d.pack.id)!.version !== d.pack.version ? [d.pack.id] : []))
      : [];

  const setSelection = (ids: string[]) => setEdited((e) => ({ ...e, [type]: ids }));
  const toggle = (id: string) => {
    if (has.has(id)) {
      // Packs that need this one go with it.
      setSelection(selection.filter((x) => x !== id && !byId.get(x)?.requires.includes(id)));
      return;
    }
    const add = [id];
    for (const a of add) for (const r of byId.get(a)?.requires ?? []) if (!add.includes(r) && !has.has(r) && byId.has(r)) add.push(r);
    setSelection([...selection, ...add]);
  };

  // The last one picked goes first: it wins where packs overlap.
  const body = () => ({ type, version: version!, packs: [...available].reverse() });

  const finish = async (r: VtResult) => {
    setWaiting(null);
    setLoaded(null);
    setEdited((e) => ({ ...e, [r.type]: undefined }));
    await qc.invalidateQueries({ queryKey: key });
    toast.success(t('vt.installed', { n: r.installed.length }) + (r.restartRequired ? ` ${t('vt.restart')}` : ''));
  };

  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    try {
      await fn();
    } catch (e) {
      toast.error(e);
    } finally {
      setBusy(false);
      setProgress(null);
    }
  };

  const viaAd = () => {
    // Opened now, during the click: browsers block tabs that open later.
    const tab = window.open('', '_blank');
    if (tab) tab.opener = null;
    setWaiting({ type, version: version!, remove: removed, adUrl: null });
    void run(async () => {
      try {
        const { adUrl } = await vanillaTweaksApi.link(body());
        if (tab) tab.location.href = adUrl;
        setWaiting((w) => w && { ...w, adUrl });
      } catch (e) {
        tab?.close();
        setWaiting(null);
        throw e;
      }
    });
  };

  const direct = () => run(async () => finish(await vanillaTweaksApi.install(server.id, { ...body(), remove: removed })));

  const upload = (file: File, w: Waiting | null) =>
    run(async () => finish(await vanillaTweaksApi.upload(server.id, file, { expect: w ? { type: w.type, version: w.version } : undefined, remove: w?.remove, onProgress: setProgress })));

  /** A pack to edit: select what it holds, at the version shown. */
  const load = (file: File) =>
    run(async () => {
      const r = await vanillaTweaksApi.inspect(server.id, file);
      setType(r.type);
      setEdited((e) => ({ ...e, [r.type]: r.type === 'datapacks' ? r.packs : [...r.packs].reverse() }));
      setLoaded(/\.zip$/i.test(file.name) ? file : null);
      toast.info(t('vt.loaded', { n: r.packs.length, version: r.version ?? '?' }));
    });

  const remove = async (what: VtType, name: string, file?: string) => {
    if (!(await confirm({ title: t('mods.removeTitle', { name }), danger: true, confirmLabel: t('common.delete') }))) return;
    await run(async () => {
      await vanillaTweaksApi.remove(server.id, what, file);
      await qc.invalidateQueries({ queryKey: key });
    });
  };

  const q = search.trim().toLowerCase();
  const shown = (cats.data ?? [])
    .map((c) => ({ ...c, packs: q ? c.packs.filter((p) => `${p.name} ${p.description}`.toLowerCase().includes(q)) : c.packs }))
    .filter((c) => c.packs.length);

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="text-sm text-muted">
          {t('vt.intro')}{' '}
          <a className="text-accent hover:underline" href={SITE} target="_blank" rel="noreferrer">
            vanillatweaks.net
          </a>
          {' · '}
          <a className="text-accent hover:underline" href="https://patreon.com/vanillatweaks" target="_blank" rel="noreferrer">
            {t('vt.support')}
          </a>
        </p>
        <label className="flex items-center gap-2 text-sm">
          {t('server.mcVersion')}
          <select className="input !w-auto" value={version ?? ''} onChange={(e) => setPickedVersion(e.target.value)}>
            {[...new Set([...(version ? [version] : []), ...(versions.data ?? [])])].map((v) => (
              <option key={v} value={v}>
                {v}
              </option>
            ))}
          </select>
        </label>
      </div>

      <div className="flex flex-wrap gap-2" role="tablist">
        {TYPES.map((x) => (
          <Button key={x} size="sm" role="tab" aria-selected={type === x} variant={type === x ? 'primary' : 'secondary'} onClick={() => setType(x)}>
            {t(`vt.type.${x}` as TKey)}
          </Button>
        ))}
      </div>

      {(outdated.length > 0 || newer.length > 0) && (
        <WarnBanner title={outdated.length ? t('vt.outdatedTitle', { n: outdated.length, version: version ?? '' }) : t('vt.newerTitle', { n: newer.length })}>
          {t(outdated.length && type !== 'resourcepacks' ? 'vt.outdatedBody' : 'vt.newerBody')}
        </WarnBanner>
      )}
      {changing && <WarnBanner title={t('vt.busy')} />}

      <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_20rem]">
        <Section title={t(`vt.type.${type}` as TKey)} description={t(`vt.about.${type}` as TKey)}>
          <input className="input mb-4" type="search" value={search} placeholder={t('vt.search')} aria-label={t('vt.search')} onChange={(e) => setSearch(e.target.value)} />
          {cats.error ? (
            <ErrorState error={cats.error} onRetry={() => void cats.refetch()} />
          ) : !ready ? (
            <Loading />
          ) : !shown.length ? (
            <p className="py-6 text-center text-sm text-muted">{t('vt.noResults')}</p>
          ) : (
            <div className="space-y-2">
              {shown.map((c, i) => (
                <details key={`${type}:${c.id}:${!!q}`} open={!!q || i === 0} className="rounded-md border border-line">
                  <summary className="cursor-pointer px-4 py-2.5 text-sm font-medium">
                    {c.name}{' '}
                    <span className="text-muted">
                      {c.packs.filter((p) => has.has(p.id)).length}/{c.packs.length}
                    </span>
                  </summary>
                  <ul className="grid gap-2 border-t border-line p-3 sm:grid-cols-[repeat(auto-fill,minmax(17rem,1fr))]">
                    {c.packs.map((p) => {
                      const on = has.has(p.id);
                      const conflicts = on ? clash(p.id) : [];
                      return (
                        <li key={p.id} className={clsx('flex gap-1 rounded-md border', conflicts.length ? 'border-warn/60 bg-warn/5' : on ? 'border-accent bg-accent/10' : 'border-line')}>
                          <button type="button" aria-pressed={on} onClick={() => toggle(p.id)} className="min-w-0 flex-1 px-3 py-2 text-left hover:bg-raised">
                            <span className="flex flex-wrap items-center gap-2 text-sm font-medium">
                              {p.name}
                              {p.version && <span className="font-mono text-xs font-normal text-muted">{p.version}</span>}
                              {current.includes(p.id) && <Badge tone={outdated.includes(p.id) || newer.includes(p.id) ? 'warn' : 'ok'}>{t(outdated.includes(p.id) || newer.includes(p.id) ? 'vt.updateBadge' : 'vt.installedBadge')}</Badge>}
                            </span>
                            {p.description && <span className="mt-0.5 block text-xs text-muted">{p.description}</span>}
                            {conflicts.length > 0 && <span className="mt-1 block text-xs text-warn">{t('vt.conflict', { list: conflicts.map((x) => byId.get(x)?.name ?? x).join(', ') })}</span>}
                          </button>
                          {p.video && (
                            <a href={p.video} target="_blank" rel="noreferrer" aria-label={t('vt.video')} title={t('vt.video')} className="flex w-9 shrink-0 items-center justify-center text-muted hover:text-ink">
                              <Play className="h-4 w-4" />
                            </a>
                          )}
                        </li>
                      );
                    })}
                  </ul>
                </details>
              ))}
            </div>
          )}
        </Section>

        <div className="space-y-4 lg:sticky lg:top-4 lg:self-start">
          <Section
            title={t('vt.selected', { n: available.length })}
            actions={edited[type] ? <Button size="sm" variant="ghost" onClick={() => setEdited((e) => ({ ...e, [type]: undefined }))}>{t('vt.reset')}</Button> : undefined}
          >
            <div className="space-y-4">
              {selection.length === 0 ? (
                <p className="text-sm text-muted">{t('vt.pick')}</p>
              ) : (
                <ul className="max-h-72 space-y-1 overflow-y-auto text-sm">
                  {selection.map((id) => (
                    <li key={id} className="flex items-center justify-between gap-2">
                      <span className={clsx('min-w-0 truncate', gone.includes(id) && 'text-muted line-through')}>{byId.get(id)?.name ?? id}</span>
                      <IconButton label={t('vt.unpick', { name: byId.get(id)?.name ?? id })} onClick={() => toggle(id)}>
                        <X className="h-3.5 w-3.5" />
                      </IconButton>
                    </li>
                  ))}
                </ul>
              )}
              {gone.length > 0 && <p className="text-xs text-warn">{t('vt.gone', { version: version ?? '', list: gone.join(', ') })}</p>}
              {removed.length > 0 && <p className="text-xs text-muted">{t('vt.willRemove', { list: removed.join(', ') })}</p>}
              {type === 'datapacks' && available.some((id) => WRENCH.includes(id)) && (
                <a className="flex items-center gap-1 text-xs text-accent hover:underline" href={`${SITE}/assets/resources/optionalrp/${version}/WrenchRP.zip`} target="_blank" rel="noreferrer">
                  <ExternalLink className="h-3 w-3" /> {t('vt.wrench')}
                </a>
              )}
              <DownloadButton disabled={!available.length || changing} busy={busy} onAd={viaAd} onDirect={() => void direct()} />
              <p className="hint">{t('vt.adNote')}</p>
              {loaded && (
                <Button className="w-full" disabled={busy || changing} onClick={() => void upload(loaded, null)} icon={<Package className="h-4 w-4" />}>
                  {t('vt.installAsIs')}
                </Button>
              )}
              <DropBox accept=".zip,.txt" busy={busy} onFile={(f) => void load(f)}>
                <span>{t('vt.dropEdit')}</span>
              </DropBox>
            </div>
          </Section>

          <Section title={t('vt.onServer')}>
            <ul className="space-y-2 text-sm">
              {type === 'datapacks' &&
                data.datapacks.map((d) => (
                  <Row key={d.file} name={d.pack?.id ?? d.file} detail={d.pack ? `v${d.pack.version} · MC ${d.pack.mc}` : t('vt.otherPack')} warn={!!d.pack && outdated.includes(d.pack.id)} onRemove={() => void remove('datapacks', d.pack?.id ?? d.file, d.file)} />
                ))}
              {type === 'craftingtweaks' && data.craftingTweaks && (
                <Row name={data.craftingTweaks.file} detail={t('vt.packCount', { n: data.craftingTweaks.packs.length, version: data.craftingTweaks.mc ?? '?' })} warn={outdated.length > 0} onRemove={() => void remove('craftingtweaks', data.craftingTweaks!.file)} />
              )}
              {type === 'resourcepacks' && data.resourcePack && (
                <Row name={data.resourcePack.fileName} detail={t('vt.packCount', { n: data.resourcePack.packs.length, version: data.resourcePack.mc ?? '?' })} warn={outdated.length > 0} onRemove={() => void remove('resourcepacks', data.resourcePack!.fileName)} />
              )}
            </ul>
            {(type === 'datapacks' ? !data.datapacks.length : type === 'craftingtweaks' ? !data.craftingTweaks : !data.resourcePack) && <p className="text-sm text-muted">{t('mods.none')}</p>}
            {type === 'resourcepacks' && data.resourcePack && (
              <p className={clsx('mt-3 break-words text-xs', data.resourcePack.active ? 'text-muted' : 'text-warn')}>
                {t(data.resourcePack.active ? 'vt.rpActive' : 'vt.rpInactive')} <span className="font-mono">{data.resourcePack.url}</span>
              </p>
            )}
          </Section>
        </div>
      </div>

      <Modal
        open={!!waiting}
        onClose={() => setWaiting(null)}
        title={t('vt.waitTitle')}
        footer={
          <Button variant="ghost" onClick={() => setWaiting(null)}>
            {t('common.cancel')}
          </Button>
        }
      >
        {waiting && (
          <div className="space-y-4">
            <ol className="list-decimal space-y-1 pl-5 text-sm text-muted">
              <li>{t('vt.step1')}</li>
              <li>{t('vt.step2')}</li>
            </ol>
            <DropBox big anywhere accept=".zip" busy={busy} onFile={(f) => void upload(f, waiting)}>
              <span className="text-base font-medium text-ink">{progress !== null ? t('vt.uploading', { n: Math.round(progress * 100) }) : waiting.adUrl ? t('vt.dropInstall') : t('vt.preparing')}</span>
            </DropBox>
            {waiting.adUrl && (
              <a className="inline-flex items-center gap-1 text-sm text-accent hover:underline" href={waiting.adUrl} target="_blank" rel="noreferrer">
                <ExternalLink className="h-3.5 w-3.5" /> {t('vt.openAgain')}
              </a>
            )}
          </div>
        )}
      </Modal>
    </div>
  );
}

function Row({ name, detail, warn, onRemove }: { name: string; detail: string; warn: boolean; onRemove: () => void }) {
  const t = useT();
  return (
    <li className="flex items-center gap-2">
      <div className="min-w-0 flex-1">
        <div className="truncate" title={name}>
          {name}
        </div>
        <div className={clsx('text-xs', warn ? 'text-warn' : 'text-muted')}>{detail}</div>
      </div>
      <IconButton label={t('common.delete')} className="hover:text-danger" onClick={onRemove}>
        <Trash2 className="h-4 w-4" />
      </IconButton>
    </li>
  );
}
