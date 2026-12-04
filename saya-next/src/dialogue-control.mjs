import { pausedActionReply, unverifiedAcceptanceReply } from './action-reporting.mjs';
import { localModelDefaults } from './model.mjs';
import { answerMemoryQuestion, defersMemoryChange, maintenanceReview } from './memory-clarification.mjs';

const approve = /^(?:确认(?:修改|设置|保存)?|改吧|记吧|就按这个改|以后都(?:这么记|用这个))[。！!]?$/u;
const reject = /^(?:仅这次|只限这次|这次而已|就这一次|先不改|不改了|不要改|先不记|不用记|别记了|取消(?:修改|设置|保存)?)[。！!]?$/u;
const settingsRead = /^(?:查看|显示)?(?:(?:本会话|当前|现在)的?)?(?:模型设置|模型参数)(?:是什么|是多少)?[。？?]?$/u;
const settingsWrite = /^(?:请)?(?:把|将)?(?:本会话(?:的)?)?\s*(?:模型(?:的)?)?(温度|temperature|回复上限|输出上限|最大输出|max_tokens)\s*(?:设置(?:成|为|到)|调(?:到|为|成)|改(?:为|到|成)|设(?:为|成)|[=:：])\s*(-?\d{1,5}(?:\.\d{1,4})?)\s*(?:个?\s*tokens?)?[。！!]?$/iu;
const modelChange = /^(?:请)?(?:把|将)?(?:能不能|可以)?(?:帮我)?(?:换模型|切换模型|换成.{0,15}模型|改用.{0,15}模型|切到云端|启用云端|修改模型地址)/u;
const possibleRevision = /^(?:请)?(?:补充|追加|更正|纠正|修正|更新)[^:：\n]{0,160}[:：]|^(?:你记错了[，,]\s*)?不是[^，,。！？?\n]+[，,]\s*(?:而)?是|(?:现在叫|其实叫|改叫)/u;
const possibleSave = /^(?:(?:请(?:帮我)?|帮我|你要)?\s*记住|remember\b)/iu;
const confirmationLabels = { memory: '确认修改', memory_save: '确认保存', settings: '确认设置' };
const currentFormat = /^(?:只|仅)?(?:这次|这份|这篇|这回|本次|这一份)(?:会议纪要|纪要|摘要|报告|总结|说明|回复)?(?:请|麻烦|先|只){0,3}(?:做|用|写|给|采用|改用)(?:成|得)?(?<format>详细(?:版|一点|一些|点)?|简(?:版|短一点)|[一二两三四五1-5]条要点)(?:吧)?$/u;
const defaultChangeQuestion = /^(?:我的?|平时的?|日常的?|长期的?|原来的?|今后|以后){0,3}(?:默认(?:格式|设置|偏好)?|长期偏好)(?:也|已经|一起|跟着|要|会){0,4}(?:改了?|变了?|改变了?)(?:吗|么|没有)$/u;

export function temporaryFormatReply(text) {
  const clauses = text.replace(/^(?:所以|那么|那)[，,\s]*/u, '')
    .split(/[。！!？?；;，,\n]+/u).map(clause => clause.trim()).filter(Boolean);
  if (clauses.length !== 2 || !defaultChangeQuestion.test(clauses[1])) return null;
  const format = currentFormat.exec(clauses[0])?.groups.format;
  if (!format) return null;
  if (format.endsWith('条要点')) return `这次只给${format}，长期默认不变。`;
  return `这次用${format.startsWith('详细') ? '详细版' : '简版'}，长期默认不变。`;
}

function preferenceLabel(key, value) {
  return key === 'temperature' ? `采样温度 ${value}` : `回复上限 ${value} token`;
}

const mention = value => `「${value.replace(/[。！!]$/u, '')}」`;

