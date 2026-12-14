import { useLayoutEffect, useRef, useState } from 'react';
import type { CSSProperties, ReactNode } from 'react';
import type { Photo, Stage } from './model';

type Tile = { photo: Photo; aspect: number };
type Row = { tiles: Tile[]; height: number };

const cardBorders = 2;
const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));

function arrangeRows(photos: Photo[], stage: Stage, width: number, gap: number): Row[] {
  const targetHeight = width < 460 ? clamp(width * .62, 145, 232) : clamp(width * .205, 214, 272);
  const rows: Row[] = [];
  let tiles: Tile[] = [];
  let totalAspect = 0;

  const heightFor = (count: number, aspects: number) =>
    Math.max(1, (width - (count - 1) * gap - count * cardBorders) / aspects);

  function finish(height: number) {
    rows.push({ tiles, height });
    tiles = [];
    totalAspect = 0;
  }

  for (const photo of photos) {
    const version = photo.versions[stage]?.[0];
    const ratio = version && version.width > 0 && version.height > 0 ? version.width / version.height : 1;
    // Keep extreme panoramas and very tall scans usable with a little space around them.
    const aspect = clamp(ratio, 1 / 3, 3);
    const nextHeight = heightFor(tiles.length + 1, totalAspect + aspect);
    if (tiles.length && nextHeight <= targetHeight) {
      const currentHeight = heightFor(tiles.length, totalAspect);
      if (nextHeight < targetHeight * .63) {
        finish(Math.min(currentHeight, targetHeight * 1.1));
      } else if (currentHeight <= targetHeight * 1.23 && currentHeight - targetHeight < targetHeight - nextHeight) {
        finish(currentHeight);
      }
    }
    tiles.push({ photo, aspect });
    totalAspect += aspect;
    const height = heightFor(tiles.length, totalAspect);
    if (height <= targetHeight) finish(height);
  }

  if (tiles.length) finish(Math.min(targetHeight, heightFor(tiles.length, totalAspect)));
  return rows;
}

export function GalleryGrid({ photos, stage, renderPhoto }: {
  photos: Photo[]; stage: Stage; renderPhoto: (photo: Photo, style: CSSProperties) => ReactNode;
}) {
  const gallery = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);

  useLayoutEffect(() => {
    const element = gallery.current;
    if (!element) return;
    setWidth(Math.floor(element.getBoundingClientRect().width));
    const observer = new ResizeObserver(([entry]) => setWidth(Math.floor(entry.contentRect.width)));
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  const gap = width < 460 ? 8 : 13;
  const rows = width > cardBorders ? arrangeRows(photos, stage, width, gap) : [];
  return (
    <div ref={gallery} className="photo-library grid" style={{ gap }}>
      {rows.flatMap((row, index) => {
        const widths = row.tiles.map(({ aspect }) => Math.floor(row.height * aspect + cardBorders));
        const remainder = width - widths.reduce((total, cardWidth) => total + cardWidth, gap * (widths.length - 1));
        return row.tiles.map(({ photo }, position) => renderPhoto(photo, {
          width: widths[position],
          '--photo-height': row.height + 'px',
          // Leave enough width after a short row to start the next photo on a new line.
          marginInlineEnd: position === widths.length - 1 && index < rows.length - 1 ? remainder : undefined,
        } as CSSProperties));
      })}
    </div>
  );
}
