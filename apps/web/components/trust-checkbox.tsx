import { domAnimation, LazyMotion } from "motion/react";
import type { ComponentProps } from "react";

import { Checkbox } from "@/components/ui/checkbox";

/**
 * The sign-in page's "Trust this browser" checkbox, loaded by `LoginForm` for the second-factor
 * step. Public pages have no motion features around them, so it brings those that draw its check.
 */
export function TrustCheckbox(props: ComponentProps<typeof Checkbox>) {
  return (
    <LazyMotion features={domAnimation} strict>
      <Checkbox {...props} />
    </LazyMotion>
  );
}
