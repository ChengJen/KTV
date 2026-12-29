// Node tests: lib helpers + SoundTouch worklet DSP (sine-wave pitch check).
import assert from "node:assert";
import { readFileSync } from "node:fs";
import {
  buildSearchQuery,
  clampSemitones,
  extractVideoId,
  parseSearchHtml,
} from "../extension/lib.js";
import "./background-pitch.test.mjs";

// --- extractVideoId ---
assert.equal(extractVideoId("https://www.youtube.com/watch?v=T9WGNrCjbLA"), "T9WGNrCjbLA");
assert.equal(extractVideoId("https://youtu.be/T9WGNrCjbLA?t=3"), "T9WGNrCjbLA");
assert.equal(extractVideoId("https://www.youtube.com/shorts/T9WGNrCjbLA"), "T9WGNrCjbLA");
assert.equal(extractVideoId("沒有用的年輕人"), null);
assert.equal(extractVideoId("https://example.com/watch?v=T9WGNrCjbLA"), null);

// --- search query ---
assert.equal(buildSearchQuery("沒有用的年輕人", true), "沒有用的年輕人 KTV 伴奏");
assert.equal(buildSearchQuery("甲乙丙丁 KTV", true), "甲乙丙丁 KTV");
assert.equal(buildSearchQuery("甲乙丙丁", false), "甲乙丙丁");

// --- clamp ---
assert.equal(clampSemitones(-9), -6);
assert.equal(clampSemitones(3), 3);
assert.equal(clampSemitones("x"), 0);

// --- search HTML parsing (fixture shaped like real ytInitialData) ---
const fixtureData = {
  contents: {
    twoColumnSearchResultsRenderer: {
      primaryContents: {
        sectionListRenderer: {
          contents: [
            {
              itemSectionRenderer: {
                contents: [
                  {
                    videoRenderer: {
                      videoId: "T9WGNrCjbLA",
                      title: { runs: [{ text: "甲乙丙丁~李佳薇『練唱KTV純伴奏音樂字幕』" }] },
                      ownerText: { runs: [{ text: "MiaKo lin" }] },
                      lengthText: { simpleText: "3:30" },
                      thumbnail: { thumbnails: [{ url: "https://i.ytimg.com/a.jpg" }] },
                    },
                  },
                  { shelfRenderer: { title: { simpleText: "相關" } } },
                  {
                    videoRenderer: {
                      videoId: "abcdefghijk",
                      title: { runs: [{ text: "好樂團 GoodBand - 他們說我是沒有用的年輕人 KTV" }] },
                      ownerText: { runs: [{ text: "KTV頻道" }] },
                      lengthText: { simpleText: "4:05" },
                      thumbnail: { thumbnails: [] },
                    },
                  },
                  // duplicate of the first video must be de-duplicated
                  { videoRenderer: { videoId: "T9WGNrCjbLA", title: { runs: [{ text: "dup" }] } } },
                ],
              },
            },
          ],
        },
      },
    },
  },
};
const html = `<html><script>var ytInitialData = ${JSON.stringify(fixtureData)};</script><script>var x="};</script>";</script></html>`;
const results = parseSearchHtml(html);
assert.equal(results.length, 2);
assert.equal(results[0].title, "甲乙丙丁~李佳薇『練唱KTV純伴奏音樂字幕』");
assert.equal(results[0].channel, "MiaKo lin");
assert.equal(results[0].durationText, "3:30");
assert.equal(results[1].videoId, "abcdefghijk");
assert.deepEqual(parseSearchHtml("<html>no data</html>"), []);

// --- SoundTouch worklet DSP: 440 Hz sine, pitch-shifted, measure frequency ---
const processorCode = readFileSync(
  new URL("../extension/vendor/soundtouch-processor.js", import.meta.url),
  "utf8"
);

function measureShiftedFrequency(semitones, inputHz = 440, sampleRate = 48000) {
  let ProcessorClass = null;
  const sandboxGlobals = {
    sampleRate,
    AudioWorkletProcessor: class {
      constructor() {
        this.port = { postMessage() {}, onmessage: null };
      }
    },
    registerProcessor: (_name, cls) => { ProcessorClass = cls; },
  };
  const run = new Function(
    "sampleRate", "AudioWorkletProcessor", "registerProcessor",
    processorCode
  );
  run(sandboxGlobals.sampleRate, sandboxGlobals.AudioWorkletProcessor, sandboxGlobals.registerProcessor);
  assert.ok(ProcessorClass, "processor registered");

  const proc = new ProcessorClass({ processorOptions: {} });
  const block = 128;
  const totalBlocks = Math.floor((sampleRate * 3) / block); // 3 seconds
  const output = [];
  let phase = 0;
  for (let b = 0; b < totalBlocks; b++) {
    const left = new Float32Array(block);
    const right = new Float32Array(block);
    for (let i = 0; i < block; i++) {
      const v = 0.5 * Math.sin(phase);
      phase += (2 * Math.PI * inputHz) / sampleRate;
      left[i] = v;
      right[i] = v;
    }
    const outL = new Float32Array(block);
    const outR = new Float32Array(block);
    proc.process(
      [[left, right]],
      [[outL, outR]],
      {
        pitch: new Float32Array([1]),
        pitchSemitones: new Float32Array([semitones]),
        playbackRate: new Float32Array([1]),
      }
    );
    output.push(...outL);
  }
  // Measure over the last second (after warm-up) via zero crossings.
  const tail = output.slice(-sampleRate);
  let crossings = 0;
  let peak = 0;
  for (let i = 1; i < tail.length; i++) {
    if (tail[i - 1] < 0 && tail[i] >= 0) crossings++;
    peak = Math.max(peak, Math.abs(tail[i]));
  }
  return { hz: crossings, peak };
}

