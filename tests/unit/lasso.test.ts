import { describe, expect, it } from 'vitest';
import {
  COST_MAX,
  COST_MIN,
  assembleBoundary,
  buildShortestPathTree,
  detectSelfIntersection,
  edgeCost,
  fillEvenOdd,
  luminanceFromRgba,
  pathCost,
  pathFromTree,
  type Pt,
} from '../../src/engine/lasso';
import { LassoSession } from '../../src/state/lassoSession';

/** 内部均匀（白块 255）、轮廓对比鲜明（外黑 0）的小图 */
function squareImage(w = 24, h = 24, lo = 6, hi = 17): Uint8Array {
  const lum = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (x >= lo && x <= hi && y >= lo && y <= hi) lum[y * w + x] = 255;
    }
  }
  return lum;
}

function uniformImage(w: number, h: number, v = 100): Uint8Array {
  return new Uint8Array(w * h).fill(v);
}

function rgbaOf(px: Array<[number, number, number, number]>): Uint8ClampedArray {
  const b = new Uint8ClampedArray(px.length * 4);
  px.forEach(([r, g, bl, a], i) => {
    b[i * 4] = r;
    b[i * 4 + 1] = g;
    b[i * 4 + 2] = bl;
    b[i * 4 + 3] = a;
  });
  return b;
}

describe('亮度与代价（钉死的整数公式）', () => {
  it('整数亮度 L = floor((299R+587G+114B)/1000)，alpha 不参与', () => {
    const bytes = rgbaOf([
      [0, 0, 0, 255],
      [255, 255, 255, 255],
      [255, 0, 0, 255],
      [0, 255, 0, 255],
      [0, 0, 255, 255],
      [10, 20, 30, 0], // 透明：亮度只看 RGB
      [10, 20, 30, 255],
    ]);
    const lum = luminanceFromRgba(bytes, 7, 1);
    expect([...lum]).toEqual([0, 255, 76, 149, 29, 18, 18]);
    expect(lum[5]).toBe(lum[6]); // alpha 不影响亮度
  });

  it('八邻边代价 = 1 + 255 - |亮度差|，值域 [1,256]', () => {
    expect(edgeCost(0, 0)).toBe(256);
    expect(edgeCost(0, 255)).toBe(1);
    expect(edgeCost(255, 0)).toBe(1);
    expect(edgeCost(100, 120)).toBe(236);
    expect(COST_MIN).toBe(1);
    expect(COST_MAX).toBe(256);
  });
});

describe('最短路树：边缘偏好、等价路裁决、可重复', () => {
  it('内部均匀、轮廓对比鲜明的小图上：绕边比穿内便宜', () => {
    const w = 24;
    const h = 24;
    const lum = squareImage(w, h);
    const a = { x: 6, y: 6 }; // 白块左上角
    const b = { x: 17, y: 17 }; // 白块右下角
    const tree = buildShortestPathTree(lum, w, h, a.y * w + a.x);
    const path = pathFromTree(tree, w, h, b.y * w + b.x);

    // 穿内的直线路径（对角线）代价：11 步 × 256
    const straight: Pt[] = [];
    for (let i = 0; i <= 11; i++) straight.push({ x: 6 + i, y: 6 + i });
    const costStraight = pathCost(lum, w, straight);
    expect(costStraight).toBe(11 * 256);

    const costPath = pathCost(lum, w, path);
    expect(costPath).toBeLessThan(costStraight);
    // 绕边路不进入深内部（离边界 ≥2 的区域）
    for (const p of path) {
      const deep = p.x >= 8 && p.x <= 15 && p.y >= 8 && p.y <= 15;
      expect(deep).toBe(false);
    }
    expect(path[0]).toEqual(a);
    expect(path[path.length - 1]).toEqual(b);
  });

  it('等价路按固定邻序裁决：均匀图上 (0,0)→(3,0) 走直线行', () => {
    const w = 8;
    const h = 8;
    const lum = uniformImage(w, h);
    const tree = buildShortestPathTree(lum, w, h, 0);
    const path = pathFromTree(tree, w, h, 3);
    expect(path).toEqual([
      { x: 0, y: 0 },
      { x: 1, y: 0 },
      { x: 2, y: 0 },
      { x: 3, y: 0 },
    ]);
    // 竖直方向同理：(6,1)→(6,6) 走直线列
    const tree2 = buildShortestPathTree(lum, w, h, 1 * w + 6);
    const path2 = pathFromTree(tree2, w, h, 6 * w + 6);
    expect(path2).toEqual([
      { x: 6, y: 1 },
      { x: 6, y: 2 },
      { x: 6, y: 3 },
      { x: 6, y: 4 },
      { x: 6, y: 5 },
      { x: 6, y: 6 },
    ]);
  });

  it('同一亮度图 + 同一锚点 → 同一棵树 → 同一条路（可重复）', () => {
    const w = 24;
    const h = 24;
    const lum = squareImage(w, h);
    const t1 = buildShortestPathTree(lum, w, h, 6 * w + 6);
    const t2 = buildShortestPathTree(lum, w, h, 6 * w + 6);
    expect([...t1.parent]).toEqual([...t2.parent]);
    expect([...t1.dist]).toEqual([...t2.dist]);
    const p1 = pathFromTree(t1, w, h, 17 * w + 17);
    const p2 = pathFromTree(t2, w, h, 17 * w + 17);
    expect(p1).toEqual(p2);
    // 搜索范围 = 全图像素数（单源全图树）
    expect(t1.visited).toBe(w * h);
    expect(t1.durationMs).toBeGreaterThanOrEqual(0);
  });
});

