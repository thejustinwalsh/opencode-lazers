# Optional local WebGPU API

LAZERS is one plugin package with server, Electron-main, and renderer adapters, using OpenCode 2.2.5's public typed APIs. Enable optional local inference in **Settings → LAZERS**. `options.webgpu: true` seeds the initial master preference for existing installations; saved settings take precedence. It does not advance the main task-execution dogfood sequence.

## Enable and operate

Run `bun run build:gui`, then add the package to Desktop's **global** `opencode.json(c)`, so both server and GUI entries load:

```json
{
  "plugins": [
    {
      "package": "/absolute/path/to/opencode-lazers",
      "options": { "webgpu": true }
    }
  ]
}
```

Enable **Dictation** or **Read aloud** in **Settings → LAZERS**. Both use one ruNNtime Omni instance and the same verified GGUF cache. Set the idle timeout there. A manual unload holds the model out until the next audio request or explicit load.

`LocalInference.settings({})` reads the default-location audio preferences. `configure(patch)` writes the master `enabled` switch and the `dictation` or `readAloud` preferences. Existing audio preferences survive upgrades. The renderer and service negotiate `webgpu-audio-result-v3` before attaching. Build both bundles and activate them together.

## Omni files and ownership

`src/webgpu/manifest.ts` pins the Q4_K_M model and Q8_0 projector. Electron main verifies and caches the files. The renderer streams them through ≤2 MiB IPC ranges and caps concurrent reads at four. Cancelled and failed reads release their slots. Dispose Omni and its TypeGPU root before releasing the lease. The pinned tokenizer loads on first use.

## Transport, queue, and recovery

Location-scoped `LocalInference.speak` and `transcribe` calls use the existing Electron-main relay to reach `RendererInference` at the default location.

The renderer polls that mailbox, renews its 15-second heartbeat, claims one job at a time, and completes it through typed RPC. Electron main grants one cache/model-owner lease across Desktop windows. GPU handles never cross RPC. Prompt text, bounded PCM audio, and results necessarily cross the local service; LAZERS does not add them to its logs.

The FIFO holds at most eight queued/running requests. Queue and load time count toward the caller's **1–120 second** deadline. Desktop audio actions use **120 seconds**. A full queue, cancellation, timeout, lost renderer during delivered work, invalid result, or transport failure is an error, never a negative judgment. A cancelled active job must acknowledge completion before the next job starts. An idle unload or expired renderer preserves unstarted queued requests and their original deadlines; delivered work is never replayed. A renderer reporting a failed model load explicitly fails its waiting requests. All work remains ephemeral and is lost when the server plugin is disposed.

Transient network/transport/device-loading errors get one retry, after an abortable 750 ms backoff, within the existing loading deadline. Invalid formats/checksums and unsupported capabilities fail explicitly. Background initial download has a ten-minute ceiling; GPU loading/recovery has a two-minute ceiling. User cancellation interrupts loading and recovery.

`GPUDevice.lost` abort active work and reload the affected model from verified cache. Recovery is bounded to two recovery attempts per minute; a third loss opens a circuit breaker that background polling cannot bypass. A new explicit request can attempt loading again. Inference is not silently replayed. Already submitted WebGPU commands cannot be preempted by cancelling the client; the queue waits for cleanup before reallocating. Client deadlines still return an explicit failure. Concurrent unload/dispose callers await the same cleanup. Failed model disposal quarantines that model, retains ownership, blocks reuse/allocation, and exposes a manual cleanup retry even while the master switch is off. A crashed/reloaded renderer starts eager loading afresh.

Settings refresh and mailbox service calls have five-second transport bounds so a stalled request cannot permanently prevent reconnect polling. Startup load failures have a five-second retry cooldown; successful loading clears it. These bounds do not make the underlying driver preemptible.

Use Desktop's own local service. A remote server cannot access this Electron-main cache.

The authenticated OpenCode service and installed plugins are trusted. The renderer mailbox is an internal transport convention, not a separate authorization sandbox for hostile authenticated clients. Do not expose this local worker service to untrusted remote clients. See the [adversarial review and release gates](webgpu-adversarial-review.md).

