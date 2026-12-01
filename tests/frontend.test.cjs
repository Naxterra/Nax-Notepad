// Frontend regression tests. They transpile the real TypeScript modules and run them with real
// CodeMirror state; the Tauri backend, dialogs and DOM-heavy modules are replaced by mocks.
// Run: node tests/frontend.test.cjs
const fs = require("node:fs");
const path = require("node:path");
const assert = require("node:assert/strict");

const repo = path.resolve(__dirname, "..");
const ts = require(path.join(repo, "node_modules/typescript"));
const { EditorState, EditorSelection } = require("@codemirror/state");
const { SearchQuery } = require("@codemirror/search");

global.window = { setTimeout: () => 1, clearTimeout: () => {} };
global.requestAnimationFrame = () => 1;

const backend = { sessionLoadHex: async () => null, sessionDropHex: async () => {} };
const clipboard = { readText: async () => "", writeClipboard: async () => {} };
const settings = {
  pagedWindowLines: 3000,
  trimTrailingOnSave: false,
  ensureFinalNewline: false,
  lineNumbers: true,
  autoReloadExternal: true,
  keymapPreset: "nax",
  keyOverrides: {},
  macros: [],
  recentFiles: [],
  tabSize: 4,
  insertSpaces: true,
  detectIndent: true,
  syncScroll: false,
  showWhitespace: false,
  showEol: false,
};
const toasts = [];
const dialogs = { toast: (msg) => toasts.push(msg), confirm3: async () => "cancel", message: async () => {}, pickList: async () => null, prompt: async () => null };
// Native message boxes shown through the Tauri dialog plugin.
const messages = [];
const tauriDialog = { message: async (text) => messages.push(text), save: async () => null, open: async () => null };

const cache = {};
function load(name) {
  if (cache[name]) return cache[name];
  const source = fs.readFileSync(path.join(repo, "src", name + ".ts"), "utf8");
  const compiled = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText;
  const exports = {};
  cache[name] = exports;
  const dir = path.posix.dirname(name);
  const localRequire = (id) => {
    if (id.startsWith(".")) id = path.posix.normalize(path.posix.join(dir, id));
    switch (id) {
      case "backend": {
        const real = load("backend-consts");
        return { ...real, backend };
      }
      case "settings":
        return { settings, updateSettings: () => {} };
      case "i18n":
        return { t: (s, vars) => (vars ? s.replace(/\{(\w+)\}/g, (_, k) => String(vars[k])) : s) };
      case "ui/dialogs":
        return dialogs;
      case "clipboard":
        return clipboard;
      case "livepreview":
        return { livePreview: () => ["live-preview-ext"] };
      case "editor":
        return {
          systemChange: load("readonly").systemChange,
          compartments: {
            lineNumbers: { reconfigure: () => [] },
            readOnly: { reconfigure: () => [] },
            whitespace: { reconfigure: () => [] },
            language: { reconfigure: (ext) => ({ language: ext }) },
            livePreview: { reconfigure: (ext) => ({ livePreview: ext }) },
          },
          lineNumbersExt: () => [],
          createState: () => EditorState.create({ doc: "" }),
          languageByName: (n) => (n === "Markdown" ? { name: "Markdown" } : null),
          languageForFile: () => null,
          loadLanguage: async (d) => (d ? [d.name] : []),
        };
      case "readonly":
      case "paged":
      case "app":
      case "commands":
      case "replace":
      case "searchhl":
      case "keymap":
      case "macros":
      case "bookmarks":
      case "columnselect":
      case "compare":
      case "diff":
      case "indentdetect":
      case "nppimport":
      case "symbols":
      case "whitespace":
      case "encodings":
      case "hexbuffer":
      case "bytemap":
      case "signature":
      case "paths":
      case "ui/hexview":
        return load(id);
    }
    if (id === "@tauri-apps/plugin-dialog") return tauriDialog;
    if (id === "@tauri-apps/plugin-clipboard-manager") return clipboard;
    if (id.startsWith("@tauri") || !id.startsWith("@")) return {};
    return require(id);
  };
  new Function("require", "exports", compiled)(localRequire, exports);
  return exports;
}
// The error-prefix constants of backend.ts without its Tauri import.
cache["backend-consts"] = (() => {
  const src = fs.readFileSync(path.join(repo, "src/backend.ts"), "utf8");
  const out = {};
  for (const m of src.matchAll(/export const (E_[A-Z_]+) = "([^"]+)";/g)) out[m[1]] = m[2];
  out.errorText = (e) => (e instanceof Error ? e.message : String(e));
  return out;
})();

const tests = [];
const test = (name, fn) => tests.push([name, fn]);
const deferred = () => {
  let resolve;
  const promise = new Promise((r) => (resolve = r));
  return { promise, resolve };
};

const { PagedController } = load("paged");
const { App } = load("app");
const { readOnlyGuard, systemChange } = load("readonly");

function pagedHost(holder, active = true) {
  return {
    state: () => holder.state,
    dispatch: (spec) => {
      holder.state = holder.state.update(spec).state;
    },
    view: () => (active ? { focus() {} } : null),
    onWindowChanged() {},
    onBackendEdit() {},
    onWindowFlags() {},
    onError(e) {
      throw e;
    },
  };
}

function fakeApp(tab, view) {
  const app = Object.create(App.prototype);
  view.scrollDOM = view.scrollDOM ?? { scrollTop: 0 };
  view.dispatch ??= function (spec) { this.state = this.state.update(spec).state; };
  Object.assign(app, {
    active: tab,
    tabs: [tab],
    view,
    panes: [{ view, tab, host: null }],
    focused: 0,
    splitOn: false,
    closedTabs: [],
    keptMetas: [],
    emit() {},
    scheduleSessionSave() {},
    applyLanguage: async () => {},
  });
  return app;
}

function memoryTab(extra = {}) {
  return { id: "test", path: "test.txt", name: "test.txt", kind: "memory", dirty: true, encoding: "UTF-8", eol: "LF", revision: 1, savedRevision: 0, readOnly: false, ...extra };
}

// ---- findings 2 and 4: large-file edits are committed and never lost -------------------------

test("inactive paged tab commits pending edits", async () => {
  const writes = [];
  backend.pagedCommit = async (id, first, count, text) => {
    writes.push(text);
    return 1;
  };
  backend.pagedStoreEdits = async () => {};
  const holder = { state: EditorState.create({ doc: "edited while visible" }) };
  const c = new PagedController("test", 1, pagedHost(holder, false)); // the tab is not active
  c.count = 1;
  c.noteChange();
  await c.commit();
  assert.deepEqual(writes, ["edited while visible"]);
  assert.equal(c.dirtyWindow, false);
});

test("typing during a paged commit stays pending", async () => {
  const pending = deferred();
  const started = deferred();
  const holder = { state: EditorState.create({ doc: "first edit" }) };
  backend.pagedCommit = () => {
    started.resolve();
    return pending.promise;
  };
  backend.pagedStoreEdits = async () => {};
  const c = new PagedController("test", 1, pagedHost(holder));
  c.count = 1;
  c.noteChange();
  const op = c.commit();
  await started.promise;
  holder.state = EditorState.create({ doc: "second edit" });
  c.noteChange();
  pending.resolve(1);
  await op;
  assert.equal(c.dirtyWindow, true, "newer edits must stay pending");
});

test("typing during a page load is committed, not overwritten", async () => {
  const commits = [];
  let windowCalls = 0;
  const holder = { state: EditorState.create({ doc: "window" }) };
  const c = new PagedController("test", 10, pagedHost(holder));
  c.count = 1;
  backend.pagedCommit = async (id, first, count, text) => {
    commits.push(text);
    return 10;
  };
  backend.pagedStoreEdits = async () => {};
  backend.pagedWindow = async () => {
    windowCalls++;
    if (windowCalls === 1) {
      // The user types while the first window request is in flight.
      holder.state = holder.state.update({ changes: { from: 6, insert: " typed" } }).state;
      c.noteChange();
    }
    return { text: commits.length ? commits[commits.length - 1] : "window", firstLine: 0, count: 1, totalLines: 10, dirty: true, truncated: false, lossy: false };
  };
  await c.load(0);
  assert.deepEqual(commits, ["window typed"], "the typed text must reach the backend");
  assert.equal(holder.state.doc.toString(), "window typed");
  assert.equal(c.dirtyWindow, false);
});

// ---- finding 3: saving marks only the written revision as saved -------------------------------

test("typing during a save keeps the tab dirty and recoverable", async () => {
  const pending = deferred();
  const started = deferred();
  let saved;
  let dropped = false;
  backend.saveText = async (p, text) => {
    saved = text;
    started.resolve();
    return pending.promise;
  };
  backend.sessionDropBuffer = async () => {
    dropped = true;
  };
  const tab = memoryTab();
  const view = { state: EditorState.create({ doc: "first edit" }) };
  const app = fakeApp(tab, view);
  const op = app.save(tab);
  await started.promise;
  view.state = EditorState.create({ doc: "second edit" });
  app.noteUserEdit(tab);
  pending.resolve({ size: 10, mtime: 1, name: "test.txt", path: "test.txt" });
  assert.equal(await op, true);
  assert.equal(saved, "first edit");
  assert.equal(tab.dirty, true, "the newer text is not on disk");
  assert.equal(dropped, false, "the recovery copy must be kept");
});

test("a save without later edits marks the tab clean", async () => {
  backend.saveText = async () => ({ size: 3, mtime: 1, name: "test.txt", path: "test.txt" });
  let dropped = false;
  backend.sessionDropBuffer = async () => {
    dropped = true;
  };
  const tab = memoryTab();
  const app = fakeApp(tab, { state: EditorState.create({ doc: "abc" }) });
  assert.equal(await app.save(tab), true);
  assert.equal(tab.dirty, false);
  assert.equal(dropped, true);
});

test("saving tells the backend which file version it replaces so another program's changes are not overwritten", async () => {
  const expected = [];
  backend.saveText = async (p, text, enc, eol, lossy, expectedMtime) => {
    expected.push(expectedMtime);
    return { size: 3, mtime: 9000, name: "test.txt", path: p };
  };
  backend.sessionDropBuffer = async () => {};
  const tab = memoryTab({ mtime: 1234 });
  const app = fakeApp(tab, { state: EditorState.create({ doc: "abc" }) });
  assert.equal(await app.save(tab), true);
  // After "Keep mine" for a change on disk, the save may replace exactly that version.
  tab.externalAck = 5678;
  assert.equal(await app.save(tab), true);
  // Save As writes a file the user picked, so there is no version to compare with.
  assert.equal(await app.writeTab(tab, "other.txt", true), true);
  assert.deepEqual(expected, [1234, 5678, null]);
});

test("after the page reloads (language change), recovery writes still count as newer than the last save", () => {
  const { bufferGeneration, setBufferEpoch } = load("app");
  try {
    setBufferEpoch(1);
    const savedBeforeReload = bufferGeneration(20);
    setBufferEpoch(2);
    assert.ok(bufferGeneration(1) > savedBeforeReload, "the first edit after the reload must be stored");
  } finally {
    setBufferEpoch(0);
  }
});

test("a recovery write that finishes after the save cannot bring the old text back", async () => {
  const stores = [];
  const drops = [];
  backend.sessionStoreBuffer = async (id, text, generation) => stores.push(generation);
  backend.sessionDropBuffer = async (id, generation) => drops.push(generation);
  backend.sessionSave = async () => {};
  backend.saveText = async (p) => ({ size: 3, mtime: 1, name: "test.txt", path: p });
  const tab = memoryTab();
  const view = { state: EditorState.create({ doc: "abc" }) };
  const app = fakeApp(tab, view);
  await app.flushAll();
  assert.equal(await app.save(tab), true);
  // The backend ignores a store whose generation is not above the dropped one.
  assert.equal(drops.length, 1);
  assert.ok(stores[0] <= drops[0], "the store of the saved text must count as outdated");
  view.state = EditorState.create({ doc: "abcd" });
  app.noteUserEdit(tab);
  await app.flushAll();
  assert.ok(stores[1] > drops[0], "text typed after the save must be stored again");
});

test("unsaved changes to a large file on a missing drive are kept for the next start, not deleted", async () => {
  messages.length = 0;
  backend.sessionHasRecovery = async () => true;
  backend.sessionLoad = async () => ({ tabs: [{ id: "big", path: "E:/logs/big.log", kind: "paged", dirty: true }], active: null, next_untitled: 1 });
  backend.pathExists = async () => false;
  const app = fakeApp(memoryTab(), { state: EditorState.create({ doc: "" }) });
  app.tabs = [];
  assert.equal(await app.restoreSession(), false);
  assert.equal(messages.length, 1);
  assert.match(messages[0], /kept and tried again at the next start/);
  assert.match(messages[0], /big\.log/);
  // The entry stays in the session, so the backend does not delete its recovery log.
  let saved;
  backend.sessionSave = async (s) => {
    saved = s;
  };
  await app.saveSessionNow();
  assert.deepEqual(saved.tabs.map((x) => x.id), ["big"]);
  assert.ok(saved.tabs[0].keptSince > 0);
});

test("unsaved changes that could not be restored for 30 days are reported as lost", async () => {
  messages.length = 0;
  backend.sessionHasRecovery = async () => true;
  const longAgo = Date.now() - 31 * 24 * 3600 * 1000;
  backend.sessionLoad = async () => ({ tabs: [{ id: "big", path: "E:/logs/big.log", kind: "paged", dirty: true, keptSince: longAgo }], active: null, next_untitled: 1 });
  backend.pathExists = async () => false;
  const app = fakeApp(memoryTab(), { state: EditorState.create({ doc: "" }) });
  app.tabs = [];
  await app.restoreSession();
  assert.equal(messages.length, 1);
  assert.match(messages[0], /could not be restored, because the files were changed by another program or their recovery data is missing/);
  assert.deepEqual(app.keptMetas, []);
});

test("a tab with unsaved text whose restore fails is kept in the session instead of being dropped", async () => {
  messages.length = 0;
  backend.sessionHasRecovery = async () => true;
  backend.sessionLoad = async () => ({ tabs: [{ id: "locked", path: "C:/data/locked.txt", kind: "memory", dirty: true }], active: null, next_untitled: 1 });
  const app = fakeApp(memoryTab(), { state: EditorState.create({ doc: "" }) });
  app.tabs = [];
  app.restoreTab = async () => {
    throw new Error("access denied");
  };
  await app.restoreSession();
  assert.deepEqual(app.keptMetas.map((x) => x.id), ["locked"]);
  assert.match(messages[0], /locked\.txt/);
});

test("a tab whose recovery data is gone is reported as lost once and not kept", async () => {
  messages.length = 0;
  backend.sessionHasRecovery = async () => false;
  backend.sessionLoad = async () => ({ tabs: [{ id: "gone", path: "C:/data/gone.txt", kind: "memory", dirty: true }], active: null, next_untitled: 1 });
  const app = fakeApp(memoryTab(), { state: EditorState.create({ doc: "" }) });
  app.tabs = [];
  app.restoreTab = async () => {
    throw new Error("access denied");
  };
  await app.restoreSession();
  assert.deepEqual(app.keptMetas, []);
  assert.equal(messages.length, 1);
  assert.match(messages[0], /recovery data is missing/);
  assert.match(messages[0], /gone\.txt/);
});

