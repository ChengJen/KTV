// content.js: InnerTube requests must follow the account the tab is using.
import assert from "node:assert";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const code = readFileSync(new URL("../extension/content.js", import.meta.url), "utf8");

// Runs the real content script against a fake youtube.com page and returns
// the headers of the request it sends.
async function headersFor(ytcfg) {
  const listeners = [];
  let sent = null;
  vm.runInNewContext(code, {
    window: {},
    URL,
    TextEncoder,
    crypto,
    location: { href: "https://www.youtube.com/" },
    setInterval: () => 0,
    clearInterval: () => {},
    setTimeout: () => 0,
    document: {
      title: "YouTube",
      cookie: "SAPISID=fake-sapisid",
      scripts: [
        { textContent: `ytcfg.set(${JSON.stringify({ INNERTUBE_API_KEY: "key", ...ytcfg })});` },
      ],
      querySelector: () => null,
      addEventListener: () => {},
    },
    chrome: {
      runtime: {
        id: "test",
        sendMessage: async () => {},
        onMessage: { addListener: (fn) => listeners.push(fn) },
      },
    },
    fetch: async (_url, options) => {
      sent = options.headers;
      return { ok: true, status: 200, text: async () => "{}" };
    },
  });
  await new Promise((resolve) => {
    for (const listener of listeners) {
      listener({ type: "yt-api", endpoint: "browse" }, {}, resolve);
    }
  });
  return sent;
}

// Second signed-in account.
let headers = await headersFor({ SESSION_INDEX: "1" });
assert.equal(headers["X-Goog-AuthUser"], "1");
assert.equal("X-Goog-PageId" in headers, false);

// Brand account (channel) under the third signed-in account.
headers = await headersFor({ SESSION_INDEX: "2", DELEGATED_SESSION_ID: "123456789012345678901" });
assert.equal(headers["X-Goog-AuthUser"], "2");
assert.equal(headers["X-Goog-PageId"], "123456789012345678901");

// Page config without account fields: keep the previous default.
headers = await headersFor({});
assert.equal(headers["X-Goog-AuthUser"], "0");
assert.equal("X-Goog-PageId" in headers, false);

console.log("CONTENT AUTH TESTS PASSED");
