/**
 * 磁性套索核心（纯函数，无 DOM/Worker 依赖，可在 Node 单测中运行）。
 *
 * 设计约定（全部在本文件钉死，不随任何库默认值漂移）：
 * - 亮度：整数亮度 L = floor((299R + 587G + 114B) / 1000)，取自合成后的舞台 RGB
 *   字节；本工程舞台字节中透明像素 RGB 恒为 0，alpha 不参与亮度计算。
 * - 八邻边代价：c = 1 + 255 - |La - Lb| ∈ [1, 256]。对比越强（越像边缘）越便宜；
 *   这只是“可复现的边缘偏好”，不声称识别物体。
 * - 最短路结构：从末锚出发的单源最短路树（Dijkstra 全图，等价于启发式 h≡0 的
 *   搜索，h 不高估）。建树时多做一次启动工作，随后每次预览只走父指针复用同树；
 *   鼠标在同锚附近连改时不必反复搜索。
 * - 等价路裁决：邻点按固定顺序 NEIGHBORS 松弛；优先队列按 (距离, 入队序号)
 *   排序，同距离先入队先出；松弛仅在严格更小时更新。因此同一亮度图 + 同一锚点
 *   → 同一棵树 → 同一条路径，边界可重复。
 * - 闭合填充：以边界像素中心为顶点的多边形，按像素中心奇偶规则填充；自交轮廓
 *   同样按奇偶规则处理（是否自交由 detectSelfIntersection 判定，调用方负责提示）。
 */

export interface Pt {
  x: number;
  y: number;
}

/** 固定邻序：E, S, W, N, SE, SW, NW, NE。等价路裁决的唯一依据之一，不得改动顺序。 */
export const NEIGHBORS: ReadonlyArray<readonly [number, number]> = [
  [1, 0],
  [0, 1],
  [-1, 0],
  [0, -1],
  [1, 1],
  [-1, 1],
  [-1, -1],
  [1, -1],
];

/** 边代价公式中的量程：cost = COST_BASE + (COST_BASE - 1) - |ΔL| = 256 - |ΔL| */
export const COST_MAX = 256;
export const COST_MIN = 1;

/** 整数亮度：L = floor((299R + 587G + 114B) / 1000)，输入为 RGBA 字节。 */
export function luminanceFromRgba(bytes: Uint8ClampedArray, w: number, h: number): Uint8Array {
  const lum = new Uint8Array(w * h);
  for (let i = 0; i < w * h; i++) {
    const o = i * 4;
    lum[i] = Math.floor((299 * bytes[o] + 587 * bytes[o + 1] + 114 * bytes[o + 2]) / 1000);
  }
  return lum;
}

/** 八邻边代价：1 + 255 - |两点亮度差|，值域 [1, 256]。 */
export function edgeCost(la: number, lb: number): number {
  return COST_MAX - Math.abs(la - lb);
}

export interface ShortestPathTree {
  /** 根（末锚）像素索引 */
  root: number;
  /** 每个像素的父指针（指向更靠近根的像素），根与不可达处为 -1 */
  parent: Int32Array;
  /** 根到每个像素的最低代价 */
  dist: Int32Array;
  /** 搜索范围：本次建树定界（弹出并确定）的像素数 */
  visited: number;
  /** 等待：建树耗时毫秒 */
  durationMs: number;
}

const INF = 0x7fffffff;

/**
 * 从 root 建完整最短路树（Dijkstra 全图）。
 * 二叉堆元素为 (dist, seq, node)：距离小先出，并列时先入队先出；
 * 邻点按 NEIGHBORS 固定顺序松弛，且仅在严格更小时更新父指针 —— 等价路由此裁决。
 */
