import { readFileSync, realpathSync } from 'node:fs';
import { userInfo } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ApprovalLedger } from '../src/approval-ledger.mjs';
import { researchDatabase } from '../src/research-ledger.mjs';
import { SkillRegistry } from '../src/skill-registry.mjs';

const [command, ...args] = process.argv.slice(2);
const commands = {
  pending: 0, inspect: 1, review: 1, 'skill-trial': 1, 'skill-propose': 3, 'skill-rollback': 4,
  'skill-apply': 1, 'skill-run': 1,
};
const file = path => JSON.parse(readFileSync(path, 'utf8'));

function expires(minutes) {
  const delay = Number(minutes);
  if (!Number.isSafeInteger(delay) || delay < 1 || delay > 10080) {
    throw new Error('Approval expiry must be 1–10080 minutes');
  }
  return Date.now() + delay * 60_000;
}

function run() {
  if (!Object.hasOwn(commands, command) || args.length !== commands[command] || !process.env.SAYA_LAB_DIR) {
    throw new Error('Set SAYA_LAB_DIR to a prepared synthetic lab. Commands: ' + Object.keys(commands).join(', '));
  }
  const lab = realpathSync(process.env.SAYA_LAB_DIR);
  if (!/^[a-f0-9]{40}$/u.test(readFileSync(join(lab, '.saya-synthetic-lab'), 'utf8').trim())) {
    throw new Error('Expected a prepared synthetic lab');
  }
  const state = join(lab, 'state');
  if (realpathSync(state) !== state) throw new Error('Invalid lab state directory');
  process.umask(0o077);
  const db = new DatabaseSync(researchDatabase(state, 'supervision.sqlite3'));
  const ledger = new ApprovalLedger(db);
  try {
    if (command === 'pending') return ledger.pending();
    if (command === 'inspect') return ledger.inspect(args[0]);
    if (command === 'review') {
      const result = ledger.reviewBatch(file(args[0]), `local-uid:${userInfo().uid}`);
      if (result.unresolved.length) process.exitCode = 1;
      return result;
    }
    const skills = new SkillRegistry(db, ledger);
    const research = researchDatabase(state, 'research.sqlite3');
    if (command === 'skill-trial') return skills.trial(file(args[0]), research);
    if (command === 'skill-propose') return skills.propose(file(args[0]), research, args[1], expires(args[2]));
    if (command === 'skill-rollback') return skills.rollback(args[0], args[1], research, args[2], expires(args[3]));
    if (command === 'skill-run') return skills.run(args[0], research);
    const applied = skills.apply(args[0], research);
    if (!applied) process.exitCode = 1;
    return { applied };
  } finally {
    ledger.close();
  }
}

try {
  console.log(JSON.stringify(run(), null, 2));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