test("closing before the last session is restored does not write a session that would delete its recovery data", async () => {
  let writes = 0;
  backend.sessionSave = async () => {
    writes++;
  };
  backend.sessionStoreBuffer = async () => {};
  const app = fakeApp(memoryTab(), { state: EditorState.create({ doc: "typed early" }) });
  app.holdSession();
  await app.saveSessionNow(true);
  await app.flushAll();
  assert.equal(writes, 0, "nothing may be written while the old session is not restored");
  backend.sessionLoad = async () => ({ tabs: [], active: null, next_untitled: 1 });
  await app.restoreSession();
  await app.saveSessionNow(true);
  assert.equal(writes, 1, "after the restore the session is written again");
});

test("a kept entry stays in the session while its file is being opened, so its recovery data is not deleted", async () => {
  const app = fakeApp(memoryTab({ path: "other.txt" }), { state: EditorState.create({ doc: "" }) });
  const kept = { id: "big", path: "E:/logs/big.log", kind: "paged", dirty: true, keptSince: Date.now() };
  app.keptMetas = [kept];
  let written;
  backend.sessionSave = async (s) => {
    written = s;
  };
  app.restoreTab = async () => {
    await app.saveSessionNow(); // a background session save while the slow restore runs
    return { ...memoryTab({ id: "big", path: "E:/logs/big.log" }) };
  };
  await app.openFiles(["E:/logs/big.log"], false);
  assert.ok(written.tabs.some((m) => m.id === "big"), "the kept entry must be in that session");
  assert.deepEqual(app.keptMetas, []);
});

test("a kept entry that is lost when its file is opened is reported and not put back", async () => {
  messages.length = 0;
  const app = fakeApp(memoryTab({ path: "other.txt" }), { state: EditorState.create({ doc: "" }) });
  const kept = { id: "big", path: "E:/logs/big.log", kind: "paged", dirty: true, keptSince: Date.now() - 31 * 24 * 3600 * 1000 };
  app.keptMetas = [kept];
  app.lostEdits = [];
  app.notRestored = [];
  backend.pathExists = async () => false;
  backend.sessionHasRecovery = async () => true;
  app.openOne = async () => {
    throw new Error("drive not connected");
  };
  await app.openFiles(["E:/logs/big.log"], false);
  assert.deepEqual(app.keptMetas, []);
  assert.ok(messages.some((m) => /could not be restored, because/.test(m) && /big\.log/.test(m)));
});

test("saving also tells the backend the file size it read, except after Keep mine and for Save As", async () => {
  const sizes = [];
  backend.saveText = async (p, text, enc, eol, lossy, expectedMtime, expectedSize) => {
    sizes.push(expectedSize);
    return { size: 3, mtime: 9000, name: "test.txt", path: p };
  };
  backend.sessionDropBuffer = async () => {};
  const tab = memoryTab({ mtime: 1234, size: 77 });
  const app = fakeApp(tab, { state: EditorState.create({ doc: "abc" }) });
  await app.save(tab);
  tab.externalAck = 5678;
  await app.save(tab);
  await app.writeTab(tab, "other.txt", true);
  assert.deepEqual(sizes, [77, null, null]);
});

test("a tab with unsaved changes whose stored text is missing is reported, not shown as clean", async () => {
  backend.sessionLoadBuffer = async () => null;
  backend.pathExists = async () => false;
  const app = fakeApp(memoryTab(), { state: EditorState.create({ doc: "" }) });
  app.lostEdits = [];
  await app.restoreTab({ id: "x", path: "C:/data/notes.txt", kind: "memory", dirty: true });
  assert.deepEqual(app.lostEdits, ["C:/data/notes.txt"]);
});

test("a kept entry whose restore fails does not open a second tab beside it", async () => {
  messages.length = 0;
  const app = fakeApp(memoryTab({ path: "other.txt" }), { state: EditorState.create({ doc: "" }) });
  const kept = { id: "big", path: "E:/logs/big.log", kind: "paged", dirty: true, keptSince: Date.now() };
  app.keptMetas = [kept];
  app.restoreTab = async () => {
    throw new Error("access denied");
  };
  app.openOne = async () => assert.fail("the file must not open beside its kept changes");
  assert.equal(await app.openFiles(["E:/logs/big.log"], false), null);
  assert.deepEqual(app.keptMetas, [kept]);
  assert.ok(messages.some((m) => /cannot be restored yet/.test(m)));
});

test("the same file dropped twice at once opens in one tab", async () => {
  const app = fakeApp(memoryTab({ path: "other.txt" }), { state: EditorState.create({ doc: "" }) });
  app.keptMetas = [];
  let opened = 0;
  app.openOne = async (p) => {
    opened++;
    await new Promise((r) => setTimeout(r, 5));
    const tab = memoryTab({ id: "n" + opened, path: p, name: "dropped.txt" });
    app.tabs.push(tab);
    return tab;
  };
  await Promise.all([app.openFiles(["C:/data/dropped.txt"], false), app.openFiles(["C:/data/dropped.txt"], false)]);
  assert.equal(opened, 1);
});

test("a kept entry that still cannot be restored when its file is opened stays only once", async () => {
  const app = fakeApp(memoryTab({ path: "other.txt" }), { state: EditorState.create({ doc: "" }) });
  const kept = { id: "big", path: "E:/logs/big.log", kind: "paged", dirty: true, keptSince: Date.now() };
  app.keptMetas = [kept];
  app.lostEdits = [];
  app.notRestored = [];
  backend.pathExists = async () => false;
  backend.sessionHasRecovery = async () => true;
  app.openOne = async () => {
    throw new Error("drive not connected");
  };
  await app.openFiles(["E:/logs/big.log"], false);
  assert.deepEqual(app.keptMetas.map((m) => m.id), ["big"]);
});

test("opening a file whose unsaved changes were kept restores those changes instead of a second tab", async () => {
  const app = fakeApp(memoryTab({ path: "other.txt" }), { state: EditorState.create({ doc: "" }) });
  const kept = { id: "big", path: "E:/logs/big.log", kind: "paged", dirty: true, keptSince: Date.now() };
  app.keptMetas = [kept];
  const restored = { ...memoryTab({ id: "big", path: "E:/logs/big.log" }) };
  const seen = [];
  app.restoreTab = async (meta) => {
    seen.push(meta.id);
    return restored;
  };
  app.openOne = async () => assert.fail("the kept changes must be used");
  const tab = await app.openFiles(["e:/LOGS/big.log"], false);
  assert.equal(tab, restored);
  assert.deepEqual(seen, ["big"]);
  assert.deepEqual(app.keptMetas, []);
});

test("text typed while a file is being reloaded stops the reload instead of being replaced", async () => {
  toasts.length = 0;
  const tab = { ...memoryTab({ dirty: true, revision: 3 }), state: EditorState.create({ doc: "typed" }) };
  const app = Object.create(App.prototype);
  Object.assign(app, { tabs: [tab], panes: [], splitOn: false, emit() {}, scheduleSessionSave() {} });
  backend.openPath = async (id, path) => {
    tab.revision++; // the user types while the file is read
    return { kind: "memory", path, name: "test.txt", text: "from disk", encoding: "UTF-8", eol: "LF", size: 9, lineCount: null, hadErrors: false, readOnly: false, readOnlyReason: null, mtime: 9, binary: false };
  };
  await app.reload(tab);
  assert.equal(tab.state.doc.toString(), "typed");
  assert.equal(tab.dirty, true);
  assert.ok(toasts.some((m) => /reload was stopped/.test(m)));
});

test("saving a large file with several hard links explains why it was not saved", async () => {
  messages.length = 0;
  backend.pagedSave = async () => {
    throw new Error("E_HARD_LINKS:C:/logs/big.log");
  };
  const tab = memoryTab({ kind: "paged", name: "big.log", paged: { commit: async () => {} } });
  const app = fakeApp(tab, { state: EditorState.create({ doc: "x" }) });
  assert.equal(await app.save(tab), false);
  assert.equal(tab.dirty, true);
  assert.equal(messages.length, 1);
  assert.match(messages[0], /hard links/);
});

test("overlapping saves of one tab run one after another", async () => {
  const order = [];
  const first = deferred();
  backend.saveText = async (p, text) => {
    order.push("start " + text);
    if (order.length === 1) await first.promise;
    order.push("end " + text);
    return { size: 1, mtime: 1, name: "test.txt", path: "test.txt" };
  };
  backend.sessionDropBuffer = async () => {};
  const tab = memoryTab();
  const view = { state: EditorState.create({ doc: "one" }) };
  const app = fakeApp(tab, view);
  const a = app.save(tab);
  await new Promise((r) => setTimeout(r, 0));
  view.state = EditorState.create({ doc: "two" });
  app.noteUserEdit(tab);
  const b = app.save(tab);
  await new Promise((r) => setTimeout(r, 0));
  first.resolve();
  await Promise.all([a, b]);
  assert.deepEqual(order, ["start one", "end one", "start two", "end two"]);
  assert.equal(tab.dirty, false);
});

// ---- finding 6: closing reports persistence failures -------------------------------------------

test("flushAll reports a failure to store unsaved text", async () => {
  backend.sessionStoreBuffer = async () => {
    throw new Error("disk full");
  };
  backend.sessionSave = async () => {};
  const tab = memoryTab();
  const app = fakeApp(tab, { state: EditorState.create({ doc: "only copy" }) });
  await assert.rejects(app.flushAll(), /disk full/);
});

test("flushAll reports a failure to write the session", async () => {
  backend.sessionStoreBuffer = async () => {};
  backend.sessionSave = async () => {
    throw new Error("access denied");
  };
  const tab = memoryTab();
  const app = fakeApp(tab, { state: EditorState.create({ doc: "x" }) });
  await assert.rejects(app.flushAll(), /access denied/);
});

// ---- finding 12: read-only mode -----------------------------------------------------------------

test("read-only blocks custom text transformations", async () => {
  const { buildCommands } = load("commands");
  const view = {
    state: EditorState.create({ doc: "do not change", selection: { anchor: 0, head: 13 }, extensions: [EditorState.readOnly.of(true)] }),
  };
  view.dispatch = (spec) => {
    view.state = view.state.update(spec).state;
  };
  const app = fakeApp({ readOnly: true }, view);
  const commands = buildCommands(app, {}, {});
  for (const id of ["edit.upper", "edit.sortAsc", "md.bold", "md.h1", "md.bullet", "edit.insertDate"]) commands.find((c) => c.id === id).run();
  assert.equal(view.state.doc.toString(), "do not change");
});

test("the central guard drops programmatic edits in read-only state but allows system changes", () => {
  let state = EditorState.create({ doc: "abc", extensions: [EditorState.readOnly.of(true), readOnlyGuard] });
  state = state.update({ changes: { from: 0, insert: "x" } }).state; // e.g. a checkbox widget
  assert.equal(state.doc.toString(), "abc");
  state = state.update({ changes: { from: 0, to: 3, insert: "reloaded" }, annotations: systemChange.of(true) }).state;
  assert.equal(state.doc.toString(), "reloaded");
});

// ---- finding 13: regex replacement keeps context ----------------------------------------------

test("regex replacement preserves lookbehind context", () => {
  const { replacementAt } = load("replace");
  const q = new SearchQuery({ search: "(?<=foo)bar", regexp: true, replace: "$&!" });
  const state = EditorState.create({ doc: "foobar" });
  const hit = q.getCursor(state).next().value;
  assert.equal(replacementAt(q, state.doc.toString(), hit.from, hit.to), "bar!");
});

test("replacement syntax: groups, names, literal dollars", () => {
  const { replacementAt } = load("replace");
  const doc = "user@host and x@y";
  const q = new SearchQuery({ search: "(?<name>\\w+)@(\\w+)", regexp: true, replace: "$2 <- $<name> ($&) $$ $9" });
  const state = EditorState.create({ doc });
  const hit = q.getCursor(state).next().value;
  assert.equal(replacementAt(q, doc, hit.from, hit.to), "host <- user (user@host) $ $9");
  const lit = new SearchQuery({ search: "a.b", regexp: false, replace: "$1" });
  assert.equal(replacementAt(lit, "a.b", 0, 3), "$1");
});

// ---- finding 14: stable "in selection only" scope -----------------------------------------------

test("the selection scope survives finding and replacing inside it", () => {
  const { searchScope, setSearchScope } = load("searchhl");
  let state = EditorState.create({ doc: "cat cat\ncat cat\ncat cat", extensions: [searchScope] });
  state = state.update({ effects: setSearchScope.of({ from: 8, to: 15 }) }).state;
  // Finding a match changes the selection; the scope does not move.
  state = state.update({ selection: EditorSelection.range(8, 11) }).state;
  assert.deepEqual(state.field(searchScope), { from: 8, to: 15 });
  // Replacing at the scope start keeps the replacement inside the scope.
  state = state.update({ changes: { from: 8, to: 11, insert: "doggo" } }).state;
  assert.deepEqual(state.field(searchScope), { from: 8, to: 17 });
  // Edits before the scope shift it.
  state = state.update({ changes: { from: 0, insert: ">>" } }).state;
  assert.deepEqual(state.field(searchScope), { from: 10, to: 19 });
  // Deleting the whole scope removes it instead of widening to the document.
  state = state.update({ changes: { from: 10, to: 19 } }).state;
  assert.equal(state.field(searchScope), null);
});

// ---- 0.4.0: Notepad++ workflow ----------------------------------------------------------------

test("both keyboard presets are free of conflicts", () => {
  const { buildCommands } = load("commands");
  const { effectiveKey, findConflicts } = load("keymap");
  const view = { state: EditorState.create({ doc: "" }) };
  const cmds = buildCommands(fakeApp(memoryTab(), view), {}, {});
  for (const preset of ["nax", "npp"]) {
    const conflicts = findConflicts(cmds.map((c) => ({ id: c.id, key: effectiveKey(c, preset, {}) })));
    assert.deepEqual([...conflicts.entries()], [], `conflicts in preset ${preset}`);
  }
  const byId = (id) => cmds.find((c) => c.id === id);
  assert.equal(effectiveKey(byId("edit.deleteLine"), "npp", {}), "Ctrl+Shift+L");
  assert.equal(effectiveKey(byId("edit.cutLine"), "npp", {}), "Ctrl+L");
  assert.equal(effectiveKey(byId("bookmark.toggle"), "npp", {}), "Ctrl+F2");
  assert.equal(effectiveKey(byId("edit.columnDown"), "nax", {}), "Alt+Shift+ArrowDown");
  // Overrides win, "" removes the key, native clipboard keys are fixed.
  assert.equal(effectiveKey(byId("file.save"), "nax", { "file.save": "F12" }), "F12");
  assert.equal(effectiveKey(byId("file.save"), "nax", { "file.save": "" }), undefined);
  assert.equal(effectiveKey(byId("edit.copy"), "npp", { "edit.copy": "F9" }), "Ctrl+C");
});

test("conflict detection ignores how a chord is written", () => {
  const { findConflicts, normalizeChord } = load("keymap");
  assert.equal(normalizeChord("Shift+Ctrl+k"), normalizeChord("Ctrl+Shift+K"));
  const c = findConflicts([
    { id: "a", key: "Shift+Ctrl+K" },
    { id: "b", key: "Ctrl+Shift+K" },
    { id: "c", key: "Ctrl+K" },
  ]);
  assert.deepEqual([...c.values()], [["a", "b"]]);
});

