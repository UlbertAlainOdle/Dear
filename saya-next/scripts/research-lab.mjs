import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ResearchLedger, researchDatabase } from '../src/research-ledger.mjs';
import { runRecoveryReview } from '../src/recovery-review.mjs';
import { runDueResearch, runPublicResearch } from '../src/research-workflow.mjs';

process.umask(0o077);
const state = join(process.env.SAYA_LAB_DIR, 'state');
const [command, id, version, status, note, ...extra] = process.argv.slice(2);
if (command === 'run' && id === undefined) {
  const result = await runDueResearch(state);
  console.log(JSON.stringify({
    findings: result.findings.length, audit_entries: result.audit.length, lab_dir: process.env.SAYA_LAB_DIR,
  }));
} else if ((command === 'run-public' || command === 'run-public-daily') && id && version === undefined) {
  const daily = command === 'run-public-daily';
  if (daily && !/T.*(?:Z|[+-]\d{2}:?\d{2})$/iu.test(id)) {
    throw new Error('每日首个时点请使用带时区的 ISO 时间，例如 2026-11-25T23:30:00+08:00。');
  }
  const report = await runPublicResearch(state, Date.parse(id), {
    modelUrl: process.env.SAYA_LAB_MODEL_URL, modelId: process.env.SAYA_LAB_MODEL_ID,
    notify: process.env.SAYA_LAB_NOTIFY_RESEARCH === '1',
    daily,
  });
  console.log(JSON.stringify({ ...report, lab_dir: process.env.SAYA_LAB_DIR }));
  if (report.failures.length) process.exitCode = 1;
} else if (command === 'run-recovery-review' && id && version === undefined) {
  if (!/T.*(?:Z|[+-]\d{2}:?\d{2})$/iu.test(id)) throw new Error('恢复复核首个时点需要带时区。');
  const { SAYA_RESTORE_RECEIPT_DIRECTORY: receiptDirectory, SAYA_RESTORE_REVIEW_LAST_SLOT: end } = process.env;
  if (end && !/T.*(?:Z|[+-]\d{2}:?\d{2})$/iu.test(end)) throw new Error('恢复复核末次时点需要带时区。');
  const report = runRecoveryReview(state, Date.parse(id), Date.now, { receiptDirectory, lastSlot: end ? Date.parse(end) : undefined });
  console.log(JSON.stringify(report));
  if (report.awaiting_receipt) process.exitCode = 1;
} else if (command === 'publish-sources' && id === undefined) {
  const sourceBatch = new URL('../research/public-sources-2026-11-18.json', import.meta.url);
  const entries = JSON.parse(readFileSync(sourceBatch, 'utf8'));
  const ledger = new ResearchLedger(researchDatabase(state, 'research.sqlite3'));
  try {
    const added = entries.filter(({ id: reference, ...candidate }) => ledger.publishCandidate(reference, candidate)).length;
    console.log(JSON.stringify({ added, batch: entries.length, lab_dir: process.env.SAYA_LAB_DIR }));
  } finally {
    ledger.close();
  }
} else if (command === 'review' && id && version && status && note && !extra.length) {
  const ledger = new ResearchLedger(researchDatabase(state, 'research.sqlite3'));
  try {
    if (!ledger.review({ id, version: Number(version), status, note })) {
      console.error('记录不存在、版本已经变化，或状态相同。');
      process.exitCode = 1;
    } else {
      console.log(JSON.stringify({ id, status, version: Number(version) + 1 }));
    }
  } finally {
    ledger.close();
  }
} else {
  console.error('用法：research-lab.sh run、run-public <ISO 时间>、run-public-daily <首次时点 ISO 时间>、run-recovery-review <首次时点 ISO 时间>、watch、publish-sources 或 review <编号> <版本> <状态> <理由>');
  process.exitCode = 2;
}
