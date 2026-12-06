// The tray popover's Status panel (F023, "Menu Lines, Footer Voice"), plain JS: it registers with the shell
// (window.Popover.addPanel) after Settings and uses only its own section and its own preload API
// (window.popover.status), which has no intents. Read-only: it shows each snapshot main sends: not linked (the shell's
// shared state), or the status in two groups: when sync last confirmed a pass, the pending and scheduled counts and
// whether sending is on or paused; then Needs Attention, one row per active source (sync failing; a failed send not yet
// seen, with Show in History, which selects the History tab) or "Nothing needs attention". It announces, on the shell's
// footer status line (its one live region), a change between two consecutive loaded snapshots, whatever tab is shown: a
// source turning on (as an error), sync recovering, and the pause changing, joined in one announcement, paused last;
// never the first snapshot after a page load, a time or count change, a failed send clearing, a change to or from not
// known, or entering or leaving Linked. Text is only ever set with textContent; its frame is the shell's (Popover.ui).
// F024: a lost permission is the first source, its Show Permissions selecting the Permissions tab (each source's action
// names the tab it selects), announced when it turns on and when permissions are back.
(() => {
  const api = window.popover.status;
  const { el, button, stateView, shortTime, timeElement } = Popover.ui;
  const ICON = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 20"><path d="M2.5 10h3l2-4.5 3.5 9 2-4.5h4.5"/></svg>';
  // Each source, in order: its row (mark, title, detail and any action, with the panel it selects) and what is announced
  // when it turns on or off.
  const SOURCES = {
    permissionLost: {
      mark: 'panel-mark-failed',
      title: 'A permission was lost',
      detail: () => 'macOS no longer allows something the bridge needs.',
      action: 'Show Permissions',
      target: 'permissions',
      on: 'Needs attention: a permission was lost.',
      off: 'Permissions are back.',
    },
    syncError: {
      mark: 'panel-mark-retrying',
      title: 'Messages aren’t syncing',
      detail: (snapshot) => (snapshot.lastSyncAt ? `No confirmed sync since ${shortTime(snapshot.lastSyncAt)}. Retrying on its own.` : 'No confirmed sync yet. Retrying on its own.'),
      on: 'Needs attention: messages aren’t syncing.',
      off: 'Messages are syncing again.',
    },
    failedSends: {
      mark: 'panel-mark-failed',
      title: 'A send failed',
      detail: () => 'See the reason in History. This clears once you’ve seen it there.',
      action: 'Show in History',
      target: 'send-history',
      on: 'Needs attention: a send failed.',
    },
  };

  Popover.addPanel({ id: 'status', label: 'Status', icon: ICON, order: 100, css: 'panels/status.css', render: renderPanel });

  function renderPanel(section, shell) {
    const frame = stateView(section, { title: 'Status' });
    const attentionTitle = el('h2', 'stat-title', 'Needs Attention');
    const attention = el('div', 'panel-group');
    attentionTitle.hidden = true;
    attention.hidden = true;
    section.append(attentionTitle, attention);
    const panel = { shell, frame, attentionTitle, attention, previous: undefined };
    api.onSnapshot((snapshot) => showSnapshot(panel, snapshot));
  }

  function showSnapshot(panel, snapshot) {
    const loaded = panel.frame.show(snapshot);
    panel.attentionTitle.hidden = !loaded;
    panel.attention.hidden = !loaded;
    if (!loaded) {
      panel.previous = undefined;
      return;
    }
    announceChanges(panel.shell, panel.previous, snapshot);
    panel.previous = snapshot;
    const focused = document.activeElement?.dataset?.focusKey;
    panel.frame.body.replaceChildren(facts(snapshot));
    panel.attention.replaceChildren(attentionList(panel.shell, snapshot));
    const again = focused && panel.attention.querySelector(`[data-focus-key="${CSS.escape(focused)}"]`);
    if (again) again.focus();
  }

  /** The status's label and value rows: last sync, pending, scheduled and sending. */
  function facts(snapshot) {
    const list = el('dl', 'stat-facts');
    fact(list, 'Last sync', snapshot.lastSyncAt ? timeElement(snapshot.lastSyncAt) : 'Not yet');
    fact(list, 'Pending', snapshot.pending.toLocaleString());
    fact(list, 'Scheduled', snapshot.scheduled.toLocaleString());
    const sending = el('dd', snapshot.paused ? 'stat-paused' : undefined, snapshot.paused === null ? 'Not known yet' : snapshot.paused ? 'Paused' : 'On');
    list.append(row('Sending', sending));
    return list;
  }

  function fact(list, label, value) {
    const dd = el('dd');
    dd.append(value);
    list.append(row(label, dd));
  }

  function row(label, value) {
    const line = el('div', 'stat-row');
    line.append(el('dt', undefined, label), value);
    return line;
  }

  /** One row per active source, in order, or the muted line saying nothing needs attention. */
  function attentionList(shell, snapshot) {
    if (snapshot.attention.length === 0) {
      const none = el('div', 'stat-none');
      none.append(el('p', 'panel-muted', 'Nothing needs attention'));
      return none;
    }
    const list = el('ul', 'panel-list');
    for (const { id } of snapshot.attention) if (SOURCES[id]) list.append(attentionRow(shell, id, snapshot));
    return list;
  }

  function attentionRow(shell, id, snapshot) {
    const source = SOURCES[id];
    const item = el('li', 'panel-row stat-attention');
    const details = el('div', 'panel-details');
    details.append(el('p', 'stat-attention-title', source.title), el('p', 'panel-muted', source.detail(snapshot)));
    item.append(el('span', `panel-mark ${source.mark} stat-mark`), details);
    if (source.action) {
      const actions = el('div', 'panel-actions');
      const show = button(source.action, 'panel-button', () => shell.select(source.target));
      show.dataset.focusKey = `show-${id}`;
      actions.append(show);
      item.append(actions);
    }
    return item;
  }

  /** Announces what changed between the last loaded snapshot and this one, in one line; nothing for the first. */
  function announceChanges(shell, previous, snapshot) {
    if (!previous) return;
    const had = new Set(previous.attention.map(({ id }) => id));
    const has = new Set(snapshot.attention.map(({ id }) => id));
    const turnedOn = Object.keys(SOURCES).filter((id) => has.has(id) && !had.has(id));
    const lines = Object.entries(SOURCES).flatMap(([id, source]) => {
      if (turnedOn.includes(id)) return [source.on];
      return had.has(id) && !has.has(id) && source.off ? [source.off] : [];
    });
    if (previous.paused !== null && snapshot.paused !== null && previous.paused !== snapshot.paused) lines.push(snapshot.paused ? 'Sending is paused.' : 'Sending resumed.');
    if (lines.length > 0) shell.announce(lines.join(' '), turnedOn.length > 0);
  }
})();
