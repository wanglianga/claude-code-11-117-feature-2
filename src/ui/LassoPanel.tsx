import type { LassoSnapshot } from '../state/lassoSession';
import { MIN_ANCHORS_TO_CLOSE } from '../state/lassoSession';

interface LassoBarProps {
  snap: LassoSnapshot;
  onUndo: () => void;
  onClose: () => void;
  onCancel: () => void;
  onClear: () => void;
}

/**
 * 磁性套索状态条：阶段、搜索范围与等待指标、选区结果与操作。
 * 指标直接来自会话：建树访问像素数/耗时（搜索范围与等待）、预览复用次数、
 * 被丢弃的过期预览数。
 */
export function LassoBar({ snap, onUndo, onClose, onCancel, onClear }: LassoBarProps) {
  const m = snap.metrics;
  const active = snap.phase === 'active';
  const phaseText =
    snap.phase === 'idle' ? '空闲' : snap.phase === 'active' ? `进行中 · ${snap.anchors.length} 锚` : '已闭合';
  return (
    <div className="lasso-bar" data-testid="lasso-bar">
      <div className="lasso-row">
        <span className="lasso-state" data-testid="lasso-state">
          {phaseText}
        </span>
        <span className="lasso-metrics" data-testid="lasso-metrics"
          title="结构：单源最短路树（Dijkstra 全图，h≡0 不高估）。建树=一次全图搜索；预览=父指针回走，复用同树。"
        >
          树 {m.treeBuilds} 次 · 访问 {m.treeVisited} 像素 · {m.treeMs.toFixed(2)}ms ｜ 预览 {m.previews} 次 · 路长{' '}
          {m.previewLen} · {m.previewMs.toFixed(2)}ms ｜ 丢弃过期 {m.staleDropped} ｜ 代价 v{m.costEpoch}
        </span>
        {snap.selection && (
          <span className="lasso-selection" data-testid="lasso-selection">
            选区 {snap.selection.count} 像素{snap.selection.selfIntersect ? ' · 自交' : ''}
          </span>
        )}
      </div>
      {snap.notice && (
        <div className="lasso-notice" data-testid="lasso-notice" role="alert">
          {snap.notice}
        </div>
      )}
      <div className="lasso-row">
        <div className="lasso-actions">
          <button onClick={onUndo} disabled={!active || snap.anchors.length === 0} data-testid="lasso-undo">
            撤销锚点
          </button>
          <button
            onClick={onClose}
            disabled={!active || snap.anchors.length < MIN_ANCHORS_TO_CLOSE}
            data-testid="lasso-close"
          >
            闭合
          </button>
          <button onClick={onCancel} disabled={!active} data-testid="lasso-cancel">
            取消
          </button>
          <button onClick={onClear} disabled={!snap.selection} data-testid="lasso-clear">
            清除选区
          </button>
        </div>
        <span className="hint">
          点击固定锚 · 移动预览边界 · 回起点/Enter 闭合 · Backspace 撤锚 · Esc 取消
        </span>
      </div>
    </div>
  );
}