export function buildShortestPathTree(
  lum: Uint8Array,
  w: number,
  h: number,
  root: number,
  now: () => number = () => performance.now(),
): ShortestPathTree {
  const t0 = now();
  const n = w * h;
  const dist = new Int32Array(n).fill(INF);
  const parent = new Int32Array(n).fill(-1);
  const done = new Uint8Array(n);
  dist[root] = 0;

  // 懒删除二叉堆：entry = [distAtPush, seq, node]
  const heap: number[][] = [];
  let seq = 0;
  const push = (d: number, node: number) => {
    heap.push([d, seq++, node]);
    let i = heap.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (less(heap[i], heap[p])) {
        const t = heap[i];
        heap[i] = heap[p];
        heap[p] = t;
        i = p;
      } else break;
    }
  };
  const less = (a: number[], b: number[]) => a[0] < b[0] || (a[0] === b[0] && a[1] < b[1]);
  const pop = (): number[] | null => {
    if (heap.length === 0) return null;
    const top = heap[0];
    const last = heap.pop()!;
    if (heap.length > 0) {
      heap[0] = last;
      let i = 0;
      for (;;) {
        const l = i * 2 + 1;
        const r = l + 1;
        let m = i;
        if (l < heap.length && less(heap[l], heap[m])) m = l;
        if (r < heap.length && less(heap[r], heap[m])) m = r;
        if (m === i) break;
        const t = heap[i];
        heap[i] = heap[m];
        heap[m] = t;
        i = m;
      }
    }
    return top;
  };

  push(0, root);
  let visited = 0;
  while (heap.length > 0) {
    const [d, , u] = pop()!;
    if (done[u]) continue; // 懒删除：旧条目
    done[u] = 1;
    visited++;
    void d;
    const ux = u % w;
    const uy = (u / w) | 0;
    const lu = lum[u];
    for (const [dx, dy] of NEIGHBORS) {
      const vx = ux + dx;
      const vy = uy + dy;
      if (vx < 0 || vy < 0 || vx >= w || vy >= h) continue;
      const v = vy * w + vx;
      if (done[v]) continue;
      const nd = dist[u] + edgeCost(lu, lum[v]);
      if (nd < dist[v]) {
        dist[v] = nd;
        parent[v] = u;
        push(nd, v);
      }
    }
  }
  return { root, parent, dist, visited, durationMs: now() - t0 };
}

/** 从树中取出 root→target 的最低代价路（含两端点，顺序为 root→target）。 */
export function pathFromTree(tree: ShortestPathTree, w: number, h: number, target: number): Pt[] {
  const n = w * h;
  const rev: Pt[] = [];
  let cur = target;
  // 父指针链必然回到根；防御性上限 n 步，避免异常输入死循环
  for (let guard = 0; guard <= n; guard++) {
    rev.push({ x: cur % w, y: (cur / w) | 0 });
    if (cur === tree.root) break;
    const p = tree.parent[cur];
    if (p < 0) break;
    cur = p;
  }
  rev.reverse();
  return rev;
}

/** 路径总代价（相邻像素间边代价之和），用于测试与指标核对。 */
export function pathCost(lum: Uint8Array, w: number, path: Pt[]): number {
  let c = 0;
  for (let i = 1; i < path.length; i++) {
    c += edgeCost(lum[path[i - 1].y * w + path[i - 1].x], lum[path[i].y * w + path[i].x]);
  }
  return c;
}

/**
 * 把若干条边（每条含两端点、首尾相接）拼成闭合边界像素序列：
 * - 去掉接缝处重复点与尾部/首部重复的闭合点；
 * - 消除零宽尖刺：相邻边在同一高对比轮廓两侧各自吸附时，会出现
 *   “…A,B,tip,B,A…”式的来回重描（自触而非真自交），拼接时成对剔除；
 *   跨闭合接缝的尖刺同样处理。剔除后边界才是用于填充与自交判定的多边形。
 */
