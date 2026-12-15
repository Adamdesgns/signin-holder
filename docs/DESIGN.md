# Design and threat list

## The five rules it was built to keep

1. No agent session ever receives, reads, prints, types, copies or moves a password or a
   one-time code. A session may only ask "sign in to <site>" and hear done, refused or failed.
2. The owner approves every use in person, and the approval names the site. No "always allow".
3. A secret is only filled into the exact site it was saved for, judged by the real address.
4. Secrets are stored encrypted and never in a repo, a note, a log or a command line. The owner
   types each password directly into the holder's phone page, never into a chat.
5. Every request, approval and refusal is logged (site, time, who asked), without the secret.

## The parts

| Part | Where | Job |
|---|---|---|
| Holder | `holder.mjs`, `lib/` | Keeps the locked blob and the rules. Two doors. |
| Local door | `127.0.0.1:47431` | Sessions ask here. The Edge add-on talks here. |
| Phone door | `127.0.0.1:47432`, published by `tailscale serve` | Serves the phone page and takes its answers. |
| Phone page | `phone/` | Makes the passkey, locks and unlocks the login, on the phone. |
| Filler | `extension/` | MV3 add-on. Runs only in the site's sign-in frame. |

## The crypto, in order

- **Enrolment.** The phone creates a passkey (WebAuthn, P-256, user verification required) with
  the PRF extension. A second ceremony (`get`) proves the key signs and yields the PRF output for
  a random salt the holder chose. The page derives an AES-256-GCM key from it (HKDF-SHA-256, info
  bound to the site id) and encrypts `{username, password}` with the site id as associated data.
  Only the ciphertext leaves the phone. The holder wraps it once more with Windows DPAPI.
- **A request.** The session's ask puts the request in `opening`. Nothing is pushed yet.
- **The filler's one-time key.** The content script in the sign-in frame makes an ECDH P-256 key
  pair in memory (private half non-extractable) and offers the public half. Only now is the phone
  told. No page open means no push and a failed request after 45 seconds.
- **Approval.** The phone signs the request's single-use challenge. The holder checks type,
  challenge, exact origin, RP ID hash, user-presence and user-verification flags and the
  signature against the enrolled key, and only then returns the locked blob and the filler's
  public key. The phone decrypts, then seals the login to the filler's key (ephemeral ECDH,
  HKDF, AES-256-GCM; request id and site id as associated data).
- **The fill.** The sealed message is held in memory, handed to the filler once, opened inside
  the frame, typed into the form through the native value setter, and submitted.
- **Outcome.** The filler reports `submitted`, then only bad news (`refused`, `needs-code`,
  `unclear`). The filler watches the page for 30 seconds; the holder calls it done if no refusal
  arrives within 90 seconds of `submitted`. Success is never inferred from the page going away.

## Request states

`opening` → `waiting` → `unlocking` → `approved` → `filling` → `submitted` → `done`

Any step can end in `failed`, `refused` (denied, or a bad passkey proof) or `expired`.

## Threats and what answers them

| Threat | Answer |
|---|---|
| A session asks for the password | No route returns a readable login. The holder never has the plaintext, and the phone-locked blob is handed out only after a valid passkey answer. Tested by a scan of every file and reply. |
| A session approves for the owner | Approval is a passkey assertion with user verification, bound to one request's challenge. |
| Replay of an old approval or sealed fill | Challenges and unlock tokens are single-use; the sealed fill is bound to the request id and handed out once; the filler's key lives for one request. |
| A look-alike page | The add-on has host permission for the sign-in origin and the holder's local address (`http://127.0.0.1:47431`) only, checks `location.origin` and every ancestor origin, and the background worker checks the browser-reported sender origin. |
| A web page calls the local door | Exact `Host`, a custom header (forces a preflight no page can pass), JSON only, no `Origin` allowed on session routes, pinned extension origin on filler routes. |
| A local program poses as the filler | Every filler call that learns a request id or changes anything is traced to its process (IPv4 sockets): the whole TCP connection must match, exactly one socket on that port, and the executable must be Edge from its Program Files folder. |
| A local program enrols its own key first | The first key needs a 6-digit code shown only in the holder's console when started with `--first-key`; five wrong tries close it. A new key becomes the owner only when a save proves it. |
| Repeated wrong passwords lock the account | A fill counts as a try from the moment it is taken. A refusal the filler sees, or a re-ask within 10 minutes, stops the site until the owner saves the login again. A late refusal is still believed. A refusal the filler cannot see is not caught. |
| The form changed, or shows another account | Exact field ids only. The filler refuses to type next to a different account name, into a non-password box, or into a box that is hidden, faded or collapsed. |
| A local program gets in the way | It can: denying or spoiling a pending request, using up the first-key tries, or replacing an unopened save window. This costs a retry, never the login. |
| Push channel is public | A push carries the site name and a link that only opens on the tailnet. |
| Stolen disk | The blob needs the phone's passkey. DPAPI is a second, weaker layer. |

## Known limits

See "What is not a wall" in the README. In short: code written on purpose by a program running
as the owner, other devices that hold the same passkey, and other web apps on the same host name
are outside what this design can lock.

Things that are simply not built: any site but Apple, any browser but Edge, any OS but Windows,
Android phones, a startup service, and one-time codes (if the site asks for a code, the request
ends with "only the owner can enter it").
