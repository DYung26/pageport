import { normalizeFolderName, normalizeState, readState, writeState } from "./storage.js";
import { getPageportWindowTitle } from "./window-title.js";
import { bindPageDialog } from "./page-dialog.js";
import { isOriginCollapsed, toggleOriginCollapsed } from "./origin-groups.js";
import { applyRetentionPolicies, setPageArchived } from "./archive.js";
import { sortPagesByLastUsed, sortPagesForGroupedView } from "./page-order.js";
import { bindHoverSearchFocus } from "./sidepanel-focus.js";
import { NO_FOLDER_FILTER, countPagesByFolder, filterPagesByFolder } from "./folder-filter.js";
import { findSavedPageByUrl, normalizeWebPageUrl } from "./saved-page.js";
import { resolveOwningWindowId } from "./window-context.js";

const STORAGE_KEY = "pageport-state";
const RECENT_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
const ARCHIVE_CHECK_INTERVAL_MS = 60 * 60 * 1000;
const FIND_TARGET_HIGHLIGHT_MS = 2400;
const launchWindowId = getLaunchWindowId();
let owningWindowId = launchWindowId;

const elements = {
  activePage: document.querySelector("#active-page-label"),
  windowTabFilters: document.querySelector("#window-tab-filters"),
  windowTabCount: document.querySelector("#window-tab-count"),
  windowTabAllCount: document.querySelector("#window-tab-all-count"),
  windowTabSavedCount: document.querySelector("#window-tab-saved-count"),
  windowTabUnsavedCount: document.querySelector("#window-tab-unsaved-count"),
  windowTabList: document.querySelector("#window-tab-list"),
  saveWindowTabs: document.querySelector("#save-window-tabs"),
  activePageSaved: document.querySelector("#active-page-saved"),
  saveActive: document.querySelector("#save-active"),
  saveActiveLabel: document.querySelector("#save-active-label"),
  saveActiveIcon: document.querySelector("#save-active-icon"),
  findSavedPage: document.querySelector("#find-saved-page"),
  search: document.querySelector("#search"),
  filters: document.querySelector("#filters"),
  folderFilter: document.querySelector("#folder-filter"),
  viewSwitch: document.querySelector("#view-switch"),
  pageList: document.querySelector("#page-list"),
  emptyState: document.querySelector("#empty-state"),
  emptyTitle: document.querySelector("#empty-title"),
  emptyCopy: document.querySelector("#empty-copy"),
  libraryTitle: document.querySelector("#library-title"),
  resultCount: document.querySelector("#result-count"),
  allCount: document.querySelector("#all-count"),
  archivedCount: document.querySelector("#archived-count"),
  folderDialog: document.querySelector("#folder-dialog"),
  folderList: document.querySelector("#folder-list"),
  folderInput: document.querySelector("#new-folder"),
  settingsDialog: document.querySelector("#settings-dialog"),
  archiveAfterDays: document.querySelector("#archive-after-days"),
  deleteAfterDays: document.querySelector("#delete-after-days"),
  neverDeleteArchived: document.querySelector("#never-delete-archived"),
  openPageportShortcut: document.querySelector("#open-pageport-shortcut"),
  saveCurrentPageShortcut: document.querySelector("#save-current-page-shortcut"),
  shortcutStatus: document.querySelector("#shortcut-status"),
  toast: document.querySelector("#toast"),
  pageDialog: document.querySelector("#page-dialog"),
  pageForm: document.querySelector("#page-form"),
  closePageDialog: document.querySelector("#close-page-dialog"),
  pageName: document.querySelector("#page-name"),
  pageFolder: document.querySelector("#page-folder"),
  archivePage: document.querySelector("#archive-page"),
  deletePage: document.querySelector("#delete-page"),
  openPageNewTab: document.querySelector("#open-page-new-tab"),
};

bindHoverSearchFocus({
  root: document.documentElement,
  searchInput: elements.search,
  dialogs: [elements.folderDialog, elements.settingsDialog, elements.pageDialog],
});

let state = await readState();
const startupRetentionState = applyRetentionPolicies(state);
const startupRetentionChanges = getRetentionChanges(state, startupRetentionState);
let startupRetentionError = null;
if (startupRetentionState !== state) {
  try {
    await writeState(startupRetentionState);
    state = startupRetentionState;
  } catch (error) {
    startupRetentionError = error;
  }
}
let windowTabs = [];
let windowTabsWindowId = null;
let windowTabsFilter = "all";
let activeFilter = "all";
let activeFolder = NO_FOLDER_FILTER;
let activePageId = null;
let activePageUrl = null;
let canSaveActivePage = false;
let activeSavedPage = null;
let findTargetTimeout;
let toastTimeout;

