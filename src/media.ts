import { assert, HttpError, readLimited, type Env } from './types';
export function sniff(b: Uint8Array, kind: string): string {
  const s = new TextDecoder('latin1').decode(b.subarray(0, 40));
  if (kind === 'image') {
    if (b[0] === 0x89 && s.slice(1, 4) === 'PNG') return 'image/png';
    if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
    if (s.startsWith('RIFF') && s.slice(8, 12) === 'WEBP') return 'image/webp';
  } else {
    if (s.startsWith('RIFF') && s.slice(8, 12) === 'WAVE') return 'audio/wav';
    if (s.startsWith('OggS')) return 'audio/ogg';
    if (s.startsWith('ID3') || (b[0] === 255 && (b[1] & 0xe0) === 0xe0)) return 'audio/mpeg';
    if (b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3) return 'audio/webm';
    if (s.slice(4, 8) === 'ftyp') return 'audio/mp4';
  }
  throw new Error('対応していない画像・音声形式です');
}
export async function store(env: Env, bytes: Uint8Array, kind: string, type: string) {
  const hash = [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))]
    .map((x) => x.toString(16).padStart(2, '0'))
    .join('');
  await env.MEDIA.put(`${kind}/${hash}`, bytes, {
    httpMetadata: { contentType: type, cacheControl: 'public,max-age=31536000,immutable' },
  });
  return `/api/media/${kind}/${hash}`;
}
export async function upload(req: Request, env: Env, kind: string) {
  assert(['image', 'audio'].includes(kind), 'ファイル種別が不正です');
  const bytes = await readLimited(req, kind === 'image' ? 3_000_000 : 5_000_000);
  let mime;
  try {
    mime = sniff(bytes, kind);
  } catch (e) {
    assert(false, (e as Error).message, 415);
  }
  return store(env, bytes, kind, mime!);
}
const BASE_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'X-Robots-Tag': 'noindex, nofollow',
};
export async function serve(req: Request, env: Env, key: string) {
  assert(/^(image|audio)\/[a-f0-9]{64}$/.test(key), 'ファイルがありません', 404);
  // One well-formed byte range is passed on; a malformed or multi-range header is ignored
  // (200 with the whole file), as RFC 9110 allows.
  const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.get('Range')?.trim() ?? '');
  const start = m?.[1] ? Number(m[1]) : undefined;
  const end = m?.[2] ? Number(m[2]) : undefined;
  const valid =
    !!m &&
    (m[1] !== '' || m[2] !== '') &&
    (start === undefined || end === undefined || end >= start);
  const headers0 = new Headers(req.headers);
  if (!valid) headers0.delete('Range');
  const unsatisfiable = (size: number) =>
    valid && ((start ?? 0) >= size || (start === undefined && end === 0));
  const unsatisfied = (size: number) =>
    new Response(null, {
      status: 416,
      headers: { ...BASE_HEADERS, 'Content-Range': `bytes */${size}` },
    });
  // HEAD reads the size with head() only. GET goes straight to get() (one R2 operation);
  // head() is used only when get() cannot answer by itself.
  const meta = req.method === 'HEAD' ? await env.MEDIA.head(key) : null;
  if (req.method === 'HEAD') {
    assert(meta, 'ファイルがありません', 404);
    if (unsatisfiable(meta.size)) return unsatisfied(meta.size);
  }
  const headers = new Headers(BASE_HEADERS);
  headers.set('Accept-Ranges', 'bytes');
  if (req.method === 'HEAD') {
    meta!.writeHttpMetadata(headers);
    headers.set('ETag', meta!.httpEtag);
    const inm = req.headers.get('If-None-Match');
    if (inm && (inm.trim() === '*' || inm.split(',').some((t) => t.trim() === meta!.httpEtag)))
      return new Response(null, { status: 304, headers });
    if (!valid) {
      headers.set('Content-Length', String(meta!.size));
      return new Response(null, { status: 200, headers });
    }
    const size = meta!.size;
    const offset = start ?? size - Math.min(end!, size);
    const last = start === undefined || end === undefined ? size - 1 : Math.min(end, size - 1);
    headers.set('Content-Range', `bytes ${offset}-${last}/${size}`);
    headers.set('Content-Length', String(last - offset + 1));
    return new Response(null, { status: 206, headers });
  }
  let obj: R2ObjectBody | R2Object | null;
  try {
    obj = await env.MEDIA.get(key, { range: headers0, onlyIf: headers0 });
    if (!obj && valid) {
      // Null for a ranged read: the object is missing, or the range is past its end.
      const m2 = await env.MEDIA.head(key);
      assert(m2, 'ファイルがありません', 404);
      if (unsatisfiable(m2.size)) return unsatisfied(m2.size);
      headers0.delete('Range');
      obj = await env.MEDIA.get(key, { onlyIf: headers0 });
    }
  } catch (e) {
    if (e instanceof HttpError) throw e;
    // A range R2 refuses must never become a 500: use head() to pick 416, 404 or the whole file.
    console.error(e);
    const m2 = await env.MEDIA.head(key);
    assert(m2, 'ファイルがありません', 404);
    if (unsatisfiable(m2.size)) return unsatisfied(m2.size);
    headers0.delete('Range');
    obj = await env.MEDIA.get(key, { onlyIf: headers0 });
  }
  assert(obj, 'ファイルがありません', 404);
  obj.writeHttpMetadata(headers);
  headers.set('ETag', obj.httpEtag);
  if (!('body' in obj))
    return new Response(null, {
      status: req.headers.has('If-Match') || req.headers.has('If-Unmodified-Since') ? 412 : 304,
      headers,
    });
  // Miniflare/R2 may hand back an object for an offset past the end: answer 416, drop the body.
  if (unsatisfiable(obj.size)) {
    await obj.body.cancel();
    return unsatisfied(obj.size);
  }
  let status = 200;
  if (valid && headers0.has('Range') && obj.range && 'offset' in obj.range) {
    const n = obj.range.length!;
    headers.set(
      'Content-Range',
      `bytes ${obj.range.offset}-${obj.range.offset! + n - 1}/${obj.size}`,
    );
    headers.set('Content-Length', String(n));
    status = 206;
  } else headers.set('Content-Length', String(obj.size));
  return new Response(obj.body, { status, headers });
}
