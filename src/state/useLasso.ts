/**
 * 磁性套索的 React 绑定：把 LassoSession 接到舞台字节与生命周期上。
 *
 * - 舞台字节（合成结果）每次变化 → 重建整数亮度、代价版本 +1，
 *   旧最短路树与临时路径立即失效（已确认的边保留）。
 * - 预览取路在树就绪时是微秒级父指针回走，同步完成；树未就绪时只登记
 *   最新目标，用一次 rAF 建树后为最新目标补算 —— 旧目标不会盖掉新预览。
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { luminanceFromRgba, type Pt } from '../engine/lasso';
import { LassoSession, type LassoSnapshot } from './lassoSession';

export interface UseLasso {
  snap: LassoSnapshot;
  /** 鼠标移动：请求“末锚 → (x,y)”预览（画布整数像素） */
  previewTo(x: number, y: number): void;
  /** 点击固定锚 */
  addAnchorAt(x: number, y: number): void;
  undoAnchor(): void;
  cancel(): void;
  close(): void;
  clearSelection(): void;
}

export function useLasso(
  stageBytes: Uint8ClampedArray | null,
  w: number,
  h: number,
  active: boolean,
): UseLasso {
  const sessionRef = useRef<LassoSession | null>(null);
  if (!sessionRef.current) sessionRef.current = new LassoSession(w, h);
  const [snap, setSnap] = useState<LassoSnapshot>(() => sessionRef.current!.snapshot());
  const rafRef = useRef(0);

  // 画布尺寸变化：旧会话（含选区掩码）尺寸不再匹配，整体重建
  useEffect(() => {
    sessionRef.current = new LassoSession(w, h);
    setSnap(sessionRef.current.snapshot());
  }, [w, h]);

  // 源图（合成结果）变化 → 亮度重建 → 代价版本 +1，旧树/临时路径失效
  useEffect(() => {
    const s = sessionRef.current!;
    if (stageBytes && stageBytes.length === w * h * 4) {
      s.setLuminance(luminanceFromRgba(stageBytes, w, h));
    } else {
      s.setLuminance(null);
    }
    setSnap(s.snapshot());
  }, [stageBytes, w, h]);

  // 工具停用 → 取消进行中的会话（不建选区；已闭合选区保留）
  useEffect(() => {
    if (!active) {
      const s = sessionRef.current!;
      s.cancel();
      setSnap(s.snapshot());
    }
  }, [active]);

  // 卸载时取消未完成的 rAF
  useEffect(
    () => () => {
      if (rafRef.current) cancelAnimationFrame(rafRef.current);
    },
    [],
  );

  const previewTo = useCallback((x: number, y: number) => {
    const s = sessionRef.current!;
    s.requestPreview({ x, y });
    if (s.previewPending && !rafRef.current) {
      // 树未就绪：调度一次建树，随后为“最新”目标补算预览
      rafRef.current = requestAnimationFrame(() => {
        rafRef.current = 0;
        const ss = sessionRef.current!;
        ss.ensureTree();
        ss.flushPending();
        setSnap(ss.snapshot());
      });
    }
    setSnap(s.snapshot());
  }, []);

  const run = useCallback((fn: (s: LassoSession) => void) => {
    const s = sessionRef.current!;
    fn(s);
    setSnap(s.snapshot());
  }, []);

  const addAnchorAt = useCallback((x: number, y: number) => run((s) => s.addAnchor({ x, y })), [run]);
  const undoAnchor = useCallback(() => run((s) => s.undoAnchor()), [run]);
  const cancel = useCallback(() => run((s) => s.cancel()), [run]);
  const close = useCallback(() => run((s) => s.close()), [run]);
  const clearSelection = useCallback(() => run((s) => s.clearSelection()), [run]);

  return { snap, previewTo, addAnchorAt, undoAnchor, cancel, close, clearSelection };
}

export type { Pt };
