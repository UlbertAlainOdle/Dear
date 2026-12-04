import { createServer } from 'node:net';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, test } from '@playwright/test';
import { ApprovalLedger, approvalFingerprint } from '../src/approval-ledger.mjs';
import { JobStore } from '../src/jobs.mjs';
import { ResearchLedger } from '../src/research-ledger.mjs';
import { SkillRegistry } from '../src/skill-registry.mjs';
import { testLab } from './lab.mjs';

const origin = 'https://research-review.test.ts.net';
const owner = 'owner@example.invalid';

async function freePort() {
  const socket = createServer();
  await new Promise((resolve, reject) => socket.listen(0, '127.0.0.1', resolve).once('error', reject));
  const { port } = socket.address();
  await new Promise(resolve => socket.close(resolve));
  return port;
}

async function privateResearchLab({ approvalReview = false, skillChanges = false } = {}) {
  const application = await freePort();
  let gateway = await freePort();
  if (application === gateway) gateway = await freePort();
  const lab = await testLab('stub', 24, {
    SAYA_LAB_PORT: String(application),
    SAYA_LAB_PRIVATE_WEB_PORT: String(gateway),
    SAYA_LAB_PRIVATE_WEB_HOST: new URL(origin).hostname,
    SAYA_LAB_PRIVATE_WEB_OWNER: owner,
    SAYA_LAB_APPROVAL_REVIEW: approvalReview ? '1' : '0',
    SAYA_LAB_SKILL_CHANGES: skillChanges ? '1' : '0',
  });
  try { await lab.start(); }
  catch (error) { await lab.close(); throw error; }
  return { lab, relay: 'http://127.0.0.1:' + gateway, application };
}

async function relayBrowser(context, relay, record = () => {}) {
  await context.route(origin + '/**', async route => {
    const request = route.request();
    const url = new URL(request.url());
    const source = await request.headerValue('origin');
    const response = await fetch(relay + url.pathname + url.search, {
      method: request.method(), headers: { 'tailscale-user-login': owner,
        ...(source && { origin: source }),
        ...(request.postDataBuffer() && { 'content-type': 'application/json' }),
      },
      body: request.postDataBuffer() || undefined,
    });
    record(request.method(), response.status);
    await route.fulfill({ status: response.status, contentType: response.headers.get('content-type'),
      headers: { 'content-security-policy': response.headers.get('content-security-policy') ?? '' },
      body: Buffer.from(await response.arrayBuffer()) });
  });
}