describe('会话：预览/确认/恢复同一边，同锚反复移动复用树', () => {
  it('确认连边 = 当前预览的同一条路径；撤销后重预览仍是同一条', () => {
    const w = 24;
    const h = 24;
    const lum = squareImage(w, h);
    const s = new LassoSession(w, h);
    s.setLuminance(lum);
    s.addAnchor({ x: 6, y: 6 });
    s.ensureTree();
    const target = { x: 17, y: 17 };
    s.requestPreview(target);
    const previewed = s.snapshot().preview!;
    expect(previewed.length).toBeGreaterThan(1);

    s.addAnchor(target); // 确认：提交的就是预览那条
    const edge = s.snapshot().edges[0];
    expect(edge).toEqual(previewed);

    // 撤销该锚后，对同一目标重新预览：同代价同锚 → 同一条边
    expect(s.undoAnchor()).toBe(true);
    s.ensureTree();
    s.requestPreview(target);
    expect(s.snapshot().preview).toEqual(previewed);
  });

  it('同锚附近反复移动鼠标：只建一次树，预览全部复用', () => {
    const w = 24;
    const h = 24;
    const lum = squareImage(w, h);
    const s = new LassoSession(w, h);
    s.setLuminance(lum);
    s.addAnchor({ x: 6, y: 6 });
    s.ensureTree();
    for (let i = 0; i < 50; i++) {
      s.requestPreview({ x: 14 + (i % 5), y: 14 + ((i / 5) | 0) % 5 });
    }
    const m = s.snapshot().metrics;
    expect(m.treeBuilds).toBe(1);
    expect(m.previews).toBe(50);
    expect(m.treeVisited).toBe(w * h);
    expect(m.treeMs).toBeGreaterThanOrEqual(0);
    expect(m.previewLen).toBeGreaterThan(0);
  });

  it('固定锚逐个可撤；取消不建选区', () => {
    const w = 16;
    const h = 16;
    const s = new LassoSession(w, h);
    s.setLuminance(uniformImage(w, h));
    s.addAnchor({ x: 1, y: 1 });
    s.addAnchor({ x: 6, y: 1 });
    s.addAnchor({ x: 6, y: 6 });
    expect(s.snapshot().anchors).toHaveLength(3);
    expect(s.snapshot().edges).toHaveLength(2);

    expect(s.undoAnchor()).toBe(true);
    expect(s.snapshot().anchors).toHaveLength(2);
    expect(s.snapshot().edges).toHaveLength(1);
    expect(s.undoAnchor()).toBe(true);
    expect(s.undoAnchor()).toBe(true); // 撤回首锚 → 空闲
    expect(s.snapshot().anchors).toHaveLength(0);
    expect(s.snapshot().phase).toBe('idle');
    expect(s.undoAnchor()).toBe(false);

    // 取消：不建选区
    s.addAnchor({ x: 1, y: 1 });
    s.addAnchor({ x: 6, y: 1 });
    s.addAnchor({ x: 6, y: 6 });
    s.cancel();
    const snap = s.snapshot();
    expect(snap.phase).toBe('idle');
    expect(snap.anchors).toHaveLength(0);
    expect(snap.selection).toBeNull();
  });
});

