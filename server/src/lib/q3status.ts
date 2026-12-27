import dgram from 'node:dgram';
import type { A2sInfo, A2sPlayer } from './a2s.js';

/** `getstatus` of the Quake 3 family (Call of Duty 4), answered in the shape of an A2S query. */

const HEADER = Buffer.from([0xff, 0xff, 0xff, 0xff]);

// eslint-disable-next-line no-control-regex
const clean = (s: string): string => s.replace(/\^[0-9:;]/g, '').replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 256);

export function parseStatus(buf: Buffer): { info: A2sInfo; players: A2sPlayer[] } | null {
  const [head, vars, ...lines] = buf.toString('utf8', HEADER.length).split('\n');
  if (!buf.subarray(0, HEADER.length).equals(HEADER) || head !== 'statusResponse' || !vars) return null;
  const kv = new Map<string, string>();
  const parts = vars.split('\\').slice(1);
  for (let i = 0; i + 1 < parts.length; i += 2) kv.set(parts[i]!.toLowerCase(), parts[i + 1]!);
  const players = lines.flatMap((l): A2sPlayer[] => {
    const m = /^(-?\d+) (-?\d+) "(.*)"$/.exec(l);
    return m ? [{ name: clean(m[3]!), score: Number(m[1]), durationSec: 0 }] : [];
  });
  const game = clean(kv.get('fs_game') ?? '');
  return {
    info: {
      name: clean(kv.get('sv_hostname') ?? ''),
      map: clean(kv.get('mapname') ?? ''),
      folder: game,
      game: clean(kv.get('g_gametype') ?? ''),
      appId: null,
      players: players.length,
      maxPlayers: Number(kv.get('sv_maxclients')) || 0,
      bots: 0,
      version: clean(kv.get('shortversion') ?? '') || null,
    },
    players,
  };
}

export function queryQ3(host: string, port: number, opts: { timeoutMs?: number } = {}): Promise<{ info: A2sInfo | null; players: A2sPlayer[] | null }> {
  return new Promise((resolve) => {
    const sock = dgram.createSocket('udp4');
    const done = (r: ReturnType<typeof parseStatus>) => {
      clearTimeout(timer);
      sock.close();
      resolve(r ?? { info: null, players: null });
    };
    const timer = setTimeout(() => done(null), opts.timeoutMs ?? 1500);
    sock.once('error', () => done(null));
    sock.once('message', (m) => done(parseStatus(m)));
    sock.send(Buffer.concat([HEADER, Buffer.from('getstatus\n')]), port, host, (err) => err && done(null));
  });
}
