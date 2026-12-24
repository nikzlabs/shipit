import { forwardRef, useCallback } from "react";
import { CheckIcon, CopyIcon } from "@phosphor-icons/react";
import { Button, type ButtonProps } from "./button.js";
import { ICON_SIZE } from "../../design-tokens.js";
import { copyText } from "../../utils/copy-text.js";
import { useCopiedFlag } from "../../hooks/useCopiedFlag.js";

export type CopyButtonProps = Omit<ButtonProps, "onClick" | "children" | "type"> & {

  text: string | (() => string);

  label?: string;

  copiedLabel?: string;

  timeout?: number;

  iconSize?: number;
};

/**
 * Built on `Button`, so it accepts the full variant/size/className surface
 * (defaults to `ghost`/`sm`). A copy that fails leaves the idle label: the button
 * never reports a copy that did not happen.
 */
export const CopyButton = forwardRef<HTMLButtonElement, CopyButtonProps>(
  (
    {
      text,
      label = "Copy",
      copiedLabel = "Copied",
      timeout = 2000,
      iconSize = ICON_SIZE.SM,
      variant = "ghost",
      size = "sm",
      className,
      "aria-label": ariaLabel,
      ...props
    },
    ref,
  ) => {
    const [copied, markCopied] = useCopiedFlag(timeout);

    const handleCopy = useCallback(async () => {
      const value = typeof text === "function" ? text() : text;
      if (await copyText(value)) markCopied();
    }, [text, markCopied]);

    return (
      <Button
        ref={ref}
        variant={variant}
        size={size}
        className={className}
        aria-label={ariaLabel ?? (copied ? copiedLabel : label || "Copy")}
        // Focus on press can reflow the row (an unfolding turn), and the click then misses.
        onMouseDown={(e) => e.preventDefault()}
        {...props}
        type="button"
        onClick={() => void handleCopy()}
      >
        {copied ? <CheckIcon size={iconSize} /> : <CopyIcon size={iconSize} />}
        {label ? <span>{copied ? copiedLabel : label}</span> : null}
      </Button>
    );
  },
);
CopyButton.displayName = "CopyButton";
