import { expect, test } from '@playwright/test';
import { once } from 'node:events';
import { createServer, request } from 'node:http';
import { testLab } from './lab.mjs';

test('clarification and changes are accessible using only chat messages', async ({ page }) => {
  const lab = await testLab();
  try {
    const base = await lab.start();
    await page.goto(base);
    await expect(page.getByRole('heading', { name: /茶杯实验/u })).toBeVisible();
    const sendAndCheck = async (message, reply) => {
      await send(page, message);
      await expect(page.locator('.assistant').last()).toContainText(reply);
      await expect(page.getByRole('button', { name: '发送', exact: true })).toBeEnabled();
    };
    await sendAndCheck('测试茶杯现在叫琥珀杯。', '只限这次，还是以后都这么记？');
    await sendAndCheck('以后都这么记', '已经改好了');
    await sendAndCheck(question, '琥珀杯');
    await sendAndCheck('把模型温度调到0.3', '要设为采样温度 0.3吗？');
    await sendAndCheck('改吧', '采样温度 0.3');
    await page.reload();
    await sendAndCheck('当前模型设置', '采样温度 0.3');
    await sendAndCheck('请记住，我用青穗贴纸做项目标签。', '要我保存的话');
    await sendAndCheck('记吧', '记好了');
    await page.getByRole('button', { name: '查看记忆来源' }).last().click();
    await expect(page.locator('#source blockquote')).toHaveText('请记住，我用青穗贴纸做项目标签。');
  } finally {
    await lab.close();
  }
});

test('Saya raises a memory doubt and links the revision to both relevant user messages', async ({ page }) => {
  const lab = await testLab();
  try {
    const base = await lab.start();
    await page.goto(base);
    await expect(page.getByRole('heading', { name: /茶杯实验/u })).toBeVisible();
    const say = async (content, expected) => {
      await send(page, content);
      await expect(page.locator('.assistant').last()).toContainText(expected);
      await expect(page.getByRole('button', { name: '发送', exact: true })).toBeEnabled();
    };
    const correction = '我的测试茶杯叫琥珀杯。';
    await say(correction, '还是以后也按这个记');
    await say('以后都这样', '你说「改吧」');
    await page.reload();
    await say('改吧', '已经改好了');
    await say(question, '琥珀杯');
    await page.getByRole('button', { name: '查看记忆来源' }).last().click();
    await expect(page.locator('#source blockquote')).toHaveText([
      '请记住，测试茶杯叫蓝叶杯。', correction, '以后都这样',
    ]);
  } finally {
    await lab.close();
  }
});

test('an indirect preference asks once and updates only after a lasting answer and confirmation', async ({ page }) => {
  const lab = await testLab();
  try {
    const base = await lab.start();
    await page.goto(base);
    await expect(page.getByRole('heading', { name: /茶杯实验/u })).toBeVisible();
    const say = async (content, expected) => {
      await send(page, content);
      await expect(page.locator('.assistant').last()).toContainText(expected);
      await expect(page.getByRole('button', { name: '发送', exact: true })).toBeEnabled();
    };
    await say('请记住，周末提醒默认用站内消息。', '记吧');
    await say('记吧', '记好了');
    await say('这周末我想从桌面看提醒。', '这次你想用「桌面通知」');
    await expect(page.locator('.assistant').last()).not.toContainText('把默认改成');
    await say('周末提醒的默认方式是什么？', '周末提醒默认用站内消息');
    const change = '我周末想从桌面看提醒，站内消息太容易忘了。';
    await say(change, '你想把默认改成「桌面通知」');
    await say('今后都这么收', '你说「改吧」');
    await say('改吧', '已经改好了');
    await say('周末提醒的默认方式是什么？', '周末提醒默认用桌面通知');
    await page.getByRole('button', { name: '查看记忆来源' }).last().click();
    await expect(page.locator('#source blockquote')).toHaveText([
      '请记住，周末提醒默认用站内消息。', change, '今后都这么收',
    ]);
  } finally {
    await lab.close();
  }
});

test('the chat asks what a meeting-minutes layout means before showing the requested change', async ({ page }) => {
  const lab = await testLab();
  try {
    const base = await lab.start();
    await page.goto(base);
    await expect(page.getByRole('heading', { name: /茶杯实验/u })).toBeVisible();
    const say = async (message, expected) => {
      await send(page, message);
      await expect(page.locator('.assistant').last()).toContainText(expected);
      await expect(page.getByRole('button', { name: '发送', exact: true })).toBeEnabled();
    };
    await say('请记住，研究摘要格式默认用长段落。', '记吧');
    await say('记吧', '记好了');
    await say('研究摘要像会议纪要那样一条一条铺开，我读得更快。', '编号清单、项目符号，还是只要分条');
    await say('改吧', '还不知道');
    await say('以后用编号清单', '我会把「研究摘要格式默认用长段落」改成「研究摘要格式默认用编号清单」');
    await say('改吧', '已经改好了');
    await say('研究摘要格式的默认方式是什么？', '研究摘要格式默认用编号清单');
    await page.getByRole('button', { name: '查看记忆来源' }).last().click();
    await expect(page.locator('#source blockquote')).toHaveText([
      '请记住，研究摘要格式默认用长段落。', '以后用编号清单',
    ]);
  } finally {
    await lab.close();
  }
});

