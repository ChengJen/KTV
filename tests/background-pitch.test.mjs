// background.js: pitch state must survive a service worker restart, and only a
// missing activeTab grant may be reported as "waiting for permission".
import assert from "node:assert";

const NOT_INVOKED =
  "Extension has not been invoked for the current page (see activeTab permission). Chrome pages cannot be captured.";
const ACTIVE_STREAM = "Cannot capture a tab with an active stream.";
const tab = { id: 7, windowId: 1, url: "https://www.youtube.com/watch?v=T9WGNrCjbLA" };

// Fake browser: everything here outlives the service worker, like the real one.
function createBrowser() {
  const browser = {
    granted: true,
    capturing: false,
    hasDocument: false,
    captureError: null,
    semitones: null,
    state: null,
    listeners: {},
  };
  const event = (name) => ({ addListener: (fn) => { browser.listeners[name] = fn; } });
  const storageArea = () => {
    const data = {};
    return {
      get: async () => structuredClone(data),
      set: async (patch) => { Object.assign(data, structuredClone(patch)); },
    };
  };
  browser.chrome = {
    storage: { local: storageArea(), session: storageArea() },
    action: { onClicked: event("clicked") },
    sidePanel: { open: async () => {} },
    tabs: {
      get: async () => tab,
      query: async () => [tab],
      onRemoved: event("removed"),
      onUpdated: event("updated"),
      onActivated: event("activated"),
    },
    tabCapture: {
      getMediaStreamId: async () => {
        if (!browser.granted) throw new Error(NOT_INVOKED);
        if (browser.capturing) throw new Error(ACTIVE_STREAM);
        return "stream-id";
      },
    },
    offscreen: {
      hasDocument: async () => browser.hasDocument,
      createDocument: async () => { browser.hasDocument = true; },
      closeDocument: async () => {
        browser.hasDocument = false;
        browser.capturing = false;
      },
    },
    runtime: {
      onMessage: event("message"),
      sendMessage: async (message) => {
        if (message.target !== "offscreen") {
          browser.state = message.state;
          return undefined;
        }
        if (message.type === "capture-start") {
          if (browser.captureError) return { ok: false, error: browser.captureError };
          browser.capturing = true;
          browser.semitones = message.semitones;
        }
        if (message.type === "pitch-set") browser.semitones = message.semitones;
        return { ok: true };
      },
    },
  };
  return browser;
}

let workerCount = 0;
// Loads a fresh copy of background.js, as the browser does after stopping it.
async function startWorker(browser) {
  globalThis.chrome = browser.chrome;
  await import(`../extension/background.js?worker=${++workerCount}`);
}
const send = (browser, message, sender = {}) =>
  new Promise((resolve) => browser.listeners.message(message, sender, resolve));
const settle = () => new Promise((resolve) => setTimeout(resolve, 50));

// Restarted while capturing: still active, still controllable, song still known.
let browser = createBrowser();
await startWorker(browser);
await send(browser, {
  type: "player-state",
  state: { videoId: "T9WGNrCjbLA", title: "測試歌曲", paused: false },
}, { tab });
assert.equal((await send(browser, { type: "pitch-enable" })).ok, true);
await startWorker(browser);
browser.listeners.activated();
await settle();
assert.equal(browser.state.pitch.active, true);
assert.equal(browser.state.current?.title, "測試歌曲");
assert.equal((await send(browser, { type: "pitch-enable" })).ok, true);
await send(browser, { type: "pitch-set", semitones: 2 });
assert.equal(browser.semitones, 2);
await send(browser, { type: "pitch-disable" });
assert.equal(browser.capturing, false);

// Leftover capture nobody remembers: cleaned up, so enabling works again.
browser = createBrowser();
browser.hasDocument = true;
browser.capturing = true;
await startWorker(browser);
assert.equal((await send(browser, { type: "pitch-enable" })).ok, true);

// Capture vanished while the worker was stopped: not reported as active.
browser = createBrowser();
await startWorker(browser);
await send(browser, { type: "pitch-enable" });
await browser.chrome.offscreen.closeDocument();
await startWorker(browser);
browser.listeners.activated();
await settle();
assert.equal(browser.state.pitch.active, false);

// Waiting for permission, restarted, then the toolbar icon is clicked.
browser = createBrowser();
browser.granted = false;
await startWorker(browser);
assert.equal((await send(browser, { type: "pitch-enable" })).pending, true);
await startWorker(browser);
browser.granted = true;
browser.listeners.clicked(tab);
await settle();
assert.equal(browser.state.pitch.active, true);
assert.equal(browser.state.pitch.pending, false);

// Any other failure shows its real reason instead of "waiting".
for (const setUp of [
  (b) => { b.capturing = true; return ACTIVE_STREAM; },
  (b) => { b.captureError = "Permission denied"; return "Permission denied"; },
]) {
  browser = createBrowser();
  await startWorker(browser);
  const reason = setUp(browser);
  const res = await send(browser, { type: "pitch-enable" });
  assert.equal(res.ok, false);
  assert.ok(!res.pending, `reported as waiting: ${reason}`);
  assert.ok(res.error.includes(reason), res.error);
  assert.equal(browser.state.pitch.pending, false);
}

// Two quick presses share one attempt.
browser = createBrowser();
await startWorker(browser);
const both = await Promise.all([
  send(browser, { type: "pitch-enable" }),
  send(browser, { type: "pitch-enable" }),
]);
assert.deepEqual(both.map((r) => r.ok), [true, true]);

console.log("BACKGROUND PITCH TESTS PASSED");
