import { afterAll, describe, expect, it } from "bun:test";
import { FileKind } from "@/lib/file-kind";
import { TextContent } from "./text-content";

const files = new Map<string, Uint8Array<ArrayBuffer>>([
  ["/utf8", new TextEncoder().encode("café")],
  // "café" in Windows-1252: é is the single byte 0xE9, invalid as UTF-8.
  ["/latin1", new Uint8Array([0x63, 0x61, 0x66, 0xe9])],
  ["/bom", new Uint8Array([0xef, 0xbb, 0xbf, 0x68, 0x69])],
  // ╔═╗ and é in code page 437.
  ["/dos", new Uint8Array([0xc9, 0xcd, 0xbb, 0x0a, 0x82])],
  // { Hello: "Hi Sam" } as a binary property list.
  [
    "/bplist",
    Uint8Array.from(
      "62706c6973743030d101025548656c6c6f5648692053616d080b110000000000000101000000000000000300000000000000000000000000000018"
        .match(/../g)
        ?.map((pair) => parseInt(pair, 16)) ?? [],
    ),
  ],
  ["/utf16le", new Uint8Array([0xff, 0xfe, 0x68, 0, 0xe9, 0])],
  ["/utf16be", new Uint8Array([0xfe, 0xff, 0, 0x68, 0, 0xe9])],
]);

const server = Bun.serve({
  port: 0,
  fetch: (request) => {
    const { pathname } = new URL(request.url);
    if (pathname === "/served-as-bytes")
      return new Response(new Uint8Array([0, 1, 2]), {
        headers: { "Content-Type": "application/octet-stream" },
      });
    if (pathname === "/cut")
      return new Response("café", {
        status: 206,
        headers: {
          "Content-Range": "bytes 0-4/*",
          "Content-Type": "text/plain; charset=utf-8",
        },
      });
    if (pathname === "/not-text-entry")
      return Response.json({ error: "Not text." }, { status: 415 });
    if (pathname === "/refused")
      return Response.json({ error: "Previews only." }, { status: 403 });
    const bytes = files.get(pathname);
    return bytes
      ? new Response(bytes, {
          headers: {
            ETag: '"tag"',
            "Content-Type": "text/plain; charset=utf-8",
          },
        })
      : new Response(null, { status: 404 });
  },
});
afterAll(() => server.stop(true));

const load = (name: string, kind?: FileKind) =>
  TextContent.load(`${server.url.origin}${name}`, undefined, kind);
const unknown = FileKind.of("README");

describe("TextContent.load", () => {
  it("decodes UTF-8 text as editable", async () => {
    expect(await load("/utf8")).toMatchObject({
      type: "text",
      text: "café",
      encoding: "utf-8",
    });
  });

  it("marks text that is not valid UTF-8, so saving cannot replace its bytes", async () => {
    expect(await load("/latin1")).toMatchObject({
      type: "text",
      text: "caf�",
      encoding: "other",
    });
  });

  it("marks text cut short of a whole the server did not know the size of", async () => {
    expect(await load("/cut")).toMatchObject({
      type: "text",
      text: "café",
      size: 5,
      truncated: true,
    });
  });

  it("decodes UTF-16 with a byte order mark as read-only text", async () => {
    for (const name of ["/utf16le", "/utf16be"])
      expect(await load(name)).toMatchObject({
        type: "text",
        text: "hé",
        encoding: "utf-16",
      });
  });

  it("takes the server's word on whether a file its name says nothing about is text", async () => {
    expect(await load("/utf8", unknown)).toMatchObject({
      type: "text",
      text: "café",
    });
    expect(await load("/served-as-bytes", unknown)).toEqual({
      type: "not-text",
    });
    expect(await load("/refused", unknown)).toEqual({ type: "not-text" });
    expect(await load("/not-text-entry", unknown)).toEqual({
      type: "not-text",
    });
    await expect(load("/missing", unknown)).rejects.toThrow("no longer exists");
  });

  it("reads DOS text that is not UTF-8 in code page 437", async () => {
    expect(await load("/dos", FileKind.of("release.nfo"))).toMatchObject({
      type: "text",
      text: "╔═╗\né",
      encoding: "cp437",
    });
    expect(await load("/utf8", FileKind.of("release.nfo"))).toMatchObject({
      text: "café",
      encoding: "utf-8",
    });
  });

  it("shows a binary property list as XML, read-only", async () => {
    const content = await load("/bplist");
    expect(content).toMatchObject({ type: "text", encoding: "binary-plist" });
    expect(content.type === "text" && content.text).toContain(
      "<key>Hello</key>\n\t<string>Hi Sam</string>",
    );
  });

  it("keeps a byte order mark, so saving writes it back", async () => {
    const content = await load("/bom");
    expect(content).toMatchObject({ type: "text", encoding: "utf-8" });
    expect(content.type === "text" && content.text).toBe("﻿hi");
  });
});
