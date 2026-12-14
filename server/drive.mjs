const catalogKey = 'drive/index-v1.json';
const fileKey = id => 'drive/files/' + id;
const maxFileSize = 5_000_000_000;
const folderBatchLimit = 4 * 1024 * 1024;
const pendingLifetime = 24 * 60 * 60 * 1000;
const sweepInterval = 60 * 1000;

const isFolder = entry => entry?.kind === 'folder';
const nameKey = name => name.normalize('NFC').toLowerCase();

function publicEntry({ id, name, size, role, createdAt, kind, parentId = null }) {
  const entry = { id, name, role, createdAt, parentId };
  return kind === 'folder' ? { ...entry, kind } : { ...entry, kind: 'file', size };
}

function availableFolderName(name, { taken, nextCopy }) {
  const key = nameKey(name);
  let candidate = name;
  let copy = nextCopy.get(key) ?? 2;
  while (taken.has(nameKey(candidate))) {
    const suffix = ' (' + copy + ')';
    const characters = Array.from(name);
    while (Buffer.byteLength(characters.join('') + suffix) > 255) characters.pop();
    candidate = characters.join('').trimEnd() + suffix;
    copy++;
  }
  taken.add(nameKey(candidate));
  nextCopy.set(key, copy);
  return candidate;
}