try {
  owningWindowId = await resolveOwningWindowId(launchWindowId, chrome.windows);
} catch (error) {
  console.error("Couldn't resolve the Pageport window:", error);
}
await refreshWindowTabs();
await refreshActivePage();
void refreshShortcutLabels();
render();
if (startupRetentionError) {
  console.error("Couldn't apply page retention during startup:", startupRetentionError);
  showToast("Page retention could not be applied; try again later");
} else {
  const message = getRetentionChangeMessage(startupRetentionChanges);
  if (message) showToast(message);
}
window.setInterval(() => void applyRetentionPoliciesIfNeeded(), ARCHIVE_CHECK_INTERVAL_MS);
document.addEventListener("visibilitychange", () => {
  if (!document.hidden) void applyRetentionPoliciesIfNeeded();
});

chrome.runtime.onMessage.addListener((message) => {
  if (message.type !== "PAGE_SAVE_RESULT") return;
  showToast(message.restored ? "Page restored in Pageport" : message.alreadySaved ? "Already saved in Pageport" : "Page saved to Pageport");
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "local" || !changes[STORAGE_KEY]) return;
  state = normalizeState(changes[STORAGE_KEY].newValue);
  if (activeFolder !== NO_FOLDER_FILTER && !state.folders.includes(activeFolder)) activeFolder = NO_FOLDER_FILTER;
  updateActivePageSavedState();
  render();
});

chrome.tabs.onActivated.addListener((activeInfo) => {
  if (activeInfo.windowId !== windowTabsWindowId) return;
  void refreshActivePageAndWindowTabs();
});

chrome.tabs.onCreated.addListener((tab) => {
  if (tab.windowId === windowTabsWindowId) void refreshWindowTabsAndRender();
});

chrome.tabs.onRemoved.addListener((tabId, removeInfo) => {
  if (removeInfo.windowId === windowTabsWindowId) void refreshWindowTabsAndRender();
});

chrome.tabs.onMoved.addListener((tabId, moveInfo) => {
  if (moveInfo.windowId === windowTabsWindowId) void refreshWindowTabsAndRender();
});

chrome.tabs.onAttached.addListener((tabId, attachInfo) => {
  if (attachInfo.newWindowId === windowTabsWindowId) void refreshWindowTabsAndRender();
});

chrome.tabs.onDetached.addListener((tabId, detachInfo) => {
  if (detachInfo.oldWindowId === windowTabsWindowId) void refreshWindowTabsAndRender();
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (tab.windowId !== windowTabsWindowId) return;
  if (changeInfo.status !== "complete" && !changeInfo.title && !changeInfo.url) return;
  if (tab.active) {
    void refreshActivePageAndWindowTabs();
    return;
  }
  void refreshWindowTabsAndRender();
});

elements.saveActive.addEventListener("click", async () => {
  try {
    const response = await chrome.runtime.sendMessage({ type: "SAVE_ACTIVE_PAGE", windowId: owningWindowId ?? undefined });
    if (response?.error) return showToast(response.error);
    await refreshActivePage();
    render();
    showToast(response?.restored ? "Page restored in Pageport" : response?.alreadySaved ? "Already saved in Pageport" : "Page saved to Pageport");
  } catch (error) {
    showToast(`Couldn't save this page: ${error.message}`);
  }
});

elements.saveWindowTabs.addEventListener("click", saveWindowTabs);

elements.windowTabFilters.addEventListener("click", (event) => {
  const button = event.target.closest("[data-window-filter]");
  if (!button) return;
  windowTabsFilter = button.dataset.windowFilter;
  renderWindowTabs();
});

elements.search.addEventListener("input", render);
elements.filters.addEventListener("click", (event) => {
  const button = event.target.closest("[data-filter]");
  if (!button) return;
  activeFilter = button.dataset.filter;
  render();
});

elements.folderFilter.addEventListener("change", () => {
  activeFolder = elements.folderFilter.value;
  render();
});

elements.viewSwitch.addEventListener("click", async (event) => {
  const button = event.target.closest("[data-view-mode]");
  if (!button) return;
  const viewMode = button.dataset.viewMode;
  if ((viewMode !== "grouped" && viewMode !== "list") || viewMode === state.viewMode) return;
  state = { ...state, viewMode };
  await persist();
});

document.querySelector("#manage-folders").addEventListener("click", () => {
  renderFolders();
  elements.folderDialog.showModal();
});

document.querySelector("#settings-button").addEventListener("click", () => {
  renderRetentionSettings();
  elements.settingsDialog.showModal();
});
elements.archiveAfterDays.addEventListener("change", saveRetentionSettings);
elements.deleteAfterDays.addEventListener("change", saveRetentionSettings);
elements.neverDeleteArchived.addEventListener("change", () => {
  elements.deleteAfterDays.disabled = elements.neverDeleteArchived.checked;
  void saveRetentionSettings();
});
document.querySelector("#add-folder").addEventListener("click", addFolder);
elements.folderInput.addEventListener("keydown", (event) => {
  if (event.key !== "Enter") return;
  event.preventDefault();
  addFolder();
});
bindPageDialog({
  form: elements.pageForm,
  closeButton: elements.closePageDialog,
  dialog: elements.pageDialog,
  onSave: savePageChanges,
});
elements.archivePage.addEventListener("click", toggleArchiveActivePage);
elements.deletePage.addEventListener("click", removeActivePage);
elements.openPageNewTab.addEventListener("click", openActivePageInNewTab);
document.querySelector("#export-data").addEventListener("click", exportBackup);
document.querySelector("#import-data").addEventListener("change", importBackup);

