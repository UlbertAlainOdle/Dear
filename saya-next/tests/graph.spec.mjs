import { expect, test } from '@playwright/test';
import { join } from 'node:path';
import { ResearchLedger } from '../src/research-ledger.mjs';
import { testLab } from './lab.mjs';

test('the graph opens memory sources for correction and paginates the research ledger', async ({ page }) => {
  const lab = await testLab('pi-faux', 24, { SAYA_LAB_GRAPH: '1' });
  try {
    const base = await lab.start();
    const ledger = new ResearchLedger(join(lab.root, 'lab', 'state', 'research.sqlite3'));
    try {
      for (let index = 0; index < 125; index += 1) {
        ledger.publishCandidate(`fixture-${index}`, {
          status: 'pending', topic: `研究记录 ${index}`, claim: '合成研究结论', confidence: 'low',
          counterexample_note: '仅用于图谱复验',
          evidence: [{ source_id: 'synthetic', title: '原始资料', quote: '合成来源', relation: 'supports', url: 'https://example.invalid/' }],
        }, index);
      }
    } finally {
      ledger.close();
    }
    await page.goto(base);
    const graph = page.getByRole('region', { name: '记忆与研究图谱' });
    const graphButton = page.getByRole('button', { name: '查看图谱' });
    const message = page.getByRole('textbox', { name: '消息' });
    await graphButton.click();
    await expect(graph.getByText('当前会话暂无可显示的记忆。')).toBeVisible();
    await expect(graph.getByText('1–10', { exact: true })).toBeVisible();
    await page.route(url => url.pathname === '/api/research/graph' && url.searchParams.has('after'),
      route => route.fulfill({ status: 503, json: { error: 'test_retry' } }), { times: 1 });
    await graph.getByRole('button', { name: '下一页' }).click();
    await expect(graph.getByText('下一页读取失败，请重试。')).toBeVisible();
    await expect(graph.getByRole('link', { name: '研究记录 124 · 待验证 · 1 条来源' })).toBeVisible();
    await graph.getByRole('button', { name: '下一页' }).click();
    await expect(graph.getByRole('link', { name: '研究记录 114 · 待验证 · 1 条来源' })).toBeVisible();
    await message.fill('还记得测试茶杯叫什么吗？');
    await page.getByRole('button', { name: '发送' }).click();
    await graph.getByRole('button', { name: /还记得测试茶杯叫什么吗？ · 当前版本/u }).press('Enter');
    await expect(page.locator('#source blockquote')).toContainText('蓝叶杯');
    await page.getByLabel('纠正记忆').fill('测试茶杯叫云杉杯。');
    await page.getByRole('button', { name: '预览修改' }).click();
    await page.getByRole('button', { name: '确认纠错' }).click();
    await expect(graph.getByText(/已失效/u)).toBeVisible();
    await message.fill('还记得测试茶杯叫什么吗？');
    await page.getByRole('button', { name: '发送' }).click();
    await expect(page.locator('.assistant').last()).toContainText('云杉杯');
    let releaseSource;
    const sourceResponse = new Promise(resolve => { releaseSource = resolve; });
    await page.route(url => url.pathname.endsWith('/source'), async route => {
      await sourceResponse;
      await route.continue();
    }, { times: 1 });
    await graph.getByRole('button', { name: /当前版本/u }).click();
    try { await expect(page.locator('#source')).toBeHidden(); } finally { releaseSource(); }
    await expect(page.locator('#source textarea')).toHaveValue('测试茶杯叫云杉杯。');

    await page.getByLabel('临时会话').check();
    await page.getByRole('button', { name: '新会话' }).click();
    await expect(graphButton).toBeDisabled();
    await expect(graph).toBeHidden();
    await page.getByRole('button', { name: /茶杯实验/u }).click();
    await graphButton.click();
    const nextResearch = graph.getByRole('button', { name: '下一页' });
    for (let index = 1; index <= 12; index += 1) {
      await nextResearch.click();
      await expect(graph.getByText(index === 12 ? '121–125 / 125' : `${index * 10 + 1}–${index * 10 + 10}`, { exact: true })).toBeVisible();
    }
    await expect(nextResearch).toBeDisabled();
    await graph.getByRole('link', { name: '研究记录 0 · 待验证 · 1 条来源' }).click();
    await expect(page.locator('#fixture-0 blockquote')).toHaveText('合成来源');
    await expect(page.locator('#fixture-0 blockquote')).toBeVisible();
  } finally {
    await lab.close();
  }
});

