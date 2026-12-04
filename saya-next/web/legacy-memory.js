(() => {
  const button = (label, action, className = 'workspace-secondary-action') => {
    const element = document.createElement('button');
    element.type = 'button';
    element.className = className;
    element.textContent = label;
    element.addEventListener('click', action);
    return element;
  };

  function detailURL(id) {
    return typeof id === 'string' && /^[A-Za-z0-9_:.~-]{1,192}$/u.test(id)
      ? '/static/Chat4o5-Modern.html#memory/' + encodeURIComponent(id) : '';
  }

  function detailLink(id, label = '查看详情') {
    const url = detailURL(id);
    if (!url) return null;
    const link = document.createElement('a');
    link.className = 'saya-workspace-link';
    link.href = url;
    link.dataset.sayaMemoryDetail = '';
    link.textContent = label;
    return link;
  }

  function addRecallActions(card, item, audit) {
    const id = item.id || item.memory_id;
    if (audit.version !== 'v4' || typeof id !== 'string' || !id) return;
    card.dataset.memoryId = id;
    const version = audit.historical_sources?.[id]?.revision ?? item.historical_source?.revision;
    const actions = document.createElement('div');
    actions.className = 'memory-graph-detail-actions';
    if (Number.isInteger(version) && version > 0) {
      const note = document.createElement('small');
      note.textContent = `本次回看历史版本 ${version}`;
      card.append(note);
    }
    actions.append(
      detailLink(id, '查看记忆来源') || button('查看记忆来源', () => window.openMemoryViewer({ sourceId: id })),
      button('在图谱中定位', () => window.openMemoryGraphViewer({ centerMemoryId: id })),
    );
    card.append(actions);
  }

  function revealSource(list, record) {
    if (!record) {
      const note = document.createElement('p');
      note.className = 'st-empty';
      note.textContent = '这条记忆暂无可定位的来源卡片。可在下方查看 V4 记录。';
      list.replaceChildren(note);
      return;
    }
    const card = list.querySelector('.memory-item');
    const provenance = card?.querySelector('.memory-source-events');
    if (!provenance) return;
    provenance.open = true;
    const origin = record.origin;
    if (origin?.channel === 'web' && origin.verification === 'verified' &&
        /^session_(?!qq_)[\w-]+\.jsonl$/u.test(origin.session_id ?? '')) {
      provenance.append(button('打开来源会话', () => window.openMemoryGraphSourceSession(origin.session_id)));
    }
    const summary = provenance.querySelector('summary');
    summary?.focus();
    card.scrollIntoView({ block: 'nearest' });
  }

  function attachResearchGraph(body) {
    const section = document.createElement('details');
    section.className = 'saya-research-graph';
    const summary = document.createElement('summary');
    summary.textContent = '研究台账';
    const panel = document.createElement('div');
    section.append(summary, panel);
    body.querySelector('.page-intro').after(section);

    let loading = false;
    let loaded = false;
    const load = window.SayaWebWindow.researchPage;
    async function show() {
      if (!section.open || loading || loaded) return;
      loading = true;
      const status = document.createElement('p');
      status.setAttribute('role', 'status');
      status.textContent = '正在读取研究台账…';
      panel.replaceChildren(status);
      try {
        const [{ researchGraph }, first] = await Promise.all([
          import('/static/js/research-graph.js?v=2'), load({}),
        ]);
        if (!section.isConnected) return;
        panel.replaceChildren(researchGraph({ first, topic: '', load, showHeading: false, newTab: true }));
        loaded = true;
      } catch {
        status.textContent = '研究台账读取失败。';
        panel.append(button('重试', show));
      } finally {
        loading = false;
      }
    }
    section.addEventListener('toggle', show);
  }

  window.SayaMemoryReview = { addRecallActions, revealSource, attachResearchGraph, detailLink, detailURL };
})();