const question = '还记得测试茶杯叫什么吗？';

test('memory maintenance is surfaced through chat and a conflict needs a confirmed revision', async ({ page }) => {
  const lab = await testLab('pi-faux', 24, {
    SAYA_LAB_MEMORY_MAINTENANCE: '1', SAYA_LAB_MEMORY_MAINTENANCE_FIXTURES: '1',
  });
  try {
    const base = await lab.start();
    await page.goto(base);
    await expect(page.getByRole('heading', { name: /茶杯实验/u })).toBeVisible();
    const say = async (content, expected) => {
      await send(page, content);
      await expect(page.locator('.assistant').last()).toContainText(expected);
      await expect(page.getByRole('button', { name: '发送', exact: true })).toBeEnabled();
    };
    await say('查看记忆维护', '1 组重复和 1 组冲突');
    await say('周末提醒的默认方式是什么？', '两种说法');
    await expect(page.getByRole('button', { name: '查看记忆来源' })).toHaveCount(2);
    await say('以后用站内消息', '你说「改吧」');
    await say('改吧', '已经改好了');
    await say('周末提醒的默认方式是什么？', '站内消息');
    await expect(page.locator('.assistant').last()).not.toContainText('桌面通知');
  } finally {
    await lab.close();
  }
});

test('a timeline review keeps both sources and records an explicit answer in the audit', async ({ page }) => {
  const lab = await testLab('pi-faux', 24, {
    SAYA_LAB_MEMORY_MAINTENANCE: '1', SAYA_LAB_MEMORY_MAINTENANCE_FIXTURES: 'comparison',
  });
  try {
    const base = await lab.start();
    await page.goto(base);
    await expect(page.getByRole('heading', { name: /茶杯实验/u })).toBeVisible();
    await page.getByLabel('项目', { exact: true }).selectOption('other');
    await page.getByRole('button', { name: '新会话' }).click();
    await expect(page.getByRole('heading', { name: /另一项目/u })).toBeVisible();
    await send(page, '周末提醒的默认方式是什么？');
    await expect(page.locator('.assistant').last()).toContainText('各管不同的时间');
    await expect(page.getByRole('button', { name: '查看记忆来源' })).toHaveCount(2);
    await expect(page.getByRole('button', { name: '发送', exact: true })).toBeEnabled();
    await send(page, '各管不同的时间');
    await expect(page.locator('.assistant').last()).toContainText('两条原记录继续分别保留');
    await page.reload();
    await expect(page.locator('.assistant').last()).toContainText('分别适用于不同时间');
    await expect(page.getByRole('button', { name: '查看记忆来源' })).toHaveCount(2);
  } finally {
    await lab.close();
  }
});

test('chat asks for the effective date of a relative reminder change', async ({ page }) => {
  const lab = await testLab('pi-faux', 24, {
    SAYA_LAB_MEMORY_MAINTENANCE: '1', SAYA_LAB_MEMORY_MAINTENANCE_FIXTURES: 'context',
  });
  try {
    const base = await lab.start();
    await page.goto(base);
    await expect(page.getByRole('heading', { name: /茶杯实验/u })).toBeVisible();
    await page.getByLabel('项目', { exact: true }).selectOption('lamp');
    await page.getByRole('button', { name: '新会话' }).click();
    await expect(page.getByRole('heading', { name: /台灯实验/u })).toBeVisible();
    await send(page, '搬家后的周末提醒用什么？');
    await expect(page.locator('.assistant').last()).toContainText('「搬家后」从哪天起算');
    await expect(page.getByRole('button', { name: '查看记忆来源' })).toHaveCount(2);
    await expect(page.getByRole('button', { name: '发送', exact: true })).toBeEnabled();
    await send(page, '从那天起算');
    await expect(page.locator('.assistant').last()).toContainText('我还没法确定具体起点');
    await expect(page.getByRole('button', { name: '发送', exact: true })).toBeEnabled();
    await send(page, '从2026年12月1日开始');
    await expect(page.locator('.assistant').last()).toContainText('我把这次澄清记入审计');
    await page.reload();
    await expect(page.locator('.assistant').last()).toContainText('2026-12-01');
  } finally {
    await lab.close();
  }
});

