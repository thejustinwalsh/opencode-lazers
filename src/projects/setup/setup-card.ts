import { version as packageVersion } from "../../../package.json"
import { SETUP_MCP_TOOL } from "./mcp-transport.ts"

/** OpenCode loads this document in its MCP Apps iframe. Project data arrives with the tool result. */
export const setupCardHTML = `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Project verification</title>
<style>
  :root {
    color-scheme: light dark;
    font: 14px/1.5 system-ui, sans-serif;
    color: light-dark(#20252b, #edf0f4);
    background: light-dark(#fff, #15181c);
    --secondary: light-dark(#505961, #b3bbc4);
    --line: light-dark(#dce1e6, #41474f);
    --ready: light-dark(#19663d, #9ce5b5);
    --surface: light-dark(#f5f7f9, #1e2329);
    --attention: light-dark(#785000, #ffcf85);
  }
  * { box-sizing: border-box; }
  body { margin: 0; }
  main[data-pending] { visibility: hidden; }
  main { margin-inline: auto; max-width: 48rem; padding: 18px 20px; }
  header, dl { display: flex; flex-wrap: wrap; gap: 8px 20px; }
  header { align-items: baseline; justify-content: space-between; }
  h1 { margin: 0; font-size: 17px; font-weight: 650; }
  #status { font-size: 12px; font-weight: 650; color: var(--attention); }
  #status[data-state="ready"] { color: var(--ready); }
  p { margin: 4px 0 0; color: var(--secondary); }
  dl { border-top: 1px solid var(--line); padding-top: 12px; margin: 12px 0 0; }
  dl[hidden] { display: none; }
  dt { color: var(--secondary); font-size: 12px; }
  dd { margin: 0; font-weight: 650; font-variant-numeric: tabular-nums; }
  .next { margin-top: 12px; }
  .next:empty { display: none; }
  [hidden] { display: none !important; }
  .steps { margin: 14px 0; padding: 0; display: flex; flex-wrap: wrap; gap: 4px 6px; list-style: none; color: var(--secondary); font-size: 12px; }
  .steps li { padding: 3px 8px; border-radius: 6px; }
  li[aria-current="step"] { color: inherit; background: var(--surface); box-shadow: inset 0 0 0 1px var(--line); font-weight: 650; }
  #configuration, #proof-step, #question, #saved-results { border-top: 1px solid var(--line); margin-top: 12px; padding-top: 12px; }
  #check-names, #question { overflow-wrap: anywhere; }
  h2 { font-size: 14px; margin: 0 0 6px; }
  #options { margin: 8px 0 0; padding-inline-start: 20px; }
  #options li + li { margin-top: 5px; }
  .choice-description { color: var(--secondary); }
  #saved-checks { list-style: none; margin: 0; padding: 0; }
  #saved-checks li { padding: 8px 0; }
  #saved-checks li + li { border-top: 1px solid var(--line); }
  .check-header { display: flex; flex-wrap: wrap; align-items: baseline; justify-content: space-between; gap: 4px 12px; overflow-wrap: anywhere; }
  .check-result { font-size: 12px; color: var(--secondary); }
  .check-result[data-outcome="proven"] { color: var(--ready); }
  .check-result[data-outcome="failed"] { color: var(--attention); }
  .check-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin-top: 8px; }
  #edit-form { margin-top: 12px; }
  #draft-checks > div { display: grid; gap: 6px; padding: 8px 0; }
  input, textarea { font: inherit; color: inherit; background: var(--surface); border: 1px solid var(--line); border-radius: 6px; padding: 6px 8px; width: 100%; }
  textarea { resize: vertical; }
  #draft-request { margin-top: 8px; }
  .check-command { display: block; margin-top: 4px; color: var(--secondary); white-space: pre-wrap; overflow-wrap: anywhere; }
  footer { display: flex; align-items: baseline; flex-wrap: wrap; gap: 8px; margin-top: 12px; }
  button { font: inherit; color: inherit; background: transparent;
    border: 1px solid var(--line); border-radius: 6px; padding: 3px 9px; }
  button:not(:disabled) { cursor: pointer; }
  button:disabled { opacity: .65; }
  #refresh-note { color: var(--secondary); font-size: 12px; }
</style>
<main data-pending>
  <header><h1>Project verification</h1><span id="status" role="status">Loading status</span></header>
  <p id="detail">Checking the saved profile and its recorded proofs.</p>
  <ol class="steps" aria-label="Project verification steps">
    <li id="step-configure" aria-current="step">Choose settings</li>
    <li id="step-prove">Run proofs</li>
    <li id="step-review">Review results</li>
  </ol>
  <section id="configuration" hidden aria-label="Verification configuration">
    <strong id="config-title">Saved settings</strong>
    <p id="config-summary"></p>
    <p id="check-names"></p>
  </section>
  <section id="proof-step" hidden aria-label="Current proof">
    <strong id="proof-phase"></strong>
    <p id="proof-activity"></p>
  </section>
  <dl id="proofs" hidden>
    <div><dt>Passed</dt><dd id="passed"></dd></div>
    <div><dt>Failed</dt><dd id="failed"></dd></div>
    <div><dt>Not run</dt><dd id="not-run"></dd></div>
  </dl>
  <section id="saved-results" hidden aria-labelledby="saved-results-title">
    <h2 id="saved-results-title">Saved verification checks</h2>
    <ul id="saved-checks"></ul>
    <div class="check-actions">
      <button type="button" id="edit-checks" aria-expanded="false">Edit checks</button>
      <button type="button" id="rerun-checks">Prepare rerun</button>
    </div>
    <form id="edit-form" hidden>
      <div id="draft-checks"></div>
      <div class="check-actions">
        <button type="button" id="add-check">Add a check</button>
        <button type="submit">Prepare change</button>
        <button type="button" id="cancel-edit">Cancel</button>
      </div>
    </form>
    <div id="draft-request" hidden>
      <label for="request-text">Send this draft in OpenCode to have the Architect prove and save it.</label>
      <textarea readonly id="request-text" rows="3"></textarea>
      <button type="button" id="copy-request">Copy request</button>
      <span id="copy-note" role="status"></span>
    </div>
  </section>
  <section id="question" hidden aria-labelledby="question-title">
    <h2 id="question-title"></h2>
    <ul id="options"></ul>
  </section>
  <p class="next" id="next"></p>
  <footer id="actions" hidden>
    <button type="button" id="refresh">Refresh status</button>
    <span id="refresh-note" role="status"></span>
  </footer>
</main>
<script>
  const send = (message) => parent.postMessage({jsonrpc: "2.0", ...message}, "*");
  const byID = (id) => document.getElementById(id);
  const card = document.querySelector("main");
  let lastHeight;
  let frameRequest;
  function resize() {
    if (card.hasAttribute("data-pending") || frameRequest !== undefined) return;
    frameRequest = requestAnimationFrame(() => {
      frameRequest = undefined;
      const height = Math.ceil(card.getBoundingClientRect().height);
      if (height <= 0 || height === lastHeight) return;
      lastHeight = height;
      send({method: "ui/notifications/size-changed", params: {height}});
    });
  }
  const observer = new ResizeObserver(resize);
  observer.observe(card);
  let question;
  let proposal;
  let previewRevision;
  function offerQuestion(nextQuestion) {
    if (typeof nextQuestion?.prompt !== "string" ||
        !Array.isArray(nextQuestion.options) || nextQuestion.options.length < 2 ||
        nextQuestion.options.length > 4 ||
        nextQuestion.options.some((option) => typeof option?.label !== "string")) return;
    question = nextQuestion;
    byID("options").replaceChildren();
    byID("question-title").textContent = question.prompt;
    for (const option of question.options) {
      const item = document.createElement("li");
      const title = document.createElement("strong");
      title.textContent = option.label;
      item.append(title);
      if (typeof option.description === "string" && option.description) {
        const description = document.createElement("span");
        description.className = "choice-description";
        description.textContent = " — " + option.description;
        item.append(description);
      }
      byID("options").append(item);
    }
    byID("question").hidden = false;
  }
  let refreshRequest;
  let refreshTimer;
  let followTimer;
  let followUntil = 0;
  let awaitingProof = false;
  let initialRevision;
  let observingProof = false;
  let initialTimer;
  let lastHostResult;
  let lastRefresh;
  let manualRefresh;
  function finishRefresh(message) {
    clearTimeout(refreshTimer);
    refreshRequest = undefined;
    if (manualRefresh) {
      byID("refresh").disabled = false;
      byID("refresh-note").textContent = message;
    }
    manualRefresh = false;
    followProof();
    resize();
  }
  function followProof() {
    clearTimeout(followTimer);
    if (refreshRequest || Date.now() >= followUntil || byID("actions").hidden || document.hidden) return;
    followTimer = setTimeout(() => refresh(false), 5000);
  }
  function refresh(manual) {
    if (refreshRequest || (!manual && document.hidden)) return;
    if (manual) {
      clearTimeout(followTimer);
      if (awaitingProof || observingProof) followUntil = Date.now() + 120000;
    }
    refreshRequest = "setup-refresh-" + Date.now();
    manualRefresh = manual;
    if (manual) {
      byID("refresh").disabled = true;
      byID("refresh-note").textContent = "Refreshing…";
    }
    send({id: refreshRequest, method: "tools/call", params: {name: ${JSON.stringify(SETUP_MCP_TOOL)}, arguments: {}}});
    refreshTimer = setTimeout(() => finishRefresh("Refresh timed out. Try again."), 10000);
  }
  byID("refresh").addEventListener("click", () => refresh(true));
  document.addEventListener("visibilitychange", followProof);
  const count = (value) => Number.isSafeInteger(value) && value >= 0 ? value : 0;
  let savedChecks = [];
  let savedRevision;
  function draftRow(check = { id: "", command: "" }) {
    const row = document.createElement("div");
    const id = document.createElement("input");
    id.name = "id";
    id.value = check.id;
    id.required = true;
    id.setAttribute("aria-label", "Check ID");
    id.placeholder = "Check ID";
    const command = document.createElement("input");
    command.name = "command";
    command.value = check.command;
    command.required = true;
    command.setAttribute("aria-label", "Shell command");
    command.placeholder = "Shell command";
    const remove = document.createElement("button");
    remove.type = "button";
    remove.textContent = "Remove check";
    remove.addEventListener("click", () => { row.remove(); resize(); });
    row.append(id, command, remove);
    byID("draft-checks").append(row);
    resize();
    return id;
  }
  function setEditing(editing) {
    byID("edit-checks").setAttribute("aria-expanded", String(editing));
    byID("edit-form").hidden = !editing;
    byID("draft-request").hidden = true;
    byID("draft-checks").replaceChildren();
    if (editing) for (const check of savedChecks) draftRow(check);
    resize();
  }
  function prepareRequest(text) {
    const request = byID("request-text");
    request.value = text;
    byID("draft-request").hidden = false;
    byID("copy-note").textContent = "";
    request.focus();
    request.select();
    resize();
  }
  byID("edit-checks").addEventListener("click", () => setEditing(byID("edit-form").hidden));
  byID("cancel-edit").addEventListener("click", () => setEditing(false));
  byID("add-check").addEventListener("click", () => draftRow().focus());
  byID("rerun-checks").addEventListener("click", () =>
    prepareRequest("Please rerun this project's saved verification checks and show me the results."));
  byID("edit-form").addEventListener("submit", (event) => {
    event.preventDefault();
    const verify = Array.from(byID("draft-checks").children, (row) => ({
      id: row.querySelector('[name="id"]').value.trim(),
      command: row.querySelector('[name="command"]').value.trim(),
    }));
    prepareRequest("Please update this project's verification checks to the list below. I started from revision " +
      savedRevision + ". Keep the other profile settings, run the proofs, and show me the saved results.\\n\\n" +
      JSON.stringify(verify, null, 2));
  });
  byID("copy-request").addEventListener("click", async () => {
    const request = byID("request-text");
    try {
      await navigator.clipboard.writeText(request.value);
      byID("copy-note").textContent = "Copied.";
    } catch {
      request.focus();
      request.select();
      byID("copy-note").textContent = "Use your copy shortcut to copy the selected draft.";
    }
    resize();
  });
  function showChecks(checks) {
    const list = byID("saved-checks");
    list.replaceChildren();
    byID("saved-results").hidden = !checks?.length;
    for (const check of checks ?? []) {
      const item = document.createElement("li");
      const header = document.createElement("div");
      header.className = "check-header";
      const name = document.createElement("strong");
      name.textContent = check.id;
      const outcome = document.createElement("span");
      outcome.className = "check-result";
      outcome.dataset.outcome = check.outcome;
      const label = check.outcome === "proven" ? "Passed"
        : check.outcome === "failed" ? (check.timedOut ? "Timed out" : "Failed") : "Not run";
      const duration = check.outcome !== "not-run" && Number.isFinite(check.durationMs)
        ? " · " + (check.durationMs / 1000).toFixed(2) + " s" : "";
      outcome.textContent = label + duration;
      const command = document.createElement("code");
      command.className = "check-command";
      command.textContent = check.command;
      header.append(name, outcome);
      item.append(header, command);
      list.append(item);
    }
  }
  function show(result, isToolResult = false) {
    clearTimeout(initialTimer);
    card.removeAttribute("data-pending");
    const project = result?.structuredContent;
    const status = byID("status");
    const detail = byID("detail");
    const next = byID("next");
    const proofs = byID("proofs");
    const counts = project?.proofCounts;
    const running = project?.running;
    if (isToolResult) {
      question = undefined;
      offerQuestion(project?.question);
      proposal = project?.proposal;
      previewRevision = project?.revision;
    } else if (previewRevision !== project?.revision) {
      question = undefined;
      proposal = undefined;
    }
    byID("question").hidden = !question;
    if (project?.followProof && !question) {
      awaitingProof = true;
      initialRevision = project.revision;
    }
    if (running) observingProof = true;
    if (observingProof || project?.revision !== initialRevision) awaitingProof = false;
    if ((!running && !awaitingProof) || running?.fresh === false) followUntil = 0;
    const reviewing = !running && !awaitingProof && !question && !proposal &&
      project?.state === "active";
    const profile = running?.staged ?? (reviewing ? project?.active : (proposal ?? project?.active));
    const step = running || awaitingProof ? "prove" : reviewing ? "review" : "configure";
    for (const name of ["configure", "prove", "review"]) {
      if (name === step) byID("step-" + name).setAttribute("aria-current", "step");
      else byID("step-" + name).removeAttribute("aria-current");
    }
    const checks = profile?.verify ?? profile?.checks;
    const showProfile = profile && Array.isArray(profile.toolchains) && Array.isArray(checks);
    const checksToShow = reviewing && Array.isArray(project?.savedChecks) ? project.savedChecks : [];
    if (checksToShow.length > 0) {
      if (savedRevision !== project.revision && !byID("edit-form").hidden) setEditing(false);
      savedRevision = project.revision;
      savedChecks = checksToShow;
    }
    showChecks(checksToShow);
    byID("configuration").hidden = !showProfile || (checksToShow.length > 0 && profile.toolchains.length === 0 && profile.audit !== "fallow");
    if (showProfile) {
      byID("config-title").textContent = running ? "Settings under proof" : reviewing || !proposal ? "Saved settings" : "Proposed settings";
      byID("config-summary").textContent =
        [profile.toolchains.join(", "), profile.audit === "fallow" ? "Fallow audit" : ""].filter(Boolean).join(" · ");
      byID("check-names").hidden = checksToShow.length > 0;
      byID("check-names").textContent = checks.length ? "Checks: " + checks.join(", ") : "No verification checks listed.";
    }
    byID("proof-step").hidden = !running;
    if (running) {
      const [kind, check] = running.phase.split(":", 2);
      byID("proof-phase").textContent = kind === "verify" && check ? "Running check " + check : running.phase;
      byID("proof-activity").textContent = running.lastOutputAt
        ? "Last output: " + new Date(running.lastOutputAt).toLocaleTimeString()
        : "No output recorded for this step yet.";
    }
    proofs.hidden = !reviewing || !counts || count(counts.total) === 0;
    if (counts) {
      byID("passed").textContent = count(counts.proven);
      byID("failed").textContent = count(counts.failed);
      byID("not-run").textContent = count(counts.notRun);
    }
    const name = typeof project?.name === "string" && project.name ? project.name : "This project";
    const ready = project?.state === "active" && counts && count(counts.total) > 0 &&
      count(counts.proven) === count(counts.total) && count(counts.failed) === 0 &&
      count(counts.notRun) === 0 && checksToShow.every((check) => check.outcome === "proven");
    status.dataset.state = ready && reviewing ? "ready" : "attention";
    if (running) {
      status.textContent = running.fresh === false ? "Proof quiet" : "Proving setup";
      detail.textContent = name + " is proving its proposed verification profile.";
      next.textContent = running.fresh === false
        ? "No recent activity was recorded. Check the setup session before retrying."
        : "The Architect will review the result. This card checks for updates while it is visible.";
    } else if (awaitingProof) {
      status.textContent = "Preparing checks";
      detail.textContent = "The Architect is preparing to verify these settings.";
      next.textContent = "Keep this card open to see the result, or refresh when you return.";
    } else if (question) {
      status.textContent = "Setup decision";
      detail.textContent = "Review the options for " + name + ".";
      next.textContent = "Answer in the OpenCode question in this conversation.";
    } else if (proposal && !reviewing) {
      status.textContent = "Proposed settings";
      detail.textContent = "Review the changes the Architect is considering for " + name + ".";
      next.textContent = "The Architect will run verification before reporting the result.";
    } else if (ready) {
      status.textContent = "Checks proven";
      detail.textContent = name + " saved verification revision " + project.revision + " with all recorded proofs passed.";
      next.textContent = "";
    } else if (project?.state === "no-profile") {
      status.textContent = "Setup needed";
      detail.textContent = name + " has no saved verification profile.";
      next.textContent = "Run /lz-setup in this project to detect and prove its checks.";
    } else if (project?.state === "active") {
      const failed = count(counts?.failed) || checksToShow.some((check) => check.outcome === "failed");
      status.textContent = failed ? "Check failed" : "Proof incomplete";
      detail.textContent = name + " has a saved profile. Some checks still need attention.";
      next.textContent = checksToShow.length ? "" : "Ask the Architect to repair the profile and run the checks again.";
    } else if (project?.state === "invalid-unreadable") {
      status.textContent = "Profile needs repair";
      detail.textContent = "OpenCode could not read the saved verification profile for " + name + ".";
      next.textContent = "Open Settings → LAZERS → Projects → Verification and run setup again.";
    } else {
      status.textContent = "Status unavailable";
      detail.textContent = "The app could not read this project's verification status.";
      next.textContent = byID("actions").hidden ? "Check the project in Settings → LAZERS → Projects → Verification." : "Try refreshing this card.";
    }
    resize();
  }
  function setTheme(context) {
    if (context?.theme === "light" || context?.theme === "dark")
      document.documentElement.style.colorScheme = context.theme;
  }
  addEventListener("message", (event) => {
    if (event.source !== parent || event.data?.jsonrpc !== "2.0") return;
    const message = event.data;
    if (message.id === "setup-card-init" && message.result) {
      setTheme(message.result.hostContext);
      byID("actions").hidden = !message.result.hostCapabilities?.serverTools;
      send({method: "ui/notifications/initialized"});
      followProof();
      resize();
    }
    if (refreshRequest && message.id === refreshRequest) {
      if (message.result?.structuredContent && !message.result.isError) {
        const snapshot = JSON.stringify(message.result.structuredContent);
        if (snapshot !== lastRefresh) {
          lastRefresh = snapshot;
          show(message.result);
        }
        finishRefresh(followUntil && message.result.structuredContent.running ? "" : "Status updated.");
      } else finishRefresh("Could not refresh. Try again.");
    }
    if (message.method === "ui/notifications/tool-result") {
      const snapshot = JSON.stringify(message.params?.structuredContent ?? null);
      if (snapshot === lastHostResult) return;
      lastHostResult = snapshot;
      lastRefresh = undefined;
      if (message.params?.structuredContent?.running?.fresh === true || message.params?.structuredContent?.followProof === true)
        followUntil = Date.now() + 120000;
      show(message.params, true);
      followProof();
    }
    if (message.method === "ui/notifications/host-context-changed") setTheme(message.params);
    if (message.method === "ui/resource-teardown") {
      clearTimeout(followTimer);
      clearTimeout(refreshTimer);
      clearTimeout(initialTimer);
      observer.disconnect();
      if (frameRequest !== undefined) cancelAnimationFrame(frameRequest);
      send({id: message.id, result: {}});
    }
  });
  initialTimer = setTimeout(() => show({}), 10000);
  send({id: "setup-card-init", method: "ui/initialize", params: {
    appInfo: {name: "LAZERS project verification", version: ${JSON.stringify(packageVersion)}},
    appCapabilities: {},
    protocolVersion: "2026-01-26"
  }});
</script>
</html>`
