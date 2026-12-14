import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { PointerEvent } from 'react';
import { Minus, Plus, X } from 'lucide-react';

type Point = { x: number; y: number };
type Size = { width: number; height: number };
type View = Point & { zoom: number };
type Tap = Point & { time: number };

const fit: View = { x: 0, y: 0, zoom: 1 };
const maxZoom = 8;
const zoomStep = 1.25;
const origin: Point = { x: 0, y: 0 };
const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));
const distance = (a: Point, b: Point) => Math.hypot(a.x - b.x, a.y - b.y);
const midpoint = (a: Point, b: Point) => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });

function fittedSize(image: Size, viewport: Size): Size {
  if (!image.width || !image.height) return image;
  const scale = Math.min(1, viewport.width / image.width, viewport.height / image.height);
  return { width: image.width * scale, height: image.height * scale };
}

function constrain(view: View, image: Size, viewport: Size): View {
  if (view.zoom === 1) return fit;
  const limitX = Math.max(0, (image.width * view.zoom - viewport.width) / 2);
  const limitY = Math.max(0, (image.height * view.zoom - viewport.height) / 2);
  return { zoom: view.zoom, x: clamp(view.x, -limitX, limitX), y: clamp(view.y, -limitY, limitY) };
}

function zoomAt(view: View, target: number, from: Point = origin, to: Point = from): View {
  const zoom = clamp(target, 1, maxZoom);
  const ratio = zoom / view.zoom;
  return { zoom, x: to.x + (view.x - from.x) * ratio, y: to.y + (view.y - from.y) * ratio };
}

function fromStageCenter(element: HTMLElement, point: Point): Point {
  const bounds = element.getBoundingClientRect();
  return { x: point.x - bounds.left - bounds.width / 2, y: point.y - bounds.top - bounds.height / 2 };
}

