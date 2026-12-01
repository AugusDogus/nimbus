import carlitoLatin400Normal from "@fontsource/carlito/files/carlito-latin-400-normal.woff2?url";
import carlitoLatinExt400Normal from "@fontsource/carlito/files/carlito-latin-ext-400-normal.woff2?url";
import carlitoLatin700Normal from "@fontsource/carlito/files/carlito-latin-700-normal.woff2?url";
import carlitoLatinExt700Normal from "@fontsource/carlito/files/carlito-latin-ext-700-normal.woff2?url";
import carlitoLatin400Italic from "@fontsource/carlito/files/carlito-latin-400-italic.woff2?url";
import carlitoLatinExt400Italic from "@fontsource/carlito/files/carlito-latin-ext-400-italic.woff2?url";
import carlitoLatin700Italic from "@fontsource/carlito/files/carlito-latin-700-italic.woff2?url";
import carlitoLatinExt700Italic from "@fontsource/carlito/files/carlito-latin-ext-700-italic.woff2?url";
import caladeaLatin400Normal from "@fontsource/caladea/files/caladea-latin-400-normal.woff2?url";
import caladeaLatinExt400Normal from "@fontsource/caladea/files/caladea-latin-ext-400-normal.woff2?url";
import caladeaLatin700Normal from "@fontsource/caladea/files/caladea-latin-700-normal.woff2?url";
import caladeaLatinExt700Normal from "@fontsource/caladea/files/caladea-latin-ext-700-normal.woff2?url";
import caladeaLatin400Italic from "@fontsource/caladea/files/caladea-latin-400-italic.woff2?url";
import caladeaLatinExt400Italic from "@fontsource/caladea/files/caladea-latin-ext-400-italic.woff2?url";
import caladeaLatin700Italic from "@fontsource/caladea/files/caladea-latin-700-italic.woff2?url";
import caladeaLatinExt700Italic from "@fontsource/caladea/files/caladea-latin-ext-700-italic.woff2?url";
import arimoLatin400Normal from "@fontsource/arimo/files/arimo-latin-400-normal.woff2?url";
import arimoLatinExt400Normal from "@fontsource/arimo/files/arimo-latin-ext-400-normal.woff2?url";
import arimoLatin700Normal from "@fontsource/arimo/files/arimo-latin-700-normal.woff2?url";
import arimoLatinExt700Normal from "@fontsource/arimo/files/arimo-latin-ext-700-normal.woff2?url";
import arimoLatin400Italic from "@fontsource/arimo/files/arimo-latin-400-italic.woff2?url";
import arimoLatinExt400Italic from "@fontsource/arimo/files/arimo-latin-ext-400-italic.woff2?url";
import arimoLatin700Italic from "@fontsource/arimo/files/arimo-latin-700-italic.woff2?url";
import arimoLatinExt700Italic from "@fontsource/arimo/files/arimo-latin-ext-700-italic.woff2?url";
import tinosLatin400Normal from "@fontsource/tinos/files/tinos-latin-400-normal.woff2?url";
import tinosLatinExt400Normal from "@fontsource/tinos/files/tinos-latin-ext-400-normal.woff2?url";
import tinosLatin700Normal from "@fontsource/tinos/files/tinos-latin-700-normal.woff2?url";
import tinosLatinExt700Normal from "@fontsource/tinos/files/tinos-latin-ext-700-normal.woff2?url";
import tinosLatin400Italic from "@fontsource/tinos/files/tinos-latin-400-italic.woff2?url";
import tinosLatinExt400Italic from "@fontsource/tinos/files/tinos-latin-ext-400-italic.woff2?url";
import tinosLatin700Italic from "@fontsource/tinos/files/tinos-latin-700-italic.woff2?url";
import tinosLatinExt700Italic from "@fontsource/tinos/files/tinos-latin-ext-700-italic.woff2?url";

/**
 * Open fonts drawn to the same widths as the fonts Word documents most often use (OFL), so lines
 * break where they do in Word: Carlito for Calibri, Caladea for Cambria, Arimo for Arial and Tinos
 * for Times New Roman. Each takes the name of the font it stands in for, after that font itself
 * where it is installed. The frame fetches only the faces and character ranges a document uses.
 */
