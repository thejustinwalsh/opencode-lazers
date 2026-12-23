# Historical Electron verification runbook

This procedure targets OpenCode Desktop 2.2.5. Current Rune releases have no
Electron main-process adapter. The owned-profile CLI supports only `launch`,
`reopen`, `inspect` and `cleanup`. It cannot control Desktop or capture its screen.
Use the regular Desktop for current UI checks as described in AGENTS.md.

This runbook is the controlled macOS path for exercising a LAZERS candidate in
OpenCode Desktop 2.2.5. It launches a separate Desktop profile and service; it
does not repoint, restart, or authenticate through the driving OpenCode service.
The first worker qualification is recorded in
[`evidence/full-instance-qualification/worker-trial.md`](evidence/full-instance-qualification/worker-trial.md).
Follow-up startup-recovery checks and their limits are recorded in
[`evidence/full-instance-qualification/verification.md`](evidence/full-instance-qualification/verification.md).

## Safety boundary

- Run only with explicit trial authorization and a native Desktop interaction
  surface available to the admitted implementer. Browser-page controls alone do
  not satisfy the native interaction gate.
- The launcher supports macOS and requires an explicit Desktop `.app` bundle,
  its same-version CLI executable, and the same candidate/target checkout.
- The launcher creates a unique directory beneath the stable per-user system
  temp root reported by `getconf DARWIN_USER_TEMP_DIR`, at
  `opencode/lazers-product-verification`. It records the canonical base/root,
  candidate revision and dirty paths, app/CLI versions, test-root XDG paths,
  service identity and protocol-handler baseline. The isolated environment also
  carries `OPENCODE_LAZERS_VERIFICATION_BASE`; manifest, owner marker, private
  permissions, symlink status, and containment under the system temp root are
  checked independently. The spawned service and Desktop also use matching
  owned `HOME` and `CFFIXED_USER_HOME` paths beneath the test root; the latter
  keeps macOS Foundation's Documents path inside the profile, so a default
  project cannot resolve to the operator's real home. Validation does not
  recompute the base from the owned profile's `TMPDIR`. It does not copy
  the driving profile, provider credentials, service registration, or service
  authentication. Set up any model access through a separately authorized,
  supported mechanism in the trial profile; if that is unavailable, stop before
  the feature scenario.
- The isolated CLI service starts on a selected loopback port other than
  OpenCode's default `49374`. The Desktop process is not started until the
  registration path and authenticated `/api/info` PID/version match the spawned
  service and its endpoint. No `Service.ensure` call is used by the launcher.
- The packaged Desktop may register `opencode://` globally. The launcher records
  the existing handler before startup; teardown restores it only if it changed
  to this trial's exact bundle ID, then reads it back. Any other change blocks
  teardown and retains the owned root for review.
- Never manually delete the owned root, registration, or lock; do not kill a
  process by name. The owned root also retains private `desktop-process.log` stdout/stderr for startup or shutdown exceptions; inspect locally and retain only redacted diagnostic excerpts before cleanup.
- `cleanup` checks PID, start time, command, registration and
  authenticated service identity before stopping it. A timeout or ambiguous
  identity keeps the root and reservation so cleanup can be retried safely.
- Do not arm profiling, change the canonical profile/GUI, follow protocol links,
  or interrupt any existing worker. Record the driver PID, listener and handler
  read-only before and after the trial. Do not print or copy credentials.

## Preconditions and setup

The launcher starts the installed OpenCode developer tool through its supported
lifecycle. This is outside the Portless project-server rule, including for an
isolated candidate profile; an unavailable Portless skill does not block this
native host. Project-owned development/preview/verification servers still need
Portless. Do not add Portless as a plugin dependency or change OpenCode's service
endpoint to satisfy a rule intended for project servers.

1. Confirm the native-control permission and use a throwaway, no-secret fixture.
   If native Desktop interaction is unavailable, record the limitation and do
   not launch the app. Confirm the driving service and URL handler without
   reading credentials, for example:

   ```sh
   lsof -nP -iTCP:49374 -sTCP:LISTEN
   defaults read com.apple.LaunchServices/com.apple.launchservices.secure LSHandlers
   ```

   Capture the listener PID/start time and the `opencode` scheme handler in
   private notes. Avoid broad output retention if unrelated handlers are
   sensitive.

