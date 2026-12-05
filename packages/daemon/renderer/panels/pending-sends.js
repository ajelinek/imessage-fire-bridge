// The tray popover's Pending Sends panel (F017), plain JS: it registers with the shell (window.Popover.addPanel) and uses
// only its own section and its own preload API (window.popover.pendingSends). It shows each snapshot main sends: not
// linked, loading ("Loading…" only after 300 ms), couldn't load (with Try Again), no pending sends, or the list as the
// bridge gave it, one row per send with Edit… and Cancel Send… where the bridge allows them. Edit opens a sheet (a modal
// <dialog>) for the recipient, message and time; Cancel Send an alert that asks first. A sheet's unsaved draft is kept per
// request until it is saved or the request leaves the list, whatever closes the sheet; a live update never re-renders or
// closes an open dialog, and disables its action, with a notice, once its request can no longer be changed. Refusals show
// inside the open dialog, which stays open; a change done is announced on the shell's status line. Main checks every
// intent; untrusted text (recipients, messages, refusals) is only ever set with textContent.
(() => {
  const api = window.popover.pendingSends;
  const TEXT_PREVIEW = 300;
  const CONFIRM_PREVIEW = 80;
  const MAX_TEXT = 100000;
  const GROUP_PREFIX = /^(?:iMessage|SMS|RCS|any);[+-];/;
  // Each status's word and the shape of its mark (never colour alone).
  const STATUS = { scheduled: ['Scheduled', 'scheduled'], queued: ['Queued', 'queued'], retry_wait: ['Retrying', 'retrying'], claimed: ['Sending', 'sending'], sending: ['Sending', 'sending'] };
  const ICON = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 20"><path d="M3 4.5h14v9H8l-4 3v-3H3z"/><path d="M10 7v3l2 1"/></svg>';

  // The shell's API (popover.js), with the building blocks every panel shares; set when the shell renders the panel.
  let shell;
  const el = (...args) => shell.el(...args);
  const button = (...args) => shell.button(...args);

  /** How a recipient reads: a group chat's GUID by its last characters (the whole GUID kept for its title). */
  function recipientLabel(to) {
    return GROUP_PREFIX.test(to) ? `Group chat · ${to.slice(-6)}` : to;
  }

  /** A time in this zone (the system's when none), with the zone's short name. */
  function formatTime(iso, timeZone) {
    const options = { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short' };
    return new Intl.DateTimeFormat(undefined, timeZone ? { ...options, timeZone } : options).format(new Date(iso));
  }

  /** When the send goes, as its row says it. */
  function whenLine(send) {
    if (send.status === 'scheduled' && send.sendAt) return formatTime(send.sendAt, send.timezone);
    if (send.status === 'retry_wait' && send.nextAttemptAt) return `next try ${formatTime(send.nextAttemptAt)}`;
    return send.status === 'queued' ? 'Now — waiting for the Mac' : 'now';
  }

  function zoneLabel(timezone) {
    if (!timezone) return 'in the owner’s time zone';
    const short = new Intl.DateTimeFormat(undefined, { timeZone: timezone, timeZoneName: 'short' }).formatToParts(new Date()).find(({ type }) => type === 'timeZoneName');
    return short ? `${timezone} (${short.value})` : timezone;
  }

  Popover.addPanel({
    id: 'pending-sends',
    label: 'Sends',
    icon: ICON,
    order: 10,
    css: 'panels/pending-sends.css',
    render: renderPanel,
  });

  function renderPanel(section, given) {
    shell = given;
    const heading = el('h1', 'ps-heading', 'Pending Sends');
    heading.tabIndex = -1;
    const count = el('span', 'ps-count');
    heading.append(' ', count);
    const body = el('div', 'panel-group');
    section.append(heading, body);
    const panel = { section, shell, heading, count, body, sends: new Map(), drafts: new Map(), loadingTimer: undefined };
    panel.edit = editSheet(panel);
    panel.cancel = cancelAlert(panel);
    api.onSnapshot((snapshot) => showSnapshot(panel, snapshot));
  }

  function showSnapshot(panel, snapshot) {
    clearTimeout(panel.loadingTimer);
    panel.state = snapshot.state;
    // Only a loaded list replaces the sends and drops the drafts of requests that left it (A1); a failed, loading or
    // not-linked snapshot keeps both, so a blip never throws away an unsaved edit.
    if (snapshot.state === 'loaded') {
      panel.sends = new Map(snapshot.sends.map((send) => [send.requestId, send]));
      for (const requestId of [...panel.drafts.keys()].filter((id) => !panel.sends.has(id))) panel.drafts.delete(requestId);
    }
    panel.count.textContent = snapshot.state === 'loaded' ? `${snapshot.sends.length}${snapshot.hasMore ? '+' : ''}` : '';
    showBody(panel, snapshot);
    panel.edit.refreshed();
    panel.cancel.refreshed();
  }

  // The rows are replaced by requestId; the button that had focus keeps it when its row is still there.
  function showBody(panel, snapshot) {
    const { body } = panel;
    if (snapshot.state === 'loading') {
      panel.loadingTimer = shell.showLoading(body);
      return;
    }
    if (snapshot.state === 'notLinked') return shell.showState(body, 'This Mac isn’t linked to a bridge', 'Link it from the menu bar menu.');
    if (snapshot.state === 'failed') return shell.showState(body, 'Couldn’t load pending sends', snapshot.message, () => api.refresh());
    if (snapshot.sends.length === 0) return shell.showState(body, 'No pending sends', 'Scheduled and queued sends appear here.');
    return shell.showList(body, snapshot.sends.map((send) => row(panel, send)));
  }

  function row(panel, send) {
    const item = el('li', 'panel-row');
    const recipient = el('p', 'ps-recipient', recipientLabel(send.to));
    recipient.title = send.to;
    const text = el('p', 'ps-text', send.text.slice(0, TEXT_PREVIEW).replace(/\s+/g, ' '));
    const [word, mark] = STATUS[send.status] ?? STATUS.sending;
    const meta = el('p', 'panel-muted ps-meta');
    const chip = el('span', 'ps-chip');
    chip.append(el('span', `ps-mark ps-mark-${mark}`), el('span', undefined, word));
    meta.append(chip, ` · ${whenLine(send)} · by ${send.createdBy}`);
    if (send.status === 'scheduled' && send.timezone) meta.title = send.timezone;
    const details = el('div', 'panel-details');
    details.append(recipient, text, meta);
    if (send.status === 'retry_wait' && send.reason) details.append(el('p', 'ps-reason', `Last try: ${send.reason}`));
    item.append(details, actions(panel, send));
    return item;
  }

  function actions(panel, send) {
    const box = el('div', 'panel-actions ps-actions');
    if (send.canEdit) box.append(keyed(button('Edit…', 'panel-button', (event) => panel.edit.open(send.requestId, event.currentTarget)), send, 'edit'));
    if (send.canCancel) box.append(keyed(button('Cancel Send…', 'panel-button', (event) => panel.cancel.open(send.requestId, event.currentTarget)), send, 'cancel'));
    if (!send.canEdit && !send.canCancel) box.append(el('span', 'panel-muted', 'Can’t be changed while sending'));
    return box;
  }

  function keyed(node, send, action) {
    node.dataset.focusKey = `${action}:${send.requestId}`;
    return node;
  }

  /** Focus goes back to the button that opened the dialog, or to the heading when its row is gone. */
  function returnFocus(panel, opener) {
    shell.returnFocus(panel.body, panel.heading, opener);
  }

  /** Why the open dialog's request can't be changed now ('' while it can). */
  function blockedNotice(panel, send, can) {
    if (panel.state === 'notLinked') return 'This Mac isn’t linked to a bridge, so this send can’t be changed now.';
    if (send === undefined) return 'This send is no longer pending.';
    return send[can] ? '' : 'The Mac is sending this now, so it can’t be changed.';
  }

  // Disables the dialog's action, with a notice, once its request has left the list or can no longer be changed.
  function checkStillOpen(panel, state, can, action) {
    if (!state.requestId || !state.dialog.open) return;
    const notice = blockedNotice(panel, panel.sends.get(state.requestId), can);
    action.disabled = notice !== '' || state.busy;
    state.lines.notice.hidden = notice === '';
    state.lines.notice.textContent = notice;
  }

  function editSheet(panel) {
    const dialog = el('dialog', 'panel-dialog panel-sheet');
    dialog.setAttribute('aria-labelledby', 'ps-edit-title');
    const form = el('form', 'ps-form');
    form.noValidate = true;
    const title = el('h2', 'panel-dialog-title', 'Edit Send');
    title.id = 'ps-edit-title';
    const to = field(form, 'ps-edit-to', 'To', el('input', 'panel-input ps-mono'));
    to.autocomplete = 'off';
    to.spellcheck = false;
    const text = field(form, 'ps-edit-text', 'Message', el('textarea', 'panel-input'));
    text.rows = 6;
    text.maxLength = MAX_TEXT;
    const counter = el('p', 'panel-muted ps-counter');
    counter.id = 'ps-edit-counter';
    text.setAttribute('aria-describedby', counter.id);
    form.append(counter);
    const when = whenFields(form);
    const lines = shell.dialogLines(form);
    const footer = el('div', 'panel-footer');
    const close = button('Close', 'panel-button', () => dialog.requestClose ? dialog.requestClose() : dialog.close());
    const save = el('button', 'panel-button panel-default', 'Save Changes');
    save.type = 'submit';
    footer.append(close, save);
    form.prepend(title);
    form.append(footer);
    dialog.append(form);
    panel.section.append(dialog);
    const state = { dialog, lines, requestId: undefined, opener: undefined, busy: false };
    const inputs = { to, text, when, counter };

    text.addEventListener('input', () => updateCounter(inputs));
    text.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' && event.metaKey) form.requestSubmit();
    });
    // A draft is kept only when it differs from the request as listed, so an untouched open and close pins nothing (A1).
    dialog.addEventListener('close', () => {
      const send = panel.sends.get(state.requestId);
      const draft = draftOf(inputs);
      if (send && Object.keys(changesOf(send, draft)).length > 0) panel.drafts.set(send.requestId, draft);
      else panel.drafts.delete(state.requestId);
      returnFocus(panel, state.opener);
      state.requestId = undefined;
    });
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      void saveEdit(panel, state, inputs, save);
    });
    return {
      open(requestId, opener) {
        const send = panel.sends.get(requestId);
        if (!send) return;
        Object.assign(state, { requestId, opener, busy: false });
        fillDraft(inputs, panel.drafts.get(requestId) ?? draftOf(null, send), send);
        lines.error.textContent = '';
        dialog.showModal();
        checkStillOpen(panel, state, 'canEdit', save);
      },
      refreshed: () => checkStillOpen(panel, state, 'canEdit', save),
    };
  }

  function field(form, id, label, input) {
    const labelNode = el('label', 'panel-label', label);
    labelNode.htmlFor = id;
    input.id = id;
    form.append(labelNode, input);
    return input;
  }

  /** The time choice: send now, or at a local date-time (in the request's zone, shown beside it). */
  function whenFields(form) {
    const fieldset = el('fieldset', 'ps-when');
    fieldset.append(el('legend', 'panel-label', 'When'));
    const now = radio(fieldset, 'now', 'Send now');
    const at = radio(fieldset, 'at', 'At:');
    const time = el('input', 'panel-input ps-time');
    time.type = 'datetime-local';
    time.step = 1;
    time.setAttribute('aria-label', 'Send at');
    const zone = el('span', 'panel-muted ps-zone');
    time.setAttribute('aria-describedby', 'ps-edit-zone');
    zone.id = 'ps-edit-zone';
    at.parentElement.append(time, zone);
    fieldset.addEventListener('change', () => {
      time.disabled = now.checked;
    });
    form.append(fieldset);
    return { now, at, time, zone };
  }

  function radio(fieldset, value, label) {
    const labelNode = el('label', 'ps-radio');
    const input = el('input');
    input.type = 'radio';
    input.name = 'ps-when';
    input.value = value;
    labelNode.append(input, ` ${label}`);
    fieldset.append(labelNode);
    return input;
  }

  /** The form's values, or (with none) the request's own: its recipient, text, and time (local, '' to send now). */
  function draftOf(inputs, send) {
    if (!inputs) return { to: send.to, text: send.text, now: send.localSendAt === null, time: send.localSendAt ?? '' };
    return { to: inputs.to.value, text: inputs.text.value, now: inputs.when.now.checked, time: inputs.when.time.value };
  }

  function fillDraft(inputs, draft, send) {
    inputs.to.value = draft.to;
    inputs.text.value = draft.text;
    inputs.when.now.checked = draft.now;
    inputs.when.at.checked = !draft.now;
    inputs.when.time.value = draft.time;
    inputs.when.time.disabled = draft.now;
    inputs.when.zone.textContent = zoneLabel(send.timezone);
    updateCounter(inputs);
  }

  function updateCounter({ text, counter }) {
    counter.textContent = `${text.value.length.toLocaleString()} / ${MAX_TEXT.toLocaleString()}`;
  }

  /** The fields that changed from the request as listed: only those are sent. */
  function changesOf(send, draft) {
    const changes = {};
    if (draft.to !== send.to) changes.to = draft.to;
    if (draft.text !== send.text) changes.text = draft.text;
    if (draft.now && send.localSendAt !== null) changes.sendAt = null;
    if (!draft.now && withSeconds(draft.time) !== (send.localSendAt ?? '')) changes.sendAt = draft.time;
    return changes;
  }

  /** A local date-time with its seconds (the time input leaves out :00), as the bridge shows one. */
  function withSeconds(local) {
    return local.length === 16 ? `${local}:00` : local;
  }

  async function saveEdit(panel, state, inputs, save) {
    const send = panel.sends.get(state.requestId);
    if (!send || state.busy) return;
    const draft = draftOf(inputs);
    const changes = changesOf(send, draft);
    if (Object.keys(changes).length === 0) {
      state.lines.error.textContent = 'Nothing has changed.';
      return;
    }
    state.lines.error.textContent = '';
    state.busy = true;
    save.disabled = true;
    const answer = await api.edit({ requestId: send.requestId, ...changes });
    state.busy = false;
    if (answer?.ok) {
      // Saved: the draft goes, and clearing requestId first keeps the close handler from keeping it again.
      panel.drafts.delete(send.requestId);
      state.requestId = undefined;
      state.dialog.close();
      panel.shell.announce('Changes saved.');
    } else {
      state.lines.error.textContent = answer?.message ?? 'That didn’t work. Try again.';
      checkStillOpen(panel, state, 'canEdit', save);
    }
  }

  function cancelAlert(panel) {
    const dialog = el('dialog', 'panel-dialog panel-alert');
    dialog.setAttribute('role', 'alertdialog');
    dialog.setAttribute('aria-labelledby', 'ps-cancel-title');
    dialog.setAttribute('aria-describedby', 'ps-cancel-detail');
    const title = el('h2', 'panel-dialog-title', 'Cancel this send?');
    title.id = 'ps-cancel-title';
    const detail = el('div', 'ps-cancel-detail');
    detail.id = 'ps-cancel-detail';
    const recipient = el('p', 'ps-recipient');
    const preview = el('p', 'panel-muted');
    detail.append(recipient, preview);
    dialog.append(title, detail);
    const lines = shell.dialogLines(dialog);
    const footer = el('div', 'panel-footer');
    const keep = button('Keep Send', 'panel-button panel-default', () => dialog.close());
    keep.autofocus = true;
    const cancel = button('Cancel Send', 'panel-button panel-destructive');
    footer.append(keep, cancel);
    dialog.append(footer);
    panel.section.append(dialog);
    const state = { dialog, lines, requestId: undefined, opener: undefined, busy: false };
    cancel.addEventListener('click', () => void cancelSend(panel, state, cancel));
    dialog.addEventListener('close', () => {
      returnFocus(panel, state.opener);
      state.requestId = undefined;
    });
    return {
      open(requestId, opener) {
        const send = panel.sends.get(requestId);
        if (!send) return;
        Object.assign(state, { requestId, opener, busy: false });
        recipient.textContent = recipientLabel(send.to);
        recipient.title = send.to;
        preview.textContent = send.text.slice(0, CONFIRM_PREVIEW).replace(/\s+/g, ' ');
        lines.error.textContent = '';
        dialog.showModal();
        keep.focus();
        checkStillOpen(panel, state, 'canCancel', cancel);
      },
      refreshed: () => checkStillOpen(panel, state, 'canCancel', cancel),
    };
  }

  async function cancelSend(panel, state, cancel) {
    if (!state.requestId || state.busy) return;
    state.busy = true;
    cancel.disabled = true;
    const answer = await api.cancel({ requestId: state.requestId });
    state.busy = false;
    if (answer?.ok) {
      // Cancelled: its row is about to go, so focus goes to the heading rather than back to the row's button.
      state.opener = undefined;
      state.dialog.close();
      panel.shell.announce('Send cancelled.');
    } else {
      state.lines.error.textContent = answer?.message ?? 'That didn’t work. Try again.';
      checkStillOpen(panel, state, 'canCancel', cancel);
    }
  }
})();
