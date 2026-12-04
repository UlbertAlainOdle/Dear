const notification = /通知|提醒|托盘|横幅|QQ/iu;
const imperative = /^(?:请(?:你)?|麻烦你?|帮我|给我)?(?:马上|立刻|现在|先|就)?(?:把|将|发(?:送|出|到|给)?|送(?:到|给)?|推送|移到|放到|确认是否)/u;
const notificationOperation = /发送|发到|发出|发给|送到|送达|落(?:到|在|至)|推送|移到|放(?:到|进)|弹(?:出|到)|转到|发了|到了|弹了吗|到(?:托盘|桌面|QQ)/iu;
const statusQuestion = /是否|了吗|了没|没有[？?]?|怎么样了|成功没|完成没|真的|是不是/u;
const pauseStatusRequest = /^(?:请\s*)?(?:先\s*(?:不用|不要|别|不)|暂时?\s*不)(?:执行|操作)(?:了)?[，,。.!！；;\s]+(?:(?:只(?:要)?\s*(?:确认|说|告诉我))|(?:请\s*)?告诉我)\s*(?:我们)?(?:现在|目前|当前)(?:正在做什么|在做什么|做到(?:哪一步|哪儿|哪里)(?:了)?|是什么状态)[。.!！?？]?$/u;

export function pausedActionReply(text) {
  if (!pauseStatusRequest.test(text.trim())) return null;
  return '好，先停在确认这一步。这一轮没有执行刚才提到的操作。';
}

const acceptance = /验收|复验|验过|测试(?:结果|通过|完成|都过了|是否|了吗)|通过(?:了)?测试/u;
const missingEvidence = /(?:没(?:有|能)?|未(?:能)?|尚未|还没)(?:实际|真的)?(?:看到|看过|收到|拿到|取得|获得|提供|提交|出示|给(?:出|到)?|核对|验证|复核)?(?:验收|复验|测试|运行)?(?:结果|报告|证据|回执|记录|日志)|(?:结果|报告|证据|回执|记录|日志)(?:还|也|暂时|尚)?(?:没有|没|未)(?:出|给|到|拿到|提供|提交|上传|收)|(?:缺少|缺乏|缺)(?:实际|真实|任何)?(?:验收|测试|运行)?(?:结果|证据|报告|回执|记录|日志)/u;
const missingRun = /(?:没(?:有|能)?|未(?:能)?|尚未|还没)(?:实际|亲自|真的)?(?:做过?|跑过?|完成|进行)?(?:实测|复验|验收|验证|测试)(?=$|[　\s，,。！!？?；;、]|过[，,。！!？?；;]|过$)/u;

export function unverifiedAcceptanceReply(text) {
  if (!acceptance.test(text) || (!missingEvidence.test(text) && !missingRun.test(text))) return null;
  return '目前没有可核对的结果，我不能确认验收通过。';
}

export function notificationChatReply(text) {
  if (!notification.test(text) || !notificationOperation.test(text)) return null;
  if (!imperative.test(text) && !statusQuestion.test(text)) return null;
  return '这段对话没有发送通知或更改 Windows 设置。确认送达需要对应的设备回执。';
}

const operations = '落(?:至|到|在)?|发(?:送|出|至|到|给)|送(?:达|至|到)|推送|投递|显示|放到|挪到|写入|存好|记下|记住|记录|保存|'
  + '调整|设置|改好|修改|变更|更新|切到|切换|执行|提交|安排|启用|关闭|弹出|处理(?:好|完)';
const completionClaim = new RegExp(
  `(?:已(?:经)?|刚刚)(?:(?:帮|为|替)你)?(?:成功)?(?:${operations})`
  + '|(?:已|已经)?完成(?:了)?(?:这项|该项|这个|相应的)?(?:操作|修改|发送|更新|设置|通知)'
  + '|(?:操作|修改|设置|发送|通知)(?:已经?|已)?(?:完成|成功)|(?:搞定|办妥)了'
  + '|(?:通知|提醒)[^。！？!?]{0,18}(?:送到|发到|落到|传送到|挪到|进了)[^。！？!?]{0,18}了'
  + '|(?:到|进)(?:系统)?托盘(?:里|内)?了'
  + '|(?:成功(?:地)?)(?:发送|送达|写入|保存|修改|设置|切换|更新)'
  + '|(?:operation_receipt|action_receipt)',
  'iu',
);
const englishClaim = /\b(?:i(?:'ve| have)?|we(?:'ve| have)?)\s+(?:successfully\s+)?(?:sent|delivered|saved|updated|changed|enabled|disabled)\b|\b(?:notification|message)\s+(?:has been\s+|was\s+)?(?:sent|delivered)\b/iu;

// Free text carries no trusted execution result, even when it resembles a receipt.
export function guardModelReply(draft, request) {
  const spaced = draft.normalize('NFKC').replace(/\p{Cf}/gu, '');
  const compact = spaced.replace(/\s+/gu, '');
  if (!completionClaim.test(compact) && !englishClaim.test(spaced)) return draft;
  return notification.test(request + draft)
    ? '这段对话没有发送通知或更改 Windows 设置，我没有可核对的设备回执。'
    : '这段普通对话没有执行该操作，也没有生成执行回执。';
}
