# Sign-in Holder

Let an AI coding agent get a website signed in on your PC without the agent ever handling your
password. You approve every sign-in on your phone, with Face ID.

**Status:** works today for one site (Apple: App Store Connect and developer.apple.com), on
Windows + Microsoft Edge + iPhone. Built for one person's setup and shared as-is. Read
[What is not a wall](#what-is-not-a-wall) before you trust it with anything.

<p>
  <img src="docs/screens/approve.jpg" alt="The approval page on the phone: site name, who asked, Approve with Face ID" width="260">
  <img src="docs/screens/save-login.jpg" alt="Saving a login on the phone" width="260">
</p>

## Why

An agent that works in your browser stops the moment a site signs you out. The usual fixes are
bad ones: paste the password into the chat, or leave it somewhere the agent can read. This is a
third way. The agent can only say "sign in to Apple" and hear back *done*, *denied* or *failed*.

## How it works

1. **You save the login once, on your phone.** The page locks it with a key only your phone can
   make (a passkey, after Face ID). The PC stores the locked copy and cannot open it.
2. **The agent asks.** With the site's sign-in page open in Edge, it runs
   `node cli.mjs request apple --session "what this is for"`.
3. **Your phone gets a push** with a link. The page names the site, the address it will fill at,
   and the label the asking session gave.
4. **You tap Approve with Face ID.** The phone unlocks the login and re-locks it for one use,
   with a key that only the sign-in frame in Edge holds. That sealed copy travels to the PC.
5. **The Edge add-on fills it once,** on the site's real sign-in address and nowhere else.

Approving and unlocking are the same act. There is no "approved" switch on the PC for a program
to flip: without your Face ID there is nothing to fill.

## What the agent can and cannot do

| It can | It cannot |
|---|---|
| Ask for a sign-in to a site you saved | Read, print, copy or export the login (no such command exists) |
| See *done / refused / failed / expired* and why | Approve for you |
| Read the log of asks and answers | Fill a look-alike page (the add-on only runs on the real address) |

What it can still do is get in the way: a program on the PC can deny or spoil a pending request.
That costs you a retry, never the login.

Other rules the holder enforces:

- **A wrong password is not retried.** After a refusal the add-on sees, or a re-ask within
  10 minutes of a fill, the site is stopped until you save the login again on the phone. A
  refusal the add-on cannot see is not caught, so check the page yourself if a sign-in looks odd.
- **Limits:** one open request per site, three an hour per site (counted in memory, so a
  restart of the holder resets it), ten minutes to answer.
- **A log line for every ask, approval, denial and result.** Never the secret.

## What is not a wall

Be clear-eyed about this. The agent runs as *you* on the PC, so some things are kept by rule and
by review, not by a lock:

1. **Hostile code.** A program running as you that deliberately rewrites the holder, the phone
   page or the add-on before a fill could send the login somewhere after your Face ID. So could
   one that reads Edge's page while the password is being typed, or starts its own copy of Edge
   under remote control. Ordinary commands cannot do any of this; purpose-written code can.
2. **Your other Apple devices.** A passkey syncs to every device on your Apple Account, and iOS
   lets the device passcode stand in for Face ID. If an agent can drive one of those devices and
   knows its passcode, it can approve. Turning on Stolen Device Protection ("Always") on the
   iPhone and keeping iCloud Passwords off devices an agent can reach closes most of this.
3. **Other programs on the same Tailscale name.** A passkey belongs to the host name, not the
   port, so another web app served from the same name could ask for the same key.
4. **After sign-in** the agent has a full signed-in session, exactly as if you had signed in.
5. **Windows DPAPI** wrapping of the stored blob only helps against a stolen disk.

No independent human security audit has been done. The design and the code went through several
adversarial AI review passes, and one of them found a real hole in the first build (any local
program could pose as the add-on). That is fixed and tested, and it is the reason this section
exists. Use at your own risk.

## Requirements

- Windows 10 or 11, Node.js 22 or later (tested on 26; no npm dependencies)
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
3. **Load the add-on.** In Edge open `edge://extensions`, turn on Developer mode, click
   "Load unpacked" and choose this repo's `extension` folder.
4. **Make your key and save the login.** Double-click `start-first-key.cmd`. It shows a 6-digit
   code in its window. In a second terminal run `node cli.mjs enroll apple`, open the link on
   the phone (it also arrives as a push), type the code, and follow the page. Leave the holder's
   window open: that window is the holder. After this first time, start it with `start.cmd`.
5. **Recommended:** tell Edge never to save passwords for the site's sign-in address, so the
   filled password does not end up in Edge's own store.

## Using it

Open the site's sign-in page in Edge, then:

```
node cli.mjs request apple --session "what this is for"
```

Exit code 0 means signed in. 2 = wrong usage, 3 = no answer in time, 4 = denied or the passkey
check failed, 5 = failed (the reason is printed), 6 = the holder is not running. Other commands: `sites`, `status <id>`, `log [n]`,
`enroll <site>` (opens a 15-minute window for saving a login again).

If you use an agent, point it at [`CLAUDE.md`](CLAUDE.md): it holds the rules an agent should
follow around this tool.

## Adding a site

A site is a reviewed code change, not a setting: an entry in `lib/sites.mjs` (the exact sign-in
origin and the pages allowed to embed it), the same origin in `extension/manifest.json`, and
the form's field names in `extension/fill.js`. Run `node scripts/sync-extension.mjs`, then the
tests. Keep the add-on's permission list to the sign-in address and the holder's own local
address (`http://127.0.0.1:47431`), nothing else.

## Tests

```
npm test
```

42 tests with a stand-in phone and a stand-in filler: the full trip, denial, forged and replayed
approvals, time limits, the lock after a refusal, a local program posing as Edge, the first-key
code, and a scan that hunts for the test password in every stored file and every reply.
`node holder.mjs --dev` plus `node scripts/dev-seed.mjs` shows the phone pages with made-up data.

More detail on the design and the threat list: [docs/DESIGN.md](docs/DESIGN.md).

## License

MIT. See [LICENSE](LICENSE).

Not affiliated with Apple, Microsoft, Tailscale or ntfy. Their names are used only to say what
this works with.
