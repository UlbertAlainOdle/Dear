const endpoint = '/api/research/operations/approval';
const operations = { approved: '批准', denied: '拒绝' };
const eventsText = {
  requested: '已登记请求', approved: '批准', denied: '拒绝', expired: '已过期',
  claimed: '已领取', claim_rejected: '领取被拒', applied: '已应用', failed: '执行失败',
};
const actors = {
  requester: '申请方', local_operator: '本机操作者', tailscale_owner: 'Tailscale 主人',
  executor: '执行器', supervisor: '审批服务',
};

function node(tag, value) {
  const element = document.createElement(tag);
  if (value) element.textContent = value;
  return element;
}

function button(label) {
  const element = node('button', label);
  element.type = 'button';
  element.className = 'secondary';
  return element;
}

function stamp(value) {
  return new Date(value).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false });
}

function audit(events) {
  const list = node('ol');
  list.setAttribute('aria-label', '审批回执');
  list.append(...events.map(event => {
    const actor = actors[event.actor] ?? (event.actor.startsWith('local-uid:') ? '本机操作者' : event.actor);
    const version = event.version ? ` · 版本 ${event.version}` : '';
    return node('li', `#${event.sequence} · ${stamp(event.at)} · ${actor} · ${eventsText[event.event] ?? event.event}${version}`);
  }));
  return list;
}

export function approvalPreview(id, scope, onUpdate) {
  const panel = node('details');
  panel.className = 'approval-preview';
  const body = node('div');
  const status = node('p');
  status.className = 'review-feedback';
  status.setAttribute('role', 'status');
  const reload = button('重新读取审批');
  panel.append(node('summary', '固定差异与回执'), status, body, reload);
  let busy = false;
  let loaded = false;

  function controls(approval) {
    const actions = node('div');
    actions.className = 'approval-actions';
    const approve = button('批准此版本');
    const deny = button('拒绝此版本');
    const confirm = button('');
    const cancel = button('取消');
    const confirmation = node('div');
    const question = node('p');
    confirmation.append(question, confirm, cancel);
    confirmation.hidden = true;
    actions.append(approve, deny, confirmation);
    let decision;

    function choose(value) {
      decision = value;
      confirmation.hidden = false;
      question.textContent = `将${operations[value]}刚刚预览的固定版本。确认后记录审批决定。`;
      confirm.textContent = '确认' + operations[value];
      confirm.focus();
    }
    approve.onclick = () => choose('approved');
    deny.onclick = () => choose('denied');
    cancel.onclick = () => {
      confirmation.hidden = true;
      (decision === 'approved' ? approve : deny).focus();
    };
    confirm.onclick = async () => {
      if (busy || !decision) return;
      busy = true;
      reload.disabled = true;
      actions.remove();
      status.textContent = '正在记录审批。';
      try {
        const response = await fetch(endpoint, {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ id, version: approval.version, decision }),
        });
        const result = await response.json();
        if (response.ok && ['recorded', 'replayed'].includes(result.result)) {
          const notice = (result.result === 'replayed' ? '已核对原回执' : '审批已记录')
            + ` · #${result.receipt.sequence} ${operations[result.receipt.event]}。`;
          busy = false;
          await load(notice);
        } else if (response.status === 410) {
          onUpdate({ state: 'expired' });
          status.textContent = '请求已过期，请重新登记后再审阅。';
        } else if (result.result === 'version_changed') {
          status.textContent = '固定版本已变化。请重新读取并核对差异。';
        } else if (response.status === 409) {
          status.textContent = '已有不同的审批结果。请重新读取回执。';
        } else {
          status.textContent = '本次审批未确认。请重新读取回执核对。';
        }
      } catch {
        status.textContent = '暂时无法确认结果。请重新读取回执核对。';
      } finally {
        busy = false;
        reload.disabled = false;
      }
    };
    return actions;
  }

  async function load(message = '') {
    if (busy) return;
    busy = true;
    reload.disabled = true;
    status.textContent = '正在读取固定差异。';
    try {
      const response = await fetch(endpoint + '?' + new URLSearchParams({ scope, id }), { cache: 'no-store' });
      const result = await response.json();
      if (!response.ok || result.result !== 'preview') {
        if (response.status === 409) {
          body.replaceChildren();
          status.textContent = '当前差异与登记摘要不一致，请从操作端重新生成审批请求。';
          return;
        }
        throw new Error();
      }
      const { approval, events } = result;
      const diff = node('pre', approval.diff);
      diff.tabIndex = 0;
      diff.setAttribute('aria-label', '固定差异');
      const base = node('p', `基线 ${approval.base}`);
      const version = node('p', `审批版本 ${approval.version}`);
      base.className = version.className = 'finding-id';
      body.replaceChildren(node('p', approval.reason), base, version, diff, node('h5', '审批回执'), audit(events));
      if (result.can_review) body.append(controls(approval));
      onUpdate({ ...approval, last_at: events.at(-1)?.at });
      status.textContent = message || (approval.state === 'expired' ? '请求已过期。' : '');
      loaded = true;
    } catch {
      status.textContent = (message ? message + ' ' : '') + '暂时无法读取固定差异或回执。';
    } finally {
      busy = false;
      reload.disabled = false;
    }
  }

  reload.onclick = () => void load();
  panel.addEventListener('toggle', () => {
    if (panel.open && !loaded) void load();
  });
  return panel;
}