test('owner review previews a version, preserves stale drafts and reopens atomic audit', async ({ page, context }) => {
  const { lab, relay, application } = await privateResearchLab();
  try {
    const ledger = new ResearchLedger(join(lab.root, 'lab', 'state', 'research.sqlite3'));
    try {
      ledger.publishCandidate('review-fixture', {
        status: 'pending', topic: '合成的研究条目', claim: '引用来源需要单独核对。', confidence: 'low',
        evidence: [{ source_id: 'fixture', title: '合成来源', quote: '合成引文。', relation: 'supports' }],
        counterexample_note: '需要检查可能的反例。',
      });
    } finally {
      ledger.close();
    }
    const post = (base, source, login, data, extra = {}) => fetch(base + '/api/research/review', {
      method: 'POST', headers: {
        'content-type': 'application/json', ...(source && { origin: source }),
        ...(login && { 'tailscale-user-login': login }), ...extra,
      },
      body: JSON.stringify(data),
    });
    const initial = { id: 'review-fixture', version: 1, status: 'confirmed', note: '合成的确认依据。' };
    expect((await post(relay, origin, null, initial)).status).toBe(403);
    expect((await post(relay, origin, 'other@example.invalid', initial)).status).toBe(403);
    expect((await post(relay, 'https://outside.invalid', owner, initial)).status).toBe(403);
    expect((await post(relay, null, owner, initial)).status).toBe(403);
    expect((await post('http://127.0.0.1:' + application, 'http://127.0.0.1:' + application, owner, initial,
      { 'x-saya-research-owner': 'untrusted', 'x-saya-web-window': 'untrusted' })).status).toBe(403);
    expect((await post(relay, origin, owner, { ...initial, actor: 'local_operator' })).status).toBe(400);
    expect((await post(relay, origin, owner, { ...initial, status: 'pending' })).status).toBe(400);
    const posts = [];
    await relayBrowser(context, relay, (method, status) => { if (method === 'POST') posts.push(status); });
    const second = await context.newPage();
    const research = origin + '/research#review-fixture';
    await Promise.all([page.goto(research), second.goto(research)]);
    const article = browser => browser.locator('#review-fixture');
    const selector = browser => article(browser).getByLabel('审阅结果');
    const reason = browser => article(browser).getByLabel('审阅依据');
    const command = (browser, name) => article(browser).getByRole('button', { name, exact: true });
    async function draft(browser, state, note) {
      await selector(browser).selectOption(state);
      await reason(browser).fill(note);
      await command(browser, '预览变更').click();
      return article(browser).locator('.review-preview');
    }
    await page.getByText('审阅这条研究', { exact: true }).click();
    await second.getByText('审阅这条研究', { exact: true }).click();
    await draft(page, 'confirmed', '第一份证据支持这个候选。');
    await expect(article(page).locator('.review-preview')).toContainText('版本 1 · 待验证 → 已确认');
    await reason(page).fill('我重新核对了第一份证据。');
    await expect(command(page, '确认提交审阅')).toBeHidden();
    await command(page, '预览变更').click();
    await draft(second, 'refuted', '另一份证据是反例。');
    expect(posts).toEqual([]);
    await command(page, '确认提交审阅').click();
    await expect(article(page).locator('.finding-status')).toContainText('已确认');
    await command(second, '确认提交审阅').click();
    await expect(article(second).locator('.review-feedback')).toContainText('草稿已保留');
    await expect(reason(second)).toHaveValue('另一份证据是反例。');
    await command(second, '读取最新版本').click();
    await expect(article(second).locator('.finding-status')).toContainText('已确认');
    await expect(reason(second)).toHaveValue('另一份证据是反例。');
    await command(second, '预览变更').click();
    await expect(article(second).locator('.review-preview')).toContainText('版本 2 · 已确认 → 已推翻');
    await command(second, '确认提交审阅').click();
    await expect(article(second).locator('.finding-status')).toContainText('已推翻');
    await draft(second, 'parked', '等待扩大样本后复核。');
    await command(second, '确认提交审阅').click();
    await expect(article(second).locator('.finding-status')).toContainText('搁置');
    await article(second).getByRole('link', { name: '查看本条审计' }).click();
    const audit = second.locator('#audit-log');
    await expect(audit.getByText(/Tailscale 主人/u)).toHaveCount(3);
    await expect(audit.getByText(/已推翻 → 搁置.*等待扩大样本/u)).toBeVisible();
    await expect(audit.getByText(/已确认 → 已推翻.*另一份证据/u)).toBeVisible();
    await expect(audit.getByText(/待验证 → 已确认.*重新核对/u)).toBeVisible();
    await expect(article(second).locator('.finding-id').first()).toContainText('版本 4');
    expect(posts).toEqual([200, 409, 200, 200]);
  } finally {
    await lab.close();
  }
});

