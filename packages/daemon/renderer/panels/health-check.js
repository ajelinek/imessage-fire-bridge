// The tray popover's Health Check panel (F027, "Name It, Then Send It"), plain JS: it registers with the shell
// (window.Popover.addPanel) after Permissions, so Cmd+1 to Cmd+6 are unchanged and Health is Cmd+7, and uses only its own
// section and its own preload API (window.popover.healthCheck), whose one intent is run({ handle }). It shows each
// snapshot main sends: a run row ("Run Check…", aria-disabled while a run runs, so it keeps focus), a summary line (not
// run yet, the step running and what it waits for, or the outcome with when it ran and how long it took), and the seven
// steps, each with its mark (a shape and a word, never colour alone), name and duration; a failed step adds the part to
// look at and its hint (a failed Permissions step, Show Permissions, which selects the Permissions tab), a skipped one
// its hint, muted; the test send row, after a run that sent, whom it went to and the exact text. Run Check… opens one
// sheet that names the recipient and shows the exact text main will send (the snapshot's) before anything is sent: the
// field starts with the handle last run with, empty skips the test send, and the primary button says which run it
// starts; a refusal from main shows in the sheet, the field marked invalid and focused. Nothing animates. It announces,
// on the shell's footer status line, exactly two lines per run (started, finished with its outcome), never on the first
// snapshot after a page load. Copy for each step's part and hint comes from main; text is only ever set with
// textContent; its frame and sheet are the shell's (Popover.ui).
(() => {
  const api = window.popover.healthCheck;
  const { el, button, chip, stateView, timeElement, field, sheet, returnFocus } = Popover.ui;
  const ICON = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 20"><path d="M10 16.5s-6.5-3.7-6.5-8.4A3.4 3.4 0 0 1 10 6.3a3.4 3.4 0 0 1 6.5 1.8c0 4.7-6.5 8.4-6.5 8.4z"/><path d="M6 10h2l1-2 2 4 1-2h2"/></svg>';
  // Each step's name, and what the summary says a running step waits for.
  const STEPS = {
    signIn: { name: 'Sign-in', waiting: 'checking sign-in' },
    link: { name: 'Live link', waiting: 'checking the live link' },
    permissions: { name: 'Permissions', waiting: 'checking permissions' },
    send: { name: 'Test send', waiting: 'waiting for Messages' },
    cloudCopy: { name: 'Cloud copy', waiting: 'waiting for the cloud copy' },
    search: { name: 'Search', waiting: 'waiting for search' },
    delivered: { name: 'Delivery', waiting: 'waiting for a delivery receipt' },
  };
  // Each status's word and mark; a step not run yet reads Waiting while a run runs.
  const MARKS = {
    pending: ['Not run yet', 'panel-mark-queued'],
    waiting: ['Waiting', 'panel-mark-queued'],
    running: ['Checking…', 'panel-mark-sending'],
    passed: ['Passed', 'panel-mark-passed'],
    failed: ['Failed', 'panel-mark-failed'],
    skipped: ['Skipped', 'panel-mark-skipped'],
  };
  const FINISHED = { passed: 'all passed', failed: 'failed', incomplete: 'incomplete' };
  const REFUSED = 'Enter one phone number or email, on one line.';

  Popover.addPanel({ id: 'healthCheck', label: 'Health', icon: ICON, order: 120, css: 'panels/health-check.css', render: renderPanel });

  function renderPanel(section, shell) {
    const frame = stateView(section, { title: 'Health Check' });
    const run = button('Run Check…', 'panel-button panel-default', () => {
      if (run.getAttribute('aria-disabled') !== 'true') panel.sheet.open();
    });
    run.dataset.focusKey = 'run';
    const summary = el('div', 'hc-summary');
    frame.body.before(runGroup(run), summary);
    const panel = { section, shell, frame, run, summary, snapshot: undefined };
    panel.sheet = runSheet(panel);
    api.onSnapshot((snapshot) => showSnapshot(panel, snapshot));
  }

  /** The run row: what the check does, and Run Check…. */
  function runGroup(run) {
    const group = el('div', 'panel-group hc-run');
    const row = el('div', 'panel-row');
    const details = el('div', 'panel-details');
    details.append(el('p', 'hc-run-title', 'Check the whole bridge'), el('p', 'panel-muted', 'Sends one test text to a phone or email you own.'));
    const actions = el('div', 'panel-actions');
    actions.append(run);
    row.append(details, actions);
    group.append(row);
    return group;
  }

  function showSnapshot(panel, snapshot) {
    if (!panel.frame.show(snapshot)) return;
    announce(panel.shell, panel.snapshot, snapshot);
    panel.snapshot = snapshot;
    panel.run.setAttribute('aria-disabled', String(snapshot.running));
    panel.summary.replaceChildren(...summaryLines(snapshot));
    const focused = document.activeElement?.dataset?.focusKey;
    const list = el('ul', 'panel-list hc-steps');
    snapshot.steps.forEach((step, index) => STEPS[step.id] && list.append(stepRow(panel, snapshot, step, index)));
    panel.frame.body.replaceChildren(list);
    const again = focused && list.querySelector(`[data-focus-key="${CSS.escape(focused)}"]`);
    if (again) again.focus();
    panel.sheet.refreshed();
  }

  /** Exactly two lines per run: when it starts and when it finishes; nothing for the first snapshot after a page load. */
  function announce(shell, previous, snapshot) {
    if (!previous || previous.running === snapshot.running) return;
    if (snapshot.running) shell.announce('Health check started');
    else shell.announce(`Health check finished: ${outcomeWords(snapshot)}`, snapshot.outcome === 'failed');
  }

  function outcomeWords(snapshot) {
    const failedCount = count(snapshot, 'failed');
    return snapshot.outcome === 'failed' ? `${failedCount} ${FINISHED.failed}` : (FINISHED[snapshot.outcome] ?? '');
  }

  function count(snapshot, status) {
    return snapshot.steps.filter((step) => step.status === status).length;
  }

  /** The summary: not run yet, the running step and what it waits for, or the outcome and when it ran. */
  function summaryLines(snapshot) {
    const total = snapshot.steps.length;
    if (snapshot.running) {
      const at = snapshot.steps.findIndex(({ status }) => status === 'running');
      const step = STEPS[snapshot.steps[at]?.id];
      return [el('p', 'panel-muted', step ? `Running: step ${at + 1} of ${total}, ${step.waiting}` : 'Running…')];
    }
    if (!snapshot.outcome) return [el('p', 'panel-muted', 'Not run yet')];
    const words = { passed: `All ${total} passed`, failed: `${count(snapshot, 'failed')} failed`, incomplete: `Incomplete: ${count(snapshot, 'skipped')} skipped` };
    const lines = [el('p', 'hc-outcome', words[snapshot.outcome] ?? '')];
    if (snapshot.startedAt && snapshot.finishedAt) {
      const ran = el('p', 'panel-muted');
      ran.append('Ran ', timeElement(snapshot.startedAt), ` · took ${duration(Date.parse(snapshot.finishedAt) - Date.parse(snapshot.startedAt))}`);
      lines.push(ran);
    }
    return lines;
  }

  /** A duration as "12 s" or "2 min 5 s". */
  function duration(ms) {
    const seconds = Math.max(0, Math.round(ms / 1000));
    return seconds < 60 ? `${seconds} s` : `${Math.floor(seconds / 60)} min ${seconds % 60} s`;
  }

  function stepRow(panel, snapshot, step, index) {
    const item = el('li', `panel-row hc-step hc-step-${step.status}`);
    const details = el('div', 'panel-details');
    const line = el('div', 'hc-step-line');
    const mark = step.status === 'pending' && snapshot.running ? MARKS.waiting : (MARKS[step.status] ?? MARKS.pending);
    line.append(chip(mark), el('span', 'hc-step-name', `${index + 1}. ${STEPS[step.id].name}`), el('span', 'panel-muted hc-duration', step.durationMs === null ? '' : duration(step.durationMs)));
    details.append(line, ...stepDetails(snapshot, step));
    item.append(details);
    if (step.id === 'permissions' && step.status === 'failed') item.append(showPermissions(panel.shell));
    return item;
  }

  /** A step's lines under its name: the test send's recipient and text, then a failed step's part and hint, or a skipped one's hint. */
  function stepDetails(snapshot, step) {
    const lines = [];
    if (step.id === 'send' && snapshot.testSend && !snapshot.running) lines.push(el('p', 'panel-recipient', `To ${snapshot.testSend.to}`), el('p', 'panel-text', snapshot.testSend.text));
    if (step.status === 'failed') lines.push(el('p', 'hc-part', `Look at: ${step.part ?? ''}`), el('p', 'panel-reason', step.hint ?? ''));
    if (step.status === 'skipped') lines.push(el('p', 'panel-muted', step.hint ?? ''));
    return lines;
  }

  function showPermissions(shell) {
    const actions = el('div', 'panel-actions');
    const show = button('Show Permissions', 'panel-button', () => shell.select('permissions'));
    show.dataset.focusKey = 'show-permissions';
    actions.append(show);
    return actions;
  }

  /**
   * The sheet every run goes through: the handle field (the one last run with, selected), what will be sent and to whom
   * (main's exact text), the paused notice, and the primary button saying which run it starts.
   */
  function runSheet(panel) {
    const { dialog, form, fields, lines, save } = sheet(panel.section, { id: 'hc-sheet', title: 'Run Health Check', addFields: sheetFields });
    save.setAttribute('aria-describedby', fields.preview.id);
    const refresh = () => showDraft(panel, { fields, lines, save });
    fields.input.addEventListener('input', () => {
      markInvalid(fields.input, lines, '');
      refresh();
    });
    dialog.addEventListener('close', () => returnFocus(panel.section, panel.frame.heading, panel.run));
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      void startRun(panel, { dialog, fields, lines, save });
    });
    return {
      open() {
        fields.input.value = panel.snapshot?.handle ?? '';
        markInvalid(fields.input, lines, '');
        save.disabled = false;
        refresh();
        dialog.showModal();
        fields.input.focus();
        fields.input.select();
      },
      refreshed: () => dialog.open && refresh(),
    };
  }

  /** The sheet's field, its help, and the preview of what will be sent. */
  function sheetFields(form) {
    const input = field(form, 'hc-handle', 'Send the test text to', Object.assign(el('input', 'panel-input'), { type: 'text', spellcheck: false, autocomplete: 'off' }));
    const help = el('p', 'panel-muted hc-help', 'A phone number or email you own. Leave empty to skip the test send (steps 4–7).');
    help.id = 'hc-handle-help';
    input.setAttribute('aria-describedby', help.id);
    const preview = el('div', 'hc-preview');
    preview.id = 'hc-preview';
    const to = el('p', 'hc-preview-to');
    const text = el('p', 'hc-preview-text');
    preview.append(to, text);
    form.append(help, preview);
    return { input, preview, to, text };
  }

  /** Shows the draft: to whom (or no test send), the exact text, the paused notice, and the primary button's words. */
  function showDraft(panel, { fields, lines, save }) {
    const handle = sendTo(panel, fields);
    const paused = panel.snapshot?.paused === true;
    const sends = handle !== '';
    fields.to.replaceChildren(el('span', 'hc-preview-label', 'To '), sends ? handle : 'No test send');
    fields.text.textContent = sends ? (panel.snapshot?.text ?? '') : '';
    fields.text.hidden = !sends;
    lines.notice.hidden = !paused;
    lines.notice.textContent = paused ? 'Sending is paused, so the test send will be skipped. Turn off Pause All Sends to include it.' : '';
    save.textContent = sends ? 'Send Test and Run' : 'Run Without Test Send';
  }

  /** The handle the draft sends the test text to: the field's, unless it is blank or sending is paused ('' for none). */
  function sendTo(panel, fields) {
    return panel.snapshot?.paused === true ? '' : fields.input.value.trim();
  }

  /** Starts the run the primary button names: with the handle only when the draft shows a test send, else without one. */
  async function startRun(panel, { dialog, fields, lines, save }) {
    if (save.disabled) return;
    save.disabled = true;
    const handle = sendTo(panel, fields);
    const answer = await api.run(handle === '' ? {} : { handle });
    save.disabled = false;
    if (answer?.ok) {
      dialog.close();
      return;
    }
    markInvalid(fields.input, lines, REFUSED);
    fields.input.focus();
  }

  /** Marks the field invalid with this reason ('' clears it). */
  function markInvalid(input, lines, reason) {
    lines.error.textContent = reason;
    if (reason) input.setAttribute('aria-invalid', 'true');
    else input.removeAttribute('aria-invalid');
  }
})();
