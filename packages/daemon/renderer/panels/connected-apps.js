// The tray popover's Connected Apps panel, plain JS: it registers with the shell (window.Popover.addPanel) and uses only
// its own section and its own preload API (window.popover.connectedApps). It shows each snapshot main sends: not linked,
// loading, couldn't load (with Try Again), or every app signed in to the bridge, other apps by last use (newest first,
// ties by name) and this Mac last, marked. Each row's Revoke… opens an alert that asks first, Cancel being the default;
// a refusal shows inside the open alert, and a revoke done is announced on the shell's status line. The list's frame,
// states and rows, the alert and focus return are the shell's shared parts (Popover.ui, popover.css's panel- rules).
// Main and the bridge check every intent; names and refusals are only ever set with textContent.
(() => {
  const api = window.popover.connectedApps;
  const { el, button, listView, returnFocus, alert } = Popover.ui;
  const ICON = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 20"><rect x="2.5" y="3.5" width="6" height="6" rx="1.5"/><rect x="11.5" y="3.5" width="6" height="6" rx="1.5"/><rect x="2.5" y="11.5" width="6" height="6" rx="1.5"/><rect x="11.5" y="11.5" width="6" height="6" rx="1.5"/></svg>';
  const FAILED_ANSWER = 'That didn’t work. Try again.';
  const UNNAMED_APP = 'Unnamed app';
  // What the status line announces for each done answer from main.
  const DONE_LINES = { 'Signed out': 'This Mac was revoked and signed out.', Revoked: 'App revoked.' };

  Popover.addPanel({ id: 'connected-apps', label: 'Connected Apps', icon: ICON, order: 50, render: renderPanel });

  function renderPanel(section, shell) {
    const view = listView(section, {
      title: 'Connected Apps',
      failedLine: 'Couldn’t load connected apps',
      emptyLine: 'No connected apps',
      retry: () => api.refresh(),
      items: (snapshot) => snapshot.apps,
    });
    view.body.before(el('p', 'panel-muted', 'Every app signed in to your bridge. Revoke signs it out everywhere at once.'));
    const panel = { section, shell, view, apps: new Map() };
    panel.revocation = revokeAlert(panel);
    api.onSnapshot((snapshot) => showSnapshot(panel, snapshot));
  }

  function showSnapshot(panel, snapshot) {
    if (snapshot.state === 'loaded') panel.apps = new Map(snapshot.apps.map((app) => [app.id, app]));
    if (panel.view.show(snapshot)) panel.view.rows(ordered(snapshot.apps).map((app) => row(panel, app)));
  }

  /** Other apps by last use, newest first (ties by name A–Z), then this Mac. */
  function ordered(apps) {
    const others = apps.filter((app) => !app.isThisCaller);
    others.sort((a, b) => b.lastUsedAt - a.lastUsedAt || displayName(a).localeCompare(displayName(b)));
    return [...others, ...apps.filter((app) => app.isThisCaller)];
  }

  /** The name as rows and alerts show it: no control characters, never empty. */
  function displayName(app) {
    const name = (app.name ?? '').replace(/\p{Cc}/gu, '').trim();
    return name === '' ? UNNAMED_APP : name;
  }

  /** A date as "Dec 6", with the year when it isn't this year. */
  function shortDate(epochMs) {
    const date = new Date(epochMs);
    const options = date.getFullYear() === new Date().getFullYear() ? { month: 'short', day: 'numeric' } : { month: 'short', day: 'numeric', year: 'numeric' };
    return new Intl.DateTimeFormat(undefined, options).format(date);
  }

  function row(panel, app) {
    const name = displayName(app);
    const item = el('li', 'panel-row');
    const details = el('div', 'panel-details');
    details.append(el('p', 'panel-recipient', name));
    if (app.isThisCaller) details.append(el('p', 'panel-muted', 'This Mac'));
    details.append(el('p', 'panel-muted', `Connected ${shortDate(app.connectedAt)} · Last used ${shortDate(app.lastUsedAt)}`));
    const revoke = button('Revoke…', 'panel-button', (event) => panel.revocation.open(app.id, event.currentTarget));
    revoke.setAttribute('aria-label', app.isThisCaller ? 'Revoke this Mac' : `Revoke ${name}`);
    revoke.dataset.focusKey = `revoke:${app.id}`;
    const actions = el('div', 'panel-actions');
    actions.append(revoke);
    item.append(details, actions);
    return item;
  }

  function revokeAlert(panel) {
    const { dialog, title, detail, lines, keep, action } = alert(panel.section, { id: 'ca-revoke', keepLabel: 'Cancel', actionLabel: 'Revoke' });
    const text = el('p', 'panel-muted');
    detail.append(text);
    const state = { id: undefined, opener: undefined, busy: false };
    action.addEventListener('click', () => void revoke(panel, state, { dialog, lines, action }));
    dialog.addEventListener('close', () => {
      returnFocus(panel.section, panel.view.heading, state.opener);
      state.id = undefined;
    });
    return {
      open(id, opener) {
        const app = panel.apps.get(id);
        if (!app) return;
        Object.assign(state, { id, opener, busy: false });
        const name = displayName(app);
        title.textContent = app.isThisCaller ? 'Revoke this Mac?' : `Revoke “${name}”?`;
        text.textContent = app.isThisCaller
          ? 'This Mac signs out of the bridge right away and stops receiving send requests. To link it again, choose Sign In… from the menu bar menu.'
          : `${name} is signed out of the bridge right away, and nothing it holds works anymore. To use it again, reconnect it from the app and sign in again.`;
        lines.error.textContent = '';
        action.disabled = false;
        dialog.showModal();
        keep.focus();
      },
    };
  }

  async function revoke(panel, state, { dialog, lines, action }) {
    if (state.id === undefined || state.busy) return;
    state.busy = true;
    action.disabled = true;
    const answer = await api.revoke({ id: state.id });
    state.busy = false;
    if (answer?.ok) {
      // Revoked: its row is about to go, so focus goes to the heading rather than back to the row's Revoke… button.
      state.opener = undefined;
      dialog.close();
      panel.shell.announce(DONE_LINES[answer.message] ?? answer.message);
    } else {
      lines.error.textContent = answer?.message ?? FAILED_ANSWER;
      action.disabled = false;
    }
  }
})();
