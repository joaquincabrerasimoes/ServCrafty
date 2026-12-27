import { usePublicConfig } from '@/components/CopyAddress';
import { useEffect, useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useQueryClient } from '@tanstack/react-query';
import { ArrowRightLeft, ArrowUpCircle, CopyPlus, HardDriveDownload, Plus, Save, Trash2, X } from 'lucide-react';
import { ApiError, serversApi, toIssues } from '@/api';
import { useT, type TKey } from '@/i18n';
import { canManage, canOperate, isFull } from '@/lib/access';
import { serverCaps } from '@/lib/games';
import { qk } from '@/lib/queries';
import { toast } from '@/stores/toast';
import { canMigrate, ChangeServerDialog } from '@/components/ChangeServerDialog';
import { DuplicateDialog } from '@/components/DuplicateDialog';
import { confirm } from '@/components/feedback';
import { Button, Field, IconButton, Section, Toggle } from '@/components/ui';
import { WorldFormatField } from '../create/WorldFormatField';
import { LanAnnounceField } from '../create/LanAnnounceField';
import { TerrariaConfigFields } from '../create/TerrariaConfigStep';
import { toTerrariaPatch, trFromConfig, validateTr, type TrForm } from '../create/terrariaForm';
import { TerrariaWorlds, useTerrariaWorlds } from './TerrariaWorlds';
import { cleanVariables, diffSteamVars, isGenerated, steamFromVars, validateSteam, type SteamErrors, type SteamForm } from '../create/steamForm';
import { CustomVariableField, SteamVariablesForm } from '../create/SteamVariablesForm';
import { L4d2MapPicker } from '@/components/L4d2MapPicker';
import { hasPlatformChoice, isL4d2, platformOf, usesOwnFiles } from '@/lib/gameDefs';
import type { SteamPlatform } from '@/api/types';
import { Note } from '../create/TerrariaConfigStep';
import { SteamPorts } from './SteamPorts';
import { ServerIconCard } from './ServerIconCard';
import { useServerCtx } from './ServerLayout';

/** Starts the form afresh when the server became another type (or world format) while the page was open. */
export default function ServerSettings() {
  const { server } = useServerCtx();
  return <SettingsForm key={`${server.type}:${server.soulshale?.worldFormat ?? ''}`} />;
}