for (const [semitones, expected] of [[0, 440], [-2, 440 * Math.pow(2, -2 / 12)], [3, 440 * Math.pow(2, 3 / 12)]]) {
  const { hz, peak } = measureShiftedFrequency(semitones);
  console.log(`semitones ${semitones}: measured ${hz} Hz, expected ~${expected.toFixed(1)} Hz, peak ${peak.toFixed(3)}`);
  assert.ok(peak > 0.1, `output not silent at ${semitones} semitones`);
  assert.ok(Math.abs(hz - expected) / expected < 0.03, `frequency within 3% at ${semitones} semitones`);
}

console.log("ALL TESTS PASSED");

// --- playlist helpers (v3) ---
import {
  buildWatchVideosUrl,
  extractPlaylistId,
  parsePlaylistHtml,
  songListText,
} from "../extension/lib.js";

assert.equal(
  extractPlaylistId("https://www.youtube.com/playlist?list=PL1234567890abcdef"),
  "PL1234567890abcdef"
);
assert.equal(
  extractPlaylistId("https://www.youtube.com/watch?v=T9WGNrCjbLA&list=PL1234567890abcdef"),
  null,
  "watch URL with a list is a single song"
);
assert.equal(extractPlaylistId("沒有用的年輕人"), null);

const playlistData = {
  contents: [
    { playlistVideoRenderer: {
        videoId: "T9WGNrCjbLA",
        title: { runs: [{ text: "甲乙丙丁 KTV" }] },
        shortBylineText: { runs: [{ text: "MiaKo lin" }] },
        lengthText: { simpleText: "3:30" },
        thumbnail: { thumbnails: [{ url: "https://i.ytimg.com/a.jpg" }] },
    } },
    { playlistVideoRenderer: {
        videoId: "abcdefghijk",
        title: { runs: [{ text: "沒有用的年輕人 KTV" }] },
        shortBylineText: { runs: [{ text: "好樂團" }] },
        lengthText: { simpleText: "4:05" },
    } },
  ],
};
const playlistHtml = `<script>var ytInitialData = ${JSON.stringify(playlistData)};</script>`;
const playlistSongs = parsePlaylistHtml(playlistHtml);
assert.equal(playlistSongs.length, 2);
assert.equal(playlistSongs[1].channel, "好樂團");

assert.equal(
  buildWatchVideosUrl(playlistSongs),
  "https://www.youtube.com/watch_videos?video_ids=T9WGNrCjbLA,abcdefghijk"
);
assert.equal(buildWatchVideosUrl([]), null);
assert.ok(songListText(playlistSongs).includes("1. 甲乙丙丁 KTV"));
console.log("PLAYLIST TESTS PASSED");

// --- account playlist parsers (v4) ---
import {
  parseAddToPlaylistOptions,
  parsePlaylistAggregation,
  pickMainPlaylist,
} from "../extension/lib.js";

const addToData = { contents: [{ playlistAddToOptionRenderer: {
  playlistId: "PLktv1234567890", title: { simpleText: "KTV歌單" },
  privacy: "PRIVATE", containsSelectedVideos: true,
} }, { playlistAddToOptionRenderer: {
  playlistId: "PLother12345678", title: { runs: [{ text: "健身音樂" }] },
  privacy: "PUBLIC", containsSelectedVideos: false,
} }] };
const accountPlaylists = parseAddToPlaylistOptions(addToData);
assert.equal(accountPlaylists.length, 2);
assert.equal(accountPlaylists[0].contains, true);
assert.equal(pickMainPlaylist(accountPlaylists).playlistId, "PLktv1234567890");
assert.equal(pickMainPlaylist([{ playlistId: "PLx1234567890", title: "我的KTV精選" }]).title, "我的KTV精選");
assert.equal(pickMainPlaylist([{ playlistId: "PLx1234567890", title: "健身" }]), null);

const aggregationData = { contents: [
  { lockupViewModel: {
      contentId: "PLlockup1234567", contentType: "LOCKUP_CONTENT_TYPE_PLAYLIST",
      metadata: { lockupMetadataViewModel: { title: { content: "KTV歌單" } } },
  } },
  { gridPlaylistRenderer: {
      playlistId: "PLgrid123456789", title: { runs: [{ text: "老歌" }] },
  } },
  { lockupViewModel: {
      contentId: "T9WGNrCjbLA", contentType: "LOCKUP_CONTENT_TYPE_VIDEO",
      metadata: { lockupMetadataViewModel: { title: { content: "不是清單" } } },
  } },
] };
const aggregated = parsePlaylistAggregation(aggregationData);
assert.equal(aggregated.length, 2);
assert.equal(aggregated[0].title, "KTV歌單");
console.log("ACCOUNT PLAYLIST TESTS PASSED");

// --- KTV playlist entries keep setVideoId and duplicates (v6) ---
import { parsePlaylistBrowseSongs } from "../extension/lib.js";
const ktvData = { contents: [
  { playlistVideoRenderer: { videoId: "T9WGNrCjbLA", setVideoId: "set-1",
      title: { runs: [{ text: "甲乙丙丁" }] } } },
  { playlistVideoRenderer: { videoId: "T9WGNrCjbLA", setVideoId: "set-2",
      title: { runs: [{ text: "甲乙丙丁" }] } } },
  { playlistVideoRenderer: { videoId: "dQw4w9WgXcQ", setVideoId: "set-3",
      title: { runs: [{ text: "另一首" }] } } },
] };
const ktvSongs = parsePlaylistBrowseSongs(ktvData);
assert.equal(ktvSongs.length, 3);
assert.equal(ktvSongs[0].setVideoId, "set-1");
assert.equal(ktvSongs[1].setVideoId, "set-2");
console.log("KTV ENTRY TESTS PASSED");