elements.findSavedPage.addEventListener("click", findActiveSavedPage);

document.addEventListener("keydown", (event) => {
  if (event.key !== "/" || event.ctrlKey || event.metaKey || event.altKey || isEditable(event.target)) return;
  event.preventDefault();
  elements.search.focus();
});

async function refreshWindowTabs() {
  try {
    if (!Number.isSafeInteger(owningWindowId)) throw new Error("The browser window is unavailable.");
    windowTabsWindowId = owningWindowId;
    windowTabs = await chrome.tabs.query({ windowId: windowTabsWindowId });
  } catch (error) {
    console.error("Couldn't load tabs in this browser window:", error);
    windowTabs = [];
    windowTabsWindowId = owningWindowId;
  }
}

async function refreshWindowTabsAndRender() {
  await refreshWindowTabs();
  render();
}

async function refreshActivePageAndWindowTabs() {
  await Promise.all([refreshActivePage(), refreshWindowTabs()]);
  render();
}

function renderWindowTabs() {
  const savedCount = windowTabs.filter((tab) => findSavedPageByUrl(state.pages, tab.url)).length;
  const unsavedCount = windowTabs.filter((tab) => normalizeWebPageUrl(tab.url) && !findSavedPageByUrl(state.pages, tab.url)).length;
  const counts = { all: windowTabs.length, saved: savedCount, unsaved: unsavedCount };
  elements.saveWindowTabs.disabled = unsavedCount === 0 && savedCount === 0;

  elements.windowTabCount.textContent = `${windowTabs.length} ${windowTabs.length === 1 ? "TAB" : "TABS"}`;
  elements.windowTabAllCount.textContent = counts.all;
  elements.windowTabSavedCount.textContent = counts.saved;
  elements.windowTabUnsavedCount.textContent = counts.unsaved;
  elements.windowTabFilters.querySelectorAll("[data-window-filter]").forEach((button) => {
    const active = button.dataset.windowFilter === windowTabsFilter;
    button.classList.toggle("active", active);
    button.setAttribute("aria-pressed", String(active));
  });

  const tabs = windowTabs.filter((tab) => {
    if (windowTabsFilter === "saved") return findSavedPageByUrl(state.pages, tab.url) !== null;
    if (windowTabsFilter === "unsaved") return normalizeWebPageUrl(tab.url) !== null && !findSavedPageByUrl(state.pages, tab.url);
    return true;
  });

  if (tabs.length) {
    elements.windowTabList.replaceChildren(...tabs.map(createWindowTabCard));
    return;
  }

  const empty = document.createElement("p");
  empty.className = "window-tab-empty";
  empty.textContent = windowTabsFilter === "saved" ? "No saved pages in this window"
    : windowTabsFilter === "unsaved" ? "No unsaved web pages in this window"
      : "No tabs are open in this window";
  elements.windowTabList.replaceChildren(empty);
}

function createWindowTabCard(tab) {
  const savedPage = findSavedPageByUrl(state.pages, tab.url);
  const canSave = normalizeWebPageUrl(tab.url) !== null;
  const card = document.createElement("article");
  card.className = "window-tab-card";
  card.classList.toggle("is-active", tab.active);

  const icon = document.createElement("span");
  icon.className = "window-tab-icon";
  icon.setAttribute("aria-hidden", "true");
  icon.textContent = (tab.title || getWindowTabSubtitle(tab.url)).trim().slice(0, 1).toUpperCase() || "•";

  const main = document.createElement("button");
  main.type = "button";
  main.className = "window-tab-main";
  main.setAttribute("aria-label", `Switch to ${tab.title || "this tab"}`);
  const title = document.createElement("span");
  title.className = "window-tab-title";
  title.textContent = tab.title?.trim() || "Untitled tab";
  const domain = document.createElement("span");
  domain.className = "window-tab-domain";
  domain.textContent = getWindowTabSubtitle(tab.url);
  main.append(title, domain);
  main.addEventListener("click", () => void activateWindowTab(tab));

  const actions = document.createElement("div");
  actions.className = "window-tab-actions";
  const status = document.createElement("span");
  status.className = "window-tab-status";
  status.textContent = [
    tab.active ? "Current" : "",
    savedPage ? (savedPage.archivedAt === null ? "Saved" : "Archived") : canSave ? "Not saved" : "Not saveable",
  ].filter(Boolean).join(" · ");
  actions.append(status);

  if (!savedPage && canSave) {
    const save = document.createElement("button");
    save.type = "button";
    save.className = "window-tab-save";
    save.textContent = "Save";
    save.setAttribute("aria-label", `Save ${tab.title || "this tab"}`);
    save.addEventListener("click", () => void saveWindowTab(tab));
    actions.append(save);
  }

  card.append(icon, main, actions);
  return card;
}

