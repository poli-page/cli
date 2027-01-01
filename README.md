# Poli Page CLI

[![npm version](https://img.shields.io/npm/v/@poli-page/cli.svg)](https://www.npmjs.com/package/@poli-page/cli)
[![CI](https://github.com/poli-page/cli/actions/workflows/ci.yml/badge.svg)](https://github.com/poli-page/cli/actions/workflows/ci.yml)
[![license](https://img.shields.io/npm/l/@poli-page/cli.svg)](LICENSE)

Command-line tool for [Poli Page](https://poli.page) — scaffold projects, manage cloud-hosted templates, render PDFs, and operate document storage from your terminal or your CI pipeline.

---

## Table of contents

- [Install](#install)
- [Quickstart](#quickstart)
- [Authentication](#authentication)
- [Commands](#commands)
  - [Project lifecycle](#project-lifecycle)
  - [Authentication commands](#authentication-commands)
  - [Cloud sync](#cloud-sync)
  - [Live development](#live-development)
  - [Environments](#environments)
  - [Render](#render)
  - [Documents](#documents)
- [Manifest format](#manifest-format)
- [Configuration](#configuration)
- [Exit codes](#exit-codes)
- [CI / CD](#ci--cd)
- [Troubleshooting](#troubleshooting)

---

## Install

```bash
npm install -g @poli-page/cli
# or
pnpm add -g @poli-page/cli
# or
bun add -g @poli-page/cli
```

**Requirements**: Node.js 22.13 or later.

Verify the install:

```bash
poli --version
poli --help
```

---

## Quickstart

```bash
# 1. Authenticate (opens your browser for the device flow)
poli login

# 2. Scaffold a new project
poli init my-invoices
cd my-invoices

# 3. Add a template from the Poli Page starter collection
poli new invoice --from-template showcase/invoice

# 4. Link the project to your organization (writes the cloud manifest)
poli link

# 5. Render the draft (the files `poli link` uploaded) to a PDF
poli render invoice -o invoice.pdf

# 6. Publish the project to the sandbox environment
poli publish --env sandbox

# 7. Publish it to live when ready
poli publish --env live -m "First release"
```

To iterate on a template with live feedback against the cloud:

```bash
poli dev
# opens http://127.0.0.1:7654 — edit a template, save, and the browser
# reloads the freshly rendered PDF of your draft
```

`poli dev` is the code-first alternative to the desktop editor. If you only want
the sync half, without a browser, use `poli dev --no-preview`. To start from a
project that already exists in the cloud, `poli clone <org>/<project>`.

---

## Authentication

The CLI supports two authentication modes. Both flow through the same internal resolver.

### Interactive (developers)

```bash
poli login    # device authorization flow — opens your browser
poli whoami   # show the current session and active org
poli logout   # delete the stored session, then revoke it
```

After `poli login`, the session token is stored in your OS keychain and used by every command that needs it (while `POLI_PAGE_API_KEY` is set, the commands that accept a key use the key instead: see [Precedence](#precedence)). See [Where the session is stored](#where-the-session-is-stored).

#### Where the session is stored

The token goes to the OS credential store, in the entry the Poli Page desktop editor will share, so logging in (or out) from one does it for the other. The editor uses this entry only from the version that implements it, not released yet: until then the CLI and the editor each need their own login.

| OS      | Store                                                    | Entry                                                     |
| ------- | -------------------------------------------------------- | --------------------------------------------------------- |
| macOS   | login keychain, generic password                         | service `poli-page`, account = the API origin (`https://api.poli.page`) |
| Windows | Credential Manager, generic credential                   | target `poli-page:<origin>`, user name = the origin       |
| Linux   | Secret Service (GNOME Keyring, KWallet) through libsecret | `service=poli-page`, `username=<origin>`                  |

`~/.polipage/credentials` (`0600`) keeps only what is not secret: `{ "version": 2, "origin", "apiUrl"?, "email", "tokenStore": "keychain" }`. On macOS the first read by the other tool can show the system's "allow access" prompt once.

With no keychain available (a Linux host without a Secret Service, a container, a locked or refused store, or one that does not answer within 5 seconds, such as a locked Secret Service waiting on an unlock prompt), the token is kept in the file as `session` with `tokenStore: "file"`, and the CLI says so on stderr at login and once a day after that: `No OS keychain is available: your session token is stored in ~/.polipage/credentials (readable by your user only).` CI does not need a keychain: it uses `POLI_PAGE_API_KEY`.

A credentials file written by an older CLI (with `session` in it) is moved on first use: the token is written to the keychain and read back, then the file is rewritten without `session` (and without the `user` and `orgs` fields older versions kept). If the keychain refuses the write or the read-back, the file is left as it was, with the warning; if the file cannot be rewritten, it is left as it was and the next run moves the token again.

Downgrading the CLI below the version that moved the token to the keychain leaves the session there, where the older CLI does not look: run `poli logout` first.

When the API ends the session (7 days without use, 90 days after the login at the latest, a sign-out elsewhere, a password change or reset), the next command deletes the stored token, keeps the rest of the file, prints `Your session has ended (expired or revoked). Run \`poli login\`.` and exits `4`. A route a CLI session may not use (account, members, billing, keys) answers `This action needs the dashboard: <dashboard URL>`, exit `4`: the CLI never creates an API key.

### Programmatic (CI / CD / scripts)

Set the `POLI_PAGE_API_KEY` environment variable. Every key is bound to one environment and carries its name: `pp_<environment>_` followed by 32 lowercase hex characters. The CLI checks the whole key before any call.

| Key                     | Renders                                                          |
| ----------------------- | ---------------------------------------------------------------- |
| `pp_sandbox_…`          | `name@sandbox` — free, watermarked, not counted                  |
| `pp_live_…`             | `name@live` — counted in the monthly quota                       |
| `pp_<environment>_…`    | `name@<environment>` — counted in the monthly quota              |

A key renders only its own environment, and never the draft: the draft (`poli render name`) needs `poli login`, with `POLI_PAGE_API_KEY` unset (see [Precedence](#precedence)).

```bash
export POLI_PAGE_API_KEY=pp_live_xxx
poli render invoice@live -o invoice.pdf
poli publish --env live -m "Release from CI"   # service key only
```

Standard keys and service keys share the `pp_<environment>_…` format; the CLI asks `GET /v1/me` which one it holds:

- a **standard key** renders only. `poli publish` refuses it before any upload (exit `5`).
- a **service key** (recommended for CI) also publishes, into its own environment only: `--env` is still required and must name the environment in the key (exit `2` otherwise). Its role decides on a protected environment: an `admin` service key can publish to one, a `developer` one gets `ENVIRONMENT_PROTECTED` (exit `5`). Nothing prompts.

The other workspace commands (`link`, `clone`, `sync`, `dev`) need `poli login`.

### Precedence

When **both** `~/.polipage/credentials` (a session) and `POLI_PAGE_API_KEY` are set, **the key wins** for every command that accepts either credential (`whoami`, `publish`, `render`, `documents`): a set key is an explicit choice, so exporting a `pp_sandbox_…` key makes those commands act as that key, not as your full session. The session-only commands (`link`, `clone`, `sync`, `dev`, `env`) keep using your session. While the key wins, what it cannot do is refused even though a session is stored: `poli render <name>` (the draft), `poli render <name>@<environment>` for another environment than the key's, `poli publish` with a standard key, with an `--env` other than the key's or with a key of another organization than the linked one, and any of those commands with a malformed key fail, and their error says to unset `POLI_PAGE_API_KEY` to use the session. In a terminal, `poli whoami` says when the key is used instead of a stored session (its JSON is the `GET /v1/me` response, unchanged), and `poli publish` prints which credential it used (`Auth:` in its summary, `credential` in its JSON). `poli login` does not refuse if the env var is set: it shows an info-message and proceeds, but the key keeps winning until you unset it.

---

## Commands

17 commands grouped by category.

### Project lifecycle

#### `poli init <name>` / `poli init --starter <name> [dir]`

Scaffold a new Poli Page project. Creates the directory, the `poli-page.json` manifest, `templates/`, `partials/`, `assets/{fonts,images}/`, `tailwind.css`, and `.gitignore`.

```bash
poli init my-invoices                                   # interactive: prompts to add a starter
poli init . --with-template showcase/invoice            # init in cwd + import an explicit starter
poli init my-app --with-template showcase/quote --template-name custom-quote
poli init my-app --source github:my-org/my-templates --with-template internal/cover
```

Run without `--with-template` in an interactive shell to be prompted for a collection, a template (with descriptions), and the destination template name in your project (default = source template name; press Enter to keep, or type a new name). In non-interactive shells (CI), the prompt is skipped and the project is created without a starter — pass `--with-template` explicitly when needed.

Flags:

- `--with-template <ref>` — pre-install a starter template, format `<collection>/<template>`. Skips the interactive prompt.
- `--template-name <name>` — override the imported template's destination name
- `--source <repo>` — source repo, format `github:<owner>/<repo>` (default: `github:poli-page/templates`); `<owner>` and `<repo>` are each one name of letters, digits, `.`, `_` and `-`, not `.` or `..`
  A source's collection and template names, and the `template`, `mock`, `fonts[].src` and `images[]` paths of its template manifests, must be relative paths of letters, digits, `.`, `_` and `-` segments (no `..`, no leading `.` or `/`), and each of its `styles[]` the name of a `.css` file; the first one that is not refuses the whole import before anything is written. No imported file is written outside the project or the cache, including through a symlink that is there when the import starts, and no file of the project (the template files, its style sheets, fonts, images, the files of `--starter` and its `poli-page.json`) is written through a symlink, even one that stays inside the project: each is written to a temp file and renamed into place; the paths are checked before the writes, so another process changing the project's folders during the import is not covered.
- `--no-cache` — bypass the 24-hour template cache

##### `--starter getting-started` — start from your org's getting-started project

```bash
poli init --starter getting-started            # writes ./getting-started
poli init --starter getting-started my-start   # writes ./my-start
```

Writes the whole `getting-started/` project of [`poli-page/templates`](https://github.com/poli-page/templates) (templates, mocks, `poli-page.json`, `tailwind.css`, fonts and images) into `dir` (default: `./getting-started`). The files come from the public templates repo — the same source your org's `getting-started` project was created from — nothing is downloaded from the cloud.

When you are logged in, the folder is linked to the **existing** `getting-started` project of your organization (it never creates a cloud project). Linking forgets the folder's [draft bases](#draft-bases), so the first `poli dev` or `poli sync` compares the starter with that project's draft and reports each file that differs as a [conflict](#conflicts) instead of sending the starter over it. If you belong to several organizations, pass `--org <slug>` (or pick one at the prompt). Logged out, or when the organization has no `getting-started` project, the starter is written unlinked and the command tells you how to link it (`poli login`, then `poli link`). When you are only a viewer on that project, it writes nothing and exits `5`: linking syncs the folder to the project's draft, which needs the developer role.

A non-empty target directory is refused unless you pass `--force`. Then:

```bash
cd getting-started
poli dev --no-preview        # sync each save to the cloud draft
poli publish --env sandbox   # publish the project to the sandbox environment
```

and re-run the dashboard snippet to see your change.

Piped, or with `--json`, it prints `{ starter, projectDir, link }` as JSON instead (`link` is `{ status: "linked", orgSlug }` or `{ status: "unlinked", reason }`) and never prompts. `<name>` is one top-level folder of the source (no `/`). Every file path in that folder must be made of letters, digits, `.`, `_` and `-` segments (dotfiles allowed, no `.` or `..` segment); the first one that is not refuses the starter before any file is fetched.

Flags: `--starter <name>`, `--org <slug>`, `--force`, `--json`, plus `--source` and `--no-cache` as above.

#### `poli clone <org>/<project> [dir]`

Write the cloud draft of an existing project into a new folder, linked to it and ready for `poli dev`. `<org>` and `<project>` are slugs, as in the editor's URL; `dir` defaults to the project slug.

```bash
poli clone acme/invoices              # writes ./invoices
poli clone acme/invoices my-invoices  # writes ./my-invoices
```

- The target must not exist, or be an empty directory (dot files such as `.git` are allowed). A symbolic link is refused. A dot file the draft has too, such as `.gitignore`, is never replaced: the clone stops before it writes any file (exit `2`).
- The target must not be inside a Poli Page project: when its parent folder, or any folder above it, holds a `poli-page.json`, the clone is refused (exit `2`) rather than nesting one project in another. When that project, or the target folder itself, already is a clone of `<org>/<project>`, it says so: run `poli sync` there instead.
- It needs `poli login` and edit access to the project: a project you can only view exits `5`; one that does not exist or that you cannot see exits `2`.
- Every path of the draft is checked before anything is written: a path outside the project file set, or one some systems cannot hold (`:`, a reserved name such as `con`, a name ending in `.` or a space), refuses the clone. A draft over 1000 files is refused too. Each file is streamed to disk and checked against its SHA-256, so a draft of any size the API allows clones without being held in memory.
- Every file is downloaded and checked against the size and SHA-256 the draft lists before the first write. Any failure removes what the clone wrote (the folder, when it created it), so you can run it again.
- A listing it refuses (an unsafe path, over the caps) or a download that fails or does not match exits `3`.
- The written `poli-page.json` gets the `cloud:` block, the folder is recorded as a [confirmed link](#confirmed-links), and every file gets its [draft base](#draft-bases): `poli dev` syncs it without asking and without overwriting anyone's change.
- Piped, or with `--json`, it prints `{ dir, orgSlug, projectSlug, files }`.

Stopping a clone while it writes the files (Ctrl-C) can leave a partial folder: delete it before you run `poli clone` again.

#### `poli new <name>`

Create a new template inside an existing project from a remote starter.

```bash
poli new invoice                                # interactive: prompts for collection/template
poli new invoice --from-template showcase/invoice
poli new quote --from-template structures/blank
```

Run without `--from-template` in an interactive shell to be prompted for a collection/template. If you decline the prompt (or run in CI without the flag), the command falls back to **`structures/blank`** — the minimal blank template — rather than erroring out. Pass `--from-template <coll>/<tpl>` to pick anything else explicitly.

When a font or image of the template would land on a project file with different content (say an `assets/images/logo.png` of another template), the command asks in a terminal (stdin and stdout TTYs): keep the project's file (the default), replace it with the template's, or, for a font, keep both (the template's is written under a numbered name, `inter-2.woff2`, and the manifest's font entry points to it). An image has only the first two: the template's HTML references it by its name. Without a terminal (CI, piped), it keeps the project's file and prints a warning. A file with the same content is never asked about. `poli init --with-template` does the same.

Flags:

- `--from-template <ref>` — collection/template. Skips the interactive prompt.
- `--source <repo>` — override the source
- `--no-cache` — bypass cache
- `--format <format>`, `--orientation <orientation>` — set the template's page format and orientation (see [Manifest format](#manifest-format)); an unknown value exits `2` before anything is imported

### Authentication commands

#### `poli login`

Opens your browser for the device authorization flow and stores the session token in the OS keychain (see [Where the session is stored](#where-the-session-is-stored)). The device request names the CLI (`X-Poli-Client: cli`), so the approval page shows which application asks. A login to another API origin deletes the keychain entry of the previous one.

It first prints the API host it logs into. The browser opens only an `https` page on the API's own site (`poli.page` or a subdomain; a local page when the API is local): any other verification URL the API sends is printed, not opened, and login exits `3`. A login not confirmed in the browser before the device code expires exits `4`. The API URL is stored in the credentials file only when you chose it: `--api-url`, your own `POLI_API_URL`, or the `apiUrl` an earlier login stored. A `poli-page.json` `cloud.apiUrl` is never stored.

#### `poli logout`

Deletes the keychain entry of the stored origin and the local credentials file, then revokes the session they held on the API origin that issued it (`POST /api/auth/sign-out`), so neither is left even if the revoke hangs or is interrupted. Once the editor shares the entry, this logs the editor out too. If the revoke fails (network error, API error, an origin the CLI does not trust), a warning says the session stays valid until it expires; the exit code is `0` either way. If the keychain will not give the token (locked), the session cannot be revoked and the same warning is printed. A credentials file the CLI cannot read (damaged, or of a later version) still gets the keychain entry of the API the command talks to deleted, and its session revoked. If the file cannot be deleted (for example a read-only `~/.polipage`), the CLI still tries to revoke the session (a failed revoke gets the same warning), an error asks you to delete the file by hand, and the exit code is `6`; a keychain entry that cannot be deleted is reported the same way (exit `6`).

#### `poli whoami`

Displays the active identity and organization. Calls `GET /v1/me` over hybrid auth (session or API key).

```bash
# Inside a linked project (session)
$ poli whoami
xavier@example.com @ acme (session, role=owner)

# Anywhere — fallback when no project is linked, lists the orgs the session can see
$ poli whoami
xavier@example.com (session, 2 organizations: acme, demo-corp)
  Run `poli link` inside a project to bind it to an organization.

# Inside a project linked to an organization you are not a member of (exit 5)
$ poli whoami
xavier@example.com (session, 2 organizations: acme, demo-corp)
This project is linked to other-org, which xavier@example.com is not a member of. Run `poli unlink`, then `poli link` to link it to one of your organizations, or `poli login` with another account.

# Programmatic (API key)
$ POLI_PAGE_API_KEY=pp_live_xxx poli whoami
pp_live_xxx…abcd @ acme (api-key, environment=live)

# A service key also shows its role (a session shows the member's role)
$ POLI_PAGE_API_KEY=pp_staging_xxx poli whoami
pp_staging_xxx…abcd @ acme (api-key, environment=staging, role=admin)
```

Flag: `--json` to dump the raw `/v1/me` payload (or, in `session-no-org` mode, `{ mode, user, orgs }`, where `user` is `{ email }`: the credentials file keeps no other identity). In a folder linked to an organization the session's user is not a member of (`403 NOT_A_MEMBER`), it prints the `session-no-org` shape with `linkedOrg: { slug, accessible: false }` added, and exits `5`.

### Cloud sync

#### `poli link`

Pick an organization, create the cloud project, and write the `cloud:` section into `poli-page.json` with the four fields the API needs (`orgSlug`, `orgId`, `projectSlug`, `projectId`). No API key is stored in the manifest: the file is safe to commit. It also records the folder as a [confirmed link](#confirmed-links) on this machine, so `poli dev` and `poli sync` sync it without asking, and forgets the folder's [draft bases](#draft-bases): linking never sends the folder over a draft.

The organization is the one `--org <slug>` names; an unknown or empty slug fails with exit `2`, listing your organizations. Without `--org`, an account with a single organization uses it, and one with several asks in a terminal; when it cannot ask (stdin or stdout not a TTY, e.g. in CI or a script), it exits `2`, listing the slugs, and tells you to pass `--org <slug>`.

```bash
poli link --org acme
poli link --org acme --access restricted   # only you (and the owners and admins) can see it
poli link --org acme --team design         # restricted to your team "design"
```

| Flag               | Meaning                                                                                              |
| ------------------ | ---------------------------------------------------------------------------------------------------- |
| `--org <slug>`     | Organization to link to, without a prompt.                                                            |
| `--existing`       | Link to the project of the same name if the organization already has one, without asking.            |
| `--project <slug>` | Link to the existing project of this slug (when its slug is not the one its name gives).             |
| `--access <mode>`  | `open` or `restricted`: the access of the project the link creates.                                   |
| `--team <slug>`    | Restrict the project the link creates to this team, one you belong to. Implies `--access restricted`. |

**Project access.** `--access` and `--team` apply only when `poli link` creates the project. Without either, no access is sent: the organization's setting for new projects applies, else the project is open to every member. A restricted project is visible only to the organization's owners and admins and to the members and teams granted access; when the created project is restricted, `poli link` adds the line `Access: restricted. Only the organization's owners and admins, and the members and teams granted access, can see it.` Restricting needs the Pro plan or above: below it, the API refuses with `PROJECT_ACCESS_REQUIRES_PRO` (exit `5`). These are refused with exit `2` before anything is written:

- an `--access` other than `open` or `restricted`, or `--team` with `--access open`, before any request;
- a `--team` that is not a team of the organization, or one you are not a member of (the message lists your teams);
- `--access` or `--team` when the organization already has the project: link without them, then change its access in the dashboard (project Access tab).

A project you can see may be one you are only a viewer on: linking syncs the folder to its draft, which needs the developer role, so `poli link` refuses it with exit `5` and writes nothing. A restricted project you cannot see is not listed, so `poli link` tries to create one of the same slug and the API refuses it: the command says the project may exist without being visible to you, and exits `3`. Ask an owner or admin of the organization for access, or rename the project (`project.name` in `poli-page.json`).

When the organization already has a project whose slug is the one `project.name` gives (say, a teammate's), `poli link` links to it instead of creating one. Its draft is someone's work, so it first names the project and organization and asks; a no leaves the folder unlinked (exit `1`). When it cannot ask (stdin or stdout not a TTY, e.g. its output piped), it refuses with exit `2` and writes nothing, unless you pass `--existing`, which links to that project without asking. In a script, pass both: `poli link --org <slug> --existing`. `poli init --starter` is not affected: it links only to the organization's existing starter project. Linking to an existing project sends nothing: the first `poli dev` or `poli sync` compares the folder with its draft, sends only the files the draft does not have, and reports each file that differs as a [conflict](#conflicts).

The slug `project.name` gives is the API's: accents dropped, lowercase letters and digits, every run of anything else one `-` (`Société Générale` gives `societe-generale`). For a project whose slug is not that one, name it: `poli link --org <slug> --project <project-slug>` links to that existing project without asking and never creates one. A slug that is none of the organization's projects you can see exits `2`; a project you are a viewer on exits `5`.

The new cloud project is created from the files [`poli publish`](#poli-publish) would send (regular files only, never a symlink), restricted to the templates and mocks the manifest names and `tailwind.css`. Right after creating it, `poli link` runs a first sync that sends the rest of the file set (partials, assets, text files) through the same path as `poli sync`; when that sync fails, the link is kept, the error is printed with `Run \`poli sync\` to send them.`, and the command exits with the sync's code. A template or mock file the manifest names that is not in that set (missing, symlinked, outside `templates/<name>/`, or under a `node_modules`, `.git`, `output`, `dist` or `.poli` folder, e.g. a template named `output`) fails the link before the project is created.

#### Confirmed links

A `cloud:` block can come with a cloned repository, and every sync writes to the cloud draft of the project it names. So `poli dev` and `poli sync` sync only a folder whose link you confirmed on this machine. The confirmed links are kept per user in `~/.polipage/links.json` (mode `0600`), keyed by the folder's real path and the project id; `poli link` and `poli init --starter` (when it links) write them, `poli unlink` removes the folder's. The first time you run `poli dev` or `poli sync` in a folder that is not there, or whose `projectId` changed, the command names the organization and project and asks once; a yes is recorded, a no stops the command before any sync. Without a terminal to ask in (stdin or stdout not a TTY), it refuses with exit `2`.

Before syncing, `poli dev` and `poli sync` also check with the API that the manifest's `orgSlug`, `orgId`, `projectId` and `projectSlug` all name the same project (sync writes to `projectId` in the `orgSlug` organization; render and publish address `projectSlug` with `orgId`). A manifest whose ids disagree, or whose `orgSlug` names none of your organizations, is refused before any write (exit `6`); `poli publish` with a session refuses it too. A `projectId` the organization no longer shows you, with no other of its projects named by `projectSlug`, is the project lost (deleted, or restricted without you): the command stops with `PROJECT_NOT_FOUND`, exit `2`, as when access is lost during a session.

#### Draft bases

Next to the confirmed links, `~/.polipage/draft-bases.json` (mode `0600`) keeps, per folder (its real path) and project id, the SHA-256 of each file's bytes as the draft and the folder last agreed on it, and the [conflicts](#conflicts) not resolved yet. Every sync sends each change with that base, and the API refuses the whole sync when a file changed in the draft since (someone else's change is never overwritten). `poli clone` writes the folder's bases; `poli link`, `poli init --starter` and `poli unlink` forget them. A linked folder with none (just linked, or linked by an older CLI) is reconciled by the next `poli dev` or `poli sync` before anything is sent: a file with the draft's bytes (for `poli-page.json`, the same content the API stores, whatever its formatting and `cloud:` block) gets its base, a file only the folder has is sent as new, and a file that differs, or one only the draft has, is a conflict. Deleting the file is safe: the next sync reconciles.

#### `poli unlink`

Removes the `cloud:` section from `poli-page.json`, even one whose ids are invalid, and forgets the folder's [confirmed link](#confirmed-links) and [draft bases](#draft-bases), so a `cloud:` block that comes back later (a pull, a checkout) is asked about again. Local files are preserved.

#### `poli dev --no-preview`

Syncs each save to the cloud draft, with no server, no browser and no render: [`poli dev`](#poli-dev-template)'s sync, start-up and conflict handling, for when the editor or another tool shows the result. It needs no TTY, so it runs in a script or next to another dev server. A template argument, `--port`, `--data` or `--no-open` with it exits `2`: they only configure the preview.

```bash
poli dev --no-preview
```

It syncs the same file set as [`poli publish`](#poli-publish), each file with its encoding (`base64` for assets, `utf8` otherwise), 300 ms after the last save. A file whose name some systems cannot hold (`:`, a reserved name such as `con`, a name ending in `.` or a space) is named once and never sent nor deleted. Network errors are retried with an exponential backoff (1s up to 30s), `503 ORGANIZATION_MIGRATING` after 5 seconds; other errors are shown and the next save retries. A sync answered `PROJECT_NOT_FOUND` (the project was deleted, or restricted without you) or `PROJECT_ROLE_REQUIRED` (your role on it was lowered) stops the command with that message, exit `2` or `5`, instead of failing on every save.

#### `poli sync`

Syncs the folder with its cloud draft once, and settles [conflicts](#conflicts). A folder with no [draft bases](#draft-bases) is reconciled first.

```bash
poli sync                                                    # send what changed since the last sync
poli sync --keep-mine -- templates/invoice/invoice.html      # settle a conflict with your file
poli sync --take-theirs -- tailwind.css                      # settle it with the draft's file
```

- `--keep-mine <path...>`: your files win: each is sent over the draft's (a file the draft deleted is sent as new, and a file you do not have is deleted from the draft).
- `--take-theirs <path...>`: the draft's files win: each replaces yours (for `poli-page.json`, the fields the API stores; your `cloud:` block and other keys stay), or your file is deleted when the draft deleted it. A file that changed again, in the draft or here, since the conflict was reported is not written and stays in conflict.
- Put `--` before the paths so none is read as a flag. Every path must be an open conflict: one that is not, or a path given to both flags, exits `2` with no flag applied.
- Conflicts left: printed with the two commands that settle them, exit `7`.
- Piped, or with `--json`, it prints `{ synced, conflicts, skipped }` (`synced`: the files sent; `conflicts`: `{ path, remoteSha256 }`, `remoteSha256` `null` when the draft deleted the file; `skipped`: `{ path, reason }`, the files of the set [left out](#poli-publish), `reason` one of `too-large`, `not-utf8`, `credential`, or `ignored` for a file `.gitignore` excludes; a folder it excludes is not walked).
- A template, partial or `poli-page.json` that names a file left out (an `<img poli-asset>`, a `<poli-icon>`, a font `src`), whether skipped or excluded by `.gitignore`, is listed after the sync with the reason, and the command exits `2`. Every other change is still sent.
- Network errors are retried 4 times (1, 2, 4 then 8 s apart), then it exits `3`, so a script or a CI job never hangs on a network that is down. Ctrl-C stops it between requests and during a wait, with exit `130` (`143` on SIGTERM), the shell's codes for an interrupted command; a second Ctrl-C exits at once.

#### Conflicts

A file changed both here and in the cloud draft since the last sync (by a teammate, the editor or another machine) is a conflict: nothing is overwritten, `poli sync` still sends every other change, and the file stays out of every sync until it is settled. A file whose bytes are the same on both sides is not one. A file found by the reconciliation of a folder with no [draft bases](#draft-bases) is said to differ from the cloud draft: nobody knows which side changed it.

- `poli dev` in a terminal asks for each file: **Keep mine**, **Take the cloud's** or **Skip for now** (left out for the session, listed in the status line and on the preview page). A file the draft has and this folder does not (deleted here, or never synced) is asked with **Keep mine (delete it from the draft)**, and **Skip for now** as the default.
- In the printed list, such a file is marked `(not in this folder: keep-mine deletes it from the draft)`.
- `poli dev` without a terminal (piped, `concurrently`, a Procfile) and `poli sync` print the files and the commands that settle them, then exit `7`:

```
1 file(s) changed both here and in the cloud draft since the last sync:
  templates/invoice/invoice.html
Keep your version:
  poli sync --keep-mine -- templates/invoice/invoice.html
Or take the cloud's:
  poli sync --take-theirs -- templates/invoice/invoice.html
```

### Live development

#### `poli dev [template]`

Live PDF preview server for template authors. On every save it syncs the
project to the cloud draft, renders the active template's draft to PDF through
`POST /v1/render/draft` with your signed-in session, and pushes a reload to every
connected browser over Server-Sent Events — no polling, no fixed delay. Draft
renders are session-only: every page carries a `DRAFT` watermark, they
are never stored as a document, and are not counted. `POLI_PAGE_API_KEY` plays no part: an API key
cannot render the draft.

```bash
poli dev                 # first template in the manifest
poli dev invoice         # start on a specific template
poli dev --port 8123     # pick the port
poli dev --no-open       # don't launch a browser
poli dev -d ./big.json   # render every template against your own data
```

| Flag                 | Default            | Meaning                                                    |
| -------------------- | ------------------ | ---------------------------------------------------------- |
| `-p, --port <n>`     | `7654`             | Port to bind on `127.0.0.1`. Walks upwards when it is busy. |
| `-d, --data <path>`  | the template mock  | JSON data file, same shape as `poli render -d`; saving it re-renders when it is inside the project. |
| `--no-open`          | opens the browser  | Skip launching a browser on start.                          |
| `--no-preview`       | preview            | Only sync: see [`poli dev --no-preview`](#poli-dev---no-preview). |
| `[template]`         | first in manifest  | Which template to show first.                               |

The draft renders in the first locale set, in the order the API and the
desktop editor use, so dates, numbers, amounts and `<poli-page-numbers />`
match a production render:

1. the data file's `locale` (the mock, or `--data`; in production, the render call's `locale`);
2. the template entry's `locale` (`templates[].locale`);
3. the manifest's top-level `locale`;
4. the organization's default locale, asked once per session and skipped
   without a word when it cannot be read (offline, a server error or a rate
   limit: asked again on the next render);
5. `en-US`.

A `locale` in the data file that is not a string is ignored.

The served page gives you:

- **A template switcher.** By default the view *follows the most recently
  changed template*: a save under `templates/<name>/` makes `<name>` the active
  one. When a batch touches several templates, the one with the newest mtime
  wins. A change to a file that no single template owns — a shared partial,
  `tailwind.css`, an asset, or `poli-page.json` — belongs to all of them and so
  moves nothing: the current template stays on screen and is re-rendered.
- **A pin.** Click *Pin* to freeze the view on the current template so an
  unrelated save cannot yank you away. Unpin to follow again.
- **The real PDF.** Every render is the actual PDF of the draft — pagination,
  page breaks, fonts — shown in the browser's PDF viewer and reloaded after each
  successful sync. There is no separate HTML preview mode.
- **An error overlay.** A failed compile or render is shown with its message
  (and `file:line:column` when the engine reports a position) on top of the last
  good PDF, which stays visible behind it. A render error clears on the next
  successful render; a failed sync stays shown until a sync succeeds, even when
  a render succeeds in between (the cloud draft is still out of date).

Notes:

- **No TTY required.** `poli dev` is a server and runs happily with its stdout
  piped, so you can compose it into your own dev script:

  ```json
  { "scripts": { "dev": "concurrently \"poli dev --no-open\" \"vite\"" } }
  ```

- It syncs only a [confirmed link](#confirmed-links). In a terminal the first
  run in a cloned folder asks first; piped, an unconfirmed folder is refused
  with exit `2`: run `poli dev` once in a terminal, or `poli unlink`, then `poli link`.
- It binds to `127.0.0.1` only — the rendered draft is never exposed to the
  local network.
- Only its own page can change the view: a `POST` from another site (or from
  any client that sends neither `Sec-Fetch-Site: same-origin` nor the server's
  own `Origin`) gets a `403`, and no other site can frame the page.
- On start it sends the files changed since the last sync, including those
  changed while it was stopped, so the first render reflects your local files.
  A folder with no [draft bases](#draft-bases) is reconciled first: nothing is
  sent over the draft, and each file that differs is a [conflict](#conflicts).
- Failures are surfaced, not fatal: a render that errors, a rejected sync, a
  broken `poli-page.json`, or a dropped connection leave the server up and the
  page serving. Losing access to the project is the exception: a sync answered
  `PROJECT_NOT_FOUND` or `PROJECT_ROLE_REQUIRED` stops `poli dev` with that
  message (exit `2` or `5`), since no later sync could succeed.
- `Ctrl-C` (or `SIGTERM`) closes the watcher, every SSE connection, and the
  port.

### Environments

#### `poli publish`

Publishes the local project, the files on disk, to an environment of your organization: `POST /v1/projects/<projectSlug>/publish`, with a service key in `POLI_PAGE_API_KEY` when one is set (see below), or else with your `poli login` session and the manifest's `cloud.orgId`; with a session, a manifest whose `cloud` ids do not all name the same project is refused before the upload (exit `6`, see [confirmed links](#confirmed-links)), and a project the organization no longer shows you stops it with `PROJECT_NOT_FOUND` (exit `2`). The environment's copy of the project is replaced in place. There is no rollback: to go back, check out the earlier state from your own version control and publish again.

```bash
poli publish --env sandbox
poli publish --env live -m "Invoice footer fix"
poli publish --env live --yes      # protected environment, no prompt (scripts)
```

| Flag                   | Meaning                                                                                   |
| ---------------------- | ----------------------------------------------------------------------------------------- |
| `--env <name>`         | Required. The target environment; there is no default, and `draft` is not an environment. |
| `-m, --message <text>` | Kept in the publish log with the date, author and bundle hash. 500 characters at most.     |
| `-y, --yes`            | Publish to a protected environment without the confirmation prompt.                       |
| `--json`               | Print the API response as JSON (also the default when stdout is not a TTY).                |

- **Environment names** are 1-20 characters: lowercase letters, digits and single inner hyphens, starting with a letter. A name that breaks this rule is refused before any call (exit `2`). An environment that does not exist in the organization is refused with the list of the ones that do (exit `2`).
- **The bundle** is the project file set: `poli-page.json`, `tailwind.css`, the `.html`, `.json` and `.css` files under `templates/<slug>/`, the `.html` files under `partials/`, the `.png`, `.jpg`, `.jpeg`, `.gif`, `.webp` and `.svg` files under `assets/images/` and `assets/icons/` (the image types the engine renders), the `.woff2`, `.woff`, `.ttf` and `.otf` files under `assets/fonts/`, extensions in any letter case, and the project's text files: `.gitignore`, `.prettierrc*`, `.prettierignore` and `.editorconfig` at the root, `*.md` anywhere outside `templates/`, `partials/` and `assets/`, and `*.txt` and `*.json` at the root and under `docs/`. A file of another type under `assets/images/` or `assets/icons/` is left out with a warning that names it (but not `.gitkeep`, `.keep`, `.DS_Store`, `Thumbs.db` or `desktop.ini`), and so is every `node_modules/`, `.git/`, `output/`, `dist/` and `.poli/` directory at any depth, every other dot folder outside `templates/`, `partials/` and `assets/`, and every name with `credential`, `secret` or `service-account` in it, or ending in `.key.json`. Assets are sent base64-encoded, every other file as UTF-8. A message over 500 characters is refused before any call (exit `2`).
- **`.gitignore`.** The root `.gitignore` is honoured: a file or folder it excludes is never sent, in `poli publish`, `poli link`, `poli dev` or `poli sync`.
- **Files left out with a warning.** A file over 10 MiB (`too-large`), a text file that is not valid UTF-8 (`not-utf8`), or a text file whose content holds a service-account key (`credential`) stays on disk only, with a warning that names it once. A template, partial or `poli-page.json` that names such a file, or a file `.gitignore` excludes, fails `poli publish` before any call (exit `2`), and `poli dev` shows the error instead of the preview.
- **Limits.** More than 1000 files fail the command before any call (exit `2`), with `Remove some, or leave them out with .gitignore.` The project's total size is checked by the API against your plan: `PROJECT_TOO_LARGE` prints the size and the cap, and exits `2`.
- **Large bundles.** A bundle over 5 MiB (3 MiB for a sync) is sent as a staged upload: each file goes straight to storage through a presigned URL (4 at a time, 4 minutes each, the URLs asked again once if they expire), then the publish names them by SHA-256. A file the environment or the draft already has with the same bytes is not uploaded again. `poli-page.json` is always sent inline.
- **Protected environments** (`live` by default) accept a publish only with the maintainer role on the project: an owner or admin of the organization, or a member with maintainer access on the project. In a terminal, `poli publish` asks for confirmation first; without a TTY it needs `--yes`. `CI=true` does not stand in for `--yes`. Without the role, the API refuses with `ENVIRONMENT_PROTECTED` (exit `5`).
- **With a service key** (`POLI_PAGE_API_KEY`; the key wins over a `poli login` session when both are there): the CLI calls `GET /v1/me`, then publishes to the manifest's `cloud.projectSlug` with no organization header, since the key carries its organization. `--env` must name the key's own environment, or the publish is refused before any upload, naming it (exit `2`). When the manifest has a `cloud.orgId`, the key must belong to that organization (the one `GET /v1/me` names), or the publish is refused before any upload, naming both organizations (exit `2`): the key would otherwise publish to a project of the same slug in its own organization. A standard key is refused with "Standard API keys can only render. Use a service key or `poli login`." (exit `5`); with a session stored, the standard-key, `--env` and organization refusals all say to unset `POLI_PAGE_API_KEY` to use the session instead. There is no prompt and no environment check on the CLI side: the API applies the protected-environment rule, and a service key without the `admin` role gets `ENVIRONMENT_PROTECTED` (exit `5`).
- **One publish at a time** per project and environment: while one runs, a second gets `PUBLISH_IN_PROGRESS` (exit `3`). It is not retried; run it again once the first one is done.

On success it prints the environment, the project, the short bundle hash, the file count, the publish log id and the credential used (`POLI_PAGE_API_KEY` or `session (poli login)`).

#### `poli env list`

Lists your organization's environments, with your `poli login` session (any member of the organization can run it).

```bash
poli env list                # in a linked folder: the project's state in each environment
poli env list --org acme     # elsewhere, or for another organization
poli env list --json
```

| Flag           | Meaning                                                                                     |
| -------------- | ------------------------------------------------------------------------------------------- |
| `--org <slug>` | The organization to list. Default: the linked project's organization, else your only one.   |
| `--json`       | Print the API response as JSON (also the default when stdout is not a TTY).                  |

In a linked folder, each environment shows whether it is protected and read-only, whether the project is published there, and the project's last publish in it: its status (`succeeded`, `in-progress`, or `failed` with the API's error code), its date (UTC), its author, its short bundle hash and its message, or `not published`. The last publish is the latest attempt, so a failed one shows even when an earlier publish is still the one served.

```
Environments of acme, project invoices:

  ENVIRONMENT  PROTECTED  READ-ONLY  PUBLISHED  LAST PUBLISH
  sandbox      no         no         yes        succeeded  2026-10-26 10:00 UTC  Ada Lovelace  0123456789ab  Invoice footer fix
  live         yes        no         no         not published
```

Outside a linked folder, or with `--org` naming another organization, it lists the organization's environments with their protected and read-only flags and how many projects are published in each (`PROJECTS`). When you belong to several organizations and no project is linked, `--org` is required: without it the command exits `2` and lists your organizations' slugs. An environment is read-only when the organization's plan no longer covers it.

#### `poli env remove-project <environment>`

Removes the linked project from an environment: the environment's copy of the project is deleted, and the documents rendered from it are kept. The draft and the other environments are untouched, nothing is written to the publish log, and renders of the project in that environment then get `PROJECT_NOT_IN_ENVIRONMENT` until a later `poli publish --env <environment>` adds it back. It needs the maintainer role on the project: an owner or admin of the organization, or a member with maintainer access on the project, in every environment.

```bash
poli env remove-project staging          # asks you to type the project slug
poli env remove-project staging --yes    # scripts: no prompt
```

| Flag        | Meaning                                                                            |
| ----------- | ---------------------------------------------------------------------------------- |
| `-y, --yes` | Remove without typing the project slug to confirm.                                 |
| `--json`    | Print `{ org, project, environment }` (also the default when stdout is not a TTY). |

- **Confirmation.** In a terminal, you type the project slug (`cloud.projectSlug` in `poli-page.json`); anything else aborts and nothing is sent. Without a TTY the command needs `--yes` and otherwise exits `2`; `CI=true` does not stand in for `--yes` here.
- **Errors.** Without the maintainer role on the project, the API answers `PROJECT_ROLE_REQUIRED` (exit `5`, maintainer role required). A project that does not exist or that you cannot access (`PROJECT_NOT_FOUND`) exits `2`. A project that is not published in the environment (`PROJECT_NOT_IN_ENVIRONMENT`) or an environment the organization does not have (`ENVIRONMENT_NOT_FOUND`) exits `2`. While a publish or another removal of the same project and environment runs (`PUBLISH_IN_PROGRESS`), while the project is being transferred (`TRANSFER_IN_PROGRESS`), or when the environment is read-only (`ENVIRONMENT_READ_ONLY`), it exits `3`.

### Render

#### `poli render <spec>`

Render a template against the cloud engine. The `<spec>` is either the bare template `name` (the draft) or `name@<environment>` (what is published in that environment).

- **The draft** (`name`, or `name@draft`) renders through `POST /v1/render/draft` and needs a `poli login` session: an API key never renders the draft. The API answers the PDF itself, which the CLI writes locally. Every page carries a `DRAFT` watermark. Nothing is stored or counted, so there is no document and `--no-download` is refused.
- **An environment** (`name@<environment>`) renders through `POST /v1/render` with `environment: <environment>`. Every such render produces a stored document (api-spec §11.3): the CLI receives a JSON descriptor (`documentId`, `presignedPdfUrl`, `expiresAt`, `storage`, `deleteAfter`, `environment`, `diagnostics`, …), then fetches the URL and writes the PDF locally; pass `--no-download` to skip that step. With an API key, the environment must be the key's own; another one is refused before any call, naming the key's environment.

```bash
poli render invoice                                          # the draft (session), downloads PDF
poli render invoice@sandbox                                  # what is published in sandbox
poli render invoice@production --data ./mock.json            # an environment + custom data
poli render invoice -o ./out/invoice.pdf                     # custom path
poli render invoice@sandbox --no-download                    # JSON descriptor only
```

Spec rules:

- `name` → renders the draft (equivalent to `name@draft`).
- `name@<environment>` → an environment name: 1-20 characters, lowercase letters, digits and single inner hyphens, starting with a letter. `draft` is not an environment name: `name@draft` means the draft. Versions are gone: `name@1.2.3` and `name@latest` are refused with a pointer to `name@<environment>` (exit code `2`).

Flags:

- `--data <file>` — JSON data overrides the mock
- `-o <file>` — output PDF path. Incompatible with `--no-download`. Without it the PDF goes to `output/<name>/<format-orientation>/<name>.pdf` in the project, which is refused if it is a symlink or resolves outside the project through one; the PDF is written to a temp file and renamed into place. `-o` is written as given
- `--no-download` — skip the presigned URL fetch (CI/CD pipelines). Environment renders only
- `--json` — force JSON output even in a TTY

With `--json` (or piped), an environment render prints the API descriptor plus `outputPath`; a draft render, which has no descriptor, prints `{ "template", "environment": "draft", "outputPath" }`.

Errors:

- `404 PROJECT_NOT_IN_ENVIRONMENT` — the project was never published there: run `poli publish --env <environment>`. Exit code `2`.
- `404 ENVIRONMENT_NOT_FOUND` / `404 TEMPLATE_NOT_FOUND` — the environment does not exist, or the published copy has no such template. Exit code `2`.
- `503 PUBLISH_IN_PROGRESS` — a publish of that project and environment is running: the CLI waits `Retry-After` and retries once, then exits `3`.

[Output rules](#output-conventions) apply: in a TTY you see only the `✓` line, in a pipe you see only the JSON descriptor, with `--json` you always see the JSON. Pipelines stay clean:

```bash
$ DOC_ID=$(poli render invoice@sandbox | jq -r '.documentId')
$ poli documents thumbnails "$DOC_ID" --short-side 400
```

The success line (TTY) names what was rendered, and says `billed` when the render counts:

```
✓ Rendered invoice@production (billed) → ./output/invoice/a4-portrait/invoice.pdf
✓ Rendered invoice@sandbox → ./output/invoice/a4-portrait/invoice.pdf
✓ Rendered invoice@draft → ./output/invoice/a4-portrait/invoice.pdf
```

An environment render also prints a `Storage:` line: see [Ephemeral and permanent documents](#ephemeral-and-permanent-documents).

Counter:
- the draft → never counted, watermarked `DRAFT`
- `sandbox` → free, never counted, watermarked `SANDBOX`
- every other environment → counts in the monthly quota

#### `poli preview <name@environment>`

Preview a template as published in an environment, as HTML, through `POST /v1/preview` (api-spec §11.16): the same body as an environment render, but the API answers the preview-mode HTML instead of storing a document. Nothing is stored and nothing is counted, in any environment; `sandbox` stays watermarked. It takes a `poli login` session or an API key; with a key, the environment must be the key's own. The draft has no preview: `poli preview invoice` (or `invoice@draft`) is refused (exit `2`) with a pointer to `poli render invoice` and `poli dev`, which render the draft as a PDF.

```bash
poli preview invoice@sandbox                       # writes the HTML and opens it
poli preview invoice@live --data ./mock.json       # custom data
poli preview invoice@live -o ./invoice.html --no-open
poli preview invoice@live --json | jq -r '.html'   # the HTML on stdout, no file
```

Without `-o` the HTML goes to `output/<name>/<format-orientation>/<name>.preview.html` in the project, which is refused before the call if it is a symlink or resolves outside the project through one; `-o` is written as given. The written file carries the same Content-Security-Policy meta as [`poli documents preview`](#poli-documents-preview-id). With `--json` (or piped) nothing is written or opened, and the CLI prints `{ "template", "environment", "html", "totalPages" }`. In a TTY:

```
✓ Previewed invoice@live → ./output/invoice/a4-portrait/invoice.preview.html (2 pages)
```

Errors are those of `poli render name@<environment>`, without the quota ones a preview cannot reach.

### Documents

Documents are the cloud-stored output of every `poli render name@<environment>` invocation (or the same render endpoints called via the SDK or REST API); a draft render (`poli render name`) is never stored. The CLI lets you inspect, delete, and re-derive thumbnails or preview HTML from them.

There is intentionally **no `poli documents list`** — your application is responsible for tracking the `documentId` values it cares about.

#### Ephemeral and permanent documents

A stored document is **ephemeral** (deleted for good 15 minutes, 1 hour, 24 hours or 7 days after its render) or **permanent**. The storage policy of its project in its environment decides, when the document is rendered: a later change of policy does not move an existing document. Policies are set in the dashboard; the CLI only shows the result. `poli render name@<environment>` and `poli documents get` print it, in local time:

```
  Storage: ephemeral, deleted after 4/22/2026, 2:32:18 PM
  Storage: permanent
```

With `--json`, read `storage` (`ephemeral` or `permanent`) and `deleteAfter` (`null` for a permanent document). `expiresAt` is something else: the end of the presigned URL, 15 minutes at most.

When the document is deleted in less than 5 minutes, a `⚠` line on stderr says to download it now; the exit code stays `0`.

Once a document has expired or was deleted, `get`, `preview` and `thumbnails` print `Document <id> expired or was deleted.` and exit `2`. For a permanent document whose files your organization keeps in its own bucket after a delete, they print `Document <id> was deleted from Poli Page; its files are still in your own storage.` instead. `proof` and `verify` still answer for such a document.

#### `poli documents get <id>`

Returns the document JSON descriptor — the shape `poli render name@<environment>` prints, without the render's `diagnostics`. The summary shows the environment the document was rendered in. Output rules: in a TTY you see only the human-readable summary; in a pipe you see only the JSON descriptor; `--json` forces JSON. The CLI never downloads the PDF — `curl` the `presignedPdfUrl` or hand it to the browser yourself.

```bash
poli documents get doc_abc123
poli documents get doc_abc123 | jq '.presignedPdfUrl'   # pipe-friendly
```

#### `poli documents delete <id>`

Deletes a document: Poli Page no longer serves it, and its files are deleted, unless your organization stores documents in its own bucket and keeps them there. Idempotent: returns success if already deleted. Confirmation unless `--yes`.

#### `poli documents thumbnails <id>`

Regenerate page thumbnails from the document's stored canonical HTML. Does not count in the monthly PDF quota, but shares the rate limits of renders. Free tier returns `403 THUMBNAILS_NOT_AVAILABLE`.

```bash
poli documents thumbnails doc_abc123 --short-side 400
poli documents thumbnails doc_abc123 --pages 1,3 --format jpeg --quality 85
poli documents thumbnails doc_abc123 -o ./out
```

Flags: `--short-side`, `-f/--format png|jpeg`, `-q/--quality`, `--pages 1,3`, `-o/--output`, `--json`.

`--short-side` is the short side of every page in pixels, whatever its orientation (50 to 2000, default 400); the long side follows the proportions of the page. `-w/--width` is its deprecated name: it prints a warning on stderr, and both together are refused (exit `2`).

The default folder is `./output/thumbnails/<id>/`, with `page-<n>.<ext>` files. The `<id>` must be letters, digits, `.`, `_` and `-`, starting with a letter or digit, without `..`; another one is refused before any request (exit `2`). A page number from the API that is not a positive integer refuses the whole set before anything is written. A default file that is a symlink, or resolves outside the current directory through one, refuses the whole set before any page is written; `-o` is written as given.

#### `poli documents preview <id>`

Fetch the stored canonical HTML re-wrapped as preview-mode (free, no quota cost). Default writes the file at `./output/documents/<id>.preview.html` and opens the browser: the `<id>` is checked as for `thumbnails` before any request, and that file is refused if it is a symlink or resolves outside the current directory through one (`-o` is written as given). The written file carries a Content-Security-Policy meta that blocks scripts, network loads, form submissions and `<base>` (inline styles and `data:` images and fonts still render; a `<meta http-equiv="refresh">` in the HTML can still navigate away, which CSP cannot block; a second meta turns off DNS prefetching of hyperlinks, which CSP does not cover, but a `<link rel="dns-prefetch">` can still resolve its hostname); `--json` prints the HTML as received.

```bash
poli documents preview doc_abc123
poli documents preview doc_abc123 --no-open
poli documents preview doc_abc123 -o ./preview.html
```

#### `poli documents proof <id>`

Fetches the integrity proof of a document (free, no quota cost): its state, generation date, pages, size, the SHA-256 of the PDF, the hash of the data it was rendered from, the hash of the published project files it was rendered with, and the engine version. A hash that was not recorded prints `(not recorded)`. A deleted or expired document still has its proof.

```bash
poli documents proof doc_abc123
poli documents proof doc_abc123 -o proof.jws          # also write the signed proof
poli documents proof doc_abc123 --json | jq '.proof.hashes.pdfSha256'
```

`-o <file>` writes the proof as a compact JWS (ES256), the token alone with no trailing newline. Any JOSE library verifies it offline against the public keys at `https://api.poli.page/.well-known/jwks.json`. `--json` prints `{ proof, jws }` as the API sent it.

What the proof shows: a file with this SHA-256 is byte-identical to the one Poli Page generated at that date, according to Poli Page. It is not an electronic signature and not a qualified timestamp.

A document generated before hashes were recorded has no proof: exit `2`. If the proof cannot be signed right now (`503 PROOF_SIGNING_UNAVAILABLE`), the command exits `3`: run it again.

#### `poli documents verify <file>`

Tells whether a local PDF is a document of your organization, unchanged since its generation. The file is hashed on your machine and only its SHA-256 is sent: the PDF never leaves it.

```bash
poli documents verify invoice.pdf
poli documents verify invoice.pdf --data invoice.json
poli documents verify invoice.pdf --json | jq '.matches[0].documentId'
```

Each match shows the document ID, project, template, environment, generation date and state (`available`, `deleted`, `expired`). Only documents you can read are found: one in a project you have no access to answers like an unknown file. A file changed after its generation (signed, compressed, merged with another) no longer matches.

`--data <file.json>` also checks the data the document was rendered from. The JSON file is hashed locally in canonical form (RFC 8785: key order and whitespace do not matter) and compared with the hash recorded for each match, which is shown as `matches`, `differs` or `not recorded`. The file is hashed as it is: pass the object that was sent as `data`, not a mock file that wraps it in `{ "locale": ..., "data": ... }`.

`--json` prints `{ sha256, matches, dataSha256? }`; with `--data`, each match also has `dataMatches` and `recordedDataSha256` (`null` when none was recorded).

Exit codes: `0` when at least one document matches (and, with `--data`, the data matches every one of them); `1` when none matches or a data hash differs or was not recorded; `2` when the file or the data file cannot be read, or the data file is not JSON.

---

## Manifest format

`poli-page.json` is the per-project manifest. Committed to git (no secrets).

```jsonc
{
  "project": {
    "name": "my-invoices"
  },
  "locale": "fr-FR",
  "fonts": [
    {
      "family": "Inter",
      "src": "assets/fonts/Inter.woff2",
      "weight": 400
    }
  ],
  "templates": [
    {
      "name": "invoice",
      "template": "invoice.html",
      "mock": "invoice.json",
      "format": "A4",
      "orientation": "portrait",
      "locale": "en-GB"
    }
  ],
  "cloud": {
    "orgSlug": "acme",
    "orgId": "0e89d99e-1516-4b48-baa1-f49e660ad1c1",
    "projectSlug": "invoices",
    "projectId": "8274f64d-4ea2-4f96-b596-5727a7b17268"
  }
}
```

Each `templates[]` entry is checked when the manifest is read, and a bad value fails with the field it is in (`templates[0].mock: …`):

- `name` — the template's folder under `templates/`: lowercase letters, digits and inner `-`.
- `template`, `mock` — paths relative to `templates/<name>/`, made of segments of letters, digits, `.`, `_` and `-`, each starting with a letter or digit (no `..`, absolute path, `\`, `?`, `#` or `%`). The files are read only when they resolve inside the project, symlinks included.
- `format` (default `A4`) — one of `A3`, `A4`, `A5`, `A6`, `B4`, `B5`, `Letter`, `Legal`, `Tabloid`, `Statement`, `Executive`, `Folio`, in any letter case.
- `orientation` (default `portrait`) — `portrait` or `landscape`, in any letter case.
- `locale` (optional) — the template's render locale, see below.

`locale`, at the top level (the project's) and in a `templates[]` entry, is a BCP 47 language tag of at most 35 characters (`en-US`, `fr-FR`, `zh-Hant-TW`); any other value makes the manifest invalid (`Invalid poli-page.json — templates[0].locale: expected a BCP 47 language tag …`), as the API refuses it on a publish or a draft sync. A render takes the first locale set: the render call's (the mock's `locale` for [`poli dev`](#poli-dev-template)), the template entry's, the project's, the organization's default, then `en-US`.

The `cloud:` block is written by `poli link`, removed by `poli unlink`. **No API keys here** — the credentials file (or `POLI_PAGE_API_KEY`) carries the secret.

`cloud.orgId` and `cloud.projectId` must be UUIDs (8-4-4-4-12 hex digits): any other value makes the manifest invalid (`Invalid poli-page.json — cloud.projectId: must be a UUID`, from every command that reads it), so a hand-edited id cannot change the API path the CLI calls with your session. `poli unlink` still removes such a block, and `poli init --starter` ignores the starter's own `cloud:` block. A `cloud.projectSlug` of `.` or `..` is refused by `poli publish` (`Invalid project ID.`).

A manifest from before environments may still carry `project.version` or `cloud.track`. Both are ignored, and dropped the next time the CLI writes the file (`poli link`, `poli unlink`, `poli new`).

---

## Configuration

### Environment variables

| Variable             | Effect                                                                                                                                                                                                                                          |
| -------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POLI_PAGE_API_KEY`  | Single env var for any API key in CI/CD: `pp_<environment>_` followed by 32 lowercase hex characters, checked in full before any call. The key renders only its own environment; a service key also publishes to it. **Precedence**: when a credentials file is also present, the key wins for `whoami`, `publish`, `render` and `documents`. |
| `POLI_API_URL`       | Override the API base URL (precedence: `--api-url` flag → `POLI_API_URL` → `poli-page.json` `cloud.apiUrl`, when allowed (see below) → `~/.polipage/credentials` `apiUrl` → default `https://api.poli.page`). The URL must be an origin only (no user, path, query or hash) on `https://poli.page` or `https://*.poli.page`; anything else exits `2` before any request. `poli-page.json` `cloud.apiUrl` is ignored, with a warning, unless it equals the stored `apiUrl` or the default: a cloned folder cannot choose where your credentials go. A session is only sent to the API origin that issued it; log in again to use another one. |
| `POLI_ALLOW_INSECURE_API` | Set to `1` to allow a local API URL (`http://localhost`, `http://127.0.0.1`), like `--allow-insecure-api`. |
| `NO_COLOR`           | Disable ANSI colors (Unix standard).                                                                                                                                                                                                            |
| `CI`                 | Not read. `CI=true` is not consent: without a TTY, a prompt needs `--yes`.                                                                                                                                                                       |

### Common flags

- `--api-url <url>` — override the API base URL for one invocation (a Poli Page origin; see `POLI_API_URL`)
- `--allow-insecure-api` — allow a local API URL (`localhost`, `127.0.0.1`) for one invocation
- `-y` / `--yes` — skip confirmation prompts
- `-h` / `--help` — show help for any command or sub-command
- `-v` / `--version` — print the CLI version and exit

### Output conventions

Every command that returns a payload (renders, descriptors, publishes) follows the same output rule:

| Context | Stdout |
| ------- | ------ |
| TTY (interactive terminal), no `--json` | Human-readable summary |
| Pipe / redirect / CI (stdout not a TTY) | JSON |
| `--json` flag (any context) | JSON |

Either the summary **or** the JSON — never both at once. Errors always go to stderr with a clear message.

Commands that take this contract: `render`, `preview`, `documents get`, `documents preview`, `documents thumbnails`, `documents proof`, `documents verify`, `whoami`, `publish`, `env list`, `env remove-project`, `init --starter`, `clone`, `sync`.

Imperative commands (`init` without `--starter`, `new`, `link`, `unlink`, `logout`, `documents delete`, `login`) don't have a JSON payload to forward: they just acknowledge with a `✓` line on success.

---

## Exit codes

| Code | Meaning                                                                                                |
| ---- | ------------------------------------------------------------------------------------------------------ |
| `0`  | Success                                                                                                |
| `1`  | Recoverable inconsistency (already linked; `documents verify` found no matching document, or the data does not match) |
| `2`  | Invalid usage (bad args, template not found, project not published in that environment, `PROJECT_NOT_FOUND`, a document that expired or was deleted, non-TTY context where TTY is required) |
| `3`  | Network / API error (timeout, 5xx, unspecified 4xx)                                                    |
| `4`  | Not authenticated: run `poli login` or set `POLI_PAGE_API_KEY`; or the API answered `MISSING_API_KEY`, `INVALID_API_KEY` or `API_KEY_EXPIRED`; or the session ended; or the action needs the dashboard (`DEVICE_SESSION_NOT_ALLOWED`); or `poli login` timed out |
| `5`  | Not authorized (insufficient role, protected environment, `PROJECT_OUT_OF_SCOPE`, `PROJECT_ROLE_REQUIRED`, `PROJECT_ACCESS_REQUIRES_PRO`, `THUMBNAILS_NOT_AVAILABLE`, `NOT_A_MEMBER`, an organization in payment grace, cancelled, or scheduled for deletion, an account scheduled for deletion) |
| `6`  | Invalid local state (no project, invalid `poli-page.json`, project not linked, empty folder where required, a credentials file or keychain entry `poli logout` cannot delete) |
| `7`  | Conflict: files changed both here and in the cloud draft, not settled (see [conflicts](#conflicts))     |

These map to the centralised `ExitCode` constants in `src/exit-codes.ts`. Every handler routes errors through `errorToExitCode(err)`.

---

## CI / CD

### Publish from CI with a service key

```yaml
# .github/workflows/publish.yml
name: Publish templates

on:
  push:
    branches: [main]

jobs:
  publish:
    runs-on: ubuntu-latest
    env:
      POLI_PAGE_API_KEY: ${{ secrets.POLI_PAGE_SERVICE_KEY }}   # a service key for `live`
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: '22'
      - run: npm install -g @poli-page/cli
      - run: poli publish --env live -m "Deploy ${{ github.sha }}"
```

The workflow runs in the linked project folder (the one with `poli-page.json` and its `cloud` block). The key decides the environment: `--env` must name it. `live` is protected, so the service key needs the `admin` role.

### GitHub Actions

```yaml
# .github/workflows/render.yml
name: Render PDFs

on: workflow_dispatch

jobs:
  render:
    runs-on: ubuntu-latest
    env:
      POLI_PAGE_API_KEY: ${{ secrets.POLI_PAGE_API_KEY }}
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: '22'
      - run: npm install -g @poli-page/cli
      - run: poli render invoice@live -o ./artifacts/invoice.pdf
      - uses: actions/upload-artifact@v4
        with:
          name: invoice-pdf
          path: ./artifacts/invoice.pdf
```

The key decides the environment: a `pp_live_…` key renders `invoice@live` and nothing else. A standard key is enough to render; a service key also works, and rotating either one does not log out any developer.

### GitLab CI

```yaml
render:
  image: node:22-alpine
  variables:
    POLI_PAGE_API_KEY: $POLI_PAGE_API_KEY
  script:
    - npm install -g @poli-page/cli
    - poli render invoice@live -o invoice.pdf
  artifacts:
    paths:
      - invoice.pdf
```

### Vercel / Netlify build hook

```bash
# In a build script
npm install -g @poli-page/cli
POLI_PAGE_API_KEY=pp_live_xxx poli render homepage-pdf@live -o ./public/welcome.pdf
```

A service key has a **fixed role and environment** from its creation. The CLI does not try to switch them — the API enforces the permissions.

---

## Troubleshooting

### `Not logged in. Run \`poli login\` or set POLI_PAGE_API_KEY.`

Either run `poli login` interactively, or export `POLI_PAGE_API_KEY` for CI use. Exit code `4`.

### `POLI_PAGE_API_KEY must be a Poli Page API key: \`pp_<environment>_…\`...`

You set the variable but its value is not a whole key: `pp_`, the environment name, `_`, then 32 lowercase hex characters. Copy the key again, or create one from the dashboard's API keys page. If you are logged in, the key wins over your session while it is set, so a malformed key is refused even then (the message then says so): fix it, or unset `POLI_PAGE_API_KEY` to use the session. Exit code `4`.

### `Standard API keys can only render. Use a service key or \`poli login\`.`

`poli publish` with `POLI_PAGE_API_KEY` set to a standard key. Only a service key, or a `poli login` session, can publish. If you are already logged in, the key wins over your session while it is set (the message then says so): unset `POLI_PAGE_API_KEY` to publish with the session. Exit code `5`.

### `This service key publishes to "<a>" only, not "<b>"...`

A service key publishes into its own environment only. Pass `--env <a>`, or use a service key for `<b>`. If you are logged in, the key wins over your session while it is set (the message then says so): unset `POLI_PAGE_API_KEY` to publish with the session. Exit code `2`.

### `This API key belongs to organization "<name>" (<slug>, <id>), but this folder is linked to organization "<slug>" (<id>)...`

`poli publish` with `POLI_PAGE_API_KEY` set to a key of another organization than the manifest's `cloud.orgId`. Since a key publishes to `cloud.projectSlug` in its own organization, the CLI refuses before any upload rather than publish to a same-slug project there. Use a service key of the linked organization, or, if the folder belongs to the key's organization, run `poli unlink`, then `poli link`. If you are logged in to the linked organization, the key wins over your session while it is set (the message then says so): unset `POLI_PAGE_API_KEY` to publish with the session. Exit code `2`.

### `Your session has ended (expired or revoked). Run \`poli login\`.`

The API refused your `poli login` session (`SESSION_EXPIRED`, `UNAUTHORIZED`, or `MISSING_API_KEY` on a `/v1` route): it was not used for 7 days, it is 90 days old, or it was signed out elsewhere, or your password was changed or reset. The stored token was deleted (the API origin, URL and email are kept). Run `poli login` again. Exit code `4`.

### `This action needs the dashboard: <dashboard URL>`

The API refused the CLI's session for this route (`DEVICE_SESSION_NOT_ALLOWED`): a CLI session renders, publishes, syncs and reads, and does not manage the account, members, billing, API keys or service accounts. Do it in the dashboard. Exit code `4`.

### `No OS keychain is available: your session token is stored in ~/.polipage/credentials (readable by your user only).`

No OS credential store took the token (see [Where the session is stored](#where-the-session-is-stored)), so it is kept in the credentials file, readable by your user only. On Linux, install and unlock a Secret Service (GNOME Keyring or KWallet); the next command moves the token there. Shown at login and once a day.

### `Could not read your session from the OS keychain (...). Unlock it and try again, or run \`poli login\`.`

The credentials file says the token is in the keychain, but the keychain refused to give it (locked, or access denied), or did not answer within 5 seconds. Unlock it, or log in again. Exit code `4`.

### `Not authenticated: your session has expired or no API key was sent. Run \`poli login\`, or set POLI_PAGE_API_KEY...`

The API answered `MISSING_API_KEY`: it received no valid credential. Create a key on the dashboard's API keys page and export it as `POLI_PAGE_API_KEY`, or run `poli login`. Exit code `4`.

### `This API key is not valid: it is unknown or was revoked, its environment was deleted, or its service account was disabled or deleted...`

The API does not accept the key (`INVALID_API_KEY`): it never existed, it was revoked, its environment was deleted, or its service account was disabled or deleted. Create a new key on the dashboard's API keys page and update `POLI_PAGE_API_KEY`. Exit code `4`.

### `Your API key has expired. Create a new one in the dashboard (API keys) and update POLI_PAGE_API_KEY.`

The key passed its expiry date (`API_KEY_EXPIRED`). Create a new key on the dashboard's API keys page and update `POLI_PAGE_API_KEY`. Exit code `4`.

### `This API key is restricted to other projects. Use a key that includes this project, or create one in the dashboard (API keys).`

The key is limited to some projects and this folder's project is not one of them (`PROJECT_OUT_OF_SCOPE`). Use a key that includes the project, or create one on the dashboard's API keys page. Exit code `5`.

### `This organization is scheduled for deletion: until then it is read-only, and its API keys are refused...`

An owner scheduled the deletion of the organization (`ORGANIZATION_DELETION_SCHEDULED`). Until the erasure, a session can read but not write (`403`), and every API key of the organization is refused, reads included (`401`; the key is not invalid, and works again if the deletion is cancelled). An owner can cancel the deletion in the dashboard (organization settings). Exit code `5`.

### `Your account is scheduled for deletion: until then, Poli Page refuses your session and your personal API keys...`

The deletion of your account is scheduled (`ACCOUNT_DELETION_SCHEDULED`): the API refuses your calls (`403`) and your personal API keys (`401`). Sign in to the dashboard to cancel the deletion. Exit code `5`.

### `Project not found: it does not exist in this organization, or it is restricted and you have no access to it...`

The API answered `PROJECT_NOT_FOUND`: the project does not exist, or it is restricted and you are not among the members and teams granted access. Check the project slug, or ask an owner or admin of the organization for access. In a linked folder whose project was deleted, run `poli unlink`, then `poli link`. `poli dev` stops on it instead of failing on every save. Exit code `2`.

### `Your role on this project is too low: this needs the <role> role...`

The API answered `PROJECT_ROLE_REQUIRED`: on a restricted project, the grants decide what you can do (`viewer` renders and reads documents, `developer` syncs the draft and publishes into unprotected environments, `maintainer` also publishes into protected environments and removes the project from an environment). Ask a maintainer of the project, or an owner or admin of the organization, to grant you the role the message names. `poli dev` stops on it instead of failing on every save. Exit code `5`.

### `Restricting a project needs the Pro plan or above...`

The API answered `PROJECT_ACCESS_REQUIRES_PRO` to `poli link --access restricted` or `--team`. Link without them, or upgrade the organization in the dashboard (Billing). Exit code `5`.

### `You are a viewer on "<org>/<project>": linking syncs this folder to its draft, which needs the developer role...`

`poli link` or `poli init --starter` found the project, but you are only a viewer on it. Nothing was written. Ask a maintainer of the project, or an owner or admin of the organization, for the developer role. Exit code `5`.

### `Organization "<org>" already has a project "<slug>" that you cannot see: it is restricted...`

`poli link` saw no project of that slug, so it tried to create one, and the API answered `SLUG_ALREADY_EXISTS`: the project exists, restricted, and you have no access to it. Ask an owner or admin of the organization for access, or rename the project (`project.name` in `poli-page.json`) and run `poli link` again. Exit code `3`.

### `This folder isn't linked to a cloud project. Run \`poli link\` first.`

You're in session mode and the local manifest has no `cloud:` block. Either run `poli link`, or switch to api-key mode with `POLI_PAGE_API_KEY=pp_<environment>_…` (which carries the org context implicitly). Exit code `6`.

### `This folder is linked to project "<name>" (<slug>) of organization "<name>" (<slug>), a link you have not confirmed on this machine...`

`poli dev` or `poli sync` found a `cloud:` block (from a cloned repository, say) that is not in your `~/.polipage/links.json`, and had no terminal to ask in. Run the command once in a terminal and answer yes, or run `poli unlink`, then `poli link`. Exit code `2`. See [confirmed links](#confirmed-links).

### `The cloud block of poli-page.json names more than one project: ...`

The manifest's `orgSlug`, `orgId`, `projectId` and `projectSlug` do not all name the same project, so sync and publish would write to different ones. The message names the id that disagrees. Run `poli unlink`, then `poli link`. Exit code `6`.

### `API keys render a published environment: use \`name@<environment>\``

`poli render name` renders the draft, which only a `poli login` session can do. With an API key, render the key's environment: `poli render name@<environment>`. If you are logged in, the key wins over your session while it is set (the message then says so): unset `POLI_PAGE_API_KEY` to render the draft. Exit code `2`.

### `This API key renders the \`<a>\` environment, not \`<b>\``

A key renders only the environment in its prefix. Render `name@<a>`, or use a key for `<b>`. If you are logged in, the key wins over your session while it is set (the message then says so): unset `POLI_PAGE_API_KEY` to render `<b>` with the session. Exit code `2`.

### `\`invoice@1.2.3\`: templates no longer have versions...`

Render specs name an environment, not a version: `poli render invoice@<environment>`, or `poli render invoice` for the draft. Exit code `2`.

### `403 DRAFT_REQUIRES_SESSION`

The API renders the draft for a `poli login` session only. The CLI refuses a draft render with an API key before any call (see above), so this code comes back only from a draft render sent outside the CLI with a key. Render `name@<environment>` with the key, or render the draft after `poli login`.

### `Environment "<env>" is protected...` (`403 ENVIRONMENT_PROTECTED`)

`poli publish --env <env>` to a protected environment (`live` by default) by someone without the maintainer role on the project (owners and admins of the organization have it, members only when granted maintainer access to the project), or with a service key without the `admin` role. Ask a maintainer of the project to publish, or use an `admin` service key. Exit code `5`.

Without a terminal, `Environment "<env>" is protected. Pass --yes to publish to it without a prompt.` means the confirmation could not be asked: pass `--yes` (`CI=true` does not count as `--yes`). Exit code `2`.

### `PUBLISH_IN_PROGRESS`

A publish of the same project and environment is running. `poli render name@<env>` gets `503 PUBLISH_IN_PROGRESS`, waits `Retry-After` and retries once; if the publish is still running, it exits `3`: try again in a moment. `poli publish` and `poli env remove-project` get it while another publish or removal runs, and do not retry: run the command again once the other one is done. Exit code `3`.

### `403 THUMBNAILS_NOT_AVAILABLE`

Thumbnails via `poli documents thumbnails` are a paid-tier feature. Upgrade to Starter from the dashboard. Exit code `5`.

### `Document <id> expired or was deleted.`

The API answered `410 DOCUMENT_GONE`: the document reached its `deleteAfter`, or someone deleted it. It cannot be brought back; render it again. To keep the next ones longer, change the project's storage policy for that environment in the dashboard, if your plan allows a longer one (`sandbox` allows 7 days at most). Exit code `2`. See [Ephemeral and permanent documents](#ephemeral-and-permanent-documents).

### `This document has no integrity proof: it was generated before hashes were recorded.`

`poli documents proof` got `404 PROOF_NOT_AVAILABLE`: the document exists, but it was generated before Poli Page recorded document hashes, and those are not computed afterwards. Render it again to get a document with a proof. Exit code `2`.

### `429 OVERAGE_CAP_EXCEEDED`

Your org has crossed the monthly cap on counted PDF renders (`poli render` in any environment other than `sandbox`). Wait until the next billing period or raise the cap from your dashboard. Exit code `3`.

### `N file(s) changed both here and in the cloud draft since the last sync`

Someone changed these files in the cloud draft since your last sync, and you changed them too. Nothing was overwritten. Keep yours or take the draft's with the `poli sync` command printed under the message, or run `poli dev` in a terminal to be asked. Exit code `7`. See [conflicts](#conflicts).

### `503 ORGANIZATION_MIGRATING`

Your org is being migrated to a new tier. `poli dev` and `poli sync` retry automatically after 5s. Other commands surface the error: retry by hand once the migration completes (typically under a minute).

### `poli dev` doesn't sync on save

Make sure the file is in the project file set, as [`poli publish`](#poli-publish) defines the bundle (only some file types count under each folder, e.g. `templates/<slug>/logo.svg` does not): no other file triggers a sync, except the `poli dev --data` file. The watcher does not follow symlinks: a file reached through a symlinked directory is not watched. The watcher uses `chokidar` v5; if your editor saves via "atomic write + rename" (some Vim setups), the rename event fires within the debounce window and triggers a sync.

---

## License

MIT — see [LICENSE](LICENSE).

## Links

- [Documentation](https://docs.poli.page)
- [Dashboard](https://app.poli.page)
- [Issue tracker](https://github.com/poli-page/cli/issues)
- [Changelog](CHANGELOG.md)
