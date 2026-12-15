// Tells the owner's phone a request is waiting. ntfy.sh topics are readable by anyone who knows the
// name, so a push carries a fixed title and a link that only works on the owner's tailnet. Never an
// agent's words. Off unless state/config.local.json names a topic (the owner's choice).
import { appendFileSync } from 'node:fs';

export function makePush({ topic, outbox }) {
  return async ({ title, url }) => {
    if (outbox) appendFileSync(outbox, JSON.stringify({ t: new Date().toISOString(), title, url }) + '\n');
    if (!topic) return;
    const res = await fetch('https://ntfy.sh/' + encodeURIComponent(topic), {
      method: 'POST', body: 'Open to approve or deny.',
      headers: { Title: title, Click: url, Tags: 'key', Priority: 'high' },
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) throw new Error('ntfy answered HTTP ' + res.status);
  };
}
