// The tray popover's shell (F017), plain JS with no framework and no build step, as the Captioning window's page is. It
// defines the one global, window.Popover, whose addPanel each panel script calls once: { id, label, icon (the panel's
// own static SVG markup, never data), order, css (its own stylesheet, same-origin), render(section, shell) }. The shell
// builds a tab and a section for it, in order among the others (panel scripts are deferred, so the page is parsed), links
// its stylesheet, and hands it its section and the shell's API (announce: the shared status line). A panel with an id or
// order already taken is skipped with a console warning. Keyboard: the tablist is one tab stop (arrows, Home and End
// move between tabs), Cmd+1 to Cmd+8 select a tab, and Escape hides the window, both only while no dialog is open (an
// open dialog takes Escape itself). The selected tab is kept while the window is hidden. Main checks every intent; nothing here is
// trusted, and text is only ever set with textContent. F021: Popover.ui holds the parts every list panel shares (moved
// here from the Pending Sends panel, so no panel copies another's): element builders, a recipient's label, a row's
// recipient and message lines, time
// formatting, the open statuses' words and marks, a status chip, and a list view (the heading with its count, the
// grouped box, its loading, not-linked, failed and empty states with Try Again, and its rows, focus kept by
// data-focus-key). F025 adds what the Settings panel shares with them: the state view the list view is built on (the
// heading and grouped box with the loading, not-linked and failed states), and the sheet (a modal form with its title,
// notice and alert lines, Close and Save Changes) with its dialog lines. F018: a list view lists any snapshot's items
// (the Trusted People panel's people), a sheet answers its title, which a panel may retitle, and returnFocus (moved here
// from the Pending Sends panel) puts focus back on a dialog's opener or the heading; field (a labelled input), the alert
// (a modal alertdialog with Keep as its safe default and a destructive action) and showBlocked (a dialog's notice and
// disabled action) are shared by the Pending Sends and Trusted People panels. Their CSS is popover.css's panel- rules.
// F023: the shell's API also selects a panel's tab by its id (shell.select), which main asks for, once, when it opens the
// popover on a panel (window.popover.onSelect); an unknown id is ignored. Popover.ui's time wording grows (moved here from
// the Send History panel on the Status panel's second use) a short time, a full date and a <time> element built from them.
// It also labels a send's requesting app (appLabel, moved here from the Send History panel on the Pending Sends panel's
// second use).
(() => {
  const tabs = document.getElementById('tabs');
  const panels = document.getElementById('panels');
  const status = document.getElementById('status');
  /** Every panel built, with its tab and section, in order. */
  const built = [];
  const MAX_SHORTCUT = 8;
  const SVG_NS = 'http://www.w3.org/2000/svg';

  /** The shell's API a panel gets: the status line, shown until the next announcement; and (F023) selecting a panel's tab. */
  const shell = {
    announce(message, isError = false) {
      status.textContent = message;
      status.classList.toggle('error', isError);
    },
    /** Selects and focuses the tab of the panel with this id (F023); an unknown id is ignored. */
    select: (panelId) => select(built.findIndex(({ definition }) => definition.id === panelId), true),
  };

  function addPanel(panel) {
    if (built.some(({ definition }) => definition.id === panel.id || definition.order === panel.order)) {
      console.warn(`popover: a panel with id ${panel.id} or order ${panel.order} is already registered; skipped`);
      return;
    }
    const selected = built[selectedIndex()];
    const entry = buildPanel(panel);
    built.push(entry);
    built.sort((a, b) => a.definition.order - b.definition.order);
    tabs.replaceChildren(...built.map(({ tab }) => tab));
    panels.replaceChildren(...built.map(({ section }) => section));
    panel.render(entry.section, shell);
    select(Math.max(0, built.indexOf(selected)));
  }

  /** The panel's icon, parsed from its own static SVG markup (never set as HTML). */
  function iconOf(markup) {
    const parsed = new DOMParser().parseFromString(markup, 'image/svg+xml').documentElement;
    if (parsed.namespaceURI !== SVG_NS) return document.createElementNS(SVG_NS, 'svg');
    parsed.setAttribute('aria-hidden', 'true');
    return document.importNode(parsed, true);
  }

  function buildPanel(definition) {
    const tab = document.createElement('button');
    tab.type = 'button';
    tab.id = `tab-${definition.id}`;
    tab.className = 'shell-tab';
    tab.setAttribute('role', 'tab');
    tab.setAttribute('aria-controls', `panel-${definition.id}`);
    const label = document.createElement('span');
    label.textContent = definition.label;
    tab.append(iconOf(definition.icon), label);
    tab.addEventListener('click', () => select(built.findIndex((entry) => entry.tab === tab)));
    const section = document.createElement('section');
    section.id = `panel-${definition.id}`;
    section.className = 'shell-panel';
    section.setAttribute('role', 'tabpanel');
    section.setAttribute('aria-labelledby', tab.id);
    if (definition.css) {
      const link = document.createElement('link');
      link.rel = 'stylesheet';
      link.href = definition.css;
      document.head.append(link);
    }
    return { definition, tab, section };
  }

  /** Selects the tab at this index: its section shows, and it is the tablist's one tab stop. */
  function select(index, focus = false) {
    if (index < 0 || index >= built.length) return;
    built.forEach(({ tab, section }, at) => {
      const isSelected = at === index;
      tab.setAttribute('aria-selected', String(isSelected));
      tab.tabIndex = isSelected ? 0 : -1;
      section.hidden = !isSelected;
    });
    if (focus) built[index].tab.focus();
  }

  function selectedIndex() {
    return built.findIndex(({ tab }) => tab.getAttribute('aria-selected') === 'true');
  }

  listenForSelection();
  /** The ways a tab is selected beyond a click: the keys, and (F023) main opening the popover on a panel. */
  function listenForSelection() {
    // Main asks once, when it opens the popover on a panel (the menu's "A send failed — Show in History…").
    window.popover.onSelect(shell.select);

    // Arrows, Home and End move between the tabs (roving tabindex).
    tabs.addEventListener('keydown', (event) => {
      const moves = { ArrowRight: selectedIndex() + 1, ArrowLeft: selectedIndex() - 1, Home: 0, End: built.length - 1 };
      if (!(event.key in moves)) return;
      event.preventDefault();
      select((moves[event.key] + built.length) % built.length, true);
    });

    // Cmd+1..8 select a tab; Escape hides the window. Both wait while a dialog is open: it takes Escape itself, and a tab
    // change would hide the section holding the modal dialog.
    document.addEventListener('keydown', (event) => {
      if (document.querySelector('dialog[open]') !== null) return;
      const digit = Number(event.key);
      if (event.metaKey && Number.isInteger(digit) && digit >= 1 && digit <= MAX_SHORTCUT) {
        event.preventDefault();
        select(digit - 1, true);
      } else if (event.key === 'Escape') {
        window.popover.hide();
      }
    });
  }

  const LOADING_DELAY_MS = 300;
  const GROUP_PREFIX = /^(?:iMessage|SMS|RCS|any);[+-];/;
  /** How much of a message a row shows. */
  const TEXT_PREVIEW = 300;
  // Each open status's word and its mark's class, the mark's shape (never colour alone); a panel adds the others it shows.
  const OPEN_STATUSES = Object.freeze({
    scheduled: ['Scheduled', 'panel-mark-scheduled'],
    queued: ['Queued', 'panel-mark-queued'],
    retry_wait: ['Retrying', 'panel-mark-retrying'],
    claimed: ['Sending', 'panel-mark-sending'],
    sending: ['Sending', 'panel-mark-sending'],
  });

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

  /** How a recipient reads: a group chat's GUID by its last characters (the whole GUID kept for its title). */
  function recipientLabel(to) {
    return GROUP_PREFIX.test(to) ? `Group chat · ${to.slice(-6)}` : to;
  }

  /** A row's recipient line: its label, the whole recipient in its title. */
  function recipientLine(to) {
    const line = el('p', 'panel-recipient', recipientLabel(to));
    line.title = to;
    return line;
  }

  /** How a send's requesting app reads: its name, or "Unknown app" and its id's first characters; "(revoked)" once revoked. */
  function appLabel({ id, name, revoked }) {
    const label = name ?? `Unknown app · ${id.slice(0, 6)}`;
    return revoked ? `${label} (revoked)` : label;
  }

  /** A row's message line: the message's first TEXT_PREVIEW characters, each run of whitespace one space. */
  function textLine(text) {
    return el('p', 'panel-text', text.slice(0, TEXT_PREVIEW).replace(/\s+/g, ' '));
  }

  /**
   * The panels' time wording, in the system's zone unless named: formatTime (a time with its zone's short name),
   * shortTime ("3:42 PM" today, else "Dec 1, 3:42 PM"; with `weekday`, "Tue 3:42 PM" this week), fullTime (its full
   * date) and timeElement (a <time> reading `text`, its short wording when none, its full date in the title).
   */
  function timeWords() {
    const WEEK_MS = 6 * 24 * 60 * 60 * 1000;
    const format = (date, options) => new Intl.DateTimeFormat(undefined, options).format(date);

    function formatTime(iso, timeZone) {
      const options = { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short' };
      return format(new Date(iso), timeZone ? { ...options, timeZone } : options);
    }

    function shortTime(iso, { weekday = false } = {}) {
      const date = new Date(iso);
      const now = new Date();
      const clock = { hour: 'numeric', minute: '2-digit' };
      if (date.toDateString() === now.toDateString()) return format(date, clock);
      if (weekday && now - date < WEEK_MS) return format(date, { weekday: 'short', ...clock });
      return format(date, { month: 'short', day: 'numeric', ...clock });
    }

    function fullTime(iso) {
      return format(new Date(iso), { dateStyle: 'full', timeStyle: 'long' });
    }

    function timeElement(iso, text = shortTime(iso)) {
      const time = el('time', undefined, text);
      time.dateTime = iso;
      time.title = fullTime(iso);
      return time;
    }

    return { formatTime, shortTime, fullTime, timeElement };
  }

  /** A status chip: its mark (by its class), then its word. */
  function chip([word, markClass]) {
    const node = el('span', 'panel-chip');
    node.append(el('span', `panel-mark ${markClass}`), el('span', undefined, word));
    return node;
  }

  /**
   * A panel's frame in its section: a heading (focusable, to return focus to) and the grouped box. show(snapshot) shows,
   * but for a loaded snapshot, its state in the box ("Loading…" only after 300 ms; Try Again, calling `retry`, after a
   * failed load) and answers whether it is loaded; showState([line, muted line, failed]) shows any other state there.
   */
  function stateView(section, { title, failedLine, retry }) {
    const heading = el('h1', 'panel-heading', title);
    heading.tabIndex = -1;
    const body = el('div', 'panel-group');
    section.append(heading, body);
    let loadingTimer;

    function showState([line, detail, failed = false]) {
      const state = el('div', 'panel-state');
      state.append(el('p', failed ? 'panel-state-line panel-error' : 'panel-state-line', line));
      if (detail) state.append(el('p', 'panel-muted', detail));
      if (failed) state.append(button('Try Again', 'panel-button', retry));
      body.replaceChildren(state);
    }

    return {
      heading,
      body,
      showState,
      show(snapshot) {
        clearTimeout(loadingTimer);
        if (snapshot.state === 'loading') loadingTimer = setTimeout(() => showState(['Loading…']), LOADING_DELAY_MS);
        else if (snapshot.state === 'notLinked') showState(['This Mac isn’t linked to a bridge', 'Link it from the menu bar menu.']);
        else if (snapshot.state === 'failed') showState([failedLine, snapshot.message, true]);
        return snapshot.state === 'loaded';
      },
    };
  }

  /**
   * A list panel's frame: the state view with a muted count in its heading. show(snapshot) shows the count and, but for
   * a loaded list with items (texts.items(snapshot), its sends when not given), the snapshot's state (or the empty lines)
   * in the box, and answers whether the panel should show rows; rows(items) shows them as a list, the button that had
   * focus keeping it when its row is still there.
   */
  function listView(section, texts) {
    const view = stateView(section, texts);
    const itemsOf = texts.items ?? ((snapshot) => snapshot.sends);
    const { heading, body } = view;
    const count = el('span', 'panel-count');
    heading.append(' ', count);

    return {
      heading,
      count,
      body,
      show(snapshot) {
        count.textContent = snapshot.state === 'loaded' ? `${itemsOf(snapshot).length}${snapshot.hasMore ? '+' : ''}` : '';
        if (!view.show(snapshot)) return false;
        if (itemsOf(snapshot).length > 0) return true;
        view.showState([texts.emptyLine, texts.emptyDetail]);
        return false;
      },
      rows(items) {
        const list = el('ul', 'panel-list');
        list.append(...items);
        keepFocus(body, () => body.replaceChildren(list));
      },
    };
  }

  /**
   * Runs render (which redraws part of container), then puts focus back on the element in container with the
   * data-focus-key the focused element had before, when one is still there.
   */
  function keepFocus(container, render) {
    const focused = document.activeElement?.dataset?.focusKey;
    render();
    const again = focused && container.querySelector(`[data-focus-key="${CSS.escape(focused)}"]`);
    if (again) again.focus();
  }

  /** Focus goes back to the button that opened a dialog (found in root by its data-focus-key), or to the heading when it is gone. */
  function returnFocus(root, heading, opener) {
    const key = opener?.dataset.focusKey;
    const again = key && root.querySelector(`[data-focus-key="${CSS.escape(key)}"]`);
    (again || heading).focus();
  }

  /** A dialog's notice (hidden until set) and alert lines, appended to it. */
  function dialogLines(dialog) {
    const notice = el('p', 'panel-notice');
    notice.hidden = true;
    const error = el('p', 'panel-error panel-dialog-error');
    error.setAttribute('role', 'alert');
    dialog.append(notice, error);
    return { notice, error };
  }

  /** A labelled field in this form: the label (for the input, given this id) and the input, appended; answers the input. */
  function field(form, id, label, input) {
    const labelNode = el('label', 'panel-label', label);
    labelNode.htmlFor = id;
    input.id = id;
    form.append(labelNode, input);
    return input;
  }

  /** Shows why a dialog's action is blocked in its notice ('' hides it), the action disabled while blocked or busy. */
  function showBlocked(lines, action, notice, busy) {
    action.disabled = notice !== '' || busy;
    lines.notice.hidden = notice === '';
    lines.notice.textContent = notice;
  }

  /**
   * An alert in this section: a modal alertdialog labelled by its title (id `${id}-title`) and described by its detail
   * (an empty box, id `${id}-detail`, the panel fills), the dialog lines, and Keep (the safe default, focused when shown,
   * closing the alert as Escape does) and the destructive action (the panel handles its click).
   */
  function alert(section, { id, title, keepLabel, actionLabel }) {
    const dialog = el('dialog', 'panel-dialog panel-alert');
    dialog.setAttribute('role', 'alertdialog');
    dialog.setAttribute('aria-labelledby', `${id}-title`);
    dialog.setAttribute('aria-describedby', `${id}-detail`);
    const heading = el('h2', 'panel-dialog-title', title);
    heading.id = `${id}-title`;
    const detail = el('div');
    detail.id = `${id}-detail`;
    dialog.append(heading, detail);
    const lines = dialogLines(dialog);
    const footer = el('div', 'panel-footer');
    const keep = button(keepLabel, 'panel-button panel-default', () => dialog.close());
    keep.autofocus = true;
    const action = button(actionLabel, 'panel-button panel-destructive');
    footer.append(keep, action);
    dialog.append(footer);
    section.append(dialog);
    return { dialog, title: heading, detail, lines, keep, action };
  }

  /**
   * A sheet in this section: a modal <dialog> holding a form with its title (id `${id}-title`, answered as heading), the
   * fields addFields(form) appends (its answer is the sheet's fields), the dialog lines, and Close and Save Changes (the
   * form's submit).
   */
  function sheet(section, { id, title, addFields }) {
    const dialog = el('dialog', 'panel-dialog panel-sheet');
    dialog.setAttribute('aria-labelledby', `${id}-title`);
    const form = el('form');
    form.noValidate = true;
    const heading = el('h2', 'panel-dialog-title', title);
    heading.id = `${id}-title`;
    form.append(heading);
    const fields = addFields(form);
    const lines = dialogLines(form);
    const footer = el('div', 'panel-footer');
    const close = button('Close', 'panel-button', () => (dialog.requestClose ? dialog.requestClose() : dialog.close()));
    const save = el('button', 'panel-button panel-default', 'Save Changes');
    save.type = 'submit';
    footer.append(close, save);
    form.append(footer);
    dialog.append(form);
    section.append(dialog);
    return { dialog, form, heading, fields, lines, save };
  }

  const ui = Object.freeze({
    el, button, recipientLabel, recipientLine, appLabel, textLine, OPEN_STATUSES, chip, stateView, listView, keepFocus,
    returnFocus, field, showBlocked, alert, sheet, ...timeWords(),
  });

  window.Popover = Object.freeze({ addPanel, ui });
})();
