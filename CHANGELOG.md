# Changelog

All notable changes to this project are documented here.
Format follows [Keep a Changelog](https://keepachangelog.com).

## [Unreleased]

## 5.0.0 – 2027-01-01

### Added
- **Reusable `.llmchat` archives.** Clicking a `.llmchat` file in Nextcloud Files now imports it as
  a normal editable chat in LLM Chat. The default profile is assigned, so the conversation can be
  continued immediately. Attachments are read from the sibling `.attachments/` folder when present.

### Changed
- **Breaking: Nextcloud archives are JSON, not Markdown.** Archiving writes a versioned `.llmchat`
  document instead of a `.md` file. It contains messages and attachment metadata, but no profile,
  system prompt, tool log or API key. The separate local “Download as Markdown” action is unchanged.
- The archive endpoint accepts `content` instead of the old `markdown` field.

### Upgrading
- Existing Markdown archives are left untouched and are not converted automatically. New archives
  use `.llmchat`; imported chats are independent local copies, not live-synchronized with the file.
  Original PDFs and extracted text are preserved; derived rendered PDF page scans are not duplicated.

## 4.3.0 – 2027-01-01

### Added
- **Direct browser connections for MCP servers.** Each server can now use the existing Nextcloud
  proxy or connect directly from the browser. Direct mode supports Streamable HTTP with JSON and
  SSE answers, sessions, no authentication or a bearer token, and localhost on the user's machine.
  The MCP server must allow the Nextcloud origin through CORS; OAuth remains proxy-only.

### Changed
- Bearer tokens are returned to the owning browser only for direct client connections, where they
  are required for the request. Proxy connections and OAuth tokens still never leave the server.
- Direct MCP origins are added to the page's `connect-src`; adding or changing one asks for a reload.

### Upgrading
- The migration adds `llm_mcp_servers.connection_mode` with default `server`, so existing MCP
  servers keep their current behavior. VM assets are unchanged from 4.2.2; no VM migration.

## 4.2.2 – 2026-12-24

### Fixed
- **No answer after many tool calls.** Once the tool budget was used up, the model got a last
  request without tools but was never told so. Many then asked for another tool or wrote only
  reasoning, and the answer stayed empty. The last request now says that no more tool calls are
  available, and a model that still returns nothing is asked once more. Tool calls requested
  after the budget are no longer executed.
- **A chat with an empty answer was broken on Mistral** ("Assistant message must have either
  content or tool_calls"). Empty answers are no longer sent to the model, so existing chats work
  again without editing them.
- An answer without text now says so, and whether the token limit was the reason.

## 4.2.1 – 2026-12-22

### Fixed
- **The VM worker failed to start** ("vm worker failed") on the cross-origin isolated page that
  4.2.0 introduced for two CPUs: a worker loaded from a URL needs its own COEP/CORP headers, which
  the web server does not send for static app files. The worker now starts from a blob URL and
  inherits the page's policy. The VM assets are unchanged from 4.2.0.

## 4.2.0 – 2026-12-22

### Added
- **Updated Linux VM image.** The new `llmchat.2` image includes `pip3`, `virtualenv` and `nano`;
  the smoke test also creates a virtual environment and checks pip inside it.
- **Selectable VM resources.** Choose 1 or 2 CPU cores and 512, 1024, 2048 or 4096 MiB RAM.
  Defaults remain 1 CPU and 512 MiB. Two CPUs require cross-origin isolation and fail explicitly
  instead of silently falling back to one CPU.
- **Compatible VM image updates.** Workspace and the existing root overlay are retained while old
  RAM snapshots are discarded. Safe mode or an unreconciled upper apk database stops the boot;
  kernel-only, root-overlay and disk-format migrations remain fail-closed.

### Changed
- MCP calls now follow the profile's **Ask before each tool call** setting, like current-position,
  VM and Nextcloud bridge calls, instead of always opening a separate approval dialog.
- RAM snapshots are disabled at 2048 MiB and above; idle stops after `sync()` and the next access
  boots fresh with files intact.

### Fixed
- The terminal's last line is no longer clipped: xterm's fit addon now accounts for the padding
  when calculating rows.

## 4.1.0 – 2026-12-22

### Added
- **Focus mode on small screens.** Below 1024 px the Nextcloud header is hidden and the chat
  uses the whole screen. The navigation has a **Back to Nextcloud** button instead. On by
  default, *Settings → General* switches it off.
- **Continue.** An answer that was cut off, by a lost connection or by the stop button, can be
  continued. The new text is appended to the same message. This runs without tools.
- **Current position as a tool.** Off by default, per profile. The browser asks for its own
  permission on top, and the call follows **Ask before each tool call**. The model gets
  coordinates and accuracy, no address.
- Phones and tablets keep the screen on while an answer is running, where the browser allows it.

- **Chat and terminal together.** The Linux VM has three views: chat only, both, terminal
  only. The divider starts in the middle and can be dragged with mouse, finger or arrow keys; a
  double-click brings back equal halves.

### Changed
- The Linux VM opens from a button in the composer, on every screen. The bar at the bottom that
  was always visible and the entry in the status bar are gone.
- On small screens the profile is picked from a menu that does not open the keyboard. Model and
  token count are in the chat menu.
- On small screens the open VM terminal uses the full height instead of a bottom sheet.
- On touch screens Enter always adds a line break, regardless of **Send with Enter**.
- The page shrinks with the on-screen keyboard instead of disappearing behind it.
- VM assets are unchanged from 4.0.3; no VM migration.

### Fixed
- The chat stays at the last message when its height changes, for example with the keyboard.
- A connection lost in the middle of an answer no longer deletes the text that had already
  arrived. Android cuts connections of apps in the background.
- An answer that cannot be stored in the browser stays visible instead of disappearing.
- The settings tabs are readable on narrow screens; they scroll instead of being cut to one letter.
- The navigation toggle no longer covers the VM status on small screens.
- The "stopped" label was white on light yellow.

## 4.0.3 – 2026-12-20

### Fixed
- The open VM terminal really fills the available height now: the open dock is a
  flex column, so the panel's `flex: 1` actually applies (4.0.2 only lifted the cap).
- VM source fetch falls back to the checksummed Alpine distfiles mirror when an
  upstream answers 200 with wrong bytes (git.kernel.org bot wall), not only on 404
  or network errors.

### Changed
- VM assets (SDK, kernel, image, notices, corresponding source) are unchanged from
  4.0.2 and reused byte for byte; no VM migration. `build-release.sh` supports this
  via `VM_ASSETS_FROM=DIR`.

## 4.0.2 – 2026-12-19

### Fixed
- The open VM terminal now also fills the available height. Its panel override has
  sufficient CSS specificity to beat the former 320px/45vh height cap.
- VM and Nextcloud bridge tool calls now follow the profile's ordinary
  **Ask before each tool call** setting instead of requiring a separate mandatory
  approval. MCP calls still always require approval.
- Removed the VM host/port allowlist. Networking remains off by default; an optional
  WISP server now owns destination policy. See `tools/vm/NETWORK.md` for the trust
  and deployment requirements.

## 4.0.1 – 2026-12-19

### Fixed
- The open Linux VM terminal now uses the full app content width and height instead of
  sharing a horizontal flex row with the chat. Closing the dock restores the chat view.

## 4.0.0 – 2026-12-19

### Added
- **Release 4: local Linux VM.** An optional unkernel-based Alpine VM provides a shared
  workspace for all VM-authorized chats of one Nextcloud user in one browser storage context,
  an interactive xterm.js terminal, lazy boot, OPFS persistence, tab ownership and local
  snapshots/resume. It is disabled by default and never synchronizes disks, processes or
  terminal state between devices.
- **Mandatory-approval VM tools.** `vm_exec` and `vm_bash` execute in the shared guest;
  `vm_import_file` and `vm_export_file` copy exactly one approved file between Nextcloud and
  `/workspace`, with path, size, symlink and ETag checks. Existing profiles receive no new
  permissions automatically.
- **Fail-closed networking and lifecycle.** Networking is off by default. An optional WISP
  allowlist permits only exact TCP host/port pairs on 80/443. Settings validation, generation
  checks, controlled restarts, sensitive-data deletion and 2048-MiB snapshot limitations are
  exposed in the VM dock and settings tab.
- **Reproducible VM release assets.** `tools/vm/` pins the SDK/kernel sync-fix commit, Alpine
  packages, custom image, helpers, hashes, notices and corresponding source. Release builds
  verify the actual tarball, generated SDK modules, kernel/image assets and licenses.

### Security
- VM and bridge calls always require approval, including when ordinary tool approval is off.
  The approved normalized request is bound to a one-shot call; permissions, ownership,
  generation and Nextcloud ETags are checked again before execution. Workers and guests receive
  no Nextcloud credentials, connection objects or API keys.

## 3.2.1 – 2026-12-18

### Fixed
- **Mistral 5 reasoning output.** Streaming and non-streaming responses now split Mistral's
  `thinking` and `text` content chunks correctly. Reasoning appears in the collapsible reasoning
  block instead of filling answers with repeated `[object Object]` strings.

## 3.2.0 – 2026-12-18

### Added
- **Direct attachments.** Up to five images, PDFs and text/code files per message can be picked,
  pasted or dropped into the composer. They are prepared immediately, shown as removable chips and
  stored as Blobs in IndexedDB; only the browser → LLM request carries their bytes. JPEG/WebP images
  are always re-encoded to strip EXIF/GPS metadata. Image pixels are sent for the last two user turns,
  while text and extracted PDF text remain in the history.
- **Attachment archives.** Archiving a chat with attachments uses multipart upload and writes the
  Markdown file beside a `<slug>.attachments/` folder in Nextcloud. Images, PDFs and text files keep
  their relative links; uploads are validated and incomplete archives are rolled back.

### Fixed
- Chat operations keep their captured chat, profile, connection and history during IndexedDB writes;
  chat transitions and manual stops cannot start a competing completion. Deleting an unrelated chat
  no longer cancels the active load, and late title/archive writes cannot resurrect deleted chats.
- Hybrid PDFs retain text and scan pages, with explicit truncation and missing-page notices. Direct
  uploads and archive storage share the same 10 MiB per-file limit.
- IndexedDB upgrades recover from blocked/version-change connections, and mixed text/file paste and
  drop input no longer swallows ordinary text.

## 3.1.0 – 2026-11-16

### Changed
- **Composer is one input box now**, the way the big chat UIs do it: a rounded field with the
  textarea on top and a toolbar underneath — attachment button, profile switcher as a chip and
  the round send/stop button all inside the box. The row below carries only metadata (model,
  context tokens, cost hint). On narrow screens the box tightens up, the icon buttons grow to
  40px touch targets and the keyboard hint is hidden.
- **Enter adds a line break, Shift+Enter sends** — the previous default (Enter sends) is now a
  setting: **Settings → General → "Send with Enter"**. The hint next to the status bar and the
  send button's tooltip follow the setting. Existing users who want the old behaviour flip the
  switch once.

## 3.0.1 – 2026-10-28

### Fixed
- **Recap and compact against strict backends.** The `reasoning: { enabled: false }` field is now
  sent to OpenRouter only. Mistral (directly or behind LiteLLM) rejects the unknown field with
  HTTP 422 `extra_forbidden`, which made every memory update fail with "Memory not updated".
  `reasoning_effort: "none"` still goes to every backend.

## 3.0.0 – 2026-10-28

### Added
- **Memory.** A memory is one Markdown file in your own Files — `LLM Memory/<name>.md` unless you
  point it elsewhere, an existing file included. It is managed under the new **Settings → Memory**
  tab, and each profile picks one in a new **Memory** dropdown. The first option, and the default,
  is **None (incognito)**: exactly the behaviour before 3.0, nothing read, nothing written. An
  imported profile is incognito too, a duplicated one keeps the memory of its original.

  The file is read once per chat, when the first message goes out, and goes at the very end of
  the system prompt — after your own instructions, the skill catalogue and the MCP instructions,
  because it is context about you and not a rule. Read once and not per turn, so the system prompt
  stays stable for the whole chat and prompt caching keeps working. A file over its size limit is
  cut at the last full line and the chat header says so. Switching to a profile with a different
  memory mid-chat reads that one.

  The path can point into a folder shared with you. That works, and it means everyone who can
  edit the file writes into your system prompt — fine for a team memory you trust.

  Facts are lines starting with `- `. Everything else — headings like `## work` and `## private`,
  free text, blank lines — is yours and is left exactly where you put it.
- **Recap.** After each finished answer, a small second call decides whether the exchange said
  something durable about you and answers with operations only: `ADD`, `UPD`, `DEL` or `NOOP`,
  at most five. They are applied by text match, never by line number, and an `UPD` or `DEL` that
  does not match exactly one line is dropped rather than guessed. A duplicate `ADD` is skipped.
  The answer shows "Remembering…" while this runs and afterwards a collapsible
  "Remembered: +2 ~1 −0" with the operations, an **Undo** for as long as that was the last change
  of the session — taking back the recap *and* an automatic compact it triggered, everything the
  log lists — and a link to the file. Older versions are in the file's Nextcloud versions.

  The recap sees your message and the final answer, as text. **No tool results and no
  reasoning** — that is the injection guard: whatever a fetched page, a file or an MCP server
  said never reaches the model that writes your memory. It is also told to store only what *you*
  said or confirmed. A cut-off answer (`finish_reason: length`) is thrown away whole, and so is
  prose instead of operations. The delimiter tags of the prompt (`<memory>`, `<exchange>`) are
  stripped from everything placed inside them, so an answer quoting a page cannot close a block
  early. Recap can use a different, cheaper profile than the chat, and can
  be switched off per memory, which leaves a file you maintain by hand. The memory file goes to
  that model's endpoint on every recap, and to the chat model at the start of every chat — like a
  prompt, except cumulative and long-lived.

  Recap's output budget is derived from its own limits (five updates of two 300-character lines
  each), so a long legitimate recap is not cut off and then discarded. Recap and compact send no
  `temperature` of their own — the profile's, or none, since several backends reject the field for
  fixed-temperature models. What they cost in tokens is stored with the answer and shown in the
  expanded memory line. If neither has a working
  connection, the recap fails visibly — it does not borrow the default profile, which may be a
  different model at a different provider.

  Writes go from the browser over WebDAV with `If-Match` — there is no unguarded write. A file
  changed in the meantime (Text editor, another tab, the desktop client) answers 412, and recap
  re-applies the same operations to the new content once, without asking the model again. A
  deleted file is recreated with `If-None-Match: *`.
- **`/remember …` and `/forget …`** at the start of a message skip the chat model entirely and go
  straight to the memory, with an explicit instruction. They show up as a memory note in the chat
  and never reach the model.
- **Compact.** Over a threshold (80 % of the limit by default) a memory can be rewritten shorter:
  duplicates merged, superseded facts dropped, structure kept. Automatic if the memory says so,
  otherwise the chat asks with a banner; there is also a button per memory in the settings. The
  result is refused if the model ran out of tokens, returned nothing, did not get shorter, or
  lost more than 80 % — a compact that eats the file is worse than a file that is too long.
- The chat header shows a brain for a chat with memory (size and limit on hover) and a mask for an
  incognito one.

### Changed
- The server now writes to your Files in one more place: it creates a memory file, empty, when a
  memory is saved and the file does not exist yet. That is the only time PHP touches it; reading
  and writing is the browser's job, through Nextcloud's own WebDAV, with your session. The app's
  server code still never handles a prompt, an answer or the content of a memory.
- `streamCompletion()` returns `finishReason`.

### Fixed
- `web_fetch` no longer returns a `final_url` that was always just the requested url. Redirects
  are followed, but the HTTP client does not say where they ended, so the field claimed something
  nobody knew.

### Upgrading
- New table `llm_memory_profiles` and a new column `llm_profiles.memory_profile_id`. The migration
  runs on `occ app:disable llmchat && occ app:enable llmchat` or `occ upgrade`.

## 2.9.0 – 2026-10-28

### Added
- **Delete all chats**, under a new **Settings → General → Danger zone** section, with the flame
  duck.ai users know. A confirm dialog names how many chats are about to go, then every chat and
  message in this browser is deleted in a single IndexedDB transaction. What it does not touch:
  the archive — chats that were archived stay as files in your Nextcloud — and the model list
  cache, which belongs to the connections, not the chats. The hint on the button says both,
  because the local history being per device is the whole reason the archive exists.

  Placed in the settings rather than in the sidebar next to the chat list: the app deliberately
  keeps the navigation to a single settings door (issue #2), and a button that wipes the history
  of a whole browser does not belong one stray click away from the list it acts on. A running
  answer is stopped first and leaves nothing behind.

### Fixed
- **Aborting an answer could continue the tool loop.** `abort()` nulls the abort controller, but
  the agent loop and its abort checks kept reading it afterwards — the optional-chained checks
  never matched anything, and the unchecked ones crashed with a TypeError that ended up as an
  error banner. The loop now holds on to the signal of the answer it belongs to: a signal stays
  aborted after its controller is gone, so the checks fire, and an answer aborted mid-tool-call
  ends cleanly instead of resuming or crashing. A new answer sent right after a stop is no longer
  disarmed by the old one finishing. Visible everywhere the stop button and the delete-all flame
  meet a running answer; the flame just made it easy to hit.
- **A title could land on the wrong chat.** Titles are generated a second or two after the answer,
  and the write used to go through whichever chat was active by then — switch to another chat in
  that window and it walked away with the title. The write now goes to the chat that was answered,
  without touching its place in the list, and a chat deleted, wiped or renamed by hand while its
  title was being generated gets none at all.

### Changed
- **Nextcloud 36** is now within the supported range. Nothing was changed in the app for it —
  the supported range in the manifest now reads 34–36.

## 2.8.0 – 2026-09-28

### Changed
- **Archived chats read like a conversation.** Your messages stand as plain text, the model's
  answers are quoted twice (`> > …`), and every change of speaker — in either direction — gets a
  `---`. In Nextcloud Text that is a double bar down the side of every answer: a single one reads
  as a faint citation and gets lost next to the answer's own headings and lists, two are
  unmistakable. It replaces a `## user` / `## assistant` heading above every turn, which buried the
  answers' own headings in a flat list of equal-looking sections. Headings, lists and code blocks
  keep working inside the quote, and every line is quoted, blank ones included, so an answer with
  paragraphs stays one quote instead of falling out of it at the first break. Two messages of the
  same speaker in a row, such as a question sent again after a failed answer, stay on one side of
  the rule.
- **No front matter any more**, and no profile, model or system prompt. Nextcloud Text renders the
  YAML block as a grey box of configuration above the first question, which is not what an
  archived chat is opened for; title and date are in the file name and the year folder anyway.
  The archive endpoint no longer reads the dropped fields, and an older frontend that still sends
  them is not rejected.

## 2.7.0 – 2026-09-28

### Added
- **External MCP servers** (issue #11), under a new **Settings → MCP servers** tab and a new `mcp`
  tool per profile. For services that already speak the Model Context Protocol — GitLab, a maps
  server — so each one does not have to be rebuilt as a native tool. Nextcloud itself stays with
  `nc_read`; batteries included means not needing an MCP server for your own files.

  Streamable HTTP only, since stdio does not exist in a browser and the old SSE transport is
  deprecated. Tools only: `initialize`, `tools/list` and `tools/call`, text results; resources,
  prompts, sampling and elicitation are out of scope, and the proxy refuses them. What a server
  says in its `instructions` goes into the system prompt, labelled as that server's, because that
  is where servers put the caveats a tool description has no room for.

  The one feature in this app where the browser does *not* talk to the service itself: MCP
  servers, their `.well-known` documents and their token endpoints send no CORS headers, so every
  message goes through `POST /api/v1/mcp/{id}/rpc`. Given that, the tokens never leave the server
  either — encrypted with `ICrypto`, never serialised, only `has_token` and an `auth_state` for the
  badge. That is a deliberate departure from the LLM keys, which have to reach the browser because
  the LLM request is made there. The message travels through the proxy as the JSON string the
  browser built, not re-encoded from a PHP array: that would turn every `{}` in the tool arguments
  into `[]`, and a strict server rightly refuses an array where its schema says object.

  Authentication is none, a static bearer token (a GitLab PAT, say), or OAuth 2.1 the way the MCP
  spec describes it: 401 → `WWW-Authenticate` → protected resource metadata (RFC 9728) →
  authorization server metadata (RFC 8414) → dynamic client registration (RFC 7591) → PKCE with
  S256 and the resource indicator (RFC 8707). Checked against the discovery documents of GitLab
  and Linear. A server without dynamic registration takes a manually registered client id, and the
  settings show the redirect URI to register. Access tokens are refreshed shortly before they run
  out and once more on a 401; with refresh-token rotation, two requests racing into the same
  refresh no longer cost the sign-in, because the loser re-reads what the winner stored.

  The sign-in popup reports back over a `BroadcastChannel` rather than `window.opener`, and the
  opener link is cut before the popup leaves for the provider — a hostile authorization page cannot
  reach back into the tab it came from. The callback itself is guarded by a single-use `state`
  bound to the signed-in user's server, and an `iss` that names a different authorization server
  is refused as a mix-up.

  Every MCP call asks for approval, even with approval switched off in the profile: an external
  server is somebody else's code with somebody else's side effects. The dialog names the server
  and its URL, since the function name is `mcp_{slug}_{tool}` and a slug is not something to trust.
  A server that is down, slow or signed out costs its own tools for that turn and nothing else; the
  tool log says why. One that asks for a sign-in in the middle of an answer is dropped for the rest
  of it instead of being retried by the model, and the user gets a note pointing at the settings.

### Changed
- The SSRF pre-check of `web_fetch` moved into `OutboundUrlGuard`, shared with the MCP proxy, so
  the two cannot drift apart on where the server refuses to go. The proxy skips only the
  standard-ports rule: the user picked the URL, not a model, and `:8000` is simply where MCP
  servers tend to run.

## 2.6.0 – 2026-09-07

### Added
- **Skills** (issue #17), off by default. A skill is a Markdown file with YAML front matter, living
  in a `Skills` folder next to the archived chats — the user writes down how a particular kind of
  question should be answered, and the model follows it instead of improvising. Switching the
  setting on creates the folder together with an example skill for weather forecasts, which is the
  case that shows why this exists: asked for a forecast without it, a model runs a web search and
  summarises whatever a content farm published this morning; with it, the answer comes from one
  request to `wttr.in`'s JSON API, laid out as a horizontal table because weather reads as a
  progression and one row per hour makes the reader scan vertically for a trend that runs sideways.
  Wind comes with a direction arrow — `↑ 12` — pointing where the air is heading, so a northerly
  is `↓`. Same convention as wttr.in's own terminal output, and it reads like an arrow on a map.
  Note the half-turn it implies: `winddir16Point` names the direction the wind blows *from*, which
  is the opposite of the arrow, so the skill carries a lookup table rather than asking the model to
  flip a compass point in its head every time. Switching the setting off deletes nothing — the
  files are the user's, and a toggle is not consent to remove something they spent an evening
  writing.

  Two halves, deliberately. Only the front matter — name and description, one line per skill — goes
  into the system prompt, so the model knows what exists; the body is fetched by `skill_read` when
  it decides a skill applies. Loading every body into every request would work for three skills and
  quietly cost a few thousand tokens per message at thirty. A skill without a description is not
  offered at all rather than listed by name, because the description is the thing the model chooses
  on.

  A skill may declare `allowed-domains`, and `skill_fetch` will reach exactly those hosts, over
  https, straight from the browser — the same architecture as web search, and for the same reason:
  a weather question should not leave a line in the server's access log naming the town. Those
  hosts go into the page's CSP, which is what makes the request possible at all and means a newly
  added skill needs a reload before its host can be reached, as with connections. Subdomains do not
  inherit and wildcards are rejected: `wttr.in` does not grant `evil.wttr.in`. Neither tool asks
  for approval — writing `allowed-domains` in a file you own *is* the approval, given once instead
  of on every weather question, and that is a far narrower thing than `web_fetch`, which takes any
  URL a model can invent and therefore always asks.

  It also sidesteps a limit that would have made the example skill quietly wrong: `wttr.in`'s
  three-day JSON is about 27 000 characters once whitespace is normalised, and `web_fetch` caps
  text at 24 000. Routed through the server, the third day would simply have been missing, with
  nothing in the answer to say so.
- **"LLM Chat" in the Files app menu** (issue #20). The entry opens a new chat in a new tab with
  the file's path already quoted in the prompt, ready for a question to be typed after it — the
  same treatment the composer's own file picker gives a path, since it has to survive being read
  back by a model and turned into a tool argument. It does not send anything: a path without a
  question is not a request, and guessing "summarise this" would be wrong about half the time.
  Shown for folders as well as files, because the path only goes into the prompt and a folder is a
  perfectly good argument for `nc_list_files`. It ships as its own 1 kB bundle rather than being
  folded into the app's: this code loads on every page of the Files app, and the main bundle is a
  chat client that brings Vue, pinia and pdf.js with it.

### Changed
- `quotePath` moved out of the composer into `services/paths.js`, since the Files action needs
  exactly the same quoting and a second copy would drift from the first.
- The reload notice no longer claims a connection changed. It fires for a connection, for the
  SearXNG URL and now for a skill's `allowed-domains` alike, so saying "a connection was added"
  after switching skills on was simply untrue. The remedy is identical in every case, so the
  message names the remedy and not a cause it cannot know.

### Fixed
- `package-lock.json` said `2.4.0` — it was missed in the 2.5.0 release and is now regenerated
  along with the version bump. It also gains `@nextcloud/files`, which the Files action imports
  directly; it was previously only present transitively via `@nextcloud/dialogs`, so `npm ci`
  happened to work while the lock file did not actually guarantee it.
- Listing the skills checks each file's size before reading it. The size check existed only on the
  read path, so a large file that happened to sit in the skills folder was pulled into memory in
  full on **every page load** just to have its front matter looked at — the listing runs while the
  page is being rendered. Oversized files are now skipped on both paths rather than refused on one
  of them, so the catalogue and a later read cannot disagree about which file answers for an id.
- Two files whose names differ only in case no longer produce two entries for one skill. Ids are
  compared case-insensitively, so `Weather.md` and `weather.md` are the same skill to the model
  while `skill_read` answers with whichever the directory listing yields first; offering both was
  offering a coin flip.
- `skill_fetch` rejects a URL with an explicit port instead of letting it fail as a network error.
  The CSP entry is `https://host`, which covers the default port and nothing else, so
  `https://example.com:8443/…` passed the host check and was then blocked by the browser — and
  reported as the generic "reload the page, or the host does not send CORS headers", which is
  neither the cause nor a hint at the fix.
- Switching skills on now switches back off when the folder cannot be created. The setting and the
  provisioning are two calls, and if the second failed the switch stayed on next to an empty list
  with nothing saying why.
- The front matter terminator has to be a line of its own. Scanning for `\n---` also stopped at
  `----` or `--- something` and left the remainder of that line at the top of the body. Extra
  dashes and trailing whitespace are tolerated, since an editor produces those by accident.
- A `?path=` longer than the 4000-character cap is truncated before being quoted rather than after,
  which used to cut off the closing quote and leave the path running into whatever was typed next.

### Removed
- `SkillService::domains()`, which had no callers: `PageController` derives the CSP hosts from the
  same listing it puts into the initial state, deliberately, so the method was a second
  implementation waiting to disagree with the first.

## 2.5.0 – 2026-09-07

### Added
- The settings modal has a footer with the installed version and a link to the repository
  (issue #19). The version is read from the app manager rather than compiled into the bundle: a
  constant next to `info.xml` is a second place to forget on release day, and it would report what
  the assets were built from instead of what is actually installed — which is exactly the wrong
  number on a report from someone who deployed by rsync. It sits below the tab strip rather than
  inside the general tab, because it identifies the app and not the chat settings, and a report
  written while looking at the connections tab needs it just as much.

### Changed
- Nextcloud 35 is supported (issue #21): `max-version` moves to 35 while 34 stays in. Nothing in
  the app had to change for it — every OCP interface it touches still exists, `IUserConfig` is the
  current API rather than the `IConfig` methods deprecated in 33, and no removal in 35 affects it.
- **PHP 8.3 is now the minimum, up from 8.2.** Nextcloud 35 requires it regardless, so keeping 8.2
  in the manifest would promise something half the supported range cannot deliver. Running 34 on
  8.3 is an ordinary combination, so this drops no installation that could otherwise have had 2.5.0
  — the app store resolves `<php min-version>` against the server, not against Nextcloud's own
  floor.
- The `@NoAdminRequired` and `@NoCSRFRequired` docblock annotations are gone; the matching `#[…]`
  attributes were already there and are what actually grants access since Nextcloud 27. Keeping
  both meant every request logged a deprecation notice on the annotation path — harmless, and
  noise in the debug log for no benefit, since the attributes short-circuit the check before the
  annotation is ever read.
- The `<screenshot>` URLs in `info.xml` point at `latest` instead of `main`, following the rename
  of this repository's default branch. The old URLs 404, which the store does not report — it just
  renders empty tiles in the gallery.

## 2.4.0 – 2026-09-04

### Added
- New tool **"Ask you a question"** (issue #15), off by default. A model that is genuinely unsure
  what was meant can now ask instead of guessing, and gets the answer back as a tool result rather
  than having to end its turn on a question the user then has to answer as a new message. Up to
  five questions in one call — asking again after the first round is answered is far more annoying
  than one longer form, so the cap is on the call, not on the dialog. Questions can carry options,
  which the user can pick from or ignore in favour of typing; a free text field is always there,
  because the model guessed the choices and being forced into the closest wrong one is worse than
  typing — where the options are checkboxes the typed answer is added to what was ticked rather
  than replacing it, since "all that apply" and "one of these" promise different things. Answering
  only some of them is allowed: a model asking five questions has usually asked one too many.
  Dismissing the dialog tells the model so in as many words, with an instruction not to ask again
  but to name the assumption it went with instead. Two such calls per answer, counted across the
  whole agent loop rather than per round — the five-question cap sits in the tool definition, so
  without this a seven-round budget would allow asking in every one of them. Counted only when a
  dialog actually opens, so a malformed call the model can still fix does not cost it an attempt,
  and a call that finds the budget spent is told exactly that instead of being reported as a
  dismissal nobody performed.
- The composer has a file picker (issue #16). The file tools address paths relative to the home,
  and typing one by hand is tedious enough that people instead describe the file and hope the model
  finds it — which costs a search, a listing, and often the wrong file. Picked paths are inserted
  as plain quoted strings rather than markdown links or attachment chips: that is exactly what
  `nc_read_text`, `nc_read_pdf` and `nc_read_image` take as their `path` argument, so nothing has
  to be translated back. Multi-select and directories are allowed, the picker reopens where the
  last pick happened, and the button only appears for profiles that have the Nextcloud tools —
  a path in the prompt is noise to a profile that cannot open it. Nextcloud permits `"` in
  filenames, so the quote character steps aside instead of being escaped — single quotes, or a
  markdown code fence when the name contains both kinds. Backslash-escaping would fix the parse
  and create a worse bug: the model would have to strip the escapes again before calling a tool,
  and one that does not asks the file service for a file that does not exist under that name.

### Fixed
- `nc_read_image` scales images down before they go out (issue #14). Until now whatever sat in
  Nextcloud went to the model untouched, so an 8 MB phone photo became ~10.7 MB of base64 in the
  request body — the PDF path, which has to *render* an image first, was the thriftier of the two.
  Tokens were never the issue: Anthropic and OpenAI resize server-side anyway and bill for what
  comes out of that. What was the issue is that Anthropic refuses anything over 5 MB per image
  with an HTTP 400 that arrives *after* the tool ran and the user approved it, taking the whole
  turn with it. Images now go through the same treatment as a rendered PDF page — 1568 px on the
  longer edge, JPEG q0.85 — with EXIF orientation applied while decoding, since a portrait photo
  otherwise reaches the model lying on its side, and transparency flattened onto white, since JPEG
  has no alpha and undefined pixels come out black.
- An image that is already small in both senses — at most 1568 px and under 1 MB — is passed
  through untouched: a re-encode would only make it blurrier. Same for SVG, which is markup a
  canvas cannot be pointed at, and for a flat graphic that happens to encode *larger* as JPEG than
  it was as PNG. Every one of those paths goes through the same size check and refuses with a
  message the model can relay, rather than handing back an oversized original — a passthrough that
  skips the ceiling is the exact HTTP 400 this change exists to prevent.
- Animated images are resized like everything else rather than passed through to preserve the
  animation. No provider looks at more than one frame — OpenAI documents GIF support as
  non-animated, Anthropic takes a single frame — so the remaining frames are bytes paid for and
  never read, and an 8 MB animation refused for being over the limit is strictly worse than its
  first frame at 200 KB. Small ones keep their animation anyway by falling into the size
  passthrough, where it costs nothing either way.

## 2.2.2 – 2026-09-04

### Changed
- `nc_read_pdf` flags an extraction that came out suspiciously thin. A timetable has a text layer,
  so nothing failed — it yields a few hundred words in reading order, which looks like a
  successful call and reads like nonsense, and the model has no way to tell. Under 600 characters
  per page the result now carries a note saying the words survived but the rows and columns did
  not, and that layout cannot be inferred from the order. Measured over the pages that produced
  text rather than the whole document, so a single cover page in front of thirty blank ones does
  not count as sparse, and skipped when the character cap was hit, where a low average only
  reports the cap.
- With vision enabled, `nc_read_pdf` describes itself as being for letters, contracts and
  articles, and points at `nc_read_pdf_page` for anything where position on the page carries
  meaning. Without vision the description stays as it was, minus its reference to
  `nc_read_pdf_page` — that function is not offered to such a profile, and naming it only sends
  the model somewhere it cannot go.

## 2.2.1 – 2026-09-04

### Changed
- `nc_read_pdf_page` renders at 1568 px on the page's *longer* edge instead of 1024 px on its
  width, and hands over a JPEG rather than a PNG. Scaling by width left a landscape page — a
  timetable, a spreadsheet export — at roughly two thirds of the resolution on the edge where
  the small print sits, which is exactly the kind of document that gets rendered instead of read.
  JPEG because the encode runs on the main thread, where deflating close to two megapixels is the
  most expensive step by far: it encodes several times faster and comes out around a tenth of the
  size, which counts twice over since base64 adds a third on the way out. On rasterised text q0.85
  is indistinguishable to a vision model, and the resolution bought with it is worth far more.
- `nc_read_pdf` also returns what the annotations carry. `getTextContent()` only sees the content
  stream, so a filled-in form or a commented page came back empty or half — for an AcroForm that
  is the difference between nothing and everything. Values already present in the text layer are
  dropped rather than handed over twice.

### Fixed
- A PDF without a text layer told the model to fall back to `nc_read_pdf_page` even when the
  profile had no vision, where that function is not offered at all — so the only exit from the
  dead end was another dead end. Without vision the note now names the actual remedy: the
  per-profile "Model can see images" switch.
- File reads are capped by size, not just by characters. The character cap only ever applied after
  the download, so `nc_read_text` or `nc_read_pdf` pointed at an 800 MB scan had the browser fetch
  all of it and pdf.js parse it before a single character was truncated. `Content-Length` rejects
  the read before the transfer starts and a running total rejects it during, since that header is
  absent on a chunked response and is the server's claim rather than a measurement.
- Path traversal is refused instead of rewritten. Dropping `.` and `..` turned
  `Documents/../secret.txt` into `Documents/secret.txt` — a different file than the one asked for,
  handed over without a word.

## 2.2.0 – 2026-09-04

### Added
- `nc_read` reaches the file service, not just Collectives: `nc_list_files` browses a directory,
  `nc_read_text` reads markdown, plain text, csv, html or a log, and `nc_read_pdf` extracts a
  PDF's text layer. Paths are relative to the user's home, which is what the Files app shows and
  what a search hit hands back, so the model can go from finding a file to reading it without
  translating anything. No new checkbox and no new approval rule — they live under the existing
  `nc_read` id and inherit its confirmation prompt. Reads are capped at 50 MB, a text read at
  what its character cap could possibly need, and an image read at the image limit — the
  character caps only apply after the download, so without a byte ceiling a model pointing at an
  800 MB scan would have the browser fetch all of it first. `Content-Length` fails the read
  before the transfer starts, a running total during it, since that header is absent on a
  chunked response and is the server's claim rather than a measurement.
- A path containing `.` or `..` segments is refused rather than silently stripped: rewriting
  `Documents/../secret.txt` to `Documents/secret.txt` would hand the model a different file than
  it asked for without a word about it, and a confidently wrong answer is worse than an error.
  Escaping the home was never the risk — DAV resolves the path itself and stops at the user root.
- New per-profile flag **"Model can see images"**, off by default. With it on, `nc_read` also
  offers `nc_read_image` and `nc_read_pdf_page` (one page rendered as a PNG). Both are hidden
  entirely without the flag: handing base64 to a text-only model fills its context with data it
  cannot read, at full token price. Deliberately not inferred from the model name — that list
  changes weekly and a wrong guess fails in both directions. One image per answer and 10 MB per
  file, both hard; the image rides in a multimodal message and stays ephemeral like every other
  tool round.
- PDF handling uses `pdfjs-dist` in the browser, loaded lazily. Not the `files_pdfviewer` app,
  which exports no module and can be switched off by an admin, and not a PHP parser, because tool
  calls deliberately do not grow server-side dependencies.

### Changed
- The token estimate in the status bar understands multimodal messages instead of stringifying
  the content array.
- Emitted assets that are neither image, style nor font now land in `js/` rather than a `dist/`
  directory of their own — untracked by `.gitignore`, unswept by `make clean` and easy to miss
  when deploying. The pdf.js worker was the first such asset.

### Fixed
- `make build` and `make lint` repair `node_modules/` when its native packages belong to another
  platform. rollup and esbuild ship their native part per platform and npm installs only the
  matching one, but `node_modules/` is a bind mount shared with the container — so running npm on
  the host swaps the musl build the alpine image needs for the host's glibc one, and the next
  containerised build dies with a `Cannot find module @rollup/rollup-<platform>` that names a
  package nothing depends on by name. Timestamps could not catch it: the tree ends up newer than
  the lock file and looks up to date. The check now asks rollup whether it loads.

## 2.1.0 – 2026-09-03

### Added
- Per-profile override of the tool round budget. Empty follows the general setting, so nothing
  changes for existing profiles; a value between 3 and 7 applies to that profile alone. A profile
  that chains a search into several page fetches needs a larger budget than a plain chat profile,
  and raising it globally would make every answer slower and more expensive. Clamped to the same
  range as the general setting, on import as well.

### Fixed
- Clearing `system_prompt`, `temperature` or `max_tokens` on an existing profile silently did
  nothing. `IRequest::getParam()` is `isset()` based, so an explicit `null` was indistinguishable
  from an omitted key and the field kept its old value.
- The "new chat" button rendered without its icon: the component was imported but never registered.
- `UserAgentRotator` called the atomic `add()`/`inc()`, which are `IMemcache` rather than plain
  `ICache` — a cache backend without them would have raised a fatal error instead of falling back
  to the random pick.
- `web_fetch` could dereference null while extracting the page title or stripping nodes from
  malformed HTML.
- A `searxng_url` that `parse_url()` rejects outright is now discarded before the result is read
  instead of after.

### Changed
- Settings moved from the deprecated `IConfig` user-value API to `IUserConfig`. Same keys, same
  storage, no migration needed.
- Added the missing linter configuration: `eslint.config.js`, `.php-cs-fixer.dist.php` and
  `psalm.xml`. `npm run lint`, `composer cs:check` and `composer psalm` previously all failed on a
  fresh checkout because the configs the scripts referenced did not exist. Formatting across
  `src/` was normalised in the process, and `nextcloud/ocp` now matches the targeted server
  version instead of pinning 30.

## 2.0.0 – 2026-09-02

### Added
- Full-text search over the local chat history (#6). Searches titles and message bodies, groups
  hits per chat, and jumps to the matching message. IndexedDB has no text index, so this is a
  cursor scan inside one read transaction, stopping at 60 hits and debounced by 180 ms — an
  inverted index would cost storage on every write plus a migration for everything written before
  it, and the scan is single-digit milliseconds at realistic history sizes.
- Regenerate an answer with a different profile (#10). The menu next to the regenerate button lists
  the other usable profiles; picking one switches the chat over for good, because a hidden mode
  where the composer shows one profile and the next message goes to another is worse than an
  explicit switch.
- General settings tab in the modal (#2), with the settings that used to live in the navigation
  drawer plus the new tool round slider.
- Configurable tool budget for the agent loop (#3): a slider from 3 to 7 rounds, default 3. The
  last round always runs without tools, so an answer is guaranteed. The value is clamped on both
  sides — a hand-edited config cannot unbound the loop.

### Changed
- **Breaking (UI):** the navigation footer no longer contains settings, only a cog that opens the
  modal (#2). A 300 px drawer was the wrong place for a path picker, a URL field and a slider, and
  it covered the chat list exactly while it was needed.

## 1.6.0 – 2026-08-31

### Added
- Read-only Nextcloud tools (`nc_read`): unified search across files, calendar, contacts, notes,
  Deck and Talk, plus listing and reading Collectives pages. Runs in the browser on the existing
  session, so the user's own permissions apply and no app password or MCP server is involved.
- Approval dialog before any tool call that leaves the browser. On by default, switchable per
  profile. Shows the tool and its arguments; declining hands the model an error and it carries on.

### Changed
- Rewrote the README and the app store description.

### Security
- `web_fetch` now refuses to fetch the Nextcloud instance it runs on. Such a request carries no
  session and would read whatever happens to be public under the server's identity instead of the
  user's. Blocked against the base URL, all trusted domains including wildcards, and
  `overwrite.cli.url`.
- Restored Nextcloud's redirect validation on `web_fetch`. Passing `allow_redirects` replaced the
  HTTP client's own value wholesale, dropping the callback that re-checks every hop against the
  local-address rules.

## 1.5.0 – 2026-08-31

### Changed
- `web_search` moved from the server into the browser. SearXNG can be configured to send CORS
  headers, so search terms no longer pass through the Nextcloud server at all. `web_fetch` still
  needs the server, since arbitrary sites send no such headers.

### Fixed
- A SearXNG URL entered without a scheme (`127.0.0.1:8888`) was silently discarded — the field
  looked saved but was not. The scheme is now inferred.

## 1.4.0 – 2026-08-31

### Removed
- The DuckDuckGo search provider. Its Instant Answer API serves encyclopedic entities, not web
  results: `berlin` returned hits while `weather in berlin tomorrow` returned nothing, and the
  model reacted to the empty list by inventing URLs to fetch. SearXNG is now the only backend.

## 1.3.1 – 2026-08-30

### Fixed
- Writing a message whose tool log had been appended to during streaming threw "Proxy object could
  not be cloned" and the answer was never persisted. IndexedDB uses structured clone, which
  rejects Vue's reactive proxies.

## 1.3.0 – 2026-08-30

### Changed
- The single tools toggle became a per-tool allowlist. The tools differ in what they cost:
  date/time is answered in the browser, the web tools are not.

## 1.2.0 – 2026-08-30

### Added
- Web tools: `web_search`, `web_fetch` and `get_current_datetime`, with a bounded agent loop of at
  most three tool rounds. Tool rounds are ephemeral and never enter the chat history.

## 1.1.0 – 2026-08-30

### Added
- Per-profile reasoning switch. Off actually disables thinking on backends that support it rather
  than only hiding it, which saves tokens.

## 1.0.0 – 2026-08-29

### Added
- Initial release. Browser-to-backend chat with multiple connections and profiles, streaming with
  abort, Markdown rendering, chat history in IndexedDB, and archiving to Nextcloud files as
  Markdown.
