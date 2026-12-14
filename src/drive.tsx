import { useEffect, useMemo, useRef, useState } from 'react';
import type { DragEvent, FormEvent } from 'react';
import {
  Check, ChevronRight, Cloud, Download, Ellipsis, File, FileArchive, FileImage, FileText, Folder, FolderOpen,
  FolderUp, ListChecks, LoaderCircle, Pencil, RefreshCw, Search, Trash2, Upload, X,
} from 'lucide-react';
import { droppedFiles, selectedFiles } from './drive-upload';
import type { UploadBatch, UploadSource } from './drive-upload';
import { api, apiUrl, compareNames, errorText, expireSession, json, roleName, shortDate } from './model';
import type { Role, Session } from './model';
import './drive.css';

type DriveItem = { id: string; name: string; role: Role; createdAt: string; parentId: string | null };
type DriveFile = DriveItem & { kind: 'file'; size: number };
type DriveFolder = DriveItem & { kind: 'folder' };
type DriveEntry = DriveFile | DriveFolder;
type UploadTask = {
  id: string; name: string; size: number; sent: number; path?: string; error?: string;
  status: 'queued' | 'preparing' | 'uploading' | 'saving' | 'done' | 'failed';
} & (
  { kind: 'file'; file?: File; parentId: string | null } |
  { kind: 'folder'; batch?: UploadBatch }
);
type EntryAction = { kind: 'rename' | 'delete'; entry: DriveEntry };
type TaskUpdate = {
  status?: UploadTask['status']; sent?: number; error?: string;
};

const entriesPath = '/drive/entries';
const filesPath = '/drive/files';
const foldersPath = '/drive/folders';
const filePath = (id: string) => filesPath + '/' + id;
const entryPath = (entry: DriveEntry) => entry.kind === 'folder' ? foldersPath + '/' + entry.id : filePath(entry.id);
const uploadLimit = 5_000_000_000;
const isPending = (task: UploadTask) => task.status !== 'done' && task.status !== 'failed';
const bytes = (size: number) => {
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const unit = size > 0 ? Math.min(units.length - 1, Math.floor(Math.log10(size) / 3)) : 0;
  return new Intl.NumberFormat('zh-CN', { maximumFractionDigits: unit ? 1 : 0 }).format(size / 1000 ** unit) + ' ' + units[unit];
};

function folderPath(folderId: string | null, folders: ReadonlyMap<string, DriveFolder>) {
  const chain: DriveFolder[] = [];
  let folder = folderId ? folders.get(folderId) : undefined;
  while (folder) {
    chain.push(folder);
    folder = folder.parentId ? folders.get(folder.parentId) : undefined;
  }
  return chain.reverse();
}

function FileIcon({ name }: { name: string }) {
  const extension = name.split('.').at(-1)?.toLowerCase() ?? '';
  let Icon = File;
  let tone = 'document';
  if (/^(jpg|jpeg|png|gif|webp|avif|heic|tif|tiff|psd)$/.test(extension)) {
    Icon = FileImage;
    tone = 'image';
  } else if (/^(dng|cr[23]|nef|arw|raf|raw|orf|rw2)$/.test(extension)) {
    Icon = FileImage;
    tone = 'raw';
  } else if (/^(zip|rar|7z|tar|gz)$/.test(extension)) {
    Icon = FileArchive;
    tone = 'archive';
  } else if (/^(txt|pdf|docx?|md|rtf)$/.test(extension)) {
    Icon = FileText;
  }
  return <span className={'drive-file-icon ' + tone} aria-hidden="true"><Icon size={49} strokeWidth={1.45} /></span>;
}

