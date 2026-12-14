import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import sharp from 'sharp';
import { createCosClient } from './cos.mjs';
import { createDrive } from './drive.mjs';
import { photoKey } from './photo-key.mjs';

const env = process.env;
const prefix = (env.COS_OBJECT_PREFIX ?? 'album-annotations/') + 'vowdiff/';
const allowedOrigin = env.VOWDIFF_WEB_ORIGIN ?? 'https://web-j.escnsoft.com';
const cos = createCosClient({
  bucket: env.COS_BUCKET, region: env.COS_REGION,
  secretId: env.COS_SECRET_ID, secretKey: env.COS_SECRET_KEY, prefix,
});
const stages = ['original', 'initial', 'final'];
const formats = { jpeg: ['jpg', 'image/jpeg'], png: ['png', 'image/png'], webp: ['webp', 'image/webp'], heif: ['avif', 'image/avif'] };
const imageTypes = Object.fromEntries(Object.values(formats));
const annotationColors = ['red', 'blue', 'white'];
const annotationImageCount = 8;
const annotationImageLength = 1_400_000;
const annotationBodyLimit = annotationImageCount * annotationImageLength + 32 * 1024;
const jsonType = 'application/json; charset=utf-8';
const uuid = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const sessionLifetime = 30 * 24 * 60 * 60 * 1000;
const replyWithdrawalMs = 2 * 60 * 1000;
const failureWindow = 15 * 60 * 1000;
const uploadLimit = 64 * 1024 * 1024;
const passwords = { client: env.VOWDIFF_CLIENT_PASSWORD, retoucher: env.VOWDIFF_RETOUCHER_PASSWORD };
const albumUploadToken = /^[a-f0-9]{64}$/i.test(env.VOWDIFF_ALBUM_UPLOAD_TOKEN ?? '') ? env.VOWDIFF_ALBUM_UPLOAD_TOKEN : undefined;
const sessionDirectory = createHash('sha256').update(import.meta.url).digest('hex').slice(0, 16);
const sessionFile = env.VOWDIFF_SESSION_FILE ?? join(homedir(), '.vowdiff', sessionDirectory, 'sessions.json');
const sessionBinding = createHmac('sha256', env.COS_SECRET_KEY ?? '').update('vowdiff-session\0' + JSON.stringify(passwords)).digest('hex');
const sessionStore = Symbol();
const sessionTokenKey = token => createHash('sha256').update(token).digest('hex');
let sessions = new Map();
const failures = new Map();
const queues = new Map();
let pendingUploads = 0;
const demoObjects = new Map([
  ['/demo/manifest.json', ['demo/manifest.json', jsonType]],
  ['/demo/photos/wedding-garden.jpg', ['demo/photos/wedding-garden.jpg', 'image/jpeg']],
]);

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function reply(response, status, payload) {
  response.writeHead(status, { 'Content-Type': jsonType });
  response.end(JSON.stringify(payload));
}

async function readBody(request, limit) {
  if (Number(request.headers['content-length']) > limit) {
    request.resume();
    throw new HttpError(413, '文件或请求内容太大。');
  }
  let size = 0;
  const chunks = [];
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > limit) {
      request.resume();
      throw new HttpError(413, '文件或请求内容太大。');
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}

async function readJson(request, limit = 16 * 1024) {
  const body = await readBody(request, limit);
  try {
    const value = JSON.parse(body.toString('utf8'));
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error();
    return value;
  } catch {
    throw new HttpError(400, '请求内容无效。');
  }
}

function matchesPassword(value, expected) {
  if (!expected || typeof value !== 'string') return false;
  const hash = input => createHash('sha256').update(input).digest();
  return timingSafeEqual(hash(value), hash(expected));
}

function prune(entries, now) {
  for (const [key, entry] of entries) if (entry.expires <= now) entries.delete(key);
}

