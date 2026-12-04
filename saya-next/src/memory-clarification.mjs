import { createHash } from 'node:crypto';

const temporary = /^(?:只限这次|仅这次|就这次|这次而已|只用这一次|先不改|不改了|先跳过|跳过|不用改|取消|先这样|(?:还是)?(?:先)?照旧)$/u;
const defer = /^(?:算了|(?:只(?:有|限|在)?|就)?(?:今天|今晚|这周末|这个周末|这几天|这两天|这回|这次)(?:先)?(?:这样|用(?:这个)?|试试)(?:[，,](?:先)?(?:别记|不要长期记|不用改))?|(?:我)?(?:先|再)试(?:试|一下)(?:再说)?|等我(?:再)?用(?:几次|了)再说|先不考虑)$/u;
const mute = /^(?:以后别问了|以后别问这(?:件事|条)|以后不要再问(?:这(?:件事|条))?|别再问(?:了|这(?:件事|条))?)$/u;
const lasting = /^(?:(?:以后|今后)(?:都|就)?(?:这么记|这样(?:收|看|读|用)?|这么(?:收|看|读|用)|默认这样|一直用|用这个)|长期用这个)$/u;
const suffix = /[。！!？?]+$/u;
const prefix = /^(?:(?:以后|今后)(?:都|就)?(?:默认)?(?:用|选|发|走)|(?:还是|就)?(?:默认)?(?:用|选|发|走))/u;
const label = value => `「${value}」`;
const oneDay = 24 * 60 * 60 * 1000;
const sameMeaningQuestion = '这两条是在说同一个偏好，还是意思不同？';
const meaningQuestion = {
  周末提醒: '你说的「落到托盘」，是只在系统托盘里查看，还是希望桌面弹出横幅？',
  研究摘要格式: '你说的「一条一条」，是想用编号清单、项目符号，还是只要分条就好？',
};

export function maintenanceReview(id, action, evidence) {
  return id ? { id, action, evidence } : undefined;
}

export function defersMemoryChange(text) {
  const reply = text.replace(suffix, '').trim();
  return temporary.test(reply) || defer.test(reply);
}

function anchorEvent(phrase) {
  const event = /^(搬(?:完)?家|乔迁|开学|复工|假期结束|出差回来)(?:之后|以后|后)$/u.exec(phrase)?.[1];
  return /^(?:搬(?:完)?家|乔迁)$/u.test(event ?? '') ? '搬完家|搬家完成' : event;
}

function anchorQuestion({ phrase }) {
  if (/(?:以前|之前|前)(?:[一两三四五六七八九十几\d]+(?:天|周|个月))?$/u.test(phrase)) {
    return `你说的${label(phrase)}是以哪一天为界？`;
  }
  return `${label(phrase)}从哪天起算？如果按事件生效，可以用「生效条件是……」说明怎样才算。`;
}

function anchorResolution(reply, phrase) {
  const match = /^(?:从|以|就从)\s*(\d{4})(?:-(\d{1,2})-(\d{1,2})|年(\d{1,2})月(\d{1,2})日)\s*(?:开始|起(?:算)?|为界|生效)$/u.exec(reply);
  if (match) {
    const [year, month, day] = [match[1], match[2] ?? match[4], match[3] ?? match[5]];
    const date = [year, month.padStart(2, '0'), day.padStart(2, '0')].join('-');
    const instant = new Date(`${date}T00:00:00Z`);
    if (Number.isFinite(instant.valueOf()) && instant.toISOString().slice(0, 10) === date) return { date };
  }
  const event = anchorEvent(phrase);
  if (event && new RegExp(`^(?:等(?:我)?(?:${event})(?:以后|之后|后)?再(?:开始|算|生效)|(?:${event})(?:以后|之后|后)(?:才|再|就)?(?:开始|生效|起算))$`, 'u').test(reply)) return { condition: reply };
  const condition = /^生效条件是[：:]?\s*[「“]?([^「」“”\n]{4,90}?)[」”]?$/u.exec(reply)?.[1]?.trim();
  const original = phrase.replace(/(?:之后|以后|以前|之前|后|前)(?:[一两三四五六七八九十几\d]+(?:天|周|个月))?$/u, '');
  const vague = /到时候|差不多|不确定|看情况|到时再说|不知道|没想好|那天|待定|^(?:等)?(?:我|我们)?(?:准备好了?|有空了?|收拾好了?|稳定了?|条件成熟了?|以后)$/u;
  if (condition && condition !== original && condition !== phrase &&
      !vague.test(condition)) return { condition };
  return null;
}