2. From the candidate checkout, build its Desktop GUI export and identify the
   installed app/CLI pair. `build:gui` is a one-shot build, not a listening
   server. It uses the repository's pinned WebGPU engine cache and may fetch the
   pinned asset if that cache is absent. The built export stays in ignored
   `dist/`; the owned profile symlinks only that GUI entry while importing the
   candidate server entry directly from `src/index.ts`. The CLI must report the
   same version embedded in the app bundle; the launcher checks this before
   creating any trial process. GUI build modification time is recorded for
   diagnosis; a timestamp-only rebuild of the same candidate does not invalidate
   setup or constitute a failed product probe.

   ```sh
   cd /path/to/assigned-candidate
   bun run build:gui
   CANDIDATE="$(pwd -P)"
   DESKTOP="/Applications/OpenCode.app"
   CLI="$HOME/Library/Application Support/ai.opencode.desktop/cli/2.2.5-arm64/opencode-cli"
   ```

   Change `CLI` only to the actual same-version executable installed with the
   selected app. The binary may come from the ordinary installation, but no
   config or credentials from its profile are read or copied.

3. Start the isolated trial:

   ```sh
   bun src/verification/opencode/cli.ts launch \
     --desktop "$DESKTOP" \
     --cli "$CLI" \
     --candidate "$CANDIDATE" \
     --target "$CANDIDATE"
   ```

   Use the default base for routine trials. If an earlier trial must be
   preserved, `launch --base <path>` can use a separate private base under
   the stable per-user system temporary directory. The path must end in
   `opencode/lazers-product-verification`. The launcher still checks ownership
   and reserves that base independently. Use the returned root for inspection
   and cleanup.

   A successful command returns a manifest summary and the owned `root`. Keep
   that exact path as `ROOT`. Setup creates the isolated Desktop/XDG folders, a
   candidate-only plugin redirect, and a global OpenCode config under the root;
   it verifies the login-shell overlay before starting the service. It refuses
   an existing trial root/registration, a non-restorable protocol baseline, an
   unexpected handler, or a candidate/target mismatch. It then starts the CLI
   with explicit `--service`, loopback host and selected port; reads the
   test-root registration; authenticates `/api/info`; verifies registration,
   process PID/start time/version and selected port; and only then launches the
   Desktop executable. Readiness requires the Desktop process to use its owned
   user-data directory and the isolated service to expose the candidate's
   `architect` primary agent with the recorded description.

   The summary intentionally omits the service password. Do not inspect or
   publish the raw `service.json`. If startup reports retryable cleanup, use the
   root path included in the error and follow the cleanup steps below. If the
   setup fails before a root is returned, locate only this tool's roots with:

   ```sh
   bun -e 'import { defaultBaseDirectory } from "./src/verification/opencode/owned-launch.ts"; console.log(defaultBaseDirectory())'
   ```

   Inspect candidate `owned-launch.json` files; never guess a PID or remove a
   directory manually.

   If cleanup reports `Service startup began without durable process ownership`,
   preserve the root and reservation and stop for Architect review. The launch
   may have started a service without retaining its PID; do not clear the marker,
   retry launch, or remove the root manually.

## Teardown and restoration

1. Record final behavior and task state outside the owned root. Ensure no
   dispatched worker or active task is still using the fixture. A task
   intentionally left `submitted` with no dispatch, as in the scenario above,
   may be removed with its owned profile after the status is recorded.
2. Run cleanup with the exact root returned by `launch`:

   ```sh
   bun src/verification/opencode/cli.ts cleanup --root "$ROOT"
   ```

   Cleanup positively identifies and stops the trial Desktop and service,
   verifies service authentication/process identity when it is still running,
   confirms/restores the protocol handler, checks for remaining owned Desktop
   helpers, and removes the owned root only when all checks pass. It prints
   `cleaned` after removal. A `cleanup-blocked` result preserves the root and
   reservation; the reason distinguishes unresolved startup ownership, a live
   main process, changed identity, unavailable process observation, remaining
   helpers, and unavailable helper inventory. Inspect only the owned resource
   identities without editing them, resolve or re-observe the concrete issue,
   then retry the same command. Never force-delete a blocked root or send a
   signal by PID/name yourself.

3. Repeat the read-only driver listener/handler check from setup. Confirm the
   original driver PID/start time, authenticated endpoint (using only its
   already-supported authorized path, never printing its credential), and
   handler baseline are unchanged/restored. Record this separately from the
   trial service result.