## Explicit renderer CPU capture

Settings → LAZERS → Diagnostics can arm a temporary Electron-main-process CPU
profiler for the next local inference job in that caller window. It is independent
of the local-inference switches: arming does not start, cancel, or reconfigure
inference. Main-process IPC exposes caller-window-scoped status, arm, and
stop/disarm operations. A repeated arm while preparation or capture is active is
idempotent. The UI may close without ending the capture; the main process owns its
deadlines and cleanup.

Arming reports success only after `Profiler.enable`, the 10,000 μs sampling
interval, and `Profiler.start` are acknowledged. DevTools or an existing debugger
attachment is refused without detaching that owner. The profiler waits at most
60 seconds for a new job with request and job IDs in that window; already active
jobs, runtime-only events, and other windows are not candidates. The first target
is immutable. If a job starts during preparation, the capture is explicitly a
preparation-race failure rather than a full profile. Up to 64 target-job stages
are retained (plus a dropped-stage count).

Capture stops on the target's terminal trace, manual stop, renderer
unresponsiveness, a 120-second recording deadline, a 60-second next-job deadline,
or renderer/plugin lifecycle cleanup. Stop is bounded to two seconds. A successful
profile and its metadata are saved separately as `.cpuprofile` and `.json` in the
diagnostics directory. The bounded sanitizer accepts at most 8,192 profile nodes
and 20,000 samples, and the standalone profile is capped at 2 MB; invalid, empty,
oversized, stop-timeout, cleanup-failure, and persistence-failure cases remain
failed metadata and never claim a successful artifact. Metadata correlates
window/PID, request/job, bounded stage history and timing, trigger time, each
profiler command's outcome and timestamps, debugger-cleanup outcome and
timestamps, and capture outcome. A stop failure is not replaced by `job-not-seen`,
and a failed detach cannot be reported as a successful capture.

A timeout or diagnostic disarm does not cancel Electron's native CDP command.
Its result records whether the command remains pending, and the same debugger
transport stays reserved until that command settles; a later explicit capture
cannot overlap it. A late reply updates only the original capture's metadata and
does not change its timeout/abort outcome or detach a later owner. If a late
start acknowledgement or failed stop leaves the profiler not confirmed stopped,
the transport remains reserved even after the command settles. Disarm cancels
diagnostic intent only; it does not cancel inference. If explicit profiler
startup fails, the main process suppresses automatic unresponsive CDP capture in
that window. Explicit retry is possible only after native ownership is resolved.
If a late metadata refresh itself cannot be written, status reports that update
failure separately while retaining the original capture reason and failure.
Metadata does not retain prompt/context contents, audio, scopes, source text, or
arbitrary object dumps.

The existing automatic unresponsive-renderer capture continues when no explicit
capture has failed startup or owns that window. An armed capture handles
unresponsiveness itself so the two profiler paths cannot compete; a failed armed
startup does not trigger a competing automatic fallback.

## System One

`configuredDecisions` reads the selected provider/model from **Settings → LAZERS → Projects** and uses OpenCode’s `experimental.generate.decisions`. Architect planning, `lz-verify-task` and `lz-verify-handoff` share that route. The task and handoff reviews keep their existing advisory progression and store the route used. Choose **Architect decides** to continue without a separate semantic scorer. See [the task review contract](task-hardening.md).

## Speech and native composer dictation

The native `ComposerPill` contribution shows only a microphone when idle. Recording adds a compact monospace `▁▂▃▄▅▆▇█` history driven by the microphone's RMS level and an elapsed timer. Click to start/stop, or hold **Control+Shift+Space** and release to transcribe. The native `LAZERS → Push to talk locally` command can be rebound in OpenCode's keyboard settings; Command+Shift+Space conflicts with Siri on macOS. Escape, window blur, and session navigation cancel capture. Recordings stop after 30 seconds, release the microphone, resample to mono PCM16 at 16 kHz, and request local transcription through the same FIFO. Recognized text enters the native draft using `screen.composer.insert`. Existing text, mentions, and attachments are not replaced. Nothing is sent automatically; already inserted partial text remains editable.