test("AltGr characters do not trigger Ctrl+Alt shortcuts", () => {
  const { matchesKey, parseChord, chordFromEvent } = load("keymap");
  const altGr = { key: "}", code: "Digit0", ctrlKey: true, altKey: true, shiftKey: false, getModifierState: (k) => k === "AltGraph" };
  assert.equal(matchesKey(parseChord("Ctrl+Alt+0"), altGr), false);
  const real = { ...altGr, key: "0", getModifierState: () => false };
  assert.equal(matchesKey(parseChord("Ctrl+Alt+0"), real), true);
  assert.equal(chordFromEvent({ key: "ArrowUp", code: "ArrowUp", ctrlKey: false, altKey: true, shiftKey: true }), "Alt+Shift+ArrowUp");
  assert.equal(chordFromEvent({ key: "k", code: "KeyK", ctrlKey: true, altKey: false, shiftKey: false }), "Ctrl+K");
  assert.equal(chordFromEvent({ key: "Control", code: "ControlLeft", ctrlKey: true, altKey: false, shiftKey: false }), null);
});

test("Alt+Shift+Arrow builds a column block that clamps short lines", () => {
  const { columnBlock, columnSelectSpec } = load("columnselect");
  let state = EditorState.create({ doc: "abcdef\nab\nabcdef", selection: { anchor: 1 }, extensions: [columnBlock, EditorState.allowMultipleSelections.of(true)] });
  for (const dir of ["down", "down", "right", "right"]) state = state.update(columnSelectSpec(state, dir)).state;
  const ranges = state.selection.ranges.map((r) => [r.anchor, r.head]);
  assert.deepEqual(ranges, [
    [1, 3],
    [8, 9],
    [11, 13],
  ]);
  assert.equal(state.selection.main.head, 13, "the head line is the main range");
  // Typing replaces the block on every line.
  state = state.update(state.replaceSelection("X")).state;
  assert.equal(state.doc.toString(), "aXdef\naX\naXdef");
  // Any other selection change ends the block.
  state = state.update({ selection: { anchor: 0 } }).state;
  assert.equal(state.field(columnBlock), null);
});

test("column block with only up/down gives one cursor per line", () => {
  const { columnBlock, columnSelectSpec } = load("columnselect");
  let state = EditorState.create({ doc: "one\ntwo\nthree", selection: { anchor: 13 }, extensions: [columnBlock, EditorState.allowMultipleSelections.of(true)] });
  state = state.update(columnSelectSpec(state, "up")).state;
  state = state.update(columnSelectSpec(state, "up")).state;
  assert.deepEqual(
    state.selection.ranges.map((r) => [r.from, r.to]),
    [
      [3, 3],
      [7, 7],
      [13, 13],
    ]
  );
});

test("bookmarks follow edits, toggle and wrap around", () => {
  const { bookmarkField, setBookmarks, toggleBookmarkAt, bookmarkLines, nextBookmark } = load("bookmarks");
  let state = EditorState.create({ doc: "a\nb\nc\nd\ne", extensions: [bookmarkField] });
  state = state.update({ effects: setBookmarks.of([2, 4, 99]) }).state;
  assert.deepEqual(bookmarkLines(state), [2, 4]);
  state = state.update({ changes: { from: 0, insert: "new line\n" } }).state;
  assert.deepEqual(bookmarkLines(state), [3, 5], "lines inserted above move the bookmarks");
  state = state.update({ effects: toggleBookmarkAt.of(state.doc.line(3).from + 1) }).state;
  assert.deepEqual(bookmarkLines(state), [5], "toggling anywhere on the line removes it");
  state = state.update({ effects: toggleBookmarkAt.of(0) }).state;
  assert.deepEqual(bookmarkLines(state), [1, 5]);
  assert.equal(nextBookmark(state, state.doc.line(5).from, 1), 0, "wraps to the first bookmark");
  assert.equal(nextBookmark(state, 0, -1), state.doc.line(5).from, "wraps to the last bookmark");
});

test("indentation detection", () => {
  const { detectIndent } = load("indentdetect");
  assert.deepEqual(detectIndent('{\n  "a": {\n    "b": 1,\n    "c": [\n      2\n    ]\n  }\n}\n'), { spaces: true, size: 2 });
  assert.deepEqual(detectIndent("def f():\n    if x:\n        return 1\n    return 2\n\nclass A:\n    pass\n"), { spaces: true, size: 4 });
  assert.deepEqual(detectIndent("func main() {\n\tif x {\n\t\treturn\n\t}\n\tfmt.Println()\n}\n"), { spaces: false, size: 0 });
  assert.equal(detectIndent("plain text\nwithout indentation\n"), null);
  // Block comment continuation lines (" * ") do not count as 1-space indentation.
  assert.deepEqual(detectIndent("/**\n * doc\n * more\n */\nfunction f() {\n    a();\n    if (b) {\n        c();\n    }\n}\n"), { spaces: true, size: 4 });
});

test("line diff finds the changed regions", () => {
  const { diffLines } = load("diff");
  assert.deepEqual(diffLines(["a", "b", "c"], ["a", "x", "c", "d"]), [
    { a0: 1, a1: 2, b0: 1, b1: 2 },
    { a0: 3, a1: 3, b0: 3, b1: 4 },
  ]);
  assert.deepEqual(diffLines(["same"], ["same"]), []);
  // Applying the hunks to A gives B, for many random cases.
  let seed = 7;
  const rnd = (n) => ((seed = (seed * 1103515245 + 12345) % 2147483648), seed % n);
  for (let round = 0; round < 200; round++) {
    const a = Array.from({ length: rnd(30) }, () => "l" + rnd(6));
    const b = a.filter(() => rnd(4) !== 0).flatMap((x) => (rnd(5) === 0 ? [x, "n" + rnd(6)] : [x]));
    const hunks = diffLines(a, b);
    const out = [];
    let i = 0;
    for (const h of hunks) {
      out.push(...a.slice(i, h.a0), ...b.slice(h.b0, h.b1));
      i = h.a1;
    }
    out.push(...a.slice(i));
    assert.deepEqual(out, b, `round ${round}`);
  }
});

test("macro recording classifies keys", () => {
  const { stepForKey, addStep } = load("macros");
  const ev = (key, code, mods = {}) => ({ key, code, ctrlKey: false, shiftKey: false, altKey: false, ...mods });
  const steps = [];
  for (const e of [ev("H", "KeyH", { shiftKey: true }), ev("i", "KeyI"), ev("Enter", "Enter"), ev("Shift", "ShiftLeft", { shiftKey: true })]) {
    const s = stepForKey(e);
    if (s) addStep(steps, s);
  }
  // AltGr+Q types "@" on German keyboards: text, not a shortcut.
  addStep(steps, stepForKey(ev("@", "KeyQ", { ctrlKey: true, altKey: true, getModifierState: (k) => k === "AltGraph" })));
  addStep(steps, stepForKey(ev("c", "KeyC", { ctrlKey: true })));
  addStep(steps, stepForKey(ev("ArrowLeft", "ArrowLeft", { ctrlKey: true, shiftKey: true })));
  assert.deepEqual(steps, [
    { type: "text", text: "Hi" },
    { type: "key", key: "Enter", code: "Enter" },
    { type: "text", text: "@" },
    { type: "cmd", id: "edit.copy" },
    { type: "key", key: "ArrowLeft", code: "ArrowLeft", ctrl: true, shift: true },
  ]);
});

test("Notepad++ import: settings, session and shortcuts", () => {
  const { parseConfig, parseSession, parseShortcuts } = load("nppimport");
  const config = `<?xml version="1.0"?><NotepadPlus><GUIConfigs>
    <GUIConfig name="TabSetting" replaceBySpace="yes" size="2" />
    <GUIConfig name="ScintillaPrimaryView" lineNumberMargin="show" currentLineHilitingShow="hide" Wrap="yes" whiteSpaceShow="show" eolShow="hide" />
    <GUIConfig name="NewDocDefaultSettings" format="2" encoding="4" lang="0" />
  </GUIConfigs></NotepadPlus>`;
  const s = Object.fromEntries(parseConfig(config).map((c) => [c.key, c.value]));
  assert.deepEqual(s, { tabSize: 2, insertSpaces: true, lineNumbers: true, highlightActiveLine: false, wordWrap: true, showWhitespace: true, showEol: false, defaultEol: "LF", defaultEncoding: "UTF-8" });

  const session = `<NotepadPlus><Session activeView="0">
    <mainView activeIndex="0">
      <File firstVisibleLine="10" filename="C:\\work\\a &amp; b.txt" />
      <File filename="new 1" backupFilePath="C:\\Users\\x\\AppData\\Roaming\\Notepad++\\backup\\new 1@2024" />
    </mainView>
    <subView activeIndex="0"><File filename="D:\\logs\\app.log" /></subView>
  </Session></NotepadPlus>`;
  const files = parseSession(session);
  assert.deepEqual(
    files.map((f) => [f.path, f.view, f.untitled, !!f.backup]),
    [
      ["C:\\work\\a & b.txt", 0, false, false],
      ["new 1", 0, true, true],
      ["D:\\logs\\app.log", 1, false, false],
    ]
  );

  const shortcuts = `<NotepadPlus>
    <InternalCommands>
      <Shortcut id="41006" Ctrl="no" Alt="no" Shift="no" Key="113" />
      <Shortcut id="43005" Ctrl="yes" Alt="no" Shift="no" Key="77" />
      <Shortcut id="49999" Ctrl="yes" Alt="no" Shift="no" Key="65" />
    </InternalCommands>
    <Macros>
      <Macro name="Trim and save" Ctrl="no" Alt="yes" Shift="yes" Key="83">
        <Action type="2" message="0" wParam="42024" lParam="0" sParam="" />
        <Action type="2" message="0" wParam="41006" lParam="0" sParam="" />
      </Macro>
      <Macro name="Quote line" Ctrl="no" Alt="no" Shift="no" Key="0">
        <Action type="0" message="2331" wParam="0" lParam="0" sParam="" />
        <Action type="1" message="2170" wParam="0" lParam="0" sParam="&gt;" />
        <Action type="1" message="2170" wParam="0" lParam="0" sParam=" " />
        <Action type="0" message="2300" wParam="0" lParam="0" sParam="" />
      </Macro>
      <Macro name="Uses search" Ctrl="no" Alt="no" Shift="no" Key="0">
        <Action type="3" message="1700" wParam="0" lParam="0" sParam="" />
      </Macro>
    </Macros>
  </NotepadPlus>`;
  const r = parseShortcuts(shortcuts);
  assert.deepEqual(
    r.shortcuts.map((x) => [x.commandId, x.key]),
    [
      ["file.save", "F2"],
      ["bookmark.toggle", "Ctrl+M"],
      [null, "Ctrl+A"],
    ]
  );
  assert.deepEqual(r.macros[0], { name: "Trim and save", key: "Alt+Shift+S", steps: [{ type: "cmd", id: "edit.trim" }, { type: "cmd", id: "file.save" }], problem: undefined });
  assert.deepEqual(r.macros[1].steps, [
    { type: "key", key: "Home", code: "Home" },
    { type: "text", text: "> " },
    { type: "key", key: "ArrowDown", code: "ArrowDown" },
  ]);
  assert.equal(r.macros[1].key, null);
  assert.equal(r.macros[2].steps, null, "search actions are not imported");
  assert.match(r.macros[2].problem, /search/);
});

test("function list from the syntax tree and Markdown headings", () => {
  const { collectSymbols } = load("symbols");
  const { javascript } = require("@codemirror/lang-javascript");
  const { markdown } = require("@codemirror/lang-markdown");
  const js = EditorState.create({ doc: "function top() {}\nclass Box {\n  open() {}\n}\nconst x = 1;\n", extensions: [javascript()] });
  assert.deepEqual(
    collectSymbols(js).map((s) => [s.name, s.line, s.depth, s.kind]),
    [
      ["top", 1, 0, "function"],
      ["Box", 2, 0, "class"],
      ["open", 3, 1, "function"],
    ]
  );
  const md = EditorState.create({ doc: "# Title\n\ntext\n\n## Part *one*\n", extensions: [markdown()] });
  assert.deepEqual(
    collectSymbols(md).map((s) => [s.name, s.line, s.depth]),
    [
      ["Title", 1, 0],
      ["Part *one*", 5, 1],
    ]
  );
  const plain = EditorState.create({ doc: "x=1\nfunction deploy() {\n  echo\n}\n" });
  assert.deepEqual(
    collectSymbols(plain).map((s) => s.name),
    ["deploy"]
  );
});

test("a clone mirrors edits in both directions", () => {
  const app = Object.create(App.prototype);
  const original = { ...memoryTab({ dirty: false, revision: 0 }), state: EditorState.create({ doc: "hello" }) };
  const clone = { ...memoryTab({ id: "clone", dirty: false, revision: 0 }), cloneOf: original, state: EditorState.create({ doc: "hello" }) };
  Object.assign(app, { tabs: [original, clone], panes: [], splitOn: true, emit() {}, scheduleSessionSave() {} });
  app.dispatchTo(clone, { changes: { from: 5, insert: " world" } });
  assert.equal(original.state.doc.toString(), "hello world");
  app.dispatchTo(original, { changes: { from: 0, insert: ">" } });
  assert.equal(clone.state.doc.toString(), ">hello world");
  assert.equal(app.owner(clone), original);
});

test("follow mode appends new text without marking the tab dirty", async () => {
  const tab = { ...memoryTab({ dirty: false, revision: 0, size: 6 }), state: EditorState.create({ doc: "line1\n", selection: { anchor: 6 } }) };
  tab.tail = { paused: false, offset: 6, headHash: 1, headLen: 6, missing: false, busy: false };
  const app = Object.create(App.prototype);
  Object.assign(app, { tabs: [tab], panes: [], splitOn: false, emit() {}, scheduleSessionSave() {} });
  const calls = [];
  backend.tailCheck = async (path, offset, headHash, headLen, encoding) => {
    calls.push([offset, headHash, headLen, encoding]);
    return { status: "appended", text: "line2\r\nline3\n", offset: 20, mtime: 5 };
  };
  await app.pollTail(tab);
  assert.equal(tab.state.doc.toString(), "line1\nline2\nline3\n");
  assert.equal(tab.dirty, false);
  assert.equal(tab.tail.offset, 20);
  assert.equal(tab.state.selection.main.head, tab.state.doc.length, "the cursor stays at the end");
  assert.deepEqual(calls, [[6, 1, 6, "UTF-8"]]);
  // Unsaved edits pause following instead of mixing file data into them.
  tab.dirty = true;
  await app.pollTail(tab);
  assert.equal(tab.tail.paused, true);
  assert.equal(calls.length, 1);
});

test("reopen with encoding decodes again and keeps the tab clean", async () => {
  const tab = { ...memoryTab({ dirty: false, revision: 0, encoding: "UTF-8" }), state: EditorState.create({ doc: "GrÃ¼ÃŸe" }) };
  const app = Object.create(App.prototype);
  Object.assign(app, { tabs: [tab], panes: [], splitOn: false, emit() {}, scheduleSessionSave() {} });
  const seen = [];
  backend.openPath = async (id, path, forcePaged, encoding) => {
    seen.push([forcePaged, encoding]);
    return { kind: "memory", path, name: "test.txt", text: "Grüße", encoding: "windows-1252", eol: "LF", size: 6, lineCount: null, hadErrors: false, readOnly: false, readOnlyReason: null, mtime: 2, binary: false };
  };
  backend.sessionDropBuffer = async () => {};
  await app.reopenWithEncoding(tab, "windows-1252");
  assert.deepEqual(seen, [[false, "windows-1252"]]);
  assert.equal(tab.state.doc.toString(), "Grüße");
  assert.equal(tab.encoding, "windows-1252");
  assert.equal(tab.dirty, false);
});

// ---- 0.5.3: release review fixes ----------------------------------------------------------------