function getWindowTabSubtitle(value) {
  const url = normalizeWebPageUrl(value);
  if (url) return new URL(url).hostname;
  return "Browser page";
}

async function activateWindowTab(tab) {
  try {
    await chrome.tabs.update(tab.id, { active: true });
    await chrome.windows.update(tab.windowId, { focused: true });
  } catch (error) {
    showToast(`Couldn't switch to this tab: ${error.message}`);
  }
}

async function saveWindowTab(tab) {
  try {
    const response = await chrome.runtime.sendMessage({
      type: "SAVE_TAB",
      tabId: tab.id,
      windowId: windowTabsWindowId,
    });
    if (response?.error) return showToast(response.error);
    state = await readState();
    await refreshWindowTabs();
    render();
    showToast(response.restored ? "Page restored in Pageport" : response.alreadySaved ? "Already saved in Pageport" : "Page saved to Pageport");
  } catch (error) {
    showToast(`Couldn't save this tab: ${error.message}`);
  }
}


async function saveWindowTabs() {
  if (elements.saveWindowTabs.disabled) return;
  elements.saveWindowTabs.disabled = true;
  elements.saveWindowTabs.textContent = "Saving…";

  try {
    const response = await chrome.runtime.sendMessage({
      type: "SAVE_WINDOW_TABS",
      windowId: windowTabsWindowId,
    });
    if (response?.error) {
      showToast(response.error);
      return;
    }

    state = await readState();
    await refreshWindowTabs();
    render();
    const skipped = response.skippedCount ? ` · ${response.skippedCount} unsupported tabs skipped` : "";
    showToast(`${response.savedCount} pages saved to ${response.folder}${skipped}`);
  } catch (error) {
    showToast(`Couldn't save this window: ${error.message}`);
  } finally {
    elements.saveWindowTabs.textContent = "Save all";
    renderWindowTabs();
  }
}

async function refreshActivePage() {
  let response;
  try {
    response = await chrome.runtime.sendMessage({ type: "GET_ACTIVE_PAGE", windowId: owningWindowId ?? undefined });
  } catch (error) {
    console.error("Couldn't load the active browser page:", error);
    activePageUrl = null;
    canSaveActivePage = false;
    elements.activePage.textContent = launchWindowId !== null
      ? "The PWA window is no longer available"
      : "Active page details are unavailable";
    updateActivePageSavedState();
    return;
  }

  const page = response?.page;
  if (launchWindowId !== null) document.title = getPageportWindowTitle(page);
  activePageUrl = normalizeWebPageUrl(page?.url);
  canSaveActivePage = activePageUrl !== null;
  if (canSaveActivePage) {
    elements.activePage.textContent = page.title;
  } else if (launchWindowId !== null && response?.error) {
    elements.activePage.textContent = "The PWA window is no longer available";
  } else {
    elements.activePage.textContent = "This browser page cannot be saved";
  }
  updateActivePageSavedState();
}

async function refreshActivePageAndRender() {
  await refreshActivePage();
  render();
}

function updateActivePageSavedState() {
  activeSavedPage = findSavedPageByUrl(state.pages, activePageUrl);
  const isSaved = activeSavedPage !== null;
  elements.activePageSaved.hidden = !isSaved;
  elements.activePageSaved.textContent = isSaved && activeSavedPage.archivedAt !== null
    ? "Saved - Archived"
    : "Saved in Pageport";
  elements.findSavedPage.hidden = !isSaved;
  elements.saveActive.disabled = !canSaveActivePage || isSaved;
  elements.saveActiveLabel.textContent = isSaved ? "Saved" : "Save page";
  elements.saveActiveIcon.hidden = isSaved;
}

function findActiveSavedPage() {
  const page = activeSavedPage;
  if (!page) return;

  elements.search.value = "";
  activeFolder = NO_FOLDER_FILTER;
  activeFilter = page.archivedAt !== null ? "archived" : "all";

  if (state.viewMode !== "list" && !page.pinned && isOriginCollapsed(state, page.origin)) {
    state = {
      ...state,
      collapsedOrigins: state.collapsedOrigins.filter((origin) => origin !== page.origin),
    };
  }

  render();

  const card = [...elements.pageList.querySelectorAll(".page-card")]
    .find((item) => item.dataset.pageId === page.id);
  if (!card) {
    showToast("This page is saved, but it could not be located in the current list.");
    return;
  }

  window.clearTimeout(findTargetTimeout);
  elements.pageList.querySelectorAll(".is-find-target").forEach((item) => item.classList.remove("is-find-target"));
  card.classList.add("is-find-target");
  card.focus({ preventScroll: true });
  card.scrollIntoView({
    behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth",
    block: "center",
  });
  findTargetTimeout = window.setTimeout(() => card.classList.remove("is-find-target"), FIND_TARGET_HIGHLIGHT_MS);
}

