export const stages = ['original', 'initial', 'final'] as const;
export type Stage = typeof stages[number];
export const stageName: Record<Stage, string> = { original: '原图', initial: '初修', final: '精修' };
export type Role = 'client' | 'retoucher';
export const roleName: Record<Role, string> = { client: '顾客', retoucher: '修图师' };
export type Session = { token: string; id: string; role: Role };
type ShapeBounds = { x: number; y: number; width: number; height: number };
export type StrokePoint = [number, number];
export type Shape = ShapeBounds & ({ kind: 'box' | 'ellipse' } | { kind: 'pen'; points: StrokePoint[] });
export const annotationColors = ['red', 'blue', 'white'] as const;
export type AnnotationColor = typeof annotationColors[number];
export type Message = { id: string; role: Role; text: string; createdAt: string; senderId?: string; withdrawnAt?: string };
export type Comment = Message & { shape?: Shape | null; color?: AnnotationColor; imageId?: string; imageIds?: string[]; replies?: Message[]; revision?: string };
export type RegionAnnotation = Comment & { shape: Shape };
export type Version = {
  id: string; file: string; ext: string; number: number; width: number; height: number;
  createdAt: string; comments: Comment[];
};
export type Photo = { id: string; key: string; label: string; versions: Partial<Record<Stage, Version[]>> };
export type Album = { id: string; name: string; createdAt: string; photos: Photo[] };
export type AlbumSummary = Pick<Album, 'id' | 'name' | 'createdAt'> & {
  count: number; counts: Record<Stage, number>; cover?: Version;
};
export type MediaSize = 'thumb' | 'full' | 'source';

export function isRegionAnnotation(comment: Comment): comment is RegionAnnotation {
  return comment.shape != null;
}

export function annotationCount(version?: Version) {
  return version?.comments.length ?? 0;
}

export function annotationImageIds(comment: Comment) {
  return comment.imageIds ?? (comment.imageId ? [comment.imageId] : []);
}

const origin = import.meta.env.VITE_VOWDIFF_API_ORIGIN ?? '';
export const apiUrl = (path: string) => origin + '/api' + path;

export function expireSession(token: string) {
  window.dispatchEvent(new CustomEvent('vowdiff:expired', { detail: token }));
}

export const json = (data: object): RequestInit => ({
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data),
});

export async function request(path: string, token?: string, options: RequestInit = {}) {
  const headers = new Headers(options.headers);
  if (token) headers.set('Authorization', 'Bearer ' + token);
  const response = await fetch(apiUrl(path), { ...options, headers });
  if (response.status === 401 && token) expireSession(token);
  if (!response.ok) {
    const data = await response.json().catch(() => null);
    throw new Error(data?.error ?? '请求失败，请重试。');
  }
  return response;
}

export async function api<T>(path: string, token?: string, options?: RequestInit): Promise<T> {
  return (await request(path, token, options)).json();
}

export function errorText(error: unknown) {
  if (error instanceof TypeError) return '连接失败，请检查网络后重试。';
  return error instanceof Error ? error.message : '操作失败，请重试。';
}

export function mediaPath(album: string, version: Version, size: MediaSize) {
  return '/albums/' + album + '/media/' + version.id + '/' + size + '/' + (size === 'thumb' ? 'webp' : version.ext);
}

export const compareNames = new Intl.Collator('zh-CN', { numeric: true, sensitivity: 'base' }).compare;
export const shortDate = (iso: string) => new Date(iso).toLocaleDateString('zh-CN', { year: 'numeric', month: 'short', day: 'numeric' });
export const shortTime = (iso: string) => new Date(iso).toLocaleString('zh-CN', {
  month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false,
});
