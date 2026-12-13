import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import type { Access } from "@nimbus/api/access";
import type { DriveFailure } from "@nimbus/api/drive-runtime";
import { LibraryDenied } from "../contracts/library";
import type { LibraryInput } from "../libraries/libraries";

type Update = LibraryInput & {
  id: string;
  acknowledgedDevices: readonly string[];
};
type Existing = { id: string; title: string };
type Saved = { id: string };
type Write<A> = Effect.Effect<A, DriveFailure | LibraryDenied>;

export class LibrarySettings extends Context.Service<
  LibrarySettings,
  {
    readonly folder: (access: Access, requested: string) => Write<string>;
    readonly owned: (owner: string, id: string) => Write<Existing | undefined>;
    readonly insert: (access: Access, input: LibraryInput) => Write<Saved>;
    readonly replace: (
      access: Access,
      library: Existing,
      input: Update,
    ) => Write<Saved>;
  }
>()("@nimbus/web/server/implementation/library-settings/LibrarySettings") {}

export const impersonated = new LibraryDenied({
  error: {
    kind: "forbidden",
    message:
      "You are signed in as this person by an administrator, so you cannot change their libraries. Stop impersonating to return to your own account. Nothing was changed.",
  },
});

export const notFound = new LibraryDenied({
  error: {
    kind: "not_found",
    message:
      "This library was deleted or belongs to someone else. Reload the page to see your libraries.",
  },
});

const maxFolders = 20;
const maxTitle = 120;

const parse = Effect.fn("LibrarySettings.parse")(function* (
  access: Access,
  input: LibraryInput,
) {
  const title = input.title.normalize("NFC").trim();
  if (!title || [...title].length > maxTitle || /\p{Cc}/u.test(title))
    return yield* new LibraryDenied({
      error: {
        kind: "invalid",
        message: `Give the library a name of 1 to ${maxTitle} characters. Nothing was saved.`,
      },
    });
  if (input.folders.length === 0 || input.folders.length > maxFolders)
    return yield* new LibraryDenied({
      error: {
        kind: "invalid",
        message: `Choose 1 to ${maxFolders} folders for the library. Nothing was saved.`,
      },
    });
  const store = yield* LibrarySettings;
  const folders = yield* Effect.forEach(input.folders, (requested) =>
    store.folder(access, requested),
  );
  return { title, folders: [...new Set(folders)] };
});

export const create = Effect.fn("LibrarySettings.create")(function* (
  access: Access,
  asOther: boolean,
  input: LibraryInput,
) {
  if (asOther) return yield* impersonated;
  const store = yield* LibrarySettings;
  const parsed = yield* parse(access, input);
  return yield* store.insert(access, parsed);
});

export const update = Effect.fn("LibrarySettings.update")(function* (
  access: Access,
  asOther: boolean,
  input: Update,
) {
  if (asOther) return yield* impersonated;
  const store = yield* LibrarySettings;
  const library = yield* store.owned(access.user.id, input.id);
  if (!library) return yield* notFound;
  const parsed = yield* parse(access, input);
  return yield* store.replace(access, library, { ...input, ...parsed });
});

export const changeDevice = Effect.fn("LibrarySettings.changeDevice")(
  function* (
    action: "revoke" | "cancel",
    asOther: boolean,
    change: Effect.Effect<boolean, DriveFailure>,
  ) {
    if (asOther)
      return yield* new LibraryDenied({
        error: {
          kind: "forbidden",
          message:
            action === "revoke"
              ? "You are signed in as this person by an administrator, so you cannot disconnect their devices. Nothing was changed."
              : "You are signed in as this person by an administrator, so you cannot change their devices. Nothing was changed.",
        },
      });
    if (!(yield* change))
      return yield* new LibraryDenied({
        error: {
          kind: "not_found",
          message:
            action === "revoke"
              ? "This device is already disconnected. Reload the page to see your devices."
              : "This device already finished pairing, or the approval expired. Reload the page to see your devices.",
        },
      });
  },
);
