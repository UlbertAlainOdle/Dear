import { expect, test } from '@playwright/test';
import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { NotificationStore } from '../src/notifications.mjs';
import { ResearchLedger } from '../src/research-ledger.mjs';
import { request, testLab } from './lab.mjs';

const run = promisify(execFile);
const script = fileURLToPath(new URL('../scripts/research-lab.sh', import.meta.url));

test('research workbench reads sources and operator audit from the server', async ({ page }) => {
  const lab = await testLab();
  try {
    const base = await lab.start();
    const env = { ...process.env, SAYA_LAB_DIR: join(lab.root, 'lab'), SAYA_LAB_NODE: process.execPath };
    await page.goto(base);
    await page.getByRole('link', { name: '研究工作台' }).click();
    await expect(page.getByRole('status')).toContainText('台账为空');
    await run(script, ['run'], { env });
    await page.getByRole('button', { name: '刷新' }).click();
    await expect(page.getByRole('article')).toHaveCount(3);
    const candidate = page.getByRole('article').filter({ hasText: '漏跑合并与时效' });
    await expect(candidate).toContainText('待验证');
    await candidate.getByText('来源与反例').click();
    await expect(candidate).toContainText('合并后无法重建序列');
    const records = (await request(base, '/api/research')).body.findings;
    const conflict = records.find(entry => entry.topic === '漏跑合并与时效');
    await page.goto('about:blank');
    await page.goto(`${base}/research#${conflict.id}`);
    await expect(candidate).toHaveAttribute('id', conflict.id);
    await expect(candidate).toBeInViewport();
    expect((await request(base, '/api/research', { id: conflict.id, status: 'refuted' })).status).toBe(404);
    await run(script, ['review', conflict.id, String(conflict.version), 'refuted', '合成逐时点取样构成反例。'], { env });
    await page.getByRole('button', { name: '刷新' }).click();
    await expect(candidate).toContainText('已推翻');
    await page.getByText('审计记录', { exact: true }).click();
    await expect(page.getByText(/操作者审阅.*合成逐时点取样构成反例/u)).toBeVisible();
    await expect(page.getByText(/拦截研究越权动作/u)).toHaveCount(3);
    await run(script, ['publish-sources'], { env });
    const revision = await run(script, ['publish-sources'], { env });
    expect(JSON.parse(revision.stdout).added).toBe(0);
    await page.getByRole('button', { name: '刷新' }).click();
    await expect(page.getByRole('article')).toHaveCount(6);
    const backup = page.getByRole('article').filter({ hasText: 'Git 与离机备份应各保存什么？' });
    await expect(backup).toContainText('待验证');
    await backup.getByText('来源与反例').click();
    await expect(backup.getByRole('link', { name: 'SQLite Online Backup API' })).toHaveAttribute('href', 'https://sqlite.org/backup.html');

    const ledger = new ResearchLedger(join(lab.root, 'lab', 'state', 'research.sqlite3'));
    const quote = 'Errors increased when a previously recorded preference changed.';
    try {
      ledger.publishCandidate('public-counterexample-fixture', {
        status: 'pending', topic: '合成公开反例', claim: '继续核对适用条件。', confidence: 'low',
        counterexample_note: '偏好变化后错误增加。',
        evidence: [{ source_id: 'support', title: '合成支持摘要', quote: 'Synthetic abstract.', relation: 'supports' },
          { source_id: 'counter', title: '合成反例摘要', quote, relation: 'contradicts', url: 'https://doi.org/10.12345/test' }],
        retrieval: { provider: 'Crossref', retrieved_at: '2026-11-25T06:00:00Z', synthesis: 'local_model',
          searches: [{ query: 'synthetic fixture', count: 2 }] },
      });
    } finally { ledger.close(); }
    await page.getByRole('button', { name: '刷新' }).click();
    const publicCandidate = page.getByRole('article').filter({ hasText: '合成公开反例' });
    await expect(publicCandidate).toContainText('待验证');
    await publicCandidate.getByText('来源与反例').click();
    await expect(publicCandidate.getByText('潜在反例 · 摘要待核 ·')).toBeVisible();
    await expect(publicCandidate.getByText(quote)).toBeVisible();
  } finally {
    await lab.close();
  }
});

test('workbench finds archived titles and opens their own audit with the graph disabled', async ({ page }) => {
  const lab = await testLab('stub', 24, { SAYA_LAB_GRAPH: '0' });
  try {
    const base = await lab.start();
    const ledger = new ResearchLedger(join(lab.root, 'lab', 'state', 'research.sqlite3'));
    try {
      for (let index = 0; index < 125; index++) {
        const id = `archive-${String(index).padStart(3, '0')}`;
        ledger.publishCandidate(id, {
          status: 'pending', confidence: 'low', topic: index < 12 ? `早期档案 ${index}` : `常规记录 ${index}`,
          claim: '候选结论用于复验。', counterexample_note: '待核对。',
          evidence: [{ source_id: 'fixture', title: '原始记录', quote: `来源正文 ${index}`, relation: 'supports' }],
        }, Math.floor(index / 3));
        if (!index) ledger.review({ id, version: 1, status: 'confirmed', note: '最早的独立审阅。' }, 5);
      }
    } finally {
      ledger.close();
    }
    await page.goto(`${base}/research`);
    await expect(page.getByRole('article')).toHaveCount(10);
    await expect(page.getByText('常规记录 124')).toBeVisible();
    const search = page.getByRole('searchbox', { name: '研究标题' });
    await search.fill('早期档案');
    await page.route(url => url.pathname === '/api/research/page' && url.searchParams.get('topic') === '早期档案',
      route => route.fulfill({ status: 503 }), { times: 1 });
    await search.press('Enter');
    await expect(page.getByRole('status')).toContainText('台账读取失败');
    await expect(page.getByText('常规记录 124')).toBeVisible();
    await search.press('Enter');
    await expect(page.getByText('早期档案 11')).toBeVisible();
    await page.getByRole('button', { name: '下一页' }).click();
    await expect(page.getByRole('article')).toHaveCount(2);
    await page.getByRole('button', { name: '刷新' }).click();
    await expect(page.getByRole('status')).toContainText('第 2 页');
    await page.getByRole('article').filter({ hasText: '早期档案 2' }).getByRole('link', { name: '查看本条审计' }).click();
    await expect(page.getByText('当前记录 · 早期档案 2')).toBeVisible();
    await expect(page.locator('#audit-log li')).toHaveCount(1);
    await page.goto(`${base}/research#archive-000`);
    await expect(page.locator('#archive-000 blockquote')).toHaveText('来源正文 0');
    await expect(page.locator('#archive-000 blockquote')).toBeVisible();
    await page.locator('#archive-000').getByRole('link', { name: '查看本条审计' }).click();
    await expect(page.getByText('当前记录 · 早期档案 0')).toBeVisible();
    await expect(page.locator('#audit-log li')).toHaveCount(2);
    await expect(page.locator('#audit-log')).toContainText('最早的独立审阅。');
    expect((await request(base, '/api/research/graph')).status).toBe(404);
  } finally {
    await lab.close();
  }
});