test("a file that grew past the size limit is reloaded in pages instead of being emptied", async () => {
  toasts.length = 0;
  const tab = { ...memoryTab({ dirty: false, revision: 0 }), state: EditorState.create({ doc: "old text" }) };
  const app = Object.create(App.prototype);
  Object.assign(app, { tabs: [tab], panes: [], splitOn: false, emit() {}, scheduleSessionSave() {} });
  backend.openPath = async (id, path) => ({ kind: "paged", path, name: "test.txt", text: null, encoding: "UTF-8", eol: "CRLF", size: 60 << 20, lineCount: 1000, hadErrors: false, readOnly: false, readOnlyReason: null, mtime: 3, binary: false });
  backend.pagedWindow = async () => ({ text: "line1\r\nline2", firstLine: 0, count: 2, totalLines: 1000, truncated: false, lossy: false, dirty: false });
  backend.sessionDropBuffer = async () => {};
  await app.reload(tab);
  assert.equal(tab.kind, "paged");
  assert.equal(tab.paged.totalLines, 1000);
  assert.equal(tab.size, 60 << 20);
  assert.equal(tab.dirty, false);
  assert.ok(toasts.some((m) => /shown in pages/.test(m)));
});

test("a large file whose reload fails keeps the open document", async () => {
  let closed = false;
  const paged = { resetRevisions() {}, load: async () => {}, firstLine: 0, cursorLine: () => 0 };
  const tab = { ...memoryTab({ kind: "paged", dirty: false, revision: 0 }), paged, state: EditorState.create({ doc: "window" }) };
  const app = Object.create(App.prototype);
  Object.assign(app, { tabs: [tab], panes: [], splitOn: false, emit() {}, scheduleSessionSave() {} });
  backend.pagedClose = async () => {
    closed = true;
  };
  backend.openPath = async () => {
    throw new Error("sharing violation");
  };
  await assert.rejects(app.reload(tab), /sharing violation/);
  assert.equal(closed, false, "the open document must stay in the backend");
  assert.equal(tab.paged, paged);
});

test("a large file's window keeps a lone carriage return inside its line", () => {
  const { pagedLineExtensions, windowText } = load("paged");
  const { EditorView } = require("@codemirror/view");
  const state = EditorState.create({ doc: windowText("a\rb\r\nc"), extensions: pagedLineExtensions });
  assert.equal(state.doc.lines, 2, "the backend counts lines at \\n only");
  assert.equal(state.doc.toString(), "a\rb\nc");
  // Pasted Windows text must not leave a \r before the line break that the file adds itself.
  const pasted = state.facet(EditorView.clipboardInputFilter).reduce((text, f) => f(text, state), "x\r\ny\rz");
  assert.equal(pasted, "x\ny\nz");
});

test("with restoring all tabs switched off, tabs with unsaved text still come back", async () => {
  backend.sessionLoad = async () => ({
    tabs: [
      { id: "saved", path: "a.txt", kind: "memory", dirty: false },
      { id: "draft", path: null, kind: "memory", dirty: true },
    ],
    active: null,
    next_untitled: 1,
  });
  const app = fakeApp(memoryTab(), { state: EditorState.create({ doc: "" }) });
  app.tabs = [];
  const seen = [];
  app.restoreTab = async (meta) => {
    seen.push(meta.id);
    return null;
  };
  await app.restoreSession({ onlyUnsaved: true });
  assert.deepEqual(seen, ["draft"]);
  seen.length = 0;
  await app.restoreSession();
  assert.deepEqual(seen, ["saved", "draft"]);
});

test("cancelling the changed-on-disk question does not allow saving over the other program's changes", async () => {
  const oldConfirm = dialogs.confirm3;
  dialogs.confirm3 = async () => "cancel";
  settings.autoReloadExternal = false;
  try {
    backend.pathExists = async () => true;
    backend.fileMtime = async () => 100;
    const expected = [];
    backend.saveText = async (p, text, enc, eol, lossy, expectedMtime) => {
      expected.push(expectedMtime);
      throw new Error("E_EXTERNAL_CHANGE:" + p);
    };
    const tab = memoryTab({ mtime: 50 });
    const app = fakeApp(tab, { state: EditorState.create({ doc: "abc" }) });
    await app.checkExternalChange();
    assert.equal(tab.externalAck, undefined);
    await app.save(tab);
    assert.deepEqual(expected, [50], "the save must still compare with the version that was read");
    // "Keep mine" allows replacing exactly that version.
    dialogs.confirm3 = async (title) => (title === "File changed on disk" ? "no" : "cancel");
    await app.checkExternalChange();
    assert.equal(tab.externalAck, 100);
  } finally {
    dialogs.confirm3 = oldConfirm;
    settings.autoReloadExternal = true;
  }
});

test("a file rewritten by another program that kept its modification time is noticed by its size", async () => {
  const oldConfirm = dialogs.confirm3;
  const asked = [];
  dialogs.confirm3 = async (title) => {
    asked.push(title);
    return "no";
  };
  settings.autoReloadExternal = false;
  try {
    backend.pathExists = async () => true;
    backend.fileMtime = async () => 50;
    backend.fileSize = async () => 999;
    const tab = memoryTab({ mtime: 50, size: 10 });
    const app = fakeApp(tab, { state: EditorState.create({ doc: "abc" }) });
    await app.checkExternalChange();
    assert.deepEqual(asked, ["File changed on disk"]);
    assert.equal(tab.externalAck, 50, "Keep mine lets the next save replace that version");
  } finally {
    dialogs.confirm3 = oldConfirm;
    settings.autoReloadExternal = true;
  }
});

test("a damaged session file's unmatched large-file logs are reported", async () => {
  messages.length = 0;
  backend.sessionLoad = async () => ({ tabs: [], active: null, next_untitled: 1, unmatched_logs: ["C:/data/buffers/t9.pieces.json"] });
  const app = fakeApp(memoryTab(), { state: EditorState.create({ doc: "" }) });
  app.tabs = [];
  await app.restoreSession();
  assert.ok(messages.some((m) => /can no longer be matched/.test(m) && /t9\.pieces\.json/.test(m)));
});

test("the reload question mentions losing changes only when there are unsaved changes", async () => {
  const questions = [];
  const oldConfirm = dialogs.confirm3;
  dialogs.confirm3 = async (title, text) => {
    questions.push(text);
    return "cancel";
  };
  settings.autoReloadExternal = false;
  try {
    backend.pathExists = async () => true;
    let mtime = 100;
    backend.fileMtime = async () => mtime;
    const tab = memoryTab({ dirty: false, mtime: 50 });
    const app = fakeApp(tab, { state: EditorState.create({ doc: "abc" }) });
    await app.checkExternalChange();
    tab.dirty = true;
    mtime = 200;
    await app.checkExternalChange();
    assert.equal(questions.length, 2);
    assert.doesNotMatch(questions[0], /lose/);
    assert.match(questions[1], /lose your unsaved changes/);
  } finally {
    dialogs.confirm3 = oldConfirm;
    settings.autoReloadExternal = true;
  }
});

test("letter shortcuts follow the keyboard layout (AZERTY), digits stay by position", () => {
  const { eventKey, matchesKey, parseChord } = load("keymap");
  const { stepForKey } = load("macros");
  const azertyA = { key: "a", code: "KeyQ", ctrlKey: true, shiftKey: false, altKey: false };
  assert.equal(eventKey(azertyA), "a");
  assert.equal(matchesKey(parseChord("Ctrl+A"), azertyA), true);
  assert.equal(matchesKey(parseChord("Ctrl+Q"), azertyA), false, "the A key must not comment lines");
  assert.equal(eventKey({ ...azertyA, key: "A", shiftKey: true }), "a");
  // Layouts without Latin letters keep the physical key, so Ctrl+C still copies.
  assert.equal(eventKey({ key: "с", code: "KeyC", ctrlKey: true, shiftKey: false, altKey: false }), "c");
  assert.equal(eventKey({ key: "&", code: "Digit1", ctrlKey: true, shiftKey: false, altKey: false }), "1");
  assert.deepEqual(stepForKey(azertyA), { type: "cmd", id: "edit.selectAll" });
  // AZERTY's "," sits where M is on US keyboards: Ctrl+, opens Settings, not Ctrl+M.
  const azertyComma = { key: ",", code: "KeyM", ctrlKey: true, shiftKey: false, altKey: false };
  assert.equal(eventKey(azertyComma), ",");
  assert.equal(matchesKey(parseChord("Ctrl+,"), azertyComma), true);
  assert.equal(matchesKey(parseChord("Ctrl+M"), azertyComma), false);
});

test("text typed through an input method is recorded in a macro", () => {
  const { MacroRecorder } = load("commands");
  const r = new MacroRecorder();
  const ev = (key, mods = {}) => ({ key, code: "KeyA", ctrlKey: false, shiftKey: false, altKey: false, isComposing: false, ...mods });
  r.start();
  r.key(ev("Process", { isComposing: true }));
  r.composed("日本");
  r.composed("");
  // A dead key sequence (^ then e) whose result is a normal key press is recorded once.
  r.key(ev("ê"));
  r.composed("ê");
  r.stop();
  assert.deepEqual(r.last, [{ type: "text", text: "日本ê" }]);
});

test("Live Preview never loads images from network shares and loads internet images only when allowed", () => {
  const { imageSource, safeDecode } = load("paths");
  const doc = "C:\\notes\\a.md";
  assert.deepEqual(imageSource("pic.png", doc, false), { path: "C:\\notes\\pic.png" });
  assert.deepEqual(imageSource("my%20pic.png", doc, false), { path: "C:\\notes\\my pic.png" });
  assert.deepEqual(imageSource("100%.png", doc, false), { path: "C:\\notes\\100%.png" }, "invalid percent-encoding is kept as text");
  assert.deepEqual(imageSource("file:///C:/pics/x.png", doc, false), { path: "C:/pics/x.png" });
  for (const blocked of ["\\\\server\\share\\x.png", "//server/share/x.png", "file://server/share/x.png", "\\\\?\\C:\\x.png", "\\\\.\\pipe\\x", "asset://localhost/x.png", "javascript:alert(1)", "https://example.com/x.png"]) {
    assert.equal(imageSource(blocked, doc, false), null, blocked);
  }
  assert.deepEqual(imageSource("https://example.com/x.png", doc, true), { url: "https://example.com/x.png" });
  assert.equal(imageSource("http://example.com/x.png", doc, true), null, "plain http is never loaded");
  assert.deepEqual(imageSource("data:image/png;base64,AAAA", doc, false), { url: "data:image/png;base64,AAAA" });
  // A document on a share may show images from the same share, but not from other computers.
  const shared = "\\\\srv\\docs\\a.md";
  assert.deepEqual(imageSource("img/x.png", shared, false), { path: "\\\\srv\\docs\\img\\x.png" });
  assert.equal(imageSource("\\\\other\\s\\x.png", shared, false), null);
  assert.deepEqual(imageSource("..\\..\\other\\x.png", shared, false), { path: "\\\\srv\\docs\\other\\x.png" }, "\"..\" never leaves the share");
  assert.equal(imageSource("\\\\srv\\docs\\..\\..\\other\\x.png", shared, false), null);
  assert.deepEqual(imageSource("\\\\srv\\docs\\a..b.png", shared, false), { path: "\\\\srv\\docs\\a..b.png" }, "two dots inside a file name are fine");
  assert.equal(safeDecode("100%"), "100%");
  const { joinPath } = load("paths");
  assert.equal(joinPath("\\\\srv\\docs", "notes.md"), "\\\\srv\\docs\\notes.md", "links in documents on a share open on that share");
});

test("settings: wrong types are ignored", () => {
  const real = load("settings");
  const v = real.validSettings({ tabSize: "4", macros: { not: "a list" }, keyOverrides: [], wordWrap: true, unknown: 1, recentFiles: ["a"] });
  assert.deepEqual(v, { wordWrap: true, recentFiles: ["a"] });
  assert.ok(real.DATA_KEYS.includes("macros") && real.DATA_KEYS.includes("keyOverrides"));
});

// ---- 0.4.1: hex editor -----------------------------------------------------------------------

const memSource = (bytes) => ({ size: bytes.length, read: async (o, l) => bytes.slice(o, o + l) });

test("closing after saving keeps edits typed during the save open", async () => {
  const tab = memoryTab();
  const app = fakeApp(tab, { state: EditorState.create({ doc: "first edit" }) });
  app.activate = () => {};
  app.save = async () => { tab.revision++; return true; };
  app.rememberClosed = () => assert.fail("new edits must stay open");
  const oldConfirm = dialogs.confirm3;
  dialogs.confirm3 = async () => "yes";
  try {
    assert.equal(await app.closeTab(tab), false);
    assert.ok(app.tabs.includes(tab));
    assert.equal(tab.dirty, true);
  } finally { dialogs.confirm3 = oldConfirm; }
});

test("encoding and line-ending conversion respect read-only text and hex mode", async () => {
  for (const extra of [{ readOnly: true }, { hexView: true, splitView: false }]) {
    const tab = memoryTab({ dirty: false, revision: 0, savedRevision: 0, ...extra });
    const app = fakeApp(tab, { state: EditorState.create({ doc: "keep me" }) });
    app.setEncoding(tab, "UTF-16LE");
    await app.setEol(tab, "CRLF");
    assert.equal(tab.encoding, "UTF-8");
    assert.equal(tab.eol, "LF");
    assert.equal(tab.dirty, false);
    assert.equal(tab.revision, 0);
  }
});

test("saving an unchanged hex view never re-encodes its hidden text", async () => {
  const tab = memoryTab({ hexView: true, dirty: false, revision: 0, savedRevision: 0 });
  const app = fakeApp(tab, { state: EditorState.create({ doc: "decoded binary" }) });
  backend.saveText = async () => assert.fail("unchanged binary must not be re-encoded");
  assert.equal(await app.save(tab), true);
});

test("Save As from hex writes exact bytes and updates the document path", async () => {
  const { HexBuffer } = load("hexbuffer");
  for (const edited of [false, true]) {
    const tab = memoryTab({ hexView: true, dirty: edited, revision: 0, savedRevision: 0, size: 3, mtime: 1234 });
    tab.hex = await HexBuffer.load(memSource(Uint8Array.from([0xff, 0, 0x80])));
    tab.hexKey = "file:test.txt:3:1234";
    if (edited) tab.hex.overwrite(1, Uint8Array.from([9]));
    const view = { state: EditorState.create({ doc: "decoded binary" }), dispatch(spec) { this.state = this.state.update(spec).state; } };
    const app = fakeApp(tab, view);
    app.addRecent = () => {};
    const writes = [];
    backend.writeBytes = async (path, bytes, mtime) => (writes.push([path, [...bytes], mtime]), { size: 3, mtime: 5, name: "copy.bin", path });
    backend.saveText = async () => assert.fail("Save As must write bytes");
    backend.openPath = async (id, path) => ({ kind: "memory", path, name: "copy.bin", text: "binary", encoding: "windows-1252", eol: "LF", size: 3, hadErrors: false, readOnly: false, mtime: 5 });
    backend.sessionDropBuffer = async () => {};
    const oldSave = tauriDialog.save;
    tauriDialog.save = async () => "copy.bin";
    try {
      assert.equal(await app.saveAs(tab), true);
      assert.deepEqual(writes, [["copy.bin", [0xff, edited ? 9 : 0, 0x80], 0]]);
      assert.equal(tab.path, "copy.bin");
      assert.equal(tab.dirty, false);
    } finally { tauriDialog.save = oldSave; }
  }
});

test("hex reads refuse truncated content instead of padding it with zero bytes", async () => {
  const { HexBuffer } = load("hexbuffer");
  const src = { size: 4, read: async () => Uint8Array.from([1, 2]) };
  await assert.rejects(HexBuffer.load(src));
  const big = await HexBuffer.load(src, 1);
  await assert.rejects(big.ready(0, 4));
});

