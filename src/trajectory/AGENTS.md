# Trajectory reads

- `read.ts` assembles recorded attempts and events; `privacy.ts` provides credential redaction. Preserve occurrence timestamps and distinguish missing measurements from zero.
- Read history by task/attempt and cursor; do not reconstruct tool activity solely from worker self-reports.
- Keep factual event records independent of recovery judgments. Recovery consumes these facts through `../recovery/`.
