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
// data-focus-key). Their CSS is popover.css's panel- rules.
(() => {
  const tabs = document.getElementById('tabs');
  const panels = document.getElementById('panels');
  const status = document.getElementById('status');
  /** Every panel built, with its tab and section, in order. */
  const built = [];
  const MAX_SHORTCUT = 8;
  const SVG_NS = 'http://www.w3.org/2000/svg';

  /** The shell's API a panel gets: the status line, shown until the next announcement. */
  const shell = {
    announce(message, isError = false) {
      status.textContent = message;
      status.classList.toggle('error', isError);
    },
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

  /** A row's message line: the message's first TEXT_PREVIEW characters, each run of whitespace one space. */
  function textLine(text) {
    return el('p', 'panel-text', text.slice(0, TEXT_PREVIEW).replace(/\s+/g, ' '));
  }

  /** A time in this zone (the system's when none), with the zone's short name. */
  function formatTime(iso, timeZone) {
    const options = { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short' };
    return new Intl.DateTimeFormat(undefined, timeZone ? { ...options, timeZone } : options).format(new Date(iso));
  }

  /** A status chip: its mark (by its class), then its word. */
  function chip([word, markClass]) {
    const node = el('span', 'panel-chip');
    node.append(el('span', `panel-mark ${markClass}`), el('span', undefined, word));
    return node;
  }

  /** A state's lines for a snapshot that shows no rows: [line, muted line, failed]; undefined for a list with rows. */
  function stateLines(snapshot, { failedLine, emptyLine, emptyDetail }) {
    if (snapshot.state === 'notLinked') return ['This Mac isn’t linked to a bridge', 'Link it from the menu bar menu.'];
    if (snapshot.state === 'failed') return [failedLine, snapshot.message, true];
    return snapshot.sends.length === 0 ? [emptyLine, emptyDetail] : undefined;
  }

  /**
   * A list panel's frame in its section: a heading (focusable, to return focus to) with a muted count, and the grouped
   * box. show(snapshot) shows the count and, but for a loaded list with sends, the snapshot's state in the box ("Loading…"
   * only after 300 ms; Try Again, calling `retry`, after a failed load), and answers whether the panel should show rows;
   * rows(items) shows them as a list, the button that had focus keeping it when its row is still there.
   */
  function listView(section, texts) {
    const heading = el('h1', 'panel-heading', texts.title);
    heading.tabIndex = -1;
    const count = el('span', 'panel-count');
    heading.append(' ', count);
    const body = el('div', 'panel-group');
    section.append(heading, body);
    let loadingTimer;

    function showState([line, detail, failed = false]) {
      const state = el('div', 'panel-state');
      state.append(el('p', failed ? 'panel-state-line panel-error' : 'panel-state-line', line));
      if (detail) state.append(el('p', 'panel-muted', detail));
      if (failed) state.append(button('Try Again', 'panel-button', texts.retry));
      body.replaceChildren(state);
    }

    return {
      heading,
      count,
      body,
      show(snapshot) {
        clearTimeout(loadingTimer);
        count.textContent = snapshot.state === 'loaded' ? `${snapshot.sends.length}${snapshot.hasMore ? '+' : ''}` : '';
        if (snapshot.state === 'loading') {
          loadingTimer = setTimeout(() => showState(['Loading…']), LOADING_DELAY_MS);
          return false;
        }
        const lines = stateLines(snapshot, texts);
        if (lines) showState(lines);
        return lines === undefined;
      },
      rows(items) {
        const focused = document.activeElement?.dataset?.focusKey;
        const list = el('ul', 'panel-list');
        list.append(...items);
        body.replaceChildren(list);
        const again = focused && list.querySelector(`[data-focus-key="${CSS.escape(focused)}"]`);
        if (again) again.focus();
      },
    };
  }

  const ui = Object.freeze({ el, button, recipientLabel, recipientLine, textLine, formatTime, OPEN_STATUSES, chip, listView });

  window.Popover = Object.freeze({ addPanel, ui });
})();
