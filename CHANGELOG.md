# Changelog

All notable changes to `@poli-page/cli` are documented here.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.20.0] - 2027-01-01

### Changed
- **A template imported with `poli new --from-template` or `poli init --with-template` brings its own `.css` file**, in place of a block appended to `tailwind.css`. The source's `manifest.json` lists the files in `styles`; each is copied into `templates/<name>/`, where it applies to that template alone, and a single one named like the source's HTML takes the new name (several keep their names, which set the order they apply in). The project's `tailwind.css` is no longer touched, and `tailwind-additions.css` is no longer read: a source without `styles` imports without CSS.
- **`poli init --starter` leaves out a template's `.css` that is a copy of the starter's `tailwind.css`**: the templates of the project share the one at its root.

## [0.19.0] - 2026-12-30

### Added
- **`poli documents thumbnails --short-side <px>`** sets the short side of every page, whatever its orientation (poli-page/poli-page#3979).

### Deprecated
- **`-w, --width` of `poli documents thumbnails`** is the former name of `--short-side`: it still works, sends `shortSide`, and prints a warning on stderr. Both together are refused (exit `2`).

### Changed
- **The help and the README say that `poli documents thumbnails` does not count in the monthly PDF quota** (poli-page/poli-page#3549). The command itself is unchanged. (#117)

## [0.18.0] - 2026-12-22

### Added
- **`poli render name@<environment>` and `poli documents get` show when a document is deleted.** A `Storage:` line reads `ephemeral, deleted after <local date>` or `permanent`, from the descriptor's `storage` and `deleteAfter` (poli-page/poli-page#3040); `--json` passes both fields through. When the deletion is less than 5 minutes away, a `⚠` line on stderr says to download it now; the exit code stays `0`. The draft stores nothing and prints neither. (#113)

### Changed
- **Behaviour change: a `410 DOCUMENT_GONE` exits `2`, not `3`,** like a document not found, and `poli documents get`, `preview` and `thumbnails` print `Document <id> expired or was deleted.` (with the date when the API sends a `deleteAfter` that has passed). (#113)
- **A document deleted in Poli Page whose files stay in your own bucket says so.** On a `410 DOCUMENT_GONE` with `reason: "logical_only"` (poli-page/poli-page#3071), the message is `Document <id> was deleted from Poli Page; its files are still in your own storage.` instead of `expired or was deleted`. The exit code stays `2`.
- **The question of `poli documents delete` no longer promises that the PDF is permanently removed and the metadata kept**: files can stay in an organization's own bucket, and the API clears a permanent document's metadata.

### Fixed
- **`poli documents get` prints its errors on stderr**, like every other command: a pipe such as `| jq` no longer receives them.

## [0.17.0] - 2026-12-16

### Added
- **`poli preview name@<environment>` previews a published template as HTML, free.** It sends the body of an environment render to `POST /v1/preview` (poli-page/poli-page#2657) and writes the preview-mode HTML to `output/<name>/<format-orientation>/<name>.preview.html`, or `-o`, with the Content-Security-Policy meta of `poli documents preview`, then opens it (`--no-open` to skip). Nothing is stored or counted, in any environment. `-d, --data` replaces the mock; `--json` (or a pipe) prints `{ template, environment, html, totalPages }` and writes nothing. It takes a session or an API key (the key's own environment only, refused before any call). The draft has no preview: `poli preview name` exits `2` and points to `poli render name` and `poli dev`. The API errors and the `PUBLISH_IN_PROGRESS` retry are those of `poli render name@<environment>`.
- **The project's text files are synchronised** (ADR-020): `.gitignore`, `.prettierrc*`, `.prettierignore`, `.editorconfig` at the root, `*.md` outside `templates/`, `partials/` and `assets/`, `*.txt` and `*.json` at the root and under `docs/`, in `poli link`, `poli dev`, `poli sync`, `poli publish` and `poli clone` (which lists the draft with `?include=extra`). Names with `credential`, `secret` or `service-account`, `*.key.json`, and dot folders (such as `.cache/`) outside `templates/`, `partials/` and `assets/` are never sent. (#107)
- **The root `.gitignore` is honoured**: a file or folder it excludes is never sent. (#107)
- **A file the API would refuse stays on disk only, with a warning**, instead of failing the command: over 10 MiB, a text file that is not UTF-8, or a text file holding a service-account key. `poli sync --json` lists them under `skipped`. A template, partial or `poli-page.json` that names such a file, or one `.gitignore` excludes, fails `poli publish` and `poli sync` with exit `2` (sync still sends every other change) and shows in the `poli dev` overlay. (#107)
- **Staged uploads**: a publish over 5 MiB, or a sync over 3 MiB, sends its files straight to storage through presigned URLs (`POST …/uploads`, then the publish or the `PATCH …/files` names them by SHA-256); a file the target already has is not uploaded again. `FILE_TOO_LARGE` and `PROJECT_TOO_LARGE` get readable messages and exit `2`. (#108)
- **`poli link` sends the whole file set** right after creating a project, with a first sync; when it fails, the link stays and `poli sync` sends the files. (#107)

### Changed
- **Behaviour change: the 4 MiB file and 5 MiB project limits are gone.** A file can be 10 MiB; the project's total is your plan's cap, which the API checks. More than 1000 files is still refused before any call. (#107, #108)
- **Behaviour change: `poli clone` streams each file to disk** and checks it against its SHA-256; the 20 MiB ceiling on a draft is gone. (#109)

## [0.16.0] - 2026-12-10

### Added
- **`poli login` names itself to the approval page**: the device request sends `X-Poli-Client: cli`, so the page shows that the CLI asks, instead of an unknown application. (poli-page/poli-page#1806)
- **A session the API ended gets a clear message and exit `4`.** A `401` to a call made with the `poli login` session (`SESSION_EXPIRED`, `UNAUTHORIZED`, or `MISSING_API_KEY` on `/v1/*`) deletes the stored token, keeps the API origin, URL and email, and prints `Your session has ended (expired or revoked). Run \`poli login\`.` A `401` to a call made with `POLI_PAGE_API_KEY` keeps the key errors and leaves the stored session alone. A `403 DEVICE_SESSION_NOT_ALLOWED` prints `This action needs the dashboard: <dashboardUrl>` and exits `4`. (poli-page/poli-page#1806)

- **An organization or account scheduled for deletion gets a readable message and exit `5`**, like the other read-only organization states. `ORGANIZATION_DELETION_SCHEDULED` (`403` on a session write, `401` on every API key of the org) prints `This organization is scheduled for deletion: until then it is read-only, and its API keys are refused. An owner can cancel the deletion in the dashboard (organization settings).`; `ACCOUNT_DELETION_SCHEDULED` (`403` on a session call, `401` on a personal API key) prints `Your account is scheduled for deletion: until then, Poli Page refuses your session and your personal API keys. Sign in to the dashboard to cancel the deletion.` They used to print the raw code and exit `3`. A `401` with either code is not reported as an invalid key and does not end the stored session. (#100)
- **`poli whoami` in a folder linked to an organization you are not a member of shows who is signed in.** On `403 NOT_A_MEMBER` it prints the session's email and organizations, then `This project is linked to <slug>, which <email> is not a member of. Run \`poli unlink\`, then \`poli link\` to link it to one of your organizations, or \`poli login\` with another account.` on stderr, and exits `5` as before. With `--json` it prints the `session-no-org` shape with `linkedOrg: { slug, accessible: false }`. It used to print only `403 NOT_A_MEMBER`. (#101)
- **`poli whoami` reports a failure to list your organizations as it is.** With a session and no linked project (or a linked organization you are not a member of), a session the API ended when listing them prints the session-ended message and exits `4`; any other failure (API unreachable, an API error, `ACCOUNT_DELETION_SCHEDULED`) prints its own message and exit code. Every such failure used to print `Not logged in. Run \`poli login\` or set POLI_PAGE_API_KEY.` and exit `4`. Server text in the human output (email, organization slugs, key preview, environment, role) is printed on one line. (#101)

### Changed
- **Behaviour change: the session token is stored in the OS keychain, in the entry the desktop editor shares** (macOS Keychain, Windows Credential Manager, Linux Secret Service; service `poli-page`, account = the API origin), through the new dependency `@napi-rs/keyring`. `~/.polipage/credentials` becomes version 2 and keeps only `origin`, `apiUrl` (when you chose it), `email` and `tokenStore`. With no keychain available (a Linux host without a Secret Service, a container, a refused store) the token stays in the file with `tokenStore: "file"`, and a warning says so at login and once a day. A file written by an earlier CLI is moved on first use: the token is written to the keychain and read back before the file is rewritten without it (and without the old `user` and `orgs` fields); if either step fails the file is left as it was, with the warning. A login to another API origin deletes the previous origin's entry. A keychain that does not answer within 5 seconds (a locked Linux Secret Service waiting on an unlock prompt) counts as unavailable. The desktop editor reads and writes this entry only from the editor version that implements it, not released yet: until then the CLI and the editor do not share a session, and each needs its own login. Downgrading the CLI below this version leaves the session in the keychain, where the older CLI does not look: run `poli logout` first. (poli-page/poli-page#1792)
- **Behaviour change: `poli logout` deletes the keychain entry and the credentials file before the revoke**; an entry that cannot be deleted exits `6`, like a file that cannot be. A keychain that will not give the token (locked) gets the warning that the session was not revoked and stays valid until it expires. A credentials file the CLI cannot read (damaged, or of a later version) still gets the keychain entry of the API the command talks to deleted and its session revoked. A revoke the API answers `401` (the session had already ended) counts as done. Once the editor shares the entry, logging out of the CLI logs the editor out too. (poli-page/poli-page#1792)
- **Behaviour change: `poli whoami --json` without a linked project prints `user` as `{ email }`**: the credentials file no longer keeps the user's id and name. (poli-page/poli-page#1792)

## [0.15.0] - 2026-12-09

### Added
- **`poli new` and `poli init --with-template` ask what to do when a template font or image would replace a different project file**, in a terminal: keep the project's file (the default), replace it with the template's, or, for a font only, keep both under a numbered name. Without a terminal (stdin or stdout not a TTY) the project's file is kept with a warning, as before. (#85)

### Changed
- **Behaviour change: `poli dev` renders the draft in the locale the API and the desktop editor use**: the data file's `locale` (the mock, or `--data`), then the template entry's (`templates[].locale`), the manifest's, the organization's default, then `en-US`. It used to send only the data file's `locale`, so a template whose data file had none rendered in `en-US` whatever the manifest said. The organization's default is asked once a session, and again on the next render after a network error, a 5xx or a 429. (#92)
- **Behaviour change: a `locale` in `poli-page.json` that is not a BCP 47 language tag of at most 35 characters makes the manifest invalid** (`Invalid poli-page.json — locale: expected a BCP 47 language tag such as "en-US" …`), at the top level and in a `templates[]` entry, in every command that reads the manifest. The API already refused it on a publish or a draft sync. (#92)

### Fixed
- **Ctrl+C stops `poli login` while it waits for the browser** ("Waiting for authorization…"), and ends the `poli link` and `poli documents thumbnails` spinners. The spinner put the terminal in raw mode and swallowed the keystroke, so the wait could only end at the 10-minute code expiry. Login now stops with `Login cancelled.` (#95)

## [0.14.0] - 2026-12-05

### Added
- **`poli documents proof <id>` fetches the integrity proof of a document.** It prints the document's state, generation date, pages, size, the SHA-256 of the PDF, the hash of the data it was rendered from, the hash of the published project files and the engine version (`(not recorded)` for one that is missing). `-o <file>` also writes the proof as a compact JWS (ES256), which any JOSE library verifies offline against `https://api.poli.page/.well-known/jwks.json`; `--json` prints `{ proof, jws }`. A deleted or expired document still has its proof. A document generated before hashes were recorded exits `2`; a proof that cannot be signed right now exits `3`.
- **`poli documents verify <file> [--data <file.json>]` tells whether a local PDF is a document of your organization, unchanged since its generation.** The file is hashed locally and only its SHA-256 is sent. Each matching document you can read is listed with its project, template, environment, generation date and state. `--data` also hashes a JSON file in canonical form (RFC 8785) and compares it with the data hash recorded for each match (`matches`, `differs`, `not recorded`). `--json` prints `{ sha256, matches, dataSha256? }`. Exit `0` on a match, `1` when no document matches or the data does not, `2` when a file cannot be read or the data file is not JSON.

### Fixed
- **A command that cannot reach the API exits `3`, as the exit-code table says, instead of `1`.** A DNS failure, a refused connection or a dropped socket (`Cannot reach the API.`) fell through to exit `1`, the code `poli documents verify` uses for "no document matches". Every command that calls the API now exits `3` in that case.

### Security
- **`zod` is raised to `^4.6.7`**, past [GHSA-mrhx-c7xc-m3w5](https://github.com/advisories/GHSA-mrhx-c7xc-m3w5) (memory exhaustion while validating oversized constrained collections, fixed in 4.6.6). The previous range `^4.4.3` still allowed an affected version.

## [0.13.1] — 2026-12-04

### Fixed
- **A project lost before `poli dev` or `poli sync` starts exits `2` with the `PROJECT_NOT_FOUND` message, instead of `6`.** When the linked project was deleted, or restricted with no access left, the manifest check found its `projectId` missing from the organization's projects and reported the manifest as naming more than one project. It now stops with the same message and exit code as when access is lost during a session, for `poli dev`, `poli dev --no-preview`, `poli sync` and `poli publish` with a session. Exit `6` stays for a manifest whose ids really disagree, such as a `projectSlug` that names another project of the organization.

## [0.13.0] — 2026-12-04

### Added
- **`poli link --access open|restricted` and `--team <slug>` choose the access of the project the link creates.** `--team` restricts it to a team you belong to (looked up in the organization's teams) and implies `--access restricted`. Without either flag nothing changes: no access is sent, the organization's setting for new projects applies, else the project is open. When the created project is restricted, `poli link` adds the line `Access: restricted. Only the organization's owners and admins, and the members and teams granted access, can see it.` These are refused with exit `2` before anything is written: an `--access` other than `open` or `restricted`, `--team` with `--access open`, a team the organization does not have or one you are not in (the message lists your teams), and `--access` or `--team` when the organization already has the project (its access is changed in the dashboard). A slug taken by a restricted project you cannot see now says so (`... that you cannot see: it is restricted ...`, exit `3`) instead of a bare `409 SLUG_ALREADY_EXISTS`.

### Changed
- **Behaviour change: `PROJECT_NOT_FOUND` exits `2` with an actionable message, instead of `3`.** The project does not exist, or it is restricted and you have no access to it: the message says to check the slug or ask an owner or admin for access, and how to relink a folder whose project is gone.
- **Behaviour change: `PROJECT_ROLE_REQUIRED` and `PROJECT_ACCESS_REQUIRES_PRO` exit `5`, instead of `3`.** The first names the role the action needs (`requiredRole`) and who can grant it; the second says restricting a project needs the Pro plan or above. `poli env remove-project` without the maintainer role on the project now says the maintainer role is needed (an owner or admin of the organization, or a member with maintainer access on the project) instead of "Owner or admin required", and `poli publish` to a protected environment without that role says the same instead of "only an owner or admin of the organization can publish to it".
- **Behaviour change: `poli dev` stops when access to the project is lost.** A sync answered `PROJECT_NOT_FOUND` or `PROJECT_ROLE_REQUIRED`, at start-up or on a save, stops the command with that message and exit `2` or `5`, instead of failing again on every save. `poli sync` exits with the same codes.
- **Behaviour change: `poli init --starter` refuses a `getting-started` project you are a viewer on** (exit `5`, nothing written), as `poli link` does: linking syncs the folder to the project's draft, which needs the developer role. The refusal of both now names the project, the role needed and who can grant it.
- **Behaviour change: `poli login` exits `4` (not authenticated) when the device code expires or the login times out**, instead of `1`.

### Fixed
- The exit code `1` description no longer lists "already logged in", a case `poli login` no longer has (README and `src/exit-codes.ts`).

## [0.12.0] — 2026-12-03

### Added
- **`poli clone <org>/<project> [dir]` writes a cloud project's draft into a new folder.** The folder is linked to the project and ready for `poli dev`, with a base per file, so nothing is pushed over the draft. Every path is checked and every file downloaded and verified against the size and SHA-256 the draft lists before the first write; any failure removes what the clone wrote. A project you can only view exits `5`. A clone inside a Poli Page project (the target's parent, or a folder above it, holds a `poli-page.json`) is refused with exit `2`; when that project, or the target, already is this project, it says so and points to `poli sync`.
- **`poli sync` syncs the folder with its cloud draft once.** `--keep-mine <path...>` and `--take-theirs <path...>` settle conflicts (`poli sync --keep-mine -- <paths>`); a path that is not in conflict exits `2`. `--json` prints `{ synced, conflicts }`. Network errors are retried 4 times (15 s in all), then it exits `3`; Ctrl-C exits `130` (`143` on SIGTERM).
- **Conflicts.** Each sync sends every change with the hash the draft had when the folder last agreed with it (kept in `~/.polipage/draft-bases.json`), and the API refuses the sync when a file changed in the draft since. A file changed both here and in the draft is a conflict: it is left out of the sync until it is settled, and nobody's change is overwritten. In a terminal `poli dev` asks (Keep mine, Take the cloud's, Skip for now); without one, `poli dev` and `poli sync` print the files and the `poli sync` commands that settle them, and exit `7`, a new exit code. `poli sync` refused for new conflicts still sends every other change, then exits `7`. Keeping your version of a file the draft has and this folder does not deletes it from the draft: `poli dev` asks it with **Skip for now** as the default, and the printed list marks it.
- **`poli dev --no-preview`** syncs each save to the cloud draft without a server, a browser or a render, and needs no terminal.
- **`poli link --project <slug>`** links the folder to that existing project, for a project whose slug is not the one its name gives.

### Removed
- **`poli watch`.** Use `poli dev --no-preview`: the same sync, with conflict handling and without a terminal requirement. `poli watch` now only prints `poli watch was removed: use poli dev --no-preview` and exits `2`.

### Changed
- **Behaviour change: `poli dev` no longer pushes every file at start-up.** It sends the files changed since the last sync, including those changed while it was stopped, and never overwrites a change made in the draft since. A folder linked by an earlier CLI is compared with its draft first: files with the same bytes are kept as they are, files only the folder has are sent, and each file that differs is a conflict. For 0.11 users: a piped `poli dev` (no terminal: `concurrently`, a Procfile) in a folder linked earlier stops with exit `7` at start-up until the differing files are settled with `poli sync --keep-mine` or `--take-theirs`.
- **Behaviour change: linking never overwrites the draft.** `poli link` (to a new or an existing project) and `poli init --starter` forget the folder's draft bases, so the next `poli dev` or `poli sync` compares the folder with the draft instead of sending it over the draft. `poli unlink` forgets them too.
- **Behaviour change: assets are hashed by their bytes**, not by their base64 text, so a local asset and the draft's compare equal when their bytes are.
- **Behaviour change: files whose names some systems cannot hold are not synced.** A file with `:`, a reserved name such as `con`, or a name ending in `.` or a space is named once and never sent nor deleted. Rename it to sync it.
- **The files in `~/.polipage` are written atomically** (a new file renamed over the old one), so a process reading the draft bases, the credentials or the confirmed links never sees a partial file.
- **The project slug is derived as the API derives it.** Accents are dropped (`Société` gives `societe`, not `soci-t`) in the slug `poli link` looks for and in the names `poli init` and `poli new` turn into folder and template names.

## [0.11.0] — 2026-12-01

### Added
- **`poli link --org <slug>` links without a prompt.** `poli link` always asked for the organization in a picker, so it could not run without a terminal (CI, scripts, agents). `--org <slug>` now picks it; an unknown slug (an empty `--org ""` too) fails with `Organization "<slug>" not found. Available: …` (exit `2`), before any file is read. Without `--org`, an account with a single organization uses it without asking, as `poli init --starter` does; with several, `poli link` still asks in a terminal and, without one (stdin or stdout not a TTY), exits `2`, listing the slugs and asking for `--org <slug>`, instead of failing in the prompt. The `poli init --starter` message for several organizations now points to `poli link --org <slug>`.

### Fixed
- **API key errors exit `4` and `5` with an actionable message.** The API answers a key it refuses with `401 MISSING_API_KEY` (no key sent, or an expired `poli login` session), `401 INVALID_API_KEY` (unknown or revoked key, deleted environment, disabled or deleted service account) or `401 API_KEY_EXPIRED`, and a key restricted to other projects with `403 PROJECT_OUT_OF_SCOPE`. All four exited `3`, with the raw `401 INVALID_API_KEY` text. The first three now exit `4` and `PROJECT_OUT_OF_SCOPE` exits `5`, each printing what to do (create a new key in the dashboard and update `POLI_PAGE_API_KEY`, or use a key that includes the project), as cli-spec §1.2 says. They are typed errors, so the exit code no longer depends on the message text; the local "Not logged in" and malformed-key errors still exit `4`. Any other API code still exits `3`, an API error whose text mentions `Not logged in` or `POLI_PAGE_API_KEY` included. **Behaviour change**: a script that matched the `401 MISSING_API_KEY` or `401 INVALID_API_KEY` text, or expected exit `3` for these errors, now sees the new message and exit `4` (`5` for `PROJECT_OUT_OF_SCOPE`). README: exit codes table and troubleshooting entries.
- **`poli dev`, `poli watch`, `poli publish` and `poli link` read the whole folder, with no limit.** The file set was built by listing the project folder recursively, `node_modules/` and `.git/` included, and then reading every accepted file whole into memory, so a large tree, or one multi-gigabyte image under `assets/images/`, stalled the command or ran it out of memory. Only `poli-page.json`, `tailwind.css`, `templates/`, `partials/` and `assets/` are now walked, without entering a `node_modules`, `.git`, `output`, `dist` or `.poli` folder, and every file's size is checked before any is read. A file over 4 MiB, more than 1000 files, or files adding up to more than 5 MiB (the API's limits) fail the command before any request, naming the file or the limit (exit `2`); nothing is sent. A file is opened without following a symlink, its size is checked again once open, no more than 4 MiB of it is read, and the total is checked again on the bytes read. A project within the limits syncs the same files as before. **Behaviour change**: such a project, which the API refused anyway, now fails `poli link`, `poli watch` and `poli dev` at start; a later sync of `poli watch` or `poli dev` that passes a limit reports the error and sends nothing.
- **`poli watch` and `poli dev` walked and watched whatever a symlink in the project pointed to.** A link to `~` or `/` made the watcher traverse it, since it followed symlinks and ignored less than the sync reads. The watcher no longer follows symlinks, and only files of the project file set trigger a sync. `.poli/` joins the ignored directories, at any depth, so it is also left out of the draft sync and the `poli publish` bundle, like `dist/`. A `poli dev --data` file inside the project still re-renders the preview when it is saved.

### Security
- **`poli dev`, `poli watch`, `poli publish` and `poli link` send only image files from `assets/images/` and `assets/icons/`.** Any file there was read and uploaded, whatever its type, so a committed `assets/images/notes.sqlite`, or a script dropped in `assets/icons/`, reached the project's draft and was published to an environment. Only `.png`, `.jpg`, `.jpeg`, `.gif`, `.webp` and `.svg` files (in any letter case, the image types the engine renders and the API accepts) are now sent from these folders; another file there is not read, and a warning on stderr names it once per run (`⚠ assets/images/notes.sqlite is not an image the engine renders (…); it is left out of the project files.`); `.gitkeep`, `.keep`, `.DS_Store`, `Thumbs.db` and `desktop.ini` are left out without one. **Behaviour change**: a font or other non-image file under `assets/images/` or `assets/icons/` is no longer sent; move fonts to `assets/fonts/`.
- **Error messages print server text on one line.** An API error's detail (`detail`, `message`, validation `issues`, a non-JSON body) and the organization slugs of `Organization "<slug>" not found. Available: …` (`poli link`, `poli init`, `poli env list`), and the organization and project names `poli link`, `poli dev` and `poli watch` show in their organization picker, link questions and link errors, reached the terminal as sent, so a newline or terminal escape sequence in them could split or rewrite what you see. Control characters in them now print as a space (none at either end), as `poli env list` already did for its table; `--json` output is unchanged.
- **`poli publish` with an API key checks the key's organization against the linked one.** A service key publishes to `cloud.projectSlug` in its own organization, with no organization header, and the CLI never compared that organization with the manifest's `cloud.orgId`: in a folder linked to organization A, a key of organization B published to B's project of the same slug, if there was one, with no warning. When `cloud.orgId` is set and is not the organization `GET /v1/me` names for the key, `poli publish` now exits `2` before any upload, naming both organizations (with a `poli login` session stored, the message says to unset `POLI_PAGE_API_KEY` to use the session). A manifest without `cloud.orgId` publishes as before.
- **`poli-page.json` `cloud.orgId` and `cloud.projectId` must be UUIDs, and every organization and project id is encoded in the request path.** A `projectId` such as `../../../../api/anything?x=` made `poli dev` send its startup `PATCH` (your session and the project files) to another API route. A manifest whose `orgId` or `projectId` is not a UUID now fails validation (`Invalid poli-page.json — cloud.projectId: must be a UUID`), and `patchFiles`, `listProjects` and `createProject` encode both ids as single path segments, refusing `.` and `..`, like the environment routes; `poli publish` refuses a `cloud.projectSlug` of `.` or `..` the same way. An invalid manifest, a JSON syntax error included (`Invalid poli-page.json — <parser message>`), exits `6`. `poli unlink` removes a `cloud` block whose ids are invalid, and `poli init --starter` no longer validates the starter's own `cloud` block, which it drops.
- **`poli logout` revokes the session.** It only deleted `~/.polipage/credentials`, so a copy of that file kept working until the session expired (7 days). It now sends `POST /api/auth/sign-out` with the session to the origin that issued it, after deleting the file (an interrupted revoke cannot leave it behind). A failed revoke prints a warning that the session stays valid until it expires, and exits `0`. A credentials file that cannot be deleted is no longer reported as removed: the CLI still tries to revoke the session (a failed revoke gets the same warning), an error asks you to delete the file by hand, and `poli logout` exits `6`.
- **`poli link` asks before adopting an existing project.** When the organization already had a project whose slug equals the kebab-cased `project.name`, `poli link` linked the folder to it silently, and the next `poli dev` or `poli watch` overwrote its draft. It now names the project and organization and asks; a no leaves the folder unlinked (exit `1`). When it cannot ask (stdin or stdout not a TTY, e.g. `poli link | tee log`, after the organization was picked in the terminal) it exits `2` before writing anything, unless the new `--existing` flag is passed, which links as before. In a script, pass `--org <slug>` with it (see Added). `poli init --starter` is unchanged. **Behaviour change**: a `poli link` with its output piped, in a folder whose project already exists, must add `--existing`.
- **`poli link` sends only the project's own files.** The bundle that creates the cloud project read the template and mock files, every image and font under `assets/` and `tailwind.css` through symlinks, so `poli link` in a cloned folder could upload `~/.polipage/credentials` or `~/.ssh/id_*` into the organization's project. It is now built from the project file set that `poli watch`, `poli dev` and `poli publish` send: regular files inside the project, never a symlink or a symlinked folder. A template or mock file the manifest names that is not in that set (missing, symlinked, outside `templates/<name>/`, not `.html`, `.json` or `.css`, or under a `node_modules`, `.git`, `output`, `dist` or `.poli` folder, e.g. a template named `output`, which the error names) fails the link with its path, before the project is created. **Behaviour change:** the bundle's assets are the files under `assets/images/` and `assets/icons/` with an image or font extension and the font files under `assets/fonts/`, listed in path order; an image or font elsewhere under `assets/` (`assets/logo.png`, `assets/brand/logo.svg`, `assets/fonts/x.svg`, a `fonts[].src` outside `fonts/`) is no longer sent. The unused `createAssetsResolver`, `createFontsResolver` and `loadTailwindCss` helpers are removed.
- **`poli-page.json` template entries are checked before any of them is used as a path.** `templates[].name` must be a slug (lowercase letters, digits, inner `-`), `template` and `mock` a relative path of safe segments (as for the template importer: no `..`, absolute path, `\`, `?`, `#` or `%`), `format` one of the page formats `poli render` knows and `orientation` `portrait` or `landscape` (any letter case). A cloned folder could set `mock: "../../../.polipage/credentials"` and have `poli dev` send that file as render data, or `format: "A4/../../.."` to move the PDF `poli render` writes. A bad value fails with the field it is in (`templates[0].mock: …`); `poli dev`, `poli render` and `poli new` now show that message instead of "No poli-page.json found", and `poli documents get`, `delete`, `preview`, `thumbnails` and `poli whoami` instead of "not linked"; the list of formats in it uses the names above (`Letter`, not `LETTER`), as does the `Unknown page format` error. The template and mock files of `poli dev` and `poli render` are read only when they resolve inside the project, so one symlinked outside, or a symlinked `templates/<name>` folder, is refused. `poli new --format` and `--orientation` refuse an unknown value before importing anything (exit `2`), instead of writing it to the manifest. The template importer (`poli new`, `poli init --with-template`) refuses a source template manifest whose `template.format` or `template.orientation` is unknown, and a destination name that is not a slug, before writing anything; `poli init --with-template` kebab-cases the source template's own name when no `--template-name` is given (`Invoice_v2` → `invoice-v2`). **Behaviour change**: a `poli-page.json` that loaded before can now be refused by every command that reads it (`render`, `dev`, `watch`, `link`, `publish`, `new`, …), for example a template imported from a source whose name has a capital letter or `_` (`Invoice_v2`). A `template` or `mock` file name that starts with `_` or `.` (`_invoice.html`) is refused too, as the template importer already refused it: rename the file and its entry. Rename the entry to a slug (`invoice-v2`) together with its `templates/<name>/` folder, and set `format` to one of the listed formats.
- **`poli watch` and `poli dev` sync only a folder whose cloud link you confirmed.** Any `cloud` block counted as linked, so a cloned folder synced (and overwrote the draft of) whatever project its committed manifest named, with no prompt. Confirmed links are now kept per user in `~/.polipage/links.json` (mode `0600`), keyed by the folder's real path and `projectId`, written by `poli link` and `poli init --starter`, and removed by `poli unlink`. The first `poli watch` or `poli dev` in another folder names the organization and project and asks once; without a TTY on stdin and stdout it exits `2` and points to `poli unlink`, then `poli link`. Before any sync, and before a `poli publish` with a session, the CLI checks with the API (`GET /api/organizations`, `GET /api/organizations/<orgId>/projects`) that `orgSlug`, `orgId`, `projectId` and `projectSlug` name the same project, and refuses a manifest whose ids disagree, or whose `orgSlug` names none of your organizations (exit `6`): sync writes to `projectId` while publish and render address `projectSlug`. **Behaviour change**: a folder linked before this release asks once on its next `poli watch` or `poli dev`; a `poli dev` run piped (e.g. under `concurrently`) in such a folder must first be run once in a terminal, or relinked.
- **Default output paths are written without following symlinks.** `poli render` (`output/<name>/<format-orientation>/<name>.pdf`), `poli documents preview` (`output/documents/<id>.preview.html`), `poli documents thumbnails` (`output/thumbnails/<id>/page-<n>.<ext>`), the template importer (the template's `.html` and `.json`, fonts, images, `tailwind.css`) and `poli init --starter` (its files and `poli-page.json`) refuse a file that is a symlink, or a path that resolves outside the project (or the current directory, for `documents`) through a symlinked folder, so a cloned repo can no longer plant `output/invoice/a4-portrait/invoice.pdf -> ~/.bashrc`. These paths are checked before the first write, and for `poli render` and the folder of `documents thumbnails` before the API call (the thumbnail file names come with the response; all are checked before any page is written), so a refused render is not billed and a refused import or starter writes nothing. Each file is written to a temp file in its folder, then renamed into place, keeping the mode of the file it replaces. An explicit `-o` is written as given. The `<id>` of `documents preview` and `documents thumbnails` must be letters, digits, `.`, `_` and `-`, starting with a letter or digit, without `..`; another one exits `2` before any request. A thumbnail whose `page` from the API is not a positive integer refuses the whole set before anything is written. New helpers `resolveWritable` and `safeWriteFile` in `src/security/paths.ts`.
- **A set `POLI_PAGE_API_KEY` wins over the stored `poli login` session, and `CI=true` is no longer consent.** Before, a stored session beat the key, so a developer who exported a `pp_sandbox_…` key still acted as their full session. Now every command that takes either credential (`whoami`, `publish`, `render`, `documents`) uses the key when it is set; a malformed key is refused (exit `4`) even with a session stored, and the refusal then says the session is not used while the key is set. `poli whoami` adds a line to its terminal output when the key is used instead of a stored session (its JSON is unchanged), `poli login` says the key keeps winning for those commands while it is set, and `poli publish` prints the credential it used (`Auth:` in its summary, a new `credential` field, `session` or `api-key`, in its JSON). `poli publish --env <protected>` no longer treats `CI=true` as `--yes`: any process can set `CI`, so only `--yes` skips the prompt, and without a TTY the publish exits `2`. **Behaviour change for CI**: a pipeline that publishes to a protected environment with a session and relied on `CI=true` must now pass `--yes`, and a pipeline that has both a session and a key now runs as the key. **Behaviour change for developers**: with a key exported and a session stored, `poli render <name>` (the draft), `poli render <name>@<environment>` for another environment than the key's, and `poli publish` with a standard key or with an `--env` other than the key's are now refused; their error says the session is not used while `POLI_PAGE_API_KEY` is set and to unset it to use the session.
- **`poli login` stores only an API URL you chose, and opens only a Poli Page verification page.** The `apiUrl` written to `~/.polipage/credentials` comes from `--api-url`, your own `POLI_API_URL`, or the one an earlier login stored, checked like `--api-url`; a URL taken from `poli-page.json` `cloud.apiUrl` is no longer stored, so a cloned folder cannot become the default API of every later command. The device flow's verification URL is opened only when it is `https` on the API's site (`poli.page`, or a local page for a local API); another scheme (`file:`, `smb:`, a custom one) or another site is printed, not opened, and login exits `3`. Login now prints the API host before the device flow starts.
- **`poli dev` rejects cross-site requests and framing.** Any web page could send a `POST` to `http://127.0.0.1:7654/api/select` or `/api/pin` with a valid Host header and no preflight, switching the view and triggering a draft render on your session. Every request other than `GET` or `HEAD` now gets a `403` unless it carries `Sec-Fetch-Site: same-origin`, or no `Sec-Fetch-Site` and an `Origin` equal to the server's own; a request with neither header is refused. Every response carries `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff` and `Content-Security-Policy: default-src 'self'; frame-src 'self'; frame-ancestors 'none'`. The page's inline script and style are allowed by hash, and `/pdf` (which the page shows in its own frame) allows same-origin framing (`SAMEORIGIN`, `frame-ancestors 'self'`). The error overlay no longer repeats the template name a request asked for: it says "Unknown template".
- **The template importer keeps every path from a template source inside the project and the cache.** A source's `index.json` collection and template names, and the `template.template`, `template.mock`, `fonts[].src` and `images[]` of its template manifests, are checked before anything is fetched from them or written: each must be a relative path of segments made of letters, digits, `.`, `_` and `-`, starting with a letter or digit (no `..`, `\`, `?`, `#`, `%`, absolute or drive path). The first bad one refuses the whole import (`poli init --with-template`, `poli new`, and the interactive template prompt), and a refused index or manifest is not cached; a cached one is checked again. The `<owner>` and `<repo>` of `--source`, and every file path of a `poli init --starter` folder in the source's git tree, are checked the same way, except that a segment may start with `.` (`.gitignore`, a `.github` repo); a segment of dots only is refused. A bad starter path refuses the whole starter before any of its files is fetched or cached. Every file the import writes (the template folder, fonts, images, numbered duplicates, `tailwind.css` and `poli-page.json`, the files of `poli init --starter`, and the cache under `~/.polipage/cache/`) must resolve inside its root, symlinks included, or the import stops; the project-side paths, numbered duplicates (`logo-2.png`) included, are checked before the first write into the project, so a refused import writes nothing there: every font and image is fetched and every conflict prompt answered first. The checks run before the writes, not at them: they do not cover another process that swaps a folder of the project for a symlink while the import runs. Fetch URLs encode each path segment. New helpers `assertSafeRelativePath` and `resolveInside` in `src/security/paths.ts`.
- **The CLI only sends credentials to a Poli Page API origin.** `poli-page.json` `cloud.apiUrl` no longer picks the API: it is ignored, with a warning, unless it equals the `apiUrl` stored by `poli login` or the default `https://api.poli.page`, so a cloned folder or a pull request can no longer send your session or `POLI_PAGE_API_KEY` to a host it chose. `--api-url` and `POLI_API_URL` must be an origin only (no user, path, query or hash) on `https://poli.page` or `https://*.poli.page`; `http://localhost` and `http://127.0.0.1` need the new `--allow-insecure-api` flag or `POLI_ALLOW_INSECURE_API=1`. Any other URL exits `2` before any request. Request URLs are built from the checked origin, never by appending to the configured string.
- **A session is bound to the API origin that issued it.** `poli login` stores that origin in `~/.polipage/credentials` (`origin`); a file without it counts as `https://api.poli.page`. A command run against another origin refuses the session and exits `4`, asking you to log in there. If you logged in to a non-default API before this release, run `poli login` again.
- **The API client no longer follows redirects.** A redirect fails the command instead of re-sending the request body (project files, the sign-in password) to another host.
- **`poli documents preview` writes the preview with a Content-Security-Policy.** The HTML written to disk (`./output/documents/<id>.preview.html` or `-o`) gets a `<meta http-equiv="Content-Security-Policy">` and a `<meta http-equiv="x-dns-prefetch-control" content="off">` as the first children of its `<head>` (a `<head>` is created where the browser would open one when the HTML has none), so template markup and customer data opened as `file://` no longer run scripts, load remote images, fonts or stylesheets, submit forms, change the `<base>` or prefetch DNS for hyperlinks in the markup. A `<link rel="dns-prefetch">` in the markup can still resolve its hostname. Inline styles and `data:` images and fonts still render. A `<meta http-equiv="refresh">` can still navigate away: CSP cannot block it. `--json` and the returned `html` are unchanged.

## [0.10.0] — 2026-10-27

### Changed (BREAKING)
- **`poli render` takes `name@<environment>` instead of `name@X.Y.Z`, and an API key never renders the draft.** `poli render name` (or `name@draft`) renders the draft through `POST /v1/render/draft`, with a `poli login` session only: the API answers the PDF, which is written to the usual path (or `-o`); nothing is stored or counted, so `--no-download` is refused for the draft, and `--json` prints `{ template, environment: "draft", outputPath }`. `poli render name@<environment>` sends `environment` to `POST /v1/render` and no longer sends `version`, which the API refuses. The environment name is checked locally (1-20 characters, lowercase letters, digits and single inner hyphens, starting with a letter); `name@1.2.3` and `name@latest` are refused with a pointer to `name@<environment>`. A malformed spec (`''`, `@staging`, `invoice@`, `a@b@c`) now exits with code `2` (invalid usage) instead of `1`. With an API key, `poli render name` and a render of another environment than the key's are refused before any call, exit code `2`. `PROJECT_NOT_IN_ENVIRONMENT` says the project is not published there and suggests `poli publish --env <environment>`; `ENVIRONMENT_NOT_FOUND` and `TEMPLATE_NOT_FOUND` name what is missing (all three exit `2`); `503 PUBLISH_IN_PROGRESS` waits `Retry-After`, retries once, then exits `3`. The success line reads `name@draft` / `name@<environment>`, with `billed` for every environment except `sandbox`, never for the draft.
- **`POLI_PAGE_API_KEY` is checked in full: `pp_<environment>_` followed by 32 lowercase hex characters.** Any other value (including a bare `pp_` prefix) is refused with exit code `4`. The key's environment is read from it, and every message that shows a key format uses `pp_<environment>_…`.
- **The document descriptor has no `version`, and `environment` is any environment name.** `ApiClient.render` returns the descriptor plus the render's `diagnostics`; `poli documents get` prints the environment and no version.

### Added
- **`poli render name@<environment>` renders a template as published in an environment** (for example `invoice@staging`), and `poli render name` or `name@draft` renders the draft. It replaces `name@X.Y.Z`: see _Changed (BREAKING)_ above for the rules.
- **New command `poli publish --env <name> [-m, --message <text>] [-y, --yes] [--json]`** publishes the local project (the files on disk, not the cloud draft) to an environment of your organization through `POST /v1/projects/<projectSlug>/publish`, with your `poli login` session and the manifest's `cloud.orgId`. The environment's copy is replaced in place; there is no rollback. `--env` is required, has no default, and is checked before any call: 1-20 characters, lowercase letters, digits and single inner hyphens, starting with a letter; `draft` is refused. An environment the organization does not have is refused with the list of the ones it has. A message over 500 characters or a bundle over 5 MiB is refused locally (exit `2`). Publishing to a protected environment (`live` by default) asks for confirmation in a terminal; without a TTY it needs `--yes`, and `CI=true` counts as `--yes`. Errors: `ENVIRONMENT_PROTECTED` exits `5` (an owner or admin is required), `ENVIRONMENT_NOT_FOUND` and `UNSUPPORTED_FILE_TYPE` exit `2`, `PUBLISH_IN_PROGRESS` exits `3` and is not retried. On success it prints the environment, project, short bundle hash, file count and publish log id (`--json`, or a pipe, prints the API response). `ApiClient` gains `publish()` and `listEnvironments()`, and the typed errors `EnvironmentProtectedError`, `EnvironmentNotFoundError` and `UnsupportedFileTypeError`.
- **`poli publish` runs with a service key, for CI.** With no `poli login` session and `POLI_PAGE_API_KEY` set, `poli publish --env <name>` asks `GET /v1/me` which key it holds (standard and service keys share the `pp_<environment>_…` format, so the key text cannot tell them apart), then publishes to the manifest's `cloud.projectSlug` without `X-Poli-Org-Id`: the key carries its organization, and no organization or environment list is fetched. `--env` is still required and must be the key's environment, the one its `pp_<environment>_` text names; another one is refused before the publish call, naming the key's environment (exit `2`). A standard key is refused before the publish call with "Standard API keys can only render. Use a service key or `poli login`." (exit `5`). With a key nothing prompts: the API applies the protected-environment rule, and `ENVIRONMENT_PROTECTED` exits `5`, saying the key needs the `admin` role. A session still wins when both are present. `ApiClient.publish()` now takes the `Authorization` value and an optional organization header, like `render()`, and `ApiClient.listEnvironments()` takes the `Authorization` value too.
- **New command `poli env list [--org <slug>] [--json]`** lists the organization's environments with your `poli login` session. In a linked folder, each environment shows whether it is protected, read-only, and whether the project is published there, with the project's last publish attempt (status, date, author, short bundle hash, message; a failed one with its error code) or `not published`, from `GET /api/organizations/:orgId/projects/:projectId/environments`. Outside a linked folder, or with `--org` naming another organization, it lists the organization's environments with their protected and read-only flags and project count, from `GET /api/organizations/:orgId/environments`. `--org` picks the organization; without it the linked one is used, else your only one, and several organizations without `--org` exit `2` with their slugs (so does an unknown `--org`). Without a session it exits `4`. `--json`, or a pipe, prints the API response. `ApiClient` gains `getProjectEnvironments()` and the types `ProjectEnvironmentState` and `PublishLogEntry`.
- **New command `poli env remove-project <environment> [-y, --yes] [--json]`** removes the linked project from an environment with your `poli login` session, through `DELETE /api/organizations/:orgId/projects/:projectId/environments/:environment`: the environment's copy of the project is deleted and its documents are kept; a later `poli publish --env <environment>` adds it back. Only an owner or admin can do it. In a terminal you type the project slug (`cloud.projectSlug`) to confirm, and a mismatch aborts with nothing sent; without a TTY it needs `--yes`, else it exits `2` (`CI=true` does not count as `--yes`). The environment name is checked locally like `poli publish --env`. `INSUFFICIENT_ROLE` exits `5` (owner or admin required); `PROJECT_NOT_IN_ENVIRONMENT` and `ENVIRONMENT_NOT_FOUND` exit `2` with a message naming the project and environment; `PUBLISH_IN_PROGRESS`, `TRANSFER_IN_PROGRESS` and `ENVIRONMENT_READ_ONLY` exit `3`. `ApiClient` gains `removeProjectFromEnvironment()`, and `INSUFFICIENT_ROLE` becomes the typed `InsufficientRoleError`, which exits `5` from any command (it was a generic API error, exit `3`).

### Changed
- **`poli dev` renders the draft to PDF through `POST /v1/render/draft`, with your signed-in session.** The API removed `POST /v1/render/preview` and no longer accepts `version: 'draft'` on `POST /v1/render`, so `poli dev` could not render at all. Every render is now the real PDF of the draft: the page shows it in the browser's PDF viewer and reloads it after each successful sync or template switch. Draft renders are session-only, unwatermarked, never stored and never counted, so `poli dev` creates no document; `POLI_PAGE_API_KEY` plays no part, since an API key cannot render the draft. The **Render PDF** and **Live preview** buttons, the page-count badge, the `POST /api/pdf` and `GET /pdf/:id` routes and the `/preview` route are gone; the page loads the last good PDF from `GET /pdf`, and `DevState` no longer carries `pageCount`. The template switcher, pin, error overlay (the last good PDF stays behind it) and the stale-render guard are unchanged, and so is `poli watch`. A PDF render takes longer than the old HTML preview. `ApiClient.renderDraft()` is added and returns the PDF as a `Buffer`.
- **`poli whoami` prints the role** (`role=…`) when `GET /v1/me` returns one: the member's role with a session, the key's role with a service key; a standard key has none. `MeResponse.auth` now matches the API: `keyType` is `'standard' | 'service' | null` (`null` for a session), `environment` is any environment name or `null`, and `role` is `'owner' | 'admin' | 'developer' | null`.
- **The next steps of `poli init --starter`** suggest `poli publish --env sandbox` instead of `poli push`.
- **The draft sync of `poli watch` and `poli dev` failed on every save with `400 VALIDATION_ERROR`.** The API now requires an `encoding` on every added and modified file of `PATCH …/projects/:projectId/files`, and the CLI sent `{ path, content }` only. Each entry is now `{ path, encoding, content }`: `base64` for the files under `assets/`, `utf8` for the rest. The wire type `PatchFilesEntry` is renamed `ProjectFileEntry`, and `isBinaryAsset` is replaced by `projectFileEncoding` (`src/project-files.ts`).
- **`project.version` and `cloud.track` leave `poli-page.json`.** Versions are gone from the API, so neither field means anything. The manifest schema no longer declares them (`cloud.track` is no longer checked as `major.minor`), and `poli init` no longer writes `"version": "0.0.0"`. A manifest that still carries either field still loads, and a value that used to fail validation (a `cloud.track` that is not `major.minor`, a `project.version` that is not a string) no longer stops it: both fields are ignored. Every command that rewrites the file (`poli link`, `poli unlink`, `poli new`) drops them, without a message. The API accepts and ignores both fields, so an older project that still carries them syncs and publishes as usual.

### Removed (BREAKING)
- **`poli push`, `poli promote`, `poli unpromote`, `poli versions list`, `poli versions deprecate` and `poli versions un-deprecate` are removed.** The API no longer has versions: the push and version routes are gone, and every one of these commands got `404`. `poli publish --env <name>` replaces them: one in-place publish per environment, with no version numbers, no promotion and no version states. There is no rollback; to undo a bad publish, publish an earlier state from your own version control.
- **`poli preview` is removed.** The API removed `POST /v1/render/preview`, and there is no authenticated HTML preview any more. Use `poli dev` to see the draft as a PDF while you edit. `poli documents preview <id>` stays: it reads a stored document's HTML.
- **`ApiClient` drops `pushVersion`, `listVersions`, `promoteVersion`, `unpromoteVersion`, `unpromotePreview`, `deprecateVersion`, `undeprecateVersion`, `updateProject` and `renderPreview`,** with the types `VersionState`, `VersionInfo`, `PushVersionBody`, `UnpromotePreview` and `PreviewApiResult`, and `validateExactSemver` / `EXACT_SEMVER` leave `src/cloud-context.ts`.
- **The error classes `InvalidVersionFormatError`, `InvalidVersionForKeyEnvError`, `VersionRequiredError`, `InvalidTrackFormatError`, `VersionConflictError`, `SystemProjectLockedError` and `SystemProjectImmutableError` are removed,** with their exit-code mappings. The API no longer sends these codes; should one arrive, it is a generic `ApiError` (exit `3`). `getting-started` is an ordinary project, so there is no system project to lock.
- **`ApiClient.createApiKey()` and the `ApiKeyInfo` type are removed.** Nothing called them, and they posted a body the API no longer documents.

### Fixed
- **The draft sync now uses the API's file set, shared with `poli publish`:** `poli-page.json`, `tailwind.css`, `.html`/`.json`/`.css` files under `templates/<slug>/`, `.html` files under `partials/`, any file under `assets/images/` and `assets/icons/`, and font files under `assets/fonts/`. A `.css` file under `templates/<slug>/` (such as `tailwind-additions.css`) is now synced; an `.html` or `.json` file outside those folders, or an image outside `assets/`, is no longer tracked, since the API refuses it with `400 UNSUPPORTED_FILE_TYPE` and fails the whole batch.

## [0.9.0] — 2026-10-18

### Added
- **`poli init --starter getting-started [dir]`** writes the `getting-started/` project of `poli-page/templates` (templates, mocks, `poli-page.json`, `tailwind.css`, fonts, images) into `dir` (default `./getting-started`) and, when you are logged in, links it to your organization's **existing** `getting-started` cloud project (found by slug; `--org <slug>` picks the organization when you belong to several). It never creates a cloud project and downloads nothing from the cloud. Logged out, or when the organization has no such project, the starter is written unlinked with the steps to link it. The written manifest has no `project.version`. A non-empty target directory is refused unless `--force`. The file list is read from the templates repo's git tree (one GitHub API call). The `<name>` argument of `poli init` is now optional with `--starter`. `<name>` is one top-level folder of the templates repo (no `/`). Piped or with `--json`, it prints `{ starter, projectDir, link }` as JSON and never prompts for the organization.
- **New command `poli dev [template]`** — a live-reloading preview server for template authors, and the code-first alternative to the desktop editor. It watches the project, syncs each save to the cloud draft (the same delta sync `poli watch` performs), re-renders the active template through `POST /v1/render/preview`, and pushes a reload to connected browsers over Server-Sent Events. Rendering is driven by the sync-completed event — there is no polling and no guessed delay. The served page (default `http://127.0.0.1:7654`, `--port` to change, auto-incremented when busy) carries a template switcher that follows the most recently changed template, a **pin** control that freezes the view so an unrelated save cannot yank it away, a **Render PDF** action that runs the real `POST /v1/render` and displays the resulting PDF inline, and an error overlay that shows a failed compile or render — with `file:line:column` when the engine reports a position — on top of the last good render; a failed sync stays on the overlay until a sync succeeds, so a successful render does not hide it. Flags: `-p, --port <n>`, `-d, --data <path>` (mirrors `poli preview`), `--no-open`, and an optional positional template name.
- **`poli dev` does not require a TTY.** Unlike `poli watch`, it is a server and stays usable with its stdout piped, so it composes into a project's own dev script (`concurrently`, `npm-run-all`, a Procfile). It binds to `127.0.0.1` only, and `Ctrl-C` / `SIGTERM` closes the watcher, every SSE connection, and the port.

### Changed
- **`project.version` is optional in `poli-page.json`.** A starter carries none; `poli push` still writes it after a push.
- **The local ⇄ cloud-draft sync used by `poli watch` moved into `src/project-sync.ts`**, is now shared with `poli dev`, and now pushes only the file types the API accepts: `poli-page.json`, `tailwind.css`, any `.html` or `.json`, and image/font assets. Files outside that allowlist — including the `.gitignore` and `.prettierignore` scaffolded by `poli init` — are no longer tracked or synced, so the startup `tracking N file(s)` count is lower than before and a save touching only such files reports no changes. Previously one non-syncable file (a stray `.env`, a `README.md`) made the API reject the whole batch with a 400, failing the sync for every other file in it. `poli watch`'s output format, resilience rules, and TTY requirement are otherwise unchanged.
- **`PaymentRequiredError` (402 `PAYMENT_REQUIRED`) is replaced by `OrgPaymentGraceError` (403 `ORGANIZATION_PAYMENT_GRACE`)**, the code the API now answers for a write on an organization in payment grace (poli-page/poli-page#399). Like `OrgCancelledError`, it exits with code `5`.

### Removed
- **`poli checkout <version>` and `poli versions download <version>` are removed.** The API no longer serves a project or version bundle (`GET /api/organizations/:orgId/projects/:projectId/download` and `…/versions/:version/download` are gone, poli-page/poli-page#329): there is no pull and no checkout, and the local project is the source of truth. Restore an earlier state of a project from your own version control. For a hotfix on an older version family, pass the family to `poli push --track X.Y`. The `ApiClient.downloadVersion` method and the `ProjectBundle` type are removed with them.
- **The `getting-started` read-only guard of `poli watch` and `poli dev`.** `getting-started` is a normal project now: a `403 SYSTEM_PROJECT_LOCKED` is reported like any other API error (watch keeps watching, dev keeps rendering), without the "`getting-started` is read-only. Run `poli init`…" message.

### Fixed
- **The credentials file could be readable by other users.** `~/.polipage/credentials` was written through the umask, and an existing file or directory kept its old mode. Every write now sets the directory to `0700` and the file to `0600`; an existing file is tightened before the new secrets go in, and the write fails if it cannot be (poli-page/poli-page#151).
- **API errors never became typed errors, and printed raw JSON.** The CLI read the error code from a nested `error.code`, but the API sends it as a string in `error` (`{ "error": "<CODE>", "detail"?, "issues"?, "requestId" }`). Every API failure therefore became a generic `ApiError` with code `UNKNOWN` and the raw response body as its message, so `QuotaExceededError`, `OrgCancelledError`, `NotAMemberError`, `DocumentNotFoundError` and the rest were never built: the exit codes of cli-spec §1.2 that depend on them (`5` not authorized, `2` invalid usage) were never used, and `poli watch` / `poli dev` never retried on `503 ORGANIZATION_MIGRATING`. The CLI now reads the code from `error`, and the message from `detail`, followed by the validation `issues` when there are any. An error with no `detail` reads `<status> <CODE>` (for example `403 ORGANIZATION_CANCELLED`). Better Auth's `{ code, message }` body on `poli login` is read too. Tests now use the real envelope, including responses captured from the API (poli-page/poli-page#401).
- **On Windows, the draft sync uploaded the contents of ignored directories.** The ignore rules split paths on `/` only, but were fed the raw backslash-separated output of `relative()` — so `node_modules\pkg\thing.json` read as a single segment, matched no directory rule, passed the `.json` allowlist, and was pushed to the cloud draft (same for `.git`, `output`, and `dist` files with syncable extensions). Affected `poli watch` and `poli dev`. Paths are now POSIX-normalised inside `shouldIgnoreProjectPath` itself, so every rule holds under both separator styles for every caller.

## [0.8.2] — 2026-05-11

### Fixed
- **`poli checkout <version>` placed every file at a wrong path on disk.** The API returns "naked" paths in the bundle — symmetric with the push payload built by `collectProjectPayload`: templates as `<slug>.html` / `<slug>.json` (no `templates/<slug>/` prefix) and binary assets as `images/<rel>` or `fonts/<rel>` (no `assets/` prefix). The CLI was joining those paths to `cwd` and `cwd/assets/images/` directly, producing two pathologies: every template HTML dropped at the project root (`<projectDir>/test-welcome.html` instead of `<projectDir>/templates/test-welcome/test-welcome.html`), and every binary doubly-prefixed under `assets/images/` (so fonts ended up in `assets/images/fonts/inter-400.woff2` and images in `assets/images/images/logo.svg`, in addition to the legitimate copies a previous good checkout had written). The CLI now reconstructs the project-rooted paths on its side. Regression tests pin the placement, including a "no pathological doubles" assertion. The API contract is unchanged.

## [0.8.1] — 2026-05-11

### Fixed
- **`poli checkout <version>` no longer hangs silently.** The handler used to start the ora spinner *before* calling `executeCheckout`, which in turn fires an interactive `confirm()` prompt asking the user to acknowledge the local overwrite. The spinner covered the prompt, so the terminal showed `Checking out X.Y.Z…` spinning forever while the program was actually waiting for invisible keyboard input. The spinner is now created up-front but only `.start()`-ed after the prompt resolves with `yes` (same pattern already used by `poli init` for its template picker). The `executeCheckout` API surface is unchanged.

## [0.8.0] — 2026-05-10

Improves the VS Code / Linux developer workflow: a new `poli preview`
command for on-demand local HTML previews, harmonised output paths
across `render` and `preview`, two latent bugs in `poli watch` fixed
(binaries, Windows paths), and a scaffolded `.prettierignore` so Poli
Page's template syntax no longer triggers Prettier red-squiggles in
the editor.

### Added
- **New command `poli preview <spec>`** — renders a template to a local HTML preview file (`output/<template>/<format-orientation>/output.html` by default). Calls `POST /v1/render/preview` (no PDF, no stored document). Supports the same `<spec>` parser, `--data`, `-o`, and `--no-download` flags as `poli render`. With `--no-download`, the rendered HTML is emitted on the JSON descriptor (`html` field) instead of written to disk — useful for programmatic consumers (`poli preview invoice --no-download --json | jq '.html'`).
- **`outputPath` in `poli render --json`** — when a PDF was actually written (i.e. not `--no-download`), the JSON descriptor printed by `poli render` now carries an `outputPath` field with the absolute path to the file. Omitted when `--no-download` was passed (consumers detect "no file" by its absence).
- **`poli init` scaffolds a `.prettierignore`** — covers `templates/**/*.html`, `partials/**/*.html`, and `output/`. Poli Page's template authoring syntax (`{{ }}`, `@for`, `@if`, `@let`) is not standard HTML; Prettier's HTML parser mangles it or red-squiggles the whole file in the editor. Ignoring those paths keeps Prettier away from them while still formatting JSON mocks, `tailwind.css`, and the manifest. Existing projects: drop the same file at the project root to opt in.

### Changed (BREAKING)
- **`poli render` default output path is now `output/<template>/<format-orientation>/<template>.pdf`** (was: `output/<template>/<template>.pdf`). The new path layout lets several renders of the same template at different formats / orientations coexist on disk without overwriting each other, and aligns with the layout produced by `poli preview` and the desktop editor.

### Migration
- If your scripts or CI pipelines hard-code the old default path `output/<template>/<template>.pdf`, update them to the new layout (`output/<template>/<format-orientation>/<template>.pdf`) or pass `-o <path>` explicitly to keep the previous behaviour. The format/orientation slug is lowercased (e.g. `a4-portrait`, `letter-landscape`).

### Fixed
- **`poli watch` now correctly syncs binary assets** (images and fonts). Previously the watcher read every file as UTF-8, silently corrupting `.png`/`.jpg`/`.gif`/`.svg`/`.webp` and `.woff`/`.woff2`/`.ttf`/`.otf` content on the way to the API. These extensions are now read in buffer mode and base64-encoded — the API was already decoding base64 for assets, so existing draft assets uploaded via the editor are unaffected. The wire format `{ path, content }` is unchanged; encoding is implicit in the file extension.
- **Wire path normalisation**: `poli watch` now sends `path` entries with POSIX `/` separators on every host OS. Previously, on Windows the watcher emitted `templates\inv.html` while the API expects `templates/inv.html` — a latent issue that surfaced as templates being misclassified. Affects nobody on macOS or Linux, where the host already uses `/`.

## [0.7.1] — 2026-05-10

### Changed
- **`poli init` now scaffolds `project.version: "0.0.0"`** instead of `"1.0"` (which was a partial semver and would have been rejected by the validation introduced in 0.7.0). Combined with the API 0.7.1 change to seed bump-driven first pushes from `project.version`, this means `poli push --patch` on a fresh project produces `0.0.1` (was: forced to `1.0.0`), `--minor` → `0.1.0`, `--major` → `1.0.0`. To get a 1.0.0 first release, use `poli push --major` (or `poli push 1.0.0` explicitly).

### Migration
- Existing projects scaffolded with `"1.0"` keep their manifest as-is. The API now treats partial-semver `project.version` as a fallback to `0.0.0` (so `--patch` produces `0.0.1`). To opt into a different first version, push explicitly with `poli push X.Y.Z` or update the manifest's `project.version` first.

## [0.7.0] — 2026-05-09

Fix a subtle Commander conflict on `poli push` and `poli render`. The global
`--version` flag (registered by `program.version()` to print the CLI version)
was shadowing the per-subcommand `--version` flag, so `poli push --version
1.2.3` and `poli render invoice --version 1.0.0` printed the CLI version
instead of executing the command. Rather than bend Commander out of shape
to coexist with `--version`, we drop the flag entirely from both
subcommands and adopt cleaner surfaces.

### Changed (BREAKING)
- **`poli push --version <X.Y.Z>` is replaced by a positional argument:
  `poli push <X.Y.Z>`.** Aligns with `poli checkout <version>`. All other
  flags (`--patch`, `--minor`, `--major`, `--track`, `-m`, `--json`) are
  unchanged. Mutual-exclusion rules preserved: an explicit version cannot
  be combined with `--bump` variants or `--track`.
- **`poli render <name> --version <X.Y.Z>` is replaced by an npm-style
  spec: `poli render <name>@<X.Y.Z>`.** `poli render invoice` keeps its
  current behaviour (renders the draft); `poli render invoice@draft`
  is the explicit equivalent. Convention shared with `npm install
  pkg@version`, `docker pull image:tag`, `pip install pkg==version`.
- **Friendly error messages for `latest` retired / partial semver no
  longer mention `--version`.** They now point at the new surface
  (`poli push 1.2.3` and `name@1.2.3`).

### Migration
- `poli push --version 1.2.3` → `poli push 1.2.3`
- `poli render invoice --version 1.0.0` → `poli render invoice@1.0.0`
- `poli render invoice` (draft) is unchanged.

## [0.6.1] — 2026-05-07

UX cleanup pass after the 0.6.0 stabilisation. Drops the redundant
`poli thumbnail` alias, unifies the `--json` flag semantics across
all data-producing commands, and adds smarter defaults to `poli new`.

### Removed (BREAKING)
- **`poli thumbnail <documentId>` alias** is gone. Use the canonical
  `poli documents thumbnails <documentId>` instead. The alias added
  surface area without earning its keep — one way to do it is clearer
  than two.

### Added
- **Unified `--json` + auto-detect TTY across data commands.** New
  shared helper `src/output.ts:shouldEmitJson(opts)` decides whether
  to emit JSON or the human-friendly summary. Rule:
  1. `--json` flag → always JSON
  2. stdout not a TTY (pipe, redirect, CI) → JSON
  3. stdout is a TTY → human summary
  Never both — one or the other on stdout. Applied to:
  `render`, `documents get`, `documents preview`, `documents thumbnails`,
  `whoami`, `versions list`, `push`, `promote`, `unpromote`,
  `versions deprecate`, `versions un-deprecate`. The previous behaviour
  on `documents get` and `render` (printing the JSON to stdout AND a
  summary on stderr in the same invocation) is fixed — pipelines now
  see clean JSON and TTY users see clean summaries.

### Changed
- **`poli documents get` now matches `poli render` output contract.**
  The JSON descriptor is always printed to stdout (16 fields, same
  shape as `poli render`), the human-friendly summary goes to stderr
  (and only when stderr is a TTY). The `--json` flag is removed — it
  was redundant since JSON is now the default. Pipelines can chain
  the two commands without filtering:
  ```bash
  $ poli documents get $DOC_ID | jq '.presignedPdfUrl'
  ```
  Also fixes the cosmetic `(vnull)` display when `version` is `null`
  (draft document) — now shown as `draft`.
- **`poli new` now defaults to `structures/blank` when no template is
  provided.** Previously it threw `"Missing --from-template"` either when
  the interactive prompt returned `null` (user said No) or in non-TTY
  contexts without the flag. Since `poli new` always produces a template
  by definition, falling back to the minimal blank template is a more
  helpful default. Pass `--from-template <coll>/<tpl>` to pick anything
  else explicitly.

## [0.6.0] — 2026-05-07

API surface stabilisation. The server now uniformly returns a JSON
descriptor for every render (no more PDF binary), and the CLI follows.
Plus version `track` support for the hotfix workflow.

### Changed (BREAKING)
- **`poli render` now talks to `POST /v1/render`**, the new unified
  render endpoint (api-spec §11.3). The previous `/v1/render/pdf`
  (binary) and `/v1/render/document` are retired (404).
- **The render result is the JSON descriptor**, not a PDF buffer.
  `executeRender` returns `{ descriptor, outputPath? }` instead of
  `{ outputPath, version, environment }`. The descriptor carries 16
  fields incl. `documentId`, `presignedPdfUrl`, `expiresAt`, `pageCount`,
  `sizeBytes`, `metadata`. This unblocks chaining: every render now
  produces a `documentId` you can pass to `poli documents thumbnails`,
  `poli documents preview`, or `poli documents get`.
- **Default download path is `output/<templateSlug>/<templateSlug>.pdf`**
  (one folder per template). The CLI fetches the `presignedPdfUrl` and
  writes the file locally — same UX as before, just via S3.
- **The JSON descriptor is always printed to stdout** (whether the PDF
  was downloaded or not). The success line goes to stderr so pipelines
  can `jq` the JSON cleanly.
- **`api-client.renderPdf` → `render`.** Returns `RenderResult` (alias
  of `DocumentDescriptor`) instead of `{ pdf: Buffer, environment }`.

### Added
- **Version `track` support** in `poli push` (api-spec §9.1) — enables the
  hotfix flow when a SANDBOX is more recent than the LIVE you need to patch.
  - `poli checkout X.Y.Z` now writes `cloud.track = "X.Y"` to the manifest.
  - `poli push` reads `cloud.track` and forwards it in the body, so
    `--patch` and `--minor` are anchored on that family. `--major` ignores
    the track and always picks `max(major)+1`.
  - Post-push, `cloud.track` is updated to the major.minor of the version
    the server returned (no-op for patches on the same family).
  - Two new flags on `poli push`:
    - `--version <X.Y.Z>` — explicit version mode (mutually exclusive with
      `--patch`/`--minor`/`--major`/`--track`). 409 `VERSION_CONFLICT` if
      the version already exists in any state.
    - `--track <X.Y>` — override the manifest track (CI use, no manifest).
  - **Hotfix scenario**: 1.0.1 LIVE in prod, 2.0.0 SANDBOX in dev.
    Before: `poli push --patch` after `checkout 1.0.1` produced 2.0.1.
    After: 1.0.2.
- New typed errors: `InvalidTrackFormatError` (400), `VersionConflictError`
  (409). Both mapped in the error registry.
- **`--no-download` flag** for `poli render` — skips the presigned URL
  fetch entirely, only emits the JSON descriptor. Useful for CI/CD
  pipelines that consume the metadata and let a downstream step fetch
  the PDF (the URL is valid 15 min per api-spec §11.3).
- **`fetchPdf` injection** on `executeRender` for testability.

### Removed
- `poli render document` was never actually shipped as a command (only
  in older spec drafts) — explicitly out of scope. `/v1/render/document`
  is retired upstream; everything goes through `poli render`.
- `RenderPdfResult` interface (replaced by `RenderResult`).

### Fixed
- **`poli render` was discarding the `locale` field from the mock JSON.**
  `loadTemplate` already extracted it (e.g. `"locale": "en"` from
  `templates/<name>/<name>.json`) but `executeRender` ignored it and
  never sent it to the API. Templates that depend on date or number
  formatting tied to a locale were silently rendering with the engine
  default instead of the declared locale. Now forwarded in the payload
  when defined; omitted entirely when the mock or `--data` file is flat
  or has no `locale` field. `--data` fully replaces both `data` and
  `locale` (same precedence as before, just with the locale carried).
- **`poli render --data <file>` was double-wrapping the payload when the
  file used the same `{ locale, data: { … } }` shape as the mock JSON
  scaffolded by `poli init`.** The on-disk mock file is auto-dewrapped
  by `loadTemplate`, but the `--data` override read the file raw and
  passed the whole object through, which then arrived at the engine as
  `{ data: { data: {...} } }` — so any `{{ title }}` reference rendered
  empty. The dewrap is now factored into a shared `unwrapMockJson`
  helper and applied to both paths. Flat-shape `--data` files keep
  working unchanged.
- **`poli link` was sending the wrong payload to `POST /api/organizations/:orgId/projects`.**
  The body used to be `{ name, slug }`, but the API's Zod schema (`createProjectSchema`)
  expects `{ manifest, templates, images?, tailwindCss? }` — the same shape `poli push`
  uses for `updateProject`. Linking now goes through `collectProjectPayload(cwd, manifest)`
  and creates the cloud project with the local content as initial state. Fixes a
  `ZodError: expected object, received undefined` failure on every fresh link.
- **`poli link` left its `Linking project…` spinner running after an API error.**
  The `ora` spinner is now correctly transitioned to a failed state in the catch
  block, so the terminal does not hang.

[0.6.1]: https://github.com/poli-page/cli/compare/v0.6.0...v0.6.1
[0.6.0]: https://github.com/poli-page/cli/compare/v0.5.0...v0.6.0

## [0.5.0] — 2026-05-07

### Added
- **Interactive starter prompt for `poli init`** — when `--with-template`
  is not passed and the shell is interactive, the CLI now asks
  *"Add a starter template?"* (y/N). On yes, it lists the available
  collections from the source repo's `index.json` (with descriptions),
  then the templates within the chosen collection (also with
  descriptions), then asks for the destination template name in the
  project (default = source template name; the user can keep it or
  rename). Skipped silently in non-TTY contexts (CI). Network failure
  during the prompt does **not** leave a half-created project on disk
  — the prompt runs before scaffolding.
- **Interactive prompt for `poli new`** — same picker, triggered when
  `--from-template` is omitted in an interactive shell. Non-TTY without
  the flag still throws the friendly "Missing --from-template" error.
- New public export `fetchTemplateIndex(source, options)` from
  `template-importer.ts` — used by the prompt module to fetch and
  parse `index.json` without going through the full import pipeline.
- New module `src/template-prompt.ts` exposing
  `promptForStarterTemplate({ isTTY, confirmFn, selectFn, inputFn,
  fetchIndex, promptDestName, … })` for direct programmatic use or
  testing. Returns `{ ref, destName? } | null`. The optional
  `promptDestName` flag (used by `init`, not by `new`) appends an
  input prompt for the destination template name. Precedence on the
  destination name is: `--template-name` flag > prompt's `destName`
  > source template's own name.

### Changed
- `--from-template` is no longer a `requiredOption` on `poli new` —
  it's now optional. The interactive prompt is the alternate path.
- `poli init` and `poli new` no longer wrap their work in an `ora`
  spinner. The spinner clobbered the interactive prompt's rendering;
  a plain `✓` line on success is cleaner.

[0.5.0]: https://github.com/poli-page/cli/compare/v0.4.1...v0.5.0

## [0.4.1] — 2026-05-07

UX patch built from real-world testing of 0.4.0. Three fixes that
made the CLI hard to use.

### Changed
- **Network errors now show what failed.** Node's fetch surfaces low-level
  network failures as `TypeError: fetch failed`, hiding the real cause.
  The CLI now unwraps the `cause` and prints the URL that was tried plus
  the underlying reason (e.g. `getaddrinfo ENOTFOUND api.poli.page`).
- **`poli whoami` now works from anywhere.** Previously, in session mode,
  it required a linked project (because `/v1/me` needs `X-Poli-Org-Id`).
  When called outside a linked project, it now falls back to listing the
  organizations the session can see — like `gh auth status`. The new mode
  is exposed as `mode: 'session-no-org'` in `--json` output.

### Fixed
- **`--api-url` is now persisted at login.** The flag value is now
  injected into `executeDeviceLogin` directly (in addition to the
  pre-existing `POLI_API_URL` env var path), so it lands in
  `~/.polipage/credentials.json` after a successful device flow.
  Subsequent commands no longer need `--api-url` repeated.

[0.4.1]: https://github.com/poli-page/cli/compare/v0.4.0...v0.4.1

## [0.4.0] — 2026-05-06

Synced with the monorepo's 0.4.0 release. Big surface expansion: the
documents namespace, `poli watch`, exit-code centralisation, CI/CD
auth improvements.

### Added
- `poli watch` — auto-sync the local project to the cloud draft on each save
  (debounced 2s). The flow that turns the dashboard "quickstart loop" from a
  copy-paste demo into a live feedback loop: edit locally → save → the next
  `curl` from the dashboard reflects the change within seconds.
  - File watching via `chokidar` v5 (default ignore: `node_modules/`, `.git/`,
    `output/`, `dist/`, `*.log`, `.DS_Store`).
  - Incremental sync via `PATCH /api/organizations/:orgId/projects/:projectId/files`
    with a `Map<path, sha256>` content-hash diff — only changed bytes are
    uploaded.
  - Resilience: exponential backoff on network errors (1s, 2s, 4s, 8s, 16s,
    capped at 30s); `503 ORGANIZATION_MIGRATING` triggers a 5-second retry.
  - Friendly translation of `403 SYSTEM_PROJECT_LOCKED` for the
    `getting-started` system project.
  - Requires a TTY (refused with exit 2 in non-interactive contexts).
  - **Out of scope for this version**: the local HTTP preview server +
    WebSocket auto-reload (`--port`, `--no-open`, `--engine`) listed in
    cli-spec.md §5 — to be scoped separately.
- Typed errors `SystemProjectLockedError` (403) and `SystemProjectImmutableError`
  (403) added to the api-client error registry.
- `api-client.patchFiles(session, orgId, projectId, body)` — wraps
  `PATCH /api/organizations/:orgId/projects/:projectId/files`.
- `poli documents get <id>` — fetch a document descriptor (metadata + 15-minute
  presigned PDF URL). Calls `GET /v1/documents/:id` over hybrid auth (session
  or `pp_*` API key). The CLI does not download the PDF — the presigned URL
  is the contract. `--json` dumps the full descriptor.
- `poli documents delete <id>` — soft-delete a document. Idempotent: returns
  success even if the document was already deleted. `--yes` skips the prompt.
- `poli documents thumbnails <id>` — regenerate thumbnails on demand from a
  stored document via `POST /v1/documents/:id/thumbnails`. Counts as one
  billable render against the monthly PDF quota when the auth env is `live`.
  Free tier returns `403 THUMBNAILS_NOT_AVAILABLE`. Flags: `--width`,
  `--format png|jpeg`, `--quality`, `--pages 1,3`, `-o <dir>`, `--json`.
- `poli documents preview <id>` — fetch the stored canonical HTML re-wrapped
  as preview-mode (free, no quota cost). Default writes to
  `./output/documents/<id>.preview.html` and opens the browser. `--no-open`,
  `-o <file>`, `--json` available.
- Typed errors `ThumbnailsNotAvailableError` (403), `DocumentNotFoundError`
  (404), `DocumentGoneError` (410) added to the api-client error registry.

### Changed
- **BREAKING** — `poli thumbnail` now takes a `<documentId>` argument and
  forwards to `poli documents thumbnails`. The previous local-mode rendering
  path was removed: the CLI no longer bundles the engine. Generate the
  document with `poli render document <name>` first (it returns the
  documentId), then thumbnail it. The `--live` and `--remote` flags are gone;
  env is implicit in the auth context.

### Removed
- `api-client.renderThumbnails` — `/v1/render/thumbnails` was retired
  upstream (api-spec §11.4). Thumbnails now flow through `documentThumbnails`
  against a stored document, which guarantees zero drift with the source PDF.

### CI / CD
- `poli login` now prints a non-blocking info-message when
  `POLI_PAGE_API_KEY` is set in the environment, then proceeds with the
  device flow. After login, the stored session takes precedence over the
  env var (CLI-S08 precedence rule).
- New `tests/ci-api-key.test.ts` covers the `pp_sa_*` end-to-end CI path
  (resolver, `pp_*` validation, header propagation, session > env var
  precedence).

### Internal
- New `src/exit-codes.ts` — centralises the cli-spec §1.2 table (0/1/2/3/4/5/6)
  and exposes `errorToExitCode(err)` to map thrown values to a code via the
  typed-error registry. All command handlers now route through it instead of
  hardcoding `process.exitCode = 1`. This means commands like `poli render`
  on a free-tier org now exit `5` (`NOT_AUTHORIZED`) instead of `1`, and
  `poli render` on an unlinked folder exits `6` (`INVALID_LOCAL_STATE`).
- New CI workflows: `.github/workflows/ci.yml` (typecheck + test + build on
  every push and PR) and `.github/workflows/release.yml` (npm publish on
  `v*` tags, with a tag/version match guard).

[0.4.0]: https://github.com/poli-page/cli/compare/v0.1.2...v0.4.0

## [0.1.2] — 2026-04-26

### Changed
- Bumped minimum required Node.js version from `>=22.0.0` to `>=22.13.0`.
  Aligns the declared engine with the actual requirement of
  `@inquirer/prompts@8.4.2`, which needs Node `^22.13.0` (or newer LTS
  branches). Users on Node 22.12 or earlier will now get a clear engine
  warning at install time instead of cascading dependency warnings.

## [0.1.1] — 2026-04-26

### Fixed
- `poli init` now scaffolds `partials/`, `assets/fonts/`, and `assets/images/`
  directories alongside the existing `templates/` and `assets/`. Aligns the
  scaffolded layout with the standard project structure used by the editor.

## [0.1.0] — 2026-04-25

### Added
- Initial public release on npm under the `@poli-page` scope.
- `poli init` — scaffold a new project with manifest, `tailwind.css`, and
  standard directories.
- `poli new` — create templates from one of six layout models (blank,
  header-main-footer, header-sidebar-main-footer, header-main-sidebar-footer,
  sidebar-header-main-footer, header-main-footer-sidebar).
- `poli render` — render a template to PDF locally or via the cloud API.
- `poli login` / `poli logout` / `poli whoami` — device authorization flow
  authentication, credentials stored in `~/.poli-page/credentials.json`.
- `poli link` / `poli unlink` — associate a local project with a cloud
  organization.
- `poli publish` — sync a local project and publish a new version.
- `poli versions list` / `poli versions download` — manage published versions.
- `poli thumbnail` — generate page thumbnail images via the cloud API.

[Unreleased]: https://github.com/poli-page/cli/compare/v0.20.0...HEAD
[0.20.0]: https://github.com/poli-page/cli/compare/v0.19.0...v0.20.0
[0.19.0]: https://github.com/poli-page/cli/compare/v0.18.0...v0.19.0
[0.18.0]: https://github.com/poli-page/cli/compare/v0.17.0...v0.18.0
[0.17.0]: https://github.com/poli-page/cli/compare/v0.16.0...v0.17.0
[0.16.0]: https://github.com/poli-page/cli/compare/v0.15.0...v0.16.0
[0.15.0]: https://github.com/poli-page/cli/compare/v0.14.0...v0.15.0
[0.14.0]: https://github.com/poli-page/cli/compare/v0.13.1...v0.14.0
[0.13.1]: https://github.com/poli-page/cli/compare/v0.13.0...v0.13.1
[0.13.0]: https://github.com/poli-page/cli/compare/v0.12.0...v0.13.0
[0.12.0]: https://github.com/poli-page/cli/compare/v0.11.0...v0.12.0
[0.11.0]: https://github.com/poli-page/cli/compare/v0.10.0...v0.11.0
[0.10.0]: https://github.com/poli-page/cli/compare/v0.9.0...v0.10.0
[0.1.2]: https://github.com/poli-page/cli/compare/v0.1.1...v0.1.2
[0.1.1]: https://github.com/poli-page/cli/compare/v0.1.0...v0.1.1
[0.1.0]: https://github.com/poli-page/cli/releases/tag/v0.1.0
