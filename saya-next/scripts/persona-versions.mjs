import { readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { PersonaVersions } from '../src/persona-versions.mjs';

const [command, value, note] = process.argv.slice(2);
if (!['save', 'activate', 'history', 'diff'].includes(command)) {
  throw new Error('Usage: persona-versions.mjs save JSON SOURCE | activate REVISION REASON | history | diff REVISION');
}
const lab = realpathSync(process.env.SAYA_LAB_DIR ?? '');
readFileSync(join(lab, '.saya-synthetic-lab'));
const state = join(lab, 'state');
if (realpathSync(state) !== state) throw new Error('Invalid synthetic state directory');
process.umask(0o077);
const versions = new PersonaVersions(join(state, 'persona.sqlite3'), { readOnly: command === 'history' || command === 'diff' });
try {
  let result;
  switch (command) {
    case 'save':
      result = versions.save(JSON.parse(readFileSync(value, 'utf8')), note);
      break;
    case 'activate':
      result = versions.activate(value, note);
      break;
    case 'history':
      result = versions.history();
      break;
    case 'diff':
      result = versions.diff(value);
      break;
  }
  console.log(JSON.stringify(result, null, 2));
} finally {
  versions.close();
}
