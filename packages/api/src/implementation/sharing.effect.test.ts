import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { accessFor } from "../access";
import { createShare, updateRequest } from "../contracts/sharing";
import { createTestFileRequestStore } from "../file-request-testing";
import { linkTargets } from "../link-targets-testing";
import * as Requests from "./file-requests";
import { share } from "./home-container-sharing";
import * as Shares from "./shares";
import { Sharing } from "./sharing";

const decodeShare = Schema.decodeUnknownEffect(createShare);
const decodeUpdate = Schema.decodeUnknownEffect(updateRequest);
const id = "73b630a4-10bf-44ab-8a63-429e33edff3e";
const owner = accessFor(
  {
    id: "owner",
    email: "owner@example.test",
    name: "Owner",
    role: "user",
    banned: false,
  },
  [],
);
const stored = {
  id,
  createdBy: owner.user.id,
  path: "docs",
  token: "secret",
  createdAt: 0,
  expiresAt: null,
  passwordHash: "private",
};
const limits = {
  note: null,
  maxFiles: null,
  maxFileBytes: null,
  maxTotalBytes: null,
};
const denied: Sharing["Service"] = {
  hash: () => expect.fail("A denied change must not hash a password"),
  audit: () => expect.fail("A denied change must not emit a success audit"),
  activity: () => expect.fail("A denied change must not publish activity"),
};

it.effect("defaults new links and redacts passwords in decoded inputs", () =>
  Effect.gen(function* () {
    const input = yield* decodeShare({
      path: "",
      expiresAt: null,
      password: "some-secret",
    });
    expect(input).toMatchObject({ mode: "download", maxDownloads: null });
    expect(Redacted.isRedacted(input.password)).toBe(true);
    expect(String(input.password)).not.toContain("some-secret");
  }),
);

it.effect("keeps passwords out of both link listings", () =>
  Effect.gen(function* () {
    const manager = accessFor({ ...owner.user, role: "admin" }, []);
    const links = yield* Shares.list(
      {
        listShares: async () => [
          {
            ...stored,
            targets: linkTargets(stored.path),
            downloadCount: 0,
            maxDownloads: null,
            mode: "view",
          },
        ],
      },
      manager,
    );
    const store = createTestFileRequestStore();
    yield* Effect.promise(() => store.create({ ...stored, ...limits }));
    const requests = yield* Requests.list(store, owner.user.id);
    expect(links[0]).toMatchObject({ passwordProtected: true });
    expect(requests[0]).toMatchObject({ passwordProtected: true });
    expect(links[0]).not.toHaveProperty("passwordHash");
    expect(requests[0]).not.toHaveProperty("passwordHash");
  }),
);

it.effect(
  "requires request ownership and folder administration before hashing",
  () =>
    Effect.gen(function* () {
      const store = createTestFileRequestStore();
      const input = yield* decodeUpdate({
        ...limits,
        id,
        expiresAt: null,
        password: { kind: "set", value: "some-secret" },
      });
      const attempt = Requests.update(store, owner, input).pipe(
        Effect.provideService(Sharing, denied),
        Effect.flip,
      );
      expect(yield* attempt).toMatchObject({ code: "NOT_FOUND" });
      yield* Effect.promise(() => store.create({ ...stored, ...limits }));
      expect(yield* attempt).toMatchObject({ code: "FORBIDDEN" });
    }),
);

it.effect(
  "never writes past the home policy or an unacknowledged warning",
  () =>
    Effect.gen(function* () {
      let allowed = false;
      const store = {
        listHomes: async () => [],
        listHomeContainers: async () => ["users"],
        homeContainerSharingAllowed: async () => allowed,
      };
      const writes: string[] = [];
      const write = Effect.sync(() => writes.push("created"));
      const refused = yield* Effect.flip(share(store, "", "link", true, write));
      expect(refused).toMatchObject({
        _tag: "HomesExposureRefusal",
        exposure: { kind: "refused" },
      });
      allowed = true;
      const warning = yield* Effect.flip(
        share(store, "", "uploadLink", false, write),
      );
      expect(warning).toMatchObject({
        _tag: "HomesExposureRefusal",
        exposure: { kind: "warn" },
      });
      expect(writes).toEqual([]);
      yield* share(store, "", "uploadLink", true, write);
      expect(writes).toEqual(["created"]);
    }),
);

it.effect(
  "reports a link turned off only once the store deleted it, with no success records otherwise",
  () =>
    Effect.gen(function* () {
      const link = {
        ...stored,
        targets: linkTargets(stored.path),
        downloadCount: 0,
        maxDownloads: null,
        mode: "view" as const,
      };
      const refused = yield* Shares.remove(
        { revokeShare: async () => ({ kind: "gone" }) },
        owner,
        link,
        { kind: "any", id: link.id },
      ).pipe(Effect.provideService(Sharing, denied), Effect.flip);
      expect(refused).toMatchObject({ code: "NOT_FOUND" });
      expect(refused.message).toContain("The link is unchanged.");
      const recorded: string[] = [];
      yield* Shares.remove(
        { revokeShare: async () => ({ kind: "done", value: undefined }) },
        owner,
        link,
        { kind: "any", id: link.id },
      ).pipe(
        Effect.provideService(Sharing, {
          ...denied,
          audit: (_user, event) =>
            Effect.sync(() => recorded.push(event.action)),
          activity: (_user, _path, activity) =>
            Effect.sync(() => recorded.push(activity.action)),
        }),
      );
      expect(recorded).toEqual(["link_removed", "share.revoked"]);
    }),
);