export function assembleBoundary(edges: Pt[][]): Pt[] {
  const out: Pt[] = [];
  const same = (a: Pt, b: Pt) => a.x === b.x && a.y === b.y;
  for (const e of edges) {
    for (let i = 0; i < e.length; i++) {
      const p = e[i];
      if (out.length > 0 && i === 0 && same(out[out.length - 1], p)) continue; // 接缝
      // 零宽尖刺：新点与倒数第二点相同 → 末点是刺尖，成对回退
      while (out.length >= 2 && same(out[out.length - 2], p)) out.pop();
      if (out.length > 0 && same(out[out.length - 1], p)) continue;
      out.push(p);
    }
  }
  // 闭合点去重：尾部与首部相同
  while (out.length > 1 && same(out[out.length - 1], out[0])) out.pop();
  // 跨接缝尖刺：尾点与次首点相同 → 首点是刺尖，成对剔除
  while (out.length >= 3 && same(out[out.length - 1], out[1])) {
    out.pop();
    out.shift();
  }
  return out;
}

/**
 * 像素中心奇偶填充：边界像素中心为多边形顶点（倍坐标整数运算，无浮点误差）。
 * 对每个像素中心 (2px+1, 2py+1) 向右发射线，交点数为奇则在内部。
 */
export function fillEvenOdd(boundary: Pt[], w: number, h: number): { mask: Uint8Array; count: number } {
  const mask = new Uint8Array(w * h);
  let count = 0;
  const m = boundary.length;
  if (m < 3) return { mask, count };

  // 每行收集交点的倍坐标 X
  const rows: number[][] = Array.from({ length: h }, () => []);
  for (let i = 0; i < m; i++) {
    const a = boundary[i];
    const b = boundary[(i + 1) % m];
    if (a.y === b.y) continue; // 水平边不产生交点
    const X1 = 2 * a.x + 1;
    const X2 = 2 * b.x + 1;
    const yLo = Math.min(a.y, b.y);
    const yHi = Math.max(a.y, b.y);
    // 半开区间：py ∈ [yLo, yHi-1] ↔ CY ∈ [Y_lo, Y_hi)，顶点只算一次
    for (let py = yLo; py < yHi; py++) {
      if (py < 0 || py >= h) continue;
      // XINT = X1 + (CY-Y1)*(X2-X1)/(Y2-Y1)；|Y2-Y1|=2，整除无误差
      const xint = X1 + ((py - a.y) * (X2 - X1)) / (b.y - a.y);
      rows[py].push(xint);
    }
  }
  for (let py = 0; py < h; py++) {
    const xs = rows[py];
    if (xs.length === 0) continue;
    xs.sort((p, q) => p - q);
    let j = 0;
    for (let px = 0; px < w; px++) {
      const cx = 2 * px + 1;
      while (j < xs.length && xs[j] <= cx) j++;
      const crossings = xs.length - j;
      if (crossings % 2 === 1) {
        mask[py * w + px] = 1;
        count++;
      }
    }
  }
  return { mask, count };
}

function orient(a: Pt, b: Pt, c: Pt): number {
  return (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x);
}

/** 两线段严格相交（不含共线/端点相接；那类由“像素重复”分支捕获）。 */
function segmentsCross(a: Pt, b: Pt, c: Pt, d: Pt): boolean {
  const o1 = orient(a, b, c);
  const o2 = orient(a, b, d);
  const o3 = orient(c, d, a);
  const o4 = orient(c, d, b);
  return o1 * o2 < 0 && o3 * o4 < 0;
}

/**
 * 自交判定（闭合边界）：
 * - 任一像素被边界访问两次（自触）；
 * - 或两条非相邻线段严格相交（如对角 X 交叉，不共享像素）。
 */
export function detectSelfIntersection(boundary: Pt[], w: number): boolean {
  const m = boundary.length;
  if (m < 4) return false;
  const seen = new Set<number>();
  for (const p of boundary) {
    const k = p.y * w + p.x;
    if (seen.has(k)) return true;
    seen.add(k);
  }
  for (let i = 0; i < m; i++) {
    const a1 = boundary[i];
    const a2 = boundary[(i + 1) % m];
    for (let j = i + 1; j < m; j++) {
      // 跳过相邻线段（含首尾相接的一对）
      if (j === i + 1) continue;
      if (i === 0 && j === m - 1) continue;
      const b1 = boundary[j];
      const b2 = boundary[(j + 1) % m];
      if (segmentsCross(a1, a2, b1, b2)) return true;
    }
  }
  return false;
}
