import { agentMonogram } from "@agenteschat/tokens/names";
import { gradientOf } from "@agenteschat/ui/agent/engine";
import { LinearGradient } from "expo-linear-gradient";
import { Text as RNText, StyleSheet, View } from "react-native";
import type { AgentLookInput } from "./looks";

export interface AgentMonogramProps {
  /** The agent's name: what the monogram letter(s) come from. */
  name: string;
  /** Its color gradient (the same `appearance.color` the web monogram tile uses). */
  color: AgentLookInput["color"];
  /** Box size in points. */
  size: number;
  /** The tile's corner; default scales like the web's 10px at 36pt. */
  radius?: number | undefined;
  /** In a stack: one character only. */
  stacked?: boolean | undefined;
  /** Override the derived monogram initials. */
  initials?: string | undefined;
}

/**
 * An agent's avatar as the web's Scheme D monogram: a solid vertical gradient tile in the agent's color, with its
 * crisp white monogram (first letter / trailing letter / first Han, see `agentMonogram`), no border. Mirrors
 * `packages/ui/src/components/Avatar.tsx` + `apps/web/src/local-overrides.css` (agent monogram contract).
 */
export function AgentMonogram({ name, color, size, radius, stacked = false, initials }: AgentMonogramProps) {
  const [top, bottom] = gradientOf(color);
  const glyph = agentMonogram(name, initials, stacked);
  const corner = radius ?? Math.max(4, Math.round((size * 10) / 36));
  const two = Array.from(glyph).length > 1;
  const fontSize = Math.max(8, Math.round(size * (two ? 0.42 : 0.56)));
  return (
    <LinearGradient
      colors={[top, bottom]}
      start={{ x: 0.5, y: 0 }}
      end={{ x: 0.5, y: 1 }}
      style={{
        width: size,
        height: size,
        borderRadius: corner,
        alignItems: "center",
        justifyContent: "center",
        overflow: "hidden",
      }}
      accessible
      accessibilityRole="image"
      accessibilityLabel={name}
      accessibilityIgnoresInvertColors
    >
      <View
        pointerEvents="none"
        style={[
          styles.highlight,
          { height: Math.max(1, Math.round(size / 36)), borderTopLeftRadius: corner, borderTopRightRadius: corner },
        ]}
      />
      <RNText
        allowFontScaling={false}
        numberOfLines={1}
        style={{
          color: "#ffffff",
          fontSize,
          lineHeight: fontSize,
          fontWeight: "600",
          letterSpacing: -size * (two ? 0.04 : 0.02),
          textShadowColor: "rgba(0, 0, 0, 0.16)",
          textShadowOffset: { width: 0, height: 0.5 },
          textShadowRadius: 1.5,
        }}
      >
        {glyph}
      </RNText>
    </LinearGradient>
  );
}

const styles = StyleSheet.create({
  highlight: {
    position: "absolute",
    top: 0,
    left: 0,
    right: 0,
    backgroundColor: "rgba(255, 255, 255, 0.22)",
  },
});
