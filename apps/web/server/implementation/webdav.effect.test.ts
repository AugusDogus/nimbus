import { assert, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Drive reports native stat structures, which only the host can make.
import * as NodeFS from "node:fs";
import { fileTag } from "@nimbus/api/file-content";
import {
  lockFile,
  locksCovering,
  setFileLockStore,
  unlockFile,
  withMutation,
} from "@nimbus/api/file-mutations";
import * as Layer from "effect/Layer";
import { accessFor } from "@nimbus/api/access";
import { Drive, DriveFailure } from "@nimbus/api/drive-runtime";
import { makeAttempts } from "./credential-attempts";
import { authenticate, WebDavAuth } from "./webdav-auth";
import { acquire } from "./webdav-locks";
import { WebDavFiles } from "./webdav-files";
import { handle, ifHeaderHolds } from "./webdav";
import {
  evaluateIfHeader,
  parseIfHeader,
  type IfResourceState,
} from "../webdav-if";

const token = "opaquelocktoken:4f8b2a64-6e0b-4c9b-8d0a-2a3e5f0c1d22";
const parse = (header: string) => {
  const result = parseIfHeader(header);
  assert.isTrue(result.ok);
  return result.value;
};
const locked: IfResourceState = { etag: '"v1"', lockTokens: [token] };
const holds = (header: string, state: IfResourceState | null = locked) =>
  evaluateIfHeader(parse(header), () => Effect.succeed(state));

it.effect("evaluates lists as a disjunction of conjunctions", () =>
  Effect.gen(function* () {
    expect(yield* holds(`(<${token}>)`)).toBe(true);
    expect(yield* holds(`(<${token}> ["v1"])`)).toBe(true);
    expect(yield* holds(`(<${token}> ["stale"])`)).toBe(false);
    expect(
      yield* holds(`(<${token}> ["stale"]) (Not <DAV:no-lock> ["v1"])`),
    ).toBe(true);
    expect(
      yield* holds(`(<${token}> ["stale"]) (Not <DAV:no-lock> ["stale"])`),
    ).toBe(false);
    expect(yield* holds("(<opaquelocktoken:corrupt>)")).toBe(false);
    expect(yield* holds(`(Not <${token}>)`, null)).toBe(true);
    expect(yield* evaluateIfHeader([], () => Effect.succeed(null))).toBe(true);
  }),
);

const user = {
  id: "a",
  name: "Alice",
  role: "admin",
  banned: false,
  email: "alice@example.test",
};
const owner = accessFor(user, []);
const authorization = `Basic ${Buffer.from("Alice@example.test:token").toString("base64")}`;
const url = "http://localhost/dav/document";
const auth = (overrides: Partial<WebDavAuth["Service"]> = {}) =>
  Layer.succeed(WebDavAuth, {
    attempts: makeAttempts({
      check: () => ({ allowed: true }),
      consume: () => ({ allowed: true }),
    }),
    passwordOwner: (password) =>
      Effect.succeed(password === "token" ? user.id : null),
    access: () => Effect.succeed(owner),
    auditFailure: () => Effect.void,
    ...overrides,
  });

const drive = (stat: Drive["Service"]["stat"]) =>
  Layer.succeed(Drive, {
    children: () => Effect.succeed([]),
    statChildren: () => Effect.succeed([]),
    root: () => "/drive",
    join: (base, path) => `${base}/${path}`,
    locate: (relative) =>
      Effect.succeed({ relative, absolute: `/drive/${relative}` }),
    stat,
  });

const unexpected = () => expect.fail("unexpected WebDAV file operation");

const fileLayer = (operations: Partial<WebDavFiles["Service"]>) =>
  Layer.succeed(WebDavFiles, {
    serve: unexpected,
    stage: unexpected,
    mkdir: unexpected,
    createEmpty: unexpected,
    remove: unexpected,
    setMtime: unexpected,
    copy: unexpected,
    move: unexpected,
    trash: unexpected,
    claim: unexpected,
    properties: unexpected,
    patch: unexpected,
    commit: unexpected,
    ...operations,
  });

const writeLayer = (files: Layer.Layer<WebDavFiles>) =>
  Layer.mergeAll(
    auth(),
    drive(() => Effect.succeed(null)),
    files,
  );

it.effect(
  "challenges missing credentials without counting them and throttles before password lookup",
  () =>
    Effect.gen(function* () {
      const calls: string[] = [];
      const layer = auth({
        attempts: makeAttempts({
          check: () => {
            calls.push("check");
            return { allowed: false, retryAfterSeconds: 45 };
          },
          consume: () => expect.fail("a refusal cannot count an attempt"),
        }),
        passwordOwner: () => expect.fail("throttled before lookup"),
      });
      const denied = yield* authenticate(new Request(url), "sign-in").pipe(
        Effect.provide(layer),
        Effect.flip,
      );
      expect(denied).toMatchObject({ code: "UNAUTHORIZED" });
      expect(calls).toEqual([]);
      const blocked = yield* authenticate(
        new Request(url, { headers: { authorization } }),
        "sign-in",
      ).pipe(Effect.provide(layer), Effect.flip);
      expect(blocked).toMatchObject({
        _tag: "WebDavThrottled",
        retryAfterSeconds: 45,
      });
      expect(calls).toEqual(["check"]);
    }),
);

it.effect(
  "checks permission before inspecting paths named by requests and tagged If headers",
  () =>
    Effect.gen(function* () {
      const denied = accessFor({ ...user, role: "user" }, []);
      const storage = drive(() =>
        expect.fail("a hidden path must not be inspected"),
      );
      const request = new Request(url, { headers: { authorization } });
      const error = yield* handle(request).pipe(
        Effect.provide(
          Layer.mergeAll(
            auth({ access: () => Effect.succeed(denied) }),
            storage,
            fileLayer({}),
          ),
        ),
        Effect.flip,
      );
      expect(error).toMatchObject({ code: "FORBIDDEN" });
      const condition = parse('</dav/document> (["v1"])');
      expect(
        yield* ifHeaderHolds(condition, new URL(url), "other", denied).pipe(
          Effect.provide(storage),
        ),
      ).toBe(false);
    }),
);

it.effect(
  "audits a revoked password during the MKCOL recheck before touching the destination",
  () =>
    Effect.gen(function* () {
      const calls: string[] = [];
      const account = auth({
        passwordOwner: () =>
          Effect.sync(() => {
            calls.push("lookup");
            return calls.length === 1 ? user.id : null;
          }),
        auditFailure: (email) =>
          Effect.sync(() => {
            calls.push(email);
          }),
      });
      const request = new Request(url, {
        method: "MKCOL",
        headers: { authorization },
      });
      const error = yield* handle(request).pipe(
        Effect.provide(
          Layer.mergeAll(
            account,
            drive(() => Effect.succeed(null)),
            fileLayer({}),
          ),
        ),
        Effect.flip,
      );
      expect(error).toMatchObject({ code: "UNAUTHORIZED" });
      expect(calls).toEqual(["lookup", "lookup", "Alice@example.test"]);
    }),
);

it.effect(
  "discards staged PUT content on a failed timestamp update and preserves the host failure",
  () =>
    Effect.gen(function* () {
      const failure = new DriveFailure({
        operation: "utimes",
        cause: "read-only",
      });
      const discarded: string[] = [];
      const files = fileLayer({
        stage: () =>
          Effect.succeed({
            path: "stage",
            discard: async () => {
              discarded.push("stage");
            },
          }),
        setMtime: () => failure,
      });
      const request = new Request(url, {
        method: "PUT",
        headers: { authorization, "x-oc-mtime": "123" },
      });
      const error = yield* handle(request).pipe(
        Effect.provide(writeLayer(files)),
        Effect.flip,
      );
      expect(error).toBe(failure);
      expect(discarded).toEqual(["stage"]);
    }),
);

const heldLock = (path: string) =>
  Effect.acquireRelease(
    Effect.sync(() => lockFile(path, { userId: user.id })),
    (lock) =>
      Effect.sync(() => {
        if (locksCovering(path).some((active) => active.token === lock.token))
          unlockFile(path, user.id, `<${lock.token}>`);
      }),
  );

it.effect(
  "rechecks a tagged If token under the mutation lock and discards a stale PUT",
  () =>
    Effect.gen(function* () {
      const path = "conditional-resource";
      const held = yield* heldLock(path);
      const calls: string[] = [];
      const files = fileLayer({
        stage: () =>
          Effect.sync(() => {
            calls.push("stage");
            unlockFile(path, user.id, `<${held.token}>`);
            return {
              path: "stage",
              discard: async () => {
                calls.push("discard");
              },
            };
          }),
        commit: (credentials, _, target) =>
          withMutation(
            [target],
            credentials,
            Effect.sync(() => expect.fail("stale PUT reached publication")),
          ),
      });
      const request = new Request(url, {
        method: "PUT",
        headers: { authorization, if: `</dav/${path}> (<${held.token}>)` },
      });
      const error = yield* handle(request).pipe(
        Effect.provide(writeLayer(files)),
        Effect.flip,
      );
      expect(error).toMatchObject({
        _tag: "DriveFailure",
        cause: { code: "PRECONDITION_FAILED" },
      });
      expect(calls).toEqual(["stage", "discard"]);
    }),
);

it.effect(
  "interrupting a staged PUT before publication releases the staging file once",
  () =>
    Effect.gen(function* () {
      const entered = yield* Deferred.make<void>();
      let discarded = 0;
      const files = fileLayer({
        stage: () =>
          Effect.succeed({
            path: "stage",
            discard: async () => {
              discarded++;
            },
          }),
        commit: () =>
          Deferred.succeed(entered, undefined).pipe(
            Effect.andThen(Effect.never),
          ),
      });
      const request = new Request(url, {
        method: "PUT",
        headers: { authorization },
      });
      const fiber = yield* handle(request).pipe(
        Effect.provide(writeLayer(files)),
        Effect.forkScoped,
      );
      yield* Deferred.await(entered);
      yield* Fiber.interrupt(fiber);
      expect(discarded).toBe(1);
    }),
);

it.effect(
  "refuses a conflicting LOCK before a request can create an empty file",
  () =>
    Effect.gen(function* () {
      const held = yield* heldLock("document");
      const request = new Request(url, {
        method: "LOCK",
        headers: { authorization },
      });
      const error = yield* acquire(
        request,
        "document",
        { userId: user.id },
        {
          scope: "exclusive",
          depth: "infinity",
          timeoutSeconds: 600,
          owner: "",
        },
      ).pipe(Effect.provide(writeLayer(fileLayer({}))), Effect.flip);
      expect(error).toMatchObject({
        _tag: "DriveFailure",
        cause: { name: "FileLockedError" },
      });
      expect(locksCovering("document")).toEqual([held]);
    }),
);

it.effect(
  "COPY checks destination writes before looking up a hidden destination",
  () =>
    Effect.gen(function* () {
      const reader = accessFor({ ...user, role: "user" }, [
        {
          id: "source",
          subject: { type: "user", id: user.id },
          path: "document",
          permission: "read",
        },
      ]);
      const inspected: string[] = [];
      const request = new Request(url, {
        method: "COPY",
        headers: { authorization, destination: "/dav/private/missing" },
      });
      const storage = drive((path) =>
        Effect.sync(() => {
          inspected.push(path);
          return null;
        }),
      );
      const error = yield* handle(request).pipe(
        Effect.provide(
          Layer.mergeAll(
            auth({ access: () => Effect.succeed(reader) }),
            storage,
            fileLayer({}),
          ),
        ),
        Effect.flip,
      );
      expect(error).toMatchObject({
        code: "FORBIDDEN",
        message:
          "You need write permission for this item. Ask its owner for access.",
      });
      expect(inspected).toEqual(["/drive/document"]);
    }),
);

it.effect("refuses a partial PUT before staging any content", () =>
  Effect.gen(function* () {
    const response = yield* handle(
      new Request(url, {
        method: "PUT",
        headers: { authorization, "content-range": "bytes 50-99/100" },
        body: "tail",
      }),
    ).pipe(Effect.provide(writeLayer(fileLayer({}))));
    expect(response.status).toBe(400);
  }),
);

const fileStats = NodeFS.statSync(import.meta.filename);
const currentTag = fileTag({ mtime: fileStats.mtimeMs, size: fileStats.size });

const conditional = (
  method: string,
  headers: Record<string, string>,
  operations: Partial<WebDavFiles["Service"]>,
  stat: Drive["Service"]["stat"] = () => Effect.succeed(fileStats),
) =>
  handle(
    new Request(url, { method, headers: { authorization, ...headers } }),
  ).pipe(
    Effect.provide(Layer.mergeAll(auth(), drive(stat), fileLayer(operations))),
  );

it.effect(
  "refuses DELETE, MOVE, COPY and PROPPATCH when an entity tag condition fails",
  () =>
    Effect.gen(function* () {
      const failing: Record<string, string>[] = [
        { "if-match": '"stale"' },
        { "if-none-match": currentTag },
        { "if-match": '"stale"', if: `([${currentTag}])` },
      ];
      for (const method of ["DELETE", "MOVE", "COPY", "PROPPATCH"])
        for (const condition of failing)
          expect(
            (yield* conditional(
              method,
              { ...condition, destination: "/dav/other" },
              {},
            )).status,
          ).toBe(412);
    }),
);

it.effect(
  "deletes when If-Match names the current version or the item is missing",
  () =>
    Effect.gen(function* () {
      const trashed: string[] = [];
      const trash: WebDavFiles["Service"]["trash"] = (_, target) =>
        Effect.sync(() => {
          trashed.push(target);
          return expect.fail("reached trash");
        });
      for (const [match, stats] of [
        [`"other", ${currentTag}`, fileStats],
        ['"stale"', null],
      ] as const)
        yield* conditional("DELETE", { "if-match": match }, { trash }, () =>
          Effect.succeed(stats),
        ).pipe(Effect.exit);
      expect(trashed).toEqual(["document", "document"]);
    }),
);

it.effect(
  "rechecks If-Match under the mutation lock before deleting a newer version",
  () =>
    Effect.gen(function* () {
      let current = fileStats;
      const error = yield* conditional(
        "DELETE",
        { "if-match": currentTag },
        {
          trash: (_, target) =>
            Effect.suspend(() => {
              current = NodeFS.statSync(import.meta.dirname);
              return withMutation(
                [target],
                { userId: user.id },
                Effect.sync(() => expect.fail("deleted a newer version")),
              );
            }),
        },
        () => Effect.sync(() => current),
      ).pipe(Effect.flip);
      expect(error).toMatchObject({
        _tag: "DriveFailure",
        cause: { code: "PRECONDITION_FAILED" },
      });
    }),
);

it.effect("reads the lock table once for a whole folder listing", () =>
  Effect.gen(function* () {
    const folder = NodeFS.statSync(import.meta.dirname);
    const lock = {
      path: "document/b",
      token,
      userId: user.id,
      scope: "exclusive",
      depth: "infinity",
      owner: "",
      timeoutSeconds: 600,
      expiresAt: Number.MAX_SAFE_INTEGER,
    } as const;
    let reads = 0;
    yield* Effect.acquireRelease(
      Effect.sync(() =>
        setFileLockStore({
          active: () => {
            reads++;
            return [lock];
          },
          add: unexpected,
          refresh: unexpected,
          remove: unexpected,
        }),
      ),
      () => Effect.sync(() => setFileLockStore(null)),
    );
    const names = ["a", "b", "c"];
    const storage = Layer.succeed(Drive, {
      root: () => "/drive",
      join: (base, path) => `${base}/${path}`,
      locate: (relative) =>
        Effect.succeed({ relative, absolute: `/drive/${relative}` }),
      stat: () => Effect.succeed(folder),
      children: () =>
        Effect.succeed(
          names.map((name) => ({ name, type: "dir", mtime: null, size: null })),
        ),
      statChildren: () => Effect.succeed(names.map(() => folder)),
    });
    const list = (body?: string) =>
      handle(
        new Request(url, {
          method: "PROPFIND",
          headers: { authorization, depth: "1" },
          body,
        }),
      ).pipe(
        Effect.provide(
          Layer.mergeAll(
            auth(),
            storage,
            fileLayer({ properties: () => Effect.succeed(new Map()) }),
          ),
        ),
        Effect.flatMap((response) => Effect.promise(() => response.text())),
      );
    const text = yield* list();
    expect(text.match(/<d:response>/g)).toHaveLength(4);
    expect(text.match(/<d:activelock>/g)).toHaveLength(1);
    expect(reads).toBe(1);
    yield* list(
      '<propfind xmlns="DAV:"><prop><resourcetype/></prop></propfind>',
    );
    expect(reads).toBe(1);
  }),
);