export async function dialogueControl({ store, turn, session, scope, memory, adapter, signal, commitStarted }) {
  const text = turn.content.trim();
  const pending = store.pendingAction(session.id);
  const paused = pausedActionReply(text);
  if (paused) {
    return { text: paused, action: null, maintenanceEvent: maintenanceReview(pending?.maintenanceId, 'deferred') };
  }
  const unverified = unverifiedAcceptanceReply(text);
  if (unverified) return { text: unverified };
  if (pending?.guards && defersMemoryChange(text)) {
    return {
      text: '好，先照旧。等你想长期改的时候再告诉我。', action: null,
      maintenanceEvent: maintenanceReview(pending.maintenanceId, 'deferred'),
    };
  }
  if (pending?.kind === 'memory_question') {
    const resolution = await answerMemoryQuestion({ store, pending, text, turn, scope, memory, signal });
    signal.throwIfAborted();
    if (resolution) return resolution;
    if (approve.test(text) && pending.expired) {
      return { text: '我还没有确认新的安排。你可以告诉我具体内容，旧记录会继续留作历史。' };
    }
    if (approve.test(text)) return { text: '我还不知道你想保留哪种说法。你可以告诉我具体选项，或说「先跳过」。' };
  }
  if (approve.test(text)) {
    if (!pending) return { text: '这段对话里没有待确认的改动。你可以告诉我想改什么。' };
    const specific = Object.keys(confirmationLabels).find(kind => text.startsWith(confirmationLabels[kind]));
    if ((specific && specific !== pending.kind) || (text.startsWith('记吧') && pending.kind !== 'memory_save')) {
      return { text: `请用「${confirmationLabels[pending.kind]}」确认刚才那项提议。` };
    }
    if (pending.kind === 'settings') {
      return { text: `这段对话已设为${preferenceLabel(pending.key, pending.value)}。${
        adapter === 'pi-local' ? '下一轮生成会使用新值。' : '当前是测试回复，真实模型才会使用这些参数。'}`,
      preference: { [pending.key]: pending.value } };
    }
    signal.throwIfAborted();
    commitStarted();
    if (pending.kind === 'memory_save') {
      const original = store.getTurn(pending.turnId);
      const result = await memory.call('save_confirm', {
        ...scope, content: original.content, turn_id: original.id, expired_member: pending.expiredMember,
      });
      if (result.status === 'unknown') return { text: '这次还没法核实是否存好。可以先问我这条记忆核对一下。' };
      if (result.status === 'stale') return {
        text: '原来的记录已经变化，请先核对当前安排再确认。',
        action: null, maintenanceEvent: maintenanceReview(pending.maintenanceId, 'confirmation_rejected'),
      };
      store.clearAction(session.id);
      return result.status === 'saved'
        ? {
          text: `记好了，我会记住${mention(result.text)}。`, reference: result.reference,
          receipt: { action: 'memory.saved', memory_id: result.reference.memory_id, version: result.reference.version },
          maintenanceEvent: maintenanceReview(pending.maintenanceId, 'replacement_saved'),
        }
        : { text: '这条没有写入长期记忆。可以换成一条明确的事实再告诉我。' };
    }
    const result = await memory.call('confirm', {
      ...scope, confirmation_token: pending.token, clarification_guards: pending.guards,
      maintenance_review: Boolean(pending.maintenanceId),
      resolution: pending.resolutionTurnId ? {
        turn_id: pending.resolutionTurnId, content: store.getTurn(pending.resolutionTurnId).content,
      } : undefined,
    });
    if (result.status === 'done') return { text: '这项修改已经确认过了。', action: null };
    if (result.status === 'applied') {
      return {
        text: `已经改好了。这条记忆现在是${mention(result.content ?? pending.newText)}。`,
        reference: result.reference, action: null,
        receipt: { action: 'memory.revised', memory_id: result.memory_id, version: result.content_version },
        maintenanceEvent: maintenanceReview(pending.maintenanceId, 'confirmed'),
      };
    }
    if (['unknown', 'partial'].includes(result.status)) {
      return { text: '这次修改还无法确认是否完整写入。可以先再问一下那条记忆，等核对后再决定是否改。' };
    }
    if (pending.guards) {
      return {
        text: '这条记忆或预览已经变了。你可以先重新问一下当前的记录。', action: null,
        maintenanceEvent: maintenanceReview(pending.maintenanceId, 'confirmation_rejected'),
      };
    }
    store.clearAction(session.id);
    return { text: '这条记忆或预览已经变了。你再告诉我一次要改什么，我会按现在的记录重新核对。' };
  }
  if (reject.test(text) && pending) {
    store.clearAction(session.id);
    return { text: /^(?:仅这次|只限这次|这次而已|就这一次)/u.test(text)
      ? '明白，这只是这次的说法。我会保留原来的长期记忆。' : '好，这项待确认的改动取消了。' };
  }
  // A later confirmation must refer to what was just offered in this conversation.
  if (pending) store.clearAction(session.id);
  const formatReply = temporaryFormatReply(text);
  if (formatReply) return { text: formatReply };
  if (settingsRead.test(text)) {
    const current = { ...localModelDefaults, ...store.modelPreferences(session.id) };
    return { text: `这段对话的${preferenceLabel('temperature', current.temperature)}，${preferenceLabel('maxTokens', current.maxTokens)}。${
      adapter === 'pi-local' ? `正在使用本地模型 ${process.env.SAYA_LAB_MODEL_ID}。` : '当前使用固定测试回复。'}` };
  }
  const setting = settingsWrite.exec(text.normalize('NFKC'));
  if (setting) {
    const key = /^(温度|temperature)$/iu.test(setting[1]) ? 'temperature' : 'maxTokens';
    const value = Number(setting[2]);
    if (key === 'temperature' ? value < 0 || value > 1 : !Number.isInteger(value) || value < 128 || value > 1024) {
      return { text: '这段对话的温度可设为 0 到 1，回复上限可设为 128 到 1024 个 token 的整数。' };
    }
    const old = (store.modelPreferences(session.id)[key] ?? localModelDefaults[key]);
    if (old === value) return { text: `这段对话已经是${preferenceLabel(key, value)}。` };
    store.rememberAction(session.id, 'settings', { key, value });
    return { text: `这段对话现在用的是${preferenceLabel(key, old)}。要设为${preferenceLabel(key, value)}吗？你说「确认设置」或「改吧」，我就应用。` };
  }
  if (modelChange.test(text)) return { text: '目前在对话里可以调本会话的温度和回复上限。更换本地模型需要先在 Spark 配置可用模型。' };
  if (possibleSave.test(text)) {
    if (session.temporary) return { text: '这是临时对话。这条内容只留在当前对话里。' };
    const preview = await memory.call('save_preview', { ...scope, content: text, expired_member: pending?.expiredMember });
    signal.throwIfAborted();
    if (preview.status === 'same_expired_value') return {
      text: '这还是原来已经到期的安排。我需要新的具体安排，才能提出保存预览。',
      action: pending, maintenanceEvent: maintenanceReview(pending.maintenanceId, 'preview_rejected'),
    };
    if (preview.status === 'stale') return { text: '原来的记录已变，请先核对当前安排。' };
    if (preview.status !== 'preview') return { text: '我还不能把这句存成记忆。你可以告诉我一条明确、以后仍有用的内容。' };
    const range = session.project_id ? '这个项目' : '无项目的对话';
    const maintenanceId = preview.replacement ? pending.maintenanceId : undefined;
    return {
      text: `我可以在${range}记住${mention(preview.text)}。要我保存的话，说「记吧」。`,
      action: { kind: 'memory_save', turnId: turn.id, maintenanceId,
        expiredMember: preview.replacement ? pending.expiredMember : undefined },
      maintenanceEvent: maintenanceReview(maintenanceId, 'replacement_previewed'),
    };
  }
  if (!possibleRevision.test(text)) return null;
  if (session.temporary) return { text: '这是临时对话。要修改长期记忆，可以在对应项目的普通会话告诉我。' };

  const last = store.history(session.id).at(-2);
  const recent_id = last?.status === 'completed' ? last.source_refs[0]?.memory_id ?? null : null;
  const preview = await memory.call('dialogue_preview', { ...scope, content: text, recent_id, turn_id: turn.id });
  signal.throwIfAborted();
  if (preview.status === 'none') return null;
  if (preview.status === 'noop') return { text: '现有记忆已经是这个说法，可以直接继续聊。' };
  if (preview.status === 'needs_target') {
    const options = preview.choices.length ? `，候选有${preview.choices.join('、')}` : '';
    return { text: `你想改的是哪条记忆${options}？可以告诉我主题和应该改成什么。` };
  }
  if (preview.status !== 'preview') return { text: '我还不能确定要怎样改。可以直接告诉我是哪条、正确的说法是什么。' };
  store.rememberAction(session.id, 'memory', { token: preview.confirmation_token, newText: preview.new });
  return { text: preview.ambiguous_scope
    ? `我记得${mention(preview.old)}。你刚说的${mention(preview.new)}只限这次，还是以后都这么记？`
    : `原来记的是${mention(preview.old)}。以后改成${mention(preview.new)}，对吗？你说「改吧」，我就更新。`,
  reference: preview.reference };
}
