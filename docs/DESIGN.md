# Design and threat list

## The five rules it was built to keep

1. No agent session ever receives, reads, prints, types, copies or moves a password or a
   one-time code. A session may only ask "sign in to <site>" and hear done, refused or failed.
2. The owner approves each day in person, with Face ID, naming the sites. It ends at midnight and they
   can stop it sooner. There is no approval that lasts longer. (Until 0.3.0 every single use was
   approved. With ten sessions at once the requests ran out before the owner saw them.)
3. A secret is only filled into the exact site it was saved for, judged by the real address.
4. Secrets are stored encrypted and never in a repo, a note, a log or a command line. The owner
   types each password directly into the holder's phone page, never into a chat.
5. Every request, approval and refusal is logged (site, time, who asked), without the secret.

## The parts

| Part | Where | Job |
|---|---|---|
| Holder | `holder.mjs`, `lib/` | Keeps the locked blob and the rules. Two doors. |
| Vaults | `lib/vault.mjs` | One child process per login approved for today. It opens and re-seals; the holder never does. |
| Local door | `127.0.0.1:47431` | Sessions ask here. The Edge add-on talks here. |
| Phone door | `127.0.0.1:47432`, published by `tailscale serve` | Serves the phone page and takes its answers. |
| Phone page | `phone/` | Makes the passkey, locks and unlocks the logins on the phone, approves the day, stops it. |
| Filler | `extension/` | MV3 add-on. Runs only in the site's sign-in frame. |

## The crypto, in order

- **Enrolment.** The phone creates a passkey (WebAuthn, P-256, user verification required) with
  the PRF extension. A second ceremony (`get`) proves the key signs and yields the PRF output for
  a random salt the holder chose. The page derives an AES-256-GCM key from it (HKDF-SHA-256, info
  bound to the site id) and encrypts `{username, password}` with the site id as associated data.
  Only the ciphertext leaves the phone. The holder wraps it once more with Windows DPAPI.
- **The approval for the day.** The phone page asks for a single-use question (`/api/day/begin`) and
  signs it with Face ID. One Face ID yields the keys of two logins (PRF `first` and `second`); for
  more, or on a phone that gives one at a time, the page asks again. The holder checks type,
  challenge, exact origin, RP ID hash, user-presence and user-verification flags and the signature
  against the enrolled key, and only then returns the locked blobs of the picked sites and, per
  site, the public half of an ECDH key made in a new vault process. The phone decrypts, then seals each
  login to its vault's key (ephemeral ECDH, HKDF, AES-256-GCM; approval id and site id as associated
  data). The vault checks that it opens. The approval runs until the midnight after the Face ID, not
  after the hand-over, and a Stop at any point in between wins.
- **Where the login is.** Only in its vault: a child process that listens to the holder and nobody
  else, keeps the sealed login and its key, opens it for each fill and seals it to the page's key. The
  holder itself handles sealed messages only. JavaScript cannot wipe a string, so readable copies do
  build up in the vault while the approval is on. That is why it is a process: at midnight on the PC's
  clock, on Stop, on a refusal, on a fill that did not end cleanly, when the login is saved again and
  when the holder ends, the process is killed and its memory is gone.
- **A request.** The session's ask puts the request in `opening`. A second session asking for the same
  site gets the same request.
- **The filler's one-time key.** The content script in the sign-in frame makes an ECDH P-256 key
  pair in memory (private half non-extractable) and offers the public half. If the site is approved
  for today, the vault seals the login to this key at once.
  If not, only now is the phone told, and the request waits up to two hours. No page open means no
  push and a failed request after 45 seconds. During the wait the page shows its key with every poll.
  If it has not been heard from for 90 seconds, another open sign-in page may offer a key instead.
- **The fill.** The sealed message is held in memory, handed to the filler once, opened inside
  the frame, typed into the form through the native value setter, and submitted.
- **The morning message.** At 05:30 (or `morning` in the config) the holder sends one push, if some
  saved site is not approved yet. Once a day, also across restarts; a holder started after noon does not.
- **Outcome.** The filler reports `submitted`, then only bad news (`refused`, `needs-code`,
  `needs-check` for a picture check or another screen in the way, `unclear`). The filler watches the page for 30 seconds; the holder calls it done if no refusal
  arrives within 90 seconds of `submitted`. Success is never inferred from the page going away.
  A fill that stops before signing in reports `no-form:<why>`, one word from a fixed list. Words
  from the page itself are never sent on. Nothing is typed or pressed later than 40 seconds after
  the take, in real time, because a background tab's timers can run a minute apart. A stop that is
  reported after the holder gave up still clears the "this was a try" mark for that one fill.

