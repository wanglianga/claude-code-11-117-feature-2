import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { DocState, Layer, Rect } from '../model/types';
import type { UseStudio } from '../state/useStudio';
import { rotatedBox } from '../engine/composite';
import { clampRect, isRectEmpty } from '../engine/geometry';
import { useLasso } from '../state/useLasso';
import { CLOSE_SNAP_RADIUS, MIN_ANCHORS_TO_CLOSE } from '../state/lassoSession';
import { LassoBar } from './LassoPanel';

interface StageProps {
  studio: UseStudio;
  zoom: number;
  setZoom: (z: number) => void;
}

type DragState =
  | { kind: 'none' }
  | {
      kind: 'layer';
      id: string;
      startX: number;
      startY: number;
      originX: number;
      originY: number;
      moved: boolean;
    }
  | {
      kind: 'crop';
      startX: number;
      startY: number;
      base: Rect;
      moved: boolean;
    };

const MIN_ZOOM = 1;
const MAX_ZOOM = 24;

function layerAt(doc: DocState, x: number, y: number): Layer | null {
  for (let i = doc.layers.length - 1; i >= 0; i--) {
    const l = doc.layers[i];
    if (!l.visible || l.opacity <= 0) continue;
    const b = rotatedBox(l);
    if (x >= b.x && y >= b.y && x < b.x + b.w && y < b.y + b.h) return l;
  }
  return null;
}

