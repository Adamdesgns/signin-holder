// Tells the owner's phone something: a request is waiting, or today's approval was used (quiet: it
// lands in the list without a sound). ntfy.sh topics are readable by anyone who knows the
// name, so a push carries fixed words and a link that only works on the owner's tailnet. Never an
// agent's words. Off unless state/config.local.json names a topic (the owner's choice).
import { appendFileSync } from 'node:fs';

export function makePush({ topic, outbox }) {
  return async ({ title, url, body = 'Open to approve or deny.', quiet = false }) => {
    if (outbox) appendFileSync(outbox, JSON.stringify({ t: new Date().toISOString(), title, url, body, quiet }) + '\n');
    if (!topic) return;
    const res = await fetch('https://ntfy.sh/' + encodeURIComponent(topic), {
      method: 'POST', body,
      headers: { Title: title, Click: url, Tags: 'key', Priority: quiet ? 'low' : 'high' },
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) throw new Error('ntfy answered HTTP ' + res.status);
  };
}
