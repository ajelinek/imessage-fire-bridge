// The tray popover's Trusted People panel (F018), plain JS: it registers with the shell (window.Popover.addPanel) and uses
// only its own section and its own preload API (window.popover.trustedPeople). It shows each snapshot main sends: not
// linked, loading ("Loading…" only after 300 ms), couldn't load (with Try Again), no trusted people, or the list as the
// bridge gave it, one row per person (full name, then phone number and email as stored) with Edit… and Remove…. Add
// Person… and Edit… open a sheet (a modal <dialog>) for the name, phone number and email; Remove… an alert that asks
// first, Keep being the default. A sheet's unsaved draft is kept per person (and one for a new person) until it is saved
// or the person leaves the list, whatever closes the sheet; a live update never re-renders or closes an open dialog, and
// disables its action, with a notice, once its person has left the list. Refusals show inside the open dialog, which
// stays open; a change done is announced on the shell's status line. Main and the bridge check every intent; names,
// phone numbers, emails and refusals are only ever set with textContent.
(() => {
  const api = window.popover.trustedPeople;
  // The draft key of a person not on the list yet.
  const NEW_PERSON = 'new';
  const ICON = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 20"><circle cx="10" cy="6.5" r="3.5"/><path d="M3.5 17.5c.6-3.6 3.2-5.5 6.5-5.5s5.9 1.9 6.5 5.5z"/></svg>';
  const FAILED_ANSWER = 'That didn’t work. Try again.';

  // The shell's API (popover.js), with the building blocks every panel shares; set when the shell renders the panel.
  let shell;
  const el = (...args) => shell.el(...args);
  const button = (...args) => shell.button(...args);

  Popover.addPanel({
    id: 'trusted-people',
    label: 'Trusted People',
    icon: ICON,
    order: 40,
    css: 'panels/trusted-people.css',
    render: renderPanel,
  });

  function renderPanel(section, given) {
    shell = given;
    const heading = el('h1', 'tp-heading', 'Trusted People');
    heading.tabIndex = -1;
    const header = el('div', 'tp-header');
    const add = button('Add Person…', 'panel-button', (event) => panel.sheet.open(undefined, event.currentTarget));
    add.dataset.focusKey = 'add';
    header.append(heading, add);
    const explainer = el('p', 'panel-muted tp-explainer', 'Agents may auto-reply to and act for these people without asking. This list never limits who the bridge can send to.');
    const body = el('div', 'panel-group');
    section.append(header, explainer, body);
    const panel = { section, shell, heading, body, state: 'loading', people: new Map(), drafts: new Map(), loadingTimer: undefined };
    panel.sheet = personSheet(panel);
    panel.removal = removeAlert(panel);
    api.onSnapshot((snapshot) => showSnapshot(panel, snapshot));
  }

  function showSnapshot(panel, snapshot) {
    clearTimeout(panel.loadingTimer);
    panel.state = snapshot.state;
    // Only a loaded list replaces the people and drops the drafts of those who left it; a failed, loading or not-linked
    // snapshot keeps both, so a blip never throws away an unsaved edit.
    if (snapshot.state === 'loaded') {
      panel.people = new Map(snapshot.people.map((person) => [person.id, person]));
      for (const key of [...panel.drafts.keys()].filter((id) => id !== NEW_PERSON && !panel.people.has(id))) panel.drafts.delete(key);
    }
    showBody(panel, snapshot);
    panel.sheet.refreshed();
    panel.removal.refreshed();
  }

  // The rows are replaced by id; the button that had focus keeps it when its row is still there.
  function showBody(panel, snapshot) {
    const { body } = panel;
    if (snapshot.state === 'loading') {
      panel.loadingTimer = shell.showLoading(body);
      return;
    }
    if (snapshot.state === 'notLinked') return shell.showState(body, 'This Mac isn’t linked to a bridge', 'Link it from the menu bar menu.');
    if (snapshot.state === 'failed') return shell.showState(body, 'Couldn’t load trusted people', snapshot.message, () => api.refresh());
    if (snapshot.people.length === 0) return shell.showState(body, 'No trusted people yet.', 'Add the people agents may act for without asking.');
    return shell.showList(body, snapshot.people.map((person) => row(panel, person)));
  }

  function row(panel, person) {
    const item = el('li', 'panel-row tp-row');
    const details = el('div', 'panel-details');
    details.append(el('p', 'tp-name', person.fullName));
    for (const contact of [person.phone, person.email]) if (contact) details.append(el('p', 'panel-muted tp-contact', contact));
    const actions = el('div', 'panel-actions');
    actions.append(
      rowButton('Edit…', `Edit ${person.fullName}`, `edit:${person.id}`, (opener) => panel.sheet.open(person.id, opener)),
      rowButton('Remove…', `Remove ${person.fullName}`, `remove:${person.id}`, (opener) => panel.removal.open(person.id, opener)),
    );
    item.append(details, actions);
    return item;
  }

  function rowButton(label, accessibleName, focusKey, open) {
    const node = button(label, 'panel-button', (event) => open(event.currentTarget));
    node.setAttribute('aria-label', accessibleName);
    node.dataset.focusKey = focusKey;
    return node;
  }

  /** Focus goes back to the button that opened the dialog (Add Person… is in the header), or to the heading. */
  function returnFocus(panel, opener) {
    shell.returnFocus(panel.section, panel.heading, opener);
  }

  /** Why the open dialog's person can't be changed now ('' while they can, and always for a new person). */
  function blockedNotice(panel, id) {
    if (panel.state === 'notLinked') return 'This Mac isn’t linked to a bridge, so the list can’t be changed now.';
    return id === undefined || panel.people.has(id) ? '' : 'This person is no longer on the list.';
  }

  // Disables the dialog's action, with a notice, once its person has left the list (or the Mac isn't linked).
  function checkStillOpen(panel, state, action) {
    if (!state.dialog.open) return;
    const notice = blockedNotice(panel, state.id);
    action.disabled = notice !== '' || state.busy;
    state.lines.notice.hidden = notice === '';
    state.lines.notice.textContent = notice;
  }

  /** A modal dialog of this kind (sheet or alert) in the panel's section, labelled by its title. */
  function dialogOf(panel, kind, title, role) {
    const dialog = el('dialog', `panel-dialog panel-${kind} tp-${kind}`);
    title.id = `tp-${kind}-title`;
    dialog.setAttribute('aria-labelledby', title.id);
    if (role) dialog.setAttribute('role', role);
    panel.section.append(dialog);
    return dialog;
  }

  function personSheet(panel) {
    const title = el('h2', 'panel-dialog-title');
    const dialog = dialogOf(panel, 'sheet', title);
    const form = el('form', 'tp-form');
    form.noValidate = true;
    const inputs = {
      fullName: field(form, 'tp-full-name', 'Full name', 'text'),
      phone: field(form, 'tp-phone', 'Phone', 'tel'),
      email: field(form, 'tp-email', 'Email', 'email'),
    };
    inputs.fullName.required = true;
    inputs.fullName.autocomplete = 'off';
    const hint = el('p', 'panel-muted tp-hint', 'At least one phone number or email.');
    hint.id = 'tp-contact-hint';
    inputs.phone.setAttribute('aria-describedby', hint.id);
    inputs.email.setAttribute('aria-describedby', hint.id);
    form.append(hint);
    const lines = shell.dialogLines(form);
    const save = el('button', 'panel-button panel-default', 'Save');
    save.type = 'submit';
    form.append(footer(button('Cancel', 'panel-button', () => dialog.close()), save));
    form.prepend(title);
    dialog.append(form);
    const state = { dialog, lines, id: undefined, key: undefined, opener: undefined, busy: false };

    // A draft is kept only when it differs from the person as listed (or, for a new person, has anything in it).
    dialog.addEventListener('close', () => {
      if (state.key !== undefined) keepDraft(panel, state, inputs);
      returnFocus(panel, state.opener);
      state.key = undefined;
    });
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      void savePerson(panel, state, inputs, save);
    });
    return {
      open(id, opener) {
        const person = id === undefined ? undefined : panel.people.get(id);
        if (id !== undefined && !person) return;
        const key = id ?? NEW_PERSON;
        Object.assign(state, { id, key, opener, busy: false });
        title.textContent = person ? 'Edit Person' : 'Add Person';
        fillDraft(inputs, panel.drafts.get(key) ?? draftOf(null, person));
        lines.error.textContent = '';
        dialog.showModal();
        inputs.fullName.focus();
        checkStillOpen(panel, state, save);
      },
      refreshed: () => checkStillOpen(panel, state, save),
    };
  }

  function field(form, id, label, type) {
    const labelNode = el('label', 'panel-label', label);
    labelNode.htmlFor = id;
    const input = el('input', 'panel-input');
    input.id = id;
    input.type = type;
    input.spellcheck = false;
    form.append(labelNode, input);
    return input;
  }

  function footer(...buttons) {
    const node = el('div', 'panel-footer');
    node.append(...buttons);
    return node;
  }

  /** The form's values, or (with none) the person's own ('' for a new person). */
  function draftOf(inputs, person) {
    if (!inputs) return { fullName: person?.fullName ?? '', phone: person?.phone ?? '', email: person?.email ?? '' };
    return { fullName: inputs.fullName.value, phone: inputs.phone.value, email: inputs.email.value };
  }

  function fillDraft(inputs, draft) {
    for (const name of Object.keys(inputs)) inputs[name].value = draft[name];
  }

  function keepDraft(panel, state, inputs) {
    const draft = draftOf(inputs);
    const listed = draftOf(null, state.id === undefined ? undefined : panel.people.get(state.id));
    const changed = Object.keys(draft).some((name) => draft[name] !== listed[name]);
    if (changed && (state.id === undefined || panel.people.has(state.id))) panel.drafts.set(state.key, draft);
    else panel.drafts.delete(state.key);
  }

  /** Whether the sheet's person has a full name and at least one phone number or email (the bridge checks the rest). */
  function isComplete({ fullName, phone, email }) {
    return fullName.trim() !== '' && (phone.trim() !== '' || email.trim() !== '');
  }

  async function savePerson(panel, state, inputs, save) {
    if (state.busy || state.key === undefined) return;
    const person = draftOf(inputs);
    if (!isComplete(person)) {
      state.lines.error.textContent = 'Enter a full name and at least one phone number or email.';
      return;
    }
    state.lines.error.textContent = '';
    state.busy = true;
    save.disabled = true;
    const answer = state.id === undefined ? await api.add(person) : await api.update({ id: state.id, ...person });
    state.busy = false;
    if (answer?.ok) return personSaved(panel, state);
    state.lines.error.textContent = answer?.message ?? FAILED_ANSWER;
    checkStillOpen(panel, state, save);
  }

  // Saved: the draft goes, and clearing the key first keeps the close handler from keeping it again.
  function personSaved(panel, state) {
    panel.drafts.delete(state.key);
    state.key = undefined;
    state.dialog.close();
    panel.shell.announce(state.id === undefined ? 'Person added.' : 'Changes saved.');
  }

  function removeAlert(panel) {
    const title = el('h2', 'panel-dialog-title');
    const dialog = dialogOf(panel, 'alert', title, 'alertdialog');
    const detail = el('p', 'panel-muted', 'Agents will ask before acting for them.');
    detail.id = 'tp-remove-detail';
    dialog.setAttribute('aria-describedby', detail.id);
    dialog.append(title, detail);
    const lines = shell.dialogLines(dialog);
    const keep = button('Keep', 'panel-button panel-default', () => dialog.close());
    keep.autofocus = true;
    const remove = button('Remove', 'panel-button panel-destructive');
    dialog.append(footer(keep, remove));
    const state = { dialog, lines, id: undefined, opener: undefined, busy: false };
    remove.addEventListener('click', () => void removePerson(panel, state, remove));
    dialog.addEventListener('close', () => {
      returnFocus(panel, state.opener);
      state.id = undefined;
    });
    return {
      open(id, opener) {
        const person = panel.people.get(id);
        if (!person) return;
        Object.assign(state, { id, opener, busy: false });
        title.textContent = `Remove ${person.fullName} from Trusted People?`;
        lines.error.textContent = '';
        dialog.showModal();
        keep.focus();
        checkStillOpen(panel, state, remove);
      },
      refreshed: () => checkStillOpen(panel, state, remove),
    };
  }

  async function removePerson(panel, state, remove) {
    if (state.id === undefined || state.busy) return;
    state.busy = true;
    remove.disabled = true;
    const answer = await api.remove({ id: state.id });
    state.busy = false;
    if (answer?.ok) {
      // Removed: their row is about to go, so focus goes to the heading rather than back to the row's Remove… button.
      state.opener = undefined;
      state.dialog.close();
      panel.shell.announce('Person removed.');
    } else {
      state.lines.error.textContent = answer?.message ?? FAILED_ANSWER;
      checkStillOpen(panel, state, remove);
    }
  }
})();
