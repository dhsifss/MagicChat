import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  Keyboard,
  PanResponder,
  Pressable,
  StyleSheet,
  View,
  useWindowDimensions,
} from "react-native";
import { Maximize2, Phone } from "lucide-react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { Text } from "@/components/mi-sans-text";

/** Keep one native media surface while changing only its presentation. */
export function FloatingMeetingSurface({
  mini,
  dock = false,
  hidden,
  backgroundColor,
  textColor = "#191919",
  onRestore,
  onAccessibilityEscape,
  children,
}: {
  mini: boolean;
  dock?: boolean;
  hidden: boolean;
  backgroundColor: string;
  textColor?: string;
  onRestore: () => void;
  onAccessibilityEscape: () => void;
  children: ReactNode;
}) {
  const viewport = useWindowDimensions();
  const insets = useSafeAreaInsets();
  const floating = mini || dock;
  const [keyboardTop, setKeyboardTop] = useState<number | null>(null);
  useEffect(() => {
    const show = Keyboard.addListener("keyboardDidShow", (event) =>
      setKeyboardTop(event.endCoordinates.screenY),
    );
    const hide = Keyboard.addListener("keyboardDidHide", () =>
      setKeyboardTop(null),
    );
    return () => {
      show.remove();
      hide.remove();
    };
  }, []);
  const availableBottom = Math.min(
    viewport.height - insets.bottom,
    keyboardTop ?? Infinity,
  );
  const width = Math.max(
    1,
    Math.min(
      dock ? 176 : 320,
      viewport.width - insets.left - insets.right - 16,
      dock ? Infinity : ((availableBottom - insets.top - 16) * 16) / 9,
    ),
  );
  const height = dock ? 48 : (width * 9) / 16;
  const clamp = (point: { x: number; y: number }) => ({
    x: Math.max(
      insets.left + 8,
      Math.min(point.x, viewport.width - insets.right - width - 8),
    ),
    y: Math.max(
      insets.top + 8,
      Math.min(point.y, availableBottom - height - 8),
    ),
  });
  const [position, setPosition] = useState({
    x: viewport.width - insets.right - width - 12,
    y: viewport.height - insets.bottom - height - 96,
  });
  const [controls, setControls] = useState(false);
  const toggle = () => setControls((shown) => !shown);
  const latest = useRef({ position, clamp, dock, onRestore, toggle });
  latest.current = { position, clamp, dock, onRestore, toggle };
  const start = useRef(position);
  const pan = useMemo(
    () =>
      PanResponder.create({
        onStartShouldSetPanResponder: () => false,
        onMoveShouldSetPanResponder: (_event, gesture) =>
          Math.hypot(gesture.dx, gesture.dy) >= 6,
        onMoveShouldSetPanResponderCapture: (_event, gesture) =>
          Math.hypot(gesture.dx, gesture.dy) >= 6,
        onPanResponderGrant: () => {
          start.current = latest.current.clamp(latest.current.position);
          setControls(false);
        },
        onPanResponderMove: (_event, gesture) => {
          setControls(false);
          setPosition(
            latest.current.clamp({
              x: start.current.x + gesture.dx,
              y: start.current.y + gesture.dy,
            }),
          );
        },
        onPanResponderRelease: () => {},
        onPanResponderTerminationRequest: () => true,
      }),
    [],
  );
  useEffect(() => {
    setControls(false);
  }, [mini, dock]);
  useEffect(() => {
    if (!controls || !mini) return;
    const timer = setTimeout(() => setControls(false), 3000);
    return () => clearTimeout(timer);
  }, [controls, mini]);
  const bounded = clamp(position);
  return (
    <View
      accessibilityViewIsModal={!floating && !hidden}
      onAccessibilityEscape={onAccessibilityEscape}
      pointerEvents={hidden && !dock ? "none" : "auto"}
      style={
        floating
          ? {
              position: "absolute",
              left: bounded.x,
              top: bounded.y,
              width,
              height,
              backgroundColor: mini ? "#111111" : backgroundColor,
              borderRadius: dock ? 24 : 12,
              overflow: "hidden",
              elevation: 8,
              boxShadow: "0 4px 16px rgba(0,0,0,0.18)",
            }
          : {
              flex: 1,
              display: hidden ? "none" : "flex",
              paddingTop: insets.top,
              backgroundColor,
            }
      }
    >
      <View style={dock ? { display: "none" } : { flex: 1 }}>{children}</View>
      {floating && (
        <View
          {...pan.panHandlers}
          collapsable={false}
          pointerEvents="box-none"
          style={[StyleSheet.absoluteFill, { zIndex: 1 }]}
        >
          <Pressable
            onPress={() => (dock ? onRestore() : toggle())}
            accessible
            accessibilityRole="button"
            accessibilityLabel={dock ? "返回通话" : "显示视频小窗控制"}
            accessibilityHint={
              dock ? "轻触返回，按住拖动" : "轻触显示返回按钮，按住拖动"
            }
            accessibilityActions={[
              { name: "activate", label: dock ? "返回通话" : "显示控制" },
              { name: "increment", label: "向下移动" },
              { name: "decrement", label: "向上移动" },
            ]}
            onAccessibilityAction={(event) => {
              const name = event.nativeEvent.actionName;
              if (name === "activate") {
                if (dock) onRestore();
                else toggle();
              } else
                setPosition(
                  clamp({
                    ...position,
                    y: position.y + (name === "increment" ? 32 : -32),
                  }),
                );
            }}
            style={[
              StyleSheet.absoluteFill,
              { zIndex: 1 },
              dock
                ? {
                    flexDirection: "row",
                    alignItems: "center",
                    justifyContent: "center",
                    gap: 10,
                  }
                : undefined,
            ]}
          >
            {dock && (
              <>
                <Phone size={18} color="#16a36a" pointerEvents="none" />
                <Text
                  style={{ color: textColor, fontSize: 14, fontWeight: "500" }}
                >
                  返回通话
                </Text>
                <View
                  style={{
                    width: 6,
                    height: 6,
                    borderRadius: 3,
                    backgroundColor: "#16a36a",
                  }}
                />
              </>
            )}
          </Pressable>
        </View>
      )}
      {mini && controls && (
        <View
          collapsable={false}
          pointerEvents="box-none"
          style={[
            StyleSheet.absoluteFill,
            { zIndex: 2, alignItems: "center", justifyContent: "center" },
          ]}
        >
          <View
            pointerEvents="none"
            style={[
              StyleSheet.absoluteFill,
              { backgroundColor: "rgba(0,0,0,0.18)" },
            ]}
          />
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="返回完整会议"
            onPress={onRestore}
            style={{
              width: 48,
              height: 48,
              borderRadius: 24,
              backgroundColor: "rgba(20,20,20,0.68)",
              alignItems: "center",
              justifyContent: "center",
            }}
          >
            <Maximize2 size={22} color="white" pointerEvents="none" />
          </Pressable>
        </View>
      )}
    </View>
  );
}