async function refreshShortcutLabels() {
  let commands;
  try {
    commands = await chrome.commands.getAll();
  } catch {
    elements.openPageportShortcut.textContent = "Unavailable";
    elements.saveCurrentPageShortcut.textContent = "Unavailable";
    elements.shortcutStatus.hidden = false;
    elements.shortcutStatus.textContent = "Shortcut assignments could not be read from this browser.";
    return;
  }
  const shortcuts = new Map(commands.map((command) => [command.name, command.shortcut]));
  const openShortcut = shortcuts.get("open-pageport");
  const saveShortcut = shortcuts.get("save-current-page");

  elements.openPageportShortcut.textContent = openShortcut || "Not assigned";
  elements.saveCurrentPageShortcut.textContent = saveShortcut || "Not assigned";
  const missingShortcuts = [
    !openShortcut && "Open Pageport",
    !saveShortcut && "Save current page",
  ].filter(Boolean);
  elements.shortcutStatus.hidden = missingShortcuts.length === 0;
  elements.shortcutStatus.textContent = missingShortcuts.length
    ? `${missingShortcuts.join(" and ")} ${missingShortcuts.length === 1 ? "is" : "are"} not assigned. Choose a free key combination in your browser’s extension shortcut settings.`
    : "";
}

function render() {
  updateActivePageSavedState();
  renderWindowTabs();
  const query = elements.search.value.trim().toLocaleLowerCase();
  const archivedPages = state.pages.filter((page) => page.archivedAt !== null);
  const activePages = state.pages.filter((page) => page.archivedAt === null);
  const pagePool = activeFilter === "archived" ? archivedPages : activePages;
  const matchingPages = pagePool.filter((page) => {
    if (activeFilter === "pinned" && !page.pinned) return false;
    if (activeFilter === "recent" && Date.now() - page.lastUsedAt > RECENT_WINDOW_MS) return false;
    return `${page.title} ${page.hostname} ${page.url} ${page.folder}`.toLocaleLowerCase().includes(query);
  });
  const filteredPages = filterPagesByFolder(matchingPages, activeFolder);
  const pages = state.viewMode === "list" ? sortPagesByLastUsed(filteredPages) : sortPagesForGroupedView(filteredPages);

  elements.allCount.textContent = activePages.length;
  elements.archivedCount.textContent = archivedPages.length;
  elements.resultCount.textContent = `${pages.length} ${pages.length === 1 ? "PAGE" : "PAGES"}`;
  elements.filters.querySelectorAll(".filter").forEach((button) => {
    const active = button.dataset.filter === activeFilter;
    button.classList.toggle("active", active);
    button.setAttribute("aria-pressed", String(active));
  });
  elements.viewSwitch.querySelectorAll("[data-view-mode]").forEach((button) => {
    const active = button.dataset.viewMode === state.viewMode;
    button.classList.toggle("active", active);
    button.setAttribute("aria-pressed", String(active));
  });
  renderFolderFilter(matchingPages);
  elements.pageList.classList.toggle("is-flat", state.viewMode === "list");
  const filterTitle = activeFilter === "pinned" ? "Pinned pages"
    : activeFilter === "recent" ? "Recently opened"
      : activeFilter === "archived" ? "Archived pages" : "Your pages";
  elements.libraryTitle.textContent = activeFolder === NO_FOLDER_FILTER
    ? filterTitle
    : activeFilter === "all" ? `${activeFolder} pages` : `${filterTitle} · ${activeFolder}`;
  elements.pageList.replaceChildren(...(state.viewMode === "list" ? pages.map(createPageCard) : renderGroupedPages(pages)));
  elements.emptyState.hidden = pages.length > 0;
  elements.emptyTitle.textContent = getEmptyTitle(query);
  elements.emptyCopy.textContent = getEmptyCopy(query);
}

function renderFolderFilter(pages) {
  const counts = countPagesByFolder(pages);
  const options = [
    { name: "Folder", value: NO_FOLDER_FILTER },
    ...state.folders.map((folder) => ({ name: `${folder} (${counts.get(folder) ?? 0})`, value: folder })),
  ];

  elements.folderFilter.replaceChildren(...options.map(({ name, value }) => {
    const option = document.createElement("option");
    option.value = value;
    option.textContent = name;
    return option;
  }));
  elements.folderFilter.value = activeFolder;
  elements.folderFilter.classList.toggle("has-selection", activeFolder !== NO_FOLDER_FILTER);
}

