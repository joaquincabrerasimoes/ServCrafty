import type { WorldFormat } from '@/api/types';
import { Field } from '@/components/ui';
import { useT } from '@/i18n';

/** World storage format of a Soulshale server. `saved` is the current format of an existing server. */
export function WorldFormatField({ value, onChange, saved }: { value: WorldFormat; onChange: (v: WorldFormat) => void; saved?: WorldFormat }) {
  const t = useT();
  return (
    <Field label={t('soulshale.worldFormat')} hint={t(value === 'anvil' ? 'soulshale.hintAnvil' : 'soulshale.hintOwn')}>
      <select className="input" value={value} onChange={(e) => onChange(e.target.value as WorldFormat)}>
        <option value="soulshale">{t('soulshale.formatOwn')}</option>
        <option value="anvil">{t('soulshale.formatAnvil')}</option>
      </select>
      {saved && saved !== value && <p className="hint text-warn">{t('soulshale.convertNote')}</p>}
    </Field>
  );
}
