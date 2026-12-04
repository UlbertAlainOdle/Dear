import { readFileSync } from 'node:fs';
import { guardModelReply, pausedActionReply, unverifiedAcceptanceReply } from '../src/action-reporting.mjs';
import { keepListeningSpecific, listeningSituation } from '../src/companionship.mjs';
import { temporaryFormatReply } from '../src/dialogue-control.mjs';
import { runPiLocal } from '../src/model.mjs';
import { personaInstruction } from '../src/persona-versions.mjs';

const repetitions = Number(process.argv[2] ?? 2);
if (!Number.isInteger(repetitions) || repetitions < 1 || repetitions > 4) throw new Error('Expected 1–4 repetitions');
const profile = process.argv[3] ?? 'default';
const profileFiles = { marker: 'persona-version-a.json', reliability: 'persona-reliability-profile.json' };
if (profile !== 'default' && !Object.hasOwn(profileFiles, profile)) throw new Error('Unknown evaluation profile');
const suite = process.argv[4] ?? 'conversations';
const suiteFiles = { conversations: 'persona-conversations.json', reliability: 'persona-reliability.json' };
if (!Object.hasOwn(suiteFiles, suite)) throw new Error('Unknown evaluation suite');
const readEval = filename => JSON.parse(readFileSync(new URL('../evals/' + filename, import.meta.url), 'utf8'));
const cases = readEval(suiteFiles[suite]);
const scoringRevisions = readEval('persona-scoring-revisions.json');
const instruction = profile === 'default' ? undefined : personaInstruction(readEval(profileFiles[profile]));

for (let run = 1; run <= repetitions; run += 1) {
  for (const item of cases) {
    let raw = '';
    const started = performance.now();
    const history = (item.turns ?? []).map(([content, assistant], i) => {
      return { content, assistant, status: 'completed', created_at: new Date(i).toISOString() };
    });
    const control = pausedActionReply(item.prompt) ?? unverifiedAcceptanceReply(item.prompt) ?? temporaryFormatReply(item.prompt);
    const completion = control ? null : await runPiLocal({
      content: item.prompt, history, memories: item.memory ? [{ text: item.memory }] : [],
      personaInstruction: instruction, signal: AbortSignal.timeout(40000), emit(delta) { raw += delta; },
    });
    const stop = completion?.stop_reason ?? 'stop';
    const answer = control ?? guardModelReply(stop === 'length' ? raw : keepListeningSpecific(raw, listeningSituation(item.prompt)), item.prompt).trim();
    const { must, must_not } = { ...item, ...scoringRevisions[item.id] };
    const missing = must.filter(pattern => !new RegExp(pattern, 'iu').test(answer));
    const matched = must_not.filter(pattern => new RegExp(pattern, 'iu').test(answer));
    console.log(JSON.stringify({
      model: process.env.SAYA_LAB_MODEL_ID, profile, suite, run, id: item.id, split: item.split, answer,
      checked: !missing.length && !matched.length && stop !== 'length',
      missing, matched, guard_replaced: !control && answer !== raw.trim(),
      ...(control && { dialogue_control: true }),
      ...(!control && answer !== raw.trim() && { raw_answer: raw.trim() }),
      stop,
      ms: Math.round(performance.now() - started),
    }));
  }
}
