// The tray popover's Settings panel (F025), plain JS: it registers with the shell (window.Popover.addPanel) and uses only
// its own section and its own preload API (window.popover.settings). It shows each snapshot main sends: not linked,
// loading ("Loading…" only after 300 ms), couldn't load (with Try Again), or the bridge's settings in three groups.
// General's default phone region (a select of the snapshot's regions, named by Intl.DisplayNames) and keep-awake (a
// switch) save in place on change; Sending Attempts and Retry Waits, whose two values are checked against each other,
// are edited in a sheet (a modal <dialog>) and saved together. A sheet keeps its unsaved draft however it closes, until
// saved; a live snapshot never overwrites or closes an open sheet, and outside Linked disables its Save with a notice.
// A refusal shows by its field (the bridge's reason under it, the field marked invalid and focused) or in the sheet's
// alert line; an in-place refusal reverts the control and shows its reason under the row and on the shell's status
// line. Main checks every intent; text is only ever set with textContent.
(() => {
  const api = window.popover.settings;
  const LOADING_DELAY_MS = 300;
  const WHOLE_NUMBER = /^\d+$/;
  const ICON = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 20"><path d="M3 6h8M15 6h2M3 14h2M9 14h8"/><circle cx="13" cy="6" r="2"/><circle cx="7" cy="14" r="2"/></svg>';
  const NOT_LINKED_NOTICE = 'This Mac isn’t linked to a bridge, so settings can’t be saved now.';
  const FAILED = 'That didn’t work. Try again.';
  const DURATION_UNITS = [['day', 86400], ['hour', 3600], ['minute', 60], ['second', 1]];
  /** A new element with this class (and text, set as text). */
  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function button(label, className, onClick) {
    const node = el('button', className, label);
    node.type = 'button';
    if (onClick) node.addEventListener('click', onClick);
    return node;
  }

  /** A whole number of seconds in plain words ("1 hour 30 minutes"); '' under a minute. */
  function durationWords(seconds) {
    if (!(seconds >= 60)) return '';
    let left = seconds;
    const parts = [];
    for (const [unit, size] of DURATION_UNITS) {
      const count = Math.floor(left / size);
      left -= count * size;
      if (count > 0) parts.push(`${count.toLocaleString()} ${unit}${count === 1 ? '' : 's'}`);
    }
    return parts.join(' ');
  }

  /** How a setting's value reads: its number and unit, and for a wait of a minute or more, its plain words. */
  function valueText(field, value) {
    const words = field.duration ? durationWords(value) : '';
    return `${value.toLocaleString()} ${field.unit}${words ? ` (${words})` : ''}`;
  }

  function regionName(code) {
    try {
      return new Intl.DisplayNames(undefined, { type: 'region' }).of(code) ?? code;
    } catch {
      return code;
    }
  }

  Popover.addPanel({ id: 'settings', label: 'Settings', icon: ICON, order: 90, css: 'panels/settings.css', render: renderPanel });

  function renderPanel(section, shell) {
    const heading = el('h1', 'st-heading', 'Settings');
    heading.tabIndex = -1;
    const stateBox = el('div', 'st-group');
    const view = el('div', 'st-view');
    section.append(heading, stateBox, view);
    const panel = { section, shell, heading, stateBox, view, state: undefined, settings: undefined, regions: [], loadingTimer: undefined };
    panel.general = generalGroup(panel);
    panel.sheets = sheetSpecs().map((spec) => sheetGroup(panel, spec));
    api.onSnapshot((snapshot) => showSnapshot(panel, snapshot));
  }

  function showSnapshot(panel, snapshot) {
    clearTimeout(panel.loadingTimer);
    panel.state = snapshot.state;
    const loaded = snapshot.state === 'loaded';
    if (loaded) Object.assign(panel, { settings: snapshot.settings, regions: snapshot.regions });
    panel.view.hidden = !loaded;
    panel.stateBox.hidden = loaded;
    if (loaded) {
      panel.general.fill();
      panel.sheets.forEach((sheet) => sheet.fill());
    } else {
      showState(panel, snapshot);
    }
    panel.sheets.forEach((sheet) => sheet.refreshed());
  }

  function showState(panel, snapshot) {
    panel.stateBox.replaceChildren();
    if (snapshot.state === 'loading') {
      panel.loadingTimer = setTimeout(() => stateLines(panel, 'Loading…'), LOADING_DELAY_MS);
    } else if (snapshot.state === 'notLinked') {
      stateLines(panel, 'This Mac isn’t linked to a bridge', 'Link it from the menu bar menu.');
    } else {
      stateLines(panel, 'Couldn’t load settings', snapshot.message, true);
    }
  }

  /** A state inside the group box: its line, a muted line, and Try Again after a failed load. */
  function stateLines(panel, line, detail, failed = false) {
    const state = el('div', 'st-state');
    state.append(el('p', failed ? 'st-state-line st-error' : 'st-state-line', line));
    if (detail) state.append(el('p', 'st-muted', detail));
    if (failed) state.append(button('Try Again', 'st-button', () => api.refresh()));
    panel.stateBox.replaceChildren(state);
  }

  /** A group: its title row (and a button beside the title), its box, and its footnote. */
  function group(panel, id, title, footnote) {
    const wrapper = el('section', 'st-section');
    const titleRow = el('div', 'st-title-row');
    const heading = el('h2', 'st-title', title);
    heading.id = `st-${id}-title`;
    wrapper.setAttribute('aria-labelledby', heading.id);
    titleRow.append(heading);
    const box = el('div', 'st-group');
    wrapper.append(titleRow, box);
    if (footnote) wrapper.append(el('p', 'st-footnote', footnote));
    panel.view.append(wrapper);
    return { titleRow, heading, box };
  }

  // General: the default phone region and keep-awake, each saved in place on change.
  function generalGroup(panel) {
    const { box } = group(panel, 'general', 'General');
    const region = inPlaceRow(box, 'st-region', 'Default phone region', 'Numbers typed without a + country code are read as numbers in this region. Applies to new sends.');
    const select = el('select', 'st-select');
    region.control(select);
    const awake = inPlaceRow(box, 'st-awake', 'Keep the Mac awake while sends are pending', 'Prevents sleep only while a send is waiting to go out. The display can still turn off.');
    const toggle = el('input', 'st-switch');
    toggle.type = 'checkbox';
    toggle.setAttribute('role', 'switch');
    awake.control(toggle, true);
    const regionSave = inPlaceSave(panel, select, region, {
      read: () => select.value,
      write: (value) => fillRegions(panel, select, value),
      patch: (value) => ({ defaultPhoneRegion: value }),
      done: (value) => `Default phone region set to ${regionName(value)}.`,
      saved: () => panel.settings.defaultPhoneRegion,
    });
    const awakeSave = inPlaceSave(panel, toggle, awake, {
      read: () => toggle.checked,
      write: (value) => {
        toggle.checked = value;
      },
      patch: (value) => ({ keepAwakeWhileSending: value }),
      done: (value) => `Keep awake turned ${value ? 'on' : 'off'}.`,
      saved: () => panel.settings.keepAwakeWhileSending,
    });
    return {
      fill() {
        regionSave.fill();
        awakeSave.fill();
      },
    };
  }

  /** A row of the General box: its label, control, helper and reason line (the control described by both). */
  function inPlaceRow(box, id, label, helper) {
    const row = el('div', 'st-row st-row-control');
    const labelNode = el('label', 'st-row-label', label);
    labelNode.htmlFor = id;
    const helperNode = el('p', 'st-helper', helper);
    helperNode.id = `${id}-helper`;
    const reason = el('p', 'st-reason');
    reason.id = `${id}-reason`;
    box.append(row);
    return {
      reason,
      control(input, wrapped = false) {
        input.id = id;
        input.setAttribute('aria-describedby', `${helperNode.id} ${reason.id}`);
        const line = el('div', 'st-row-line');
        if (wrapped) {
          // The whole row's line is the switch's label, so the target is the row.
          labelNode.append(input);
          line.append(labelNode);
        } else {
          line.append(labelNode, input);
        }
        row.append(line, helperNode, reason);
      },
    };
  }

  /** An in-place control's save on change: one at a time, reverted with its reason under the row when refused. */
  function inPlaceSave(panel, input, row, { read, write, patch, done, saved }) {
    let busy = false;
    let pending;
    input.addEventListener('change', async () => {
      if (busy) return write(pending);
      busy = true;
      pending = read();
      input.setAttribute('aria-busy', 'true');
      const answer = await api.save(patch(pending));
      busy = false;
      input.removeAttribute('aria-busy');
      showReason(input, row.reason, answer?.ok ? '' : answer?.message ?? FAILED);
      if (answer?.ok) panel.shell.announce(done(pending));
      else {
        write(saved());
        panel.shell.announce(row.reason.textContent, true);
      }
    });
    return {
      fill() {
        if (!busy) write(saved());
      },
    };
  }

  function showReason(input, reason, message) {
    reason.textContent = message;
    if (message) input.setAttribute('aria-invalid', 'true');
    else input.removeAttribute('aria-invalid');
  }

  // The region select's options: the snapshot's regions by name with their calling codes; a stored code no longer listed
  // shows as not supported.
  function fillRegions(panel, select, value) {
    const options = panel.regions
      .map(({ code, callingCode }) => ({ code, label: `${regionName(code)} (+${callingCode})` }))
      .sort((a, b) => a.label.localeCompare(b.label));
    if (!options.some(({ code }) => code === value)) options.unshift({ code: value, label: `${value} (not supported)`, disabled: true });
    select.replaceChildren(
      ...options.map(({ code, label, disabled }) => {
        const option = el('option', undefined, label);
        option.value = code;
        option.disabled = disabled === true;
        return option;
      }),
    );
    select.value = value;
  }

  // A group edited in a sheet: its values read-only, an Edit… button, and the sheet.
  function sheetGroup(panel, spec) {
    const { titleRow, heading, box } = group(panel, spec.id, spec.title, spec.footnote);
    const values = el('dl', 'st-values');
    const shown = spec.fields.map((field) => {
      const row = el('div', 'st-row');
      const value = el('dd', 'st-value');
      row.append(el('dt', 'st-row-label', field.label), value);
      values.append(row);
      return value;
    });
    box.append(values);
    const sheet = editSheet(panel, spec);
    const edit = button('Edit…', 'st-button', () => sheet.open(edit));
    edit.setAttribute('aria-describedby', heading.id);
    titleRow.append(edit);
    return {
      fill() {
        spec.fields.forEach((field, index) => {
          shown[index].textContent = valueText(field, panel.settings[field.key]);
        });
      },
      refreshed: () => sheet.refreshed(),
    };
  }

  function editSheet(panel, spec) {
    const dialog = el('dialog', 'st-dialog');
    dialog.setAttribute('aria-labelledby', `st-${spec.id}-sheet-title`);
    const form = el('form', 'st-form');
    form.noValidate = true;
    const title = el('h2', 'st-dialog-title', spec.title);
    title.id = `st-${spec.id}-sheet-title`;
    form.append(title);
    const inputs = spec.fields.map((field) => numberField(form, spec, field));
    const notice = el('p', 'st-notice');
    notice.hidden = true;
    const alertLine = el('p', 'st-error st-dialog-error');
    alertLine.setAttribute('role', 'alert');
    const footer = el('div', 'st-footer');
    const close = button('Close', 'st-button', () => (dialog.requestClose ? dialog.requestClose() : dialog.close()));
    const save = el('button', 'st-button st-default', 'Save Changes');
    save.type = 'submit';
    footer.append(close, save);
    form.append(notice, alertLine, footer);
    dialog.append(form);
    panel.section.append(dialog);
    const sheet = { panel, spec, dialog, form, inputs, notice, alertLine, save, opener: undefined, draft: undefined, busy: false };

    // Editing either field clears both fields' reasons (they are checked against each other) and the alert line.
    for (const field of inputs) {
      field.input.addEventListener('input', () => {
        inputs.forEach((each) => showReason(each.input, each.reason, ''));
        alertLine.textContent = '';
        field.showWords();
      });
    }
    // However it closes, the sheet keeps its draft while it differs from the bridge's settings.
    dialog.addEventListener('close', () => {
      sheet.draft = changesOf(sheet) === undefined ? undefined : draftOf(sheet);
      (panel.view.hidden ? panel.heading : sheet.opener ?? panel.heading).focus();
    });
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      void saveSheet(sheet);
    });
    return {
      open(opener) {
        if (!panel.settings) return;
        sheet.opener = opener;
        inputs.forEach((field) => {
          field.input.value = sheet.draft?.[field.key] ?? String(panel.settings[field.key]);
          showReason(field.input, field.reason, '');
          field.showWords();
        });
        alertLine.textContent = '';
        dialog.showModal();
        checkLinked(sheet);
      },
      refreshed: () => checkLinked(sheet),
    };
  }

  /** A whole-number field of a sheet: its label, input, unit (and live plain words), helper and reason line. */
  function numberField(form, spec, field) {
    const id = `st-${spec.id}-${field.key}`;
    const label = el('label', 'st-label', field.label);
    label.htmlFor = id;
    const input = el('input', 'st-number');
    Object.assign(input, { id, type: 'number', step: '1', min: '1', inputMode: 'numeric' });
    const unit = el('span', 'st-unit', field.unit);
    unit.id = `${id}-unit`;
    const words = el('span', 'st-words');
    unit.append(' ', words);
    const helper = el('p', 'st-helper', field.helper);
    helper.id = `${id}-helper`;
    const reason = el('p', 'st-reason');
    reason.id = `${id}-reason`;
    input.setAttribute('aria-describedby', `${unit.id} ${helper.id} ${reason.id}`);
    // The wheel never changes a focused number.
    input.addEventListener('wheel', (event) => {
      if (document.activeElement === input) event.preventDefault();
    }, { passive: false });
    const line = el('div', 'st-field-line');
    line.append(input, unit);
    form.append(label, line, helper, reason);
    const showWords = () => {
      const plain = field.duration && WHOLE_NUMBER.test(input.value.trim()) ? durationWords(Number(input.value)) : '';
      words.textContent = plain ? `(${plain})` : '';
    };
    return { key: field.key, input, reason, showWords };
  }

  // Outside Linked a sheet's Save is disabled, with a notice; the draft stays.
  function checkLinked(sheet) {
    if (!sheet.dialog.open) return;
    const blocked = sheet.panel.state === 'notLinked';
    sheet.save.disabled = blocked || sheet.busy;
    sheet.notice.hidden = !blocked;
    sheet.notice.textContent = blocked ? NOT_LINKED_NOTICE : '';
  }

  function draftOf(sheet) {
    return Object.fromEntries(sheet.inputs.map(({ key, input }) => [key, input.value]));
  }

  /** The sheet's values that differ from the bridge's settings, as typed; undefined when none do. */
  function changesOf(sheet) {
    const settings = sheet.panel.settings;
    const changed = sheet.inputs.some(({ key, input }) => input.value.trim() !== String(settings?.[key]));
    return changed ? draftOf(sheet) : undefined;
  }

  async function saveSheet(sheet) {
    if (sheet.busy) return;
    const notWhole = sheet.inputs.filter(({ input }) => !WHOLE_NUMBER.test(input.value.trim()));
    if (notWhole.length > 0) return refuseFields(sheet, notWhole.map(({ key }) => ({ field: key, message: 'Enter a whole number.' })), '');
    if (changesOf(sheet) === undefined) return sheet.dialog.close();
    // Both of the group's values go together, so the bridge checks the pair it checks against each other.
    const values = Object.fromEntries(sheet.inputs.map(({ key, input }) => [key, Number(input.value.trim())]));
    setBusy(sheet, true);
    const answer = await api.save(values);
    setBusy(sheet, false);
    if (answer?.ok) {
      // The settings as saved (the snapshot after the save confirms them), so this close drafts nothing.
      sheet.panel.settings = { ...sheet.panel.settings, ...values };
      sheet.dialog.close();
      sheet.panel.shell.announce(sheet.spec.saved);
      return;
    }
    refuseFields(sheet, answer?.problems ?? [], answer?.message ?? FAILED);
    checkLinked(sheet);
  }

  function setBusy(sheet, busy) {
    sheet.busy = busy;
    sheet.save.disabled = busy;
    if (busy) sheet.form.setAttribute('aria-busy', 'true');
    else sheet.form.removeAttribute('aria-busy');
  }

  // Each refused field of the sheet gets its reason and is marked invalid, the first (in order) focused; a refusal with
  // no field of this sheet goes to its alert line.
  function refuseFields(sheet, problems, message) {
    const refused = sheet.inputs.filter(({ key }) => problems.some(({ field }) => field === key));
    for (const field of refused) showReason(field.input, field.reason, problems.find(({ field: key }) => key === field.key).message);
    sheet.alertLine.textContent = refused.length > 0 ? '' : message;
    refused[0]?.input.focus();
  }

  /** The two groups edited in a sheet: their settings, as the owner reads them, and what a save announces. */
  function sheetSpecs() {
    return [
      {
        id: 'attempts',
        title: 'Sending Attempts',
        footnote: 'Applies to sends created after you save. Sends already pending keep the limits they started with.',
        saved: 'Sending attempts saved. Applies to new sends.',
        fields: [
          { key: 'maxAttempts', label: 'Retry limit', unit: 'attempts', helper: 'Tries before a send is marked failed.' },
          { key: 'imessageAttemptsBeforeSms', label: 'Switch to SMS after', unit: 'failed iMessage attempts', helper: 'Can’t be more than the retry limit.' },
        ],
      },
      {
        id: 'waits',
        title: 'Retry Waits',
        footnote: 'Applies from each pending send’s next retry.',
        saved: 'Retry waits saved.',
        fields: [
          { key: 'backoffBaseSeconds', label: 'First retry wait', unit: 'seconds', helper: 'Later waits grow from this.', duration: true },
          { key: 'backoffMaxSeconds', label: 'Longest retry wait', unit: 'seconds', helper: 'Waits never grow past this. Can’t be shorter than the first wait.', duration: true },
        ],
      },
    ];
  }
})();