export function ReferenceViewer({ source, number, onClose }: { source: string; number: number; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const stage = useRef<HTMLDivElement>(null);
  const pointers = useRef(new Map<number, Point>());
  const press = useRef<Tap | null>(null);
  const lastTap = useRef<Tap | null>(null);
  const [viewport, setViewport] = useState<Size>({ width: 0, height: 0 });
  const [image, setImage] = useState<Size>({ width: 0, height: 0 });
  const [view, setView] = useState(fit);
  const [failed, setFailed] = useState(false);
  const fitted = fittedSize(image, viewport);
  const ready = fitted.width > 0 && fitted.height > 0 && !failed;
  const { x, y, zoom } = constrain(view, fitted, viewport);

  useLayoutEffect(() => {
    const modal = dialog.current;
    const element = stage.current;
    if (!modal || !element) return;
    modal.showModal();
    const observer = new ResizeObserver(([entry]) => {
      const { width, height } = entry.contentRect;
      setViewport({ width, height });
    });
    observer.observe(element);
    return () => {
      observer.disconnect();
      modal.close();
    };
  }, []);

  const updateView = useCallback((update: (current: View) => View) => {
    if (!ready) return;
    const fitted = fittedSize(image, viewport);
    setView(previous => {
      const next = constrain(update(constrain(previous, fitted, viewport)), fitted, viewport);
      return next.zoom === previous.zoom && next.x === previous.x && next.y === previous.y ? previous : next;
    });
  }, [image, ready, viewport]);

  const zoomBy = useCallback((factor: number) => {
    updateView(current => zoomAt(current, current.zoom * factor));
  }, [updateView]);

  useEffect(() => {
    const element = stage.current;
    if (!element) return;
    const wheel = (event: WheelEvent) => {
      event.preventDefault();
      const anchor = fromStageCenter(element, { x: event.clientX, y: event.clientY });
      const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? element.clientHeight : 1;
      const factor = Math.exp(-clamp(event.deltaY * unit, -160, 160) * .002);
      updateView(current => zoomAt(current, current.zoom * factor, anchor));
    };
    element.addEventListener('wheel', wheel, { passive: false });
    return () => element.removeEventListener('wheel', wheel);
  }, [updateView]);

  useEffect(() => {
    if (!ready) return;
    function handleKey(event: KeyboardEvent) {
      if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey) return;
      switch (event.key) {
        case '+':
        case '=': zoomBy(zoomStep); break;
        case '-': zoomBy(1 / zoomStep); break;
        case '0': setView(fit); break;
        case 'ArrowLeft': updateView(current => ({ ...current, x: current.x + 48 })); break;
        case 'ArrowRight': updateView(current => ({ ...current, x: current.x - 48 })); break;
        case 'ArrowUp': updateView(current => ({ ...current, y: current.y + 48 })); break;
        case 'ArrowDown': updateView(current => ({ ...current, y: current.y - 48 })); break;
        default: return;
      }
      event.preventDefault();
    }
    window.addEventListener('keydown', handleKey);
    return () => window.removeEventListener('keydown', handleKey);
  }, [ready, updateView, zoomBy]);

  function pointerDown(event: PointerEvent<HTMLDivElement>) {
    const active = pointers.current;
    if (!ready || event.button !== 0 || active.size >= 2 || (active.size && event.pointerType !== 'touch')) return;
    if (event.pointerType === 'mouse') event.preventDefault();
    const point = { x: event.clientX, y: event.clientY };
    press.current = !active.size && event.target instanceof HTMLImageElement ? { ...point, time: event.timeStamp } : null;
    if (!press.current) lastTap.current = null;
    active.set(event.pointerId, point);
    event.currentTarget.setPointerCapture(event.pointerId);
  }

  function pointerMove(event: PointerEvent<HTMLDivElement>) {
    const active = pointers.current;
    const previous = active.get(event.pointerId);
    if (!previous) return;
    const point = { x: event.clientX, y: event.clientY };
    if (press.current && distance(press.current, point) > 8) {
      press.current = null;
      lastTap.current = null;
    }

    active.set(event.pointerId, point);
    const other = [...active].find(([id]) => id !== event.pointerId)?.[1];
    if (other) {
      const from = fromStageCenter(event.currentTarget, midpoint(previous, other));
      const to = fromStageCenter(event.currentTarget, midpoint(point, other));
      const start = distance(previous, other);
      const end = distance(point, other);
      const factor = Math.max(1, end) / Math.max(1, start);
      updateView(current => zoomAt(current, current.zoom * factor, from, to));
    } else {
      updateView(current => ({ ...current, x: current.x + point.x - previous.x, y: current.y + point.y - previous.y }));
    }
  }

  function pointerEnd(event: PointerEvent<HTMLDivElement>, cancelled = false) {
    if (!pointers.current.delete(event.pointerId)) return;
    const start = press.current;
    press.current = null;
    const point = { x: event.clientX, y: event.clientY, time: event.timeStamp };
    if (cancelled || !start || point.time - start.time > 350 || distance(start, point) > 8) {
      lastTap.current = null;
      return;
    }
    const previous = lastTap.current;
    if (previous && point.time - previous.time <= 320 && distance(previous, point) <= 28) {
      const anchor = fromStageCenter(event.currentTarget, point);
      updateView(current => zoomAt(current, current.zoom > 1 ? 1 : 2.5, anchor));
      lastTap.current = null;
    } else {
      lastTap.current = point;
    }
  }

  return <dialog ref={dialog} className="reference-viewer" aria-label="批注参考图"
    onCancel={event => { event.preventDefault(); onClose(); }}>
    <header className="reference-header">
      <h2>批注参考图</h2>
      <button type="button" className="reference-control" aria-label="关闭参考图" title="关闭参考图" onClick={onClose}><X size={23} /></button>
    </header>
    <div ref={stage} className={'reference-stage' + (zoom > 1 ? ' is-zoomed' : '')}
      onPointerDown={pointerDown} onPointerMove={pointerMove} onPointerUp={pointerEndEvent => pointerEnd(pointerEndEvent)}
      onPointerCancel={event => pointerEnd(event, true)} onLostPointerCapture={event => pointerEnd(event, true)}>
      {failed ? <p role="alert">参考图加载失败</p> : <>
        {!ready && <p role="status">正在加载参考图…</p>}
        <img src={source} alt={'第 ' + number + ' 张批注参考图'} draggable={false}
          onLoad={event => setImage({ width: event.currentTarget.naturalWidth, height: event.currentTarget.naturalHeight })}
          onError={() => setFailed(true)}
          style={{ width: fitted.width, height: fitted.height, transform: `translate3d(${x}px, ${y}px, 0) translate(-50%, -50%) scale(${zoom})` }} />
      </>}
    </div>
    <footer className="reference-footer">
      <div className="reference-zoom" role="group" aria-label="参考图缩放">
        <button type="button" className="reference-control" aria-label="缩小参考图" title="缩小" disabled={!ready || zoom <= 1}
          onClick={() => zoomBy(1 / zoomStep)}><Minus size={20} /></button>
        <button type="button" className="reference-control reference-zoom-value" title="适合窗口" disabled={!ready}
          aria-label={'当前缩放 ' + Math.round(zoom * 100) + '%，恢复适合窗口'} onClick={() => setView(fit)}>{Math.round(zoom * 100)}%</button>
        <button type="button" className="reference-control" aria-label="放大参考图" title="放大" disabled={!ready || zoom >= maxZoom}
          onClick={() => zoomBy(zoomStep)}><Plus size={20} /></button>
      </div>
    </footer>
  </dialog>;
}
