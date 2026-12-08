import test from "node:test";
import assert from "node:assert/strict";

function createEvent() {
  const listeners = [];
  return { listeners, addListener(listener) { listeners.push(listener); } };
}

test("saves all web tabs in one unique folder, reuses saved pages, and skips browser pages", async () => {
  const message = createEvent();
  const tabs = [
    { id: 1, windowId: 12, url: "https://one.example/path", title: "One" },
    { id: 2, windowId: 12, url: "https://one.example/path", title: "One duplicate tab" },
    { id: 3, windowId: 12, url: "https://two.example/", title: "Two" },
    { id: 4, windowId: 12, url: "chrome://settings/", title: "Settings" },
  ];
  const archivedPage = {
    id: "existing", url: "https://one.example/path", title: "One old", hostname: "one.example",
    origin: "https://one.example", folder: "General", pinned: false,
    createdAt: 1, updatedAt: 1, lastUsedAt: 1, archivedAt: 2,
  };
  let storedState = { pages: [archivedPage], folders: ["General", "This Window"], collapsedOrigins: [], viewMode: "grouped" };
  let writes = 0;

  globalThis.chrome = {
    runtime: { onInstalled: createEvent(), onMessage: message, getURL: (path) => `chrome-extension://pageport/${path}`, sendMessage: async () => {} },
    contextMenus: { onClicked: createEvent(), removeAll(callback) { callback(); }, create() {} },
    commands: { onCommand: createEvent() },
    windows: { onRemoved: createEvent(), async getLastFocused() { return { id: 12, type: "normal" }; }, async get() { return { type: "normal" }; } },
    tabs: { async query({ windowId }) { assert.equal(windowId, 12); return tabs; } },
    sidePanel: { async setPanelBehavior() {}, async open() {}, async close() {} },
    storage: { local: {
      async get(key) { return { [key]: storedState }; },
      async set(value) { storedState = value["pageport-state"]; writes += 1; },
    } },
  };

  await import(`../src/background.js?window-save=${Date.now()}`);
  const response = await new Promise((resolve) => {
    const keepOpen = message.listeners[0]({ type: "SAVE_WINDOW_TABS", windowId: 12 }, {}, resolve);
    assert.equal(keepOpen, true);
  });

  assert.deepEqual(response, {
    folder: "This Window 2", savedCount: 2, addedCount: 1, alreadySavedCount: 1, skippedCount: 1,
  });
  assert.equal(writes, 1, "the batch is persisted in one storage write");
  assert.deepEqual(storedState.folders, ["General", "This Window", "This Window 2"]);
  assert.equal(storedState.pages.length, 2, "existing URLs are reused instead of duplicated");
  assert.equal(storedState.pages.find((page) => page.id === "existing").folder, "This Window 2");
  assert.equal(storedState.pages.find((page) => page.id === "existing").archivedAt, null);
  assert.equal(storedState.pages.find((page) => page.url === "https://two.example/").folder, "This Window 2");
});

test("reports when the target window has no saveable web pages", async () => {
  const message = createEvent();
  globalThis.chrome = {
    runtime: { onInstalled: createEvent(), onMessage: message, getURL: (path) => `chrome-extension://pageport/${path}`, sendMessage: async () => {} },
    contextMenus: { onClicked: createEvent(), removeAll(callback) { callback(); }, create() {} },
    commands: { onCommand: createEvent() },
    windows: { onRemoved: createEvent() },
    tabs: { async query() { return [{ id: 1, url: "chrome://history/" }]; } },
    sidePanel: { async setPanelBehavior() {} },
    storage: { local: { async get() { return {}; }, async set() {} } },
  };
  await import(`../src/background.js?window-save-empty=${Date.now()}`);
  const response = await new Promise((resolve) => message.listeners[0]({ type: "SAVE_WINDOW_TABS", windowId: 12 }, {}, resolve));
  assert.equal(response.error, "There are no saveable web pages in this window.");
});
