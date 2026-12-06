// The tray popover's Permissions panel (F024, D05 §5 "Settings Pane"), plain JS: it registers with the shell
// (window.Popover.addPanel) after Status, so Cmd+1 to Cmd+5 are unchanged and Permissions is Cmd+6, and uses only its own
// section and its own preload API (window.popover.permissions: check, openSettings). It shows each snapshot main sends:
// when the app was rebuilt, an inset note saying to allow it again in each pane; then one grouped row per permission
// (Full Disk Access, Automation for Messages, Accessibility) with its mark (a shape and a word, never colour alone:
// Allowed, Not allowed, Not checked yet), its name, a one-line reason when it is not allowed (or how to get Automation
// checked), and Open System Settings, which opens its pane; under the group, when it was last checked and Check Again,
// disabled (aria-disabled, so it keeps focus) while a check runs. Focus on a row's button is kept across re-renders by
// data-focus-key. It announces nothing (the Status panel
// announces a lost permission). Text is only ever set with textContent; its frame is the shell's (Popover.ui).
(() => {
  const api = window.popover.permissions;
  const { el, button, chip, stateView, timeElement } = Popover.ui;
  const ICON = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 20"><path d="M10 2.5 16 5v4.5c0 3.8-2.6 6.9-6 8-3.4-1.1-6-4.2-6-8V5z"/><path d="m7.5 10 1.8 1.8 3.2-3.6"/></svg>';
  // Each status's word and mark (a shape and a word, never colour alone).
  const MARKS = {
    granted: ['Allowed', 'perm-mark-allowed'],
    missing: ['Not allowed', 'panel-mark-failed'],
    unknown: ['Not checked yet', 'panel-mark-queued'],
  };
  // Each permission's name, the reason it is needed, and (Automation) how to get it checked.
  const PERMISSIONS = {
    fullDiskAccess: { name: 'Full Disk Access', reason: 'Needed to read your messages and contact names.' },
    automation: {
      name: 'Automation for Messages',
      reason: 'Needed to send texts through Messages.',
      unknown: 'Open Messages, then choose Check Again. If macOS asks to let iMessage Fire Bridge control Messages, choose Allow.',
    },
    accessibility: { name: 'Accessibility', reason: 'Needed only to start a new conversation when a text to someone new fails.' },
  };
  const REGRANT = 'Allowed for an earlier build of this app; allow it again.';

  Popover.addPanel({ id: 'permissions', label: 'Permissions', icon: ICON, order: 110, css: 'panels/permissions.css', render: renderPanel });

  function renderPanel(section) {
    const frame = stateView(section, { title: 'Permissions' });
    const note = rebuiltNote();
    frame.body.before(note);
    const checked = el('p', 'panel-muted perm-checked', 'Not checked yet');
    // Kept across snapshots and marked aria-disabled while a check runs, so it keeps focus through a check.
    const again = button('Check Again', 'panel-button', () => {
      if (again.getAttribute('aria-disabled') !== 'true') void api.check();
    });
    const footer = el('div', 'perm-footer');
    footer.append(checked, again);
    section.append(footer);
    api.onSnapshot((snapshot) => showSnapshot({ frame, note, checked, again }, snapshot));
  }

  function showSnapshot(panel, snapshot) {
    if (!panel.frame.show(snapshot)) return;
    const focused = document.activeElement?.dataset?.focusKey;
    panel.note.hidden = !snapshot.rebuilt;
    const list = el('ul', 'panel-list');
    for (const permission of snapshot.permissions) if (PERMISSIONS[permission.id]) list.append(row(permission));
    panel.frame.body.replaceChildren(list);
    panel.checked.replaceChildren(...(snapshot.checkedAt ? ['Checked ', timeElement(snapshot.checkedAt)] : ['Not checked yet']));
    panel.again.setAttribute('aria-disabled', String(snapshot.checking));
    const again = focused && list.querySelector(`[data-focus-key="${CSS.escape(focused)}"]`);
    if (again) again.focus();
  }

  /** The rebuilt note, hidden until a snapshot says the app was rebuilt: a warning mark and its words. */
  function rebuiltNote() {
    const note = el('div', 'panel-group perm-note');
    note.setAttribute('role', 'note');
    note.hidden = true;
    const mark = el('span', 'panel-mark panel-mark-retrying perm-note-mark');
    mark.setAttribute('aria-hidden', 'true');
    const words = el('div', 'panel-details');
    words.append(el('p', 'perm-note-title', 'This app was rebuilt'), el('p', 'panel-muted', 'macOS ties permissions to the app’s signature, so allow the rebuilt app again in each pane below.'));
    note.append(mark, words);
    return note;
  }

  function row({ id, status, regrant }) {
    const permission = PERMISSIONS[id];
    const item = el('li', 'panel-row perm-row');
    const details = el('div', 'panel-details');
    details.append(el('p', 'perm-name', permission.name), chip(MARKS[status] ?? MARKS.unknown));
    const detail = detailOf(permission, status, regrant);
    if (detail) details.append(el('p', 'panel-muted', detail));
    item.append(details);
    if (status !== 'granted') {
      const actions = el('div', 'panel-actions');
      const open = button('Open System Settings', 'panel-button', () => void api.openSettings({ id }));
      open.setAttribute('aria-label', `Open System Settings for ${permission.name}`);
      open.dataset.focusKey = `settings-${id}`;
      actions.append(open);
      item.append(actions);
    }
    return item;
  }

  /** The row's one line: none when allowed; to allow it again after a rebuild; how to get Automation checked; or why it is needed. */
  function detailOf(permission, status, regrant) {
    if (status === 'granted') return undefined;
    if (regrant) return REGRANT;
    return status === 'unknown' && permission.unknown ? permission.unknown : permission.reason;
  }

})();
