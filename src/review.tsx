import { useEffect, useRef, useState } from 'react';
import type { PointerEvent as ReactPointerEvent, RefObject } from 'react';
import {
  ArrowLeft, ChevronLeft, ChevronRight, Circle, Cloud, Columns2, EyeOff, Focus, ImageOff, Maximize, Minimize,
  Link, List, MessageCircle, MessageCirclePlus, Minus, Pause, Pencil, Play, Plus, Square, Unlink, X,
} from 'lucide-react';
import { AnnotationCount, AnnotationEditor, AnnotationPanel, markerTone } from './annotations';
import type { AnnotationAttachments } from './annotations';
import { Thumbnail, useOriginal } from './media';
import { annotationCount, api, errorText, isRegionAnnotation, json, shortTime, stageName, stages } from './model';
import type { Album, AnnotationColor, Comment, Photo, RegionAnnotation, Session, Shape, Stage, StrokePoint, Version } from './model';
import { ThemeToggle } from './theme';

type Point = { x: number; y: number };
type View = Point & { zoom: number };
type Side = 'left' | 'right';
type Views = Record<Side, View>;
type Tool = Shape['kind'] | 'move';
type EditorTarget = { photoId: string; versionId: string; shape: Shape | null; comment?: Comment };
const fit: View = { x: 0, y: 0, zoom: 1 };
const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));
const commentsPath = (album: string, photo: string, version: string) =>
  '/albums/' + album + '/photos/' + photo + '/versions/' + version + '/comments';
const defaultPanelsOpen = () => !window.matchMedia('(max-width: 740px), (pointer: coarse) and (hover: none)').matches;

type Gesture = {
  pointer: number; anchor: Point; view: View; bounds: DOMRect;
  shape?: Shape['kind'];
  points?: StrokePoint[];
};
type PinchGesture = {
  pointers: [number, number]; bounds: DOMRect; view: View; center: Point; distance: number;
};

function shapeFrom(anchor: Point, end: Point, kind: 'box' | 'ellipse'): Shape {
  return { kind, x: Math.min(anchor.x, end.x), y: Math.min(anchor.y, end.y), width: Math.abs(end.x - anchor.x), height: Math.abs(end.y - anchor.y) };
}

function relativePoint(x: number, y: number, bounds: DOMRect): Point {
  return { x: clamp((x - bounds.left) / bounds.width, 0, 1), y: clamp((y - bounds.top) / bounds.height, 0, 1) };
}

function pinchGeometry(first: Point, second: Point, bounds: DOMRect) {
  return {
    center: {
      x: ((first.x + second.x) / 2 - bounds.left) / bounds.width - .5,
      y: ((first.y + second.y) / 2 - bounds.top) / bounds.height - .5,
    },
    distance: Math.max(1, Math.hypot(first.x - second.x, first.y - second.y)),
  };
}

function strokePoint({ x, y }: Point): StrokePoint {
  return [Math.round(x * 10000) / 10000, Math.round(y * 10000) / 10000];
}

function strokeFrom(active: Gesture, point: Point): Shape | null {
  const next = strokePoint(point);
  let points = active.points!;
  const last = points.at(-1)!;
  if (last[0] !== next[0] || last[1] !== next[1]) {
    if (points.length >= 384) points = points.filter((_, index) => index % 2 === 0);
    points = active.points = [...points, next];
  }
  if (points.length < 2) return null;
  const xs = points.map(point => point[0]);
  const ys = points.map(point => point[1]);
  const x = Math.min(...xs);
  const y = Math.min(...ys);
  const width = Math.max(.002, Math.max(...xs) - x);
  const height = Math.max(.002, Math.max(...ys) - y);
  return { kind: 'pen', points, x: Math.min(x, 1 - width), y: Math.min(y, 1 - height), width, height };
}