function attachmentName(name) {
  const fallback = name.replace(/[^\x20-\x7e]|["\\%]/g, '_');
  const encoded = encodeURIComponent(name).replace(/['()*]/g, character =>
    '%' + character.charCodeAt(0).toString(16).toUpperCase());
  return `attachment; filename="${fallback}"; filename*=UTF-8''${encoded}`;
}

export function createDrive({ cos, prefix, uuid, readObject, putJson, readJson, serial, reply, HttpError }) {
  const entryId = new RegExp('^' + uuid + '$');
  const fileRoute = new RegExp('^/api/drive/files/(' + uuid + ')(/download)?$');
  const folderRoute = new RegExp('^/api/drive/folders/(' + uuid + ')$');
  const withFile = (id, operation) => serial('drive:' + id, operation);
  let catalog;
  let sweepAfter = 0;

  function readCatalog() {
    return catalog ??= readObject(catalogKey, []).catch(error => {
      catalog = undefined;
      throw error;
    });
  }

  function updateCatalog(edit) {
    return serial(catalogKey, async () => {
      const entries = new Map((await readCatalog()).map(entry => [entry.id, entry]));
      const { result, changed = true } = edit(entries);
      if (!changed) return result;
      const next = [...entries.values()];
      try {
        await putJson(catalogKey, next);
        catalog = Promise.resolve(next);
      } catch (error) {
        catalog = undefined;
        throw error;
      }
      return result;
    });
  }

  function saveFile(id, file) {
    return updateCatalog(entries => {
      if (isFolder(entries.get(id))) throw new HttpError(409, '上传任务已失效，请重新选择文件。');
      if (file) {
        if (file.state !== 'deleted') requireParent(entries, file.parentId);
        entries.set(id, file);
      } else {
        entries.delete(id);
      }
      return {};
    });
  }

  async function findEntry(id) {
    return (await readCatalog()).find(file => file.id === id);
  }

  async function readyFile(id) {
    const file = await findEntry(id);
    if (isFolder(file) || file?.state !== 'ready') throw new HttpError(404, '文件已删除或不存在。');
    return file;
  }

  function entryName(value) {
    const name = typeof value === 'string' ? value : '';
    const trimmed = name.trim();
    if (!trimmed || trimmed === '.' || trimmed === '..' || !name.isWellFormed() ||
        Buffer.byteLength(name) > 255 || /[\x00-\x1f\x7f/\\:*?"<>|]/.test(name)) {
      throw new HttpError(400, '请使用有效的名称，最多 255 字节。');
    }
    return name;
  }

  function folderId(value) {
    if (value == null) return null;
    if (typeof value !== 'string' || !entryId.test(value)) throw new HttpError(400, '文件夹标识无效。');
    return value;
  }

  function requireParent(entries, parentId) {
    if (parentId != null && !isFolder(entries.get(parentId))) throw new HttpError(404, '目标文件夹已删除或不存在。');
  }

  async function createFolders(request, role) {
    const { folders } = await readJson(request, folderBatchLimit);
    if (!Array.isArray(folders) || folders.length === 0) throw new HttpError(400, '请选择需要创建的文件夹。');
    const drafts = folders.map(folder => ({ id: folderId(folder?.id), name: entryName(folder?.name), parentId: folderId(folder?.parentId) }));
    if (drafts.some(folder => !folder.id) || new Set(drafts.map(folder => folder.id)).size !== drafts.length) {
      throw new HttpError(400, '文件夹标识重复或无效。');
    }
    return updateCatalog(entries => {
      const takenByParent = new Map();
      function namesIn(parentId) {
        if (!takenByParent.has(parentId)) takenByParent.set(parentId, { taken: new Set(), nextCopy: new Map() });
        return takenByParent.get(parentId);
      }
      for (const entry of entries.values()) if (isFolder(entry)) namesIn(entry.parentId ?? null).taken.add(nameKey(entry.name));
      const createdAt = new Date().toISOString();
      let changed = false;
      const result = drafts.map(draft => {
        const existing = entries.get(draft.id);
        if (existing) {
          if (!isFolder(existing) || existing.parentId !== draft.parentId || existing.role !== role) {
            throw new HttpError(409, '文件夹任务已失效，请重新选择文件夹。');
          }
          return publicEntry(existing);
        }
        requireParent(entries, draft.parentId);
        const name = availableFolderName(draft.name, namesIn(draft.parentId));
        const folder = { ...draft, name, kind: 'folder', role, createdAt, state: 'ready' };
        entries.set(folder.id, folder);
        changed = true;
        return publicEntry(folder);
      });
      return { result, changed };
    });
  }

  function changeFolder(id, name) {
    return updateCatalog(entries => {
      const folder = entries.get(id);
      if (!isFolder(folder)) {
        if (name === undefined) return { changed: false };
        throw new HttpError(404, '文件夹已删除或不存在。');
      }
      if (name === undefined) {
        const occupied = [...entries.values()].some(entry => entry.parentId === id && entry.state !== 'deleted');
        if (occupied) throw new HttpError(409, '请先清理文件夹中的文件和子文件夹。');
        entries.delete(id);
        return {};
      }
      const duplicate = [...entries.values()].some(entry => isFolder(entry) && entry.id !== id &&
        entry.parentId === folder.parentId && nameKey(entry.name) === nameKey(name));
      if (duplicate) throw new HttpError(409, '当前目录已有同名文件夹。');
      const updated = { ...folder, name };
      entries.set(id, updated);
      return { result: publicEntry(updated), changed: name !== folder.name };
    });
  }

  async function upload(request, id, name, parentId, role) {
    if (!/^\d+$/.test(request.headers['content-length'] ?? '')) {
      throw new HttpError(411, '上传需要提供文件大小。');
    }
    const size = Number(request.headers['content-length']);
    if (size > maxFileSize) throw new HttpError(413, '单个文件最大支持 5 GB。');
    return withFile(id, async () => {
      const existing = await findEntry(id);
      if (existing && (isFolder(existing) || existing.state === 'deleted' || existing.role !== role ||
          existing.size !== size || (existing.parentId ?? null) !== parentId)) {
        throw new HttpError(409, '上传任务已失效，请重新选择文件。');
      }
      if (existing?.state === 'ready') {
        request.resume();
        return publicEntry(existing);
      }
      const file = { id, name, parentId, size, role, createdAt: new Date().toISOString(), state: 'pending' };
      await saveFile(id, file);
      const result = await cos('PUT', prefix + fileKey(id), {
        headers: {
          'content-length': String(size), 'content-type': 'application/octet-stream',
          'content-disposition': 'attachment', 'x-cos-acl': 'private',
        },
        ...(size === 0 ? { body: Buffer.alloc(0) } : { stream: request }),
      });
      result.resume();
      if (result.statusCode < 200 || result.statusCode >= 300 || !request.complete) {
        throw new HttpError(502, '文件未能保存，请重试上传。');
      }
      await saveFile(id, { ...file, state: 'ready' });
      return publicEntry(file);
    });
  }

  async function purge(id) {
    try {
      const result = await cos('DELETE', prefix + fileKey(id));
      result.resume();
      if (result.statusCode !== 404 && (result.statusCode < 200 || result.statusCode >= 300)) {
        throw new Error('COS status ' + result.statusCode);
      }
      await saveFile(id);
      return true;
    } catch (error) {
      // Keep the tombstone so a later request can retry cleanup.
      console.error('Cloud drive cleanup failed', id, error.message);
      return false;
    }
  }

  function expired(file) {
    return file?.state === 'pending' && Date.now() - Date.parse(file.createdAt) > pendingLifetime;
  }

  async function sweep(files) {
    for (const file of files) {
      if (file.state !== 'deleted' && !expired(file)) continue;
      const cleaned = await withFile(file.id, async () => {
        const current = await findEntry(file.id);
        if (current?.state === 'deleted' || expired(current)) return purge(file.id);
        return true;
      });
      if (!cleaned) break;
    }
  }

  return async (request, response, url, session) => {
    const { method } = request;
    const legacyList = url.pathname === '/api/drive/files';
    if (method === 'GET' && (legacyList || url.pathname === '/api/drive/entries')) {
      const files = await readCatalog();
      if (Date.now() >= sweepAfter) {
        sweepAfter = Date.now() + sweepInterval;
        void sweep(files).catch(error => console.error('Cloud drive cleanup failed', error.message));
      }
      const listed = files.filter(file => file.state === 'ready' && (!legacyList || (!isFolder(file) && file.parentId == null)));
      return reply(response, 200, listed.map(publicEntry));
    }
    if (url.pathname === '/api/drive/folders' && method === 'POST') {
      return reply(response, 201, await createFolders(request, session.role));
    }
    const folder = url.pathname.match(folderRoute);
    if (folder && method === 'PATCH') {
      return reply(response, 200, await changeFolder(folder[1], entryName((await readJson(request)).name)));
    }
    if (folder && method === 'DELETE') {
      await changeFolder(folder[1]);
      return reply(response, 200, { ok: true });
    }
    const route = url.pathname.match(fileRoute);
    if (!route) throw new HttpError(404, '内容不存在。');
    const [, id, download] = route;
    if (download && method === 'GET') {
      const file = await readyFile(id);
      return reply(response, 200, { url: cos.signedRead(prefix + fileKey(id), {
        'response-content-disposition': attachmentName(file.name),
      }) });
    }
    if (!download && method === 'POST') {
      const file = await upload(request, id, entryName(url.searchParams.get('name')), folderId(url.searchParams.get('parentId')), session.role);
      return reply(response, 201, file);
    }
    if (!download && method === 'PATCH') {
      const name = entryName((await readJson(request)).name);
      const file = await withFile(id, async () => {
        const updated = { ...await readyFile(id), name };
        await saveFile(id, updated);
        return publicEntry(updated);
      });
      return reply(response, 200, file);
    }
    if (!download && method === 'DELETE') {
      await withFile(id, async () => {
        const file = await findEntry(id);
        if (!file || file.state === 'pending') return;
        if (isFolder(file)) throw new HttpError(404, '文件已删除或不存在。');
        if (file.state === 'ready') await saveFile(id, { ...file, state: 'deleted' });
        await purge(id);
      });
      return reply(response, 200, { ok: true });
    }
    throw new HttpError(404, '内容不存在。');
  };
}
