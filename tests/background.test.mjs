import test from "node:test";
import assert from "node:assert/strict";

function createEvent() {
  const listeners = [];
  const registrations = [];
  return {
    listeners,
    registrations,
    addListener(listener, filters) {
      listeners.push(listener);
      registrations.push({ listener, filters });
    },
  };
}

test("routes normal browser actions to the side panel and isolates Pageport windows per PWA window", async () => {
  let storedState;
  let storageWrites = 0;
  const runtimeMessages = [];
  const normalTab = { id: 1, windowId: 10, url: "https://example.com/docs", title: "Example docs" };
  const appOneTab = { id: 2, windowId: 20, url: "https://app-one.example.com/home", title: "App One" };
  const appTwoTab = { id: 3, windowId: 30, url: "https://app-two.example.com/home", title: "App Two" };
  const tabsByWindow = new Map([[10, [normalTab]], [20, [appOneTab]], [30, [appTwoTab]]]);
  const windowTypes = new Map([[10, "normal"], [20, "app"], [30, "app"]]);
  const popupTabs = [];
  const createdWindows = [];
  const focusedWindows = [];
  const removedWindows = [];
  const updatedTabs = [];
  const createdTabs = [];
  let nextTabId = 400;
  const openedPanels = [];
  const closedPanels = [];
  const apiCalls = [];
  const createdMenus = [];
  let panelBehavior;
  let lastFocusedWindow = { id: 20, type: "app" };
  const installed = createEvent();
  const contextMenuClicked = createEvent();
  const command = createEvent();
  const windowRemoved = createEvent();
  const message = createEvent();

  globalThis.chrome = {
    runtime: {
      onInstalled: installed,
      onMessage: message,
      getURL(path) { return `chrome-extension://pageport/${path}`; },
      sendMessage(payload) {
        runtimeMessages.push(payload);
        return Promise.resolve();
      },
    },
    contextMenus: {
      onClicked: contextMenuClicked,
      removeAll(callback) { callback(); },
      create(options) { createdMenus.push(options); },
    },
    commands: { onCommand: command },
    windows: {
      onRemoved: windowRemoved,
      async get(id) {
        apiCalls.push(["windows.get", id]);
        return { id, type: windowTypes.get(id) ?? "normal" };
      },
      async getLastFocused(options) {
        assert.deepEqual(options, { windowTypes: ["app", "normal"] });
        return lastFocusedWindow;
      },
      async create(options) {
        createdWindows.push(options);
        const windowId = 100 + createdWindows.length;
        windowTypes.set(windowId, "popup");
        popupTabs.push({ id: 200 + createdWindows.length, windowId, url: options.url });
        return { id: windowId };
      },
      async update(id, options) { focusedWindows.push({ id, ...options }); },
      async remove(id) {
        removedWindows.push(id);
        const index = popupTabs.findIndex((tab) => tab.windowId === id);
        if (index !== -1) popupTabs.splice(index, 1);
      },
    },
    tabs: {
      async query(options = {}) {
        if (options.url) return popupTabs;
        if (Number.isInteger(options.windowId)) {
          return (tabsByWindow.get(options.windowId) ?? []).filter((tab) => !options.active || tab.active !== false);
        }
        return [normalTab];
      },
      async update(id, options) {
        const tab = [...tabsByWindow.values()].flat().find((item) => item.id === id);
        const popupTab = popupTabs.find((item) => item.id === id);
        const target = tab ?? popupTab;
        if (target) Object.assign(target, options);
        updatedTabs.push({ id, ...options });
        return target;
      },

      async create(options) {
        const siblings = tabsByWindow.get(options.windowId) ?? [];
        siblings.forEach((tab) => { tab.active = false; });
        const tab = { id: nextTabId++, windowId: options.windowId, url: options.url, active: options.active !== false };
        siblings.push(tab);
        tabsByWindow.set(options.windowId, siblings);
        createdTabs.push({ ...options, id: tab.id });
        return tab;
      },
    },
    sidePanel: {
      async setPanelBehavior(options) { panelBehavior = options; },
      open(options) {
        apiCalls.push(["sidePanel.open", options]);
        openedPanels.push(options);
        if (windowTypes.get(options.windowId) === "app") {
          return Promise.reject(new Error("Side panels are not supported in app windows"));
        }
        return Promise.resolve();
      },
      async close(options) { closedPanels.push(options); },
    },
    storage: {
      local: {
        async get(key) { return { [key]: storedState }; },
        async set(values) {
          storageWrites += 1;
          storedState = values["pageport-state"];
        },
      },
    },
  };

  await import("../src/background.js");
  installed.listeners[0]();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(panelBehavior, { openPanelOnActionClick: true });
  assert.deepEqual(createdMenus.map((item) => item.id), [
    "pageport-open-pageport",
    "pageport-close-pageport",
    "pageport-save-page",
  ]);
  assert.deepEqual(windowRemoved.registrations[0].filters, { windowTypes: ["app"] });

  await contextMenuClicked.listeners[0]({ menuItemId: "pageport-open-pageport" }, normalTab);
  assert.deepEqual(openedPanels[0], { windowId: normalTab.windowId });
  assert.deepEqual(apiCalls.slice(0, 2).map(([name]) => name), ["sidePanel.open", "windows.get"], "sidePanel.open runs before the first await");
  assert.equal(createdWindows.length, 0, "normal browser windows do not create popup windows");
  await contextMenuClicked.listeners[0]({ menuItemId: "pageport-close-pageport" }, normalTab);
  assert.deepEqual(closedPanels, [{ windowId: normalTab.windowId }], "closing from a browser page closes only that window's side panel");

  await command.listeners[0]("open-pageport", normalTab);
  assert.deepEqual(openedPanels[1], { windowId: normalTab.windowId }, "the keyboard command uses the tab supplied by Chrome");
  assert.equal(createdWindows.length, 0);

  await command.listeners[0]("open-pageport");
  assert.equal(createdWindows.length, 1, "a shortcut without a tab uses the last-focused window only when it is a PWA");
  assert.equal(new URL(createdWindows[0].url).searchParams.get("sourceWindowId"), "20");

  lastFocusedWindow = { id: 10, type: "normal" };
  const originalWarn = console.warn;
  let normalWindowWarnings = 0;
  console.warn = () => { normalWindowWarnings += 1; };
  await command.listeners[0]("open-pageport");
  console.warn = originalWarn;
  assert.equal(normalWindowWarnings, 1, "without tab context, a normal window is not guessed as the shortcut source");
  assert.equal(createdWindows.length, 1);

  await command.listeners[0]("open-pageport", appOneTab);
  assert.equal(createdWindows.length, 1, "the shortcut with the original tab reuses its app window popup");
  assert.equal(createdWindows[0].type, "popup");
  assert.equal(new URL(createdWindows[0].url).searchParams.get("sourceWindowId"), "20");

  await contextMenuClicked.listeners[0]({ menuItemId: "pageport-open-pageport" }, appTwoTab);
  assert.equal(createdWindows.length, 2, "a different PWA window gets its own Pageport window");
  assert.equal(new URL(createdWindows[0].url).searchParams.get("sourceWindowId"), "20");
  assert.equal(new URL(createdWindows[1].url).searchParams.get("sourceWindowId"), "30");

  await command.listeners[0]("open-pageport", appOneTab);
  assert.equal(createdWindows.length, 2, "reopening from the first PWA reuses only its associated Pageport window");
  assert.deepEqual(focusedWindows, [
    { id: popupTabs[0].windowId, focused: true },
    { id: popupTabs[0].windowId, focused: true },
  ]);
  assert.equal(updatedTabs[0].id, popupTabs[0].id);
  assert.equal(new URL(popupTabs[0].url).searchParams.get("sourceWindowId"), "20");
  assert.equal(new URL(popupTabs[1].url).searchParams.get("sourceWindowId"), "30");

  const firstAppPopupWindowId = popupTabs[0].windowId;
  await contextMenuClicked.listeners[0]({ menuItemId: "pageport-close-pageport" }, appOneTab);
  assert.deepEqual(removedWindows, [firstAppPopupWindowId], "closing from one PWA removes only its associated Pageport popup");
  assert.equal(popupTabs.some((tab) => new URL(tab.url).searchParams.get("sourceWindowId") === "30"), true);
  await contextMenuClicked.listeners[0]({ menuItemId: "pageport-open-pageport" }, appOneTab);
  assert.equal(createdWindows.length, 3, "opening again creates a new popup after its own popup was closed");
  const replacementAppPopup = popupTabs.find((tab) => new URL(tab.url).searchParams.get("sourceWindowId") === "20");
  assert.ok(replacementAppPopup);

  async function sendMessage(payload) {
    return new Promise((resolve) => {
      const keepChannelOpen = message.listeners[0](payload, {}, resolve);
      assert.equal(keepChannelOpen, true);
    });
  }

  const appOnePage = await sendMessage({ type: "GET_ACTIVE_PAGE", windowId: 20 });
  const appTwoPage = await sendMessage({ type: "GET_ACTIVE_PAGE", windowId: 30 });
  assert.equal(appOnePage.page.url, appOneTab.url);
  assert.equal(appTwoPage.page.url, appTwoTab.url);

  lastFocusedWindow = { id: 30, type: "app" };
  await command.listeners[0]("save-current-page");
  assert.ok(storedState.pages.some((page) => page.url === appTwoTab.url), "a shortcut without tab context saves from the last-focused PWA");

  const appOneSaved = await sendMessage({ type: "SAVE_ACTIVE_PAGE", windowId: 20 });
  const appTwoSaved = await sendMessage({ type: "SAVE_ACTIVE_PAGE", windowId: 30 });
  assert.equal(appOneSaved.page.url, appOneTab.url);
  assert.equal(appTwoSaved.page.url, appTwoTab.url);
  assert.equal(storedState.pages.length, 2);

  const appOneNavigation = await sendMessage({ type: "OPEN_SAVED_PAGE", windowId: 20, url: "https://saved.example.com/one" });
  const appTwoNavigation = await sendMessage({ type: "OPEN_SAVED_PAGE", windowId: 30, url: "https://saved.example.com/two" });
  assert.equal(appOneNavigation.tabId, appOneTab.id);
  assert.equal(appTwoNavigation.tabId, appTwoTab.id);
  assert.equal(appOneTab.url, "https://saved.example.com/one");
  assert.equal(appTwoTab.url, "https://saved.example.com/two");
  assert.deepEqual(focusedWindows.slice(2), [
    { id: 20, focused: true },
    { id: 30, focused: true },
  ]);

  const appOneNewTab = await sendMessage({ type: "OPEN_SAVED_PAGE_NEW_TAB", windowId: 20, url: "https://saved.example.com/new-tab" });
  assert.equal(appOneNewTab.tabId, createdTabs[0].id);
  assert.deepEqual(createdTabs[0], {
    url: "https://saved.example.com/new-tab",
    windowId: 20,
    active: true,
    id: appOneNewTab.tabId,
  });
  assert.equal(appOneNewTab.windowId, 20);
  assert.deepEqual(focusedWindows[4], { id: 20, focused: true });

  const rejectedNewTab = await sendMessage({ type: "OPEN_SAVED_PAGE_NEW_TAB", windowId: 20, url: "javascript:alert(1)" });
  assert.ok(rejectedNewTab.error);
  assert.equal(createdTabs.length, 1, "invalid URLs never create tabs");
  const rejectedNavigation = await sendMessage({ type: "OPEN_SAVED_PAGE", windowId: 20, url: "javascript:alert(1)" });
  assert.ok(rejectedNavigation.error);

  const missingWindow = await sendMessage({ type: "GET_ACTIVE_PAGE", windowId: 999 });
  assert.equal(missingWindow.page, null);
  assert.ok(missingWindow.error);

  windowRemoved.listeners[0](20);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(removedWindows, [firstAppPopupWindowId, replacementAppPopup.windowId], "closing a PWA closes only its currently associated Pageport popup");

  const secondAppPopup = popupTabs.find((tab) => new URL(tab.url).searchParams.get("sourceWindowId") === "30");
  secondAppPopup.windowId = normalTab.windowId;
  windowRemoved.listeners[0](30);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(removedWindows, [firstAppPopupWindowId, replacementAppPopup.windowId], "a moved Pageport tab must not cause its containing browser window to close");

  const normalSaved = await sendMessage({ type: "SAVE_ACTIVE_PAGE" });
  assert.equal(normalSaved.page.url, normalTab.url);
  assert.equal(normalSaved.page.lastUsedAt, normalSaved.page.updatedAt);
  assert.equal(normalSaved.page.archivedAt, null);
  assert.equal(storedState.pages.length, 3);

  const unsavedTab = { id: 4, windowId: 10, url: "https://unsaved.example.com/article", title: "Unsaved article", active: false };
  tabsByWindow.get(10).push(unsavedTab);
  const savedWindowTab = await sendMessage({ type: "SAVE_TAB", tabId: unsavedTab.id, windowId: 10 });
  assert.equal(savedWindowTab.page.url, unsavedTab.url);
  assert.equal(savedWindowTab.page.title, unsavedTab.title);
  assert.equal(savedWindowTab.alreadySaved, false, "a non-active tab can be saved directly");
  assert.equal(storedState.pages.length, 4);

  const duplicateWindowTab = await sendMessage({ type: "SAVE_TAB", tabId: unsavedTab.id, windowId: 10 });
  assert.equal(duplicateWindowTab.alreadySaved, true, "saving an already-saved tab does not create a duplicate");
  assert.equal(storedState.pages.length, 4);

  const tabFromAnotherWindow = await sendMessage({ type: "SAVE_TAB", tabId: unsavedTab.id, windowId: 30 });
  assert.equal(tabFromAnotherWindow.error, "This tab is no longer open in this window.");

  const browserTab = { id: 5, windowId: 10, url: "chrome://settings", title: "Settings", active: false };
  tabsByWindow.get(10).push(browserTab);
  const rejectedBrowserTab = await sendMessage({ type: "SAVE_TAB", tabId: browserTab.id, windowId: 10 });
  assert.equal(rejectedBrowserTab.error, "Only web pages can be saved.");

  storedState.folders = [...storedState.folders, "Research"];
  storedState.pages = storedState.pages.map((page) => page.url === normalTab.url
    ? { ...page, archivedAt: Date.now() - 1000, folder: "Research", pinned: true }
    : page);
  normalTab.title = "Example docs updated";
  const existingPage = structuredClone(storedState.pages.find((page) => page.url === normalTab.url));
  const writesBeforeRestore = storageWrites;
  const restoredSave = await sendMessage({ type: "SAVE_ACTIVE_PAGE" });
  assert.equal(storedState.pages.length, 4, "saving an existing URL does not duplicate it");
  assert.equal(restoredSave.alreadySaved, true);
  assert.equal(restoredSave.restored, true);
  assert.equal(restoredSave.page.id, existingPage.id, "restoring keeps the existing record identity");
  assert.equal(restoredSave.page.archivedAt, null, "saving an archived page restores it to the active library");
  assert.ok(restoredSave.page.lastUsedAt >= existingPage.lastUsedAt);
  assert.equal(restoredSave.page.updatedAt, restoredSave.page.lastUsedAt);
  assert.equal(restoredSave.page.folder, "Research", "restoring preserves the existing folder");
  assert.equal(restoredSave.page.pinned, true, "restoring preserves the pinned state");
  assert.equal(storageWrites, writesBeforeRestore + 1, "restoring an archived page persists the status change");

  const stateBeforeDuplicateSave = structuredClone(storedState);
  const writesBeforeDuplicateSave = storageWrites;
  const duplicateSave = await sendMessage({ type: "SAVE_ACTIVE_PAGE" });
  assert.deepEqual(duplicateSave.page, stateBeforeDuplicateSave.pages.find((page) => page.url === normalTab.url));
  assert.deepEqual(storedState, stateBeforeDuplicateSave, "saving an already-active page leaves its metadata untouched");
  assert.equal(storageWrites, writesBeforeDuplicateSave, "saving an already-active page does not write storage");

  const originalNormalUrl = normalTab.url;
  normalTab.url = "https://github.com/dyung26";
  const githubProfileSave = await sendMessage({ type: "SAVE_ACTIVE_PAGE" });
  assert.equal(githubProfileSave.alreadySaved, false);
  const githubPageCount = storedState.pages.length;
  const writesBeforeGitHubCaseVariant = storageWrites;

  normalTab.url = "https://github.com/DYung26";
  const githubCaseVariantSave = await sendMessage({ type: "SAVE_ACTIVE_PAGE" });
  assert.equal(githubCaseVariantSave.alreadySaved, true);
  assert.equal(githubCaseVariantSave.page.url, "https://github.com/dyung26");
  assert.equal(storedState.pages.length, githubPageCount, "case variants of a GitHub profile do not create duplicates");
  assert.equal(storageWrites, writesBeforeGitHubCaseVariant, "case-variant duplicate saves do not write storage");

  const archivedGitHubPage = storedState.pages.find((page) => page.url === "https://github.com/dyung26");
  archivedGitHubPage.archivedAt = Date.now() - 1000;
  archivedGitHubPage.folder = "Research";
  archivedGitHubPage.pinned = true;
  const writesBeforeGitHubRestore = storageWrites;
  const restoredGitHubCaseVariant = await sendMessage({ type: "SAVE_ACTIVE_PAGE" });
  assert.equal(restoredGitHubCaseVariant.restored, true);
  assert.equal(restoredGitHubCaseVariant.page.id, archivedGitHubPage.id);
  assert.equal(restoredGitHubCaseVariant.page.archivedAt, null);
  assert.equal(restoredGitHubCaseVariant.page.folder, "Research");
  assert.equal(restoredGitHubCaseVariant.page.pinned, true);
  assert.equal(storedState.pages.length, githubPageCount);
  assert.equal(storageWrites, writesBeforeGitHubRestore + 1);
  normalTab.url = originalNormalUrl;
  normalTab.url = "chrome://settings";
  const rejectedSave = await sendMessage({ type: "SAVE_ACTIVE_PAGE" });
  assert.equal(rejectedSave.error, "Only web pages can be saved.");
  normalTab.url = originalNormalUrl;

  normalTab.url = "https://example.com/shortcut-save";
  await command.listeners[0]("save-current-page", normalTab);
  const shortcutSaved = storedState.pages.find((page) => page.url === normalTab.url);
  assert.ok(shortcutSaved);
  assert.deepEqual(runtimeMessages.at(-1), { type: "PAGE_SAVE_RESULT", alreadySaved: false });
  const archivedShortcutSave = storedState.pages.find((page) => page.url === normalTab.url);
  archivedShortcutSave.archivedAt = Date.now() - 1000;
  normalTab.title = "Renamed after first save";
  await command.listeners[0]("save-current-page", normalTab);
  const restoredShortcutSave = storedState.pages.find((page) => page.url === normalTab.url);
  assert.equal(restoredShortcutSave.title, shortcutSaved.title);
  assert.equal(restoredShortcutSave.archivedAt, null, "the keyboard shortcut restores an archived page");
  assert.deepEqual(runtimeMessages.at(-1), { type: "PAGE_SAVE_RESULT", alreadySaved: true, restored: true });

  await contextMenuClicked.listeners[0]({ linkUrl: "https://docs.example.org/help", linkText: "Help centre" }, normalTab);
  const contextMenuSaved = storedState.pages.find((page) => page.url === "https://docs.example.org/help");
  assert.ok(contextMenuSaved && contextMenuSaved.title === "Help centre" && contextMenuSaved.origin === "https://docs.example.org");
  assert.deepEqual(runtimeMessages.at(-1), { type: "PAGE_SAVE_RESULT", alreadySaved: false });
  await contextMenuClicked.listeners[0]({ linkUrl: "https://docs.example.org/help", linkText: "Different link title" }, normalTab);
  assert.equal(storedState.pages.find((page) => page.url === contextMenuSaved.url).title, "Help centre");
  assert.deepEqual(runtimeMessages.at(-1), { type: "PAGE_SAVE_RESULT", alreadySaved: true });

  const originalStorageGet = chrome.storage.local.get;
  const originalConsoleError = console.error;
  const loggedErrors = [];
  chrome.storage.local.get = async () => {
    throw new Error("Storage unavailable");
  };
  console.error = (...args) => loggedErrors.push(args);
  await contextMenuClicked.listeners[0]({ linkUrl: "https://failure.example.com/context" }, normalTab);
  await command.listeners[0]("save-current-page", normalTab);
  console.error = originalConsoleError;
  chrome.storage.local.get = originalStorageGet;

  assert.equal(loggedErrors.length, 2, "failed context-menu and shortcut saves are reported instead of becoming unhandled rejections");
});