async function send(page, message = question) {
  await page.getByRole('textbox', { name: '消息', exact: true }).fill(message);
  await page.getByRole('button', { name: '发送', exact: true }).click();
}

async function interruptOneStream(base) {
  let interrupted = false;
  const resumed = [];
  const proxy = createServer((incoming, outgoing) => {
    const isStream = incoming.url.includes('/events');
    if (isStream && incoming.headers['last-event-id'] !== undefined) resumed.push(incoming.headers['last-event-id']);
    const upstream = request(new URL(incoming.url, base), { method: incoming.method, headers: incoming.headers }, response => {
      outgoing.writeHead(response.statusCode, response.headers);
      if (isStream && !interrupted) {
        response.on('data', chunk => {
          outgoing.write(chunk);
          if (interrupted || !chunk.toString().includes('assistant.message.delta')) return;
          interrupted = true;
          setTimeout(() => outgoing.destroy(), 50);
        });
        response.on('end', () => outgoing.end());
        outgoing.on('close', () => response.destroy());
      } else response.pipe(outgoing);
    });
    upstream.on('error', () => outgoing.destroy());
    incoming.pipe(upstream);
  });
  proxy.listen(0, '127.0.0.1');
  await once(proxy, 'listening');
  return {
    url: `http://127.0.0.1:${proxy.address().port}`, resumed,
    close() { proxy.closeAllConnections(); proxy.close(); },
  };
}

test('stream, duplicate submit, reconnect, cancel and reopen', async ({ page }) => {
  const lab = await testLab('pi-faux', 6);
  let network;
  try {
    const base = await lab.start();
    network = await interruptOneStream(base);
    await page.goto(network.url);
    await expect(page.getByRole('heading', { name: /茶杯实验/u })).toBeVisible();
    await page.route('**/api/turns', async route => {
      if (route.request().method() !== 'POST') return route.continue();
      // The service accepts the first turn, but the browser loses the receipt.
      const accepted = await route.fetch();
      expect(accepted.status()).toBe(202);
      await route.abort('connectionfailed');
      await page.unroute('**/api/turns');
    });
    await send(page);
    await expect(page.getByRole('button', { name: '发送' })).toBeEnabled();
    await page.getByRole('button', { name: '发送', exact: true }).click();
    await expect(page.locator('.assistant')).toHaveText('我查到这条记忆：测试茶杯叫蓝叶杯。', { timeout: 12000 });
    expect(network.resumed.some(cursor => Number.isInteger(Number(cursor)))).toBe(true);
    await expect(page.locator('.user')).toHaveCount(1);
    await expect(page.getByRole('button', { name: '发送' })).toBeEnabled();
    await send(page, '再说说测试茶杯叫什么？');
    await expect(page.locator('.assistant').last()).not.toBeEmpty();
    await page.getByRole('button', { name: '停止', exact: true }).click();
    await expect(page.locator('.message-status').last()).toHaveText('已停止');
    await page.reload();
    await expect(page.locator('.user')).toHaveCount(2);
    await expect(page.locator('.message-status').last()).toHaveText('已停止');
  } finally {
    network?.close();
    await lab.close();
  }
});

test('open the original message, confirm correction, then recall the revised fact', async ({ page }) => {
  const lab = await testLab();
  try {
    const base = await lab.start();
    await page.goto(base);
    await expect(page.getByRole('heading', { name: /茶杯实验/u })).toBeVisible();
    await send(page);
    await expect(page.locator('.assistant')).toHaveText('我查到这条记忆：测试茶杯叫蓝叶杯。');
    await page.getByRole('button', { name: '查看记忆来源' }).click();
    await expect(page.locator('#source blockquote')).toHaveText('请记住，测试茶杯叫蓝叶杯。');
    await page.getByRole('textbox', { name: '纠正记忆' }).fill('测试茶杯叫云杉杯。');
    await page.getByRole('button', { name: '预览修改' }).click();
    await expect(page.getByText('新版本：测试茶杯叫云杉杯。')).toBeVisible();
    await page.getByRole('button', { name: '确认纠错' }).click();
    await expect(page.getByText('记忆已更新。可以再次提问验证召回。')).toBeVisible();
    await send(page);
    await expect(page.locator('.assistant').last()).toHaveText('我查到这条记忆：测试茶杯叫云杉杯。');
    await expect(page.getByRole('button', { name: '发送' })).toBeEnabled();
    await page.reload();
    await expect(page.locator('.assistant').last()).toHaveText('我查到这条记忆：测试茶杯叫云杉杯。');
    await page.getByRole('button', { name: '查看记忆来源' }).last().click();
    await expect(page.locator('#source blockquote')).toHaveText('请记住，测试茶杯叫蓝叶杯。');
  } finally {
    await lab.close();
  }
});
