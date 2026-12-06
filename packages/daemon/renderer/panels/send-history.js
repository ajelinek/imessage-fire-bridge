// The tray popover's Send History panel (F021, "Ledger Rows with Inline Trace"), plain JS: it registers with the shell
// (window.Popover.addPanel) and uses only its own section and its own preload API (window.popover.sendHistory), whose one
// intent is refresh (Try Again). Read-only: it shows each snapshot main sends, the bridge's most recent sends newest
// first, one row per send: recipient, text, a status chip (a shape and a word, never colour alone), when it was created
// (or, scheduled, when it goes) and "by" the app that requested it, the name the Connected Apps panel shows; a failed,
// unconfirmed (it may have been sent) or retrying send adds its reason line and a scan cue. Details discloses the
// send's trace in place: its times, the app (with its full id, as the menu names it), who asked ("you", or a trusted
// person's text) and each attempt (number, time,
// service, method, outcome; never a body). The heading counts the sends and sums up the failures. The list's frame,
// states, rows and open-status chips are the shell's shared parts (Popover.ui); this adds only what is history's own.
// Untrusted text (recipients, messages, app names, reasons) is only ever set with textContent. F023: while the owner
// can see a failure in the list (the window visible, its tab selected, a loaded list holding one), it tells main,
// through its seen intent, the newest failure's time, which clears the menu bar's failed-send badge; checked after each
// loaded list, on the window's visibility change and when its tab is selected (its own section's hidden attribute). The
// failed mark is the shell's panel-mark-failed; F027: the delivered dot and the cancelled dash are the shell's
// panel-mark-passed and panel-mark-skipped.
(() => {
  const api = window.popover.sendHistory;
  const { el, button, recipientLabel, recipientLine, appLabel, textLine, formatTime, shortTime, fullTime, timeElement } = Popover.ui;
  const { OPEN_STATUSES, chip, listView } = Popover.ui;
  // Every status's word and mark: the open ones (the shell's) and the finished ones.
  const STATUS = {
    ...OPEN_STATUSES,
    sent: ['Sent', 'sh-mark-sent'],
    delivered: ['Delivered', 'panel-mark-passed'],
    failed: ['Failed', 'panel-mark-failed'],
    unconfirmed: ['Unconfirmed', 'panel-mark-failed'],
    cancelled: ['Cancelled', 'panel-mark-skipped'],
  };
  // The statuses shown as failures (highlighted, summed up, and acknowledged for the badge).
  const FAILURES = new Set(['failed', 'unconfirmed']);
  // A failed, unconfirmed or retrying row's scan cue and reason line.
  const ATTENTION = {
    failed: { rowClass: 'sh-row-failed', reasonClass: 'panel-reason sh-reason-failed', reason: (reason) => (reason ? `Failed: ${reason}` : 'Failed') },
    unconfirmed: { rowClass: 'sh-row-failed', reasonClass: 'panel-reason sh-reason-failed', reason: () => 'May have been sent; check Messages' },
    retry_wait: { rowClass: 'sh-row-retrying', reasonClass: 'panel-reason', reason: (reason) => (reason ? `Retrying · last try: ${reason}` : 'Retrying') },
  };
  const ICON = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 20"><path d="M3.5 10a6.5 6.5 0 1 0 1.9-4.6"/><path d="M3 3.2v3h3"/><path d="M10 6.5V10l2.5 1.5"/></svg>';

  Popover.addPanel({
    id: 'send-history',
    label: 'History',
    icon: ICON,
    order: 20,
    css: 'panels/send-history.css',
    render: renderPanel,
  });

  function renderPanel(section) {
    const view = listView(section, {
      title: 'Send History',
      failedLine: 'Couldn’t load send history',
      emptyLine: 'No sends yet',
      emptyDetail: 'Sends from your connected apps appear here.',
      retry: () => api.refresh(),
    });
    // The requestIds whose trace is open, kept across snapshots; and (F023) the newest failure the list shows.
    const panel = { section, view, expanded: new Set(), newestFailed: undefined };
    api.onSnapshot((snapshot) => showSnapshot(panel, snapshot));
    // F023: the owner may see the list once the window shows or this panel's tab is selected (its section shown).
    document.addEventListener('visibilitychange', () => reportSeen(panel));
    new MutationObserver(() => reportSeen(panel)).observe(section, { attributes: true, attributeFilter: ['hidden'] });
  }

  function showSnapshot(panel, snapshot) {
    panel.newestFailed = undefined;
    if (!panel.view.show(snapshot)) return;
    const { sends, hasMore } = snapshot;
    panel.view.count.textContent += failureSummary(sends);
    panel.view.rows(sends.map((send) => row(panel, send)));
    if (hasMore) panel.view.body.append(el('p', 'panel-muted sh-more', `Showing the ${sends.length} most recent sends.`));
    panel.newestFailed = newestFailure(sends);
    reportSeen(panel);
  }

  /** The newest failure's time as the bridge wrote it (its updatedAt, else its createdAt); undefined with none. */
  function newestFailure(sends) {
    const times = sends.filter(({ status }) => FAILURES.has(status)).map((send) => send.updatedAt ?? send.createdAt).filter(Boolean);
    return times.reduce((newest, at) => (newest === undefined || Date.parse(at) > Date.parse(newest) ? at : newest), undefined);
  }

  /**
   * F023: while the owner can see a failure in the list (the window shown, this panel's tab selected, a loaded list
   * holding one), tells main the failures up to the newest have been seen, which clears the menu bar's badge.
   */
  function reportSeen(panel) {
    if (panel.newestFailed === undefined || panel.section.hidden || document.visibilityState !== 'visible') return;
    void api.seen({ through: panel.newestFailed });
  }

  /** The heading's failure summary, e.g. " · 2 failed, 1 unconfirmed, 1 retrying"; '' with none. */
  function failureSummary(sends) {
    const parts = [
      ['failed', 'failed'],
      ['unconfirmed', 'unconfirmed'],
      ['retry_wait', 'retrying'],
    ].map(([status, word]) => [sends.filter((send) => send.status === status).length, word]);
    const shown = parts.filter(([count]) => count > 0).map(([count, word]) => `${count} ${word}`);
    return shown.length > 0 ? ` · ${shown.join(', ')}` : '';
  }

  function row(panel, send) {
    const status = STATUS[send.status] ?? OPEN_STATUSES.sending;
    const attention = ATTENTION[send.status];
    const item = el('li', attention ? `panel-row sh-row ${attention.rowClass}` : 'panel-row sh-row');
    const details = el('div', 'panel-details');
    details.append(recipientLine(send.to));
    if (send.text) details.append(historyText(send.text));
    details.append(metaLine(send, status));
    if (attention) details.append(el('p', attention.reasonClass, attention.reason(send.reason)));
    const trace = traceOf(send);
    trace.hidden = !panel.expanded.has(send.requestId);
    const actions = el('div', 'panel-actions');
    actions.append(detailsToggle(panel, send, status, trace));
    item.append(details, actions, trace);
    return item;
  }

  /** The shared message line, with history's own class. */
  function historyText(text) {
    const line = textLine(text);
    line.classList.add('sh-text');
    return line;
  }

  /** Line 3: the status chip · when · "by" the requesting app (its full id in the title). */
  function metaLine(send, status) {
    const meta = el('p', 'panel-muted panel-meta');
    const statusChip = chip(status);
    if (FAILURES.has(send.status)) statusChip.classList.add('sh-chip-failed');
    const app = el('span', 'sh-app', appLabel(send.requestedBy));
    app.title = send.requestedBy.id;
    meta.append(statusChip, ' · ', whenOf(send), ' · by ', app);
    return meta;
  }

  /** When the send was created (or, scheduled, when it goes, in its own zone), its full date in the title. */
  function whenOf(send) {
    const scheduled = send.status === 'scheduled' && send.sendAt;
    const iso = scheduled ? send.sendAt : send.createdAt;
    if (!iso) return '—';
    return timeElement(iso, scheduled ? `for ${formatTime(iso, send.timezone)}` : shortTime(iso, { weekday: true }));
  }

  /** The Details button: it shows or hides the row's trace, kept open across snapshots, and names its row. */
  function detailsToggle(panel, send, [word], trace) {
    trace.id = `sh-trace-${send.requestId}`;
    const toggle = button('Details', 'panel-button', () => {
      trace.hidden = !trace.hidden;
      toggle.setAttribute('aria-expanded', String(!trace.hidden));
      if (trace.hidden) panel.expanded.delete(send.requestId);
      else panel.expanded.add(send.requestId);
    });
    toggle.setAttribute('aria-expanded', String(!trace.hidden));
    toggle.setAttribute('aria-controls', trace.id);
    toggle.setAttribute('aria-label', `Details, ${recipientLabel(send.to)}, ${word}`);
    toggle.dataset.focusKey = `details:${send.requestId}`;
    return toggle;
  }

  /** The send's trace: its times and app (a missing time left out), then its attempts in order. */
  function traceOf(send) {
    const facts = el('dl', 'sh-facts');
    fact(facts, 'Created', send.createdAt && fullTime(send.createdAt));
    fact(facts, 'Sent', send.sentAt && fullTime(send.sentAt));
    fact(facts, 'Delivered', send.deliveredAt && fullTime(send.deliveredAt));
    fact(facts, 'Scheduled', send.sendAt && formatTime(send.sendAt, send.timezone));
    facts.append(el('dt', undefined, 'App'), appFact(send.requestedBy));
    fact(facts, 'Asked by', askedByLabel(send.askedBy));
    const trace = el('div', 'sh-trace');
    trace.append(facts, attemptsOf(send.attempts));
    return trace;
  }

  function fact(facts, term, value) {
    if (value) facts.append(el('dt', undefined, term), el('dd', undefined, value));
  }

  /** Who asked for the send: "you" (the owner), "Jane Doe’s text" (a trusted person's message); none for an older send. */
  function askedByLabel(askedBy) {
    if (askedBy?.kind === 'owner') return 'you';
    return askedBy?.kind === 'trusted_message' ? `${askedBy.fullName}’s text` : undefined;
  }

  /** The app as the Connected Apps panel names it: its name (or Unknown), Revoked, and its full id to select and compare. */
  function appFact({ id, name, revoked }) {
    const value = el('dd', undefined, revoked ? `${name ?? 'Unknown'} · Revoked` : (name ?? 'Unknown'));
    value.append(el('span', 'sh-id', id));
    return value;
  }

  function attemptsOf(attempts) {
    if (attempts.length === 0) return el('p', 'panel-muted sh-no-attempts', 'No attempts yet');
    const list = el('ol', 'sh-attempts');
    list.setAttribute('aria-label', 'Attempts');
    list.append(...attempts.map((attempt) => el('li', undefined, attemptLine(attempt))));
    return list;
  }

  /** "#2 · 3:41:07 PM · SMS · participant · Error: send_error". */
  function attemptLine({ n, at, service, method, result, error }) {
    const when = at ? new Date(at).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit', second: '2-digit' }) : '—';
    const outcome = result === 'sent' ? 'Sent' : `Error: ${error ?? result}`;
    return `#${n} · ${when} · ${service} · ${method} · ${outcome}`;
  }
})();