function ImageStage({ album, version, session, side, view, viewRef, setView, tool, focused, focus, drafts, draftShape, color, selectedComment, showMarkers, selectMarker }: {
  album: string; version: Version; session: Session; side: Side; view: View; viewRef: RefObject<Views>; setView: (side: Side, view: View) => void;
  tool: Tool; focused: boolean; focus: () => void; drafts: (shape: Shape | null, finished: boolean) => void;
  draftShape: Shape | null; color?: AnnotationColor; selectedComment?: string; showMarkers: boolean; selectMarker: (comment: RegionAnnotation) => void;
}) {
  const stage = useRef<HTMLDivElement>(null);
  const frame = useRef<HTMLDivElement>(null);
  const gesture = useRef<Gesture | null>(null);
  const touches = useRef(new Map<number, Point>());
  const pinch = useRef<PinchGesture | null>(null);
  const suppressPointerClick = useRef(false);
  const [dimensions, setDimensions] = useState({ width: 0, height: 0 });
  const [retry, setRetry] = useState(0);
  const original = useOriginal(album, version, session.token, retry);
  const src = original.phase === 'ready' ? original.url : undefined;
  const scale = Math.min(dimensions.width / version.width, dimensions.height / version.height);
  const imageWidth = version.width * scale * view.zoom;
  const imageHeight = version.height * scale * view.zoom;
  const imageLeft = dimensions.width * (.5 + view.x) - imageWidth / 2;
  const imageTop = dimensions.height * (.5 + view.y) - imageHeight / 2;
  const stageClass = tool !== 'move' && focused ? ' drawing' : view.zoom > 1 ? ' panning' : '';
  const percent = original.phase === 'loading' && original.total
    ? Math.min(100, Math.floor(100 * original.loaded / original.total)) : undefined;

  function markerPosition(shape: Shape) {
    return {
      left: imageLeft + shape.x * imageWidth,
      top: imageTop + shape.y * imageHeight,
      width: shape.width * imageWidth, height: shape.height * imageHeight,
    };
  }

  function strokeLine(shape: Shape) {
    if (shape.kind !== 'pen') return null;
    const points = shape.points.map(([x, y]) => [(x - shape.x) * imageWidth, (y - shape.y) * imageHeight].join(',')).join(' ');
    return <svg className="marker-stroke" aria-hidden="true">
      <polyline points={points} />
      <polyline className="marker-stroke-hit" points={points} />
    </svg>;
  }

  useEffect(() => {
    if (!stage.current) return;
    const observer = new ResizeObserver(entries => {
      const { width, height } = entries[0].contentRect;
      setDimensions({ width, height });
    });
    observer.observe(stage.current);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    const element = stage.current;
    if (!element) return;
    function wheel(event: WheelEvent) {
      event.preventDefault();
      if (gesture.current?.shape) return;
      const bounds = element!.getBoundingClientRect();
      const current = viewRef.current[side];
      const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? bounds.height : 1;
      const zoom = clamp(current.zoom * Math.exp(-clamp(event.deltaY * unit, -160, 160) * .0009), 1, 12);
      if (zoom === 1) return setView(side, fit);
      const ratio = zoom / current.zoom;
      const pointerX = (event.clientX - bounds.left) / bounds.width - .5;
      const pointerY = (event.clientY - bounds.top) / bounds.height - .5;
      setView(side, { zoom, x: pointerX + (current.x - pointerX) * ratio, y: pointerY + (current.y - pointerY) * ratio });
    }
    element.addEventListener('wheel', wheel, { passive: false });
    return () => element.removeEventListener('wheel', wheel);
  }, [setView, side, viewRef]);

  function beginPinch(element: HTMLDivElement) {
    const [first, second] = touches.current.entries();
    if (!first || !second) return;
    const bounds = element.getBoundingClientRect();
    pinch.current = { pointers: [first[0], second[0]], bounds, view: viewRef.current[side], ...pinchGeometry(first[1], second[1], bounds) };
    for (const pointer of touches.current.keys()) {
      if (!element.hasPointerCapture(pointer)) element.setPointerCapture(pointer);
    }
  }

  function pointerDown(event: ReactPointerEvent<HTMLDivElement>) {
    if (event.button !== 0 || !frame.current || !stage.current || !src) return;
    const onButton = event.target instanceof Element && event.target.closest('button');
    if (!touches.current.size) suppressPointerClick.current = false;
    if (event.pointerType === 'touch') {
      touches.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
      if (touches.current.size > 1) {
        suppressPointerClick.current = true;
        if (gesture.current?.shape) drafts(null, false);
        gesture.current = null;
        focus();
        beginPinch(event.currentTarget);
        return;
      }
      if (!onButton) event.currentTarget.setPointerCapture(event.pointerId);
    }
    if (onButton) return;
    focus();
    const canDraw = focused && tool !== 'move';
    const bounds = (canDraw ? frame.current : stage.current).getBoundingClientRect();
    const anchor = relativePoint(event.clientX, event.clientY, bounds);
    if (canDraw && (event.clientX < bounds.left || event.clientX > bounds.right || event.clientY < bounds.top || event.clientY > bounds.bottom)) return;
    if (!canDraw && viewRef.current[side].zoom <= 1) return;
    gesture.current = { pointer: event.pointerId, anchor, view: viewRef.current[side], bounds,
      shape: canDraw ? tool : undefined, points: canDraw && tool === 'pen' ? [strokePoint(anchor)] : undefined };
    if (!event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.setPointerCapture(event.pointerId);
  }

  function pointerMove(event: ReactPointerEvent<HTMLDivElement>) {
    if (touches.current.has(event.pointerId)) {
      touches.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
      const active = pinch.current;
      if (active) {
        const [first, second] = active.pointers;
        const { center, distance } = pinchGeometry(touches.current.get(first)!, touches.current.get(second)!, active.bounds);
        const zoom = clamp(active.view.zoom * distance / active.distance, 1, 12);
        const ratio = zoom / active.view.zoom;
        setView(side, {
          zoom,
          x: center.x + (active.view.x - active.center.x) * ratio,
          y: center.y + (active.view.y - active.center.y) * ratio,
        });
        return;
      }
    }
    const active = gesture.current;
    if (!active || active.pointer !== event.pointerId) return;
    const end = relativePoint(event.clientX, event.clientY, active.bounds);
    if (active.shape) return drafts(active.shape === 'pen' ? strokeFrom(active, end) : shapeFrom(active.anchor, end, active.shape), false);
    setView(side, { zoom: active.view.zoom, x: active.view.x + end.x - active.anchor.x, y: active.view.y + end.y - active.anchor.y });
  }

  function pointerEnd(event: ReactPointerEvent<HTMLDivElement>, cancelled = false) {
    if (touches.current.delete(event.pointerId) && pinch.current) {
      if (touches.current.size > 1) {
        beginPinch(event.currentTarget);
      } else {
        pinch.current = null;
        const [remaining] = touches.current.entries();
        const current = viewRef.current[side];
        if (remaining && !cancelled && current.zoom > 1) {
          const bounds = event.currentTarget.getBoundingClientRect();
          gesture.current = { pointer: remaining[0], anchor: relativePoint(remaining[1].x, remaining[1].y, bounds), view: current, bounds };
        }
      }
      return;
    }
    const active = gesture.current;
    if (!active || active.pointer !== event.pointerId) return;
    gesture.current = null;
    if (!active.shape) return;
    const end = relativePoint(event.clientX, event.clientY, active.bounds);
    const shape = active.shape === 'pen' ? strokeFrom(active, end) : shapeFrom(active.anchor, end, active.shape);
    drafts(!cancelled && shape && (shape.kind === 'pen' || (shape.width >= .003 && shape.height >= .003)) ? shape : null, true);
  }

  return (
    <div className={'image-stage' + stageClass} ref={stage} onPointerDown={pointerDown} onPointerMove={pointerMove}
      onPointerUp={pointerEndEvent => pointerEnd(pointerEndEvent)} onPointerCancel={event => pointerEnd(event, true)}
      onClickCapture={event => {
        if (suppressPointerClick.current && event.detail > 0) { event.preventDefault(); event.stopPropagation(); }
      }}>
      {!src && (original.phase === 'failed' ? <div className="original-loading" role="alert">
        <ImageOff size={23} /><strong>原尺寸照片加载失败</strong><button onClick={() => setRetry(retry + 1)}>重试</button>
      </div> : <div className="original-loading" role="status">
        <strong>{original.phase === 'decoding' ? '正在解码原尺寸照片' : '正在加载原尺寸照片'}</strong>
        <progress aria-label={version.file + ' 原尺寸下载进度'} max={100} value={original.phase === 'decoding' ? 100 : percent} />
        <span>{original.phase === 'loading' && original.total
          ? (original.loaded / 1_000_000).toFixed(1) + ' / ' + (original.total / 1_000_000).toFixed(1) + ' MB · ' + percent + '%'
          : original.phase === 'loading' && original.loaded ? (original.loaded / 1_000_000).toFixed(1) + ' MB' : version.file}</span>
      </div>)}
      {src && scale > 0 && <>
        <div className="image-frame" ref={frame} style={{ width: imageWidth, height: imageHeight, left: imageLeft, top: imageTop }}>
          <img src={src} alt={version.file} draggable={false} />
        </div>
        <div className="marker-layer">
          {showMarkers && version.comments.map((comment, index) => {
            if (!isRegionAnnotation(comment)) return null;
            const position = markerPosition(comment.shape);
            const tiny = Math.max(position.width, position.height) < 5;
            return <button key={comment.id} type="button"
              className={'marker color-' + markerTone(comment.color, comment.role) + ' ' + (tiny ? 'marker-point' : comment.shape.kind)
                + (selectedComment === comment.id ? ' marker-selected' : '')}
              style={tiny ? { left: position.left + position.width / 2, top: position.top + position.height / 2 } : position}
              aria-label={'定位第 ' + (index + 1) + ' 条批注'} tabIndex={tool === 'move' ? 0 : -1}
              onClick={() => selectMarker(comment)}>
              {!tiny && strokeLine(comment.shape)}
            </button>;
          })}
          {draftShape && <span aria-hidden="true" className={'marker draft-marker color-' + markerTone(color, session.role) + ' ' + draftShape.kind}
            style={markerPosition(draftShape)}>{strokeLine(draftShape)}</span>}
        </div>
      </>}
    </div>
  );
}

export function Review({ album, photos, photo, scope, session, onSelect, onClose, onDrive, onComment, onRemoveComment }: {
  album: Album; photos: Photo[]; photo: Photo; scope: Stage; session: Session;
  onSelect: (photoId: string) => void; onClose: () => void; onDrive: () => void;
  onComment: (photoId: string, versionId: string, comment: Comment) => void;
  onRemoveComment: (photoId: string, versionId: string, commentId: string) => void;
}) {
  const shell = useRef<HTMLDivElement>(null);
  const activeThumb = useRef<HTMLButtonElement>(null);
  const [comparison, setComparison] = useState<Stage>();
  const [synchronized, setSynchronized] = useState(true);
  const syncRef = useRef(true);
  const [versionChoices, setVersionChoices] = useState<Partial<Record<Stage, string>>>({});
  const [focusedSide, setFocusedSide] = useState<Side>('right');
  const [tool, setTool] = useState<Tool>('move');
  const [draftShape, setDraftShape] = useState<Shape | null>(null);
  const [color, setColor] = useState<AnnotationColor>();
  const [note, setNote] = useState('');
  const [noteError, setNoteError] = useState('');
  const [actionError, setActionError] = useState('');
  const [posting, setPosting] = useState(false);
  const [managing, setManaging] = useState(false);
  const [selectedComment, setSelectedComment] = useState<string>();
  const [editor, setEditor] = useState<EditorTarget>();
  const [markedOnly, setMarkedOnly] = useState(false);
  const [stripOpen, setStripOpen] = useState(defaultPanelsOpen);
  const [notesOpen, setNotesOpen] = useState(defaultPanelsOpen);
  const [locationRequest, setLocationRequest] = useState<{ target: Side; shape: Shape; version: Version }>();
  const [markers, setMarkers] = useState(true);
  const [fullScreen, setFullScreen] = useState(false);
  const [playing, setPlaying] = useState(false);
  const [views, setRenderedViews] = useState<Views>({ left: fit, right: fit });
  const viewRef = useRef<Views>({ left: fit, right: fit });
  const frameId = useRef(0);
  const editorRevision = useRef(0);
  const index = photos.findIndex(item => item.id === photo.id);
  const comparisonOptions = stages.filter(stage => stage !== scope);
  const canCompare = comparisonOptions.some(stage => photo.versions[stage]?.length);
  function versionFor(stage: Stage | undefined) {
    if (!stage) return undefined;
    const versions = photo.versions[stage];
    return versions?.find(item => item.id === versionChoices[stage]) ?? versions?.[0];
  }
  const leftVersion = versionFor(comparison);
  const rightVersion = versionFor(scope);
  const side: Side = focusedSide === 'left' && leftVersion ? 'left' : 'right';
  const activeStage = side === 'left' ? comparison! : scope;
  const activeVersion = side === 'left' ? leftVersion! : rightVersion!;
  const noteCount = annotationCount(activeVersion);
  const thumbnails = markedOnly ? photos.filter(item => annotationCount(item.versions[scope]?.[0])) : photos;

  const setView = useRef((target: Side, value: View) => {
    const limit = value.zoom === 1 ? 0 : value.zoom * .55;
    const next = { zoom: value.zoom, x: clamp(value.x, -limit, limit), y: clamp(value.y, -limit, limit) };
    viewRef.current = syncRef.current ? { left: next, right: next } : { ...viewRef.current, [target]: next };
    if (!frameId.current) frameId.current = requestAnimationFrame(() => {
      frameId.current = 0;
      setRenderedViews(viewRef.current);
    });
  }).current;

  function resetDraft() {
    editorRevision.current++;
    setTool('move');
    setDraftShape(null);
    setColor(undefined);
    setSelectedComment(undefined);
    setEditor(undefined);
    setNote('');
    setNoteError('');
    setActionError('');
    setLocationRequest(undefined);
  }

  useEffect(() => () => cancelAnimationFrame(frameId.current), []);
  useEffect(() => {
    setView('left', fit);
    setView('right', fit);
    setVersionChoices({});
    setFocusedSide('right');
    resetDraft();
  }, [photo.id, setView]);

  useEffect(() => {
    activeThumb.current?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [photo.id, stripOpen, markedOnly]);

  useEffect(() => {
    if (!locationRequest) return;
    const { target, shape, version } = locationRequest;
    const id = requestAnimationFrame(() => {
      const bounds = shell.current?.querySelector('[data-review-side="' + target + '"] .image-stage')?.getBoundingClientRect();
      if (!bounds?.width || !bounds.height) return;
      const scale = Math.min(bounds.width / version.width, bounds.height / version.height);
      const width = version.width * scale;
      const height = version.height * scale;
      const zoom = clamp(Math.min(.68 * bounds.width / (width * shape.width), .63 * bounds.height / (height * shape.height)), 1.1, 9);
      setView(target, {
        zoom, x: (.5 - shape.x - shape.width / 2) * width / bounds.width * zoom,
        y: (.5 - shape.y - shape.height / 2) * height / bounds.height * zoom,
      });
    });
    return () => cancelAnimationFrame(id);
  }, [locationRequest, setView]);

  useEffect(() => {
    const fullscreenChanged = () => setFullScreen(document.fullscreenElement === shell.current);
    document.addEventListener('fullscreenchange', fullscreenChanged);
    return () => document.removeEventListener('fullscreenchange', fullscreenChanged);
  }, []);

  function step(delta: number) {
    const next = photos[index + delta];
    if (next) {
      setPlaying(false);
      onSelect(next.id);
    }
  }

  useEffect(() => {
    if (!playing) return;
    const next = photos[index + 1];
    if (!next) { setPlaying(false); return; }
    const timer = window.setTimeout(() => onSelect(next.id), 4500);
    return () => window.clearTimeout(timer);
  }, [playing, photos, index, onSelect]);

  useEffect(() => {
    function keys(event: KeyboardEvent) {
      if (editor || shell.current?.querySelector('dialog[open]') || event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey) return;
      if (event.key === 'Escape' && !document.fullscreenElement) {
        if (fullScreen) setFullScreen(false);
        else if (tool !== 'move') resetDraft();
        else onClose();
        return;
      }
      if (event.target instanceof HTMLElement && event.target.closest('input, textarea, select, [contenteditable]')) return;
      const delta = ['ArrowLeft', 'ArrowUp'].includes(event.key) ? -1 : ['ArrowRight', 'ArrowDown'].includes(event.key) ? 1 : 0;
      if (delta) { event.preventDefault(); step(delta); }
    }
    window.addEventListener('keydown', keys);
    return () => window.removeEventListener('keydown', keys);
  });

  function focusPane(target: Side) {
    if (target !== side) {
      resetDraft();
      setFocusedSide(target);
    }
  }

  function chooseComparison(stage: Stage | undefined) {
    focusPane('right');
    if (!syncRef.current) setView('left', fit);
    setComparison(stage);
  }

  function toggleSynchronization() {
    const next = !syncRef.current;
    syncRef.current = next;
    setSynchronized(next);
    if (next) setView(side, viewRef.current[side]);
  }

  function changeTool(next: Tool) {
    setPlaying(false);
    const enabled = tool !== next;
    resetDraft();
    setTool(enabled ? next : 'move');
    setMarkers(true);
  }

  function closeNotes() {
    resetDraft();
    setNotesOpen(false);
  }

  function selectAnnotation(comment: Comment, target: Side, version: Version) {
    setPlaying(false);
    if (target !== side || tool !== 'move') resetDraft();
    setFocusedSide(target);
    setSelectedComment(comment.id);
    setNotesOpen(true);
    if (comment.shape) {
      setMarkers(true);
      setLocationRequest({ target, shape: comment.shape, version });
    } else {
      setLocationRequest(undefined);
    }
  }

  function draft(shape: Shape | null, finished: boolean) {
    setDraftShape(shape);
    if (shape && finished && activeVersion) {
      setTool('move');
      setEditor({ photoId: photo.id, versionId: activeVersion.id, shape });
    }
  }

  function addAnnotation() {
    if (!activeVersion || posting || managing) return;
    resetDraft();
    setPlaying(false);
    setEditor({ photoId: photo.id, versionId: activeVersion.id, shape: null });
  }

  function editAnnotation(comment: Comment) {
    if (!activeVersion || posting || managing) return;
    resetDraft();
    setPlaying(false);
    setSelectedComment(comment.id);
    setNote(comment.text);
    setColor(comment.shape ? comment.color : undefined);
    setEditor({ photoId: photo.id, versionId: activeVersion.id, shape: comment.shape ?? null, comment });
  }

  async function saveNote({ images, keepImages }: AnnotationAttachments) {
    if (!editor || posting || managing || (!note.trim() && !images.length && !keepImages.length)) return;
    const { photoId, versionId, shape, comment: existing } = editor;
    const revision = editorRevision.current;
    setPosting(true);
    setNoteError('');
    try {
      const route = commentsPath(album.id, photoId, versionId);
      const content = { text: note, color, images };
      const comment = existing
        ? await api<Comment>(route + '/' + existing.id, session.token, {
          ...json({ ...content, keepImages, revision: existing.revision ?? null }), method: 'PATCH',
        })
        : await api<Comment>(route, session.token, json({ ...content, shape }));
      onComment(photoId, versionId, comment);
      if (editorRevision.current === revision) {
        setNote(''); setDraftShape(null); setEditor(undefined); setSelectedComment(comment.id);
        if (!shape) setNotesOpen(true);
      }
    } catch (error) {
      if (editorRevision.current === revision) setNoteError(errorText(error));
    } finally {
      setPosting(false);
    }
  }

  async function deleteAnnotation(comment: Comment) {
    if (!activeVersion || posting || managing) return;
    const editor = editorRevision.current;
    const photoId = photo.id;
    const versionId = activeVersion.id;
    const target = commentsPath(album.id, photoId, versionId) + '/' + comment.id;
    setManaging(true);
    setActionError('');
    try {
      await api(target, session.token, { method: 'DELETE' });
      onRemoveComment(photoId, versionId, comment.id);
      if (editorRevision.current === editor && selectedComment === comment.id) setSelectedComment(undefined);
    } catch (error) {
      if (editorRevision.current === editor) setActionError(errorText(error));
    } finally {
      setManaging(false);
    }
  }

  async function toggleFullscreen() {
    try {
      if (document.fullscreenElement) await document.exitFullscreen();
      else if (fullScreen) setFullScreen(false);
      else if (shell.current?.requestFullscreen) await shell.current.requestFullscreen();
      else setFullScreen(true);
    } catch {
      setFullScreen(!fullScreen);
    }
  }

  function renderPane(target: Side, stage: Stage, version: Version | undefined) {
    return (
      <section key={target} className="review-pane" aria-label={stageName[stage]} data-review-side={target}>
        {version ? <ImageStage key={version.id} album={album.id} version={version} session={session} side={target} view={views[target]} viewRef={viewRef} setView={setView}
          tool={tool} focused={side === target} focus={() => focusPane(target)} drafts={draft} draftShape={side === target ? draftShape : null}
          color={color} selectedComment={selectedComment} showMarkers={markers}
          selectMarker={comment => selectAnnotation(comment, target, version)} /> : (
          <div className="stage-status empty-stage"><ImageOff size={23} /><span>暂无{stageName[stage]}</span></div>
        )}
      </section>
    );
  }

  function renderVersionControl(target: Side, stage: Stage, version: Version | undefined) {
    return <div className="review-version">
      <button type="button" className={'review-stage-button tone-' + stage} disabled={!version}
        onClick={() => focusPane(target)} aria-pressed={side === target}>
        <span />{stageName[stage]}
      </button>
      {version && <select aria-label={stageName[stage] + '历史版本'} value={versionChoices[stage] ?? ''} onChange={event => {
        const selectedVersion = event.target.value || undefined;
        resetDraft();
        setFocusedSide(target);
        setVersionChoices(previous => ({ ...previous, [stage]: selectedVersion }));
      }}>
        {photo.versions[stage]!.map((item, position) => <option key={item.id} value={position === 0 ? '' : item.id}>
          {'V' + item.number + (position === 0 ? ' 最新' : ' · ' + shortTime(item.createdAt))}
        </option>)}
      </select>}
    </div>;
  }

  const zoomBy = (factor: number) => {
    const current = viewRef.current[side];
    const zoom = clamp(current.zoom * factor, 1, 12);
    const ratio = zoom / current.zoom;
    setView(side, { zoom, x: current.x * ratio, y: current.y * ratio });
  };

  return (
    <div ref={shell} className={'review-shell' + (fullScreen ? ' fullscreen' : '')} aria-label="照片审阅">
      <header className="review-header">
        <button className="review-icon" aria-label="返回照片列表" title="返回照片列表" onClick={onClose}><ArrowLeft size={20} /></button>
        <div className="review-title"><strong>{photo.label}</strong><span>{album.name} / {stageName[scope]}</span></div>
        <div className="review-header-actions">
          <button className="review-button review-drive" aria-label="打开云盘" title="打开云盘" onClick={onDrive}><Cloud size={18} /><span>云盘</span></button>
          <ThemeToggle className="review-icon" />
          <button className="review-icon" onClick={toggleFullscreen} aria-label={fullScreen ? '退出全屏' : '全屏预览'} title={fullScreen ? '退出全屏' : '全屏预览'}>
            {fullScreen ? <Minimize size={19} /> : <Maximize size={19} />}
          </button>
        </div>
      </header>

      <div className="review-toolbar">
        <div className="review-group compare-controls">
          <Columns2 size={17} />
          <select aria-label="对比图" value={comparison ?? ''} disabled={!canCompare && !comparison}
            title={canCompare || comparison ? '选择同一张照片的对比阶段' : '这张照片暂无其他阶段'}
            onChange={event => chooseComparison((event.target.value || undefined) as Stage | undefined)}>
            <option value="">{comparison ? '关闭对比' : '添加对比'}</option>
            {comparisonOptions.map(stage => <option key={stage} value={stage}
              disabled={comparison !== stage && !photo.versions[stage]?.length}>{stageName[stage]}</option>)}
          </select>
          {comparison && <button className="review-icon" aria-label="移除对比图" title="移除对比图" onClick={() => chooseComparison(undefined)}><X size={16} /></button>}
          {comparison && <button className="review-icon" aria-label="同步缩放和位置" title="同步缩放和位置"
            aria-pressed={synchronized} onClick={toggleSynchronization}>{synchronized ? <Link size={16} /> : <Unlink size={16} />}</button>}
        </div>
        <div className="review-group zoom-controls" aria-label="同步缩放">
          <button className="review-icon" aria-label="缩小" title="缩小" onClick={() => zoomBy(1 / 1.08)}><Minus size={16} /></button>
          <button className="review-button zoom-value" aria-label="恢复适合窗口" title="恢复适合窗口" onClick={() => setView(side, fit)}>{Math.round(views[side].zoom * 100)}%</button>
          <button className="review-icon" aria-label="放大" title="放大" onClick={() => zoomBy(1.08)}><Plus size={16} /></button>
          <button className="review-icon reset-zoom" aria-label="适合窗口" title="适合窗口" onClick={() => setView(side, fit)}><Focus size={16} /></button>
        </div>
        <div className="review-group note-controls" aria-label="批注工具">
          <button type="button" className="review-button add-annotation" title="添加整图批注" disabled={!activeVersion || posting || managing}
            onClick={addAnnotation}><MessageCirclePlus size={16} />添加批注</button>
          <button className="review-icon" aria-label="方框批注" title="方框批注" aria-pressed={tool === 'box'} onClick={() => changeTool('box')}><Square size={17} /></button>
          <button className="review-icon" aria-label="圈选批注" title="圈选批注" aria-pressed={tool === 'ellipse'} onClick={() => changeTool('ellipse')}><Circle size={17} /></button>
          <button className="review-icon" aria-label="画笔批注" title="画笔批注" aria-pressed={tool === 'pen'} onClick={() => changeTool('pen')}><Pencil size={17} /></button>
          <button className="review-icon" aria-label={markers ? '隐藏批注标记' : '显示批注标记'} title={markers ? '隐藏批注标记' : '显示批注标记'} aria-pressed={!markers} onClick={() => setMarkers(!markers)}><EyeOff size={17} /></button>
        </div>
      </div>

      <div className={'review-body' + (stripOpen ? ' review-has-strip' : '')}>
        {stripOpen && <nav id="review-thumbnails" className="review-strip" aria-label={stageName[scope] + '缩略图'}>
          <div className="review-strip-filter"><button type="button" aria-pressed={markedOnly} onClick={() => setMarkedOnly(!markedOnly)}>仅有批注</button></div>
          {!thumbnails.length && <p className="review-strip-empty">暂无批注照片</p>}
          {thumbnails.map(item => {
            const version = item.versions[scope]![0];
            const count = annotationCount(version);
            return <button key={item.id} ref={item.id === photo.id ? activeThumb : undefined}
              aria-current={item.id === photo.id ? 'true' : undefined} aria-label={'查看 ' + item.label}
              aria-description={count > 0 ? count + ' 条批注' : undefined} title={version.file} onClick={() => {
                setPlaying(false); onSelect(item.id);
              }}>
              <Thumbnail album={album.id} version={version} token={session.token} lazy />
              <span className="review-thumb-caption"><AnnotationCount count={count} /><span>{version.file}</span></span>
            </button>;
          })}
        </nav>}
        <div className="review-canvases">
          {comparison && renderPane('left', comparison, leftVersion)}
          {renderPane('right', scope, rightVersion)}
        </div>
        {notesOpen && activeVersion && <AnnotationPanel album={album.id} token={session.token}
          stage={activeStage} version={activeVersion} selected={selectedComment} error={actionError} busy={posting || managing}
          onClose={closeNotes} onSelect={comment => selectAnnotation(comment, side, activeVersion)}
          onEdit={editAnnotation} onDelete={deleteAnnotation} onViewImage={() => setPlaying(false)} />}
      </div>
      {editor && <AnnotationEditor album={album.id} token={session.token} editing={editor.comment} region={editor.shape !== null} color={color} role={editor.comment?.role ?? session.role} note={note}
        error={noteError} saving={posting} onCancel={resetDraft} onColor={setColor} onNote={setNote} onSave={saveNote} />}
      <footer className="review-footer">
        <div className="review-footer-meta">
          <div className="review-panel-controls" role="group" aria-label="预览侧栏">
            <button type="button" className="review-button" aria-expanded={stripOpen} aria-controls="review-thumbnails"
              onClick={() => setStripOpen(open => !open)}><List size={16} /><span>列表</span></button>
            <button type="button" className="review-button notes-toggle" aria-expanded={notesOpen} aria-controls="review-annotations"
              onClick={() => {
                setPlaying(false);
                if (notesOpen) closeNotes();
                else setNotesOpen(true);
              }}><MessageCircle size={16} /><span>批注</span>{noteCount > 0 && <b>{noteCount}</b>}</button>
          </div>
          <span className="review-footer-filename" title={rightVersion?.file}>{rightVersion?.file}</span>
          <small className="review-shortcuts">滚轮缩放 · 方向键切换</small>
        </div>
        <div className="review-pagination" role="group" aria-label="照片浏览">
          <button className="review-icon" onClick={() => step(-1)} aria-disabled={index < 1} aria-label="上一张"><ChevronLeft size={18} /></button>
          <span>{index + 1} / {photos.length}</span>
          <button className="review-icon" onClick={() => step(1)} aria-disabled={index >= photos.length - 1} aria-label="下一张"><ChevronRight size={18} /></button>
          {photos.length > 1 && <button className="review-icon"
            aria-label={playing ? '暂停幻灯片' : '自动播放'} title={playing ? '暂停幻灯片' : '自动播放'}
            onClick={() => {
              if (!playing) {
                resetDraft();
                if (index >= photos.length - 1) onSelect(photos[0].id);
              }
              setPlaying(!playing);
            }}>
            {playing ? <Pause size={16} /> : <Play size={16} />}
          </button>}
        </div>
        <div className="review-footer-versions" role="group" aria-label="照片版本">
          {comparison && renderVersionControl('left', comparison, leftVersion)}
          {renderVersionControl('right', scope, rightVersion)}
        </div>
      </footer>
    </div>
  );
}

