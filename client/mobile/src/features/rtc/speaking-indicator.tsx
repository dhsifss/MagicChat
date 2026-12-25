import { useEffect, useState } from "react";
import { Animated, View } from "react-native";
import type { Participant } from "livekit-client";
import { useTrackVolume } from "@livekit/react-native";

/** Read LiveKit's measured level; muted and silent participants stay still. */
export function measuredAudioLevel(participant?: Participant) {
  const level = participant?.audioLevel ?? 0;
  if (!participant || participant.isSpeaking === false || participant.isMicrophoneEnabled === false || !Number.isFinite(level)) return 0;
  if (participant.audioTrackPublications && ![...participant.audioTrackPublications.values()].some((p) => p.source === "microphone" && !p.isMuted)) return 0;
  return Math.max(0, Math.min(1, level));
}

export function SpeakingIndicator({ participant, visible = true }: { participant?: Participant; visible?: boolean }) {
  const microphone = [...(participant?.audioTrackPublications?.values() ?? [])].find((p) => p.source === "microphone");
  const volume = useTrackVolume(visible && !microphone?.isMuted ? microphone?.audioTrack : undefined);
  const [level] = useState(() => new Animated.Value(0));
  useEffect(() => {
    if (!visible || !participant) { level.setValue(0); return; }
    let last = -1;
    const update = () => {
      const measured = microphone?.audioTrack && !microphone.isMuted && participant.isMicrophoneEnabled !== false
        ? (Number.isFinite(volume) ? Math.max(0, Math.min(1, volume)) : 0)
        : measuredAudioLevel(participant);
      const next = Math.sqrt(measured);
      if (Math.abs(next - last) < 0.01) return;
      last = next;
      Animated.timing(level, { toValue: next, duration: 90, useNativeDriver: true }).start();
    };
    update();
    const timer = setInterval(update, 100);
    return () => { clearInterval(timer); level.stopAnimation(); };
  }, [level, participant, visible, microphone, volume]);
  return <View accessibilityLabel="实时语音音量" style={{ width: 16, height: 16, flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 2 }}>
    {[0.65, 1, 0.8].map((weight, index) => <Animated.View key={index} style={{ width: 3, height: 14, borderRadius: 2, backgroundColor: "#16a085",
      opacity: level.interpolate({ inputRange: [0, 0.02, 1], outputRange: [0.4, 0.8, 1], extrapolate: "clamp" }),
      transform: [{ scaleY: level.interpolate({ inputRange: [0, 1], outputRange: [0.12, weight], extrapolate: "clamp" }) }] }} />)}
  </View>;
}