function getEmptyTitle(query) {
  if (query) return "No matching pages";
  if (activeFolder !== NO_FOLDER_FILTER) {
    const filterName = activeFilter === "pinned" ? "pinned" : activeFilter === "recent" ? "recent" : activeFilter === "archived" ? "archived" : "";
    return filterName ? `No ${filterName} pages in ${activeFolder}` : `No pages in ${activeFolder}`;
  }
  return activeFilter === "archived" ? "No archived pages"
    : activeFilter === "pinned" ? "No pinned pages"
      : activeFilter === "recent" ? "No recent pages"
        : state.pages.length ? "All pages are archived" : "Nothing saved yet";
}

function getEmptyCopy(query) {
  if (query) return "Try another search or clear your query.";
  if (activeFolder !== NO_FOLDER_FILTER) return "Assign pages to this folder from a page’s options.";
  return activeFilter === "archived" ? "Pages you archive or leave unused for " + state.retention.archiveAfterDays + " days will appear here."
    : activeFilter === "pinned" ? "Pin a page from its page options to keep it easy to find."
      : activeFilter === "recent" ? "Pages used in the last 7 days appear here."
        : state.pages.length ? "Your saved pages are safe in Archive. Restore one to bring it back here."
          : "Save this page or use the context menu on any link to build your shortcuts.";
}

function renderGroupedPages(pages) {
  const starredPages = pages.filter((page) => page.pinned);
  const regularPages = pages.filter((page) => !page.pinned);
  return [
    ...(starredPages.length ? [renderStarredGroup(starredPages)] : []),
    ...renderOriginGroups(regularPages),
  ];
}

function renderStarredGroup(pages) {
  const group = document.createElement("section");
  group.className = "origin-group starred-group";

  const heading = document.createElement("div");
  heading.className = "starred-heading";
  const title = document.createElement("span");
  title.textContent = "Starred";
  const count = document.createElement("span");
  count.className = "origin-count";
  count.textContent = `${pages.length} ${pages.length === 1 ? "page" : "pages"}`;
  heading.append(title, count);

  const content = document.createElement("div");
  content.className = "origin-pages";
  content.append(...pages.map(createPageCard));
  group.append(heading, content);
  return group;
}

function renderOriginGroups(pages) {
  const groups = Map.groupBy(pages, (page) => page.origin);
  return [...groups].map(([origin, groupPages], index) => {
    const group = document.createElement("section");
    group.className = "origin-group";

    const collapsed = isOriginCollapsed(state, origin);
    const heading = document.createElement("div");
    heading.className = "origin-heading";

    const toggle = document.createElement("button");
    toggle.type = "button";
    toggle.className = "origin-toggle";
    toggle.setAttribute("aria-expanded", String(!collapsed));
    toggle.setAttribute("aria-controls", `origin-pages-${index}`);
    toggle.setAttribute("aria-label", `${collapsed ? "Expand" : "Collapse"} ${origin}`);
    toggle.title = `${collapsed ? "Expand" : "Collapse"} ${origin}`;

    const name = document.createElement("span");
    name.className = "origin-name";
    name.textContent = origin;
    const count = document.createElement("span");
    count.className = "origin-count";
    count.textContent = `${groupPages.length} ${groupPages.length === 1 ? "page" : "pages"}`;
    const chevron = document.createElement("span");
    chevron.className = "origin-chevron";
    chevron.setAttribute("aria-hidden", "true");

    toggle.append(name, count, chevron);
    toggle.addEventListener("click", async () => {
      state = toggleOriginCollapsed(state, origin);
      await persist();
    });

    const content = document.createElement("div");
    content.className = "origin-pages";
    content.id = `origin-pages-${index}`;
    content.hidden = collapsed;
    content.append(...groupPages.map(createPageCard));

    heading.append(toggle);
    group.append(heading, content);
    return group;
  });
}

function createPageCard(page) {
  const card = document.createElement("article");
  card.className = "page-card";
  card.dataset.pageId = page.id;
  card.tabIndex = -1;
  card.classList.toggle("is-archived", page.archivedAt !== null);
  const isCurrentPage = page.id === activeSavedPage?.id;
  card.classList.toggle("is-current-page", isCurrentPage);
  if (isCurrentPage) card.setAttribute("aria-current", "location");

  const icon = document.createElement("div");
  icon.className = "site-icon";
  icon.setAttribute("aria-hidden", "true");
  icon.textContent = page.hostname.slice(0, 1).toUpperCase();

  const main = document.createElement("a");
  main.className = "page-main";
  main.href = page.url;
  main.setAttribute("aria-label", `Open ${page.title}`);
  const title = document.createElement("span");
  title.className = "page-title";
  title.textContent = page.title || page.hostname;
  const domain = document.createElement("span");
  domain.className = "page-domain";
  domain.textContent = `${formatPath(page.url)} · ${page.folder}${page.archivedAt !== null ? " · Archived" : ""}`;
  main.append(title, domain);
  main.addEventListener("click", (event) => {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) {
      void markPageUsed(page);
      return;
    }
    event.preventDefault();
    void navigateTo(page);
  });

  const actions = document.createElement("div");
  actions.className = "page-actions";
  actions.append(
    createAction(page.pinned ? "★" : "☆", page.pinned ? "Unpin page" : "Pin page", () => togglePinned(page), page.pinned ? "pinned" : ""),
    createAction("···", "Page options", () => openPageDialog(page)),
  );

  card.append(icon, main, actions);
  return card;
}