export function StageCanvas({ studio, zoom, setZoom }: StageProps) {
  const { doc, stageBytes, stageFresh, revision } = studio;
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const overlayRef = useRef<HTMLCanvasElement | null>(null);
  const dragRef = useRef<DragState>({ kind: 'none' });
  const [cursor, setCursor] = useState<{ x: number; y: number } | null>(null);
  const [spacePan, setSpacePan] = useState(false);
  const panRef = useRef<{ px: number; py: number; sl: number; st: number } | null>(null);
  const [tool, setTool] = useState<'select' | 'crop' | 'lasso'>('select');
  const [outline, setOutline] = useState(true);

  const W = doc.canvasW;
  const H = doc.canvasH;

  // 磁性套索：亮度取自合成后的舞台字节；工具切换/源图变化由 hook 内部处理
  const lasso = useLasso(stageBytes, W, H, tool === 'lasso');
  const lassoSnap = lasso.snap;

  // 选区掩码底纹：按 (selection, W, H) 缓存为离屏画布，叠加时一次性放大
  const maskCanvas = useMemo(() => {
    const sel = lassoSnap.selection;
    if (!sel) return null;
    const cv = document.createElement('canvas');
    cv.width = W;
    cv.height = H;
    const c2 = cv.getContext('2d');
    if (!c2) return null;
    const img = c2.createImageData(W, H);
    for (let i = 0; i < W * H; i++) {
      if (sel.mask[i]) {
        img.data[i * 4] = 99;
        img.data[i * 4 + 1] = 211;
        img.data[i * 4 + 2] = 255;
        img.data[i * 4 + 3] = 70;
      }
    }
    c2.putImageData(img, 0, 0);
    return cv;
  }, [lassoSnap.selection, W, H]);

  // 绘制像素：按整数倍放大，禁用平滑
  useEffect(() => {
    const cv = canvasRef.current;
    if (!cv) return;
    const ctx = cv.getContext('2d');
    if (!ctx) return;
    cv.width = W;
    cv.height = H;
    cv.style.width = `${W * zoom}px`;
    cv.style.height = `${H * zoom}px`;
    ctx.imageSmoothingEnabled = false;
    // 画布尺寸切换（如应用裁切）后，旧尺寸的字节一律不画，等待新合成
    if (!stageBytes || stageBytes.length !== W * H * 4) {
      ctx.clearRect(0, 0, W, H);
      return;
    }
    const img = new ImageData(new Uint8ClampedArray(stageBytes), W, H);
    ctx.putImageData(img, 0, 0);
  }, [stageBytes, W, H, zoom]);

  // 叠加层：层边界、选择框、裁切窗口、指针高亮
  useEffect(() => {
    const cv = overlayRef.current;
    if (!cv) return;
    const ctx = cv.getContext('2d');
    if (!ctx) return;
    cv.width = W * zoom;
    cv.height = H * zoom;
    ctx.clearRect(0, 0, cv.width, cv.height);
    ctx.imageSmoothingEnabled = false;

    if (outline) {
      ctx.lineWidth = 1;
      for (const l of doc.layers) {
        const b = rotatedBox(l);
        if (isRectEmpty(b)) continue;
        ctx.strokeStyle = l.id === doc.selectedId ? 'rgba(255,209,102,0.95)' : 'rgba(150,190,255,0.35)';
        ctx.setLineDash(l.id === doc.selectedId ? [4, 3] : [2, 4]);
        ctx.strokeRect(b.x * zoom + 0.5, b.y * zoom + 0.5, b.w * zoom - 1, b.h * zoom - 1);
      }
      ctx.setLineDash([]);
    }

    if (doc.crop.x !== 0 || doc.crop.y !== 0 || doc.crop.w !== W || doc.crop.h !== H) {
      const c = doc.crop;
      ctx.fillStyle = 'rgba(4, 8, 16, 0.55)';
      ctx.fillRect(0, 0, cv.width, c.y * zoom);
      ctx.fillRect(0, (c.y + c.h) * zoom, cv.width, cv.height - (c.y + c.h) * zoom);
      ctx.fillRect(0, c.y * zoom, c.x * zoom, c.h * zoom);
      ctx.fillRect((c.x + c.w) * zoom, c.y * zoom, cv.width - (c.x + c.w) * zoom, c.h * zoom);
      ctx.strokeStyle = 'rgba(120,230,255,0.95)';
      ctx.lineWidth = 0.75;
      ctx.strokeRect(c.x * zoom + 0.5, c.y * zoom + 0.5, c.w * zoom - 1, c.h * zoom - 1);
      ctx.beginPath();
      ctx.moveTo(c.x * zoom - 6, c.y * zoom + 0.5);
      ctx.lineTo(c.x * zoom + 6, c.y * zoom + 0.5);
      ctx.moveTo(c.x * zoom + 0.5, c.y * zoom - 6);
      ctx.lineTo(c.x * zoom + 0.5, c.y * zoom + 6);
      ctx.strokeStyle = 'rgba(120,230,255,0.95)';
      ctx.stroke();
    }

    if (cursor) {
      const px = Math.floor(cursor.x) * zoom;
      const py = Math.floor(cursor.y) * zoom;
      ctx.strokeStyle = 'rgba(255,255,255,0.85)';
      ctx.lineWidth = 1;
      ctx.strokeRect(px + 0.5, py + 0.5, zoom - 1, zoom - 1);
    }

    // 磁性套索：选区底纹 → 闭合边界 → 已确认边 → 预览路径 → 锚点
    if (lassoSnap.selection) {
      if (maskCanvas) {
        ctx.drawImage(maskCanvas, 0, 0, W * zoom, H * zoom);
      }
      const b = lassoSnap.selection.boundary;
      if (b.length > 1) {
        ctx.strokeStyle = 'rgba(99,211,255,0.95)';
        ctx.lineWidth = 1;
        ctx.beginPath();
        b.forEach((p, i) => {
          const px = (p.x + 0.5) * zoom;
          const py = (p.y + 0.5) * zoom;
          if (i === 0) ctx.moveTo(px, py);
          else ctx.lineTo(px, py);
        });
        ctx.closePath();
        ctx.stroke();
      }
    }
    const strokePath = (path: Array<{ x: number; y: number }>, color: string, dash: number[]) => {
      if (path.length < 2) return;
      ctx.strokeStyle = color;
      ctx.lineWidth = 1;
      ctx.setLineDash(dash);
      ctx.beginPath();
      path.forEach((p, i) => {
        const px = (p.x + 0.5) * zoom;
        const py = (p.y + 0.5) * zoom;
        if (i === 0) ctx.moveTo(px, py);
        else ctx.lineTo(px, py);
      });
      ctx.stroke();
      ctx.setLineDash([]);
    };
    for (const e of lassoSnap.edges) strokePath(e, 'rgba(89,217,155,0.95)', []);
    if (lassoSnap.preview) strokePath(lassoSnap.preview, 'rgba(255,209,102,0.95)', [4, 3]);
    lassoSnap.anchors.forEach((a, i) => {
      const cx = (a.x + 0.5) * zoom;
      const cy = (a.y + 0.5) * zoom;
      ctx.fillStyle = i === 0 ? '#59d99b' : '#ffffff';
      ctx.fillRect(cx - 2, cy - 2, 4, 4);
      if (i === 0 && lassoSnap.phase === 'active' && lassoSnap.anchors.length >= MIN_ANCHORS_TO_CLOSE) {
        ctx.strokeStyle = 'rgba(89,217,155,0.9)';
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.arc(cx, cy, Math.max(3, zoom * 0.5), 0, Math.PI * 2);
        ctx.stroke();
      }
    });
  }, [doc, zoom, W, H, cursor, outline, lassoSnap, maskCanvas]);

  const toCanvas = useCallback(
    (clientX: number, clientY: number) => {
      const cv = canvasRef.current;
      if (!cv) return { x: 0, y: 0 };
      const r = cv.getBoundingClientRect();
      return {
        x: (clientX - r.left) / zoom,
        y: (clientY - r.top) / zoom,
      };
    },
    [zoom],
  );

  const onPointerDown = useCallback(
    (ev: React.PointerEvent) => {
      const cv = canvasRef.current;
      if (!cv) return;
      const { x, y } = toCanvas(ev.clientX, ev.clientY);
      if (spacePan || ev.button === 1) {
        const wrap = wrapRef.current;
        if (!wrap) return;
        panRef.current = { px: ev.clientX, py: ev.clientY, sl: wrap.scrollLeft, st: wrap.scrollTop };
        cv.setPointerCapture(ev.pointerId);
        return;
      }
      if (ev.button !== 0) return;
      cv.setPointerCapture(ev.pointerId);
      const px = Math.floor(x);
      const py = Math.floor(y);
      if (tool === 'lasso') {
        if (px < 0 || py < 0 || px >= W || py >= H) return;
        const first = lassoSnap.anchors[0];
        // 回到首锚附近（且锚点足够）→ 闭合；否则固定新锚
        if (
          lassoSnap.phase === 'active' &&
          lassoSnap.anchors.length >= MIN_ANCHORS_TO_CLOSE &&
          first &&
          Math.abs(px - first.x) <= CLOSE_SNAP_RADIUS &&
          Math.abs(py - first.y) <= CLOSE_SNAP_RADIUS
        ) {
          lasso.close();
        } else {
          lasso.addAnchorAt(px, py);
        }
        return;
      }
      if (tool === 'crop') {
        dragRef.current = {
          kind: 'crop',
          startX: px,
          startY: py,
          base: { ...doc.crop },
          moved: false,
        };
        studio.setPreviewCropRect({ x: px, y: py, w: 1, h: 1 });
        return;
      }
      const hit = layerAt(doc, px, py);
      if (hit) {
        studio.selectLayer(hit.id);
        dragRef.current = {
          kind: 'layer',
          id: hit.id,
          startX: px,
          startY: py,
          originX: hit.x,
          originY: hit.y,
          moved: false,
        };
      } else {
        studio.selectLayer(null);
      }
    },
    [doc, studio, toCanvas, tool, spacePan, lasso, lassoSnap, W, H],
  );

  const onPointerMove = useCallback(
    (ev: React.PointerEvent) => {
      const cv = canvasRef.current;
      if (!cv) return;
      if (panRef.current) {
        const wrap = wrapRef.current;
        if (wrap) {
          wrap.scrollLeft = panRef.current.sl - (ev.clientX - panRef.current.px);
          wrap.scrollTop = panRef.current.st - (ev.clientY - panRef.current.py);
        }
        return;
      }
      const { x, y } = toCanvas(ev.clientX, ev.clientY);
      const px = Math.floor(x);
      const py = Math.floor(y);
      if (px >= 0 && py >= 0 && px < W && py < H) setCursor({ x, y });
      else setCursor(null);

      if (tool === 'lasso') {
        // 磁性套索：移动即预览“末锚 → 目标”的最低代价路
        if (px >= 0 && py >= 0 && px < W && py < H) lasso.previewTo(px, py);
        return;
      }

      const d = dragRef.current;
      if (d.kind === 'layer') {
        if (!d.moved) {
          if (px === d.startX && py === d.startY) return;
          studio.beginTransaction('移动图层');
          d.moved = true;
        }
        studio.moveLayerTo(d.id, d.originX + (px - d.startX), d.originY + (py - d.startY));
      } else if (d.kind === 'crop') {
        d.moved = true;
        const x0 = Math.min(d.startX, px);
        const y0 = Math.min(d.startY, py);
        const x1 = Math.max(d.startX, px) + 1;
        const y1 = Math.max(d.startY, py) + 1;
        studio.setPreviewCropRect(clampRect({ x: x0, y: y0, w: x1 - x0, h: y1 - y0 }, W, H));
      }
    },
    [studio, toCanvas, W, H, tool, lasso],
  );

  const finishDrag = useCallback(() => {
    const d = dragRef.current;
    dragRef.current = { kind: 'none' };
    panRef.current = null;
    if (d.kind === 'layer' && d.moved) studio.endTransaction();
  }, [studio]);

  const onPointerUp = useCallback(
    (ev: React.PointerEvent) => {
      const cv = canvasRef.current;
      if (cv && cv.hasPointerCapture(ev.pointerId)) cv.releasePointerCapture(ev.pointerId);
      finishDrag();
    },
    [finishDrag],
  );

  const onDoubleClick = useCallback(
    (ev: React.MouseEvent) => {
      if (tool === 'lasso') {
        lasso.close();
        return;
      }
      const { x, y } = toCanvas(ev.clientX, ev.clientY);
      const hit = layerAt(doc, Math.floor(x), Math.floor(y));
      if (hit) studio.rotateLayer(hit.id, 1);
    },
    [doc, studio, toCanvas, tool, lasso],
  );

  // 套索快捷键（捕获阶段，先于全局撤销/删层处理）：Esc 取消 · Backspace/Delete 撤锚 · Enter 闭合
  useEffect(() => {
    if (tool !== 'lasso') return;
    const onKey = (ev: KeyboardEvent) => {
      const t = ev.target as HTMLElement | null;
      if (t && /INPUT|TEXTAREA|SELECT/.test(t.tagName)) return;
      if (ev.key === 'Escape') {
        ev.preventDefault();
        ev.stopPropagation();
        lasso.cancel();
      } else if (ev.key === 'Backspace' || ev.key === 'Delete') {
        ev.preventDefault();
        ev.stopPropagation();
        lasso.undoAnchor();
      } else if (ev.key === 'Enter') {
        ev.preventDefault();
        ev.stopPropagation();
        lasso.close();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [tool, lasso]);

  // 测试/自动化钩子：只读套索状态（E2E 核对用，不参与业务逻辑）
  useEffect(() => {
    const api = {
      state: () => ({
        phase: lassoSnap.phase,
        anchors: lassoSnap.anchors.length,
        edges: lassoSnap.edges.length,
        previewLen: lassoSnap.preview ? lassoSnap.preview.length : 0,
        previewPending: lassoSnap.previewPending,
        selectionCount: lassoSnap.selection ? lassoSnap.selection.count : null,
        selfIntersect: lassoSnap.selection ? lassoSnap.selection.selfIntersect : null,
        notice: lassoSnap.notice,
        metrics: lassoSnap.metrics,
      }),
    };
    (window as unknown as { __pixelLabLasso?: typeof api }).__pixelLabLasso = api;
    return () => {
      delete (window as unknown as { __pixelLabLasso?: typeof api }).__pixelLabLasso;
    };
  }, [lassoSnap]);

  useEffect(() => {
    const onKey = (ev: KeyboardEvent) => {
      if (ev.code === 'Space' && !spacePan) {
        const t = ev.target as HTMLElement | null;
        if (t && /INPUT|TEXTAREA|SELECT/.test(t.tagName)) return;
        setSpacePan(true);
      }
    };
    const onKeyUp = (ev: KeyboardEvent) => {
      if (ev.code === 'Space') setSpacePan(false);
    };
    window.addEventListener('keydown', onKey);
    window.addEventListener('keyup', onKeyUp);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('keyup', onKeyUp);
    };
  }, [spacePan]);

  const cursorPixel = cursor
    ? {
        x: Math.max(0, Math.min(W - 1, Math.floor(cursor.x))),
        y: Math.max(0, Math.min(H - 1, Math.floor(cursor.y))),
      }
    : null;

  const onCursorPixel = useCallback(
    (x: number, y: number) => {
      studio.setProbePixel(x, y);
    },
    [studio],
  );

  useEffect(() => {
    if (cursorPixel) onCursorPixel(cursorPixel.x, cursorPixel.y);
  }, [cursorPixel?.x, cursorPixel?.y, onCursorPixel]);

  return (
    <section className="stage-panel" aria-label="画布">
      <div className="stage-toolbar">
        <div className="seg" role="group" aria-label="工具">
          <button
            className={tool === 'select' ? 'on' : ''}
            onClick={() => setTool('select')}
            data-testid="tool-select"
            title="选择 / 拖动图层"
          >
            选择
          </button>
          <button
            className={tool === 'crop' ? 'on' : ''}
            onClick={() => setTool('crop')}
            data-testid="tool-crop"
            title="拖出裁切窗口（预览，不删源像素）"
          >
            裁切
          </button>
          <button
            className={tool === 'lasso' ? 'on' : ''}
            onClick={() => setTool('lasso')}
            data-testid="tool-lasso"
            title="磁性套索：沿轮廓点选，锚点间自动贴合边缘，闭合生成选区"
          >
            套索
          </button>
        </div>
        <label className="check">
          <input type="checkbox" checked={outline} onChange={(e) => setOutline(e.target.checked)} />
          层边界
        </label>
        <div className="zoom">
          <button onClick={() => setZoom(Math.max(MIN_ZOOM, zoom - 1))} title="缩小">−</button>
          <span data-testid="zoom-label">{zoom}×</span>
          <button onClick={() => setZoom(Math.min(MAX_ZOOM, zoom + 1))} title="放大">＋</button>
        </div>
        <div className="stage-meta">
          <span>
            画布 {W}×{H}
          </span>
          <span className={stageFresh ? 'fresh' : 'stale'} data-testid="stage-fresh">
            {stageFresh ? '已呈现' : '合成中'} · r{revision}
          </span>
          <span>
            {studio.stageStats.mode === '-' ? '—' : studio.stageStats.mode === 'full' ? '整布' : '增量'} ·{' '}
            {studio.stageStats.tiles} 块 · {studio.stageStats.durationMs}ms
          </span>
          {studio.stageStats.lastDropped > 0 && (
            <span className="muted" title="晚到旧结果被丢弃的次数">
              丢弃旧结果 {studio.stageStats.lastDropped}
            </span>
          )}
        </div>
      </div>
      <div
        className={`stage-scroll ${spacePan ? 'panning' : ''}`}
        ref={wrapRef}
        data-testid="stage-scroll"
      >
        <div className="stage-grid">
          <canvas ref={overlayRef} className="stage-overlay" />
          <canvas
            ref={canvasRef}
            className="stage-canvas"
            data-testid="stage"
            data-revision={revision}
            onPointerDown={onPointerDown}
            onPointerMove={onPointerMove}
            onPointerUp={onPointerUp}
            onPointerCancel={onPointerUp}
            onPointerLeave={() => setCursor(null)}
            onDoubleClick={onDoubleClick}
            style={{ cursor: spacePan ? 'grab' : tool === 'select' ? 'default' : 'crosshair' }}
          />
        </div>
      </div>
      {(tool === 'lasso' || lassoSnap.selection) && (
        <LassoBar
          snap={lassoSnap}
          onUndo={lasso.undoAnchor}
          onClose={lasso.close}
          onCancel={lasso.cancel}
          onClear={lasso.clearSelection}
        />
      )}
      <div className="stage-foot">
        <span data-testid="cursor-pos">
          {cursorPixel ? `(${cursorPixel.x}, ${cursorPixel.y})` : '移入画布查看像素'}
        </span>
        <span className="muted">空格+拖动平移 · 双击图层顺时针旋转 · 拖动整数平移</span>
      </div>
    </section>
  );
}
