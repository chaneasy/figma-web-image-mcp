# Figma Web Image MCP

**English** · [简体中文](README.zh-CN.md)

[Quick install](#quick-install) · [First use](#first-use) · [Update or uninstall](#update-or-uninstall) · [Standalone MCP](#standalone-mcp) · [Tool reference](#tool-reference) · [Troubleshooting](#troubleshooting)

Generate local PNGs from text or up to eight reference images. This unofficial Codex plugin also runs as a standalone stdio MCP server. It uses undocumented Figma web interfaces, which can change without notice. Generation uses Figma AI credits. The plugin saves results locally and leaves your design unchanged.

## Quick install

Use a Codex CLI with the `plugin` command, Git access to GitHub, Node.js 22+ on the client’s `PATH`, and Chrome, Chrome Dev, Edge or Chromium. See [System requirements](#system-requirements) for platform details. The same plugin works on macOS, Windows and Linux desktops.

Choose one method to follow the default GitHub branch (`main`). You can skip builds, npm packages and release downloads. If you previously installed a pinned tag, a ZIP or a standalone server, see [Migrate an existing installation](#migrate-an-existing-installation) first.

**Ask Codex to install it** by pasting this prompt into a local chat.

```text
Install codex-figma-web-image@figma-web-image-mcp from the default branch (main) of chaneasy/figma-web-image-mcp on GitHub. Verify that the plugin is enabled and its source is unpinned. Run only the local environment check. Do not sign in, upload images or generate anything.
```

**Or run these two commands** in a terminal.

```sh
codex plugin marketplace add chaneasy/figma-web-image-mcp
codex plugin add codex-figma-web-image@figma-web-image-mcp
```

The first command registers the GitHub marketplace. The second installs the plugin, its chat instructions and its MCP server. Open a new chat and select **Figma 网页生图（个人版）**. The plugin interface and some tool messages are in Chinese. If the plugin is missing, restart Codex and check the installation.

```sh
codex plugin list --marketplace figma-web-image-mcp --json
```

Look for `installed` and `enabled` set to `true` and a `marketplaceSource` pointing to this GitHub repository.

## First use

1. Ask “Check the Figma image environment locally. Don’t sign in, upload or generate anything.” Resolve any issues in the report.
2. Ask “Sign in to Figma without generating an image.” You can include a Figma design link. Sign in manually in the dedicated browser window, open one design you can access and tell the chat “I’m signed in.” Keep passwords, cookies and tokens out of chat.
3. Review the team, project and file. Confirm the default or supply a different design link and review it again. Signing in and saving the default use no credits.
4. When you’re ready to spend credits, try “Use Figma to generate a 1024 × 1024 product photo of a blue ceramic teapot.” The client returns a preview and the local path. If the request times out, check history and credits before retrying.

With no file specified, keep just one design open in the dedicated window. The plugin verifies the active account on that page before saving the encrypted session. It then tries to close its window and clean up the temporary profile. If it cannot confirm ownership of a browser process, it leaves it running. You can resume an unfinished default selection after restarting. Existing bindings survive an upgrade.

## Update or uninstall

To refresh from `main`, run the following command and open a new chat. Changes can arrive before the next tagged release.

```sh
codex plugin marketplace upgrade figma-web-image-mcp
```

To uninstall, remove the plugin and then its marketplace. These commands leave the separate data directory and generated images in place. To clear the saved login or generation history, ask the plugin to do so before removing it.

```sh
codex plugin remove codex-figma-web-image@figma-web-image-mcp
codex plugin marketplace remove figma-web-image-mcp
```

### Migrate an existing installation

- **Pinned tag** — If you used `--ref`, run both uninstall commands above and repeat [Quick install](#quick-install) to follow `main`.
- **ZIP or standalone service** — Disable or remove the imported plugin or the old MCP configuration first. For a manually registered Codex server named `figma-web-image`, use `codex mcp remove figma-web-image`. Enable only one installation per client.
- **Old global package** — If you installed the previous command globally, remove it with `npm uninstall --global figma-web-image-mcp`.

## Standalone MCP

Skip this section if you installed the Codex plugin. For any stdio MCP client, clone the repository and run the offline check.

```sh
git clone https://github.com/chaneasy/figma-web-image-mcp.git
cd figma-web-image-mcp
node server/index.mjs --doctor
```

For clients that support `mcpServers`, replace the example below with the absolute path to your checkout. On Windows you can use `C:/code/figma-web-image-mcp/server/index.mjs`.

```json
{
  "mcpServers": {
    "figma-web-image": {
      "command": "node",
      "args": ["/absolute/path/to/figma-web-image-mcp/server/index.mjs"]
    }
  }
}
```

To register only the server in Codex, substitute the actual path in this command.

```sh
codex mcp add figma-web-image -- node "/absolute/path/to/figma-web-image-mcp/server/index.mjs"
```

Keep the checkout in place. Run `git pull --ff-only` there and restart the server to update. Remove its client configuration before deleting the checkout. Running `node server/index.mjs` with no arguments or with `--stdio` silently waits for JSON-RPC input. Use `--help` for options.

### First connection for MCP clients

Call `figma_check_environment`, then `figma_login` if needed. Wait for the user to finish signing in and opening a design before calling `figma_complete_login`. Display the returned `prompt`. If `setup` is present, show the team, project and file. Explain that images stay local and generation costs credits. Wait for explicit consent before calling `figma_select_team` with only `confirm_default` set to the current `setup.confirmationId`. To change the file, pass `file_key` and present the updated selection. Resume with `figma_get_current_team`.

`DEFAULT_CONFIRMED` saves the binding. Pending setup blocks uploads and generation. Call `figma_generate_image` only when the user asks to generate or edit an image. A login-only request ends after setup.

## System requirements

| Desktop | Components | Session protection | Default data directory |
| --- | --- | --- | --- |
| macOS | Built-in `security`, `osascript` and ImageIO | Keychain and AES-256-GCM | `~/Library/Application Support/codex-figma-web-image` |
| Windows | Windows PowerShell and system image codecs | DPAPI CurrentUser | `%LOCALAPPDATA%\codex-figma-web-image` |
| Linux | `secret-tool`, unlocked Secret Service, Python 3 and Pillow 9.1+ | Secret Service and AES-256-GCM | `$XDG_DATA_HOME/codex-figma-web-image` or `~/.local/share/codex-figma-web-image` |

The plugin and standalone server share the original `codex-figma-web-image` data and keychain identifiers. Linux needs a graphical desktop. Common Debian and Ubuntu packages include `libsecret-tools`, `gnome-keyring` and `python3-pil`. Pillow must be available to `python3 -I`. A sandboxed browser needs access to the data directory. WebP support depends on local codecs.

## Teams and credits

After setup, a prompt is enough. An explicit `team` selects a bound file for one request. Otherwise the server uses the default team or the only team with a bound file. If several are bound and none is the default, `TEAM_REQUIRED` asks you to choose. Changing the team you browse leaves the generation default in place.

```text
figma_generate_image  {"prompt":"A kingfisher spreading mechanical keyboard wings"}
figma_generate_image  {"prompt":"City lights after rain","team":"Design"}
```

To add a team, copy its `/files/team/` URL from Figma and ask to bookmark it. Switch to the team and bind a design link you can access. Verify the team and file before generating. Each team has one binding. Rebinding replaces it. A new login to the same account can retain other bindings. Clearing the session removes bindings.

| Action | Tool and arguments |
| --- | --- |
| List known teams and defaults | `figma_list_teams` |
| Bookmark a team | `figma_select_team` with `team` set to its URL, `name` and `register_only=true` |
| Bind a file and set the default | `figma_select_team` with `team`, `file_key` and `set_default=true` |
| Browse another team or restore the default | `figma_select_team` with `team` or `use_default=true` |
| Verify the current file | `figma_get_current_team` with `verify_remote=true` |
| Browse folders and files | `figma_list_projects` with `team`, then `figma_list_files` with `project_id` or `project_path` |
| Check credit readings | `figma_get_credits` with `team` |

Use an exact case-insensitive team name, numeric ID or team URL. Use IDs for duplicate names. Directory queries fall back to the current selection, the default, then the original login team. Missing bindings, conflicting ownership or a changed project can stop generation. Insufficient credits never trigger an automatic switch or retry.

For a temporary project selection, call `figma_list_teams` with `for_generation=true`. Pass the returned `selection_id` and team ID to `figma_list_projects`. After confirmation, generate with `selection_id`, `team`, `project_id`, `project_confirmed=true` and an optional `file_key`. This leaves saved bindings unchanged.

### Directory and balance sources

Local results combine bookmarks, bindings and known page data. A bookmark does not prove membership. A `partial` listing may omit files. Use `source` set to `local`, `rest` or `auto`. Automatic mode uses REST when read access is configured. For nested folders, pass the full `projectPath` as `project_path`, for example `["101","203"]`. The default page size is 50, the maximum is 100 and `nextOffset` continues the listing.

For optional REST access, configure either `FIGMA_WEB_IMAGE_REST_TOKEN` or `FIGMA_WEB_IMAGE_OAUTH_TOKEN` in the server environment. Folder queries require `folders:read` and account matching with an active web session requires `current_user:read`. Use a personal access token or an eligible private OAuth app. See Figma’s [Folders documentation](https://developers.figma.com/docs/rest-api/folders-endpoints/).

Check **AI balance** in the design file’s main menu for the plan, credits and reset date. A `live` reading comes from a matching verified page. A `browser_snapshot` records what was visible at `observedAt`. The remaining value becomes `null` after 24 hours or at the reset date. Treat missing values as unknown and keep team balances separate.

A host that verified the visible page can pass `register_only=true` and `browser_snapshot` to `figma_select_team`. Include `project_url`, `project_name`, `file_url`, `file_name` and `observed_at`. Include `remaining`, `monthly` and `reset_date` only when visible. Snapshots cannot authorize uploads or generation.

For enterprise [AI usage](https://developers.figma.com/docs/rest-api/ai-usage-endpoints/), configure `FIGMA_WEB_IMAGE_PLAN_TOKEN` with `org:ai_metering_usage_read` and `FIGMA_WEB_IMAGE_USAGE_EMAIL` for the signed-in user. Request `include_usage=true` and `days` from 1 to 31. Plan usage can lag by several hours. `usage.team` covers records attributed to the selected team.

## Checks and example prompts

These requests do not submit an image generation job.

| Goal | What to ask |
| --- | --- |
| Offline check | “Check these two reference images locally without uploading them.” |
| Web compatibility | “Check the signed-in design page and whether reference uploads are available.” |
| Preview | “Show thumbnails in the order 3, 1, 2. Don’t upload anything.” |
| Progress | “Show the last five requests and flag any with an uncertain outcome.” |
| Recovery | “Recover the last image locally and save a copy as generated/recovered-02.png in this project.” |
| Preferences | “Default to 16:9 and save images to the Figma folder in Pictures.” |
| Retention | “Keep history but stop saving PNG recovery copies.” |
| Cleanup | “Clear local history and recovery copies. Keep my original images.” |

The offline check tests temporary writes, locking, browser discovery, encryption components, PNG conversion and settings. It leaves credentials untouched. `--doctor` exits with 0 on success and 1 when something needs attention. If the launcher finds an older Node on macOS or Linux, it tries a compatible version installed via nvm. If no Node executable is visible, fix the client’s `PATH` and restart it.

The read-only compatibility check requires a saved login and checks the design page, identity and reference upload context. Generation repeats this check. Missing upload context blocks reference requests. Text-only requests can still proceed after identity verification. These checks cannot guarantee credits or model access.

## Reference images

Attach local images or supply absolute paths and explain what to do with each. For example, “Use Figma to print the fox from image 2 on the mug in image 1. Keep the mug’s proportions.” Generative edits can change details. A failed upload stops the request.

- Use 1–8 static PNG, JPEG or WebP files. Each can be up to 20 MiB, 8,192 pixels per side and 36 megapixels. The total limit is 60 MiB. Convert unsupported WebP files to PNG or JPEG.
- Local processing strips source metadata, scales the longest side down to 4,096 pixels if necessary and prepares thumbnails. Preview thumbnails appear in the chat. Previewing alone sends nothing to Figma.
- Generation uploads the re-encoded images and thumbnails with generic filenames to Figma for the selected design. The plugin attempts to detach temporary attachments afterward. Figma may retain copies. Use only images you have permission to share.

## Models, sizes and output

Choose a default in the plugin’s image settings or ask to change it. The initial default is **GPT Image 2.6 Sunburst**. A request such as “Use Flare for this edit” applies once. Availability depends on the account.

| Setting | Model ID for one request |
| --- | --- |
| GPT Image 2.6 Sunburst | `gpt-image-2.6-sunburst` |
| GPT Image 2.6 Flare | `gpt-image-2.6-flare` |
| Gemini Nano Banana 3 | `gemini-nano-banana-3` |

| Ratio | Pixels | Ratio | Pixels |
| --- | --- | --- | --- |
| 1:1 (default) | 1024 × 1024 | 16:9 | 1536 × 864 |
| 9:16 | 864 × 1536 | 4:3 | 1280 × 960 |
| 3:4 | 960 × 1280 | 3:2 | 1536 × 1024 |
| 2:3 | 1024 × 1536 | 4:5 | 1024 × 1280 |
| 5:4 | 1280 × 1024 | Custom | Each side 256–2048, divisible by 8 |

Specify a ratio or exact dimensions to override the saved default. The server selects the first applicable destination in this order.

1. A new PNG file specified for the request.
2. The configured output directory.
3. The `generated` folder under the supplied local project directory.
4. `Documents/Figma-Web-Images` in the user’s home directory.

The plugin checks the target before submission and never overwrites files. If the final write fails, it tries `recovered` under the data directory. If both writes fail, save the returned preview. Check the actual path before resubmitting.

## Progress and recovery

Clients with progress support receive updates during preparation, conversion, page checks, upload, waiting, decoding, saving and cleanup. While waiting, the server reports elapsed time every ten seconds. To check progress from another chat, enable history and use the same data directory.

History distinguishes requests stopped before submission, uncertain outcomes, successful saves, fallback saves and failed writes. If the client disconnects, look up the record before retrying. Recovery verifies the local PNG and SHA-256 digest and tries a cached copy if the original changed. Without a new destination, recovery returns a preview and an available path. It cannot recover an image that never reached the computer.

With history enabled, the server blocks identical submissions for five minutes. It compares the account, file, prompt, model, size and ordered image contents. Changing the destination alone keeps the same request. To spend credits again, explicitly ask for another generation under the same conditions. Clearing or disabling history removes this protection.

## Tool reference

| Tool | Arguments and behavior |
| --- | --- |
| `figma_check_environment` | Optional `reference_images` for local conversion checks. |
| `figma_auth_status` | Checks the saved session locally. Pass `verify_remote=true` to verify against the page. `valid=null` means the result is inconclusive. |
| `figma_check_compatibility` | Read-only page check with the last local submission status. |
| `figma_preview_references` | Supply `reference_images` in original order. Optional `reference_order` must use each one-based index exactly once, such as `[3,1,2]`. |
| `figma_generate_image` | Only `prompt` is required after setup. For a previewed edit, reuse both arrays and include `preview_id`. Changed contents or order require another preview. Optional fields include `model`, `team`, `aspect_ratio` or `width` and `height`, and `output_path` or `project_dir`. `project_id` identifies a Figma project. |
| `figma_get_settings` and `figma_update_settings` | Read saved values and options or send changes under `set`, for example `{"set":{"defaultModel":"GPT Image 2.6 Flare"}}`. Set `defaultAspectRatio` or `outputDirectory` for defaults. An empty directory string restores automatic selection. |
| `figma_generation_history` | Filter by `id` or set `limit`. |
| `figma_recover_image` | Optional record `id` and a new absolute `output_path`. |
| `figma_clear_history` | Pass `confirm=true` only on an explicit request to clear all records and cached copies. |
| `figma_export_logs` | Export a local JSON file for diagnostics. |
| `figma_forget_session` | Clear the dedicated session and bindings. |

See [First connection](#first-connection-for-mcp-clients) for login and [Teams and credits](#teams-and-credits) for team tools. Include `_meta.progressToken` to receive `notifications/progress` with increasing stage numbers and descriptions.

## Data and privacy

History and recovery copies are enabled by default. `generation-history` stores timestamps, models, sizes, status, output paths and request digests. It omits raw prompts, reference images, credentials and page content. Cached PNGs use local filesystem permissions without additional encryption. They are excluded from diagnostic exports.

| Setting | Limit |
| --- | --- |
| `historyEnabled` | 100 records over 30 days |
| `cacheImages` | 10 PNGs totaling up to 128 MiB for 7 days, while history is enabled |

Cleanup runs during generation with history enabled. Signing out or turning off storage leaves existing records in place. Ask to clear history for immediate removal. Disabling only the cache still allows recovery from verified originals.

Windows uses `session.dpapi`. macOS and Linux use `session.enc` with a system-managed key per data directory. `team-directory.json` holds team IDs, names and selections. File bindings are stored in the encrypted session. Optional snapshots in `team-snapshots` are encrypted separately. Signing out clears snapshots and bindings while retaining bookmarks. Sign in again after changing machines, OS accounts or data directories. Never copy session files or browser profiles.

Clearing a session disables it before cleanup. Unlock the key store or close files in use and retry if cleanup is incomplete. `SESSION_CLEARED` applies to the plugin’s dedicated browser and local session. Other browsers stay signed in.

## Diagnostics

Ask “Export Figma image errors from the last day” or use the log export control in clients with structured settings. Export runs locally without signing in or spending credits. The result includes the path and record count.

- Logging defaults to on. The default retention and export range are seven days. Retention is adjustable from 1–30 days with a maximum of 500 operations. Enable `errorsOnly` to include only failed, incomplete or warning records.
- `diagnostics` holds records. `diagnostic-exports` holds independently retained JSON files. Sign-out leaves logs in place. Exports omit prompts, images, paths to user files, design IDs, account details, credentials, full headers and response bodies.
- Match `diagnosticId` to `records[].id`. Timestamps use UTC and `atMs` counts milliseconds from the start. Check `headers`, `response`, `decode`, `save` and `finish`. Reference records also show the upload stage and image index. `LOG_WRITE_FAILED` leaves the operation result unchanged.

## Troubleshooting

After timeouts, connection loss or invalid responses, check the original result and credits first. Figma may already have processed the request. The plugin submits once and never automatically retries a paid request.

| Status | What to do |
| --- | --- |
| `LOGIN_PENDING` | Finish signing in and opening a design in the dedicated window. If it closed, start sign-in again. |
| `KEYSTORE_UNAVAILABLE` | Unlock the system key store. The plugin requires encrypted storage. |
| `SESSION_BUSY` | Wait for the current operation to finish. Processes sharing a data directory cannot generate concurrently. On macOS an idle `operation.lock` can remain on disk. Leave it in place. |
| `INVALID_REFERENCE`, `REFERENCE_LIMIT`, `REFERENCE_DECODE_FAILED` | Check the reported image index, path, size and format. |
| `REFERENCE_UPLOAD_FAILED` | Check the upload stage. `generationSubmitted=false` means generation was never submitted. |
| `REFERENCE_CLEANUP_FAILED` | A temporary attachment may remain. Keep the existing result. |
| `SETTINGS_UNAVAILABLE` | Check the settings file and its permissions. |
| `WAF_CHALLENGE` | Complete the verification requested on the Figma website. |
| `GENERATION_PENDING`, `GENERATION_UNCONFIRMED` | Check the original task and credits. An HTTP 202 alone cannot establish the outcome. |
| `RATE_LIMITED` | Wait for the reported `retryAfterSeconds` when available. |
| `REAUTH_REQUIRED` | Check account and file access. Sign in again if needed. |

For `IDENTITY_UNCONFIRMED`, inspect `probe.issue`. `BOOTSTRAP_MISSING` or `SESSION_CONTEXT_MISSING` can indicate an incomplete page, verification screen or changed page structure. `NO_ACTIVE_USER` requires a signed-in account with access. `FILE_MISMATCH` or `IDENTITY_CONFLICT` calls for checking the file and account in the dedicated window. The plugin stops before saving a new session or generating an image.

For HTTP 200 or 202, the server checks for challenges, errors and pending work before reading `base64_image`, `image.base64` or `data.base64_image`. JPEG and WebP results are converted to PNG and validated before preview and saving. Error reports omit raw responses, task URLs and request headers.

## Development and releases

From the repository root with Node.js 22+, run the offline check and tests.

```sh
node server/index.mjs --doctor
node --test test/cli.test.mjs test/plugin.test.mjs test/teams.test.mjs
```

Set `TEST_SYSTEM_VAULT=1` to include optional system key store tests. They use synthetic data in temporary directories and clean up their keys. Tests use simulated Figma responses.

Distribution runs directly from GitHub. For a versioned release, keep the version in sync across `.codex-plugin/plugin.json`, `plugin.json`, `server/config.mjs`, `package.json` and `package-lock.json`. Test the changes and merge them into `main`. Tags and GitHub release notes are optional. Installation requires no ZIP or TGZ assets. The project sets `private: true` to prevent publishing to npm.

## Version history

- **0.8.1** — Install and update directly from GitHub’s default branch. Added English and Simplified Chinese guides and retired npm distribution.
- **0.8.0** — Confirm the team, project and file once at first sign-in. Existing bindings continue to work.
- **0.7.0** — Generate directly with the default or only bound team. Manual project selection remains available.
- **0.6.0** — Added a GitHub marketplace and explicit team and project selection.
- **0.5.0** — Added team bindings, folders, credit snapshots and optional usage queries.
- **0.4.0** — Added history, recovery, duplicate protection, compatibility checks, progress, output preferences and ordered previews.
- **0.3.0** — Added cross-platform session protection, browser handling, image conversion, locking and offline checks.
- **0.2.0** — Added reference uploads and model selection.
- **0.1.6** — Updated icons for light and dark themes.
- **0.1.5** — Fixed the initial Codex Desktop handshake.
- **0.1.4** — Added diagnostic settings and export.
- **0.1.3** — Fixed HTTP 202 handling and supported more image response formats.
- **0.1.2** — Added identity checks for `INITIAL_OPTIONS.user_data`.

When upgrading from 0.1.0, finish outstanding operations and close the old dedicated window first. If its ownership cannot be verified, close it manually and move any old `browser-runtime.json` and `browser-profile` to private storage. They may contain sign-in information.