test('the graph finds old research titles and opens their sources in a large ledger', async ({ page }) => {
  const lab = await testLab('stub', 24, { SAYA_LAB_GRAPH: '1' });
  try {
    const base = await lab.start();
    const ledger = new ResearchLedger(join(lab.root, 'lab', 'state', 'research.sqlite3'));
    try {
      for (let index = 0; index < 5000; index += 1) {
        const title = index < 12 ? 'AI %_ 归档 ' : '常规研究 ';
        ledger.publishCandidate(`scale-${String(index).padStart(4, '0')}`, {
          status: 'pending', topic: `${title}${index}`, claim: '合成研究结论', confidence: 'low',
          counterexample_note: '合成反例',
          evidence: [{ source_id: 'fixture', title: '原始记录', quote: `来源正文 ${index}`, relation: 'supports' }],
        }, Math.floor(index / 3));
      }
    } finally {
      ledger.close();
    }
    await page.goto(base);
    await page.getByRole('button', { name: '查看图谱' }).click();
    const graph = page.getByRole('region', { name: '记忆与研究图谱' });
    const regular = graph.getByRole('link', { name: '常规研究 4998 · 待验证 · 1 条来源' });
    await expect(regular).toBeVisible();
    const title = graph.getByRole('searchbox', { name: '研究标题' });
    await title.fill('ai %_');
    await page.route(url => url.pathname === '/api/research/graph' && url.searchParams.has('topic'),
      route => route.fulfill({ status: 503, json: { error: 'fixture' } }), { times: 1 });
    await title.press('Enter');
    await expect(graph.getByText('查找失败，已保留之前的结果。')).toBeVisible();
    await expect(regular).toBeVisible();
    await title.press('Enter');
    await expect(graph.getByRole('link', { name: 'AI %_ 归档 11 · 待验证 · 1 条来源' })).toBeVisible();
    await expect(regular).toHaveCount(0);
    await graph.getByRole('button', { name: '下一页' }).click();
    await expect(graph.getByText('11–12 / 12', { exact: true })).toBeVisible();
    await graph.getByRole('button', { name: '上一页' }).click();
    await expect(graph.getByText('1–10 / 12', { exact: true })).toBeVisible();
    await title.fill('无此标题');
    await title.press('Enter');
    await expect(graph.getByText('没有匹配的研究记录。')).toBeVisible();
    await title.clear();
    await title.press('Enter');
    await expect(regular).toBeVisible();
    await title.fill('AI %_');
    await title.press('Enter');
    await expect(graph.getByRole('link', { name: 'AI %_ 归档 11 · 待验证 · 1 条来源' })).toBeVisible();
    await page.getByRole('textbox', { name: '消息' }).fill('还记得测试茶杯叫什么吗？');
    await page.getByRole('button', { name: '发送' }).click();
    await expect(graph.getByRole('button', { name: /还记得测试茶杯叫什么吗？ · 当前版本/u })).toBeVisible();
    await expect(title).toHaveValue('AI %_');
    await expect(graph.getByRole('link', { name: 'AI %_ 归档 11 · 待验证 · 1 条来源' })).toBeVisible();
    await graph.getByRole('button', { name: '下一页' }).click();
    const mismatch = await page.request.get(`${base}/api/research/graph?after=scale-4998&topic=AI`);
    expect(mismatch.status()).toBe(404);
    const overLimit = await page.request.get(`${base}/api/research/graph?topic=${'a'.repeat(101)}`);
    expect(overLimit.status()).toBe(400);
    await graph.getByRole('link', { name: 'AI %_ 归档 2 · 待验证 · 1 条来源' }).click();
    await expect(page.locator('#scale-0002 blockquote')).toHaveText('来源正文 2');
    await expect(page.locator('#scale-0002 blockquote')).toBeVisible();
  } finally {
    await lab.close();
  }
});
