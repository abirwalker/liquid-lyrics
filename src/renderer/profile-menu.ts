const ITEM_ID = 'll-profile-menu-item';
const HOVER_CLASS = 'll-profile-menu-hover';
const PROFILE_SELECTOR = '[data-testid="user-widget-link"]';
// The menu is ul > li[role=presentation] > button[role=menuitem], or, under Spotify's
// "Context Menu 2.0" experiment (seen on 1.3.12), div[role=menu] whose rows are the menuitems.
const MENU_SELECTOR = '#context-menu [role="menu"]';
const ROW_SELECTOR = ':scope > li[role="presentation"], :scope > [role^="menuitem"]';

const itemOf = (row: Element) => row.matches('[role^="menuitem"]') ? row : row.querySelector('[role="menuitem"]');

/** Adds an entry to Spotify's profile menu (top right). The returned function removes it. */
export function addProfileMenuItem(name: string, icon: string, onSelect: () => void): () => void {
  const spicetify = globalThis.Spicetify;
  // From Spotify 1.3.5 the profile menu is a React Aria collection, and Spicetify's
  // Menu.Item throws inside it ("cannot be rendered outside a collection"), which
  // takes the whole menu down. There the entry is only injected into the DOM below;
  // Menu.Item is kept as the fallback if that injection fails.
  let menuItem: { deregister(): void } | null = null;
  const registerMenuItem = () => {
    if (menuItem || !spicetify?.Menu) return;
    const item = new spicetify.Menu.Item(name, false, onSelect, icon);
    item.register();
    menuItem = item;
  };
  const [major = 0, minor = 0, patch = 0] = (spicetify?.Platform?.version ?? '')
    .split('.')
    .map(part => Number.parseInt(part, 10) || 0);
  const domOnly = major > 1 || (major === 1 && (minor > 3 || (minor === 3 && patch >= 5)));
  if (!domOnly) registerMenuItem();

  const injectMenuRow = () => {
    const profile = document.querySelector<HTMLButtonElement>(PROFILE_SELECTOR);
    const owned = document.getElementById(ITEM_ID);
    const menu = document.querySelector<HTMLElement>(MENU_SELECTOR);
    if (profile?.getAttribute('aria-expanded') !== 'true' || !menu) {
      owned?.remove();
      return;
    }

    const rows = [...menu.querySelectorAll<HTMLElement>(ROW_SELECTOR)];
    if (rows.some(row => row.id !== ITEM_ID && row.textContent?.trim() === name)) {
      owned?.remove();
      return;
    }
    if (owned?.parentElement === menu) return;
    owned?.remove();

    const template = rows.find(row => itemOf(row)?.getAttribute('role') === 'menuitem' && !itemOf(row)?.hasAttribute('aria-haspopup'));
    const nativeButton = template && itemOf(template);
    if (!template || !nativeButton) {
      // Rows rendered but none to copy from: let Spicetify render the entry instead.
      // (No rows yet just means the menu is still mounting.)
      if (domOnly && rows.length > 0) registerMenuItem();
      return;
    }

    const graphic = document.importNode(new DOMParser().parseFromString(icon, 'image/svg+xml').documentElement, true);
    graphic.setAttribute('aria-hidden', 'true');
    let row: HTMLElement;
    let button: HTMLElement;
    if (template === nativeButton) {
      // Encore row: copy the slot wrappers and label classes so it lines up with the native rows.
      row = button = document.createElement('div');
      for (const attr of ['class', 'data-encore-id', 'data-row-size', 'role']) {
        const value = template.getAttribute(attr);
        if (value !== null) row.setAttribute(attr, value);
      }
      const iconRow = rows.find(candidate => candidate.firstElementChild?.querySelector('svg'));
      const iconSlot = document.createElement('div');
      iconSlot.className = (iconRow ?? template).firstElementChild?.className ?? '';
      iconSlot.append(graphic);
      const textSlot = document.createElement('div');
      textSlot.className = template.children[1]?.className ?? '';
      const label = document.createElement('span');
      const nativeLabel = template.querySelector('span');
      label.className = nativeLabel?.className ?? 'encore-text-body-small ellipsis-one-line';
      label.dataset.encoreId = 'text';
      label.dir = 'auto';
      label.textContent = name;
      textSlot.append(label);
      row.append(iconSlot, textSlot);
    } else {
      row = document.createElement('li');
      row.className = template.className;
      row.setAttribute('role', 'presentation');
      button = document.createElement('button');
      (button as HTMLButtonElement).type = 'button';
      button.className = nativeButton.className;
      button.setAttribute('role', 'menuitem');
      const label = document.createElement('span');
      label.className = 'encore-text-body-small ellipsis-one-line';
      label.dir = 'auto';
      label.style.flex = '1';
      label.textContent = name;
      button.append(graphic, label);
      row.append(button);
    }
    row.id = ITEM_ID;
    button.tabIndex = -1;
    // React Aria keeps the last native row [data-focused] (lit) while ours is hovered; dim it meanwhile.
    button.addEventListener('pointerenter', () => menu.classList.add(HOVER_CLASS));
    button.addEventListener('pointerleave', () => menu.classList.remove(HOVER_CLASS));
    button.addEventListener('click', event => {
      event.preventDefault();
      event.stopPropagation();
      menu.classList.remove(HOVER_CLASS);
      onSelect();
      if (profile.getAttribute('aria-expanded') === 'true') profile.click();
    });
    const firstNativeRow = rows.find(candidate => itemOf(candidate)?.matches('a[href]'));
    if (firstNativeRow) firstNativeRow.before(row);
    else menu.prepend(row);
  };

  const syncMenu = () => {
    try {
      injectMenuRow();
    } catch (error) {
      if (!domOnly || menuItem) throw error;
      registerMenuItem();
    }
  };

  // Spotify replaces menu contents after opening; ignore unrelated lyric mutations.
  const observer = new MutationObserver(records => {
    if (records.some(record => {
      const target = record.target;
      if (target instanceof Element && (target.matches(PROFILE_SELECTOR) || target.closest('#context-menu'))) return true;
      return [...record.addedNodes, ...record.removedNodes].some(node =>
        node instanceof Element && (node.matches('#context-menu') || node.querySelector('#context-menu')));
    })) syncMenu();
  });
  observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['aria-expanded'] });
  syncMenu();

  return () => {
    observer.disconnect();
    document.getElementById(ITEM_ID)?.remove();
    menuItem?.deregister();
    menuItem = null;
  };
}
