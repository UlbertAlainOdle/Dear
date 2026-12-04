const namespace = 'http://www.w3.org/2000/svg';
const pageSize = 10;
const statuses = { pending: '待验证', confirmed: '已确认', refuted: '已推翻', parked: '搁置' };

function svg(tag, attributes, label) {
  const node = document.createElementNS(namespace, tag);
  for (const [key, value] of Object.entries(attributes)) node.setAttribute(key, value);
  if (label !== undefined) node.textContent = label;
  return node;
}

function shorten(value) {
  const characters = Array.from(value);
  return characters.length > 24 ? characters.slice(0, 23).join('') + '…' : value;
}

function group(title, entries, empty, remote) {
  const section = document.createElement(remote ? 'div' : 'section');
  if (!remote) {
    const heading = document.createElement('h3');
    heading.textContent = title;
    section.append(heading);
  }
  if (!entries.length) {
    const message = document.createElement('p');
    message.textContent = empty;
    section.append(message);
    return section;
  }

  const diagram = svg('svg', { role: 'group', 'aria-label': title });
  const controls = document.createElement('div');
  controls.className = 'actions';
  const previous = document.createElement('button');
  const next = document.createElement('button');
  const indicator = document.createElement('span');
  indicator.setAttribute('role', 'status');
  previous.type = next.type = 'button';
  previous.className = next.className = 'secondary';
  previous.textContent = '上一页';
  next.textContent = '下一页';
  controls.append(previous, next, indicator);
  section.append(diagram);
  if (remote || entries.length > pageSize) section.append(controls);
  let offset = 0;

  function render() {
    const page = entries.slice(offset, offset + pageSize);
    const height = Math.max(80, page.length * 52);
    diagram.setAttribute('viewBox', `0 0 520 ${height}`);
    const edges = svg('g', { class: 'graph-edges', 'aria-hidden': 'true' });
    const nodes = svg('g', { class: 'graph-nodes' });
    const center = height / 2;
    nodes.append(svg('circle', { cx: 20, cy: center, r: 8, 'aria-hidden': 'true' }));
    for (const [index, entry] of page.entries()) {
      const y = page.length === 1 ? center : 26 + index * 52;
      edges.append(svg('line', { x1: 20, y1: center, x2: 70, y2: y }));
      const item = svg(entry.href ? 'a' : 'g', { 'aria-label': `${entry.label} · ${entry.status}` });
      if (entry.href) {
        item.setAttribute('href', entry.href);
        if (entry.newTab) {
          item.setAttribute('target', '_blank');
          item.setAttribute('rel', 'noopener');
          item.setAttribute('data-saya-aux', 'research');
        }
      }
      if (entry.open) {
        item.setAttribute('role', 'button');
        item.setAttribute('tabindex', '0');
        item.addEventListener('click', entry.open);
        item.addEventListener('keydown', event => {
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault();
            entry.open();
          }
        });
      }
      item.append(svg('title', {}, entry.label),
        svg('rect', { x: 60, y: y - 24, width: 454, height: 48, fill: 'transparent' }),
        svg('circle', { cx: 70, cy: y, r: 7 }),
        svg('text', { x: 91, y: y - 2 }, shorten(entry.label)),
        svg('text', { x: 91, y: y + 16, class: 'graph-node-status' }, entry.status));
      nodes.append(item);
    }
    diagram.replaceChildren(edges, nodes);
    previous.disabled = offset === 0;
    next.disabled = offset + pageSize >= entries.length && !remote?.next;
    indicator.textContent = `${offset + 1}–${offset + page.length}${remote?.next ? '' : ` / ${entries.length}`}`;
  }

  previous.onclick = () => { offset -= pageSize; render(); };
  next.onclick = async () => {
    if (offset + pageSize >= entries.length && remote?.next) {
      previous.disabled = next.disabled = true;
      try {
        const page = await remote.load(remote.next);
        remote.next = page.next;
        entries.push(...page.entries);
      } catch {
        previous.disabled = offset === 0;
        next.disabled = false;
        indicator.textContent = '下一页读取失败，请重试。';
        return;
      }
    }
    if (offset + pageSize < entries.length) offset += pageSize;
    render();
  };
  render();
  return section;
}

function findingNodes(findings, newTab) {
  return findings.map(finding => ({
    label: finding.topic, status: `${statuses[finding.status]} · ${finding.source_count} 条来源`,
    href: `/research?${new URLSearchParams({ finding: finding.id })}#${encodeURIComponent(finding.id)}`,
    newTab,
  }));
}

export function researchGraph({ first, topic, load, onTopic, showHeading = true, newTab = false }) {
  const title = '研究台账';
  const section = document.createElement('section');
  const heading = document.createElement('h3');
  heading.textContent = title;
  const form = document.createElement('form');
  const label = document.createElement('label');
  const input = document.createElement('input');
  label.textContent = '研究标题';
  input.type = 'search';
  input.maxLength = 100;
  input.value = topic;
  label.append(input);
  const search = document.createElement('button');
  search.type = 'submit';
  search.textContent = '查找';
  const status = document.createElement('span');
  status.setAttribute('role', 'status');
  form.append(label, search, status);
  const results = document.createElement('div');

  function show(page, term) {
    results.replaceChildren(group(title, findingNodes(page.findings, newTab),
      term ? '没有匹配的研究记录。' : '研究台账暂无记录。', {
        next: page.next,
        async load(after) {
          const nextPage = await load({ after, topic: term });
          return { entries: findingNodes(nextPage.findings, newTab), next: nextPage.next };
        },
      }));
  }

  form.onsubmit = async event => {
    event.preventDefault();
    if (search.disabled) return;
    const term = input.value.trim();
    search.disabled = true;
    status.textContent = '正在查找…';
    try {
      show(await load({ topic: term }), term);
      onTopic?.(term);
      status.textContent = '';
    } catch {
      status.textContent = '查找失败，已保留之前的结果。';
    } finally {
      search.disabled = false;
    }
  };
  if (showHeading) section.append(heading);
  section.append(form, results);
  show(first, topic);
  return section;
}

export function showGraph(container, references, research, openSource) {
  container.replaceChildren(
    group('本会话召回的记忆', references.map(ref => ({
      label: ref.prompt, status: ref.current ? `当前版本 ${ref.version.slice(0, 12)}` : '版本已失效，重新提问可核对',
      ...(ref.current && { open: () => openSource(ref) }),
    })), '当前会话暂无可显示的记忆。'),
    researchGraph(research),
  );
}
