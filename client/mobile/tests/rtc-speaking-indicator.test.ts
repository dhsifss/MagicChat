import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";
import ts from "typescript";

test("native volume animation follows measured levels without requiring a speaker change", () => {
  const effects: (() => void | (() => void))[] = [], values: number[] = [];
  let tick = () => {}, cleared = false, nativeVolume = 0;
  const code = ts.transpileModule(readFileSync(new URL("../src/features/rtc/speaking-indicator.tsx", import.meta.url), "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
  }).outputText;
  const exports: any = {};
  runInNewContext(code, { exports,
    setInterval: (fn: () => void) => { tick = fn; return 1; }, clearInterval: () => { cleared = true; },
    require: (name: string) => {
      if (name === "@livekit/react-native") return { useTrackVolume: () => nativeVolume };
      if (name === "react") return { useEffect: (fn: () => void) => effects.push(fn), useState: (value: () => unknown) => [value()] };
      if (name === "react/jsx-runtime") return { jsx: (type: unknown, props: unknown) => ({ type, props }), jsxs: (type: unknown, props: unknown) => ({ type, props }) };
      if (name === "react-native") return { View: "View", Animated: {
        View: "AnimatedView", Value: class { interpolate() { return 0; } setValue(v: number) { values.push(v); } stopAnimation() {} },
        timing: (_value: unknown, options: { toValue: number }) => ({ start: () => values.push(options.toValue) }),
      } };
      throw new Error(name);
    },
  });
  const mic = { source: "microphone", isMuted: false };
  const participant = { audioLevel: 0.1, isSpeaking: true, isMicrophoneEnabled: true, audioTrackPublications: new Map([["mic", mic]]) };
  exports.SpeakingIndicator({ participant });
  const cleanup = effects[0]();
  participant.audioLevel = 0.8; tick();
  mic.isMuted = true; tick();
  assert.deepEqual(values, [Math.sqrt(0.1), Math.sqrt(0.8), 0]);
  mic.isMuted = false; participant.audioLevel = NaN; tick();
  assert.equal(exports.measuredAudioLevel(participant), 0);
  participant.audioLevel = 0.9; participant.isSpeaking = false; tick();
  assert.equal(values.at(-1), 0);
  cleanup?.();
  assert.equal(cleared, true);
  // Native PCM is measured even before the SFU changes its speaking flag.
  Object.assign(mic, { audioTrack: {} });
  participant.isSpeaking = false;
  nativeVolume = 0.36;
  exports.SpeakingIndicator({ participant });
  const stopNative = effects[1]();
  assert.equal(values.at(-1), 0.6);
  mic.isMuted = true; tick();
  assert.equal(values.at(-1), 0);
  stopNative?.();
});
