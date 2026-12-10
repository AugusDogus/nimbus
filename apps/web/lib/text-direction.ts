/** The direction text reads in, found as `dir="auto"` finds it: from its first letter. */
export type TextDirection = "ltr" | "rtl";

const letter = /\p{L}/u;

/** Letters of the scripts written right to left. */
const rightToLeft =
  /[\p{Script=Hebrew}\p{Script=Arabic}\p{Script=Syriac}\p{Script=Thaana}\p{Script=Nko}\p{Script=Samaritan}\p{Script=Mandaic}\p{Script=Adlam}\p{Script=Hanifi_Rohingya}]/u;

/** The direction of `text`: right to left when its first letter is, else left to right. */
function of(text: string): TextDirection {
  const first = letter.exec(text)?.[0];
  return first !== undefined && rightToLeft.test(first) ? "rtl" : "ltr";
}

/** The other direction. */
const reversed = (direction: TextDirection): TextDirection =>
  direction === "rtl" ? "ltr" : "rtl";

export const TextDirection = { of, reversed } as const;