test('run and approvals overview projects expiry without updating the ledgers', async ({ page, context }) => {
  const { lab, relay, application } = await privateResearchLab();
  try {
    const state = join(lab.root, 'lab', 'state');
    const now = Date.now();
    const file = join(state, 'supervision.sqlite3');
    const rehearsal = join(state, 'supervision-rehearsal.sqlite3');
    const db = new DatabaseSync(file);
    const ledger = new ApprovalLedger(db);
    new SkillRegistry(db, ledger);
    db.prepare('INSERT INTO skill_versions VALUES (?, ?, ?)').run('approved-example', '3'.repeat(64), '{}');
    db.prepare('INSERT INTO active_skills (name, version, generation) VALUES (?, ?, ?)').run('approved-example', '3'.repeat(64), 2);
    function request(workspace, expiry, target = ledger) {
      return target.request({ kind: 'code_change', workspace, base: '0'.repeat(40), diff: 'private fixture diff',
        reason: 'private fixture reason', expires_at: expiry }, now - 60_000);
    }
    const awaiting = request('awaiting-review', now + 60_000);
    const expired = request('past-deadline', now - 1000);
    ledger.close();
    const history = new ApprovalLedger(rehearsal);
    const old = request('past-rehearsal', now + 60_000, history);
    history.review({ id: old.id, digest: old.digest, decision: 'approved' }, now - 2000);
    history.claim(old.id, old, now - 1500);
    history.finish(old.id, 'applied', now - 1000);
    history.close();
    const jobs = new JobStore(join(state, 'public-research-jobs.sqlite3'));
    jobs.addSchedule({ id: 'public-memory', nextAt: now, intervalMs: 86_400_000, graceMs: 3000 });
    jobs.captureDue(now);
    jobs.close();
    let posts = 0;
    await relayBrowser(context, relay, method => { if (method === 'POST') posts++; });
    await page.goto(origin + '/research#operations');
    const ops = page.locator('#operations');
    await expect(page.locator('#research-run-list')).toContainText('排队中');
    await expect(ops.getByText('当前工作区', { exact: true })).toBeVisible();
    await expect(ops.getByText('1 项待审批', { exact: true })).toBeVisible();
    await expect(ops.getByText(/past-deadline.*已过期/u)).toBeVisible();
    await expect(ops.getByText(/past-rehearsal.*已应用/u)).toBeVisible();
    await expect(ops.getByText('approved-example · 已启用')).toBeVisible();
    const pendingRow = ops.locator('details').filter({ hasText: /awaiting-review.*待审批/u });
    await pendingRow.locator(':scope > summary').click();
    await expect(pendingRow.getByText(/差异摘要 [0-9a-f]{64}/u)).toBeVisible();
    await expect(ops.getByRole('button')).toHaveCount(0);
    await expect(ops).not.toContainText('private fixture');
    await pendingRow.getByText('固定差异与回执', { exact: true }).click();
    await expect(pendingRow.getByLabel('固定差异')).toHaveText('private fixture diff');
    await expect(pendingRow.getByRole('button', { name: '批准此版本' })).toHaveCount(0);
    await expect(pendingRow.getByRole('button', { name: '拒绝此版本' })).toHaveCount(0);
    expect(posts).toBe(0);
    expect(await page.evaluate(() => location.hash)).toBe('#operations');
    const direct = await fetch('http://127.0.0.1:' + application + '/api/research/operations');
    expect(direct.status).toBe(403);
    const rejected = await fetch(relay + '/api/research/operations', {
      method: 'POST', headers: { 'tailscale-user-login': owner, origin },
    });
    expect(rejected.status).toBe(404);
    const path = '/api/research/operations/approval';
    const headers = { 'tailscale-user-login': owner, origin };
    const previewResponse = await fetch(relay + path + '?scope=workspace&id=' + awaiting.id, { headers });
    const fixed = await previewResponse.json();
    expect(previewResponse.status).toBe(200);
    const readOnlyReview = await fetch(relay + path, {
      method: 'POST', headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({ id: awaiting.id, version: fixed.approval.version, decision: 'approved' }),
    });
    expect(readOnlyReview.status).toBe(403);
    expect(await readOnlyReview.json()).toEqual({ error: 'approval_read_only' });
    const readOnly = new DatabaseSync(file, { readOnly: true });
    try {
      expect(readOnly.prepare('SELECT state FROM approvals WHERE id=?').get(expired.id).state).toBe('pending');
      expect(readOnly.prepare('SELECT count(*) AS count FROM approval_events WHERE id=?').get(expired.id).count).toBe(1);
    } finally {
      readOnly.close();
    }
  } finally {
    await lab.close();
  }
});

