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
    --attention: light-dark(#785000, #ffcf85);
  }
  * { box-sizing: border-box; }
  body { margin: 0; }
  main { margin-inline: auto; max-width: 48rem; padding: 16px 20px; }
  header, dl { display: flex; flex-wrap: wrap; gap: 8px 20px; }
  header { align-items: baseline; justify-content: space-between; }
  h1 { margin: 0; font-size: 17px; font-weight: 650; }
  #status { font-weight: 600; color: var(--attention); }
  #status[data-state="ready"] { color: var(--ready); }
  p { margin: 4px 0 0; color: var(--secondary); }
  dl { border-top: 1px solid var(--line); padding-top: 12px; margin: 12px 0 0; }
  dl[hidden] { display: none; }
  dt { color: var(--secondary); font-size: 12px; }
  dd { margin: 0; font-weight: 650; font-variant-numeric: tabular-nums; }
  .next { margin-top: 12px; }
  [hidden] { display: none !important; }
  ol { margin: 12px 0 0; padding: 0; display: flex; flex-wrap: wrap; gap: 4px 16px; list-style: none; color: var(--secondary); }
  li[aria-current="step"] { color: light-dark(#20252b, #edf0f4); font-weight: 650; }
  #configuration, #proof-step, form { border-top: 1px solid var(--line); margin-top: 12px; padding-top: 12px; }
  #check-names { overflow-wrap: anywhere; }
  form h2 { font-size: 14px; margin: 0 0 8px; }
  .choice { display: flex; gap: 8px; padding: 8px; border: 1px solid var(--line); border-radius: 6px; margin-bottom: 6px; }
  .choice input { align-self: start; margin-top: 4px; }
  .choice-description { display: block; color: var(--secondary); font-size: 12px; }
  textarea { width: 100%; min-height: 3em; resize: vertical; font: inherit; margin-top: 8px; }
  footer { display: flex; align-items: baseline; flex-wrap: wrap; gap: 8px; margin-top: 12px; }
  button { font: inherit; color: inherit; background: transparent;
    border: 1px solid var(--line); border-radius: 6px; padding: 3px 9px; }
  button:not(:disabled) { cursor: pointer; }
  button:disabled { opacity: .65; }
  #refresh-note { color: var(--secondary); font-size: 12px; }
</style>
<main>
  <header><h1>Project verification</h1><span id="status" role="status">Loading status</span></header>
  <p id="detail">Checking the saved profile and its recorded proofs.</p>
  <ol aria-label="Project verification steps">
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
  <p class="next"><span id="next">Open <strong>Settings → LAZERS → Projects → Verification</strong> to inspect the current profile.</span></p>
  <form id="question" hidden aria-labelledby="question-title">
    <h2 id="question-title"></h2>
    <div id="options"></div>
    <button type="submit" id="answer" disabled>Prepare reply</button>
    <p id="answer-note" role="status"></p>
    <textarea id="answer-copy" readonly hidden aria-label="Answer to paste into OpenCode"></textarea>
  </form>
  <footer id="actions" hidden>
    <button type="button" id="refresh">Refresh status</button>
    <span id="refresh-note" role="status"></span>
  </footer>
</main>
<script>
  const send = (message) => parent.postMessage({jsonrpc: "2.0", ...message}, "*");
  const byID = (id) => document.getElementById(id);
  let question;
  let proposal;
  const answer = byID("answer");
  const questionForm = byID("question");
  function offerQuestion(nextQuestion) {
    if (question || typeof nextQuestion?.prompt !== "string" ||
        !Array.isArray(nextQuestion.options) || nextQuestion.options.length < 2 ||
        nextQuestion.options.length > 4 ||
        nextQuestion.options.some((option) => typeof option?.label !== "string")) return;
    question = nextQuestion;
    byID("question-title").textContent = question.prompt;
    for (const [index, option] of question.options.entries()) {
      const label = document.createElement("label");
      label.className = "choice";
      const radio = document.createElement("input");
      radio.type = "radio";
      radio.name = "choice";
      radio.value = String(index);
      radio.addEventListener("change", () => { answer.disabled = false; });
      const text = document.createElement("span");
      text.textContent = option.label;
      if (typeof option.description === "string" && option.description) {
        const description = document.createElement("span");
        description.className = "choice-description";
        description.textContent = option.description;
        text.append(description);
      }
      label.append(radio, text);
      byID("options").append(label);
    }
    questionForm.hidden = false;
  }
  questionForm.addEventListener("submit", (event) => {
    event.preventDefault();
    const chosen = questionForm.querySelector("input:checked");
    if (!chosen || !question) return;
    const option = question.options[Number(chosen.value)];
    if (!option) return;
    const reply = byID("answer-copy");
    reply.value = "For project setup, my answer to “" + question.prompt + "” is: " + option.label;
    reply.hidden = false;
    reply.focus();
    reply.select();
    byID("answer-note").textContent = "Use the matching answer in the OpenCode question, or copy this reply into the conversation.";
    resize();
  });
  let refreshRequest;
  let refreshTimer;
  let followTimer;
  let followUntil = 0;
  function finishRefresh(message) {
    clearTimeout(refreshTimer);
    refreshRequest = undefined;
    byID("refresh").disabled = false;
    byID("refresh-note").textContent = message;
    followProof();
    resize();
  }
  function followProof() {
    clearTimeout(followTimer);
    if (refreshRequest || Date.now() >= followUntil || byID("actions").hidden || document.hidden) return;
    followTimer = setTimeout(() => refresh(false), 5000);
  }
  function refresh(manual) {
    if (refreshRequest) return;
    if (manual) {
      clearTimeout(followTimer);
      followUntil = Date.now() + 120000;
    }
    refreshRequest = "setup-refresh-" + Date.now();
    byID("refresh").disabled = true;
    byID("refresh-note").textContent = "Refreshing…";
    send({id: refreshRequest, method: "tools/call", params: {name: ${JSON.stringify(SETUP_MCP_TOOL)}, arguments: {}}});
    refreshTimer = setTimeout(() => finishRefresh("Refresh timed out. Try again."), 10000);
  }
  byID("refresh").addEventListener("click", () => refresh(true));
  document.addEventListener("visibilitychange", followProof);
  const count = (value) => Number.isSafeInteger(value) && value >= 0 ? value : 0;
  function show(result) {
    const project = result?.structuredContent;
    const status = byID("status");
    const detail = byID("detail");
    const next = byID("next");
    const proofs = byID("proofs");
    const counts = project?.proofCounts;
    offerQuestion(project?.question);
    const running = project?.running;
    if (!running || running.fresh === false) followUntil = 0;
    if (project?.proposal) proposal = project.proposal;
    const profile = running ? (running.staged ?? proposal ?? project?.active) : (project?.active ?? proposal);
    const step = running ? "prove" : project?.state === "active" ? "review" : "configure";
    for (const name of ["configure", "prove", "review"]) {
      if (name === step) byID("step-" + name).setAttribute("aria-current", "step");
      else byID("step-" + name).removeAttribute("aria-current");
    }
    const checks = profile?.verify ?? profile?.checks;
    const showProfile = profile && Array.isArray(profile.toolchains) && Array.isArray(checks);
    byID("configuration").hidden = !showProfile;
    if (showProfile) {
      byID("config-title").textContent = running ? "Settings under proof" : project?.active ? "Saved settings" : "Proposed settings";
      byID("config-summary").textContent =
        (profile.toolchains.join(", ") || "No toolchains listed") +
        (profile.audit === "fallow" ? " · Fallow audit" : "");
      byID("check-names").textContent = checks.length ? "Checks: " + checks.join(", ") : "No verification checks listed.";
    }
    byID("proof-step").hidden = !running;
    if (running) {
      byID("proof-phase").textContent = "Current proof: " + running.phase;
      byID("proof-activity").textContent = running.lastOutputAt
        ? "Last output: " + new Date(running.lastOutputAt).toLocaleTimeString()
        : "No output recorded for this step yet.";
    }
    proofs.hidden = !counts || count(counts.total) === 0;
    if (counts) {
      byID("passed").textContent = count(counts.proven);
      byID("failed").textContent = count(counts.failed);
      byID("not-run").textContent = count(counts.notRun);
    }
    const name = typeof project?.name === "string" && project.name ? project.name : "This project";
    const ready = project?.state === "active" && counts && count(counts.total) > 0 &&
      count(counts.proven) === count(counts.total) && count(counts.failed) === 0 &&
      count(counts.notRun) === 0;
    status.dataset.state = ready ? "ready" : "attention";
    if (running) {
      status.textContent = running.fresh === false ? "Proof quiet" : "Proving setup";
      detail.textContent = name + " is proving its proposed verification profile.";
      next.textContent = running.fresh === false
        ? "No recent activity was recorded. Check the setup session before retrying."
        : "Refresh for the latest proof activity. The Architect will review the result.";
    } else if (ready) {
      status.textContent = "Checks proven";
      detail.textContent = name + " has an active, proven verification profile.";
      next.textContent = "Open Settings → LAZERS → Projects → Verification to review the saved checks.";
    } else if (project?.state === "no-profile") {
      status.textContent = "Setup needed";
      detail.textContent = name + " has no saved verification profile.";
      next.textContent = "Run /lz-setup in this project to detect and prove its checks.";
    } else if (project?.state === "active") {
      status.textContent = count(counts?.failed) ? "Check failed" : "Proof incomplete";
      detail.textContent = name + " has a saved profile. Some checks still need attention.";
      next.textContent = "Open Settings → LAZERS → Projects → Verification to inspect the proof results.";
    } else if (project?.state === "invalid-unreadable") {
      status.textContent = "Profile needs repair";
      detail.textContent = "OpenCode could not read the saved verification profile for " + name + ".";
      next.textContent = "Open Settings → LAZERS → Projects → Verification and run setup again.";
    } else {
      status.textContent = "Status unavailable";
      detail.textContent = "The app could not read this project's verification status.";
      next.textContent = "Open Settings → LAZERS → Projects → Verification to check the current project.";
    }
    resize();
  }
  function setTheme(context) {
    if (context?.theme === "light" || context?.theme === "dark")
      document.documentElement.style.colorScheme = context.theme;
  }
  function resize() {
    send({method: "ui/notifications/size-changed", params: {height: document.body.scrollHeight}});
  }
  addEventListener("message", (event) => {
    if (event.source !== parent || event.data?.jsonrpc !== "2.0") return;
    const message = event.data;
    if (message.id === "setup-card-init" && message.result) {
      setTheme(message.result.hostContext);
      byID("actions").hidden = !message.result.hostCapabilities?.serverTools;
      send({method: "ui/notifications/initialized"});
      resize();
    }
    if (refreshRequest && message.id === refreshRequest) {
      if (message.result?.structuredContent && !message.result.isError) {
        show(message.result);
        finishRefresh("Status updated.");
      } else finishRefresh("Could not refresh. Try again.");
    }
    if (message.method === "ui/notifications/tool-result") {
      if (message.params?.structuredContent?.running?.fresh === true)
        followUntil = Date.now() + 120000;
      show(message.params);
      followProof();
    }
    if (message.method === "ui/notifications/host-context-changed") setTheme(message.params);
    if (message.method === "ui/resource-teardown") {
      clearTimeout(followTimer);
      clearTimeout(refreshTimer);
      send({id: message.id, result: {}});
    }
  });
  send({id: "setup-card-init", method: "ui/initialize", params: {
    appInfo: {name: "LAZERS project verification", version: "0.3.8"},
    appCapabilities: {},
    protocolVersion: "2026-01-26"
  }});
</script>
</html>`
