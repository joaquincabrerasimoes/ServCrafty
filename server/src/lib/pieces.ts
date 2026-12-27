import fsp from 'node:fs/promises';
import path from 'node:path';
import type { Readable } from 'node:stream';
import { badRequest, conflict } from './errors.js';

/**
 * Writes one piece of a large upload at its place in `file` and returns how many bytes the file has now. Large files
 * come in pieces because a proxy in front of the panel may limit the size of a request (Cloudflare: 100 MB). A piece may
 * be sent again. `checkHead` gets the first bytes with the first piece and throws when the file is not acceptable.
 */
export async function writePiece(file: string, offset: number, size: number, body: Readable, checkHead?: (head: Buffer) => void): Promise<number> {
  if (!Number.isInteger(offset) || offset < 0 || offset >= size) throw badRequest('Invalid size or offset', 'invalid_piece');
  await fsp.mkdir(path.dirname(file), { recursive: true });
  const fh = await fsp.open(file, offset === 0 ? 'w+' : 'r+').catch(() => {
    throw conflict('This upload is no longer there; send the file again', 'upload_restart');
  });
  let received = offset;
  try {
    if ((await fh.stat()).size < offset) throw conflict('This upload is no longer there; send the file again', 'upload_restart');
    await fh.truncate(offset);
    for await (const chunk of body as AsyncIterable<Buffer>) {
      if (received + chunk.length > size) throw badRequest('More data than the size of the file', 'invalid_piece');
      for (let done = 0; done < chunk.length; ) done += (await fh.write(chunk, done, chunk.length - done, received + done)).bytesWritten;
      received += chunk.length;
    }
    if (offset === 0 && checkHead) {
      const head = Buffer.alloc(12);
      const { bytesRead } = await fh.read(head, 0, 12, 0);
      checkHead(head.subarray(0, bytesRead));
    }
  } finally {
    await fh.close();
  }
  return received;
}
