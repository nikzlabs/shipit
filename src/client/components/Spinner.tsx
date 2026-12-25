/**
 * The one in-flight indicator (docs/265-transcript-render-cost). Do not replace it with a
 * rotate animation: in Chrome a `transform` animation forces a main-thread rendering pass per
 * frame while IntersectionObservers are live; this `opacity` one does not (`.spinner` in
 * `index.css`).
 * The wedges must touch, and each must fade in over its neighbour, or the arc reads as a
 * stepper (`Spinner.smoothness.test.ts`).
 */
import { ICON_SIZE } from "../design-tokens.js";

const SPOKE_COUNT = 36;
const SPOKES = Array.from({ length: SPOKE_COUNT }, (_, i) => i);

interface SpinnerProps {

  size?: number;

  className?: string;

  label?: string;
}

export function Spinner({ size = ICON_SIZE.SM, className = "", label }: SpinnerProps) {
  return (
    <span
      className={`spinner ${className}`}
      style={{ width: size, height: size }}
      role={label ? "status" : undefined}
      aria-label={label}
      aria-hidden={label ? undefined : true}
      data-testid="spinner"
    >
      {SPOKES.map((i) => <i key={i} />)}
    </span>
  );
}
