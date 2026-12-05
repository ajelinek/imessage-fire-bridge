// The tray popover's shell (F017), plain JS with no framework and no build step, as the Captioning window's page is. It
// defines the one global, window.Popover, whose addPanel each panel script calls once: { id, label, icon (the panel's
// own static SVG markup, never data), order, css (its own stylesheet, same-origin), render(section, shell) }. The shell
// builds a tab and a section for it, in order among the others (panel scripts are deferred, so the page is parsed),
// links its stylesheet, and hands it its section and the shell's API (announce: the shared status line; el, button,
// showLoading, showState, showList, returnFocus and dialogLines: the building blocks every panel shares, F018). A panel
// with an id or order already taken is skipped with a console warning. Keyboard: the tablist is one tab stop (arrows,
// Home and End move between tabs), Cmd+1 to Cmd+8 select a tab, and Escape hides the window, both only while no dialog
// is open (an open dialog takes Escape itself). The selected tab is kept while the window is hidden. Main checks every
// intent; nothing here is trusted, and text is only ever set with textContent.
(() => {
  const tabs = document.getElementById('tabs');
  const panels = document.getElementById('panels');
  const status = document.getElementById('status');
  /** Every panel built, with its tab and section, in order. */
  const built = [];
  const MAX_SHORTCUT = 8;
  const SVG_NS = 'http://www.w3.org/2000/svg';
  const LOADING_DELAY_MS = 300;

  /**
   * The shell's API a panel gets: announce (the status line, shown until the next announcement) and the shared building
   * blocks el, button, showLoading, showState, showList, returnFocus and dialogLines.
   */
  const shell = {
    announce(message, isError = false) {
      status.textContent = message;
      status.classList.toggle('error', isError);
    },
    // The building blocks every panel shares (F018), styled by popover.css's panel-* classes.
    el,
    button,
    showLoading,
    showState,
    showList,
    returnFocus,
    dialogLines,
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

  /** "Loading…" in the panel's body, only once loading has taken 300 ms; the timer is the panel's to clear. */
  function showLoading(body) {
    return setTimeout(() => showState(body, 'Loading…'), LOADING_DELAY_MS);
  }

  /** A state inside the panel's group box: its line, a muted line, and Try Again (onRetry) after a failed load. */
  function showState(body, line, detail, onRetry) {
    const state = el('div', 'panel-state');
    state.append(el('p', onRetry ? 'panel-state-line panel-error' : 'panel-state-line', line));
    if (detail) state.append(el('p', 'panel-muted', detail));
    if (onRetry) state.append(button('Try Again', 'panel-button', onRetry));
    body.replaceChildren(state);
  }

  /** The panel's rows as its body's list; the button that had focus (by data-focus-key) keeps it if still there. */
  function showList(body, rows) {
    const focused = document.activeElement?.dataset?.focusKey;
    const list = el('ul', 'panel-list');
    list.append(...rows);
    body.replaceChildren(list);
    const again = focused && list.querySelector(`[data-focus-key="${CSS.escape(focused)}"]`);
    if (again) again.focus();
  }

  /** Focus goes back to the button that opened a dialog (found in root by its focus key), or to the heading. */
  function returnFocus(root, heading, opener) {
    const key = opener?.dataset.focusKey;
    const again = key && root.querySelector(`[data-focus-key="${CSS.escape(key)}"]`);
    (again || heading).focus();
  }

  /** A dialog's notice line (hidden until a live update blocks its action) and its error line. */
  function dialogLines(parent) {
    const notice = el('p', 'panel-notice');
    notice.hidden = true;
    const error = el('p', 'panel-error panel-dialog-error');
    error.setAttribute('role', 'alert');
    parent.append(notice, error);
    return { notice, error };
  }

  window.Popover = Object.freeze({ addPanel });
})();