test("a failed hex chunk read can be retried", async () => {
  const { HexBuffer } = load("hexbuffer");
  let attempts = 0;
  const b = await HexBuffer.load({ size: 4, read: async () => {
    if (++attempts === 1) throw new Error("temporary read failure");
    return Uint8Array.from([1, 2, 3, 4]);
  } }, 1);
  await assert.rejects(b.ready(0, 4));
  await b.ready(0, 4);
  assert.equal(b.byteAt(2), 3);
  assert.equal(attempts, 2);
});

test("a save queued after Save As uses the new path", async () => {
  const tab = memoryTab();
  const app = fakeApp(tab, { state: EditorState.create({ doc: "abc" }) });
  const pending = deferred();
  const started = deferred();
  const paths = [];
  backend.saveText = async (p) => {
    paths.push(p);
    if (paths.length === 1) { started.resolve(); await pending.promise; }
    return { size: 3, mtime: 10, name: "copy.txt", path: p };
  };
  backend.sessionDropBuffer = async () => {};
  const first = app.serial(tab, () => app.writeTab(tab, "copy.txt", true));
  await started.promise;
  const second = app.save(tab);
  pending.resolve();
  assert.deepEqual(await Promise.all([first, second]), [true, true]);
  assert.deepEqual(paths, ["copy.txt", "copy.txt"]);
});

test("hex editing pauses during saves and resumes when a save fails", async () => {
  const { HexBuffer } = load("hexbuffer");
  const { HexView } = load("ui/hexview");
  const tab = memoryTab({ hexView: true, revision: 0, savedRevision: 0 });
  tab.hex = await HexBuffer.load(memSource(Uint8Array.from([1, 2, 3])));
  tab.hex.overwrite(0, Uint8Array.from([9]));
  const app = fakeApp(tab, { state: EditorState.create({ doc: "" }) });
  const pending = deferred();
  const started = deferred();
  backend.writeBytes = async () => { started.resolve(); await pending.promise; throw new Error("disk full"); };
  const saving = app.save(tab);
  await started.promise;
  const hex = Object.create(HexView.prototype);
  hex.session = { buffer: tab.hex, readOnly: null };
  assert.equal(tab.hex.saving, true);
  assert.equal(hex.editable(), false);
  hex.undo();
  assert.equal(tab.hex.byteAt(0), 9);
  pending.resolve();
  assert.equal(await saving, false);
  assert.equal(tab.hex.saving, false);
  assert.equal(tab.hex.dirty, true);
});

test("an asynchronous hex paste cannot edit a different tab", async () => {
  const { HexBuffer } = load("hexbuffer");
  const { HexView } = load("ui/hexview");
  const first = await HexBuffer.load(memSource(Uint8Array.from([1, 2, 3])));
  const second = await HexBuffer.load(memSource(Uint8Array.from([4, 5, 6])));
  const hex = Object.create(HexView.prototype);
  Object.assign(hex, { session: { buffer: first, readOnly: null }, cursor: 0, anchor: null, pane: "hex" });
  const pending = deferred();
  const oldRead = clipboard.readText;
  clipboard.readText = () => pending.promise;
  try {
    const paste = hex.paste();
    hex.session = { buffer: second, readOnly: null };
    pending.resolve("FF");
    await paste;
    assert.deepEqual([...first.bytes()], [1, 2, 3]);
    assert.deepEqual([...second.bytes()], [4, 5, 6]);
  } finally { clipboard.readText = oldRead; }
});

test("hex buffer: overwrite, insert, remove, undo and redo (small file)", async () => {
  const { HexBuffer } = load("hexbuffer");
  const b = await HexBuffer.load(memSource(Uint8Array.from([0x41, 0x42, 0x43, 0x44])));
  assert.equal(b.resizable, true);
  b.overwrite(1, Uint8Array.from([0x10]));
  b.overwrite(1, Uint8Array.from([0x1f])); // second hex digit of the same byte: one undo step
  b.insert(4, Uint8Array.from([0x0d, 0x0a]));
  b.remove(0, 1);
  assert.deepEqual([...b.bytes()], [0x1f, 0x43, 0x44, 0x0d, 0x0a]);
  assert.equal(b.dirty, true);
  assert.equal(b.isModified(0), true);
  assert.equal(b.isModified(1), false);
  b.undo();
  b.undo();
  assert.deepEqual([...b.bytes()], [0x41, 0x1f, 0x43, 0x44]);
  b.undo();
  assert.deepEqual([...b.bytes()], [0x41, 0x42, 0x43, 0x44]);
  assert.equal(b.dirty, false, "undo back to the loaded state is clean");
  assert.equal(b.isModified(1), false);
  b.redo();
  assert.deepEqual([...b.bytes()], [0x41, 0x1f, 0x43, 0x44]);
  // Writing past the end of a small file appends.
  b.overwrite(4, Uint8Array.from([1, 2]));
  assert.deepEqual([...b.bytes()], [0x41, 0x1f, 0x43, 0x44, 1, 2]);
  b.markSaved();
  assert.equal(b.dirty, false);
  b.undo();
  assert.equal(b.dirty, true, "undo after saving differs from the file");
});

test("hex buffer: large files are patched, never resized", async () => {
  const { HexBuffer } = load("hexbuffer");
  const data = Uint8Array.from({ length: 200000 }, (_, i) => i % 256);
  const reads = [];
  const src = { size: data.length, read: async (o, l) => (reads.push([o, l]), data.slice(o, o + l)) };
  const b = await HexBuffer.load(src, 1000);
  assert.equal(b.resizable, false);
  assert.equal(reads.length, 0, "nothing is read before it is shown");
  await b.ready(70000, 70010);
  assert.deepEqual(reads, [[65536, 65536]]);
  assert.equal(b.byteAt(70000), 70000 % 256);
  assert.equal(b.byteAt(10), undefined, "not loaded");
  assert.equal(b.overwrite(199999, Uint8Array.from([7, 8, 9])), 1, "cannot grow");
  assert.equal(b.size, 200000);
  await b.ready(199999, 200000);
  b.overwrite(70000, Uint8Array.from([0xee]));
  assert.deepEqual(b.patchList(), [
    [70000, 0xee],
    [199999, 7],
  ]);
  assert.throws(() => b.remove(0, 1));
  b.undo();
  b.undo();
  assert.deepEqual(b.patchList(), [], "undo removes the patches");
  assert.equal(b.dirty, false);
});

test("hex input parsing", () => {
  const { parseHex, textBytes, toHex } = load("hexbuffer");
  assert.deepEqual([...parseHex("41 42 0a")], [0x41, 0x42, 0x0a]);
  assert.deepEqual([...parseHex("0x4142,0x43")], [0x41, 0x42, 0x43]);
  assert.equal(parseHex("414"), null);
  assert.equal(parseHex("hello"), null);
  assert.deepEqual([...textBytes("Aü")], [0x41, 0xfc]);
  assert.deepEqual([...textBytes("€")], [0xe2, 0x82, 0xac]);
  assert.equal(toHex(Uint8Array.from([0, 255, 16])), "00 FF 10");
});

test("the hidden text editor cannot be changed while the hex view is shown", () => {
  const app = Object.create(App.prototype);
  assert.equal(app.effectiveReadOnly({ readOnly: false, paged: null, hexView: true }), true);
  assert.equal(app.effectiveReadOnly({ readOnly: false, paged: null, hexView: false }), false);
});

test("saving byte changes writes the bytes, not the hidden text", async () => {
  const { HexBuffer } = load("hexbuffer");
  const tab = { ...memoryTab({ dirty: true, revision: 0, savedRevision: 0, mtime: 1234 }), state: EditorState.create({ doc: "" }) };
  tab.hex = await HexBuffer.load(memSource(Uint8Array.from([1, 2, 3])));
  tab.hex.overwrite(0, Uint8Array.from([9]));
  const app = Object.create(App.prototype);
  Object.assign(app, { tabs: [tab], panes: [], splitOn: false, emit() {}, scheduleSessionSave() {}, addRecent() {} });
  const writes = [];
  backend.writeBytes = async (path, bytes, mtime) => (writes.push([path, [...bytes], mtime]), { size: 3, mtime: 5, name: "test.txt", path });
  backend.saveText = async () => assert.fail("the text must not be written");
  backend.openPath = async (id, path) => ({ kind: "memory", path, name: "test.txt", text: "\t\u0002\u0003", encoding: "windows-1252", eol: "LF", size: 3, lineCount: null, hadErrors: false, readOnly: false, readOnlyReason: null, mtime: 5, binary: true });
  backend.sessionDropBuffer = async () => {};
  assert.equal(await app.save(tab), true);
  assert.deepEqual(writes, [["test.txt", [9, 2, 3], 1234]]);
  assert.equal(tab.dirty, false);
  assert.equal(tab.hex, undefined, "the buffer is loaded again from the saved file");
  assert.equal(tab.mtime, 5);
});

// ---- 0.5.0: split view mapping, file types, value inspector ------------------------------------

test("byte map: text positions and file bytes map both ways", () => {
  const { createByteMap } = load("bytemap");
  const { Text } = require("@codemirror/state");
  // UTF-8 with CRLF: "Grüße\r\nok" is 6 + 1 (ü) + 1 (ß) bytes = "Gr" 2, "ü" 2, "ß" 2, "e" 1 = 7, CRLF 2, "ok" 2 = 11.
  const doc = Text.of(["Grüße", "ok"]);
  const m = createByteMap(doc, "UTF-8", "CRLF", 11);
  assert.ok(m);
  assert.equal(m.toByte(0), 0);
  assert.equal(m.toByte(3), 4, "after G, r, ü");
  assert.equal(m.toByte(5), 7, "end of line 1");
  assert.equal(m.toByte(6), 9, "line 2 starts after CRLF");
  assert.equal(m.toPos(4), 3);
  assert.equal(m.toPos(3), 2, "second byte of ü belongs to ü");
  assert.equal(m.toPos(8), 5, "inside the line break");
  assert.equal(m.toPos(10), 7);
  // A UTF-8 BOM shifts everything by three bytes.
  const bom = createByteMap(doc, "UTF-8-BOM", "CRLF", 14);
  assert.equal(bom.toByte(0), 3);
  assert.equal(bom.toPos(3), 0);
  // Single-byte code pages: one byte per character.
  const cp = createByteMap(Text.of(["Grüße"]), "windows-1252", "LF", 5);
  assert.equal(cp.toByte(4), 4);
  // UTF-16: two bytes per character, four for characters outside the BMP.
  const u16 = createByteMap(Text.of(["a😀b"]), "UTF-16LE", "LF", 2 + 8);
  assert.equal(u16.toByte(1), 4, "after BOM and a");
  assert.equal(u16.toByte(3), 8, "after the surrogate pair");
  // Unsupported or inconsistent: no map.
  assert.equal(createByteMap(doc, "GBK", "CRLF", 11), null);
  assert.equal(createByteMap(doc, "UTF-8", "LF", 11), null, "size does not match");
});

test("file types are recognized from their first bytes", () => {
  const { detectSignature } = load("signature");
  const b = (...x) => Uint8Array.from(x);
  assert.equal(detectSignature(b(0x25, 0x50, 0x44, 0x46, 0x2d, 0x31)), "PDF");
  assert.equal(detectSignature(b(0x4d, 0x5a, 0x90, 0x00)), "Windows executable or DLL (PE)");
  assert.equal(detectSignature(b(0x50, 0x4b, 0x03, 0x04)), "ZIP archive (also DOCX, XLSX, JAR)");
  assert.equal(detectSignature(b(0, 0, 0, 0x20, 0x66, 0x74, 0x79, 0x70, 0x69)), "MP4 or MOV video");
  assert.equal(detectSignature(b(0x52, 0x49, 0x46, 0x46, 1, 2, 3, 4, 0x57, 0x45, 0x42, 0x50)), "WebP image");
  assert.equal(detectSignature(b(0x68, 0x65, 0x6c, 0x6c, 0x6f)), null);
  assert.equal(detectSignature(b(0x25)), null, "too short");
});

