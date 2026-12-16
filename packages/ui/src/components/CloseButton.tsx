import { forwardRef } from "react";
import { cx } from "../cx";
import { Button, type ButtonProps } from "./Button";
import { useKitWords } from "./KitWords";

export interface CloseButtonProps extends Omit<ButtonProps, "variant" | "size" | "icon" | "iconOnly" | "children"> {
  /** Its name; "Close" in the person's language by default. */
  label?: string;
  /** Over art (a cover, a scene): on a round glass of its own, white. */
  glass?: boolean;
  /** `tool`: the round 28px tool of a header's or a panel's toolbar, in place of the 32 square. */
  variant?: "ghost" | "tool";
  size?: ButtonProps["size"];
}

/**
 * The one close: a 32 square whose plate shows on hover, its × ink on the padding line of whatever it closes (in an
 * `.ac-acts` the glyph's air reaches out, `.ac-close`). Dialogs, details, side panels and cards all use it.
 */
export const CloseButton = forwardRef<HTMLButtonElement, CloseButtonProps>(function CloseButton(
  { label, glass, variant = "ghost", size = "sm", className, ...rest },
  ref,
) {
  const words = useKitWords();
  const name = label ?? words.close;
  return (
    <Button
      ref={ref}
      variant={variant}
      size={size}
      iconOnly
      icon="close"
      className={cx("ac-btn--glyph ac-close", glass && "ac-close--glass", className)}
      aria-label={name}
      title={name}
      {...rest}
    />
  );
});