describe('闭合：像素中心奇偶填充与自交', () => {
  it('矩形环闭合 → 奇偶填充像素数精确（1..5 行列，共 25 像素）', () => {
    const w = 8;
    const h = 8;
    const s = new LassoSession(w, h);
    s.setLuminance(uniformImage(w, h));
    s.addAnchor({ x: 1, y: 1 });
    s.addAnchor({ x: 6, y: 1 });
    s.addAnchor({ x: 6, y: 6 });
    s.addAnchor({ x: 1, y: 6 });
    expect(s.close()).toBe(true);
    const sel = s.snapshot().selection!;
    expect(sel.selfIntersect).toBe(false);
    expect(sel.count).toBe(25);
    const at = (x: number, y: number) => sel.mask[y * w + x];
    expect(at(1, 1)).toBe(1); // 顶点像素中心在边界上，按半开规则计入
    expect(at(5, 5)).toBe(1);
    expect(at(6, 6)).toBe(0); // 右下角顶点按半开规则不计
    expect(at(0, 0)).toBe(0);
    expect(at(7, 7)).toBe(0);
  });

  it('少于 3 个锚不能闭合', () => {
    const s = new LassoSession(8, 8);
    s.setLuminance(uniformImage(8, 8));
    s.addAnchor({ x: 1, y: 1 });
    s.addAnchor({ x: 6, y: 1 });
    expect(s.close()).toBe(false);
    expect(s.snapshot().selection).toBeNull();
  });

  it('自交（蝴蝶结）轮廓：同样按奇偶填充并给出形状提示', () => {
    const w = 8;
    const h = 8;
    const s = new LassoSession(w, h);
    s.setLuminance(uniformImage(w, h));
    // 对角交叉：(1,1)→(6,6) 与 (6,1)→(1,6) 在中点 X 交叉
    s.addAnchor({ x: 1, y: 1 });
    s.addAnchor({ x: 6, y: 6 });
    s.addAnchor({ x: 6, y: 1 });
    s.addAnchor({ x: 1, y: 6 });
    expect(s.close()).toBe(true);
    const snap = s.snapshot();
    expect(snap.selection!.selfIntersect).toBe(true);
    expect(snap.selection!.count).toBeGreaterThan(0);
    expect(snap.notice).toContain('自交');
  });

  it('detectSelfIntersection：像素重复与对角 X 交叉都能识别', () => {
    const square: Pt[] = [
      { x: 1, y: 1 },
      { x: 5, y: 1 },
      { x: 5, y: 5 },
      { x: 1, y: 5 },
    ];
    expect(detectSelfIntersection(square, 8)).toBe(false);
    const repeated: Pt[] = [
      { x: 1, y: 1 },
      { x: 2, y: 1 },
      { x: 3, y: 1 },
      { x: 2, y: 1 }, // 自触：像素重复
      { x: 1, y: 2 },
    ];
    expect(detectSelfIntersection(repeated, 8)).toBe(true);
    const cross: Pt[] = [
      { x: 1, y: 1 },
      { x: 2, y: 2 },
      { x: 2, y: 1 },
      { x: 1, y: 2 }, // 与第一段对角 X 交叉
    ];
    expect(detectSelfIntersection(cross, 8)).toBe(true);
  });

  it('fillEvenOdd：边界像素中心为顶点，像素中心奇偶判定', () => {
    // 直接构造矩形环边界（顶点 1..6 的像素中心）
    const ring: Pt[] = [];
    for (let x = 1; x <= 6; x++) ring.push({ x, y: 1 });
    for (let y = 2; y <= 6; y++) ring.push({ x: 6, y });
    for (let x = 5; x >= 1; x--) ring.push({ x, y: 6 });
    for (let y = 5; y >= 2; y--) ring.push({ x: 1, y });
    const { mask, count } = fillEvenOdd(ring, 8, 8);
    expect(count).toBe(25);
    expect(mask[1 * 8 + 1]).toBe(1);
    expect(mask[5 * 8 + 5]).toBe(1);
    expect(mask[6 * 8 + 6]).toBe(0);
    expect(mask[0]).toBe(0);
    // 少于 3 个顶点不填充
    expect(fillEvenOdd([{ x: 1, y: 1 }], 8, 8).count).toBe(0);
  });

  it('assembleBoundary：接缝去重、闭合点去重', () => {
    const e1: Pt[] = [
      { x: 0, y: 0 },
      { x: 1, y: 0 },
      { x: 2, y: 0 },
    ];
    const e2: Pt[] = [
      { x: 2, y: 0 },
      { x: 2, y: 1 },
    ];
    const e3: Pt[] = [
      { x: 2, y: 1 },
      { x: 1, y: 1 },
      { x: 0, y: 0 },
    ];
    expect(assembleBoundary([e1, e2, e3])).toEqual([
      { x: 0, y: 0 },
      { x: 1, y: 0 },
      { x: 2, y: 0 },
      { x: 2, y: 1 },
      { x: 1, y: 1 },
    ]);
  });

  it('assembleBoundary：消除相邻边来回重描的零宽尖刺（不误报自交）', () => {
    // 两条边在同一轮廓两侧各自吸附：edge2 开头反向重描 edge1 尾部
    const e1: Pt[] = [
      { x: 1, y: 1 },
      { x: 2, y: 1 },
      { x: 3, y: 1 },
      { x: 4, y: 2 },
      { x: 5, y: 1 }, // 尖刺尖
    ];
    const e2: Pt[] = [
      { x: 5, y: 1 },
      { x: 4, y: 2 }, // 重描开始
      { x: 3, y: 1 },
      { x: 3, y: 3 },
      { x: 1, y: 3 },
    ];
    const e3: Pt[] = [
      { x: 1, y: 3 },
      { x: 1, y: 1 },
    ];
    const boundary = assembleBoundary([e1, e2, e3]);
    expect(boundary).toEqual([
      { x: 1, y: 1 },
      { x: 2, y: 1 },
      { x: 3, y: 1 },
      { x: 3, y: 3 },
      { x: 1, y: 3 },
    ]);
    expect(detectSelfIntersection(boundary, 8)).toBe(false);
  });
});