test("value inspector reads numbers in both byte orders", () => {
  // inspector.ts needs the DOM; test its pure part through a tiny copy of the module.
  const src = fs.readFileSync(path.join(repo, "src/ui/inspector.ts"), "utf8");
  const start = src.indexOf("export function interpret");
  const end = src.indexOf("export interface Inspector");
  const code = ts.transpileModule(src.slice(start, end), { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText;
  const ex = {};
  new Function("exports", code)(ex);
  const v = (bytes, le) => Object.fromEntries(ex.interpret(Uint8Array.from(bytes), le).map((x) => [x.label, x.value]));
  const le = v([0x01, 0x02, 0x00, 0x00, 0, 0, 0, 0], true);
  assert.equal(le.UInt16, "513");
  assert.equal(le.Int32, "513");
  assert.equal(le.Binary, "00000001");
  const be = v([0x01, 0x02], false);
  assert.equal(be.UInt16, "258");
  assert.equal(be.Int32, "–", "not enough bytes");
  assert.equal(v([0xff], true).Int8, "-1");
  assert.equal(v([0, 0, 0x80, 0x3f], true).Float32, "1");
});

test("hex buffer finds byte patterns forwards and backwards", async () => {
  const { HexBuffer } = load("hexbuffer");
  const data = Uint8Array.from([1, 2, 3, 1, 2, 3, 9]);
  const b = await HexBuffer.load({ size: data.length, read: async (o, l) => data.slice(o, o + l) });
  const p = Uint8Array.from([1, 2, 3]);
  assert.equal(await b.find(p, 0, false), 0);
  assert.equal(await b.find(p, 1, false), 3);
  assert.equal(await b.find(p, 4, false), null);
  assert.equal(await b.find(p, 6, true), 3);
  assert.equal(await b.find(p, 2, true), 0);
  // Large files delegate to the source (the backend search).
  const calls = [];
  const big = await HexBuffer.load({ size: 100, read: async () => new Uint8Array(0), find: async (pat, from, back) => (calls.push([from, back]), 42) }, 10);
  assert.equal(await big.find(p, 5, true), 42);
  assert.deepEqual(calls, [[5, true]]);
});

test("view modes: only the hex mode locks the text", () => {
  const app = Object.create(App.prototype);
  const tab = { readOnly: false, paged: null, hexView: true, splitView: true };
  assert.equal(app.effectiveReadOnly(tab), false, "split keeps the text editable");
  assert.equal(app.viewMode(tab), "split");
  tab.splitView = false;
  assert.equal(app.effectiveReadOnly(tab), true);
  assert.equal(app.viewMode(tab), "hex");
  tab.hexView = false;
  assert.equal(app.viewMode(tab), "text");
});

test("overlapping hex loads share one buffer instead of overwriting edits", async () => {
  const tab = memoryTab({ dirty: false, revision: 0, savedRevision: 0, size: 3, mtime: 123 });
  const app = fakeApp(tab, { state: EditorState.create({ doc: "" }) });
  const pending = deferred();
  let reads = 0;
  const oldStamp = backend.hexSourceStamp;
  const oldRead = backend.readBytes;
  backend.hexSourceStamp = async () => ({ size: 3, mtime: 123, fingerprint: "original" });
  backend.readBytes = async () => { reads++; return pending.promise; };
  try {
    const first = app.hexFor(tab);
    const second = app.hexFor(tab);
    pending.resolve(Uint8Array.from([1, 2, 3]));
    const a = await first;
    a.buffer.overwrite(0, Uint8Array.from([9]));
    const b = await second;
    assert.equal(a.buffer, b.buffer);
    assert.equal(tab.hex.byteAt(0), 9);
    assert.equal(reads, 1);
  } finally { backend.hexSourceStamp = oldStamp; backend.readBytes = oldRead; }
});

test("a delayed file-byte load cannot replace newer unsaved text bytes", async () => {
  const tab = memoryTab({ dirty: false, revision: 0, savedRevision: 0, size: 3, mtime: 123 });
  const view = { state: EditorState.create({ doc: "old" }) };
  const app = fakeApp(tab, view);
  const pending = deferred();
  const started = deferred();
  const oldStamp = backend.hexSourceStamp;
  const oldRead = backend.readBytes;
  backend.hexSourceStamp = async () => ({ size: 3, mtime: 123, fingerprint: "original" });
  backend.readBytes = async () => { started.resolve(); return pending.promise; };
  try {
    const loading = app.hexFor(tab);
    await started.promise;
    view.state = EditorState.create({ doc: "new text" });
    app.noteUserEdit(tab);
    pending.resolve(Uint8Array.from([1, 2, 3]));
    const info = await loading;
    assert.equal(new TextDecoder().decode(info.buffer.bytes()), "new text");
    assert.ok(info.readOnly);
    assert.equal(tab.hexKey, "text:1");
  } finally { backend.hexSourceStamp = oldStamp; backend.readBytes = oldRead; }
});

test("hex snapshots recover exact resized bytes and empty files", async () => {
  const { HexBuffer } = load("hexbuffer");
  const original = Uint8Array.from({ length: 256 }, (_, i) => i);
  const b = await HexBuffer.load(memSource(original));
  b.remove(3, 17);
  b.insert(8, Uint8Array.from([255, 0, 128]));
  const snapshot = JSON.parse(JSON.stringify(b.snapshot()));
  const restored = HexBuffer.restore(snapshot, { size: original.length, read: async () => assert.fail("complete recovery does not need the original") });
  assert.deepEqual(restored.bytes(), b.bytes());
  assert.equal(restored.dirty, true);
  const empty = HexBuffer.restore({ originalSize: 0, bytes: "" }, memSource(new Uint8Array()));
  assert.equal(empty.size, 0);
  assert.equal(empty.dirty, true);
});

test("large-file byte recovery remains sparse and validates every patch", async () => {
  const { HexBuffer } = load("hexbuffer");
  const size = 10_000_000_000;
  const source = { size, read: async () => assert.fail("restoring patches must not read a giant file") };
  const patches = [[8, 255], [size - 1, 128]];
  const b = HexBuffer.restore({ originalSize: size, patches }, source);
  assert.equal(b.resizable, false);
  assert.equal(b.byteAt(size - 1), 128);
  assert.deepEqual(b.snapshot(), { originalSize: size, patches });
  for (const invalid of [ [[size, 1]], [[-1, 1]], [[8, 256]], [[8, 1.5]], [[8, 1], [8, 2]] ]) {
    assert.throws(() => HexBuffer.restore({ originalSize: size, patches: invalid }, source), /damaged/);
  }
  assert.throws(() => HexBuffer.restore({ originalSize: size, bytes: "AA==" }, source), /damaged/);
  assert.throws(() => HexBuffer.restore({ originalSize: 1, bytes: "!not-base64" }, memSource(new Uint8Array(1))), /damaged/);
});

test("large-file search forwards unsaved patches and refuses negative backward starts", async () => {
  const { HexBuffer } = load("hexbuffer");
  const calls = [];
  const b = await HexBuffer.load({ size: 100, read: async () => new Uint8Array(100), find: async (...args) => { calls.push(args); return 20; } }, 1);
  await b.ready(0, 10);
  b.overwrite(5, Uint8Array.from([0xab, 0xcd]));
  assert.equal(await b.find(Uint8Array.from([0xab, 0xcd]), 0, false), 20);
  assert.deepEqual(calls[0].slice(1), [0, false, [[5, 0xab], [6, 0xcd]]]);
  assert.equal(await b.find(Uint8Array.from([1]), -1, true), null);
  assert.equal(calls.length, 1);
});

test("branching hex undo history never marks different bytes as saved", async () => {
  const { HexBuffer } = load("hexbuffer");
  const b = await HexBuffer.load(memSource(Uint8Array.from([1, 2])));
  b.overwrite(0, Uint8Array.from([9]));
  b.insert(2, Uint8Array.from([3]));
  b.markSaved();
  b.undo();
  b.overwrite(0, Uint8Array.from([8]));
  b.insert(2, Uint8Array.from([4]));
  assert.equal(b.dirty, true);
});

test("flushing hex edits stores exact bytes and retries edits arriving during recovery IPC", async () => {
  const { HexBuffer } = load("hexbuffer");
  const tab = memoryTab({ revision: 0, savedRevision: 0, hexView: true });
  tab.hex = await HexBuffer.load(memSource(Uint8Array.from([1, 2, 3])));
  const app = fakeApp(tab, { state: EditorState.create({ doc: "hidden text" }) });
  tab.hex.overwrite(0, Uint8Array.from([9]));
  app.noteHexChange(tab);
  const records = [];
  const oldStore = backend.sessionStoreHex;
  backend.sessionStoreHex = async (id, recovery, generation) => {
    records.push([recovery, generation]);
    if (records.length === 1) { tab.hex.overwrite(1, Uint8Array.from([8])); app.noteHexChange(tab); }
  };
  backend.sessionStoreBuffer = async () => assert.fail("hidden text is not the edited bytes");
  backend.sessionSave = async () => {};
  try {
    await app.flushAll();
    assert.equal(records.length, 2);
    assert.equal(records[0][0].buffer.bytes, btoa(String.fromCharCode(9, 2, 3)));
    assert.equal(records[1][0].buffer.bytes, btoa(String.fromCharCode(9, 8, 3)));
    assert.ok(records[1][1] > records[0][1]);
    assert.equal(records[1][0].tab.hexDirty, true);
  } finally { backend.sessionStoreHex = oldStore; }
});

test("flushing byte recovery failures keeps the window close from succeeding", async () => {
  const { HexBuffer } = load("hexbuffer");
  const tab = memoryTab({ revision: 0, savedRevision: 0 });
  tab.hex = await HexBuffer.load(memSource(Uint8Array.from([1])));
  tab.hex.overwrite(0, Uint8Array.from([9]));
  const app = fakeApp(tab, { state: EditorState.create({ doc: "" }) });
  backend.sessionSave = async () => {};
  const oldStore = backend.sessionStoreHex;
  backend.sessionStoreHex = async () => { throw new Error("recovery disk full"); };
  try { await assert.rejects(app.flushAll(), /recovery disk full/); assert.equal(tab.hex.dirty, true); }
  finally { backend.sessionStoreHex = oldStore; }
});

test("self-contained byte recovery restores with its original file missing", async () => {
  const record = { version: 1, tab: { id: "recovered", path: "E:/missing.bin", kind: "memory", name: "missing.bin", mtime: 123, dirty: true }, buffer: { originalSize: 3, bytes: btoa(String.fromCharCode(255, 9, 128, 0)) } };
  const app = fakeApp(memoryTab(), { state: EditorState.create({ doc: "" }) });
  app.tabs = [];
  app.activate = (tab) => { app.active = tab; };
  app.openOne = async () => { throw new Error("drive disconnected"); };
  backend.sessionLoad = async () => ({ tabs: [record.tab], active: "recovered", next_untitled: 1 });
  backend.sessionLoadHex = async () => record;
  try {
    assert.equal(await app.restoreSession({ onlyUnsaved: true }), true);
    const tab = app.tabs[0];
    assert.deepEqual([...tab.hex.bytes()], [255, 9, 128, 0]);
    assert.equal(tab.path, "E:/missing.bin");
    assert.equal(tab.hexView, true);
    assert.equal(tab.dirty, true);
    assert.equal(tab.revision, tab.savedRevision, "hidden text is not treated as edited");
    assert.equal(tab.mtime, 123);
  } finally { backend.sessionLoadHex = async () => null; }
});

test("changed originals keep sparse byte recovery without applying or deleting it", async () => {
  const stamp = { size: 49 * 1024 * 1024, mtime: 123, fingerprint: "original" };
  const meta = { id: "recovered", path: "E:/large.bin", kind: "paged", dirty: true, hexDirty: true };
  const record = { version: 1, tab: meta, buffer: { originalSize: stamp.size, patches: [[0, 255]] }, stamp };
  const app = fakeApp(memoryTab(), { state: EditorState.create({ doc: "" }) });
  app.tabs = [];
  app.openOne = async () => assert.fail("changed sources must not be opened with old patches");
  backend.sessionLoad = async () => ({ tabs: [meta], active: "recovered", next_untitled: 1 });
  backend.sessionLoadHex = async () => record;
  backend.sessionHasRecovery = async () => true;
  backend.hexSourceStamp = async () => ({ ...stamp, fingerprint: "changed" });
  try {
    assert.equal(await app.restoreSession(), false);
    assert.equal(app.tabs.length, 0);
    assert.equal(app.keptMetas[0].id, "recovered");
    assert.ok(messages.some((msg) => /original file changed/.test(msg)));
  } finally { backend.sessionLoadHex = async () => null; }
});

test("byte search completing after a tab switch never selects the other file", async () => {
  const { HexBuffer } = load("hexbuffer");
  const { HexView } = load("ui/hexview");
  const pending = deferred();
  const first = await HexBuffer.load({ size: 100, read: async () => new Uint8Array(100), find: () => pending.promise }, 1);
  const second = await HexBuffer.load(memSource(Uint8Array.from([1, 2, 3])));
  const hex = Object.create(HexView.prototype);
  Object.assign(hex, { session: { buffer: first }, cursor: 0, anchor: null });
  hex.setSelection = () => assert.fail("stale search must not select another file");
  const search = hex.findBytes(Uint8Array.from([2]), false);
  hex.session = { buffer: second };
  pending.resolve(20);
  assert.equal(await search, false);
});

test("queued Save As checks for byte edits when the write actually starts", async () => {
  const { HexBuffer } = load("hexbuffer");
  const tab = memoryTab({ dirty: false, revision: 0, savedRevision: 0 });
  tab.hex = await HexBuffer.load(memSource(Uint8Array.from([1, 2, 3])));
  const app = fakeApp(tab, { state: EditorState.create({ doc: "decoded text" }) });
  const pending = deferred();
  app.serial(tab, () => pending.promise);
  const writes = [];
  app.writeTab = async () => { writes.push("text"); return true; };
  app.writeHex = async () => { writes.push("bytes"); return true; };
  const oldSave = tauriDialog.save;
  tauriDialog.save = async () => "copy.bin";
  try {
    const saving = app.saveAs(tab);
    await Promise.resolve();
    tab.hexView = true;
    tab.hex.overwrite(0, Uint8Array.from([9]));
    pending.resolve();
    assert.equal(await saving, true);
    assert.deepEqual(writes, ["bytes"]);
  } finally { tauriDialog.save = oldSave; }
});

test("reload keeps byte edits made while the file read is pending", async () => {
  const { HexBuffer } = load("hexbuffer");
  const tab = memoryTab({ hexView: true, dirty: false, revision: 0, savedRevision: 0 });
  tab.hex = await HexBuffer.load(memSource(Uint8Array.from([1, 2, 3])));
  const buffer = tab.hex;
  const app = fakeApp(tab, { state: EditorState.create({ doc: "old" }) });
  const pending = deferred();
  const oldOpen = backend.openPath;
  backend.openPath = () => pending.promise;
  try {
    const reloading = app.reload(tab);
    buffer.overwrite(0, Uint8Array.from([9]));
    app.noteHexChange(tab);
    pending.resolve({ kind: "memory", text: "disk", size: 4, mtime: 1, encoding: "UTF-8", eol: "LF" });
    await reloading;
    assert.equal(tab.hex, buffer);
    assert.equal(tab.hex.byteAt(0), 9);
    assert.equal(tab.dirty, true);
    assert.equal(app.docText(tab), "old");
  } finally { backend.openPath = oldOpen; }
});

test("a failed paged reload keeps its unsaved byte buffer", async () => {
  const { HexBuffer } = load("hexbuffer");
  const tab = memoryTab({ kind: "paged", hexView: true, revision: 0, savedRevision: 0, paged: {} });
  tab.hex = await HexBuffer.load(memSource(Uint8Array.from([1, 2, 3])));
  tab.hex.overwrite(0, Uint8Array.from([9]));
  const buffer = tab.hex;
  const app = fakeApp(tab, { state: EditorState.create({ doc: "old" }) });
  const oldOpen = backend.openPath;
  backend.openPath = async () => { throw new Error("drive disconnected"); };
  try {
    await assert.rejects(app.reload(tab), /drive disconnected/);
    assert.equal(tab.hex, buffer);
    assert.equal(tab.hex.byteAt(0), 9);
    assert.equal(tab.dirty, true);
  } finally { backend.openPath = oldOpen; }
});

test("text typed during reload recovery cleanup stays dirty and recoverable", async () => {
  const tab = memoryTab({ dirty: false, revision: 0, savedRevision: 0, hexRecoveryRevision: 1 });
  const app = fakeApp(tab, { state: EditorState.create({ doc: "disk" }) });
  let recoveryScheduled = false;
  app.scheduleBufferStore = () => { recoveryScheduled = true; };
  const pending = deferred();
  const oldDrop = backend.sessionDropHex;
  backend.sessionDropHex = () => pending.promise;
  try {
    const finishing = app.finishReload(tab);
    app.view.state = EditorState.create({ doc: "new edit" });
    app.noteUserEdit(tab);
    pending.resolve();
    await finishing;
    assert.equal(tab.savedRevision, 0);
    assert.equal(tab.dirty, true);
    assert.equal(recoveryScheduled, true);
  } finally { backend.sessionDropHex = oldDrop; }
});

test("hex Delete checks saving and read-only state at execution time", async () => {
  const { HexBuffer } = load("hexbuffer");
  const { HexView } = load("ui/hexview");
  for (const saving of [true, false]) {
    const buffer = await HexBuffer.load(memSource(Uint8Array.from([1, 2, 3])));
    buffer.saving = saving;
    const hex = Object.create(HexView.prototype);
    Object.assign(hex, { session: { buffer, readOnly: saving ? null : "read-only" }, cursor: 1, anchor: null });
    hex.changed = () => {};
    hex.moveTo = () => {};
    hex.removeBytes(false);
    assert.deepEqual([...buffer.bytes()], [1, 2, 3]);
    assert.equal(buffer.dirty, false);
  }
});

test("text typed during the reloaded paged window stays unsaved", async () => {
  const tab = memoryTab({ kind: "paged", dirty: false, revision: 0, savedRevision: 0 });
  const app = fakeApp(tab, { state: EditorState.create({ doc: "disk" }) });
  const pending = deferred();
  const started = deferred();
  tab.paged = { firstLine: 0, cursorLine: () => 0, resetRevisions() {}, load: async () => { started.resolve(); await pending.promise; } };
  const oldOpen = backend.openPath;
  backend.openPath = async () => ({ kind: "paged", size: 3, mtime: 1 });
  try {
    const reloading = app.reload(tab);
    await started.promise;
    app.noteUserEdit(tab);
    pending.resolve();
    await reloading;
    assert.equal(tab.savedRevision, 0);
    assert.equal(tab.dirty, true);
  } finally { backend.openPath = oldOpen; }
});

test("growing a file into paged mode keeps edits made during the first window read", async () => {
  const tab = memoryTab({ dirty: false, revision: 0, savedRevision: 0 });
  const view = { state: EditorState.create({ doc: "old" }), scrollDOM: { scrollTop: 0, addEventListener() {}, removeEventListener() {} }, setState(state) { this.state = state; } };
  const app = fakeApp(tab, view);
  const pending = deferred();
  const started = deferred();
  const oldOpen = backend.openPath;
  const oldWindow = backend.pagedWindow;
  const oldClose = backend.pagedClose;
  let closed = false;
  backend.openPath = async () => ({ kind: "paged", size: 50 * 1024 * 1024, mtime: 1, lineCount: 1 });
  backend.pagedWindow = async () => { started.resolve(); return pending.promise; };
  backend.pagedClose = async () => { closed = true; };
  try {
    const reloading = app.reload(tab);
    await started.promise;
    view.state = EditorState.create({ doc: "new edit" });
    app.noteUserEdit(tab);
    pending.resolve({ text: "disk", firstLine: 0, count: 1, totalLines: 1 });
    await reloading;
    assert.equal(app.docText(tab), "new edit");
    assert.equal(tab.kind, "memory");
    assert.equal(tab.dirty, true);
    assert.equal(closed, true, "the unused memory map must not block saving");
  } finally { backend.openPath = oldOpen; backend.pagedWindow = oldWindow; backend.pagedClose = oldClose; }
});

test("closing keeps edits made during byte-recovery cleanup open", async () => {
  const { HexBuffer } = load("hexbuffer");
  for (const byteEdit of [false, true]) {
    const tab = memoryTab({ dirty: false, revision: 0, savedRevision: 0, hexRecoveryRevision: 1 });
    tab.hex = await HexBuffer.load(memSource(Uint8Array.from([1, 2, 3])));
    const app = fakeApp(tab, { state: EditorState.create({ doc: "old" }) });
    app.rememberClosed = () => assert.fail("new edits must stay open");
    const pending = deferred();
    const started = deferred();
    const oldDrop = backend.sessionDropHex;
    backend.sessionDropHex = () => { started.resolve(); return pending.promise; };
    try {
      const closing = app.closeTab(tab);
      await started.promise;
      if (byteEdit) { tab.hex.overwrite(0, Uint8Array.from([9])); app.noteHexChange(tab); }
      else { app.view.state = EditorState.create({ doc: "new edit" }); app.noteUserEdit(tab); }
      pending.resolve();
      assert.equal(await closing, false);
      assert.ok(app.tabs.includes(tab));
      assert.equal(tab.dirty, true);
    } finally { backend.sessionDropHex = oldDrop; }
  }
});

test("a failed first paged window leaves the memory tab and byte edits intact", async () => {
  const { HexBuffer } = load("hexbuffer");
  const tab = memoryTab({ hexView: true, revision: 0, savedRevision: 0 });
  tab.hex = await HexBuffer.load(memSource(Uint8Array.from([1, 2, 3])));
  tab.hex.overwrite(0, Uint8Array.from([9]));
  const buffer = tab.hex;
  const app = fakeApp(tab, { state: EditorState.create({ doc: "old text" }) });
  const oldOpen = backend.openPath;
  const oldWindow = backend.pagedWindow;
  const oldClose = backend.pagedClose;
  let closed = false;
  backend.openPath = async () => ({ kind: "paged", size: 50 * 1024 * 1024, mtime: 1, lineCount: 1 });
  backend.pagedWindow = async () => { throw new Error("cannot read window"); };
  backend.pagedClose = async () => { closed = true; };
  try {
    await assert.rejects(app.reload(tab), /cannot read window/);
    assert.equal(tab.kind, "memory");
    assert.equal(app.docText(tab), "old text");
    assert.equal(tab.hex, buffer);
    assert.equal(tab.dirty, true);
    assert.equal(closed, true);
  } finally { backend.openPath = oldOpen; backend.pagedWindow = oldWindow; backend.pagedClose = oldClose; }
});

test("discarding hex edits keeps newer edits made during recovery cleanup", async () => {
  const { HexBuffer } = load("hexbuffer");
  const tab = memoryTab({ hexView: true, revision: 0, savedRevision: 0, hexRecoveryRevision: 1 });
  tab.hex = await HexBuffer.load(memSource(Uint8Array.from([1, 2, 3])));
  tab.hex.overwrite(0, Uint8Array.from([9]));
  const buffer = tab.hex;
  const app = fakeApp(tab, { state: EditorState.create({ doc: "old" }) });
  const pending = deferred();
  const started = deferred();
  const oldDrop = backend.sessionDropHex;
  const oldConfirm = dialogs.confirm3;
  backend.sessionDropHex = () => { started.resolve(); return pending.promise; };
  dialogs.confirm3 = async () => "no";
  try {
    const switching = app.setViewMode(tab, "text");
    await started.promise;
    buffer.overwrite(1, Uint8Array.from([8]));
    app.noteHexChange(tab);
    pending.resolve();
    await switching;
    assert.equal(tab.hex, buffer);
    assert.equal(app.viewMode(tab), "hex");
    assert.deepEqual([...buffer.bytes()], [9, 8, 3]);
    assert.equal(tab.dirty, true);
  } finally { backend.sessionDropHex = oldDrop; dialogs.confirm3 = oldConfirm; }
});

test("successful hex discard switches to text and clears byte edits", async () => {
  const { HexBuffer } = load("hexbuffer");
  const tab = memoryTab({ hexView: true, revision: 0, savedRevision: 0, hexRecoveryRevision: 1 });
  tab.hex = await HexBuffer.load(memSource(Uint8Array.from([1, 2, 3])));
  tab.hex.overwrite(0, Uint8Array.from([9]));
  const app = fakeApp(tab, { state: EditorState.create({ doc: "old" }) });
  const oldConfirm = dialogs.confirm3;
  dialogs.confirm3 = async () => "no";
  try {
    await app.setViewMode(tab, "text");
    assert.equal(app.viewMode(tab), "text");
    assert.equal(tab.hex, undefined);
    assert.equal(tab.dirty, false);
  } finally { dialogs.confirm3 = oldConfirm; }
});

test("paged reload keeps byte edits made while opening the original", async () => {
  const { HexBuffer } = load("hexbuffer");
  const tab = memoryTab({ kind: "paged", hexView: true, dirty: false, revision: 0, savedRevision: 0, paged: {} });
  tab.hex = await HexBuffer.load(memSource(Uint8Array.from([1, 2, 3])));
  const buffer = tab.hex;
  const app = fakeApp(tab, { state: EditorState.create({ doc: "old" }) });
  const pending = deferred();
  const oldOpen = backend.openPath;
  backend.openPath = () => pending.promise;
  try {
    const reloading = app.reload(tab);
    buffer.overwrite(0, Uint8Array.from([9]));
    app.noteHexChange(tab);
    pending.resolve({ kind: "paged", size: 3, mtime: 1 });
    await reloading;
    assert.equal(tab.hex, buffer);
    assert.equal(tab.hex.byteAt(0), 9);
    assert.equal(tab.dirty, true);
  } finally { backend.openPath = oldOpen; }
});

test("copying an unaligned 16 MiB hex selection preserves bytes despite cache eviction", async () => {
  const { HexBuffer } = load("hexbuffer");
  const { HexView } = load("ui/hexview");
  const count = 16 * 1024 * 1024;
  const buffer = await HexBuffer.load({ size: count + 2, read: async (o, len) => new Uint8Array(len).fill(65) });
  await buffer.ready(0, 16);
  buffer.overwrite(5, Uint8Array.from([66]));
  const hex = Object.create(HexView.prototype);
  Object.assign(hex, { session: { buffer, readOnly: null }, cursor: count, anchor: 1, pane: "ascii" });
  const oldWrite = clipboard.writeClipboard;
  let copied;
  clipboard.writeClipboard = async (text) => { copied = { length: text.length, first: text[0], patched: text[4], last: text.at(-1) }; };
  try {
    await hex.copy();
    assert.deepEqual(copied, { length: count, first: "A", patched: "B", last: "A" });
  } finally { clipboard.writeClipboard = oldWrite; }
});

test("hex ArrowDown keeps its byte on the last partial auto-sized row", async () => {
  const { HexBuffer } = load("hexbuffer");
  const { HexView } = load("ui/hexview");
  const buffer = await HexBuffer.load(memSource(new Uint8Array(35)), 0);
  const hex = Object.create(HexView.prototype);
  Object.assign(hex, { session: { buffer, readOnly: null }, rowBytes: 24, cursor: 25, rowHeight: 20, scroller: { clientHeight: 100 } });
  let moved = false;
  hex.moveTo = () => { moved = true; };
  hex.userMoved = () => {};
  hex.onKey({ key: "ArrowDown", preventDefault() {}, stopPropagation() {} });
  assert.equal(moved, false);
  assert.equal(hex.cursor, 25);
});

test("restored clean read-only tab enforces read-only state and passes saved encoding to openPath", async () => {
  const openCalls = [];
  const oldOpen = backend.openPath;
  const oldLoadBuf = backend.sessionLoadBuffer;
  backend.openPath = async (id, p, paged, encoding) => {
    openCalls.push({ id, p, paged, encoding });
    return { kind: "memory", path: p, name: "a.txt", encoding: "Windows-1252", eol: "LF", size: 3, mtime: 42, text: "abc" };
  };
  backend.sessionLoadBuffer = async () => null;
  try {
    const app = Object.create(App.prototype);
    app.tabs = [];
    app.panes = [{ tab: null, view: { state: EditorState.create({ doc: "" }), setState() {}, dispatch() {}, focus() {}, scrollDOM: { scrollTop: 0 }, requestMeasure() {} } }];
    app.focused = 0;
    app.view = app.panes[0].view;
    app.active = null;
    app.splitOn = false;
    app.listeners = { tabs: new Set(), active: new Set(), status: new Set(), doc: new Set() };
    app.emit = () => {};
    app.scheduleSessionSave = () => {};
    app.applyLanguage = async () => {};
    app.buildState = (_tab, doc) => EditorState.create({ doc });
    const appliedReadOnly = [];
    app.applyReadOnly = (t) => appliedReadOnly.push({ id: t.id, readOnly: t.readOnly });
    const tab = await app.restoreTab({
      id: "t-ro",
      path: "C:/notes/a.txt",
      encoding: "Windows-1252",
      eol: "CRLF",
      readOnly: true,
      dirty: false,
      cursor: 0,
      scrollTop: 0,
      livePreview: false,
    });
    assert.ok(tab);
    assert.equal(openCalls.length, 1);
    assert.equal(openCalls[0].encoding, "Windows-1252");
    assert.equal(tab.readOnly, true);
    assert.equal(tab.eol, "LF", "clean restored file must keep the line ending read from disk");
    assert.ok(appliedReadOnly.some((x) => x.id === tab.id && x.readOnly === true));
  } finally {
    backend.openPath = oldOpen;
    backend.sessionLoadBuffer = oldLoadBuf;
  }
});

test("paged save passes external acknowledgement and Save As allows overwriting", async () => {
  const calls = [];
  const oldPagedSave = backend.pagedSave;
  const oldDropEdits = backend.pagedDropEdits;
  backend.pagedSave = async (id, target, overwrite, expected) => {
    calls.push({ id, target, overwrite, expected });
    return { path: target ?? "C:/big.log", name: target ? "copy.log" : "big.log", mtime: 999, size: 100 };
  };
  backend.pagedDropEdits = async () => {};
  try {
    const tab = memoryTab({
      kind: "paged",
      path: "C:/big.log",
      name: "big.log",
      externalAck: 777,
      paged: { commit: async () => {} },
    });
    const app = fakeApp(tab, { state: EditorState.create({ doc: "x" }) });
    await app.writeTab(tab, tab.path, false);
    assert.deepEqual(calls[0], { id: tab.id, target: undefined, overwrite: false, expected: 777 });
    tab.externalAck = 888;
    await app.writeTab(tab, "C:/copy.log", true);
    assert.deepEqual(calls[1], { id: tab.id, target: "C:/copy.log", overwrite: true, expected: null });
  } finally {
    backend.pagedSave = oldPagedSave;
    backend.pagedDropEdits = oldDropEdits;
  }
});

test("failed UTF-8 retry after unrepresentable encoding restores previous encoding", async () => {
  const { E_UNREPRESENTABLE } = load("backend-consts");
  const oldConfirm = dialogs.confirm3;
  dialogs.confirm3 = async () => "yes"; // Save as UTF-8
  try {
    const tab = memoryTab({ encoding: "Windows-1252" });
    const app = fakeApp(tab, { state: EditorState.create({ doc: "日本語" }) });
    let encodingDuringRetry;
    app.writeTab = async (t) => {
      encodingDuringRetry = t.encoding;
      return false;
    };
    const ok = await app.handleSaveError(tab, tab.path, false, new Error(E_UNREPRESENTABLE + "Windows-1252"));
    assert.equal(ok, false);
    assert.equal(encodingDuringRetry, "UTF-8");
    assert.equal(tab.encoding, "Windows-1252");
  } finally {
    dialogs.confirm3 = oldConfirm;
  }
});

test("changing line endings on a paged tab schedules recovery log storage", async () => {
  const oldEol = backend.pagedSetEol;
  const oldStore = backend.pagedStoreEdits;
  const eolCalls = [];
  const storedIds = [];
  backend.pagedSetEol = async (id, eol) => eolCalls.push([id, eol]);
  backend.pagedStoreEdits = async (id) => storedIds.push(id);
  try {
    const tab = memoryTab({ kind: "paged", eol: "CRLF", paged: { commit: async () => {} } });
    const app = fakeApp(tab, { state: EditorState.create({ doc: "a" }), dispatch() {} });
    await app.setEol(tab, "LF");
    assert.deepEqual(eolCalls, [[tab.id, "LF"]]);
    assert.deepEqual(storedIds, [tab.id]);
    assert.equal(tab.eol, "LF");
    assert.equal(tab.dirty, true);
  } finally {
    backend.pagedSetEol = oldEol;
    backend.pagedStoreEdits = oldStore;
  }
});

test("follow mode updates head fingerprint on growth and reloads into paged mode at 48 MiB", async () => {
  const oldTailCheck = backend.tailCheck;
  let reloaded = false;
  let call = 0;
  backend.tailCheck = async () => {
    call++;
    if (call === 1) {
      return { status: "appended", offset: 120, mtime: 10, text: "line2\n", headHash: 5555, headLen: 120 };
    }
    return { status: "appended", offset: 48 * 1024 * 1024, mtime: 11, text: "more\n", headHash: 5555, headLen: 65536 };
  };
  try {
    const tab = memoryTab({
      dirty: false,
      revision: 0,
      savedRevision: 0,
      tail: { offset: 0, headHash: 0, headLen: 0, paused: false, pending: "", timer: undefined, busy: false, missing: false },
    });
    const view = {
      state: EditorState.create({ doc: "" }),
      scrollDOM: { scrollTop: 0, scrollHeight: 100, clientHeight: 100 },
      dispatch(spec) {
        this.state = this.state.update(spec).state;
      },
    };
    const app = fakeApp(tab, view);
    app.reload = async () => {
      reloaded = true;
    };
    await app.pollTail(tab);
    assert.equal(tab.tail.headHash, 5555);
    assert.equal(tab.tail.headLen, 120);
    assert.equal(reloaded, false);
    await app.pollTail(tab);
    assert.equal(reloaded, true);
  } finally {
    backend.tailCheck = oldTailCheck;
  }
});

test("clipboard paste applies clipboardInputFilter and cut aborts when editor state changes during copy", async () => {
  const { pagedLineExtensions } = load("paged");
  const realClipboard = load("clipboard");
  const oldRead = clipboard.readText;
  const oldWrite = clipboard.writeText;
  try {
    clipboard.readText = async () => "alpha\r\nbeta\rgamma";
    let state = EditorState.create({ doc: "", extensions: pagedLineExtensions });
    const view = {
      get state() {
        return state;
      },
      dispatch(spec) {
        state = state.update(spec).state;
      },
      focus() {},
    };
    await realClipboard.pasteClipboard(view);
    assert.equal(state.doc.toString(), "alpha\nbeta\ngamma");

    const pending = deferred();
    clipboard.writeText = async () => pending.promise;
    state = EditorState.create({ doc: "hello world", selection: { anchor: 0, head: 5 } });
    const cutPromise = realClipboard.copySelection(view, true);
    state = state.update({ changes: { from: 0, to: 11, insert: "replaced" } }).state;
    pending.resolve();
    await cutPromise;
    assert.equal(state.doc.toString(), "replaced", "cut must not delete from a changed editor state");
  } finally {
    clipboard.readText = oldRead;
    clipboard.writeText = oldWrite;
  }
});

test("removing bookmarked lines handles adjacent trailing lines without overlapping change error", () => {
  const { buildCommands } = load("commands");
  const { bookmarkField, toggleBookmarkAt } = load("bookmarks");
  const runCase = (doc, lines) => {
    let state = EditorState.create({ doc, extensions: [bookmarkField] });
    for (const ln of lines) {
      state = state.update({ effects: toggleBookmarkAt.of(state.doc.line(ln).from) }).state;
    }
    const view = {
      get state() {
        return state;
      },
      dispatch(spec) {
        state = state.update(spec).state;
      },
    };
    const app = fakeApp({ kind: "memory", readOnly: false }, view);
    const cmds = buildCommands(app, {}, {});
    cmds.find((c) => c.id === "bookmark.removeLines").run();
    return state.doc.toString();
  };
  assert.equal(runCase("one\ntwo\nthree", [2, 3]), "one");
  assert.equal(runCase("one\ntwo\nthree", [1, 2, 3]), "");
  assert.equal(runCase("one\ntwo\nthree\nfour", [1, 3, 4]), "two");
});

test("numeric sort handles non-numeric lines without corrupting comparator order", () => {
  const { buildCommands } = load("commands");
  let state = EditorState.create({ doc: "10\nbeta\n2\nalpha\n-1" });
  const view = {
    get state() {
      return state;
    },
    dispatch(spec) {
      state = state.update(spec).state;
    },
  };
  const app = fakeApp({ kind: "memory", readOnly: false }, view);
  const cmds = buildCommands(app, {}, {});
  cmds.find((c) => c.id === "edit.sortNum").run();
  assert.equal(state.doc.toString(), "-1\n2\n10\nalpha\nbeta");
});

test("regex replacement decodes backslash escape sequences matching the Rust engine", () => {
  const { replacementAt } = load("replace");
  const text = "foo=bar";
  const regexQuery = new SearchQuery({ search: "(\\w+)=(\\w+)", regexp: true, literal: false, replace: "$1\\n\\t$2\\\\end" });
  assert.equal(replacementAt(regexQuery, text, 0, text.length), "foo\n\tbar\\end");
  const literalQuery = new SearchQuery({ search: "foo=bar", regexp: false, literal: true, replace: "a\\nb\\tc" });
  assert.equal(replacementAt(literalQuery, text, 0, text.length), "a\\nb\\tc");
  // CRLF escape at EOF maps selection cleanly after CodeMirror normalizes CRLF to LF.
  const crlfQuery = new SearchQuery({ search: "abc", regexp: true, literal: false, replace: "a\\r\\nb" });
  const state = EditorState.create({ doc: "abc" });
  const rep = replacementAt(crlfQuery, state.doc.toString(), 0, 3);
  const changes = state.changes({ from: 0, to: 3, insert: rep });
  const next = state.update({ changes, selection: { anchor: changes.mapPos(3, 1) } }).state;
  assert.equal(next.doc.toString(), "a\nb");
  assert.equal(next.selection.main.head, 3);
});

test("settings validation rejects out-of-range numbers, floats on integer keys, invalid enums, prototype keys and bad macros", () => {
  const real = load("settings");
  const raw = JSON.parse(
    '{"tabSize":0,"fontSize":14.5,"pagedWindowLines":1000.5,"previewMaxWidth":0,"defaultEol":"BAD","language":"fr","keymapPreset":"vim","sidebarTab":"other","keyOverrides":{"__proto__":"Ctrl+A","file.save":123,"file.open":"Ctrl+O"},"macros":[{"name":"ok","steps":[{"type":"cmd","id":"file.save"},{"type":"text","text":"hi"}]},{"name":123,"steps":[]},{"name":"badstep","steps":[{"type":"bogus"}]}]}'
  );
  const v = real.validSettings(raw);
  assert.equal(v.tabSize, undefined);
  assert.equal(v.fontSize, undefined);
  assert.equal(v.pagedWindowLines, undefined);
  assert.equal(v.previewMaxWidth, 0, "0 means full width and must be allowed");
  assert.equal(v.defaultEol, undefined);
  assert.equal(v.language, undefined);
  assert.equal(v.keymapPreset, undefined);
  assert.equal(v.sidebarTab, undefined);
  assert.deepEqual(v.keyOverrides, { "file.open": "Ctrl+O" });
  assert.equal(Object.prototype.hasOwnProperty.call(v.keyOverrides, "__proto__"), false);
  assert.deepEqual(v.macros, [{ name: "ok", steps: [{ type: "cmd", id: "file.save" }, { type: "text", text: "hi" }] }]);
});

test("i18n interpolation does not expand dollar replacement patterns in substituted values", () => {
  const realI18n = load("i18n");
  assert.equal(realI18n.t("File {name} saved", { name: "$& $1 $$" }), "File $& $1 $$ saved");
});

test("paged gotoLine and multi-line selectMatch handle capped windows and multi-line ranges", async () => {
  const oldWin = backend.pagedWindow;
  const loadedStarts = [];
  backend.pagedWindow = async (_id, firstLine) => {
    loadedStarts.push(firstLine);
    if (firstLine === 0) {
      return { text: "l0\nl1\n", firstLine: 0, count: 2, totalLines: 500, truncated: false, lossy: false };
    }
    return { text: "abcde\nfghij\nklmno\n", firstLine, count: 3, totalLines: 500, truncated: false, lossy: false };
  };
  try {
    const holder = { state: EditorState.create({ doc: "" }) };
    const ctrl = new PagedController("p-nav", 500, pagedHost(holder));
    await ctrl.gotoLine(100);
    assert.equal(ctrl.firstLine, 100);
    assert.deepEqual(loadedStarts, [0, 100]);

    await ctrl.selectMatch({ line: 100, col: 2, endLine: 102, endCol: 3, len: 13, offset: 0 });
    const sel = holder.state.selection.main;
    assert.equal(holder.state.sliceDoc(sel.from, sel.to), "cde\nfghij\nklm");
  } finally {
    backend.pagedWindow = oldWin;
  }
});

test("hex raw snapshot round-trip and writeHexNow uses hexStamp mtime and preserves encoding on reopenPaged", async () => {
  const { HexBuffer } = load("hexbuffer");
  const fixedBuf = await HexBuffer.load(memSource(Uint8Array.from([1, 2, 3])), 0);
  assert.equal(fixedBuf.overwrite(3, Uint8Array.from([9])), 0);
  assert.equal(fixedBuf.canUndo, false, "zero-byte overwrite at EOF must not push an undo entry");

  const buf = await HexBuffer.load(memSource(Uint8Array.from([1, 2, 3])));
  buf.insert(3, Uint8Array.from([4, 5]));
  const rawSnap = buf.rawSnapshot();
  assert.ok(rawSnap);
  assert.equal(rawSnap.meta.bytesFile, true);
  assert.deepEqual([...rawSnap.raw], [1, 2, 3, 4, 5]);
  const restored = await HexBuffer.restore(rawSnap.meta, memSource(Uint8Array.from([1, 2, 3])), rawSnap.raw);
  assert.deepEqual([...restored.bytes()], [1, 2, 3, 4, 5]);

  const oldStamp = backend.hexSourceStamp;
  const oldWrite = backend.writeBytes;
  const oldOpen = backend.openPath;
  let capturedMtime;
  let reopenedEncoding;
  backend.hexSourceStamp = async () => ({ size: 3, mtime: 777, headHash: 1, headLen: 3, tailHash: 1, tailLen: 3 });
  backend.writeBytes = async (_p, _b, expectedMtime) => {
    capturedMtime = expectedMtime;
    throw new Error("stop after check");
  };
  backend.openPath = async (_id, _p, _paged, encoding) => {
    reopenedEncoding = encoding;
    return { kind: "paged", lineCount: 1 };
  };
  try {
    const tab = memoryTab({
      kind: "paged",
      encoding: "Windows-1252",
      mtime: 111,
      hexStamp: { size: 3, mtime: 777, headHash: 1, headLen: 3, tailHash: 1, tailLen: 3 },
      hex: restored,
      revision: 0,
      savedRevision: 0,
      paged: { firstLine: 0, totalLines: 1, cursorLine: () => 0, resetRevisions() {}, load: async () => {} },
    });
    const app = fakeApp(tab, { state: EditorState.create({ doc: "abc" }) });
    const oldClose = backend.pagedClose;
    backend.pagedClose = async () => {};
    try {
      assert.equal(await app.writeHexNow(tab, tab.path, false), false);
      assert.equal(capturedMtime, 777);
      assert.equal(reopenedEncoding, "Windows-1252");
    } finally {
      backend.pagedClose = oldClose;
    }
  } finally {
    backend.hexSourceStamp = oldStamp;
    backend.writeBytes = oldWrite;
    backend.openPath = oldOpen;
  }
});

test("bomless UTF-16 byte mapping reports zero BOM bytes and maps UTF-16 code units", () => {
  const { createByteMap } = load("bytemap");
  const doc = EditorState.create({ doc: "AB" }).doc;
  const noBomLe = createByteMap(doc, "UTF-16LE-NOBOM", "LF", 4);
  assert.ok(noBomLe);
  assert.equal(noBomLe.toByte(0), 0);
  assert.equal(noBomLe.toByte(1), 2);
  assert.equal(noBomLe.toPos(2), 1);
  assert.equal(createByteMap(doc, "UTF-16LE-NOBOM", "LF", 6), null, "BOM-less UTF-16 must not accept a 2-byte BOM size");
  const withBom = createByteMap(doc, "UTF-16LE", "LF", 6);
  assert.ok(withBom);
  assert.equal(withBom.toByte(0), 2);
});

test("flushSettings writes pending debounced settings, awaits in-flight saves and retries after failures", async () => {
  const real = load("settings");
  const oldSave = backend.settingsSave;
  const oldSetTimeout = global.window.setTimeout;
  let savedCount = 0;
  let timerCb = null;
  global.window.setTimeout = (cb) => {
    timerCb = cb;
    return 1;
  };
  backend.settingsSave = async () => {
    savedCount++;
  };
  try {
    real.updateSettings({ tabSize: 2 }, { silent: true });
    assert.equal(savedCount, 0);
    await real.flushSettings();
    assert.equal(savedCount, 1);
    await real.flushSettings();
    assert.equal(savedCount, 1, "flushing again without changes is a no-op");

    // In-flight debounced save must be awaited by flushSettings.
    const inflight = deferred();
    let finished = false;
    backend.settingsSave = async () => {
      savedCount++;
      await inflight.promise;
      finished = true;
    };
    real.updateSettings({ tabSize: 4 }, { silent: true });
    timerCb();
    const waitFlush = real.flushSettings();
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(finished, false);
    inflight.resolve();
    await waitFlush;
    assert.equal(finished, true);

    // Failed flush must keep settings dirty so a subsequent retry saves.
    let failOnce = true;
    backend.settingsSave = async () => {
      savedCount++;
      if (failOnce) {
        failOnce = false;
        throw new Error("disk busy");
      }
    };
    real.updateSettings({ tabSize: 8 }, { silent: true });
    await assert.rejects(real.flushSettings(), /disk busy/);
    const beforeRetry = savedCount;
    await real.flushSettings();
    assert.equal(savedCount, beforeRetry + 1);
  } finally {
    backend.settingsSave = oldSave;
    global.window.setTimeout = oldSetTimeout;
  }
});

test("hex paste preloads chunks from the selection start rather than the trailing cursor", async () => {
  const { HexBuffer } = load("hexbuffer");
  const { HexView } = load("ui/hexview");
  const buffer = await HexBuffer.load(memSource(new Uint8Array(64)));
  const readyCalls = [];
  const origReady = buffer.ready.bind(buffer);
  buffer.ready = async (from, to) => {
    readyCalls.push([from, to]);
    return origReady(from, to);
  };
  const hex = Object.create(HexView.prototype);
  Object.assign(hex, {
    session: { buffer, readOnly: null },
    cursor: 20,
    anchor: 10,
    pane: "hex",
    insertMode: false,
  });
  hex.changed = () => {};
  hex.moveTo = () => {};
  const oldRead = clipboard.readText;
  clipboard.readText = async () => "AA BB CC";
  try {
    await hex.paste();
    assert.deepEqual(readyCalls, [[10, 13]]);
  } finally {
    clipboard.readText = oldRead;
  }
});

test("toggling Markdown Live Preview on a plain-text tab switches it to Markdown and turns preview on", async () => {
  const tab = memoryTab({ path: null, untitled: 1, name: "new 1", languageName: null, livePreview: true });
  const dispatched = [];
  const app = fakeApp(tab, {
    state: EditorState.create({ doc: "# Heading\n\n**bold**" }),
    dispatch(spec) {
      dispatched.push(spec);
    },
  });
  delete app.applyLanguage;
  await app.toggleLivePreview(tab);
  assert.equal(tab.languageName, "Markdown");
  assert.equal(tab.livePreview, true);
  assert.equal(dispatched.length, 1);
  assert.deepEqual(dispatched[0].effects, [{ language: ["Markdown"] }, { livePreview: ["live-preview-ext"] }]);
  // Toggling again while already in Markdown switches to Source view.
  await app.toggleLivePreview(tab);
  assert.equal(tab.languageName, "Markdown");
  assert.equal(tab.livePreview, false);
  assert.deepEqual(dispatched[1].effects, { livePreview: [] });
  // Toggling once more re-enables Live Preview.
  await app.toggleLivePreview(tab);
  assert.equal(tab.livePreview, true);
  assert.deepEqual(dispatched[2].effects, { livePreview: ["live-preview-ext"] });
});

test("openFiles releases pre-opened file handles even when the file is already open", async () => {
  const released = [];
  const oldRelease = backend.releasePreopened;
  backend.releasePreopened = async (paths) => {
    released.push(paths);
  };
  try {
    const tab = memoryTab({ path: "C:/notes/already.txt", name: "already.txt" });
    const app = fakeApp(tab, { state: EditorState.create({ doc: "hi" }) });
    app.activate = () => {};
    await app.openFiles(["C:/notes/already.txt"]);
    assert.deepEqual(released, [["C:/notes/already.txt"]]);
  } finally {
    backend.releasePreopened = oldRelease;
  }
});

(async () => {
  let failures = 0;
  for (const [name, fn] of tests) {
    try {
      await fn();
      console.log("PASS", name);
    } catch (e) {
      failures++;
      console.log("FAIL", name, "\n ", e && e.message);
    }
  }
  console.log(`${tests.length} frontend tests: ${failures} failed`);
  process.exitCode = failures ? 1 : 0;
})();
