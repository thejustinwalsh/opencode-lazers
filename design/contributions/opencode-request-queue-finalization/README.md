# OpenCode request-slot finalization

`createRequestQueue()` in the installed OpenCode Desktop source releases an
in-flight slot only through `.finally()` on the promise returned by `base()`.
A synchronous exception from request construction or the injected fetch occurs
before that finalizer attaches. The async wrapper rejects, but its queue entry,
controller and abort listener remain. A later timeout only aborts the controller;
it does not remove the slot.

[The correction](request-queue.patch) uses `try { return await ... } finally`.
It preserves asynchronous response-header and streaming-body behavior. It also
cleans up synchronous failures through the existing `request.settled` transition.
No queue limits, timeouts or window reload behavior change.
The patch includes a regression for four synchronous failures followed by a
successful request. It fails against the installed source (one leaked slot on
the first failure) and passes against the correction with 15 assertions.

## Reproduction

The operator extracted the installed `request-queue.ts` and
`request-queue-machine.ts` through the application source map, without modifying
the signed archive. Four sequential calls use an injected fetch that throws a
`RangeError` synchronously. Both versions reject all four calls.

| Source           | Fetch calls | Slots still in flight | Queued requests |
| ---------------- | ----------: | --------------------: | --------------: |
| Installed source |           4 |                     4 |               0 |
| Corrected source |           4 |                     0 |               0 |

The controlled reproduction supplies a short header timeout only to finish its
own timers. Production timeout constants remain unchanged. Every probe queue is
disposed afterward. Source and probe artifacts remain in ignored `.cache/driver/`.

## Observed Desktop failure and limit of attribution

Regular Desktop reported four old LAZERS RPC slots and about 60 queued requests.
The logged slots included `lazers.streams/open` and `lazers.codeReviewDiff`, aged
approximately 62 and 15 minutes at the sampled log entry. The console also had
`RangeError: Maximum call stack size exceeded` from older evaluated GUI callbacks.
The current service endpoint matched Desktop. A new browser-native health fetch
returned HTTP 200 in 76 ms. Direct registered review calls completed under 400 ms.

These observations prove a Desktop queue stall and the independent synchronous
finalization defect. They do **not** prove which exact operation threw before
finalization for those four live slots. Preserve that distinction.

The plugin's own stream cancellation and late-admission disposal corrections
are integrated separately in `04c30207`; its browser-safe plan schema correction
is `7793b6cb`. Service-only activation preserved the active native session IDs.
Desktop still showed a pending Trajectory read after Retry. No window reload was
performed. The signed OpenCode application remains unchanged.

## Deployment boundary

Apply this patch to an OpenCode source checkout and run its request-queue tests
before distributing a host build. Run the included regression alongside existing
abort, timeout, priority and streaming tests.
Do not mutate the running app's private request-queue state from LAZERS.
