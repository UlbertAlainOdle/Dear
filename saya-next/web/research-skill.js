const endpoint = '/api/research/operations/skill';
const labels = { enable: '启用', disable: '停用', rollback: '回滚' };
const stamp = at => new Date(at).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false });
const operator = actor => actor === 'tailscale_owner' ? 'Tailscale 主人'
  : actor === 'local_operator' || actor?.startsWith('local-uid:') ? '本机操作者' : actor ?? '操作者未留存';

function element(tag, text = '', className = '') {
  const node = document.createElement(tag);
  node.textContent = text;
  if (className) node.className = className;
  return node;
}

function button(text, click) {
  const node = element('button', text, 'secondary');
  node.type = 'button';
  node.onclick = click;
  return node;
}

async function submit(payload) {
  const response = await fetch(endpoint, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload),
  });
  return response.json();
}

export function skillDetail(entry, scope, approvalPreview) {
  const panel = element('details', '', 'skill-detail');
  const title = element('summary');
  const status = element('p', '', 'review-feedback');
  status.setAttribute('role', 'status');
  const body = element('div');
  const change = element('div');
  let busy = false;
  const query = new URLSearchParams({ scope, name: entry.name });
  const updateTitle = skill => { title.textContent = `${entry.name} · ${skill.enabled ? '已启用' : '已停用'}`; };
  updateTitle(entry);
  panel.append(title, status, body, change);

  function showRequest(name, { approval_id, version, operation }) {
    const apply = button('应用已批准变更', async () => {
      if (busy) return;
      busy = true;
      apply.disabled = true;
      try {
        const receipt = await submit({ name, approval_id });
        busy = false;
        await load(receipt.result === 'applied' ? `已${labels[operation]}。`
          : '变更未应用。请核对审批有效期、当前版本和来源状态。');
      } catch {
        busy = false;
        await load('应用结果待核对。请查看当前状态和启停记录。');
      } finally { apply.disabled = false; }
    });
    apply.hidden = true;
    const preview = approvalPreview(approval_id, scope, receipt => { apply.hidden = receipt.state !== 'approved'; });
    preview.open = true;
    change.replaceChildren(element('p', `拟${labels[operation]}的版本 ${version}`, 'finding-id'), preview, apply);
    for (const control of body.querySelectorAll('button')) control.disabled = true;
    change.append(button('重新读取 Skill', () => void load()));
  }

  async function request(skill, version, operation) {
    if (busy) return;
    busy = true;
    status.textContent = '正在生成固定差异。';
    try {
      const result = await submit({ name: skill.name, revision: skill.revision, version, operation });
      if (result.result !== 'requested') {
        status.textContent = result.result === 'source_changed' ? '来源研究当前未确认，无法申请此版本。'
          : '无法登记这次变更。请关闭并重新展开 Skill，读取最新状态。';
        return;
      }
      showRequest(skill.name, { approval_id: result.approval_id, version, operation });
      status.textContent = '审批请求已登记。核对固定差异并批准后，可应用这次变更。';
    } catch {
      status.textContent = '审批请求的结果待核对。请重新读取后再试。';
    } finally { busy = false; }
  }

  async function load(message = '') {
    if (busy) return;
    busy = true;
    status.textContent = '正在读取 Skill 详情。';
    change.replaceChildren();
    try {
      const response = await fetch(endpoint + '?' + query, { cache: 'no-store' });
      if (!response.ok) throw new Error();
      const { skill, can_change: canChange } = await response.json();
      const versions = element('ul', '', 'skill-versions');
      versions.setAttribute('aria-label', '已登记版本');
      versions.append(...skill.versions.map(item => {
        const current = item.version === skill.version;
        const row = element('li');
        const source = element('p', '来源研究 ');
        if (scope === 'workspace') {
          const link = element('a', item.finding);
          link.href = '/research?' + new URLSearchParams({ finding: item.finding });
          source.append(link);
        } else source.append(item.finding);
        source.append(item.finding_version === null ? ' · 来源版本未留存' : ` · 核验版本 ${item.finding_version}`);
        row.append(element('p', `${current ? '当前登记' : '历史'}版本 ${item.version}`, 'finding-id'), source,
          element('p', `权限 · 只读已确认研究 · ${item.tools.join('、')}`));
        if (canChange && approvalPreview) {
          const operation = current ? (skill.enabled ? 'disable' : 'enable') : 'rollback';
          row.append(button(`${labels[operation]}此版本`, () => request(skill, item.version, operation)));
        }
        return row;
      }));
      const history = element('ol', '', 'skill-history');
      history.setAttribute('aria-label', '启停与版本记录');
      history.append(...skill.history.map(event => {
        const row = element('li', `#${event.sequence} · ${stamp(event.at)} · ${labels[event.operation] ?? event.operation} · ${operator(event.actor)}`);
        row.append(element('p', `${event.previous_version ? event.previous_version + ' → ' : ''}${event.version}`, 'finding-id'));
        if (approvalPreview) row.append(approvalPreview(event.approval_id, scope, () => {}));
        return row;
      }));
      body.replaceChildren(versions, element('h5', '启停与版本记录'),
        skill.history.length ? history : element('p', '未留存启停记录。'));
      if (canChange && approvalPreview && skill.request) showRequest(skill.name, skill.request);
      updateTitle(skill);
      status.textContent = message;
    } catch {
      status.textContent = (message ? message + ' ' : '') + '暂时无法读取 Skill 详情。';
    } finally { busy = false; }
  }
  panel.addEventListener('toggle', () => {
    if (panel.open) void load();
  });
  return panel;
}
