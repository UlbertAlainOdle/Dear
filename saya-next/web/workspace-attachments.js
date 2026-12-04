(() => {
  'use strict';

  const modal = document.getElementById('memory-modal');
  const panel = document.getElementById('saya-attachments');
  if (!modal || !panel) return;
  const root = '/api/kb/attachments';
  const originals = '/qq-login/private-attachments';
  const date = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Asia/Shanghai' });
  let active;
  let lastQuery = '';

  function node(tag, text = '', className = '') {
    const element = document.createElement(tag);
    element.className = className;
    element.textContent = text;
    return element;
  }

  function button(label, click) {
    const control = node('button', label, 'workspace-secondary-action');
    control.type = 'button';
    control.onclick = click;
    return control;
  }

  function searchBox(label, value, submit) {
    const form = node('form', '', 'saya-attachment-search');
    const title = node('label', label);
    const input = node('input');
    input.type = 'search';
    input.maxLength = 96;
    input.value = value;
    title.append(input);
    const search = node('button', '搜索', 'workspace-secondary-action');
    search.type = 'submit';
    form.append(title, search);
    form.onsubmit = event => { event.preventDefault(); void submit(input.value.trim()); };
    return form;
  }

  async function read(path, params, signal) {
    const response = await fetch(root + path + '?' + new URLSearchParams(params), { cache: 'no-store', signal });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(typeof data.detail === 'string' ? data.detail : '暂时无法读取，请重试。');
    return data;
  }

  function hide() {
    active?.controller.abort();
    panel.hidden = true;
    modal.removeAttribute('data-saya-attachments-open');
    active = undefined;
  }

  function show({ id: pinnedId, pair } = {}) {
    hide();
    const view = { controller: new AbortController(), search: 0 };
    active = view;
    window.stopMemoryGraphAnimation?.();
    modal.setAttribute('data-saya-attachments-open', '');
    panel.hidden = false;
    const title = node('h2', '私人附件');
    title.tabIndex = -1;
    const notice = node('p');
    notice.setAttribute('role', 'status');
    const list = node('ul', '', 'saya-attachment-list');
    const signal = view.controller.signal;
    const back = button(history.state?.fromMemoryDetail ? '返回记忆详情' : '返回记忆列表', () => window.SayaWorkspace.backFromAttachment());
    const tools = pinnedId ? button('查看所有私人附件', () => window.SayaWorkspace.openAttachments()) :
      searchBox('图片说明或关联记忆', lastQuery, query => {
        lastQuery = query;
        return load();
      });
    panel.replaceChildren(back, title, tools, notice, list);
    title.focus({ preventScroll: true });

    async function change(control, path, message, id, payload, base = root) {
      const search = view.search;
      control.disabled = true;
      notice.textContent = '正在提交。';
      try {
        const response = await fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json' },
          body: payload ? JSON.stringify(payload) : undefined });
        if (active !== view) return;
        if (!response.ok) {
          const result = await response.json().catch(() => ({}));
          throw new Error(typeof result.detail === 'string' ? result.detail : '操作暂未确认，请重新读取。');
        }
        if (search === view.search) {
          if (pinnedId && !id) window.SayaWorkspace.openAttachments();
          else {
            if (pinnedId && path.endsWith('/unlink') && pair?.memory_id === payload.memory_id &&
              pair?.version === payload.version) {
              pair = undefined;
              history.replaceState({ ...history.state, pair }, '');
            }
            await load(message, id);
          }
        }
      } catch (error) {
        if (active === view && search === view.search) notice.textContent = error.message;
      } finally { control.disabled = false; }
    }

    function render(item, expanded) {
      const row = node('li');
      const id = item.id;
      const link = node('a', item.description || '下载原件');
      link.href = originals + '/' + id;
      link.download = '';
      const channel = item.channel === 'qq' ? 'QQ 私聊' : '网页';
      const received = Number.isFinite(item.received_at) ? date.format(item.received_at * 1000) : '';
      const format = item.extension?.toUpperCase();
      const revoke = button('撤回附件', () => {
        if (window.confirm('确认撤回这份私人附件？')) {
          void change(revoke, '/' + id + '/revoke', '已撤回附件。', undefined, undefined, originals);
        }
      });
      row.append(link, node('p', [channel, format, received].filter(Boolean).join(' · ')), revoke);
      const details = node('details');
      details.open = expanded;
      const links = item.memory_links || [];
      details.append(node('summary', links.length ? `关联记忆（${links.length}）` : '关联记忆'));
      for (const link of links) {
        const open = button(link.title, () => window.SayaWorkspace.openLinkedMemory(link.memory_id, id, link.memory_version));
        const unlink = button('解除关联', () => void change(unlink, '/' + id + '/unlink', '已解除关联。', id,
          { memory_id: link.memory_id, version: link.memory_version }));
        const line = node('p');
        line.append(open, ' ', unlink);
        details.append(line);
      }
      const matches = node('ul');
      let lookup = 0;
      details.append(searchBox('已有记忆关键词', '', async query => {
        const revision = ++lookup;
        matches.replaceChildren(node('li', '正在查找。'));
        try {
          const { items } = await read('/memory-options', { q: query }, signal);
          if (active !== view || revision !== lookup || !row.isConnected) return;
          matches.replaceChildren(...items.map(memory => {
            const option = node('li');
            const associate = button('关联「' + (memory.title || memory.memory_id) + '」', () => void change(associate,
              '/' + id + '/link', '已关联当前版记忆。', id, { memory_id: memory.memory_id, version: memory.memory_version }));
            option.append(associate);
            return option;
          }));
          if (!items.length) matches.append(node('li', '没有可关联的记忆。'));
        } catch (error) {
          if (active === view && revision === lookup) matches.replaceChildren(node('li', error.message));
        }
      }), matches);
      row.append(details);
      return row;
    }

    async function load(message = '', expandedId) {
      const request = ++view.search;
      notice.textContent = '正在读取私人附件。';
      list.replaceChildren();
      try {
        const params = pinnedId ? { id: pinnedId, ...pair } : { q: lastQuery };
        const { items } = await read('', params, signal);
        if (active !== view || request !== view.search) return;
        list.replaceChildren(...items.map(item => render(item, item.id === (expandedId || pinnedId))));
        const empty = lastQuery ? '没有匹配的私人附件。' : '还没有保存的私人附件。';
        notice.textContent = [message, items.length ? '' : empty].filter(Boolean).join(' ');
      } catch (error) {
        if (active === view && request === view.search) notice.textContent = error.message;
      }
    }

    void load();
  }

  modal.addEventListener('click', event => {
    const opener = event.target.closest('[data-saya-attachments]');
    if (opener) window.SayaWorkspace.openAttachments();
  });
  window.SayaPrivateAttachments = { show, hide };
})();