function ManageEntry({ action, save, close }: { action: EntryAction; save: (name: string) => Promise<void>; close: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [name, setName] = useState(action.entry.name);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const rename = action.kind === 'rename';
  const subject = action.entry.kind === 'folder' ? '文件夹' : '文件';
  const title = (rename ? '重命名' : '删除') + subject;
  useEffect(() => { dialog.current?.showModal(); }, []);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      await save(name.trim());
      close();
    } catch (cause) {
      setError(errorText(cause));
      setBusy(false);
    }
  }

  return <dialog ref={dialog} className="create-dialog drive-dialog" aria-labelledby="drive-dialog-title" onCancel={event => {
    event.preventDefault();
    if (!busy) close();
  }}>
    <form onSubmit={submit}>
      <div className="dialog-title"><span>{rename ? <Pencil size={19} /> : <Trash2 size={19} />}</span>
        <button type="button" aria-label="关闭" disabled={busy} onClick={close}><X size={19} /></button>
      </div>
      <h2 id="drive-dialog-title">{title}</h2>
      {rename ? <><label htmlFor="drive-file-name">{subject}名</label>
        <input id="drive-file-name" value={name} onChange={event => setName(event.target.value)} onFocus={event => event.target.select()}
          autoFocus maxLength={255} required disabled={busy} />
      </> : <p>确定从共享云盘删除「<strong>{action.entry.name}</strong>」？</p>}
      {error && <p className="form-error" role="alert">{error}</p>}
      <footer>
        <button className="button secondary" type="button" disabled={busy} onClick={close} autoFocus={!rename}>取消</button>
        <button className={'button ' + (rename ? 'primary' : 'drive-danger')} type="submit" disabled={busy || (rename && !name.trim())}>
          {busy && <LoaderCircle size={16} className="spinner" />}{rename ? '保存' : title}
        </button>
      </footer>
    </form>
  </dialog>;
}

function TransferList({ tasks, retry, dismiss, clear, close }: {
  tasks: UploadTask[]; retry: (id: string) => void; dismiss: (id: string) => void; clear: () => void; close: () => void;
}) {
  const pending = tasks.filter(isPending).length;
  const done = tasks.filter(task => task.status === 'done').length;
  return <aside className="drive-transfers" id="drive-transfers" aria-labelledby="drive-transfer-title">
    <div className="drive-section-heading">
      <div><h2 id="drive-transfer-title">上传任务</h2>
        {tasks.length > 0 && <p role="status">{pending} 进行中 · {done} 已完成{tasks.length > pending + done && ' · ' + (tasks.length - pending - done) + ' 失败'}</p>}
      </div>
      <div className="drive-transfer-tools">
        {done > 0 && <button className="drive-text-button" onClick={clear}>清空已完成</button>}
        <button className="icon-button" aria-label="关闭上传任务" title="关闭上传任务" onClick={close}><X size={16} /></button>
      </div>
    </div>
    {tasks.length === 0 ? <div className="drive-transfer-empty"><Upload size={24} /><p>开始上传后，进度会显示在这里</p></div>
      : <ol className="drive-task-list">
        {tasks.map(task => {
          const progress = task.size > 0 ? Math.floor(task.sent / task.size * 100) : 0;
          const canRetry = task.kind === 'folder' ? task.batch : task.file;
          return <li className="drive-task" key={task.id}>
            <div className="drive-task-title">
              <strong title={task.path ?? task.name}>{task.path ?? task.name}</strong>
              {task.status === 'done' && <Check size={16} className="drive-done" aria-hidden="true" />}
              {task.status === 'failed' && <button className="icon-button" aria-label={'移除任务 ' + task.name} title="移除任务" onClick={() => dismiss(task.id)}><X size={15} /></button>}
            </div>
            <div className="drive-task-detail"><span>{task.kind === 'folder' ? '文件夹' : bytes(task.size)}</span>
              {task.status === 'preparing' && <span>正在创建文件夹</span>}
              {task.status === 'queued' && <span>排队中</span>}
              {task.status === 'uploading' && <span>{progress}%</span>}
              {task.status === 'saving' && <span>正在保存</span>}
              {task.status === 'done' && <span>{task.kind === 'folder' ? '已创建' : '已上传'}</span>}
              {task.status === 'failed' && canRetry && <button className="drive-text-button" onClick={() => retry(task.id)}>重试</button>}
            </div>
            {(task.status === 'uploading' || task.status === 'saving') &&
              <progress value={task.status === 'saving' ? 100 : progress} max={100} aria-label={task.name + ' 上传进度'} />}
            {task.error && <p className="form-error">{task.error}</p>}
          </li>;
        })}
      </ol>}
  </aside>;
}

