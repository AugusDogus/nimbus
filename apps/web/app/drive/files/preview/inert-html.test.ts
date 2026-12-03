import { describe, expect, it } from "bun:test";
import { InertHtml } from "./inert-html";

describe("InertHtml.cleanCss", () => {
  it("keeps inline images and removes every other url", () => {
    expect(
      InertHtml.cleanCss(
        "a { background: url(https://example.com/x.png) } b { background: url('data:image/png;base64,AA') }",
      ),
    ).toBe(
      "a { background: none } b { background: url('data:image/png;base64,AA') }",
    );
    expect(InertHtml.cleanCss("a { background: url( /api/files ) }")).toBe(
      "a { background: none }",
    );
  });

  it("removes imports and other image sources", () => {
    expect(
      InertHtml.cleanCss('@import "https://example.com/a.css"; p {}'),
    ).toBe(" p {}");
    expect(
      InertHtml.cleanCss(
        'p { background: image-set("https://example.com" 1x) }',
      ),
    ).toBe('p { background: none("https://example.com" 1x) }');
  });

  it("drops escapes outside strings, which could spell url( unseen", () => {
    expect(
      InertHtml.cleanCss("p { background: \\75 rl(https://example.com) }"),
    ).toBe("p { background: rl(https://example.com) }");
    expect(
      InertHtml.cleanCss("p { background: u\\0 rl(https://example.com) }"),
    ).toBe("p { background: none }");
  });

  it("keeps escapes inside strings, such as a bullet character", () => {
    expect(InertHtml.cleanCss('p::before { content: "\\25CF" }')).toBe(
      'p::before { content: "\\25CF" }',
    );
  });

  it("escapes < so a style element cannot end early", () => {
    expect(InertHtml.cleanCss('p { font-family: "a</style><b>" }')).toBe(
      'p { font-family: "a\\3c /style>\\3c b>" }',
    );
  });
});

describe("InertHtml.cleanCss on adversarial input", () => {
  const linear = (make: (count: number) => string) => {
    for (const count of [20_000, 80_000]) {
      const started = performance.now();
      InertHtml.cleanCss(make(count));
      expect(performance.now() - started).toBeLessThan(200);
    }
  };

  it("cleans unfinished and repeated urls in linear time", () => {
    linear((count) => "url(".repeat(count));
    linear((count) => "url('".repeat(count));
    linear((count) => 'url("a" '.repeat(count));
    linear((count) => "@import ".repeat(count));
  });

  it("removes a url left unfinished, which CSS reads to the end", () => {
    expect(
      InertHtml.cleanCss("p { background: url(https://example.com/x.png"),
    ).toBe("p { background: none");
    expect(InertHtml.cleanCss("p { background: url('https://example.com")).toBe(
      "p { background: none",
    );
  });

  it("drops CSS longer than the limit whole", () => {
    expect(InertHtml.cleanCss("p {}".padEnd(InertHtml.MAX_CSS + 1))).toBe("");
    expect(InertHtml.cleanCss("p {}".padEnd(InertHtml.MAX_CSS))).toBe(
      "p {}".padEnd(InertHtml.MAX_CSS),
    );
  });

  it("reads a quoted url to the quote before its closing parenthesis", () => {
    expect(
      InertHtml.cleanCss(`p { a: url("data:image/png;base64,A)A" ) }`),
    ).toBe(`p { a: url("data:image/png;base64,A)A" ) }`);
    expect(
      InertHtml.cleanCss(`p { a: url( "https://example.com/" "x") b }`),
    ).toBe("p { a: none b }");
  });
});

describe("InertHtml.isInlineImage", () => {
  it("accepts only images held in the document", () => {
    expect(InertHtml.isInlineImage("data:image/jpeg;base64,AA")).toBe(true);
    expect(InertHtml.isInlineImage("data:text/html,<p>")).toBe(false);
    expect(InertHtml.isInlineImage("https://example.com/a.png")).toBe(false);
    expect(InertHtml.isInlineImage("blob:https://example.com/1")).toBe(false);
  });
});
