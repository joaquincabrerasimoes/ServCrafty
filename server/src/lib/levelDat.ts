import fsp from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import zlib from 'node:zlib';
import { parseProperties } from './properties.js';

const gunzip = promisify(zlib.gunzip);

type Nbt = number | bigint | string | Nbt[] | { [k: string]: Nbt };

/** Minimal reader of (uncompressed) Java NBT: enough for level.dat. Long arrays are skipped, not returned. */
export function parseNbt(buf: Buffer): { [k: string]: Nbt } {
  let i = 0;
  const str = () => {
    const n = buf.readUInt16BE(i);
    const s = buf.toString('utf8', i + 2, i + 2 + n);
    i += 2 + n;
    return s;
  };
  const adv = <T>(v: T, n: number): T => {
    i += n;
    return v;
  };
  const value = (type: number, depth: number): Nbt => {
    if (depth > 512) throw new Error('NBT nested too deeply');
    switch (type) {
      case 1:
        return adv(buf.readInt8(i), 1);
      case 2:
        return adv(buf.readInt16BE(i), 2);
      case 3:
        return adv(buf.readInt32BE(i), 4);
      case 4:
        return adv(buf.readBigInt64BE(i), 8);
      case 5:
        return adv(buf.readFloatBE(i), 4);
      case 6:
        return adv(buf.readDoubleBE(i), 8);
      case 7:
      case 11:
      case 12: {
        const n = buf.readInt32BE(i);
        if (n < 0) throw new Error('Invalid NBT');
        i += 4 + n * (type === 7 ? 1 : type === 11 ? 4 : 8);
        return [];
      }
      case 8:
        return str();
      case 9: {
        const t = buf.readUInt8(i);
        const n = buf.readInt32BE(i + 1);
        i += 5;
        const out: Nbt[] = [];
        if (t !== 0) for (let k = 0; k < n; k++) out.push(value(t, depth + 1));
        return out;
      }
      case 10: {
        const out: { [k: string]: Nbt } = Object.create(null) as { [k: string]: Nbt };
        for (;;) {
          const t = buf.readUInt8(i++);
          if (t === 0) return out;
          const name = str();
          out[name] = value(t, depth + 1);
        }
      }
      default:
        throw new Error('Invalid NBT');
    }
  };
  if (buf.readUInt8(i++) !== 10) throw new Error('Invalid NBT');
  str();
  return value(10, 0) as { [k: string]: Nbt };
}

/** Name of the default world folder of a Java server. */
export async function levelNameOf(serverDir: string): Promise<string> {
  const text = await fsp.readFile(path.join(serverDir, 'server.properties'), 'utf8').catch(() => '');
  const name = parseProperties(text)['level-name']?.trim() || 'world';
  // Only a plain folder name: never leave the server directory.
  return /[\\/]|^\.{1,2}$/.test(name) ? 'world' : name;
}

/** Minecraft version that last saved the default world, or null (no world yet, or unreadable). */
export async function worldVersion(serverDir: string): Promise<string | null> {
  try {
    const raw = await fsp.readFile(path.join(serverDir, await levelNameOf(serverDir), 'level.dat'));
    const data = parseNbt(raw[0] === 0x1f ? await gunzip(raw) : raw).Data as { Version?: { Name?: Nbt } } | undefined;
    const name = data?.Version?.Name;
    return typeof name === 'string' ? name : null;
  } catch {
    return null;
  }
}