export function CloudDrive({ active, folderId, session, navigate }: {
  active: boolean; folderId: string | null; session: Session; navigate: (folderId: string | null) => void;
}) {
  const { token } = session;
  const picker = useRef<HTMLInputElement>(null);
  const folderPicker = useRef<HTMLInputElement>(null);
  const revision = useRef(0);
  const requests = useRef(new Map<string, XMLHttpRequest>());
  const folderJobs = useRef(new Set<string>());
  const [tasks, setTasks] = useState<UploadTask[]>([]);
  const [entries, setEntries] = useState<DriveEntry[]>();
  const [search, setSearch] = useState('');
  const [loading, setLoading] = useState(false);
  const [listError, setListError] = useState('');
  const [error, setError] = useState('');
  const [refresh, setRefresh] = useState(0);
  const [dragging, setDragging] = useState(false);
  const [dragFolder, setDragFolder] = useState<string | null>(null);
  const [reading, setReading] = useState(0);
  const [selected, setSelected] = useState<string>();
  const [menu, setMenu] = useState<string>();
  const [showTransfers, setShowTransfers] = useState(false);
  const [action, setAction] = useState<EntryAction>();
  const [downloads, setDownloads] = useState<string[]>([]);
  const pendingCount = tasks.filter(isPending).length;
  const hasPending = pendingCount > 0 || reading > 0;
  const folders = useMemo(() => {
    const index = new Map<string, DriveFolder>();
    for (const entry of entries ?? []) if (entry.kind === 'folder') index.set(entry.id, entry);
    return index;
  }, [entries]);
  const destinationReady = folderId === null || folders.has(folderId);

  useEffect(() => {
    if (!active) return;
    const controller = new AbortController();
    let busy = false;
    async function load(showActivity = false) {
      if (busy || document.hidden) return;
      busy = true;
      const started = revision.current;
      if (showActivity) setLoading(true);
      try {
        const result = await api<DriveEntry[]>(entriesPath, token, { signal: controller.signal });
        if (!controller.signal.aborted && started === revision.current) {
          setEntries(result);
          setListError('');
        }
      } catch (cause) {
        if (!controller.signal.aborted) setListError(errorText(cause));
      } finally {
        busy = false;
        if (!controller.signal.aborted && showActivity) setLoading(false);
      }
    }
    void load(true);
    const refocus = () => void load();
    const interval = window.setInterval(refocus, 16000);
    window.addEventListener('focus', refocus);
    return () => {
      controller.abort();
      window.clearInterval(interval);
      window.removeEventListener('focus', refocus);
    };
  }, [active, refresh, token]);

  useEffect(() => {
    setSelected(undefined);
    setMenu(undefined);
    setAction(undefined);
    setSearch('');
    setDragging(false);
    setDragFolder(null);
  }, [active, folderId]);

  useEffect(() => {
    const uploads = requests.current;
    return () => {
      const activeRequests = [...uploads.values()];
      uploads.clear();
      activeRequests.forEach(request => request.abort());
    };
  }, []);

  useEffect(() => {
    if (!hasPending) return;
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = true;
    };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [hasPending]);

  useEffect(() => {
    if (!active || !menu) return;
    const dismiss = (event: PointerEvent) => {
      if (event.target instanceof Element && !event.target.closest('.drive-file-menu, .drive-more')) setMenu(undefined);
    };
    document.addEventListener('pointerdown', dismiss);
    return () => document.removeEventListener('pointerdown', dismiss);
  }, [active, menu]);

  function updateTask(id: string, changes: TaskUpdate) {
    setTasks(current => current.map(task => task.id === id ? { ...task, ...changes } : task));
  }

  function recordEntries(updated: DriveEntry[]) {
    const updatedIds = new Set(updated.map(entry => entry.id));
    revision.current++;
    setEntries(current => [...(current ?? []).filter(entry => !updatedIds.has(entry.id)), ...updated]);
  }

  useEffect(() => {
    const available = 3 - requests.current.size;
    if (available <= 0) return;
    const queued = tasks.filter(task => task.kind === 'file' && task.status === 'queued' && !requests.current.has(task.id));
    for (const task of queued.slice(0, available)) {
      if (task.kind !== 'file') continue;
      const { id, file, parentId } = task;
      if (!file) continue;
      const xhr = new XMLHttpRequest();
      requests.current.set(id, xhr);
      const finish = (message?: string) => {
        if (requests.current.get(id) !== xhr) return;
        requests.current.delete(id);
        if (message) updateTask(id, { status: 'failed', error: message });
        else {
          recordEntries([xhr.response as DriveFile]);
          setTasks(current => current.map(item => item.id === id && item.kind === 'file'
            ? { ...item, status: 'done', sent: file.size, file: undefined } : item));
        }
      };
      updateTask(id, { status: 'uploading', sent: 0 });
      xhr.upload.onprogress = event => updateTask(id, { sent: Math.min(event.loaded, file.size) });
      xhr.upload.onload = () => updateTask(id, { status: 'saving', sent: file.size });
      xhr.onload = () => {
        if (xhr.status === 401) expireSession(token);
        finish(xhr.status === 201 && xhr.response?.id === id ? undefined : xhr.response?.error || '上传失败，请重试。');
      };
      xhr.onerror = () => finish('连接中断，请重试上传。');
      try {
        const query = new URLSearchParams({ name: file.name });
        if (parentId) query.set('parentId', parentId);
        xhr.open('POST', apiUrl(filePath(id) + '?' + query));
        xhr.responseType = 'json';
        xhr.setRequestHeader('Authorization', 'Bearer ' + token);
        xhr.setRequestHeader('Content-Type', 'application/octet-stream');
        xhr.send(file);
      } catch (cause) {
        finish(errorText(cause));
      }
    }
  }, [tasks, token]);

  function queueFiles(sources: UploadSource[], index = folders) {
    if (!sources.length) return;
    const next = sources.map<UploadTask>(({ file, parentId }) => {
      const path = [...folderPath(parentId, index).map(folder => folder.name), file.name].join('/');
      const task = { kind: 'file' as const, id: crypto.randomUUID(), name: file.name, parentId, path, size: file.size, sent: 0 };
      return file.size > uploadLimit ? { ...task, status: 'failed', error: '单个文件最大支持 5 GB。' }
        : { ...task, status: 'queued', file };
    });
    setTasks(current => [...current, ...next]);
    setMenu(undefined);
    setShowTransfers(true);
  }

  async function prepareFolders(id: string, batch: UploadBatch) {
    if (folderJobs.current.has(id)) return;
    folderJobs.current.add(id);
    updateTask(id, { status: 'preparing', error: undefined });
    try {
      const created = await api<DriveFolder[]>(foldersPath, token, json({ folders: batch.folders }));
      recordEntries(created);
      if (batch.files.length) {
        const index = new Map(folders);
        for (const folder of created) index.set(folder.id, folder);
        queueFiles(batch.files, index);
        setTasks(current => current.filter(task => task.id !== id));
      } else {
        setTasks(current => current.map(task => task.id === id && task.kind === 'folder'
          ? { ...task, name: created.length === 1 ? created[0].name : task.name, status: 'done', batch: undefined } : task));
      }
    } catch (cause) {
      updateTask(id, { status: 'failed', error: errorText(cause) });
    } finally {
      folderJobs.current.delete(id);
    }
  }

  function queueBatch(batch: UploadBatch) {
    if (!batch.folders.length) {
      queueFiles(batch.files);
      return;
    }
    const id = crypto.randomUUID();
    const ids = new Set(batch.folders.map(folder => folder.id));
    const roots = batch.folders.filter(folder => !folder.parentId || !ids.has(folder.parentId));
    const name = roots[0].name + (roots.length > 1 ? ' 等 ' + roots.length + ' 个文件夹' : '');
    setTasks(current => [...current, { id, name, kind: 'folder', status: 'preparing', size: 0, sent: 0, batch }]);
    setMenu(undefined);
    setShowTransfers(true);
    void prepareFolders(id, batch);
  }

  function retryTask(id: string) {
    const task = tasks.find(item => item.id === id);
    if (task?.kind === 'folder' && task.batch) void prepareFolders(id, task.batch);
    else updateTask(id, { status: 'queued', error: undefined });
  }

  function drop(event: DragEvent<HTMLElement>, destination = folderId) {
    event.preventDefault();
    setDragging(false);
    setDragFolder(null);
    if (destination && !folders.has(destination)) return;
    setError('');
    setReading(count => count + 1);
    void droppedFiles(event.dataTransfer, destination).then(queueBatch).catch(() => {
      setError('无法读取拖入的文件或文件夹，请检查本地文件后重试。');
    }).finally(() => setReading(count => count - 1));
  }

  function pick(input: HTMLInputElement) {
    const files = Array.from(input.files ?? []);
    input.value = '';
    if (!destinationReady) return;
    setError('');
    queueBatch(selectedFiles(files, folderId));
  }

  async function download(file: DriveFile) {
    if (downloads.includes(file.id)) return;
    setMenu(undefined);
    setError('');
    setDownloads(current => [...current, file.id]);
    try {
      const { url } = await api<{ url: string }>(filePath(file.id) + '/download', token);
      const link = document.createElement('a');
      link.href = url;
      link.referrerPolicy = 'no-referrer';
      document.body.append(link);
      link.click();
      link.remove();
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setDownloads(current => current.filter(id => id !== file.id));
    }
  }

  async function saveAction(current: EntryAction, name: string) {
    const path = entryPath(current.entry);
    if (current.kind === 'rename') {
      recordEntries([await api<DriveEntry>(path, token, { ...json({ name }), method: 'PATCH' })]);
    } else {
      await api(path, token, { method: 'DELETE' });
      revision.current++;
      setEntries(previous => previous?.filter(entry => entry.id !== current.entry.id));
      setSelected(previous => previous === current.entry.id ? undefined : previous);
    }
  }

  function showAction(kind: EntryAction['kind'], entry: DriveEntry) {
    setMenu(undefined);
    setAction({ kind, entry });
  }

  function openEntry(entry: DriveEntry) {
    setMenu(undefined);
    if (entry.kind === 'folder') navigate(entry.id);
    else void download(entry);
  }

  function fileCommands(entry?: DriveEntry) {
    const target = entry ? ' ' + entry.name : '选中文件';
    const folder = entry?.kind === 'folder';
    return <>
      <button className="drive-command drive-selection-command" disabled={!entry || downloads.includes(entry.id)}
        title={folder ? '打开' : '下载'} aria-label={(folder ? '打开' : '下载') + target} onClick={() => entry && openEntry(entry)}>
        {folder ? <><FolderOpen size={17} /><span>打开</span></> : <><Download size={17} /><span>下载</span></>}
      </button>
      <button className="drive-command drive-selection-command" disabled={!entry}
        title="重命名" aria-label={'重命名' + target} onClick={() => entry && showAction('rename', entry)}><Pencil size={16} /><span>重命名</span></button>
      <button className="drive-command drive-selection-command drive-delete" disabled={!entry}
        title="删除" aria-label={'删除' + target} onClick={() => entry && showAction('delete', entry)}><Trash2 size={17} /><span>删除</span></button>
    </>;
  }

  const query = search.trim().toLowerCase();
  const crumbs = folderPath(folderId, folders);
  const missingFolder = entries && !destinationReady;
  const visible = useMemo(() => (entries ?? []).filter(entry => entry.parentId === folderId && entry.name.toLowerCase().includes(query))
    .sort((left, right) => {
      if (left.kind !== right.kind) return left.kind === 'folder' ? -1 : 1;
      if (left.kind === 'folder') return compareNames(left.name, right.name);
      return right.createdAt.localeCompare(left.createdAt) || compareNames(left.name, right.name);
    }), [entries, folderId, query]);
  if (!active) return null;
  const selectedEntry = visible.find(entry => entry.id === selected);
  const dropTarget = dragFolder ? folders.get(dragFolder) : undefined;
  return <main className="workspace drive-page">
    <section className="drive-explorer" aria-labelledby="drive-title" onKeyDown={event => {
      if (event.key !== 'Escape' || action) return;
      if (menu) setMenu(undefined);
      else if (showTransfers) setShowTransfers(false);
      else setSelected(undefined);
    }} onDragOver={event => {
      if (!event.dataTransfer.types.includes('Files')) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = destinationReady ? 'copy' : 'none';
      setDragging(destinationReady);
      setDragFolder(null);
    }} onDragLeave={event => {
      if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) {
        setDragging(false);
        setDragFolder(null);
      }
    }} onDrop={drop}>
      <div className="drive-addressbar">
        <div className="drive-path"><Cloud size={18} />
          <nav className="drive-crumbs" aria-label="云盘路径">
            <h1 id="drive-title">{folderId ? <button onClick={() => navigate(null)}>云盘</button> : '云盘'}</h1>
            {crumbs.map(folder => <span className="drive-crumb" key={folder.id}>
              <ChevronRight size={14} />
              {folder.id === folderId ? <span aria-current="page" title={folder.name}>{folder.name}</span>
                : <button title={folder.name} onClick={() => navigate(folder.id)}>{folder.name}</button>}
            </span>)}
          </nav>
        </div>
        <label className="search drive-search"><Search size={16} />
          <input aria-label="搜索文件" placeholder={folderId ? '搜索当前文件夹' : '搜索云盘'} value={search} onChange={event => {
            setSearch(event.target.value);
            setMenu(undefined);
          }} />
        </label>
      </div>
      <div className="drive-commandbar" role="group" aria-label="文件操作">
        <div className="drive-commands">
          <button className="drive-command drive-upload" disabled={!destinationReady} aria-label="上传文件" title="上传文件"
            onClick={() => picker.current?.click()}><Upload size={17} /><span>上传文件</span></button>
          <input ref={picker} type="file" multiple hidden onChange={event => pick(event.currentTarget)} />
          {'webkitdirectory' in HTMLInputElement.prototype && <>
            <button className="drive-command drive-upload drive-folder-upload" disabled={!destinationReady} title="上传文件夹" aria-label="上传文件夹"
              onClick={() => folderPicker.current?.click()}><FolderUp size={17} /><span>上传文件夹</span></button>
            <input ref={folderPicker} type="file" webkitdirectory="" multiple hidden onChange={event => pick(event.currentTarget)} />
          </>}
          <div className="drive-selected-commands">{fileCommands(selectedEntry)}</div>
        </div>
        <div className="drive-commands">
          <button className="drive-command drive-refresh" aria-label="刷新文件列表" title="刷新文件列表" disabled={loading}
            onClick={() => setRefresh(value => value + 1)}><RefreshCw size={17} className={loading ? 'spinner' : undefined} /></button>
          <button className="drive-command drive-transfers-toggle" title="上传任务" aria-label="上传任务" aria-expanded={showTransfers}
            aria-controls={showTransfers ? 'drive-transfers' : undefined} onClick={() => setShowTransfers(value => !value)}>
            <ListChecks size={18} /><span>上传任务</span>{pendingCount > 0 && <b>{pendingCount}</b>}
          </button>
        </div>
      </div>
      {(error || listError) && <p className="form-error drive-page-error" role="alert">{error || listError}</p>}
      <div className="drive-file-view" data-dragging={dragging} onClick={event => {
        if (event.target instanceof Element && !event.target.closest('.drive-item')) setSelected(undefined);
      }}>
        {visible.length > 0 ? <ul className="drive-file-grid" aria-label="云盘文件">
          {visible.map(entry => {
            const folder = entry.kind === 'folder';
            const detail = folder ? '文件夹' : bytes(entry.size) + ' · ' + roleName[entry.role];
            return <li className="drive-item" key={entry.id} data-drop-target={dragFolder === entry.id} onContextMenu={event => {
              event.preventDefault();
              setSelected(entry.id);
              setMenu(entry.id);
            }} onDragOver={folder ? event => {
              if (!event.dataTransfer.types.includes('Files')) return;
              event.preventDefault();
              event.stopPropagation();
              event.dataTransfer.dropEffect = 'copy';
              setDragging(true);
              setDragFolder(entry.id);
            } : undefined} onDrop={folder ? event => {
              event.stopPropagation();
              drop(event, entry.id);
            } : undefined}>
              <button className="drive-tile" aria-label={entry.name} aria-pressed={selected === entry.id}
                title={entry.name + '\n' + detail + ' · ' + shortDate(entry.createdAt)}
                onClick={() => {
                  if (folder && window.matchMedia('(hover: none)').matches) openEntry(entry);
                  else { setSelected(entry.id); setMenu(undefined); }
                }}
                onDoubleClick={() => openEntry(entry)}
                onKeyDown={event => {
                  if (event.key === 'Enter' && folder) { event.preventDefault(); openEntry(entry); }
                  if (event.key === 'F2') { event.preventDefault(); showAction('rename', entry); }
                  if (event.key === 'Delete') { event.preventDefault(); showAction('delete', entry); }
                }}>
                {folder ? <span className="drive-file-icon folder" aria-hidden="true"><Folder size={49} strokeWidth={1.45} /></span>
                  : <FileIcon name={entry.name} />}
                <strong>{entry.name}</strong>
                <small>{detail}</small>
              </button>
              <button className="drive-command drive-more" title="更多操作" aria-label={'更多操作 ' + entry.name}
                aria-expanded={menu === entry.id} onClick={() => {
                  setSelected(entry.id);
                  setMenu(current => current === entry.id ? undefined : entry.id);
                }}><Ellipsis size={18} /></button>
              {menu === entry.id && <div className="drive-file-menu" role="group" aria-label={entry.name + ' 的操作'}>{fileCommands(entry)}</div>}
            </li>;
          })}
        </ul> : <div className="drive-file-empty">
          {missingFolder ? <><Folder size={32} /><p>此文件夹已删除或不存在</p>
            <button className="button secondary" onClick={() => navigate(null)}>返回云盘</button></>
            : entries ? <><File size={32} /><p>{query ? '没有匹配的项目' : folderId ? '这个文件夹是空的' : '云盘里还没有文件'}</p>
              {!query && <small>把文件或文件夹拖到这里</small>}
            </> : !listError && <><LoaderCircle size={23} className="spinner" /><p>正在读取云盘</p></>}
        </div>}
        {dragging && <div className="drive-drag-indicator" role="status"><Upload size={17} />
          <span>{dropTarget ? '松开上传到「' + dropTarget.name + '」' : '松开以上传文件'}</span>
        </div>}
      </div>
      <div className="drive-status">
        <div>{entries && <span>{visible.length} 个项目</span>}
          {selectedEntry && <span>已选择 1 项 · {selectedEntry.kind === 'folder' ? '文件夹' : bytes(selectedEntry.size)}</span>}
          {reading > 0 && <span role="status">正在读取拖入的内容…</span>}
        </div>
        <span>单文件最大 5 GB</span>
      </div>
      {showTransfers && <TransferList tasks={tasks} retry={retryTask}
        dismiss={id => setTasks(current => current.filter(task => task.id !== id))}
        clear={() => setTasks(current => current.filter(task => task.status !== 'done'))}
        close={() => setShowTransfers(false)} />}
    </section>
    {action && <ManageEntry action={action} close={() => setAction(undefined)} save={name => saveAction(action, name)} />}
  </main>;
}