`local.transcribe({audioBase64, requestID, timeoutMs}, {signal})` returns the normal text/usage result. `audioBase64` is bounded mono PCM16 at 16 kHz, at most 30 seconds. The in-renderer `LocalModel` contract exposes `transcribe(audioBase64, onText, signal)` for streaming into that same window. Remote RPC callers receive the final transcript.

`local.speak({prompt, voice?, maxTokens, timeoutMs}, {signal})` returns text/usage plus optional WAV `audioBase64` (24 kHz, at most 30 seconds). `voice` is `american-female` (default), `american-male`, `british-female`, or `british-male`. The worker forwards it to ruNNtime's `speak()` as `voice: { language, gender }`. The values map to LiquidAI's [documented TTS language/gender system prompts](https://huggingface.co/LiquidAI/LFM3-Omni-2B#usage-examples); they are voice directions rather than named speaker identities. Speech uses audio-only generation with depth-decoder temperature 0.4 and repetition penalty 1.2. A segment hitting its generation budget fails explicitly rather than silently playing truncated speech.

The compact speaker icon beside the microphone reads the final assistant step from the latest successfully settled native turn. The chronological session data's `idle` marker closes the turn; `finish: stop`, completed time, and no error are required. Explicit text `native.phase: final_answer` takes priority; `commentary`, reasoning, and tool payloads are excluded. Unmarked providers use final-step text after its last tool. Active, failed, interrupted, and tool-only turns do not fall back to older answers. This follows the pinned host's [phase and commentary convention](https://github.com/anomalyco/opencode/blob/9bbb8ce18c80f099e0e448775f59d965ead40a21/packages/session-ui/src/timeline/projection.ts#L713), with stricter successful-turn selection for speech.

Speech removes fenced code, Markdown comments, image references, list numbering, and link destinations while keeping readable labels and inline code words. Code-only answers have no speakable control. Dates and numbers remain as written; dedicated locale-aware verbalization is deferred. Sentence segmentation uses `Intl.Segmenter` and preserves complete sentences up to 320 characters / 48 words, replacing the original 120-character cuts. Longer sentences prefer clause boundaries, then words when necessary. All words remain in order.

Playback prepares and decodes one chunk ahead while the current chunk plays; only two chunks are held at once. A prefetched failure waits until current playback ends before reporting the error. This is a sentence audio pipeline: each chunk still completes its bounded RPC synthesis before playback, rather than exposing raw codec/PCM events. Generation retains the 512-token / 30-second audio bound and may buffer when synthesis is slower than playback. Click again to stop both playback and prefetched generation. Navigation and plugin disposal cancel both. Both icons use 28px controls with 15px glyphs; accessible names and tooltips provide labels. The Settings Voice menu selects the voice for subsequent chunks.

Diagnostics provide playback and audio-file STT tests (formats must be decodable by Chromium, such as PCM WAV). Audio stays in memory unless the user separately saves it.

OpenCode 2.2.5's built-in live voice remains a separate host limitation: its [voice transport](https://github.com/anomalyco/opencode/blob/9bbb8ce18c80f099e0e448775f59d965ead40a21/packages/app/src/voice/transport.ts) hardcodes `gpt-live-1` and WebRTC delegation, and its [core service](https://github.com/anomalyco/opencode/blob/9bbb8ce18c80f099e0e448775f59d965ead40a21/packages/core/src/voice.ts) uses a fixed realtime engine catalog. No public plugin voice-backend hook exists. Dictation integrates with the native composer; this plugin does not claim to replace native live voice.

## Pinned sources

All filenames, sizes, and SHA-256 values are in `src/webgpu/manifest.ts`. The GUI bundles ruNNtime. Electron main verifies the model artifacts.

- [Omni GGUF](https://huggingface.co/LiquidAI/LFM3-Omni-2B-GGUF/tree/3d29af2ad166f8299c2d820937e47dc0add20ffc): `3d29af2ad166f8299c2d820937e47dc0add20ffc`.

Keep upstream runtime attribution and checkpoint license notices with any distribution.