async function loadSessions() {
  try {
    const data = JSON.parse(await readFile(sessionFile, 'utf8'));
    if (data.binding === sessionBinding) {
      sessions = new Map(data.entries);
      prune(sessions, Date.now());
    }
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}

function updateSessions(edit) {
  return serial(sessionStore, async () => {
    const updated = new Map(sessions);
    prune(updated, Date.now());
    edit(updated);
    await mkdir(dirname(sessionFile), { recursive: true, mode: 0o700 });
    const temporary = sessionFile + '.' + randomUUID() + '.tmp';
    try {
      await writeFile(temporary, JSON.stringify({ binding: sessionBinding, entries: [...updated] }), { mode: 0o600 });
      await rename(temporary, sessionFile);
      sessions = updated;
    } finally {
      await rm(temporary, { force: true }).catch(() => {});
    }
  });
}

async function login(request, response) {
  if (!passwords.client || !passwords.retoucher || passwords.client === passwords.retoucher) {
    throw new HttpError(503, '访问密码尚未配置。');
  }
  const now = Date.now();
  prune(failures, now);
  const ip = request.headers['x-forwarded-for']?.split(',').at(-1)?.trim() || request.socket.remoteAddress;
  const attempts = failures.get(ip) ?? { count: 0, expires: now + failureWindow };
  if (attempts.count >= 10) {
    request.resume();
    throw new HttpError(429, '尝试次数过多，请稍后再试。');
  }
  const { password } = await readJson(request);
  const role = Object.keys(passwords).find(key => matchesPassword(password, passwords[key]));
  if (!role) {
    const current = failures.get(ip) ?? attempts;
    current.count++;
    failures.set(ip, current);
    throw new HttpError(401, '访问密码不正确。');
  }
  failures.delete(ip);
  const token = randomBytes(32).toString('base64url');
  const id = randomUUID();
  await updateSessions(entries => entries.set(sessionTokenKey(token), { id, role, expires: now + sessionLifetime }));
  return reply(response, 200, { token, id, role });
}

async function readObject(key, fallback) {
  const source = await cos('GET', prefix + key);
  if (source.statusCode === 404 && fallback !== undefined) {
    source.resume();
    return fallback;
  }
  if (source.statusCode !== 200) {
    source.resume();
    throw new HttpError(source.statusCode === 404 ? 404 : 502, source.statusCode === 404 ? '内容不存在。' : '存储暂时不可用。');
  }
  const chunks = [];
  for await (const chunk of source) chunks.push(chunk);
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

async function putObject(key, body, type) {
  const result = await cos('PUT', prefix + key, {
    headers: { 'content-type': type, 'x-cos-acl': 'private' }, body,
  });
  result.resume();
  if (result.statusCode < 200 || result.statusCode >= 300) {
    console.error('COS PUT failed', result.statusCode, key);
    throw new HttpError(502, '保存到存储失败，请重试。');
  }
}

const putJson = (key, value) => putObject(key, Buffer.from(JSON.stringify(value)), jsonType);
const catalogKey = 'library-v1.json';
const manifestKey = id => id + '/review-v1.json';
const mediaKey = (album, id, size, extension) => album + '/media/' + id + (size === 'full' ? '' : '-' + size) + '.' + extension;
const albumCache = new Map();
let catalogCache;

async function readCatalog() {
  return catalogCache ??= readObject(catalogKey, []).catch(error => {
    catalogCache = undefined;
    throw error;
  });
}

function readAlbum(id) {
  if (!albumCache.has(id)) {
    albumCache.set(id, readObject(manifestKey(id)).catch(error => {
      albumCache.delete(id);
      throw error;
    }));
  }
  return albumCache.get(id);
}

function serial(key, operation) {
  const job = (queues.get(key) ?? Promise.resolve()).then(operation);
  const completed = job.catch(() => {});
  queues.set(key, completed);
  void completed.then(() => {
    if (queues.get(key) === completed) queues.delete(key);
  });
  return job;
}

function updateAlbum(id, edit) {
  return serial(id, async () => {
    const album = structuredClone(await readAlbum(id));
    const { result, changed = true } = await edit(album);
    if (changed) {
      await putJson(manifestKey(id), album);
      albumCache.set(id, Promise.resolve(album));
    }
    return result;
  });
}

function summarize(album) {
  const counts = Object.fromEntries(stages.map(stage => [stage, 0]));
  let cover;
  for (const photo of album.photos) {
    for (const stage of stages) if (photo.versions[stage]?.length) counts[stage]++;
    cover ??= photo.versions.final?.[0] ?? photo.versions.initial?.[0] ?? photo.versions.original?.[0];
  }
  return { id: album.id, name: album.name, createdAt: album.createdAt, count: album.photos.length, counts, cover };
}

async function createAlbum(request, response) {
  const data = await readJson(request);
  const name = typeof data.name === 'string' ? data.name.trim() : '';
  if (!name || name.length > 70) throw new HttpError(400, '请输入 1 到 70 个字符的相册名称。');
  const album = await serial(catalogKey, async () => {
    const ids = await readCatalog();
    const newAlbum = { id: randomUUID(), name, createdAt: new Date().toISOString(), photos: [] };
    await putJson(manifestKey(newAlbum.id), newAlbum);
    const updated = [newAlbum.id, ...ids];
    await putJson(catalogKey, updated);
    catalogCache = Promise.resolve(updated);
    albumCache.set(newAlbum.id, Promise.resolve(newAlbum));
    return newAlbum;
  });
  return reply(response, 201, album);
}

async function uploadPhoto(request, response, url, albumId, stage) {
  const name = url.searchParams.get('name')?.trim() ?? '';
  const target = url.searchParams.get('photo');
  if (!/^[^/\\\p{Cc}]{1,200}\.(jpe?g|png|webp|avif)$/iu.test(name)) {
    request.resume();
    throw new HttpError(400, '请选择 JPG、PNG、WebP 或 AVIF 图片。');
  }
  if (pendingUploads >= 6) {
    request.resume();
    throw new HttpError(503, '上传任务较多，请稍后重试。');
  }
  pendingUploads++;
  try {
    const key = target ? undefined : photoKey(name);
    if (!target && !key) throw new HttpError(400, '文件名需要包含照片编号或名称。');
    const candidates = (await readAlbum(albumId)).photos;
    const matches = item => target ? item.id === target : item.key === key;
    if (target && !candidates.some(matches)) throw new HttpError(404, '找不到要更新的照片。');
    const body = await readBody(request, uploadLimit);
    const hash = createHash('sha256').update(body).digest('hex');
    const existing = (await readAlbum(albumId)).photos.find(matches);
    if (existing?.versions[stage]?.[0]?.hash === hash) {
      return reply(response, 200, { photo: existing, action: 'same' });
    }
    let meta, thumb, preview;
    try {
      const image = sharp(body, { limitInputPixels: 100_000_000 }).rotate();
      meta = await image.metadata();
      if (!Object.hasOwn(formats, meta.format) || (meta.format === 'heif' && meta.compression !== 'av1') ||
          !meta.width || !meta.height || (meta.pages ?? 1) > 1) throw new Error();
      [thumb, preview] = await Promise.all([
        image.clone().resize(420, 420, { fit: 'inside', withoutEnlargement: true }).webp({ quality: 77 }).toBuffer(),
        image.clone().resize(1440, 1440, { fit: 'inside', withoutEnlargement: true }).webp({ quality: 86 }).toBuffer(),
      ]);
    } catch {
      throw new HttpError(400, '图片无法读取，或分辨率超过 1 亿像素。');
    }
    const [extension, type] = formats[meta.format];
    const id = randomUUID();
    await Promise.all([
      putObject(mediaKey(albumId, id, 'full', extension), body, type),
      putObject(mediaKey(albumId, id, 'thumb', 'webp'), thumb, 'image/webp'),
      putObject(mediaKey(albumId, id, 'preview', 'webp'), preview, 'image/webp'),
    ]);
    const result = await updateAlbum(albumId, album => {
      let photo = album.photos.find(matches);
      if (!photo) {
        photo = { id: randomUUID(), key, label: name.replace(/\.[^.]+$/, ''), versions: {} };
        album.photos.push(photo);
      }
      const versions = photo.versions[stage] ??= [];
      if (versions[0]?.hash === hash) return { result: { photo, action: 'same' }, changed: false };
      const swapped = [5, 6, 7, 8].includes(meta.orientation);
      const version = {
        id, hash, file: name, ext: extension, number: (versions[0]?.number ?? 0) + 1,
        width: swapped ? meta.height : meta.width, height: swapped ? meta.width : meta.height,
        createdAt: new Date().toISOString(), comments: [],
      };
      versions.unshift(version);
      return { result: { photo, action: version.number > 1 ? 'replaced' : 'added' } };
    });
    return reply(response, result.action === 'same' ? 200 : 201, result);
  } finally {
    pendingUploads--;
  }
}

function parseShape(shape) {
  if (shape == null) return null;
  const { kind, x, y, width, height } = shape;
  if (kind === 'pen') {
    const { points } = shape;
    if (!Array.isArray(points) || points.length < 2 || points.length > 384 ||
        points.some(point => !Array.isArray(point) || point.length !== 2 ||
          point.some(value => !Number.isFinite(value) || value < 0 || value > 1))) {
      throw new HttpError(400, '画笔批注的轨迹无效。');
    }
    const xs = points.map(point => point[0]);
    const ys = points.map(point => point[1]);
    const left = Math.min(...xs);
    const top = Math.min(...ys);
    const extentX = Math.max(...xs) - left;
    const extentY = Math.max(...ys) - top;
    if (!extentX && !extentY) throw new HttpError(400, '请在照片上画出一段轨迹。');
    const penWidth = Math.max(.002, extentX);
    const penHeight = Math.max(.002, extentY);
    return { kind, points, x: Math.min(left, 1 - penWidth), y: Math.min(top, 1 - penHeight), width: penWidth, height: penHeight };
  }
  if (!['box', 'ellipse'].includes(kind) || ![x, y, width, height].every(Number.isFinite) ||
      x < 0 || y < 0 || width < .002 || height < .002 || x + width > 1.000001 || y + height > 1.000001) {
    throw new HttpError(400, '批注框的位置无效。');
  }
  return { kind, x, y, width, height };
}

function readAnnotationText(value, hasImage = false) {
  const text = typeof value === 'string' ? value.trim() : '';
  if ((!text && !hasImage) || text.length > 1500) throw new HttpError(400, '请输入备注或添加图片，备注最多 1500 个字符。');
  return text;
}

const annotationImageKey = (album, id) => album + '/annotations/' + id + '.webp';
const annotationImageIds = comment => comment.imageIds ?? (comment.imageId ? [comment.imageId] : []);

async function readAnnotationImage(encoded) {
  if (typeof encoded !== 'string' || !encoded || encoded.length > annotationImageLength || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) {
    throw new HttpError(400, '参考图太大或无法读取。');
  }
  try {
    const image = sharp(Buffer.from(encoded, 'base64'), { limitInputPixels: 12_000_000 });
    const { format } = await image.metadata();
    if (!['jpeg', 'png', 'webp'].includes(format)) throw new Error('Unsupported reference image format');
    return await image.rotate().resize(1280, 1280, { fit: 'inside', withoutEnlargement: true }).webp({ quality: 86 }).toBuffer();
  } catch {
    throw new HttpError(400, '参考图无法读取。');
  }
}

async function decodeAnnotationImages(encoded, retainedCount = 0) {
  if (!Array.isArray(encoded) || encoded.length + retainedCount > annotationImageCount) {
    throw new HttpError(400, '每条批注最多添加 ' + annotationImageCount + ' 张参考图。');
  }
  const images = [];
  for (const value of encoded) images.push(await readAnnotationImage(value));
  return images;
}

async function storeAnnotationImages(albumId, images) {
  const ids = images.map(() => randomUUID());
  await Promise.all(images.map((image, index) => putObject(annotationImageKey(albumId, ids[index]), image, 'image/webp')));
  return ids;
}

function photoVersion(album, photoId, versionId) {
  const photo = album.photos.find(item => item.id === photoId);
  const version = photo && Object.values(photo.versions).flat().find(item => item.id === versionId);
  if (!version) throw new HttpError(404, '找不到这张照片的版本。');
  return version;
}

async function addComment(request, response, albumId, photoId, versionId, session, commentId) {
  const data = await readJson(request, commentId ? undefined : annotationBodyLimit);
  const shape = commentId ? null : parseShape(data.shape);
  const color = shape ? data.color ?? undefined : undefined;
  if (color !== undefined && !annotationColors.includes(color)) {
    throw new HttpError(400, '批注颜色无效。');
  }
  const legacyImages = data.image === undefined ? [] : [data.image];
  const encoded = commentId ? [] : (data.images === undefined ? legacyImages : data.images);
  const images = await decodeAnnotationImages(encoded);
  const text = readAnnotationText(data.text, images.length > 0);
  const message = { id: randomUUID(), role: session.role, text, createdAt: new Date().toISOString() };
  const result = await updateAlbum(albumId, async album => {
    const version = photoVersion(album, photoId, versionId);
    if (commentId) {
      const comment = version.comments.find(item => item.id === commentId);
      if (!comment) throw new HttpError(404, '找不到这条批注。');
      (comment.replies ??= []).push({ ...message, senderId: session.id });
      return { result: comment };
    }
    const imageIds = await storeAnnotationImages(albumId, images);
    const references = imageIds.length ? { imageIds, imageId: imageIds[0] } : {};
    const comment = { ...message, shape, color, ...references, replies: [] };
    version.comments.push(comment);
    return { result: comment };
  });
  return reply(response, 201, result);
}

async function editComment(request, response, albumId, photoId, versionId, commentId) {
  const data = await readJson(request, annotationBodyLimit);
  const retained = data.keepImages;
  if (!Array.isArray(retained) || retained.length > annotationImageCount || retained.some(id => typeof id !== 'string') ||
      new Set(retained).size !== retained.length) throw new HttpError(400, '保留的参考图无效。');
  const color = data.color ?? undefined;
  if (color !== undefined && !annotationColors.includes(color)) throw new HttpError(400, '批注颜色无效。');
  const images = await decodeAnnotationImages(data.images === undefined ? [] : data.images, retained.length);
  const text = readAnnotationText(data.text, retained.length + images.length > 0);
  const result = await updateAlbum(albumId, async album => {
    const comment = photoVersion(album, photoId, versionId).comments.find(item => item.id === commentId);
    if (!comment) throw new HttpError(404, '找不到这条批注。');
    if ((comment.revision ?? null) !== data.revision) throw new HttpError(409, '这条批注已被修改，请刷新后重新编辑。');
    const existing = annotationImageIds(comment);
    if (retained.some(id => !existing.includes(id))) throw new HttpError(400, '保留的参考图无效。');
    const imageIds = [...retained, ...await storeAnnotationImages(albumId, images)];
    Object.assign(comment, { text, revision: randomUUID(), imageId: imageIds[0], imageIds: imageIds.length ? imageIds : undefined });
    if (comment.shape) comment.color = color;
    return { result: comment };
  });
  return reply(response, 200, result);
}

async function deleteComment(response, albumId, photoId, versionId, commentId) {
  const result = await updateAlbum(albumId, album => {
    const { comments } = photoVersion(album, photoId, versionId);
    const index = comments.findIndex(comment => comment.id === commentId);
    if (index === -1) return { changed: false, result: { ok: true } };
    comments.splice(index, 1);
    return { result: { ok: true } };
  });
  return reply(response, 200, result);
}

async function withdrawReply(response, albumId, photoId, versionId, commentId, messageId, session) {
  const receivedAt = Date.now();
  const result = await updateAlbum(albumId, album => {
    const version = photoVersion(album, photoId, versionId);
    const comment = version.comments.find(item => item.id === commentId);
    const message = comment?.replies?.find(item => item.id === messageId);
    if (!message) throw new HttpError(404, '找不到这条回复。');
    if (message.senderId !== session.id) throw new HttpError(403, '只能撤回你发送的回复。');
    if (message.withdrawnAt) return { changed: false, result: comment };
    const expires = Date.parse(message.createdAt) + replyWithdrawalMs;
    if (!Number.isFinite(expires) || receivedAt >= expires) throw new HttpError(409, '回复已发出超过两分钟，无法撤回。');
    message.text = '';
    message.withdrawnAt = new Date().toISOString();
    return { result: comment };
  });
  return reply(response, 200, result);
}

async function serveObject(response, key, type) {
  const source = await cos('GET', prefix + key);
  if (source.statusCode !== 200) {
    source.resume();
    throw new HttpError(source.statusCode === 404 ? 404 : 502, source.statusCode === 404 ? '图片不存在。' : '存储暂时不可用。');
  }
  const headers = { 'Content-Type': type };
  if (source.headers['content-length']) headers['Content-Length'] = source.headers['content-length'];
  response.writeHead(200, headers);
  await pipeline(source, response);
}

const albumRoute = new RegExp('^/api/albums/(' + uuid + ')$');
const uploadRoute = new RegExp('^/api/albums/(' + uuid + ')/upload/(original|initial|final)$');
const commentsPath = '^/api/albums/(' + uuid + ')/photos/(' + uuid + ')/versions/(' + uuid + ')/comments';
const commentRoute = new RegExp(commentsPath + '(?:/(' + uuid + ')/replies)?$');
const singleCommentRoute = new RegExp(commentsPath + '/(' + uuid + ')$');
const withdrawReplyRoute = new RegExp(commentsPath + '/(' + uuid + ')/replies/(' + uuid + ')$');
const mediaRoute = new RegExp('^/api/albums/(' + uuid + ')/media/(' + uuid + ')/(source|full|thumb|preview)/(jpg|png|webp|avif)$');
const annotationImageRoute = new RegExp('^/api/albums/(' + uuid + ')/annotation-images/(' + uuid + ')$');
const drive = createDrive({ cos, prefix, uuid, readObject, putJson, readJson, serial, reply, HttpError });

async function handle(request, response) {
  response.setHeader('Cache-Control', 'no-store');
  response.setHeader('X-Content-Type-Options', 'nosniff');
  const origin = request.headers.origin;
  if (origin && origin !== allowedOrigin) throw new HttpError(403, '访问来源未获授权。');
  if (origin) {
    response.setHeader('Access-Control-Allow-Origin', allowedOrigin);
    response.setHeader('Vary', 'Origin');
  }
  const url = new URL(request.url, 'http://localhost');
  const path = url.pathname;
  const method = request.method;
  if (path === '/healthz' && method === 'GET') return reply(response, 200, { status: 'ok' });
  const demo = demoObjects.get(path);
  if (demo && method === 'GET') return serveObject(response, ...demo);
  if (!path.startsWith('/api/')) throw new HttpError(404, '页面不存在。');
  if (method === 'OPTIONS') {
    response.writeHead(204, {
      'Access-Control-Allow-Methods': 'GET, POST, PATCH, DELETE, OPTIONS',
      'Access-Control-Allow-Headers': 'Authorization, Content-Type',
      'Access-Control-Max-Age': '600',
    });
    return response.end();
  }
  if (path === '/api/session' && method === 'POST') return login(request, response);
  const upload = method === 'POST' && path.match(uploadRoute);
  if (upload && matchesPassword(request.headers.authorization?.match(/^Bearer ([a-f0-9]{64})$/i)?.[1], albumUploadToken)) {
    return uploadPhoto(request, response, url, upload[1], upload[2]);
  }
  const token = request.headers.authorization?.match(/^Bearer ([A-Za-z0-9_-]{43})$/)?.[1];
  const tokenKey = token && sessionTokenKey(token);
  const session = sessions.get(tokenKey);
  if (!session || session.expires <= Date.now()) {
    throw new HttpError(401, '请重新输入访问密码。');
  }
  if (path === '/api/session') {
    if (method === 'GET') return reply(response, 200, { id: session.id, role: session.role });
    if (method === 'DELETE') {
      await updateSessions(entries => entries.delete(tokenKey));
      return reply(response, 200, { ok: true });
    }
  }
  if (path.startsWith('/api/drive/')) return drive(request, response, url, session);
  if (path === '/api/albums') {
    if (method === 'GET') return reply(response, 200, (await Promise.all((await readCatalog()).map(readAlbum))).map(summarize));
    if (method === 'POST') {
      if (session.role !== 'retoucher') throw new HttpError(403, '只有修图师可以创建相册。');
      return createAlbum(request, response);
    }
  }
  const album = path.match(albumRoute);
  if (album && method === 'GET') return reply(response, 200, await readAlbum(album[1]));
  if (upload) throw new HttpError(403, '请先上传到云盘。');
  const comment = path.match(commentRoute);
  if (comment && method === 'POST') return addComment(request, response, comment[1], comment[2], comment[3], session, comment[4]);
  const singleComment = path.match(singleCommentRoute);
  if (singleComment && method === 'PATCH') return editComment(request, response, singleComment[1], singleComment[2], singleComment[3], singleComment[4]);
  if (singleComment && method === 'DELETE') return deleteComment(response, singleComment[1], singleComment[2], singleComment[3], singleComment[4]);
  const withdrawal = path.match(withdrawReplyRoute);
  if (withdrawal && method === 'DELETE') return withdrawReply(response, withdrawal[1], withdrawal[2], withdrawal[3], withdrawal[4], withdrawal[5], session);
  const attachment = path.match(annotationImageRoute);
  if (attachment && method === 'GET') {
    const [, albumId, id] = attachment;
    const album = await readAlbum(albumId);
    const exists = album.photos.some(photo => Object.values(photo.versions)
      .some(versions => versions.some(version => version.comments.some(comment => annotationImageIds(comment).includes(id)))));
    if (!exists) throw new HttpError(404, '找不到这张参考图。');
    return serveObject(response, annotationImageKey(albumId, id), 'image/webp');
  }
  const media = path.match(mediaRoute);
  if (media && method === 'GET') {
    const [, albumId, id, size, extension] = media;
    if (size === 'source') {
      const album = await readAlbum(albumId);
      const exists = album.photos.some(photo => Object.values(photo.versions).some(versions => versions.some(version => version.id === id && version.ext === extension)));
      if (!exists) throw new HttpError(404, '找不到这张照片的版本。');
      return reply(response, 200, { url: cos.signedRead(prefix + mediaKey(albumId, id, 'full', extension)) });
    }
    return serveObject(response, mediaKey(albumId, id, size, extension), imageTypes[extension]);
  }
  throw new HttpError(404, '内容不存在。');
}

const server = createServer({ requestTimeout: 2 * 60 * 60 * 1000 }, (request, response) => {
  handle(request, response).catch(error => {
    if (response.destroyed) return;
    if (response.headersSent) return response.destroy();
    if (!(error instanceof HttpError)) console.error(error);
    request.resume();
    reply(response, error.status ?? 502, { error: error instanceof HttpError ? error.message : '服务暂时不可用，请重试。' });
  });
});
server.setTimeout(90_000, socket => socket.destroy());

await loadSessions();
server.listen(Number(env.VOWDIFF_PORT ?? 4318), '127.0.0.1', () => {
  console.log('VowDiff API listening on 127.0.0.1:' + server.address().port);
});
for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, () => server.close());