function createAction(label, description, action, className = "") {
  const button = document.createElement("button");
  button.type = "button";
  button.className = `page-action ${className}`.trim();
  button.textContent = label;
  button.title = description;
  button.setAttribute("aria-label", description);
  button.addEventListener("click", action);
  return button;
}

async function navigateTo(page) {
  try {
    const url = new URL(page.url);
    if (!["http:", "https:"].includes(url.protocol)) return showToast("This saved address cannot be opened.");
    const response = await chrome.runtime.sendMessage({
      type: "OPEN_SAVED_PAGE",
      url: url.href,
      windowId: owningWindowId ?? undefined,
    });
    if (response?.error) return showToast(response.error);
    await refreshActivePage();
    render();
    await markPageUsed(page);
  } catch (error) {
    showToast(`Couldn't open this page: ${error.message}`);
  }
}

async function markPageUsed(page) {
  const now = Date.now();
  state.pages = state.pages.map((item) => item.id === page.id
    ? { ...item, updatedAt: now, lastUsedAt: now, archivedAt: null }
    : item);
  await persist();
}

async function openActivePageInNewTab() {
  const page = state.pages.find((item) => item.id === activePageId);
  if (!page) return elements.pageDialog.close();

  try {
    const response = await chrome.runtime.sendMessage({
      type: "OPEN_SAVED_PAGE_NEW_TAB",
      url: page.url,
      windowId: owningWindowId ?? undefined,
    });
    if (response?.error) return showToast(response.error);
    await markPageUsed(page);
    elements.pageDialog.close();
    showToast("Opened in new tab");
  } catch (error) {
    showToast(`Could not open this page in a new tab: ${error.message}`);
  }
}

async function togglePinned(page) {
  state.pages = state.pages.map((item) => item.id === page.id ? { ...item, pinned: !item.pinned } : item);
  await persist();
}

function openPageDialog(page) {
  activePageId = page.id;
  elements.pageName.value = page.title;
  elements.pageFolder.replaceChildren(...state.folders.map((folder) => {
    const option = document.createElement("option");
    option.value = folder;
    option.textContent = folder;
    option.selected = folder === page.folder;
    return option;
  }));
  elements.archivePage.textContent = page.archivedAt === null ? "Archive page" : "Restore page";
  elements.pageDialog.showModal();
}

async function toggleArchiveActivePage() {
  const page = state.pages.find((item) => item.id === activePageId);
  if (!page) return elements.pageDialog.close();
  const wasArchived = page.archivedAt !== null;
  state = setPageArchived(state, activePageId, !wasArchived);
  await persist();
  elements.pageDialog.close();
  showToast(wasArchived ? "Page restored" : "Page archived");
}

async function savePageChanges() {
  const title = elements.pageName.value.trim();
  const folder = elements.pageFolder.value;
  if (!title) return showToast("Enter a page name.");
  state.pages = state.pages.map((page) => page.id === activePageId ? { ...page, title: title.slice(0, 500), folder } : page);
  await persist();
  elements.pageDialog.close();
}

async function removeActivePage() {
  const page = state.pages.find((item) => item.id === activePageId);
  if (!page) return elements.pageDialog.close();
  if (!window.confirm(`Delete “${page.title}” from Pageport?`)) return;
  state.pages = state.pages.filter((item) => item.id !== activePageId);
  await persist();
  elements.pageDialog.close();
  showToast("Page removed");
}

async function addFolder() {
  const folder = normalizeFolderName(elements.folderInput.value);
  if (!folder) return;
  if (state.folders.some((item) => item.toLocaleLowerCase() === folder.toLocaleLowerCase())) return showToast("That folder already exists.");
  state.folders = [...state.folders, folder];
  elements.folderInput.value = "";
  await persist();
  renderFolders();
}

function renderFolders() {
  elements.folderList.replaceChildren(...state.folders.map((folder) => {
    const row = document.createElement("div");
    row.className = "folder-item";
    const name = document.createElement("span");
    name.textContent = `${folder} · ${state.pages.filter((page) => page.folder === folder).length}`;
    row.append(name);
    if (folder !== "General") {
      const remove = document.createElement("button");
      remove.type = "button";
      remove.textContent = "Remove";
      remove.addEventListener("click", () => removeFolder(folder));
      row.append(remove);
    }
    return row;
  }));
}

async function removeFolder(folder) {
  state.pages = state.pages.map((page) => page.folder === folder ? { ...page, folder: "General" } : page);
  state.folders = state.folders.filter((item) => item !== folder);
  if (activeFolder === folder) activeFolder = NO_FOLDER_FILTER;
  await persist();
  renderFolders();
}

