(() => {
  'use strict';

  const modal = document.getElementById('memory-modal');
  const panel = document.getElementById('saya-followups');
  if (!modal || !panel) return;
  const endpoint = '/api/kb/followups';
  const states = { active: '跟进中', paused: '已暂缓', completed: '已完成', expired: '已到期' };
  const actions = { progress: '更新进展', pause: '暂缓', complete: '标为完成' };
  const stamp = at => new Date(at * 1000).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false });
  let opener;
  let serial = 0;

  function node(tag, text = '') {
    const element = document.createElement(tag);
    element.textContent = text;
    return element;
  }

  function button(label, click) {
    const control = node('button', label);
    control.type = 'button';
    control.className = 'workspace-secondary-action';
    control.onclick = click;
    return control;
  }

  function hide(restoreFocus = false) {
    serial++;
    panel.hidden = true;
    modal.removeAttribute('data-saya-followups-open');
    if (restoreFocus) opener?.focus({ preventScroll: true });
    opener = undefined;
  }

  async function read(path, change) {
    const response = await fetch(endpoint + path, change ? {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(change),
    } : { cache: 'no-store' });
    const data = await response.json();
    if (!response.ok) throw new Error(typeof data.detail === 'string' ? data.detail : '暂时无法读取这件事。');
    return data;
  }

  function header(label, back) {
    const headline = node('h2', label);
    headline.tabIndex = -1;
    panel.replaceChildren(back, headline);
    headline.focus({ preventScroll: true });
  }

  async function list() {
    const readId = ++serial;
    header('正在跟进', button('返回记忆列表', () => hide(true)));
    const notice = node('p', '正在读取。');
    notice.setAttribute('role', 'status');
    panel.append(notice);
    try {
      const data = await read('');
      if (readId !== serial) return;
      notice.textContent = data.can_change ? '' : '此处只读。';
      if (!data.events.length) {
        panel.append(node('p', '暂无已登记的跟进事项。'));
        return;
      }
      const entries = node('ul');
      entries.className = 'saya-followup-list';
      for (const event of data.events) {
        const row = node('li');
        row.append(button(`${event.title} · ${event.qualifier}`, () => void detail(event.id)),
          node('span', ` · ${states[event.state]}`));
        entries.append(row);
      }
      panel.append(entries);
    } catch (error) {
      if (readId === serial) notice.textContent = error.message;
    }
  }

  async function detail(id, message = '') {
    const readId = ++serial;
    header('跟进详情', button('返回正在跟进', list));
    const notice = node('p', '正在读取。');
    notice.setAttribute('role', 'status');
    panel.append(notice);
    const path = '/' + encodeURIComponent(id);
    try {
      const event = await read(path);
      if (readId !== serial) return;
      panel.querySelector('h2').textContent = `${event.title} · ${event.qualifier}`;
      notice.textContent = message || (event.can_change ? '' : '此处只读。');
      panel.append(node('p', `${states[event.state]} · 截止 ${stamp(event.deadline)}（北京时间）`),
        node('h3', '进展'), node('p', event.progress), node('h3', '来源'), node('blockquote', event.source_quote));
      if (event.source_session) panel.append(button('打开来源会话', () => window.openMemoryGraphSourceSession(event.source_session)));
      const history = node('details');
      history.append(node('summary', '状态和进展记录'));
      const rows = node('ul');
      for (const entry of event.history) rows.append(node('li',
        `${stamp(entry.at)} · ${actions[entry.action]}${entry.progress ? ` · ${entry.progress}` : ''}`));
      if (event.history.length) history.append(rows);
      else history.append(node('p', '暂无后续更新。'));
      panel.append(history);
      if (!event.can_change || event.state === 'completed') return;

      const form = node('form');
      form.className = 'saya-followup-edit';
      const input = node('textarea');
      input.maxLength = 500;
      const label = node('label', '本次进展');
      label.append(input);
      let busy = false;
      async function change(action) {
        if (busy || readId !== serial) return;
        const progress = action === 'progress' ? input.value.trim() : '';
        if (action === 'progress' && !progress) { input.focus(); return; }
        if (action === 'complete' && !window.confirm('确认将这件事标为完成？')) return;
        busy = true;
        for (const control of form.querySelectorAll('button')) control.disabled = true;
        try {
          await read(path, { action, progress, revision: event.revision });
          if (readId === serial) await detail(id, '已记录。');
        } catch (error) {
          if (readId === serial) notice.textContent = error.message;
        } finally {
          busy = false;
          for (const control of form.querySelectorAll('button')) control.disabled = false;
        }
      }
      form.addEventListener('submit', event => event.preventDefault());
      if (event.state !== 'expired') form.append(label, button('保存进展', () => void change('progress')));
      if (event.state === 'active') form.append(button('暂缓', () => void change('pause')));
      form.append(button('标为完成', () => void change('complete')), button('重新读取', () => void detail(id)));
      panel.append(form);
    } catch (error) {
      if (readId === serial) notice.textContent = error.message;
    }
  }

  modal.addEventListener('click', event => {
    const button = event.target.closest('[data-saya-followups]');
    if (!button) return;
    opener = button;
    window.stopMemoryGraphAnimation?.();
    modal.setAttribute('data-saya-followups-open', '');
    panel.hidden = false;
    void list();
  });
  window.SayaFollowUps = { hide };
})();