test('isolated web approval verifies exact patch, expiry, replay and persisted receipts', async ({ page, context }) => {
  const { lab, relay } = await privateResearchLab({ approvalReview: true });
  try {
    const file = join(lab.root, 'lab', 'state', 'supervision.sqlite3');
    const ledger = new ApprovalLedger(file);
    const input = { kind: 'code_change', base: '4'.repeat(40), diff: '@@ -1 +1 @@\n-原文\n+固定差异 <script>\n',
      reason: '合成变更审阅' };
    function request(workspace, expiresAt) {
      return ledger.request({ ...input, workspace, expires_at: expiresAt });
    }
    const later = Date.now() + 60_000;
    const changed = request('changed-sample', later);
    const accepted = request('approve-sample', later);
    const refused = request('deny-sample', later);
    const expires = Date.now() + 6000;
    const expiring = request('expiry-sample', expires);
    ledger.close();
    const posts = [];
    await relayBrowser(context, relay, (method, status) => { if (method === 'POST') posts.push(status); });
    await page.goto(origin + '/research#operations');
    const section = page.locator('#research-operations-list');
    function row(name) {
      return section.locator('li > details').filter({ has: page.locator('summary').filter({ hasText: name }) });
    }
    async function open(name) {
      const record = row(name);
      await record.locator(':scope > summary').click();
      const panel = record.locator('.approval-preview');
      await panel.locator('summary').click();
      await expect(panel.getByLabel('固定差异')).toBeVisible();
      return panel;
    }
    const expiryPanel = await open('expiry-sample');
    await expiryPanel.getByRole('button', { name: '批准此版本' }).click();
    const patchPanel = await open('changed-sample');
    expect(await patchPanel.getByLabel('固定差异').textContent()).toBe(input.diff);
    await patchPanel.getByRole('button', { name: '批准此版本' }).click();
    expect(posts).toHaveLength(0);
    const newDiff = '@@ -1 +1 @@\n-旧预览\n+替换后的版本\n';
    const writer = new DatabaseSync(file);
    try {
      writer.prepare('UPDATE approvals SET diff=?, digest=? WHERE id=?')
        .run(newDiff, approvalFingerprint({ ...input, workspace: changed.workspace, diff: newDiff }), changed.id);
    } finally {
      writer.close();
    }
    await patchPanel.getByRole('button', { name: '确认批准', exact: true }).click();
    await expect(patchPanel.getByRole('status')).toContainText('固定版本已变化');
    await patchPanel.getByRole('button', { name: '重新读取审批' }).click();
    await expect(patchPanel.getByLabel('固定差异')).toContainText('替换后的版本');

    const approval = await open('approve-sample');
    const url = '/api/research/operations/approval';
    const version = await approval.getByText(/^审批版本 /u).textContent();
    const payload = { id: accepted.id, version: version.slice('审批版本 '.length), decision: 'approved' };
    await approval.getByRole('button', { name: '批准此版本' }).click();
    await approval.getByRole('button', { name: '确认批准', exact: true }).click();
    await expect(approval.getByRole('status')).toContainText('审批已记录');
    const originalReceipt = await approval.getByRole('list', { name: '审批回执' }).getByText(/Tailscale 主人.*批准/u).textContent();
    const replay = await page.evaluate(async ({ url, payload }) => {
      const response = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload) });
      return response.json();
    }, { url, payload });
    expect(replay.result).toBe('replayed');
    expect(originalReceipt).toContain('#' + replay.receipt.sequence);
    expect(replay.receipt.version).toBe(payload.version);

    const denial = await open('deny-sample');
    await denial.getByRole('button', { name: '拒绝此版本' }).click();
    await denial.getByRole('button', { name: '确认拒绝', exact: true }).click();
    await expect(denial.getByRole('list', { name: '审批回执' }).getByText(/Tailscale 主人.*拒绝/u)).toBeVisible();

    await expect.poll(() => Date.now() >= expires, { timeout: 7000 }).toBe(true);
    await expiryPanel.getByRole('button', { name: '确认批准', exact: true }).click();
    await expect(expiryPanel.getByRole('status')).toContainText('已过期');
    expect(posts).toEqual([409, 200, 200, 200, 410]);

    await lab.stop();
    await lab.start();
    await page.reload();
    const reopened = await open('approve-sample');
    const audited = reopened.getByRole('list', { name: '审批回执' }).getByText(/Tailscale 主人/u);
    await expect(audited).toHaveCount(1);
    await expect(audited).toHaveText(originalReceipt);
    const afterRestart = await fetch(relay + url, {
      method: 'POST', headers: { 'content-type': 'application/json', 'tailscale-user-login': owner, origin },
      body: JSON.stringify(payload),
    });
    expect(afterRestart.status).toBe(200);
    expect(await afterRestart.json()).toEqual(replay);
    const check = new ApprovalLedger(file, { readOnly: true });
    try {
      expect(check.inspect(changed.id).events.map(row => row.event)).toEqual(['requested']);
      expect(check.inspect(refused.id).events.map(row => row.event)).toEqual(['requested', 'denied']);
      expect(check.inspect(expiring.id).events.map(row => row.event)).toEqual(['requested', 'expired']);
    } finally {
      check.close();
    }
  } finally {
    await lab.close();
  }
});