export function proposeMemoryQuestion(store, session, turn, issue) {
  if (issue.reason === 'temporary_preference') {
    return {
      text: `明白，这次你想用${label(issue.suggested)}。原来记的默认方式照旧。`,
      keepInModelHistory: true,
    };
  }
  const key = createHash('sha256').update(JSON.stringify([session.project_id, issue.field, issue.topic])).digest('hex');
  const references = issue.records.map(row => row.reference);
  const needsMeaning = issue.reason === 'needs_meaning';
  const indirect = issue.reason === 'indirect_change' || needsMeaning;
  const expired = issue.reason === 'expired';
  const review = issue.reason === 'maintenance_review';
  const now = Date.now();
  const suppressed = store.memoryQuestionSuppressed(key);
  if (indirect && (suppressed || !store.indirectQuestionAvailable(now))) {
    return needsMeaning ? { text: '这句话还有几种可能的意思，我先保留原来的偏好。' } : null;
  }
  if (issue.reason === 'many_records') {
    return { text: `关于${label(issue.topic)}，我查到好几条记录，还不能确定该以哪条为准。`, references };
  }
  if (suppressed) {
    if (review) return { text: '这两条记录的关系还待澄清。我会先保留它们各自的说法。' };
    if (expired) return { text: `关于${label(issue.topic)}，之前的记录已经到期，目前没有确认的新安排。` };
    return {
      text: issue.reason === 'disagreement'
        ? `关于${label(issue.topic)}，我这里有两种记录，目前还没确认该用哪一个。`
        : '明白。先按你这次说的来，原来的长期记忆先保留。',
      references,
    };
  }
  const values = issue.records.map(row => row.value);
  const topic = label(issue.topic);
  const text = review
    ? `我看到${label(issue.examples[0])}和${label(issue.examples[1])}。${issue.review_kind === 'meaning'
      ? sameMeaningQuestion : issue.review_kind === 'relative_start'
        ? anchorQuestion(issue.relative[0]) : '它们是各管不同的时间，还是同一段时间都适用？'}`
    : expired
    ? `关于${topic}，之前的记录已经到期。你有新的安排要告诉我，还是先把它当历史记录？`
    : needsMeaning ? meaningQuestion[issue.topic] : indirect
    ? `我记得${topic}默认用${label(values[0])}。你想把默认改成${label(issue.suggested)}，还是先照旧？`
    : issue.reason === 'disagreement'
    ? `关于${topic}，我记了两种说法，一条是${label(values[0])}，另一条是${label(values[1])}。你希望以后按哪个记？`
    : `关于${topic}，我之前记的是${label(values[0])}。这次用${label(issue.suggested)}，还是以后也按这个记？`;
  return {
    text,
    references,
    action: {
      kind: 'memory_question', key, references, values, suggested: issue.suggested, turnId: turn.id, indirect,
      meaningTopic: needsMeaning ? issue.topic : undefined,
      maintenanceId: issue.maintenance_id, expired,
      expiredMember: issue.expired_member,
      reviewKind: issue.review_kind,
      relative: issue.relative,
      alsoClarifyMeaning: issue.also_clarify_meaning,
      nativeMembers: issue.native_members,
    },
    memoryQuestion: { key, until: now + oneDay, indirect, askedAt: now },
    maintenanceEvent: maintenanceReview(issue.maintenance_id, 'asked'),
  };
}

