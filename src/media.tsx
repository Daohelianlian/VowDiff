import { useEffect, useRef, useState } from 'react';
import { ImageOff } from 'lucide-react';
import { api, mediaPath, request } from './model';
import type { Version } from './model';

const thumbnails = new Map<string, Promise<Blob>>();
const originals = new Map<string, Blob>();
const originalBudget = 96 * 1024 * 1024;
let originalBytes = 0;

export function clearMediaCache() {
  thumbnails.clear();
  originals.clear();
  originalBytes = 0;
}

function getThumbnail(path: string, token: string) {
  const key = token + path;
  const cached = thumbnails.get(key);
  if (cached) return cached;
  const download = request(path, token, { priority: 'low' }).then(response => response.blob());
  thumbnails.set(key, download);
  if (thumbnails.size > 180) thumbnails.delete(thumbnails.keys().next().value!);
  void download.catch(() => {
    if (thumbnails.get(key) === download) thumbnails.delete(key);
  });
  return download;
}

function rememberOriginal(key: string, blob: Blob) {
  if (blob.size > originalBudget || originals.has(key)) return;
  while (originalBytes + blob.size > originalBudget) {
    const first = originals.keys().next().value!;
    originalBytes -= originals.get(first)!.size;
    originals.delete(first);
  }
  originals.set(key, blob);
  originalBytes += blob.size;
}

type OriginalState =
  | { phase: 'loading'; loaded: number; total?: number }
  | { phase: 'decoding' }
  | { phase: 'ready'; url: string }
  | { phase: 'failed' };

async function readOriginal(response: Response, progress: (loaded: number, total?: number) => void) {
  const total = Number(response.headers.get('Content-Length')) || undefined;
  progress(0, total);
  if (!response.body) return response.blob();
  const reader = response.body.getReader();
  const chunks: BlobPart[] = [];
  let loaded = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      chunks.push(value as Uint8Array<ArrayBuffer>);
      loaded += value.byteLength;
      progress(loaded, total);
    }
  } finally {
    reader.releaseLock();
  }
  if (total !== undefined && loaded !== total) throw new Error('图片下载不完整');
  return new Blob(chunks, { type: response.headers.get('Content-Type') ?? 'application/octet-stream' });
}

async function downloadOriginal(source: string, path: string, token: string, signal: AbortSignal, progress: (loaded: number, total?: number) => void) {
  const directAbort = new AbortController();
  const directSignal = AbortSignal.any([signal, directAbort.signal]);
  let timer = window.setTimeout(() => directAbort.abort(), 8000);
  try {
    const { url } = await api<{ url: string }>(source, token, { signal: directSignal, priority: 'high' });
    const direct = await fetch(url, {
      signal: directSignal, priority: 'high', credentials: 'omit', cache: 'no-store', referrerPolicy: 'no-referrer',
    });
    if (!direct.ok) throw new Error('原文件直连失败');
    return await readOriginal(direct, (loaded, total) => {
      window.clearTimeout(timer);
      timer = window.setTimeout(() => directAbort.abort(), 15000);
      progress(loaded, total);
    });
  } catch {
    signal.throwIfAborted();
    progress(0);
    return readOriginal(await request(path, token, { signal, priority: 'high' }), progress);
  } finally {
    window.clearTimeout(timer);
  }
}

export function useOriginal(album: string, version: Version, token: string, retry: number): OriginalState {
  const path = mediaPath(album, version, 'full');
  const source = mediaPath(album, version, 'source');
  const key = token + path;
  const [media, setMedia] = useState<{ key: string; retry: number; status: OriginalState }>();
  useEffect(() => {
    const controller = new AbortController();
    const cached = originals.get(key);
    let objectUrl: string | undefined;
    let frame = 0;
    let pending: OriginalState = { phase: 'loading', loaded: 0 };
    const publish = (status: OriginalState) => {
      if (!controller.signal.aborted) setMedia({ key, retry, status });
    };
    const progress = (loaded: number, total?: number) => {
      pending = { phase: 'loading', loaded, total };
      if (!frame) frame = requestAnimationFrame(() => { frame = 0; publish(pending); });
    };
    if (cached) {
      originals.delete(key);
      originals.set(key, cached);
    }
    const download = cached ?? downloadOriginal(source, path, token, controller.signal, progress);
    Promise.resolve(download).then(async blob => {
      if (controller.signal.aborted) return;
      cancelAnimationFrame(frame);
      publish({ phase: 'decoding' });
      objectUrl = URL.createObjectURL(blob);
      const image = new Image();
      image.src = objectUrl;
      await image.decode();
      if (!controller.signal.aborted) {
        rememberOriginal(key, blob);
        publish({ phase: 'ready', url: objectUrl });
      }
    }).catch(() => {
      cancelAnimationFrame(frame);
      if (cached && originals.get(key) === cached) {
        originals.delete(key);
        originalBytes -= cached.size;
      }
      publish({ phase: 'failed' });
    });
    return () => {
      controller.abort();
      cancelAnimationFrame(frame);
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [key, path, retry, source, token]);
  return media?.key === key && media.retry === retry ? media.status : { phase: 'loading', loaded: 0 } as const;
}

export function Thumbnail({ album, version, token, lazy = false, className = '' }: {
  album: string; version: Version; token: string; lazy?: boolean; className?: string;
}) {
  const frame = useRef<HTMLSpanElement>(null);
  const [visible, setVisible] = useState(!lazy);
  const path = mediaPath(album, version, 'thumb');
  const [media, setMedia] = useState<{ path: string; url?: string; failed?: true }>();
  useEffect(() => {
    if (!lazy || visible || !frame.current) return;
    const observer = new IntersectionObserver(entries => {
      if (entries.some(entry => entry.isIntersecting)) setVisible(true);
    }, { rootMargin: '120px' });
    observer.observe(frame.current);
    return () => observer.disconnect();
  }, [lazy, visible]);
  useEffect(() => {
    if (!visible) return;
    let active = true;
    let url: string | undefined;
    getThumbnail(path, token).then(blob => {
      if (!active) return;
      url = URL.createObjectURL(blob);
      setMedia({ path, url });
    }).catch(() => {
      if (active) setMedia({ path, failed: true });
    });
    return () => { active = false; if (url) URL.revokeObjectURL(url); };
  }, [path, token, visible]);

  return (
    <span ref={frame} className={'thumbnail-image ' + className}>
      {media?.path === path && media.url && <img src={media.url} alt="" draggable={false} onError={() => setMedia({ path, failed: true })} />}
      {media?.path === path && media.failed && <ImageOff size={21} aria-label="缩略图加载失败" />}
    </span>
  );
}
