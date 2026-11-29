import { expect, test, type Page } from '@playwright/test';

/**
 * 磁性套索端到端：真实 Chromium 中点选、预览、闭合、撤锚、取消与自交提示。
 * 断言基于只读钩子 window.__pixelLabLasso（仅用于核对，不参与业务逻辑）。
 */

interface LassoMetrics {
  costEpoch: number;
  treeBuilds: number;
  treeVisited: number;
  treeMs: number;
  previews: number;
  previewLen: number;
  previewMs: number;
  staleDropped: number;
}

interface LassoState {
  phase: 'idle' | 'active' | 'closed';
  anchors: number;
  edges: number;
  previewLen: number;
  previewPending: boolean;
  selectionCount: number | null;
  selfIntersect: boolean | null;
  notice: string | null;
  metrics: LassoMetrics;
}

declare global {
  interface Window {
    __pixelLabLasso: { state(): LassoState };
    __pixelLab: { ready(): boolean; state(): { stageFresh: boolean } };
  }
}

async function boot(page: Page): Promise<void> {
  await page.goto('/');
  await page.waitForFunction(
    () => {
      const hook = window.__pixelLab;
      return Boolean(hook && hook.ready() && hook.state().stageFresh);
    },
    null,
    { timeout: 20_000 },
  );
}

async function lassoState(page: Page): Promise<LassoState> {
  return page.evaluate(() => window.__pixelLabLasso.state());
}

async function waitLasso(page: Page, ok: (s: LassoState) => boolean): Promise<LassoState> {
  return page
    .waitForFunction(
      (cond) => {
        const hook = window.__pixelLabLasso;
        if (!hook) return false;
        const s = hook.state();
        // 条件函数序列化为字符串注入；返回状态对象供断言
        return eval(`(${cond})`)(s) ? s : false;
      },
      ok.toString(),
      { timeout: 10_000 },
    )
    .then((h) => h.jsonValue() as Promise<LassoState>);
}

async function stagePoint(page: Page, x: number, y: number): Promise<{ x: number; y: number }> {
  return page.evaluate(
    ([px, py]) => {
      const cv = document.querySelector<HTMLCanvasElement>('canvas.stage-canvas');
      if (!cv) throw new Error('没有舞台画布');
      const r = cv.getBoundingClientRect();
      const zoom = r.width / cv.width;
      return { x: r.left + (px + 0.5) * zoom, y: r.top + (py + 0.5) * zoom };
    },
    [x, y],
  );
}

async function clickCanvas(page: Page, x: number, y: number): Promise<void> {
  const p = await stagePoint(page, x, y);
  await page.mouse.click(p.x, p.y);
}

async function moveCanvas(page: Page, x: number, y: number): Promise<void> {
  const p = await stagePoint(page, x, y);
  await page.mouse.move(p.x, p.y);
}

test.beforeEach(async ({ page }) => {
  await boot(page);
  await page.getByTestId('tool-lasso').click();
  await expect(page.getByTestId('lasso-bar')).toBeVisible();
});

test('点选闭合生成选区：预览实时、确认连边、指标记录搜索范围与等待', async ({ page }) => {
  // 围绕人物层（22,16 起 12×18）点四个锚
  await clickCanvas(page, 20, 14);
  await waitLasso(page, (s) => s.anchors === 1);

  await moveCanvas(page, 36, 14);
  await waitLasso(page, (s) => s.previewLen > 1 && s.metrics.previews >= 1);
  await clickCanvas(page, 36, 14);
  await clickCanvas(page, 36, 36);
  await clickCanvas(page, 20, 36);
  await waitLasso(page, (s) => s.anchors === 4 && s.edges === 3);

  // 移动实时预览末锚到目标的最低代价路
  await moveCanvas(page, 24, 20);
  const before = await waitLasso(page, (s) => s.previewLen > 1);
  expect(before.metrics.treeVisited).toBe(64 * 48); // 搜索范围：全图像素
  expect(before.metrics.treeBuilds).toBeGreaterThanOrEqual(3);
  expect(before.metrics.treeMs).toBeGreaterThanOrEqual(0); // 等待：建树耗时已记录

  // 回到首锚附近点击 → 闭合
  await clickCanvas(page, 20, 14);
  const closed = await waitLasso(page, (s) => s.phase === 'closed');
  expect(closed.selectionCount).toBeGreaterThan(0);
  expect(closed.selfIntersect).toBe(false);
  await expect(page.getByTestId('lasso-state')).toContainText('已闭合');
  await expect(page.getByTestId('lasso-selection')).toContainText('选区');

  // 清除选区
  await page.getByTestId('lasso-clear').click();
  await waitLasso(page, (s) => s.selectionCount === null);
});

test('固定锚逐个可撤（Backspace）', async ({ page }) => {
  await clickCanvas(page, 20, 14);
  await clickCanvas(page, 36, 14);
  await clickCanvas(page, 36, 36);
  await waitLasso(page, (s) => s.anchors === 3 && s.edges === 2);

  await page.keyboard.press('Backspace');
  await waitLasso(page, (s) => s.anchors === 2 && s.edges === 1);
  await page.keyboard.press('Backspace');
  await waitLasso(page, (s) => s.anchors === 1 && s.edges === 0);
  await page.keyboard.press('Backspace');
  await waitLasso(page, (s) => s.anchors === 0 && s.phase === 'idle');
});

test('取消不建选区（Esc）', async ({ page }) => {
  await clickCanvas(page, 20, 14);
  await clickCanvas(page, 36, 14);
  await clickCanvas(page, 36, 36);
  await waitLasso(page, (s) => s.anchors === 3);
  await page.keyboard.press('Escape');
  const s = await waitLasso(page, (st) => st.phase === 'idle');
  expect(s.anchors).toBe(0);
  expect(s.selectionCount).toBeNull();
});

test('自交轮廓：按相同奇偶规则填充并提示形状', async ({ page }) => {
  // 蝴蝶结：两条对角路径必然相交（TL→BR 与 TR→BL）
  await clickCanvas(page, 8, 8);
  await clickCanvas(page, 56, 40);
  await clickCanvas(page, 56, 8);
  await clickCanvas(page, 8, 40);
  await waitLasso(page, (s) => s.anchors === 4);
  await page.keyboard.press('Enter');
  const s = await waitLasso(page, (st) => st.phase === 'closed');
  expect(s.selfIntersect).toBe(true);
  expect(s.selectionCount).toBeGreaterThan(0);
  expect(s.notice).toContain('自交');
  await expect(page.getByTestId('lasso-notice')).toBeVisible();
});

test('同锚附近反复移动鼠标：只建一次树，预览复用', async ({ page }) => {
  await clickCanvas(page, 20, 14);
  await moveCanvas(page, 36, 14);
  await waitLasso(page, (s) => s.metrics.previews >= 1);
  await clickCanvas(page, 36, 14);
  await moveCanvas(page, 36, 20);
  await waitLasso(page, (s) => s.metrics.treeBuilds === 2 && s.metrics.previews >= 2);

  // 同一末锚附近连改目标：不再建树，预览次数随移动增加
  for (const [x, y] of [
    [36, 24],
    [36, 28],
    [34, 30],
    [32, 32],
    [36, 36],
  ] as const) {
    await moveCanvas(page, x, y);
  }
  const s = await waitLasso(page, (st) => st.metrics.previews >= 7);
  expect(s.metrics.treeBuilds).toBe(2); // 每个锚一次，连改目标不重算
  expect(s.metrics.treeVisited).toBe(64 * 48);
});
