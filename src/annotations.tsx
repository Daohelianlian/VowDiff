import { useEffect, useRef, useState } from 'react';
import { ImagePlus, MessageCircle, Pencil, Trash2, X } from 'lucide-react';
import { annotationColors, annotationImageIds, request, roleName, shortTime, stageName } from './model';
import type { AnnotationColor, Comment, Role, Stage, Version } from './model';
import { ReferenceViewer } from './reference-viewer';

const colorLabels: Record<AnnotationColor, string> = { red: '红色', blue: '蓝色', white: '白色' };
const referenceImageLimit = 8;
type DraftImage = { id: string; source?: string };
export type AnnotationAttachments = { images: string[]; keepImages: string[] };

export function markerTone(color: AnnotationColor | undefined, role: Role) {
  return color ?? (role === 'client' ? 'red' : 'teal');
}

export function AnnotationCount({ count }: { count: number }) {
  return count > 0
    ? <span className="photo-annotation-count" role="img" aria-label={count + ' 条批注'}>{count}</span>
    : null;
}

async function prepareReference(file: File) {
  if (!file.type.startsWith('image/') || file.size > 20 * 1024 * 1024) throw new Error();
  const bitmap = await createImageBitmap(file);
  try {
    const scale = Math.min(1, 1280 / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    const context = canvas.getContext('2d');
    if (!context) throw new Error();
    context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    const source = canvas.toDataURL('image/webp', .84);
    if (source.length > 1_400_000 || !source.includes(';base64,')) throw new Error();
    return source;
  } finally {
    bitmap.close();
  }
}

export function AnnotationEditor({ album, token, editing, region, color, role, note, error, saving, onCancel, onColor, onNote, onSave }: {
  album: string; token: string; editing?: Comment; region: boolean; color?: AnnotationColor; role: Role; note: string; error: string; saving: boolean;
  onCancel: () => void; onColor: (color: AnnotationColor) => void; onNote: (text: string) => void;
  onSave: (attachments: AnnotationAttachments) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const picker = useRef<HTMLInputElement>(null);
  const active = useRef(false);
  const queue = useRef(Promise.resolve());
  const nextId = useRef(0);
  const [images, setImages] = useState<DraftImage[]>(() => editing ? annotationImageIds(editing).map(id => ({ id })) : []);
  const slots = useRef(images.length);
  const [imageError, setImageError] = useState('');
  const [preparing, setPreparing] = useState(0);
  useEffect(() => {
    const modal = dialog.current;
    active.current = true;
    modal?.showModal();
    return () => { active.current = false; modal?.close(); };
  }, []);

  function attach(files: File[]) {
    if (!files.length) return;
    const remaining = referenceImageLimit - slots.current;
    const batch = files.slice(0, remaining);
    setImageError(files.length > remaining ? '每条批注最多添加 ' + referenceImageLimit + ' 张参考图。' : '');
    slots.current += batch.length;
    setPreparing(count => count + batch.length);
    for (const file of batch) {
      const id = 'new-' + nextId.current++;
      queue.current = queue.current.then(async () => {
        if (!active.current) return;
        try {
          const source = await prepareReference(file);
          if (active.current) setImages(items => [...items, { id, source }]);
        } catch {
          slots.current--;
          if (active.current) setImageError('有参考图无法读取，请选择 20 MB 以内的图片。');
        } finally {
          if (active.current) setPreparing(count => count - 1);
        }
      });
    }
  }

  return <dialog ref={dialog} className="create-dialog annotation-editor" aria-labelledby="annotation-editor-title"
    onCancel={event => { event.preventDefault(); if (!saving) onCancel(); }}>
    <form onSubmit={event => {
      event.preventDefault();
      if (preparing || saving) return;
      const attachments: AnnotationAttachments = { images: [], keepImages: [] };
      for (const image of images) {
        if (image.source) attachments.images.push(image.source.split(',', 2)[1]);
        else attachments.keepImages.push(image.id);
      }
      onSave(attachments);
    }} onPaste={event => {
      if (saving) return;
      const files = Array.from(event.clipboardData.files).filter(file => file.type.startsWith('image/'));
      if (files.length) { event.preventDefault(); attach(files); }
    }}>
      <div className="editor-heading">
        <h2 id="annotation-editor-title">{editing ? '编辑' : '添加'}{region ? '' : '整图'}批注</h2>
        <button type="button" className="review-icon" disabled={saving} aria-label="关闭批注弹窗" onClick={onCancel}><X size={17} /></button>
      </div>
      <textarea autoFocus={!window.matchMedia('(pointer: coarse)').matches} disabled={saving} value={note} maxLength={1500}
        aria-label="备注内容" placeholder="写下要调整的细节…" onChange={event => onNote(event.target.value)} />
      <div className="editor-image-tools">
        <input ref={picker} type="file" accept="image/*" multiple hidden onChange={event => {
          const files = Array.from(event.target.files ?? []);
          event.target.value = '';
          attach(files);
        }} />
        <button type="button" className="button secondary" disabled={saving || images.length + preparing >= referenceImageLimit} onClick={() => picker.current?.click()}>
          <ImagePlus size={16} />添加参考图
        </button>
        <small aria-live="polite">{preparing ? '正在处理 ' + preparing + ' 张…' : '可直接粘贴 · ' + images.length + '/' + referenceImageLimit}</small>
      </div>
      {images.length > 0 && <div className="editor-image-preview">
        {images.map((image, index) => <div key={image.id}>
          {image.source ? <img src={image.source} alt={'待保存的参考图 ' + (index + 1)} />
            : <AnnotationImage album={album} token={token} id={image.id} number={index + 1} draft />}
          <button type="button" className="review-icon" disabled={saving} aria-label={'移除第 ' + (index + 1) + ' 张参考图'} onClick={() => {
            slots.current--;
            setImages(items => items.filter(item => item.id !== image.id));
            setImageError('');
          }}><X size={14} /></button>
        </div>)}
      </div>}
      {imageError && <p className="form-error" role="alert">{imageError}</p>}
      {region && <div className="annotation-colors" role="group" aria-label="批注颜色">
        <span>线条颜色</span>
        {annotationColors.map(choice => <button key={choice} type="button" className={'color-choice color-' + choice}
          title={colorLabels[choice]} aria-label={colorLabels[choice]} aria-pressed={markerTone(color, role) === choice} disabled={saving}
          onClick={() => onColor(choice)}><i /></button>)}
      </div>}
      {error && <p className="form-error" role="alert">{error}</p>}
      <footer>
        <button type="button" className="button secondary" onClick={onCancel} disabled={saving}>取消</button>
        <button className="button primary" disabled={saving || preparing > 0 || (!note.trim() && !images.length)}>
          {saving ? '保存中…' : editing ? '保存修改' : '保存批注'}
        </button>
      </footer>
    </form>
  </dialog>;
}

function AnnotationImage({ album, token, id, number, draft = false, onView }: {
  album: string; token: string; id: string; number: number; draft?: boolean; onView?: () => void;
}) {
  const [source, setSource] = useState('');
  const [failed, setFailed] = useState(false);
  const [viewing, setViewing] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    let url: string | undefined;
    request('/albums/' + album + '/annotation-images/' + id, token, { signal: controller.signal })
      .then(response => response.blob()).then(blob => {
        if (controller.signal.aborted) return;
        url = URL.createObjectURL(blob);
        setSource(url);
      }).catch(() => { if (!controller.signal.aborted) setFailed(true); });
    return () => {
      controller.abort();
      if (url) URL.revokeObjectURL(url);
    };
  }, [album, id, token]);
  if (!source) return <span className="annotation-image-status">{failed ? '加载失败' : '加载中…'}</span>;
  if (draft) return <img src={source} alt={'已保存的参考图 ' + number} />;
  return <div className="annotation-image-entry">
    <button type="button" className="annotation-image" aria-label={'放大第 ' + number + ' 张参考图'} aria-haspopup="dialog" onClick={() => {
      onView?.();
      setViewing(true);
    }}>
      <img src={source} alt="批注参考图" />
    </button>
    {viewing && <ReferenceViewer source={source} number={number} onClose={() => setViewing(false)} />}
  </div>;
}

