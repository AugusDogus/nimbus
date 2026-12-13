import { expect, it } from "@effect/vitest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { accessFor } from "../access";
import type { Group } from "../drive-store";
import { driveLayer } from "../safe-path";
import {
  ManagementEvents,
  groups,
  people,
  revoke,
  saveGroup,
} from "./management";

const member = {
  id: "reader",
  role: "user",
  banned: false,
  name: "Sam",
  email: "sam@example.test",
};
const reader = accessFor(member, []);
const admin = accessFor({ ...member, role: "admin" }, []);
const events = Layer.succeed(ManagementEvents, {
  grantChanged: () => expect.fail("No grant was changed"),
  groupSaved: () => Effect.void,
  groupRemoved: () => expect.fail("No group was removed"),
});

it.effect("denies directory and group mutations before reading accounts", () =>
  Effect.gen(function* () {
    const store = {
      listUsers: () => expect.fail("Account directory was read"),
      listGroups: () => expect.fail("Group membership was read"),
      saveGroup: () => expect.fail("Group was changed"),
    };
    const read = yield* Effect.flip(people(store, reader, ""));
    const save = yield* Effect.flip(
      saveGroup(store, reader, { name: "Team", memberIds: [] }),
    );
    expect(read).toMatchObject({ code: "FORBIDDEN" });
    expect(save).toMatchObject({ code: "FORBIDDEN" });
  }).pipe(
    Effect.provide(
      Layer.mergeAll(driveLayer, events, SecureRandom.layerWebCrypto),
    ),
  ),
);

it.effect(
  "validates group changes and shows memberships only to administrators",
  () =>
    Effect.gen(function* () {
      const rows: Group[] = [];
      const store = {
        listUsers: async () => [member],
        listGroups: async () => rows,
        saveGroup: async (group: Group) => {
          rows.push(group);
        },
      };
      const team = { name: "Team", memberIds: [member.id, member.id] };
      yield* saveGroup(store, admin, team);
      const duplicate = yield* Effect.flip(saveGroup(store, admin, team));
      expect(duplicate).toMatchObject({ code: "CONFLICT" });
      const missing = yield* Effect.flip(
        saveGroup(store, admin, { name: "Missing", memberIds: ["gone"] }),
      );
      expect(missing).toMatchObject({ code: "BAD_REQUEST" });
      expect(yield* groups(store, reader)).toMatchObject([
        { name: "Team", memberIds: [] },
      ]);
      expect(yield* groups(store, admin)).toMatchObject([
        { name: "Team", memberIds: [member.id] },
      ]);
    }).pipe(Effect.provide(Layer.merge(events, SecureRandom.layerWebCrypto))),
);

it.effect("cannot revoke a grant by id through a different path", () =>
  Effect.gen(function* () {
    const failure = yield* Effect.flip(
      revoke(
        {
          grantsForPath: async () => [],
          removeGrant: () => expect.fail("Grant was removed"),
        },
        admin,
        "",
        "other-id",
      ),
    );
    expect(failure).toMatchObject({ code: "NOT_FOUND" });
  }).pipe(Effect.provide(Layer.merge(events, driveLayer))),
);