function SettingsForm() {
  const t = useT();
  const [dialog, setDialog] = useState<'update' | 'migrate' | 'duplicate' | null>(null);
  const { installType } = usePublicConfig();
  const navigate = useNavigate();
  const qc = useQueryClient();
  const { server, def } = useServerCtx();
  const [form, setForm] = useState({
    name: server.name,
    memoryMb: server.memoryMb,
    cpu: server.cpu,
    diskMb: server.diskMb ?? '',
    port: server.port,
    javaArgs: server.javaArgs ?? '',
    autoRestart: server.autoRestart ?? false,
    autoStart: server.autoStart ?? false,
    lanAnnounce: server.lanAnnounce ?? false,
    worldFormat: server.soulshale?.worldFormat ?? 'soulshale',
  });
  const [env, setEnv] = useState<Array<[string, string]>>(Object.entries(server.env ?? {}));
  const [saving, setSaving] = useState(false);
  const set = <K extends keyof typeof form>(k: K, v: (typeof form)[K]) => setForm({ ...form, [k]: v });
  const caps = serverCaps(server);
  const [tr, setTr] = useState<TrForm>(() => trFromConfig(server.terraria));
  const setTrField = <K extends keyof TrForm>(k: K, v: TrForm[K]) => setTr((f) => ({ ...f, [k]: v }));
  const worlds = useTerrariaWorlds(server.id, caps.hasTerrariaConfig);
  // World creation values only matter until the world file exists.
  const worldLocked = !!worlds.data?.length || !!server.terraria?.worldFile;
  const trErrors = useMemo(() => {
    if (!caps.hasTerrariaConfig) return {};
    const e = validateTr(tr, server.type, t);
    if (worldLocked) {
      delete e.worldName;
      delete e.seed;
    }
    return e;
  }, [caps.hasTerrariaConfig, tr, server.type, t, worldLocked]);
  // SteamCMD games: the variables form is generated from the definition once it has loaded.
  const steam = caps.hasSteamConfig;
  const steamVars = useMemo(() => cleanVariables(def?.variables), [def]);
  const steamInitial = useMemo(() => steamFromVars(steamVars, server.steam?.vars), [steamVars, server.steam?.vars]);
  const [steamVals, setSteamVals] = useState<SteamForm | null>(null);
  useEffect(() => {
    if (def && steamVals === null) setSteamVals(steamFromVars(cleanVariables(def.variables), server.steam?.vars));
  }, [def, steamVals, server.steam?.vars]);
  const [updateOnStart, setUpdateOnStart] = useState(server.steam?.updateOnStart ?? true);
  const savedPlatform = platformOf(def, server.steam?.platform);
  const [platform, setPlatform] = useState<SteamPlatform | null>(null);
  const chosenPlatform = platform ?? savedPlatform;
  const [steamApiErrors, setSteamApiErrors] = useState<SteamErrors>({});
  // Secrets the API blanked for this user (below manager): shown as "hidden", never overwritten with ''.
  const hiddenSecrets = useMemo(
    () => new Set(canManage(server.access) ? [] : steamVars.filter((v) => (v.type === 'password' || isGenerated(v)) && !server.steam?.vars?.[v.key]).map((v) => v.key)),
    [server.access, steamVars, server.steam?.vars],
  );
  const steamErrors = useMemo(() => {
    if (!steam || !steamVals) return {};
    const skip = new Set([...hiddenSecrets].filter((k) => steamVals[k] === ''));
    return { ...steamApiErrors, ...validateSteam(steamVars, steamVals, t, skip) };
  }, [steam, steamVals, steamVars, hiddenSecrets, steamApiErrors, t]);
  const minMemoryMb = steam ? Math.max(512, def?.resources?.memoryMinMb ?? caps.minMemoryMb) : caps.minMemoryMb;
  const checkMemory = caps.hasTerrariaConfig || steam;
  const memoryInvalid = !Number.isFinite(form.memoryMb) || form.memoryMb < minMemoryMb;
  const invalid = Object.keys(trErrors).length > 0 || Object.keys(steamErrors).length > 0 || (checkMemory && memoryInvalid);

  const regenerate = async (key: string) => {
    const v = steamVars.find((x) => x.key === key);
    const ok = await confirm({
      title: t('steam.generateNewTitle', { name: v?.label || key }),
      body: t('steam.generateNewBody'),
      confirmLabel: t('steam.generateNew'),
    });
    if (!ok) return;
    try {
      const r = await serversApi.steamRegenerate(server.id, key);
      if (typeof r?.value === 'string') setSteamVals((f) => ({ ...(f ?? {}), [key]: r.value }));
      await qc.invalidateQueries({ queryKey: qk.server(server.id) });
      toast.success(t('steam.generateNewDone', { name: v?.label || key }));
    } catch (e) {
      toast.error(e);
    }
  };

  const updateGameFiles = async () => {
    const running = server.status !== 'stopped' && server.status !== 'crashed';
    const ok = await confirm({
      title: t('steam.updateNowTitle'),
      body: running ? t('steam.updateNowBodyRunning') : t('steam.updateNowBodyStopped'),
      confirmLabel: t('steam.updateNow'),
    });
    if (!ok) return;
    try {
      await serversApi.steamUpdate(server.id);
      toast.success(running ? t('steam.updateNowDoneRunning') : t('steam.updateNowDoneStopped'));
      void qc.invalidateQueries({ queryKey: qk.server(server.id) });
    } catch (e) {
      toast.error(e);
    }
  };

  const save = async () => {
    if (invalid) return;
    setSaving(true);
    setSteamApiErrors({});
    const steamPatch = steam
      ? (() => {
          const vars = steamVals ? diffSteamVars(steamVars, steamVals, steamInitial, hiddenSecrets) : {};
          return {
            ...(Object.keys(vars).length ? { vars } : {}),
            updateOnStart,
            ...(hasPlatformChoice(def) && chosenPlatform !== savedPlatform ? { platform: chosenPlatform } : {}),
          };
        })()
      : undefined;
    try {
      await serversApi.update(server.id, {
        name: form.name.trim(),
        memoryMb: Number(form.memoryMb),
        cpu: Number(form.cpu),
        diskMb: form.diskMb === '' ? null : Number(form.diskMb),
        ...(steam ? {} : { port: Number(form.port) }),
        ...(caps.hasWorldFormat ? { soulshale: { worldFormat: form.worldFormat } } : {}),
        ...(caps.hasJavaArgs ? { javaArgs: form.javaArgs.trim() || null } : {}),
        autoRestart: form.autoRestart,
        autoStart: form.autoStart,
        ...(caps.hasJava && server.type !== 'BEDROCK' ? { lanAnnounce: form.lanAnnounce } : {}),
        ...(caps.hasTerrariaConfig ? { terraria: toTerrariaPatch(tr, server.type, worldLocked) } : {}),
        ...(steamPatch ? { steam: steamPatch } : {}),
        env: Object.fromEntries(env.filter(([k]) => k.trim()).map(([k, v]) => [k.trim(), v])),
      });
      await qc.invalidateQueries({ queryKey: qk.server(server.id) });
      void qc.invalidateQueries({ queryKey: qk.servers });
      toast.success(server.status === 'running' ? t('settings.savedRestart') : t('settings.saved'));
    } catch (e) {
      if (e instanceof ApiError && e.code === 'invalid_steam_config') {
        const errs: SteamErrors = {};
        for (const i of toIssues(e.details)) {
          const key = i.path.replace(/^(steam\.)?vars\./, '').split('.')[0] ?? '';
          if (key && steamVars.some((v) => v.key === key)) errs[key] = i.message;
        }
        setSteamApiErrors(errs);
      }
      toast.error(e);
    } finally {
      setSaving(false);
    }
  };

  const remove = async () => {
    const ok = await confirm({
      title: t('settings.deleteTitle'),
      body: t('settings.deleteBody'),
      danger: true,
      typeToConfirm: server.name,
      confirmLabel: t('settings.deleteAction'),
    });
    if (!ok) return;
    try {
      await serversApi.remove(server.id);
      await qc.invalidateQueries({ queryKey: qk.servers });
      toast.success(t('settings.deleted'));
      navigate('/');
    } catch (e) {
      toast.error(e);
    }
  };

  return (
    <div className="space-y-4">
      <div className="grid items-start gap-4 xl:grid-cols-2">
      <div className="min-w-0 space-y-4">
      <Section title={t('change.sectionTitle')} description={t(caps.hasJava ? 'change.sectionBody' : 'change.sectionBodyOther')}>
        <div className="flex flex-wrap items-center gap-2">
          {caps.hasJava && (
            <p className="mr-auto">
              <span className="font-medium">{t(`type.${server.type}` as TKey)}</span>{' '}
              <span className="font-mono text-sm text-muted">
                {server.modpack?.versionName ?? (server.mcVersion === 'LATEST' ? t('wizard.latest') : server.mcVersion)}
                {server.loaderVersion ? ` · ${server.loaderVersion}` : ''}
              </span>
            </p>
          )}
          {caps.hasJava && (
            <Button variant="primary" onClick={() => setDialog('update')} icon={<ArrowUpCircle className="h-4 w-4" />}>
              {t('change.update')}
            </Button>
          )}
          {caps.hasJava && canMigrate(server.type) && (
            <Button onClick={() => setDialog('migrate')} icon={<ArrowRightLeft className="h-4 w-4" />}>
              {t('change.migrate')}
            </Button>
          )}
          <Button onClick={() => setDialog('duplicate')} icon={<CopyPlus className="h-4 w-4" />}>
            {t('duplicate.action')}
          </Button>
        </div>
      </Section>
      {(dialog === 'update' || dialog === 'migrate') && <ChangeServerDialog server={server} mode={dialog} onClose={() => setDialog(null)} />}
      <DuplicateDialog server={server} open={dialog === 'duplicate'} onClose={() => setDialog(null)} />
      <Section title={t('settings.general')}>
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label={t('server.name')} className="sm:col-span-2">
            <input className="input" value={form.name} onChange={(e) => set('name', e.target.value)} />
          </Field>
          <Field
            label={t('server.memory') + ' (MB)'}
            error={checkMemory && memoryInvalid ? t('settings.memoryMin', { min: minMemoryMb }) : null}
          >
            <input
              className="input"
              type="number"
              min={steam ? minMemoryMb : 512}
              step={256}
              value={form.memoryMb}
              aria-invalid={checkMemory && memoryInvalid}
              onChange={(e) => set('memoryMb', Number(e.target.value))}
            />
          </Field>
          <Field label={t('server.cpu')}>
            <input className="input" type="number" min={0.5} step={0.5} value={form.cpu} onChange={(e) => set('cpu', Number(e.target.value))} />
          </Field>
          <Field label={t('server.disk') + ' (MB)'} hint={t('wizard.optional')}>
            <input className="input" type="number" min={0} step={1024} value={form.diskMb} onChange={(e) => set('diskMb', e.target.value === '' ? '' : Number(e.target.value))} />
          </Field>
          {!steam && (
            <Field label={t('server.port')}>
              <input className="input" type="number" min={1} max={65535} value={form.port} onChange={(e) => set('port', Number(e.target.value))} />
            </Field>
          )}
          {caps.hasWorldFormat && (
            <div className="sm:col-span-2">
              <WorldFormatField value={form.worldFormat} onChange={(v) => set('worldFormat', v)} saved={server.soulshale?.worldFormat ?? 'soulshale'} />
            </div>
          )}
          {caps.hasJavaArgs && (
            <Field label={t('server.javaArgs')} className="sm:col-span-2" hint={t('settings.javaArgsHint')}>
              <input className="input font-mono text-[13px]" value={form.javaArgs} onChange={(e) => set('javaArgs', e.target.value)} placeholder="-XX:+UseG1GC" />
            </Field>
          )}
          <div className="sm:col-span-2">
            <Toggle checked={form.autoRestart} onChange={(v) => set('autoRestart', v)} label={t('server.autoRestart')} />
          </div>
          <div className="sm:col-span-2">
            <Toggle checked={form.autoStart} onChange={(v) => set('autoStart', v)} label={t('server.autoStart', { host: installType === 'lxc' ? 'LXC' : 'Docker' })} />
            <p className="hint mt-1">{t('server.autoStartHint')}</p>
          </div>
          {caps.hasJava && (
            <div className="sm:col-span-2">
              <LanAnnounceField checked={form.lanAnnounce} onChange={(v) => set('lanAnnounce', v)} bedrock={server.type === 'BEDROCK'} />
            </div>
          )}
        </div>
      </Section>

      </div>
      <div className="min-w-0 space-y-4">
      {caps.hasJava && server.type !== 'BEDROCK' && <ServerIconCard />}

      {caps.hasTerrariaConfig && (
        <section aria-labelledby="tr-settings" className="space-y-3">
          <div>
            <h2 id="tr-settings" className="text-base font-semibold">
              {t('tr.settingsTitle')}
            </h2>
            <p className="mt-0.5 text-sm text-muted">{t('tr.settingsBody')}</p>
          </div>
          <TerrariaConfigFields
            form={tr}
            set={setTrField}
            errors={trErrors}
            type={server.type}
            worldLocked={worldLocked}
            worldLockedHint={t('tr.worldExists')}
          />
          <TerrariaWorlds server={server} worlds={worlds} />
        </section>
      )}

      {steam && (
        <section aria-labelledby="steam-settings" className="space-y-3">
          <div>
            <h2 id="steam-settings" className="text-base font-semibold">
              {def?.name ?? server.steam?.gameId ?? t('game.steam')}
            </h2>
            <p className="mt-0.5 text-sm text-muted">{t('steam.settingsBody')}</p>
          </div>
          {!def ? (
            <Note>{t('steam.defMissing', { id: server.steam?.gameId ?? '' })}</Note>
          ) : steamVals ? (
            <SteamVariablesForm
              variables={steamVars}
              values={steamVals}
              onChange={(k, v) => {
                setSteamVals((f) => ({ ...(f ?? {}), [k]: v }));
                setSteamApiErrors((e) => {
                  if (!(k in e)) return e;
                  const n = { ...e };
                  delete n[k];
                  return n;
                });
              }}
              errors={steamErrors}
              hiddenSecrets={hiddenSecrets}
              mode="edit"
              onRegenerate={canManage(server.access) ? (k) => void regenerate(k) : undefined}
              renderField={
                isL4d2(def)
                  ? (v, f) =>
                      v.key === 'map' ? (
                        <CustomVariableField v={v} error={f.error}>
                          <L4d2MapPicker
                            serverId={server.id}
                            value={typeof f.value === 'string' ? f.value : ''}
                            onChange={f.onChange}
                            mode={typeof f.values.gameMode === 'string' ? f.values.gameMode : undefined}
                            disabled={f.disabled}
                            invalid={!!f.error}
                          />
                        </CustomVariableField>
                      ) : undefined
                  : undefined
              }
              footer={
                <div className="space-y-4">
                  {hasPlatformChoice(def) && (
                    <Field label={t('steam.platform')} hint={t(chosenPlatform === 'windows' ? 'steam.platformHintWindows' : 'steam.platformHintLinux')}>
                      <select
                        className="input"
                        value={chosenPlatform}
                        disabled={!canManage(server.access)}
                        onChange={(e) => setPlatform(e.target.value as SteamPlatform)}
                      >
                        <option value="linux">{t('steam.platformLinux')}</option>
                        <option value="windows">{t('steam.platformWindows')}</option>
                      </select>
                      {chosenPlatform !== savedPlatform && <p className="hint text-warn">{t('steam.platformChangeNote')}</p>}
                    </Field>
                  )}
                  {!usesOwnFiles(def) && (
                    <>
                      <div>
                        <Toggle checked={updateOnStart} onChange={setUpdateOnStart} label={t('steam.updateOnStart')} />
                        <p className="hint">{t('steam.updateOnStartHint')}</p>
                      </div>
                      {canOperate(server.access) && (
                        <div className="flex flex-wrap items-center justify-between gap-3 border-t border-line pt-4">
                          <p className="max-w-md text-sm text-muted">
                            {server.steam?.validateNext ? t('steam.validatePending') : t('steam.updateNowHint')}
                          </p>
                          <Button onClick={() => void updateGameFiles()} icon={<HardDriveDownload className="h-4 w-4" />}>
                            {t('steam.updateNow')}
                          </Button>
                        </div>
                      )}
                    </>
                  )}
                </div>
              }
            />
          ) : null}
          <Section title={t('steam.portsTitle')} description={t('steam.portsBody')}>
            <SteamPorts server={server} def={def} />
          </Section>
        </section>
      )}

      <Section title={t('settings.env')} description={steam ? t('settings.envBodySteam') : caps.hasTerrariaConfig ? t('settings.envBodyTr') : t('settings.envBody')}>
        <div className="space-y-2">
          {env.map(([k, v], i) => (
            <div key={i} className="flex gap-2">
              <input className="input w-2/5 font-mono text-[13px]" placeholder="KEY" value={k} onChange={(e) => setEnv(env.map((row, j) => (j === i ? [e.target.value.toUpperCase(), row[1]] : row)))} />
              <input className="input flex-1 font-mono text-[13px]" placeholder="value" value={v} onChange={(e) => setEnv(env.map((row, j) => (j === i ? [row[0], e.target.value] : row)))} />
              <IconButton label={t('common.remove')} className="h-10 w-10" onClick={() => setEnv(env.filter((_, j) => j !== i))}>
                <X className="h-4 w-4" />
              </IconButton>
            </div>
          ))}
          <Button size="sm" variant="ghost" onClick={() => setEnv([...env, ['', '']])} icon={<Plus className="h-4 w-4" />}>
            {t('settings.addVar')}
          </Button>
        </div>
      </Section>

      </div>
      </div>

      <div className="flex justify-end">
        <Button variant="primary" loading={saving} disabled={invalid} onClick={() => void save()} icon={<Save className="h-4 w-4" />}>
          {t('common.saveChanges')}
        </Button>
      </div>

      {isFull(server.access) && (
        <section className="rounded-md border border-danger/40 p-4 sm:p-5">
          <h2 className="text-base font-semibold text-danger">{t('settings.danger')}</h2>
          <div className="mt-2 flex flex-wrap items-center justify-between gap-3">
            <p className="max-w-lg text-sm text-muted">{t('settings.deleteBody')}</p>
            <Button variant="danger" onClick={() => void remove()} icon={<Trash2 className="h-4 w-4" />}>
              {t('settings.deleteAction')}
            </Button>
          </div>
        </section>
      )}
    </div>
  );
}