export function AnnotationPanel({ album, token, stage, version, selected, error, busy, onClose, onSelect, onEdit, onDelete, onViewImage }: {
  album: string; token: string; stage: Stage; version: Version; selected?: string; error: string; busy: boolean;
  onClose: () => void; onSelect: (comment: Comment) => void; onEdit: (comment: Comment) => void;
  onDelete: (comment: Comment) => void; onViewImage: () => void;
}) {
  const list = useRef<HTMLDivElement>(null);
  const notes = version.comments;
  useEffect(() => {
    if (selected) list.current?.querySelector('[data-annotation="' + selected + '"]')?.scrollIntoView({ block: 'nearest' });
  }, [selected]);

  return <aside id="review-annotations" className="notes-sidebar" aria-label="照片批注">
    <header>
      <div><strong>批注</strong><span>{stageName[stage]} · V{version.number} · {notes.length} 条</span></div>
      <button className="review-icon" aria-label="关闭批注栏" onClick={onClose}><X size={17} /></button>
    </header>
    <div ref={list} className="notes-list" aria-label="批注列表">
      {!notes.length && <div className="notes-empty"><MessageCircle size={22} /><p>还没有批注</p></div>}
      {notes.map((comment, position) => {
        const images = annotationImageIds(comment);
        return <article key={comment.id} data-annotation={comment.id} className={'annotation-row' + (selected === comment.id ? ' selected' : '')}>
          <button className="annotation-select" aria-pressed={selected === comment.id} onClick={() => onSelect(comment)}>
            <span className="annotation-meta">
              {comment.shape
                ? <span className={'annotation-type color-' + markerTone(comment.color, comment.role)}>{position + 1}</span>
                : <span className="annotation-scope">整图</span>}
              <b className={comment.role}>{roleName[comment.role]}</b>
              <time dateTime={comment.createdAt}>{shortTime(comment.createdAt)}</time>
            </span>
            {comment.text && <span className="annotation-excerpt">{comment.text}</span>}
            {comment.replies?.map(reply => <span key={reply.id} className="annotation-history">
              <b className={reply.role}>{roleName[reply.role]}</b>
              <span>{reply.withdrawnAt ? '此回复已撤回' : reply.text}</span>
            </span>)}
          </button>
          <div className="annotation-actions">
            <button className="review-icon annotation-edit" aria-label={'编辑第 ' + (position + 1) + ' 条批注'}
              title="编辑批注" disabled={busy} onClick={() => onEdit(comment)}><Pencil size={15} /></button>
            <button className="review-icon annotation-remove" aria-label={'删除第 ' + (position + 1) + ' 条批注'}
              title="删除批注" disabled={busy} onClick={() => onDelete(comment)}><Trash2 size={15} /></button>
          </div>
          {images.length > 0 && <div className="annotation-images">
            {images.map((id, index) => <AnnotationImage key={id} album={album} token={token} id={id} number={index + 1} onView={onViewImage} />)}
          </div>}
        </article>;
      })}
    </div>
    {error && <div className="notes-actions"><small role="alert">{error}</small></div>}
  </aside>;
}
