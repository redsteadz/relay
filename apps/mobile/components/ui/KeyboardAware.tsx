import { useEffect, useState, type PropsWithChildren } from "react";
import {
  Keyboard,
  KeyboardAvoidingView,
  Platform,
  View,
  useWindowDimensions,
  type StyleProp,
  type ViewStyle,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

/**
 * Height of the soft keyboard currently covering the window, in layout units.
 *
 * Android's edge-to-edge window no longer resizes for the keyboard, so each screen has to make
 * room itself. The keyboard event height is used instead of frame coordinates because it needs no
 * assumptions about status bar or window origin, and React Native subtracts the navigation bar on
 * Android while the screens already pad their bottom edge with it.
 */
export function useKeyboardHeight(): number {
  const [height, setHeight] = useState(() => {
    if (typeof Keyboard.metrics !== "function") return 0;
    return Keyboard.metrics()?.height ?? 0;
  });

  useEffect(() => {
    const showEvent = Platform.OS === "ios" ? "keyboardWillShow" : "keyboardDidShow";
    const hideEvent = Platform.OS === "ios" ? "keyboardWillHide" : "keyboardDidHide";
    const shown = Keyboard.addListener(showEvent, (event) => {
      setHeight(event.endCoordinates.height);
    });
    const hidden = Keyboard.addListener(hideEvent, () => {
      setHeight(0);
    });
    return () => {
      shown.remove();
      hidden.remove();
    };
  }, []);

  return height;
}

type KeyboardAwareViewProps = PropsWithChildren<{
  style?: StyleProp<ViewStyle>;
}>;

/**
 * A full-window container that keeps its bottom edge above the keyboard.
 *
 * On iOS the platform view keeps the existing animated padding behaviour. On Android the padding
 * is driven by the keyboard height, so a pinned button or a bottom sheet moves above the keyboard
 * and returns to the screen edge when it closes.
 */
export function KeyboardAwareView({ children, style }: KeyboardAwareViewProps) {
  const height = useKeyboardHeight();
  if (Platform.OS === "ios") {
    return (
      <KeyboardAvoidingView behavior="padding" style={style}>
        {children}
      </KeyboardAvoidingView>
    );
  }
  return <View style={[style, { paddingBottom: height }]}>{children}</View>;
}

export type KeyboardDialogLayout = {
  marginBottom?: number;
  maxHeight: number;
};

/**
 * Keeps a Paper dialog above the keyboard.
 *
 * Paper centres its dialog in the window, so padding inside the dialog does not move it. Setting
 * the surface's bottom margin to the space below the keyboard and capping its height to the room
 * above the keyboard moves the whole dialog into view, and both reset when the keyboard closes.
 */
export function useKeyboardDialogLayout(maxHeightRatio: number): KeyboardDialogLayout {
  const { height } = useWindowDimensions();
  const insets = useSafeAreaInsets();
  const keyboardHeight = useKeyboardHeight();
  const edgeMargin = Platform.OS === "android" ? 44 : 0;
  const cap = height * maxHeightRatio;
  if (keyboardHeight <= 0) return { maxHeight: cap };

  const overlap = Platform.OS === "android" ? keyboardHeight + insets.bottom : keyboardHeight;
  const wrapperHeight = height - insets.top - insets.bottom;
  const keyboardTop = Math.max(0, height - overlap - insets.top);
  const available = Math.max(120, keyboardTop - edgeMargin);
  return {
    marginBottom: Math.max(edgeMargin, wrapperHeight - keyboardTop),
    maxHeight: Math.min(cap, available),
  };
}