export async function answerMemoryQuestion({ store, pending, text, turn, scope, memory, signal }) {
  const reply = text.replace(suffix, '').trim();
  if (mute.test(reply)) {
    return {
      text: '好，这件事以后我就不主动问了。',
      action: null,
      memoryQuestion: { key: pending.key, until: null },
      maintenanceEvent: maintenanceReview(pending.maintenanceId, 'muted'),
    };
  }
  if (defersMemoryChange(reply) || (pending.meaningTopic && /^(?:都行|都可以|还没想好|不确定|先不选)$/u.test(reply))) {
    return {
      text: pending.suggested && /^(?:只|仅|就|这次|今天|今晚)/u.test(reply)
        ? '明白，这次按你说的来，长期记忆照旧。' : '好，先放一放。长期记忆照旧。',
      action: null, maintenanceEvent: maintenanceReview(pending.maintenanceId, 'deferred'),
    };
  }
  if (pending.expired && /^(?:还有效|仍然有效|还是一样|有新安排|(?:先)?(?:把它)?当历史记录|已经不用了)$/u.test(reply)) {
    const historical = /历史记录|已经不用了/u.test(reply);
    return {
      text: historical
        ? '明白，先把它留作历史。'
        : '这条旧记录会留作历史。要记新的安排，可以说「请记住」并告诉我具体内容，我再请你确认。',
      action: historical ? null : undefined,
      maintenanceEvent: maintenanceReview(pending.maintenanceId, historical ? 'deferred' : 'replacement_requested'),
      memoryQuestion: historical ? { key: pending.key, until: null } : undefined,
    };
  }
  if (pending.reviewKind) {
    const relative = pending.reviewKind === 'relative_start';
    const anchors = pending.anchorResolutions ?? [];
    const currentAnchor = relative ? pending.relative[anchors.length] : undefined;
    const resolved = relative ? anchorResolution(reply, currentAnchor.phrase) : undefined;
    const decision = relative
      ? resolved && (resolved.date ? 'clarified_start_date' : 'clarified_start_event')
      : pending.reviewKind === 'meaning'
      ? /^(?:同一个意思|同一意思|意思相同|是同一个偏好)$/u.test(reply) ? 'clarified_equivalent'
        : /^(?:意思不同|不同的意思|是不同的偏好)$/u.test(reply) ? 'clarified_distinct' : null
      : /^(?:(?:它们)?适用于不同(?:的)?时间|不同(?:的)?时间|各管不同(?:的)?时间)$/u.test(reply) ? 'clarified_separate_time'
        : /^(?:同一段时间|同一时间都适用|有重叠|时间重叠)$/u.test(reply) ? 'clarified_overlap' : null;
    if (relative && !decision && /^(?:从|以|就从|等|改吧|确认|日期|生效条件|没定|还不|不确定|不知道|\d)/u.test(reply)) {
      return {
        text: `我还没法确定具体起点。${anchorQuestion(currentAnchor)}也可以说「先跳过」。`,
        maintenanceEvent: maintenanceReview(pending.maintenanceId, 'start_unresolved'),
      };
    }
    if (!decision) return null;
    const valid = await memory.call('validate_references', {
      ...scope, source_refs: pending.references, native_members: pending.nativeMembers,
    });
    signal.throwIfAborted();
    if (valid.length !== pending.references.length) {
      return { text: '相关记录已经变了，先按新版本重新核对。', action: null,
        maintenanceEvent: maintenanceReview(pending.maintenanceId, 'confirmation_rejected') };
    }
    if (relative) {
      const resolutions = [...anchors, { ...currentAnchor, ...resolved }];
      const nextAnchor = pending.relative[resolutions.length];
      if (nextAnchor) {
        return {
          text: `明白。${anchorQuestion(nextAnchor)}`,
          action: { ...pending, anchorResolutions: resolutions },
        };
      }
      if (pending.alsoClarifyMeaning) {
        return {
          text: `明白。关于偏好的含义，${sameMeaningQuestion}`,
          action: { ...pending, reviewKind: 'meaning', anchorResolutions: resolutions },
        };
      }
      const detail = resolutions.map(({ phrase, date, condition }) => `${label(phrase)}以${label(date ?? condition)}为准`).join('，');
      return {
        text: pending.maintenanceId
          ? `好，${detail}。我把这次澄清记入审计，原记忆的有效期照旧。`
          : `这段对话里，${detail}。长期记忆照旧。`,
        action: null,
        maintenanceEvent: maintenanceReview(pending.maintenanceId,
          resolutions.length > 1 ? 'clarified_start_boundaries' : decision,
          { members: pending.nativeMembers, anchors: resolutions }),
      };
    }
    const outcome = {
      clarified_equivalent: '意思相同', clarified_distinct: '意思不同',
      clarified_separate_time: '分别适用于不同时间', clarified_overlap: '适用时间有重叠',
    };
    const judgment = pending.maintenanceId && anchors.length
      ? maintenanceReview(pending.maintenanceId, 'clarified_meaning_and_start', {
        members: pending.nativeMembers, anchors, meaning: decision,
      })
      : maintenanceReview(pending.maintenanceId, decision, pending.nativeMembers);
    return {
      text: pending.maintenanceId
        ? `好，我把${anchors.length ? '刚才确认的时间和' : ''}「${outcome[decision]}」记在这次审计里，两条原记录继续分别保留。`
        : `好，这段对话里我按「${outcome[decision]}」理解。长期记忆照旧。`,
      action: null, maintenanceEvent: judgment,
    };
  }
  if (pending.meaningTopic) {
    if (lasting.test(reply)) return { text: '我还没弄清你指的是哪一种，等你说清具体方式后再改。' };
    const choice = await memory.call('preference_choice', { ...scope, topic: pending.meaningTopic, content: text });
    signal.throwIfAborted();
    if (!choice) return null;
    if (choice.value === pending.values[0]) return { text: '明白，原来的偏好已经是这个方式。', action: null };
    const resolved = {
      ...pending, meaningTopic: undefined, meaningResolved: true, suggested: choice.value, turnId: turn.id,
    };
    if (choice.lasting) return previewMemoryQuestion({ pending: resolved, evidence: turn, turn, scope, memory, signal });
    return {
      text: `明白，你说的是${label(choice.value)}。这次这么用，还是以后都按这个方式记？`,
      action: resolved,
    };
  }
  const choices = pending.suggested ? [pending.suggested] : pending.values;
  const value = pending.suggested && lasting.test(reply) ? pending.suggested : choices.find(choice => {
    const bare = reply.replace(/^「(.*)」$/u, '$1');
    const named = bare.replace(prefix, '').replace(/吧$/u, '').replace(/^「(.*)」$/u, '$1');
    return pending.suggested ? /^(?:以后|今后)/u.test(bare) && choice === named : choice === bare || choice === named;
  });
  if (!value) return null;
  const evidence = pending.suggested ? store.getTurn(pending.turnId) : turn;
  return previewMemoryQuestion({ pending, value, evidence, turn, scope, memory, signal });
}

async function previewMemoryQuestion({ pending, value = pending.suggested, evidence, turn, scope, memory, signal }) {
  const preview = await memory.call('clarify_preview', {
    ...scope, references: pending.references, value, turn_id: evidence.id, content: evidence.content,
    indirect: pending.indirect, meaning_resolved: pending.meaningResolved,
  });
  signal.throwIfAborted();
  if (preview.status !== 'preview') {
    return {
      text: '这条记录可能已经变了。你可以重新问一下，或者直接告诉我想改哪条。', action: null,
      maintenanceEvent: maintenanceReview(pending.maintenanceId, 'preview_rejected'),
    };
  }
  return {
    text: `我会把${label(preview.old.replace(/。$/u, ''))}改成${label(preview.new.replace(/。$/u, ''))}。你说「改吧」，我就更新。`,
    reference: preview.reference,
    action: {
      kind: 'memory', token: preview.confirmation_token, newText: preview.new, guards: pending.references,
      resolutionTurnId: turn.id, maintenanceId: pending.maintenanceId,
    },
    maintenanceEvent: maintenanceReview(pending.maintenanceId, 'previewed'),
  };
}