describe('失效：源图/代价变化与旧目标不盖新预览', () => {
  it('setLuminance 使旧树与临时路径失效，已确认的边保留', () => {
    const w = 24;
    const h = 24;
    const s = new LassoSession(w, h);
    s.setLuminance(squareImage(w, h));
    s.addAnchor({ x: 6, y: 6 });
    s.addAnchor({ x: 17, y: 6 });
    s.ensureTree();
    s.requestPreview({ x: 17, y: 17 });
    expect(s.snapshot().preview).not.toBeNull();
    const epoch0 = s.costEpoch;
    const edgesBefore = s.snapshot().edges.length;

    s.setLuminance(squareImage(w, h, 4, 19)); // 源图变 → 代价版本 +1
    const snap = s.snapshot();
    expect(s.costEpoch).toBe(epoch0 + 1);
    expect(snap.preview).toBeNull(); // 临时路径失效
    expect(snap.edges).toHaveLength(edgesBefore); // 已确认的边保留
    expect(snap.anchors).toHaveLength(2);

    // 新代价下重建：预览恢复且反映新图
    s.ensureTree();
    s.requestPreview({ x: 17, y: 17 });
    expect(s.snapshot().preview).not.toBeNull();
  });

  it('树未就绪时连改目标：旧目标被取代丢弃，晚到旧请求不盖新预览', () => {
    const w = 24;
    const h = 24;
    const s = new LassoSession(w, h);
    s.setLuminance(squareImage(w, h));
    s.addAnchor({ x: 6, y: 6 });
    // 未建树：连续移动 → 只登记最新目标，旧目标计丢弃
    const id1 = s.requestPreview({ x: 10, y: 10 });
    const id2 = s.requestPreview({ x: 12, y: 12 });
    const id3 = s.requestPreview({ x: 14, y: 14 });
    expect(s.snapshot().previewPending).toBe(true);
    expect(s.snapshot().metrics.staleDropped).toBe(2);

    // 建树后为最新目标补算；旧序号一律取不到预览
    s.ensureTree();
    s.flushPending();
    const preview = s.snapshot().preview!;
    expect(preview[preview.length - 1]).toEqual({ x: 14, y: 14 });
    expect(s.resolvePreview(id1)).toBeNull();
    expect(s.resolvePreview(id2)).toBeNull();
    expect(s.resolvePreview(id3)).not.toBeNull();
    expect(s.snapshot().metrics.staleDropped).toBe(4);

    // 代价变化使 pending 失效同样计丢弃（先让末锚变化使树失效，制造 pending）
    s.addAnchor({ x: 8, y: 8 });
    s.requestPreview({ x: 9, y: 9 });
    expect(s.snapshot().previewPending).toBe(true);
    s.setLuminance(squareImage(w, h));
    expect(s.snapshot().previewPending).toBe(false);
    expect(s.snapshot().metrics.staleDropped).toBe(5);
  });
});
