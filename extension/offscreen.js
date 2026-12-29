// Offscreen document: captures the YouTube tab's audio, pitch-shifts it with
// SoundTouch (AudioWorklet) and plays it back. Capturing a tab mutes its
// normal output, so this playback path is what the user hears.
let ctx = null;
let stream = null;
let sourceNode = null;
let pitchNode = null;
let gainNode = null;
let vocalNodes = null;
let vocalOn = false;
let vocalStrength = 0.9;

// Karaoke vocal removal: spectral center suppression worklet
// (vendor/vocal-remover-processor.js). Strength 0 = untouched passthrough.
function applyVocalGains() {
  if (!vocalNodes || !ctx) return;
  const a = vocalOn ? 1 - Math.pow(1 - vocalStrength, 1.5) : 0;
  vocalNodes.node.port.postMessage({ strength: a });
  if (gainNode) gainNode.gain.setTargetAtTime(1 + 0.4 * a, ctx.currentTime, 0.03);
}

async function startCapture(streamId, semitones, vocal, strength) {
  await stopCapture();
  stream = await navigator.mediaDevices.getUserMedia({
    audio: {
      mandatory: {
        chromeMediaSource: "tab",
        chromeMediaSourceId: streamId,
      },
    },
    video: false,
  });
  ctx = new AudioContext();
  await ctx.audioWorklet.addModule(chrome.runtime.getURL("vendor/soundtouch-processor.js"));
  await ctx.audioWorklet.addModule(chrome.runtime.getURL("vendor/vocal-remover-processor.js"));
  sourceNode = ctx.createMediaStreamSource(stream);
  pitchNode = new AudioWorkletNode(ctx, "soundtouch-processor", {
    numberOfInputs: 1,
    numberOfOutputs: 1,
    outputChannelCount: [2],
  });
  pitchNode.parameters.get("pitchSemitones").value = semitones || 0;
  gainNode = ctx.createGain();
  gainNode.gain.value = 1;
  const vocalNode = new AudioWorkletNode(ctx, "vocal-remover-processor", {
    numberOfInputs: 1,
    numberOfOutputs: 1,
    outputChannelCount: [2],
  });
  vocalNodes = { node: vocalNode };
  vocalOn = !!vocal;
  if (typeof strength === "number") vocalStrength = Math.min(1, Math.max(0, strength));
  applyVocalGains();
  sourceNode.connect(vocalNode).connect(pitchNode);
  pitchNode.connect(gainNode).connect(ctx.destination);
  await ctx.resume();

  const track = stream.getAudioTracks()[0];
  if (track) {
    track.addEventListener("ended", () => {
      chrome.runtime.sendMessage({ type: "capture-ended" }).catch(() => {});
    });
  }
}

async function stopCapture() {
  try { sourceNode?.disconnect(); } catch { /* noop */ }
  if (vocalNodes) {
    for (const n of Object.values(vocalNodes)) { try { n.disconnect(); } catch { /* noop */ } }
    vocalNodes = null;
  }
  try { pitchNode?.disconnect(); } catch { /* noop */ }
  try { gainNode?.disconnect(); } catch { /* noop */ }
  if (stream) stream.getTracks().forEach((t) => t.stop());
  if (ctx) await ctx.close().catch(() => {});
  ctx = null;
  stream = null;
  sourceNode = null;
  pitchNode = null;
  gainNode = null;
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message?.target !== "offscreen") return false;
  (async () => {
    try {
      if (message.type === "capture-start") {
        try {
          await startCapture(message.streamId, message.semitones, message.vocal, message.strength);
        } catch (err) {
          await stopCapture(); // don't keep holding the tab's audio
          throw err;
        }
        sendResponse({ ok: true });
      } else if (message.type === "capture-stop") {
        await stopCapture();
        sendResponse({ ok: true });
      } else if (message.type === "vocal-set") {
        vocalOn = !!message.vocal;
        if (typeof message.strength === "number") {
          vocalStrength = Math.min(1, Math.max(0, message.strength));
        }
        applyVocalGains();
        sendResponse({ ok: true });
      } else if (message.type === "pitch-set") {
        if (pitchNode) {
          pitchNode.parameters.get("pitchSemitones").value = message.semitones || 0;
        }
        sendResponse({ ok: true });
      } else {
        sendResponse({ ok: false, error: "unknown offscreen message" });
      }
    } catch (err) {
      sendResponse({ ok: false, error: String(err?.message || err) });
    }
  })();
  return true;
});
