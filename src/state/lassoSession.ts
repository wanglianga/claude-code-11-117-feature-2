/**
 * 磁性套索会话状态机（纯 TS，无 React/DOM，可单测）。
 *
 * 交互语义：
 * - 点击固定锚；鼠标移动预览“末锚 → 目标”的最低代价路；确认（点击）把当前预览
 *   的同一条路径提交为边 —— 预览、确认、撤销后恢复，对应的都是同一条边。
 * - 回到首锚附近（或 Enter/双击）闭合：用同一棵树求“末锚 → 首锚”的闭合边，
 *   边界按像素中心奇偶规则填充成选区；自交轮廓同样按奇偶填充并给出提示。
 * - Backspace 逐个撤锚；Esc 取消，取消不建选区（已有选区不受影响）。
 *
 * 失效与并发：
 * - 源图/代价变化（setLuminance）使代价版本 +1，旧最短路树与临时路径立即失效；
 *   已确认的边是用户确认过的几何，保留。
 * - 预览请求带递增序号：树未就绪时只登记最新目标，旧目标被取代即丢弃计数，
 *   晚到的旧目标不会盖掉新预览（resolvePreview 对旧序号一律返回 null）。
 */
import {
  assembleBoundary,
  buildShortestPathTree,
  detectSelfIntersection,
  fillEvenOdd,
  pathFromTree,
  type Pt,
  type ShortestPathTree,
} from '../engine/lasso';

/** 闭合吸附半径（画布像素，切比雪夫距离）：点击首锚此范围内视为闭合。 */
export const CLOSE_SNAP_RADIUS = 3;
/** 闭合所需最少锚点数 */
export const MIN_ANCHORS_TO_CLOSE = 3;

export type LassoPhase = 'idle' | 'active' | 'closed';

export interface LassoMetrics {
  /** 代价版本：源图/代价每次变化 +1 */
  costEpoch: number;
  /** 建树次数（每次建树 = 一次全图搜索） */
  treeBuilds: number;
  /** 搜索范围：最近一次建树定界的像素数 */
  treeVisited: number;
  /** 等待：最近一次建树耗时 ms */
  treeMs: number;
  /** 复用同树完成的预览次数 */
  previews: number;
  /** 最近一次预览路径像素数 */
  previewLen: number;
  /** 最近一次预览取路耗时 ms */
  previewMs: number;
  /** 被取代/失效而未上屏的预览请求数（旧目标不盖新预览） */
  staleDropped: number;
}

export interface LassoSelection {
  /** W*H 的 0/1 掩码（像素中心奇偶填充） */
  mask: Uint8Array;
  count: number;
  selfIntersect: boolean;
  /** 闭合边界像素序列（叠加显示用） */
  boundary: Pt[];
}

export interface LassoSnapshot {
  phase: LassoPhase;
  anchors: Pt[];
  edges: Pt[][];
  preview: Pt[] | null;
  previewPending: boolean;
  selection: LassoSelection | null;
  notice: string | null;
  metrics: LassoMetrics;
}

function samePt(a: Pt, b: Pt): boolean {
  return a.x === b.x && a.y === b.y;
}

export class LassoSession {
  readonly w: number;
  readonly h: number;
  private lum: Uint8Array | null = null;
  private tree: ShortestPathTree | null = null;
  private anchors: Pt[] = [];
  private edges: Pt[][] = [];
  private preview: Pt[] | null = null;
  private previewTarget: Pt | null = null;
  private pendingTarget: Pt | null = null;
  private phase: LassoPhase = 'idle';
  private selection: LassoSelection | null = null;
  private notice: string | null = null;
  private reqSeq = 0;
  private metrics: LassoMetrics = {
    costEpoch: 0,
    treeBuilds: 0,
    treeVisited: 0,
    treeMs: 0,
    previews: 0,
    previewLen: 0,
    previewMs: 0,
    staleDropped: 0,
  };
  private now: () => number;

  constructor(w: number, h: number, now: () => number = () => performance.now()) {
    this.w = w;
    this.h = h;
    this.now = now;
  }

  get costEpoch(): number {
    return this.metrics.costEpoch;
  }

  get previewPending(): boolean {
    return this.pendingTarget !== null;
  }

  /** 源图/代价变化：代价版本 +1，旧树与临时路径失效；已确认的边保留。 */
  setLuminance(lum: Uint8Array | null): void {
    this.lum = lum;
    this.metrics.costEpoch++;
    this.tree = null;
    this.preview = null;
    this.previewTarget = null;
    if (this.pendingTarget !== null) {
      this.pendingTarget = null;
      this.metrics.staleDropped++;
    }
  }

  private idx(p: Pt): number {
    return p.y * this.w + p.x;
  }

  /** 树未就绪时建树（同步，记录搜索范围与等待）。返回是否实际建了树。 */
  ensureTree(): boolean {
    if (this.tree || this.anchors.length === 0 || !this.lum) return false;
    const root = this.idx(this.anchors[this.anchors.length - 1]);
    const t = buildShortestPathTree(this.lum, this.w, this.h, root, this.now);
    this.tree = t;
    this.metrics.treeBuilds++;
    this.metrics.treeVisited = t.visited;
    this.metrics.treeMs = t.durationMs;
    return true;
  }

