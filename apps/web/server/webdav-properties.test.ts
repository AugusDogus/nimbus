import { expect, test } from "bun:test";
import { parseLock } from "./webdav-http";
import {
  lockDiscovery,
  parsePropertyUpdate,
  parsePropfind,
  planPropertyUpdate,
  propfindResponse,
} from "./webdav-properties";
import {
  DAV,
  child,
  childElements,
  parseXml,
  textOf,
  type XmlElement,
} from "./webdav-xml";

const parse = (text: string): XmlElement => {
  const result = parseXml(text);
  if (!result.ok) throw new Error(result.error.message);
  return result.value;
};

test("a lock owner keeps the DAV: namespace of its elements", () => {
  const info = parseLock(
    parse(
      '<D:lockinfo xmlns:D="DAV:"><D:lockscope><D:exclusive/></D:lockscope><D:locktype><D:write/></D:locktype><D:owner><D:href>http://me/</D:href></D:owner></D:lockinfo>',
    ),
    new Request("http://localhost/dav/document"),
  );
  if (info instanceof Response) throw new Error("Expected a lock");
  const lock = {
    ...info,
    path: "document",
    token: "opaquelocktoken:a",
    userId: "a",
    timeoutSeconds: 600,
    expiresAt: Date.now() + 600_000,
  };
  const prop = parse(
    `<d:prop xmlns:d="DAV:">${lockDiscovery([lock], { path: "document", type: "file" })}</d:prop>`,
  );
  const owner = ["lockdiscovery", "activelock", "owner", "href"].reduce<
    XmlElement | undefined
  >((element, local) => element && child(element, DAV, local), prop);
  expect(owner && textOf(owner)).toBe("http://me/");
});

test("answers each requested property once, in request order, by namespace and name", () => {
  const request = parsePropfind(
    parse(
      '<propfind xmlns="DAV:"><prop><getetag/><x xmlns="urn:a"/><missing xmlns="urn:a"/><x xmlns="urn:b"/><getetag/><x xmlns="urn:a"/><displayname/><missing xmlns="urn:a"/><gone xmlns="urn:a"/></prop></propfind>',
    ),
  );
  if (!request.ok) throw new Error(request.message);
  const response = parse(
    `<d:multistatus xmlns:d="DAV:">${propfindResponse(
      {
        name: "document",
        path: "document",
        type: "file",
        mtime: 1,
        size: 1,
        createdMs: 1,
      },
      request.value,
      [
        { namespace: "urn:a", name: "x", xml: '<x xmlns="urn:a">1</x>' },
        { namespace: "urn:b", name: "x", xml: '<x xmlns="urn:b">2</x>' },
      ],
      { locks: () => [], capacity: null },
    )}</d:multistatus>`,
  );
  const [first] = childElements(response);
  if (!first) throw new Error("Expected a response");
  expect(
    childElements(first)
      .slice(1)
      .map((propstat) => {
        const [prop, status] = childElements(propstat);
        if (!prop || !status) throw new Error("Expected prop and status");
        return [
          textOf(status),
          childElements(prop).map(
            ({ namespace, local }) => `${namespace} ${local}`,
          ),
        ];
      }),
  ).toEqual([
    [
      "HTTP/1.1 200 OK",
      ["DAV: getetag", "urn:a x", "urn:b x", "DAV: displayname"],
    ],
    ["HTTP/1.1 404 Not Found", ["urn:a missing", "urn:a gone"]],
  ]);
});

const plan = (instructions: string) => {
  const updates = parsePropertyUpdate(
    parse(`<propertyupdate xmlns="DAV:">${instructions}</propertyupdate>`),
  );
  if (!updates.ok) throw new Error(updates.message);
  return planPropertyUpdate(updates.value);
};

test("a property update applies the last instruction for each name", () => {
  expect(
    plan(
      '<set><prop><x xmlns="urn:a">1</x><y xmlns="urn:a">1</y></prop></set><remove><prop><x xmlns="urn:a"/></prop></remove><set><prop><y xmlns="urn:a">2</y></prop></set>',
    ),
  ).toEqual({
    kind: "apply",
    set: [{ namespace: "urn:a", name: "y", xml: '<y xmlns="urn:a">2</y>' }],
    remove: [{ namespace: "urn:a", name: "x" }],
    names: [
      { namespace: "urn:a", local: "x" },
      { namespace: "urn:a", local: "y" },
    ],
  });
});

test("a refused property update reports each name's first failure and fails the rest", () => {
  const large = "x".repeat(64 * 1024);
  expect(
    plan(
      `<set><prop><a xmlns="urn:a">1</a><getetag/><b xmlns="urn:a">${large}</b><b xmlns="urn:a">1</b><getetag/></prop></set>`,
    ),
  ).toEqual({
    kind: "reject",
    statuses: [
      { name: { namespace: "urn:a", local: "a" }, status: 424 },
      { name: { namespace: "DAV:", local: "getetag" }, status: 403 },
      { name: { namespace: "urn:a", local: "b" }, status: 507 },
    ],
  });
});