## Request states

`opening` → `waiting` (skipped in effect while the site is approved) → `approved` → `filling` → `submitted` → `done`

Any step can end in `failed`, `refused` (denied) or `expired`.

## Threats and what answers them

| Threat | Answer |
|---|---|
| A session asks for the password | No route returns a readable login. Outside an approval nothing on the PC can open what is stored. During one, the vault opens it only to seal it for the add-on. Tested by a scan of every file, reply and push. |
| A session approves for the owner | Only a passkey assertion with user verification starts the day, bound to one single-use question. |
| A session uses the day's approval for something else | It can only cause a fill on the real sign-in page. Each one is logged and sends a quiet push; the third in an hour asks the owner. What it does once signed in is not something this tool controls. |
| A session runs a script in the sign-in tab | Not prevented by this tool: it can read the box as it is filled. Forbidden in `CLAUDE.md`; see "What is not a wall". |
| Another program reads the vault's memory | Not prevented while the approval is on: see "What is not a wall". `--disable-sigusr1` stops the one-line way in (switching on Node's debugger from another process); a holder started without it restarts itself with it, and one started with a debugger open refuses to run. |
| Replay of an old approval or sealed fill | Questions and hand-over tokens are single-use; the sealed fill is bound to the request id and handed out once; the filler's key lives for one request. |
| One site's page answers for another site | The background worker names the site from the address Edge reports, the holder refuses a request id that belongs to another site, and the sealed fill is bound to the site id. |
| A page on the same address that is not the sign-in page | Sites whose address also serves account settings carry a `fillPath`; the manifest, the content script and the background worker all check it, and the content script checks again right before typing and before each press. |
| A look-alike page | The add-on has host permission for the sign-in origins and the holder's local address (`http://127.0.0.1:47431`) only, checks `location.origin` and every ancestor origin, and the background worker checks the browser-reported sender origin. |
| A web page calls the local door | Exact `Host`, a custom header (forces a preflight no page can pass), JSON only, no `Origin` allowed on session routes, pinned extension origin on filler routes. |
| A local program poses as the filler | Every filler call that learns a request id or changes anything is traced to its process (IPv4 sockets): the whole TCP connection must match, exactly one socket on that port, and the executable must be Edge from its Program Files folder. |
| A local program enrols its own key first | The first key needs a 6-digit code shown only in the holder's console when started with `--first-key`; five wrong tries close it. A new key becomes the owner only when a save proves it. |
| Repeated wrong passwords lock the account | A fill counts as a try from the moment it is taken, and no second one starts within 10 minutes. A refusal the filler sees ends the day's approval and stops the site until the owner saves the login again, also when it arrives late. Any other unclean ending hands the next sign-in back to the owner. At most two fills an hour go without the phone. A refusal the filler cannot see is not caught, so that is also the most wrong tries an hour it could make by itself. |
| The password is read back out of the page | The filler empties the box: straight after the press where the site has already copied it (Zoho), otherwise before any outcome is reported or when the 30-second watch ends (Apple). Until then it sits in the box as dots. |
| The form changed, or shows another account | Exact field ids only. The filler refuses to type next to a different account name, into a non-password box, or into a box that is hidden, faded or collapsed, or full size inside a collapsed wrapper. It stops if an error, a code screen or a picture check is already showing. |
| A local program gets in the way | It can: denying a pending request, pressing Stop, using up the first-key tries, or replacing an unopened save window. This costs a retry, never the login. |
| Push channel is public | A push carries the site name and a link that only opens on the tailnet. Anyone who knows the topic can see when a sign-in happened. |
| Stolen disk | The blob needs the phone's passkey. DPAPI is a second, weaker layer. |

## Known limits

See "What is not a wall" in the README. In short: code written on purpose by a program running
as the owner, other devices that hold the same passkey, and other web apps on the same host name
are outside what this design can lock.

Things that are simply not built: any site but Apple and Zoho, any browser but Edge, any OS but Windows,
Android phones, a startup service, and one-time codes (if the site asks for a code, the request
ends with "only the owner can enter it").