  /**
   * 鼠标移动：请求“末锚 → p”的预览。
   * 树可用则同步取路；否则只登记目标（pending），由调用方择机 ensureTree +
   * flushPending。返回本次请求序号（配合 resolvePreview 防旧目标覆盖）。
   */
  requestPreview(p: Pt): number {
    const id = ++this.reqSeq;
    if (this.phase === 'closed' || this.anchors.length === 0 || !this.lum) return id;
    if (!this.tree) {
      if (this.pendingTarget !== null) this.metrics.staleDropped++; // 旧目标被取代
      this.pendingTarget = { ...p };
      return id;
    }
    this.computePreview(p);
    return id;
  }

  private computePreview(p: Pt): void {
    const t0 = this.now();
    const path = pathFromTree(this.tree!, this.w, this.h, this.idx(p));
    this.preview = path;
    this.previewTarget = { ...p };
    this.metrics.previews++;
    this.metrics.previewLen = path.length;
    this.metrics.previewMs = this.now() - t0;
  }

  /** 建树后为“最新登记目标”补算预览（旧目标已在登记时被取代丢弃）。 */
  flushPending(): void {
    if (this.pendingTarget === null) return;
    const t = this.pendingTarget;
    this.pendingTarget = null;
    if (!this.tree || this.phase === 'closed') return;
    this.computePreview(t);
  }

  /** 晚到旧请求一律返回 null 并计丢弃；只有最新序号能取走当前预览。 */
  resolvePreview(reqId: number): Pt[] | null {
    if (reqId !== this.reqSeq) {
      this.metrics.staleDropped++;
      return null;
    }
    return this.preview;
  }

  /**
   * 点击固定锚：把“当前预览的同一条路径”提交为边（预览目标即点击点时直接用
   * 该数组，不另算）；无对应预览则从同一棵树取路 —— 确认与预览必为同一条边。
   */
  addAnchor(p: Pt): void {
    if (!this.lum) return;
    if (this.phase === 'closed') {
      // 已闭合后开始新会话：清空锚/边/提示；旧选区保留到新闭合或显式清除
      this.anchors = [];
      this.edges = [];
      this.notice = null;
      this.phase = 'idle';
    }
    const pt = { ...p };
    if (this.anchors.length === 0) {
      this.anchors = [pt];
      this.phase = 'active';
      this.preview = null;
      this.previewTarget = null;
      this.pendingTarget = null;
      this.tree = null;
      return;
    }
    const last = this.anchors[this.anchors.length - 1];
    if (samePt(last, pt)) return; // 与末锚同点：忽略
    let edge: Pt[];
    if (this.preview && this.previewTarget && samePt(this.previewTarget, pt)) {
      edge = this.preview; // 确认 = 预览的同一条边
    } else {
      this.ensureTree();
      if (!this.tree) return;
      edge = pathFromTree(this.tree, this.w, this.h, this.idx(pt));
    }
    this.edges.push(edge);
    this.anchors.push(pt);
    this.preview = null;
    this.previewTarget = null;
    this.pendingTarget = null;
    this.tree = null; // 末锚已变，旧树失效
  }

  /** 逐个撤锚：弹出末锚及其入边；树随末锚变化失效。 */
  undoAnchor(): boolean {
    if (this.phase !== 'active' || this.anchors.length === 0) return false;
    this.anchors.pop();
    this.edges.pop(); // 边数恒为锚数-1，多 pop 无害
    this.preview = null;
    this.previewTarget = null;
    this.pendingTarget = null;
    this.tree = null;
    if (this.anchors.length === 0) this.phase = 'idle';
    return true;
  }

  /** 取消：清空进行中的会话，不建选区（已有选区保留）。 */
  cancel(): void {
    this.anchors = [];
    this.edges = [];
    this.preview = null;
    this.previewTarget = null;
    this.pendingTarget = null;
    this.tree = null;
    this.notice = null;
    if (this.phase !== 'closed') this.phase = 'idle';
  }

  /**
   * 闭合：末锚 → 首锚的最低代价路作为闭合边，边界按像素中心奇偶填充。
   * 自交轮廓同样按奇偶填充，并给出形状提示。返回是否成功闭合。
   */
  close(): boolean {
    if (this.phase !== 'active' || this.anchors.length < MIN_ANCHORS_TO_CLOSE || !this.lum) {
      return false;
    }
    this.ensureTree();
    if (!this.tree) return false;
    const closing = pathFromTree(this.tree, this.w, this.h, this.idx(this.anchors[0]));
    const boundary = assembleBoundary([...this.edges, closing]);
    const { mask, count } = fillEvenOdd(boundary, this.w, this.h);
    const selfIntersect = detectSelfIntersection(boundary, this.w);
    this.selection = { mask, count, selfIntersect, boundary };
    this.phase = 'closed';
    this.preview = null;
    this.previewTarget = null;
    this.pendingTarget = null;
    this.notice = selfIntersect
      ? '轮廓自交：已按像素中心奇偶规则填充，形状可能不符合直觉；可撤锚重画或取消。'
      : null;
    return true;
  }

  /** 清除已闭合选区（不影响进行中的会话）。 */
  clearSelection(): void {
    this.selection = null;
    if (this.phase === 'closed') this.phase = 'idle';
  }

  snapshot(): LassoSnapshot {
    return {
      phase: this.phase,
      anchors: this.anchors.map((a) => ({ ...a })),
      edges: this.edges.map((e) => e.slice()),
      preview: this.preview ? this.preview.slice() : null,
      previewPending: this.pendingTarget !== null,
      selection: this.selection,
      notice: this.notice,
      metrics: { ...this.metrics },
    };
  }
}