const ranges = {
  latin:
    "U+0000-00FF,U+0131,U+0152-0153,U+02BB-02BC,U+02C6,U+02DA,U+02DC,U+0304,U+0308,U+0329,U+2000-206F,U+20AC,U+2122,U+2191,U+2193,U+2212,U+2215,U+FEFF,U+FFFD",
  "latin-ext":
    "U+0100-02BA,U+02BD-02C5,U+02C7-02CC,U+02CE-02D7,U+02DD-02FF,U+0304,U+0308,U+0329,U+1D00-1DBF,U+1E00-1E9F,U+1EF2-1EFF,U+2020,U+20A0-20AB,U+20AD-20C0,U+2113,U+2C60-2C7F,U+A720-A7FF",
} as const;

const faces: [
  family: string,
  range: keyof typeof ranges,
  weight: number,
  style: "normal" | "italic",
  url: string,
][] = [
  ["Calibri", "latin", 400, "normal", carlitoLatin400Normal],
  ["Calibri", "latin-ext", 400, "normal", carlitoLatinExt400Normal],
  ["Calibri", "latin", 700, "normal", carlitoLatin700Normal],
  ["Calibri", "latin-ext", 700, "normal", carlitoLatinExt700Normal],
  ["Calibri", "latin", 400, "italic", carlitoLatin400Italic],
  ["Calibri", "latin-ext", 400, "italic", carlitoLatinExt400Italic],
  ["Calibri", "latin", 700, "italic", carlitoLatin700Italic],
  ["Calibri", "latin-ext", 700, "italic", carlitoLatinExt700Italic],
  ["Cambria", "latin", 400, "normal", caladeaLatin400Normal],
  ["Cambria", "latin-ext", 400, "normal", caladeaLatinExt400Normal],
  ["Cambria", "latin", 700, "normal", caladeaLatin700Normal],
  ["Cambria", "latin-ext", 700, "normal", caladeaLatinExt700Normal],
  ["Cambria", "latin", 400, "italic", caladeaLatin400Italic],
  ["Cambria", "latin-ext", 400, "italic", caladeaLatinExt400Italic],
  ["Cambria", "latin", 700, "italic", caladeaLatin700Italic],
  ["Cambria", "latin-ext", 700, "italic", caladeaLatinExt700Italic],
  ["Arial", "latin", 400, "normal", arimoLatin400Normal],
  ["Arial", "latin-ext", 400, "normal", arimoLatinExt400Normal],
  ["Arial", "latin", 700, "normal", arimoLatin700Normal],
  ["Arial", "latin-ext", 700, "normal", arimoLatinExt700Normal],
  ["Arial", "latin", 400, "italic", arimoLatin400Italic],
  ["Arial", "latin-ext", 400, "italic", arimoLatinExt400Italic],
  ["Arial", "latin", 700, "italic", arimoLatin700Italic],
  ["Arial", "latin-ext", 700, "italic", arimoLatinExt700Italic],
  ["Times New Roman", "latin", 400, "normal", tinosLatin400Normal],
  ["Times New Roman", "latin-ext", 400, "normal", tinosLatinExt400Normal],
  ["Times New Roman", "latin", 700, "normal", tinosLatin700Normal],
  ["Times New Roman", "latin-ext", 700, "normal", tinosLatinExt700Normal],
  ["Times New Roman", "latin", 400, "italic", tinosLatin400Italic],
  ["Times New Roman", "latin-ext", 400, "italic", tinosLatinExt400Italic],
  ["Times New Roman", "latin", 700, "italic", tinosLatin700Italic],
  ["Times New Roman", "latin-ext", 700, "italic", tinosLatinExt700Italic],
];

export const DocxFonts = {
  /** `@font-face` rules for the frame, whose fonts load from `origin`, the app's own. */
  css(origin: string) {
    return faces
      .map(
        ([family, range, weight, style, url]) =>
          `@font-face { font-family: "${family}"; font-style: ${style}; font-weight: ${weight}; font-display: swap; src: local("${family}"), url("${new URL(url, origin).href}") format("woff2"); unicode-range: ${ranges[range]}; }`,
      )
      .join("\n");
  },
} as const;
