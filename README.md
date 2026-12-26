# Sign-in Holder

Let an AI coding agent get a website signed in on your PC without the agent ever handling your
password. You approve the day once on your phone, with Face ID, and can stop it any time.

**Status:** Apple (App Store Connect and developer.apple.com) works today, on Windows + Microsoft
Edge + iPhone. Zoho (US accounts, accounts.zoho.com) is new: built and tested against a stand-in
of the real page, not yet used for a real sign-in. The approval for the day (0.3.0) is new too: used for one real Apple
sign-in so far. Built for one person's setup and shared as-is. Read
[What is not a wall](#what-is-not-a-wall) before you trust it with anything.

<p>
  <img src="docs/screens/today.jpg" alt="The morning page on the phone: pick the sites, Approve with Face ID" width="260">
  <img src="docs/screens/approve.jpg" alt="A sign-in request on the phone: site name, who asked, Approve for today" width="260">
  <img src="docs/screens/save-login.jpg" alt="Saving a login on the phone" width="260">
</p>

## Why

An agent that works in your browser stops the moment a site signs you out. The usual fixes are
bad ones: paste the password into the chat, or leave it somewhere the agent can read. This is a
third way. The agent can only say "sign in to Apple" and hear back *done*, *denied* or *failed*.

## How it works

1. **You save the login once, on your phone.** The page locks it with a key only your phone can
   make (a passkey, after Face ID). The PC stores the locked copy.
2. **Each morning your phone gets one message.** You pick the sites and use Face ID once. The phone
   unlocks those logins and hands them to the PC, sealed. Until midnight each one is kept in the memory
   of a small process of its own, never on disk.
3. **The agent asks.** With the site's sign-in page open in Edge, it runs
   `node cli.mjs request apple --session "what this is for"`.
4. **The Edge add-on fills it once,** on the site's real sign-in address and nowhere else, within
   seconds and without you. Your phone gets a quiet note each time.
5. **No approval yet today?** Then the first request goes to your phone and waits up to two hours.
   Approving it covers that site for the rest of the day.

The approval ends at midnight, when you press **Stop now** on the phone page, when the holder or the
PC restarts, and after a refused password. Only your Face ID can start it.

## What the agent can and cannot do

| It can | It cannot |
|---|---|
| Ask for a sign-in to a site you saved, and get it by itself while today's approval is on | Get the login from the holder (no command prints, copies or exports it). An agent that can run scripts in your Edge tab is a different matter: see [What is not a wall](#what-is-not-a-wall) |
| See *done / refused / failed / expired* and why | Approve for you |
| Read the log of asks and answers | Fill a look-alike page (the add-on only runs on the real address) |

What it can still do is get in the way: a program on the PC can deny a request or press Stop.
That costs you a retry, never the login.

Other rules the holder enforces:

- **A wrong password is not retried.** After any error the add-on sees on the page, today's approval
  for that site ends and the site is stopped until you save the login again on the phone. That can
  stop a login that was fine: a site's own outage message counts as a refusal. A refusal the add-on
  cannot see is not caught, so check the page yourself if a sign-in looks odd.
- **A sign-in that did not end cleanly** (a picture check, a page that never answered) also ends
  today's approval for that site. The next one needs you.
- **Several agents share one sign-in.** They get the same answer, and nobody can start a second fill
  within ten minutes of the last one.
- **The password does not stay in the page.** The add-on empties the box right after pressing the
  button where the site allows it (Zoho), otherwise as soon as the site answers, or after about
  30 seconds (Apple).
- **Limits:** one open request per site, two fills an hour per site without your phone, three an hour
  at all (counted in memory, so a restart of the holder resets it), two hours to answer.
- **A log line for every ask, approval, stop, denial and result.** Never the secret.

## What is not a wall

Be clear-eyed about this. The agent runs as *you* on the PC, so some things are kept by rule and
by review, not by a lock:

1. **An agent that can run scripts in your browser.** The login has to be typed into the site's page,
   and anything that can run JavaScript in that tab (a browser-control tool, another add-on) can read
   the box while it is there, also the instant it is filled. No lock in this tool can stop that, and
   while today's approval is on nobody is at the phone when it happens. `CLAUDE.md` forbids it, which
   is a rule and not a wall. Do not use this with an agent you would not trust to keep that rule.
2. **Hostile code, above all while today's approval is on.** From your Face ID until midnight the
   logins you picked are readable in the memory of the processes that hold them, so a program running
   as you can get them with nobody at the phone: by reading that memory, or by starting its own copy of
   Edge with this add-on in it. That takes someone writing it on purpose, but not much skill. Stop,
   midnight and a refusal end those processes, and the memory goes with them. Outside that time a
   program would have to change the holder, the phone page or the add-on and wait for your next Face
   ID. The quiet note on your phone is how you would notice a use you did not expect. Pick only the
   sites you need, and press Stop when you are done.
3. **Your other Apple devices.** A passkey syncs to every device on your Apple Account, and iOS
   lets the device passcode stand in for Face ID. If an agent can drive one of those devices and
   knows its passcode, it can approve. Turning on Stolen Device Protection ("Always") on the
   iPhone and keeping iCloud Passwords off devices an agent can reach closes most of this.
4. **Other programs on the same Tailscale name.** A passkey belongs to the host name, not the
   port, so another web app served from the same name could ask for the same key.
5. **After sign-in** the agent has a full signed-in session, exactly as if you had signed in.
6. **Windows DPAPI** wrapping of the stored blob only helps against a stolen disk. The holder writes
   no unlocked login to disk, but Windows itself can: the page file, and all of memory when
   the PC hibernates.

No independent human security audit has been done. The design and the code went through several
adversarial AI review passes, and one of them found a real hole in the first build (any local
program could pose as the add-on). That is fixed and tested, and it is the reason this section
exists. Use at your own risk.

## Requirements

- Windows 10 or 11, Node.js 22.14 or later (tested on 26; no npm dependencies)
- Microsoft Edge, installed in the normal Program Files folder
- An iPhone whose Safari supports the passkey PRF extension (iOS 18 or later)
- [Tailscale](https://tailscale.com) on the PC and the phone (the phone reaches the approval
  page over your private tailnet, with HTTPS from `tailscale serve`)
- Optional: the [ntfy](https://ntfy.sh) app on the phone, for the push

## Setup

1. **Give the phone a way in.** In the Tailscale admin console turn on MagicDNS and HTTPS
   certificates (the command below needs both). Then on the PC:

   ```
   tailscale serve --bg --https=8445 47432
   ```

2. **Tell the holder its address.** Make a folder named `state` in this repo, copy
   `config.example.json` into it as `config.local.json`, and put in your PC's tailnet name. Keep
   the `:8445` on the end. The `state/` folder is never committed. For pushes, set
   `push.topic` to an ntfy topic you are subscribed to. A push carries the site name and a link
   only, but ntfy.sh topics are readable by anyone who knows the name, so pick a long random one.
   `morning` is when the phone is asked for the day's approval (left out = 05:30, `null` = never).
3. **Load the add-on.** In Edge open `edge://extensions`, turn on Developer mode, click
   "Load unpacked" and choose this repo's `extension` folder.
4. **Make your key and save the login.** Double-click `start-first-key.cmd`. It shows a 6-digit
   code in its window. In a second terminal run `node cli.mjs enroll apple` (or `zoho`), open the link on
   the phone (it also arrives as a push), type the code, and follow the page. Leave the holder's
   window open: that window is the holder. After this first time, start it with `start.cmd`.
5. **Recommended:** tell Edge never to save passwords for the site's sign-in address, so the
   filled password does not end up in Edge's own store.

## Using it

Open the site's sign-in page in Edge, then:

```
node cli.mjs request apple --session "what this is for"
```

If today's approval is on, this takes seconds. If not, it can wait up to two hours for your phone, so
run it in the background. Open the sign-in page right before asking: a tab that has been in the
background for a while is slowed down or asleep.

Exit code 0 means the login was filled and submitted and no refusal was seen, or that another session
signed in a few minutes ago (reload the page). It is not proof of
being signed in, so look at the page. 2 = wrong usage, 3 = no answer in time, 4 = denied or the passkey
check failed, 5 = failed (the reason is printed), 6 = the holder is not running. Other commands: `sites`, `status <id>`, `log [n]`,
`enroll <site>` (opens a 15-minute window for saving a login again).

**After an update,** restart the holder, reload the add-on in `edge://extensions` and refresh the
sign-in tab, all three. A new holder does not answer an old add-on, and the request then ends with
"Edge was not on the sign-in page".

If you use an agent, point it at [`CLAUDE.md`](CLAUDE.md): it holds the rules an agent should
follow around this tool.

## Adding a site

A site is a reviewed code change, not a setting: an entry in `lib/sites.mjs` (the exact sign-in
origin and the pages allowed to embed it), the same origin in `extension/manifest.json`, and
the form's field names in `extension/fill.js`. If the address serves more than the sign-in page,
set `fillPath` and narrow the manifest match to that page. Check when the site reads the password
and when it switches its button on (`emptyAtOnce` and `waitButton` in that file). Run `node scripts/sync-extension.mjs`, then the
tests. Keep the add-on's permission list to the sign-in addresses and the holder's own local
address (`http://127.0.0.1:47431`), nothing else.

## Tests

```
npm test
```

102 tests with a stand-in phone and a stand-in filler: the full trip, the approval for the day and
everything that ends it, denial, forged and replayed approvals, time limits, ten sessions at once, the lock after a refusal, a local program posing as Edge, the first-key
code, the add-on's own page script against stand-in Apple and Zoho pages, and a scan that hunts for the test password in every stored file and every reply.
`node holder.mjs --dev` plus `node scripts/dev-seed.mjs` shows the phone pages with made-up data.

More detail on the design and the threat list: [docs/DESIGN.md](docs/DESIGN.md).

## License

MIT. See [LICENSE](LICENSE).

Not affiliated with Apple, Zoho, Microsoft, Tailscale or ntfy. Their names are used only to say what
this works with.
