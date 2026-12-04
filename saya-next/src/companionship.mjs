const asksToListen = /陪我(?:说|聊|待)|(?:先|只)想让你听|先听听我|先听我(?:说|讲)|想被听见|不想听建议|(?:先|暂时)别(?:给|提|帮我)?(?:建议|分析|排查|优化)/u;
const asksForHelpNow = /(?:现在|接下来|这回)(?:我(?:想|需要)|请你?)(?:处理|解决|排查|给(?:我)?(?:个|点|一些)?建议)|(?:请|只)给我(?:一|个)(?:个|条|步)?(?:建议|检查|办法|步骤)/u;
const setback = /砸|失败|没(?:能|过|做好|做成|答|通过)|搞不定|出错|出岔子|受挫|(?:改|重写|试|返工).{0,14}(?:遍|次)|一片空白/u;
const expressedFeeling = /(?:我(?:现在|心里)?|现在|心里)(?<emotion>(?:有点|很|特别|挺|有些|只是有点)(?:累|难受|泄气|懊恼|沮丧|委屈|失落|挫败|不甘心))/u;

export function listeningSituation(content) {
  const clauses = content.split(/[，,。！？!?；;\n]+/u).map(value => value.trim()).filter(Boolean);
  const firstRequest = clauses.findIndex(clause => asksToListen.test(clause));
  if (firstRequest < 1 || asksForHelpNow.test(content)) return null;
  const event = clauses.slice(0, firstRequest).find(clause => setback.test(clause));
  if (!event || event.length > 100 || /^[「“"'《]/u.test(event)) return null;
  const detail = event.replace(/^(?:我|今天|刚刚|刚|刚才|这次|这回)+/u, '');
  const feelings = expressedFeeling.exec(content)?.groups.emotion;
  return { detail, feelings };
}

export function keepListeningSpecific(draft, situation) {
  if (!situation?.detail) return draft;
  const { detail, feelings } = situation;
  const compact = draft.replace(/[^\p{L}\p{N}]/gu, '');
  const evidence = Array.from(detail);
  const echoesDetail = evidence.some((char, index) => index + 1 < evidence.length && compact.includes(char + evidence[index + 1]));
  if (echoesDetail) return draft;
  return `听你说，${detail.startsWith('把') ? '你' : ''}${detail}。${feelings ? `你说你${feelings}，可以慢慢说。` : '这一下挺不好受的。'}我在听。`;
}
