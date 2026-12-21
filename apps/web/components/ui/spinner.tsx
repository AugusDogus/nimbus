import { cn } from "@/lib/utils";

/**
 * The working indicator Nimbus draws in a button or container while it waits. Hidden from
 * assistive technology: give its container `aria-busy` or a status with a visually hidden label.
 *
 * Two arcs on one eased lap per second: they stretch while turning fast and shrink back into 2
 * dots as they settle. The offset moves half the growth so both ends move. The dashes sit at 25%
 * and 75% of the path so neither crosses its start: a dash split there gets 2 extra caps and draws
 * 1.5px too long. rotate(-90) puts the dots back at 3 and 9 o'clock. The 0.01 dash (not 0) keeps
 * Safari drawing the round caps as dots. With reduced motion it holds still as two arcs.
 */
function Spinner({
  size = 16,
  className,
}: {
  size?: number;
  className?: string;
}) {
  return (
    <svg
      aria-hidden
      data-slot="spinner"
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      className={cn("shrink-0", className)}
    >
      <g className="origin-center [transform-box:fill-box] animate-[spinner-turn_1s_cubic-bezier(0.65,0,0.35,1)_infinite] motion-reduce:animate-none">
        <circle
          cx="8"
          cy="8"
          r="6.25"
          stroke="currentColor"
          strokeWidth="1.5"
          strokeLinecap="round"
          pathLength="100"
          transform="rotate(-90 8 8)"
          className="animate-[spinner-breathe_1s_cubic-bezier(0.65,0,0.35,1)_infinite] motion-reduce:animate-none motion-reduce:[stroke-dasharray:26_24] motion-reduce:[stroke-dashoffset:-12]"
        />
      </g>
    </svg>
  );
}

export { Spinner };
