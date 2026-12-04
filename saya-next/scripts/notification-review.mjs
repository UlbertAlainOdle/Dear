import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { NotificationStore } from '../src/notifications.mjs';
import { ResearchLedger, researchDatabase } from '../src/research-ledger.mjs';

process.umask(0o077);
const state = join(process.env.SAYA_LAB_DIR, 'state');
const notifications = new NotificationStore(state, { profile: 'review' });
try {
  if (process.argv[2] === 'demo') {
    const ledger = new ResearchLedger(researchDatabase(state, 'research.sqlite3'), { readOnly: true });
    try {
      const finding = ledger.read().findings[0];
      const id = `demo:${randomUUID()}`;
      const path = finding ? `/research#${finding.id}` : '/research';
      notifications.enqueue({ id, title: 'Saya 桌面通知验收', path });
      console.log(JSON.stringify({ id, path }));
    } finally {
      ledger.close();
    }
  } else {
    console.log(JSON.stringify(notifications.status(), null, 2));
  }
} finally {
  notifications.close();
}