async function exportBackup() {
  const blob = new Blob([JSON.stringify(state, null, 2)], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = `pageport-backup-${new Date().toISOString().slice(0, 10)}.json`;
  anchor.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  showToast("Backup exported");
}

async function importBackup(event) {
  const [file] = event.target.files || [];
  if (!file) return;
  try {
    const payload = JSON.parse(await file.text());
    if (!payload || !Array.isArray(payload.pages) || !Array.isArray(payload.folders)) throw new Error("Backup format is invalid.");
    const imported = normalizeState(payload);
    const merged = new Map(state.pages.map((page) => [page.url, page]));
    imported.pages.forEach((page) => merged.set(page.url, { ...merged.get(page.url), ...page }));
    const importedViewMode = payload.viewMode === "list" || payload.viewMode === "grouped"
      ? payload.viewMode
      : state.viewMode;
    state = normalizeState({
      pages: [...merged.values()],
      folders: [...state.folders, ...imported.folders],
      collapsedOrigins: [...new Set([...state.collapsedOrigins, ...imported.collapsedOrigins])],
      viewMode: importedViewMode,
      retention: payload.retention && typeof payload.retention === "object" ? imported.retention : state.retention,
    });
    await persist();
    showToast("Backup imported");
  } catch (error) {
    showToast(`Import failed: ${error.message}`);
  } finally {
    event.target.value = "";
  }
}

async function applyRetentionPoliciesIfNeeded() {
  const nextState = applyRetentionPolicies(state);
  if (nextState === state) return;
  const changes = getRetentionChanges(state, nextState);

  try {
    await writeState(nextState);
  } catch (error) {
    console.error("Couldn't apply page retention:", error);
    showToast("Page retention could not be applied; try again later");
    return;
  }

  state = nextState;
  render();
  showToast(getRetentionChangeMessage(changes));
}

function getRetentionChanges(previousState, nextState) {
  const previouslyArchivedIds = new Set(previousState.pages.filter((page) => page.archivedAt !== null).map((page) => page.id));
  const archivedCount = nextState.pages.filter((page) => page.archivedAt !== null && !previouslyArchivedIds.has(page.id)).length;
  return { archivedCount, deletedCount: previousState.pages.length - nextState.pages.length };
}

function getRetentionChangeMessage({ archivedCount, deletedCount }) {
  const messages = [];
  if (archivedCount) messages.push(String(archivedCount) + " inactive " + (archivedCount === 1 ? "page was" : "pages were") + " moved to Archive");
  if (deletedCount) messages.push(String(deletedCount) + " expired archived " + (deletedCount === 1 ? "page was" : "pages were") + " permanently deleted");
  return messages.join("; ");
}

function renderRetentionSettings() {
  elements.archiveAfterDays.value = state.retention.archiveAfterDays;
  elements.deleteAfterDays.value = state.retention.deleteAfterDays ?? 30;
  elements.neverDeleteArchived.checked = state.retention.deleteAfterDays === null;
  elements.deleteAfterDays.disabled = elements.neverDeleteArchived.checked;
}

async function saveRetentionSettings() {
  if (!elements.archiveAfterDays.reportValidity()) return;
  if (!elements.neverDeleteArchived.checked && !elements.deleteAfterDays.reportValidity()) return;

  const retention = {
    archiveAfterDays: elements.archiveAfterDays.valueAsNumber,
    deleteAfterDays: elements.neverDeleteArchived.checked ? null : elements.deleteAfterDays.valueAsNumber,
  };
  const nextState = applyRetentionPolicies({ ...state, retention });
  const changes = getRetentionChanges(state, nextState);

  try {
    await writeState(nextState);
  } catch (error) {
    console.error("Couldn't save page retention settings:", error);
    showToast("Retention settings could not be saved");
    renderRetentionSettings();
    return;
  }

  state = nextState;
  render();
  const message = getRetentionChangeMessage(changes);
  showToast(message ? "Retention settings saved; " + message : "Retention settings saved");
}

async function persist() {
  await writeState(state);
  render();
}

function formatPath(value) {
  const url = new URL(value);
  return `${url.pathname}${url.search}${url.hash}` || "/";
}

function showToast(message) {
  window.clearTimeout(toastTimeout);
  elements.toast.textContent = message;
  elements.toast.classList.add("visible");
  toastTimeout = window.setTimeout(() => elements.toast.classList.remove("visible"), 2400);
}

function isEditable(element) {
  return element instanceof HTMLElement && (element.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(element.tagName));
}

function getLaunchWindowId() {
  const value = new URLSearchParams(window.location.search).get("sourceWindowId");
  if (value === null || value.trim() === "") return null;
  const windowId = Number(value);
  return Number.isSafeInteger(windowId) && windowId >= 0 ? windowId : null;
}