test('a research notice opens its finding and stays read after reload', async ({ page }) => {
  const lab = await testLab();
  try {
    const base = await lab.start();
    const state = join(lab.root, 'lab', 'state');
    const ledger = new ResearchLedger(join(state, 'research.sqlite3'));
    const notices = new NotificationStore(state);
    try {
      const candidate = {
        status: 'pending', confidence: 'low', topic: '每日研究的合成记录', claim: '验证站内待阅入口。', counterexample_note: '待核对。',
        evidence: [{ source_id: 'fixture', title: '合成摘要', quote: '来源正文。', relation: 'supports' }],
      };
      ledger.publishCandidate('inbox-fixture', candidate, 1);
      ledger.publishCandidate('later-fixture', { ...candidate, topic: '迟到的研究候选' }, 2);
      notices.enqueue({ id: 'research:1795649400000', title: '有新的研究待阅', path: '/research#inbox-fixture' });
      notices.enqueue({ id: 'desktop-fixture', title: '合成桌面消息', path: '/research' });
    } finally {
      notices.close();
      ledger.close();
    }
    await page.goto(base + '/research');
    const inbox = page.getByRole('region', { name: '研究待阅' });
    await expect(inbox).toBeVisible();
    await expect(inbox.getByRole('listitem')).toHaveCount(1);
    await inbox.getByRole('link', { name: '有新的研究待阅' }).click();
    await expect(page.locator('#inbox-fixture blockquote')).toBeVisible();
    await inbox.getByRole('button', { name: '标为已读' }).click();
    await expect(inbox).toBeHidden();
    await page.reload();
    await expect(page.locator('#inbox-fixture blockquote')).toBeVisible();
    expect((await request(base, '/api/research/inbox')).body.unread).toEqual([]);
    await expect(inbox).toBeHidden();
    const reopened = new NotificationStore(state);
    try {
      reopened.enqueueResearch({ scheduledAt: 1795649400000, findingId: 'later-fixture', topic: '迟到的研究候选' });
    } finally {
      reopened.close();
    }
    await page.reload();
    await expect(inbox.getByRole('link', { name: '有新的研究待阅' })).toHaveAttribute('href', '/research#inbox-fixture');
    await expect(inbox.getByRole('link', { name: '迟到的研究候选' })).toBeVisible();
  } finally {
    await lab.close();
  }
});

test('a daily notice keeps delayed findings unread when marked from a stale page', async ({ page }) => {
  const lab = await testLab();
  try {
    const base = await lab.start();
    const state = join(lab.root, 'lab', 'state');
    const publish = (findingId, topic) => {
      const ledger = new ResearchLedger(join(state, 'research.sqlite3'));
      const notices = new NotificationStore(state);
      try {
        ledger.publishCandidate(findingId, {
          status: 'pending', confidence: 'low', topic, claim: '验证同一天的所有研究来源都可打开。',
          counterexample_note: '待核对。',
          evidence: [{ source_id: 'fixture', title: '合成摘要', quote: '来源正文。', relation: 'supports' }],
        });
        notices.enqueueResearch({ scheduledAt: 1795649400000, findingId, topic });
      } finally {
        notices.close();
        ledger.close();
      }
    };
    publish('early-result', '先完成的研究');
    await page.goto(base + '/research');
    const inbox = page.getByRole('region', { name: '研究待阅' });
    await expect(inbox.getByRole('link', { name: '先完成的研究' })).toBeVisible();
    publish('late-result', '补跑完成的研究');
    const rejected = page.waitForResponse(response => response.url().endsWith('/api/research/inbox/read'));
    await inbox.getByRole('button', { name: '标为已读' }).click();
    expect((await rejected).status()).toBe(409);
    await expect(inbox.getByText('有新的研究结果。请核对后再标为已读。')).toBeVisible();
    await expect(inbox.getByRole('listitem')).toHaveCount(1);
    await expect(inbox.getByRole('link')).toHaveCount(2);
    await inbox.getByRole('link', { name: '补跑完成的研究' }).click();
    await expect(page.locator('#late-result blockquote')).toBeVisible();
    await inbox.getByRole('button', { name: '标为已读' }).click();
    await expect(inbox).toBeHidden();
    await page.reload();
    await expect(inbox).toBeHidden();
  } finally {
    await lab.close();
  }
});