test('Skills show provenance and change only after a current approved request', async ({ page, context }) => {
  const { lab, relay, application } = await privateResearchLab({ approvalReview: true, skillChanges: true });
  const state = join(lab.root, 'lab', 'state');
  const file = join(state, 'supervision.sqlite3');
  const researchFile = join(state, 'research.sqlite3');
  const db = new DatabaseSync(file);
  const ledger = new ApprovalLedger(db);
  const registry = new SkillRegistry(db, ledger);
  const research = new ResearchLedger(researchFile);
  try {
    const name = 'skill-replay';
    function register(finding) {
      research.publishCandidate(finding, { status: 'pending', topic: '隔离研究', claim: '合成证据', confidence: 'low',
        counterexample_note: '合成反例', evidence: [{ source_id: finding, title: '合成来源', quote: '合成引文', relation: 'supports' }] });
      expect(research.review({ id: finding, version: 1, status: 'confirmed', note: '隔离确认' })).toBe(true);
      const approval = registry.propose({ name, finding, tools: ['read_confirmed_finding'] }, researchFile, '隔离种子', Date.now() + 60_000);
      expect(ledger.review({ id: approval.id, digest: approval.digest, decision: 'approved' })).toBe(true);
      expect(registry.apply(approval.id, researchFile)).toBe(true);
      return registry.run(name, researchFile).version;
    }
    const first = register('first-source');
    const second = register('second-source');
    const archivePath = join(state, 'supervision-rehearsal.sqlite3');
    db.prepare('VACUUM INTO ?').run(archivePath);
    const old = new DatabaseSync(archivePath);
    old.exec('ALTER TABLE active_skills DROP COLUMN enabled');
    old.close();
    const endpoint = '/api/research/operations/skill';
    const get = (scope, base = relay, login = owner) => fetch(`${base}${endpoint}?scope=${scope}&name=${name}`, {
      headers: { 'tailscale-user-login': login },
    });
    const post = (data, source = origin, login = owner) => fetch(relay + endpoint, {
      method: 'POST', headers: { origin: source, 'tailscale-user-login': login, 'content-type': 'application/json' },
      body: JSON.stringify(data),
    });
    expect((await get('workspace', 'http://127.0.0.1:' + application)).status).toBe(403);
    expect((await get('workspace', relay, 'other@example.invalid')).status).toBe(403);
    const archived = await (await get('rehearsal')).json();
    expect(archived.can_change).toBe(false);
    expect(archived.skill.versions.map(row => row.version)).toEqual([second, first]);
    expect(archived.skill.history.map(row => row.operation)).toEqual(['enable', 'enable']);

    await relayBrowser(context, relay);
    const panel = page.locator('#research-operations-list section').filter({ hasText: '当前工作区' }).locator('.skill-detail');
    const history = panel.getByLabel('启停与版本记录');
    const preview = panel.locator(':scope > div:last-child .approval-preview');
    const button = label => panel.getByRole('button', { name: label, exact: true });
    async function open() {
      await panel.locator(':scope > summary').click();
      await expect(panel.getByLabel('已登记版本')).toBeVisible();
    }
    await page.goto(origin + '/research#operations');
    await open();
    await expect(panel.getByRole('link', { name: 'first-source' })).toHaveAttribute('href', '/research?finding=first-source');
    await expect(panel.getByText('权限 · 只读已确认研究 · read_confirmed_finding')).toHaveCount(2);
    await expect(panel.getByText(/核验版本 2/u)).toHaveCount(2);
    await expect(history.locator(':scope > li')).toHaveCount(2);
    const readonlyPanel = page.locator('#research-operations-list section').filter({ hasText: '受控开发演练记录' }).locator('.skill-detail');
    await readonlyPanel.locator(':scope > summary').click();
    await expect(readonlyPanel.getByText(/来源研究 second-source/u)).toBeVisible();
    await expect(readonlyPanel.getByRole('button', { name: /(?:启用|停用|回滚)此版本/u })).toHaveCount(0);

    const rev = registry.detail(name).revision;
    const disable = { name, revision: rev, version: second, operation: 'disable' };
    expect((await post(disable, 'https://outside.invalid')).status).toBe(403);
    expect((await post(disable, origin, 'other@example.invalid')).status).toBe(403);
    expect((await post({ ...disable, scope: 'rehearsal' })).status).toBe(400);
    async function approve(label, operation) {
      await button(label).click();
      await expect(preview.getByLabel('固定差异')).toContainText(`"operation": "${operation}"`);
      const { request } = registry.detail(name, { includeRequest: true });
      expect((await post({ name, approval_id: request.approval_id })).status).toBe(409);
      await preview.getByRole('button', { name: '批准此版本' }).click();
      await preview.getByRole('button', { name: '确认批准', exact: true }).click();
      await expect(button('应用已批准变更')).toBeVisible();
      return request;
    }
    const stopped = await approve('停用此版本', 'disable');
    expect(registry.run(name, researchFile).version).toBe(second);
    await page.reload();
    await open();
    await button('应用已批准变更').click();
    await expect(panel.locator(':scope > summary')).toHaveText(name + ' · 已停用');
    expect(registry.run(name, researchFile)).toBeNull();
    expect((await post(disable)).status).toBe(409);
    expect((await post({ name, approval_id: stopped.approval_id })).status).toBe(409);

    await approve('回滚此版本', 'rollback');
    await button('应用已批准变更').click();
    await expect(panel.getByText('当前登记版本 ' + first)).toBeVisible();
    expect(registry.run(name, researchFile)).toBeNull();
    await approve('启用此版本', 'enable');
    await button('应用已批准变更').click();
    await expect(panel.locator(':scope > summary')).toHaveText(name + ' · 已启用');
    expect(registry.run(name, researchFile).version).toBe(first);
    await approve('回滚此版本', 'rollback');
    await button('应用已批准变更').click();
    await expect(panel.getByText('当前登记版本 ' + second)).toBeVisible();
    expect(registry.run(name, researchFile).id).toBe('second-source');
    expect((await post(disable)).status).toBe(409);
    await expect(history.locator(':scope > li')).toHaveCount(6);
    for (const operation of ['回滚', '停用', '启用']) await expect(history.getByText(new RegExp(`${operation} · Tailscale 主人`)).first()).toBeVisible();
    await history.locator(':scope > li').first().getByText('固定差异与回执', { exact: true }).click();
    await expect(history.getByRole('list', { name: '审批回执' }).getByText(/Tailscale 主人.*批准/u)).toBeVisible();

    const stale = await approve('回滚此版本', 'rollback');
    expect(research.review({ id: 'first-source', version: 2, status: 'refuted', note: '新的反例' })).toBe(true);
    await button('应用已批准变更').click();
    await expect(panel.getByRole('status').first()).toContainText('变更未应用');
    expect(ledger.inspect(stale.approval_id).approval.state).toBe('approved');
    expect(registry.run(name, researchFile).version).toBe(second);
    expect(registry.detail(name).generation).toBe(6);
    await lab.stop();
    await lab.start();
    await page.reload();
    await open();
    await expect(history.locator(':scope > li')).toHaveCount(6);
  } finally {
    research.close();
    ledger.close();
    await lab.close();
  }
});
