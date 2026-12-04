function readingQuestion(question) {
  return (question ?? '').replace(/https?:\/\/[^\s<>"'「」“”。，！？；、）】》]+/giu, '')
    .replace(/^[\s「」“”。，！？；、:：]+|[\s「」“”。，！？；、:：]+$/gu, '').slice(0, 1000) ||
    '用中文简要说一下这份资料的主要内容。';
}

function unwrapAnswer(answer) {
  if (!answer.startsWith('{')) return answer;
  try {
    const value = JSON.parse(answer);
    const text = value?.quote ?? value?.answer ?? value?.text;
    return typeof text === 'string' ? text.trim() : undefined;
  } catch {
    return undefined;
  }
}

function exactSelection(selected, reading) {
  if (!selected || selected === 'NO_EVIDENCE') return selected;
  const unquoted = selected.replace(/^["“]|["”]$/gu, '');
  return [selected, unquoted].find(value =>
    value && value !== reading.text && [reading.author, reading.text].some(source => source?.includes(value)));
}

export async function answerPublicReading(reading, { question, draft = false, sourceQuote = false, summarize, signal }) {
  if (!reading || !summarize) return undefined;
  const timeout = AbortSignal.timeout(55_000);
  const readingSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const content = JSON.stringify({ mode: sourceQuote ? 'source_quote' : draft ? 'comment_draft' : 'answer',
    question: readingQuestion(question), source: reading });
  try {
    const answer = (await summarize(content, readingSignal))?.trim();
    readingSignal.throwIfAborted();
    if (!answer) return undefined;
    if (sourceQuote) return exactSelection(unwrapAnswer(answer), reading);
    return /\bJSON\b/iu.test(question ?? '') ? answer : unwrapAnswer(answer);
  } catch {
    signal?.throwIfAborted();
    return undefined;
  }
}

export async function replyFromPublicText(result, options) {
  if (options.draft && result.source.platform === 'bilibili' && result.source.status !== 'subtitles') {
    return { ...result, text: '这次缺少可以用于起草评论的字幕正文。\n\n' + result.text };
  }
  const reading = result.reading;
  const sourceQuote = reading?.kind === 'post_text' && /[A-Za-z]{3}/u.test(reading.text) &&
    !/\p{Script=Han}/u.test(reading.text);
  const answer = await answerPublicReading(reading, { ...options, sourceQuote });
  if (!answer) return result;
  if (sourceQuote && answer === 'NO_EVIDENCE') {
    return { ...result, text: '这次读到的公开内容没有给出所问的信息。\n\n' + result.text };
  }
  const label = sourceQuote ? '与问题相关的原文' : reading.kind === 'post_text' ? '基于公开正文的回复' : '基于公开简介的回复';
  return { ...result, text: label + '\n' + answer + '\n\n' + result.text,
    source: { ...result.source, model_answer: true } };
}
