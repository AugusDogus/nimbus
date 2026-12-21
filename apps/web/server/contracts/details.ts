import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { Permission } from "@nimbus/api/drive-store";

/** Someone with access, as the Sharing section lists them. */
export type PersonWithAccess = {
  permission: Permission;
  via: string | null;
} & (
  | { kind: "user"; id: string; name: string; you: boolean }
  | { kind: "group"; id: string; name: string; members: number | null }
);

/** An event as its reader may see it. */
export type ActivityView =
  | {
      kind:
        | "uploaded"
        | "replaced"
        | "edited"
        | "trashed"
        | "restored"
        | "version_restored"
        /** Access or links changed; details are for those who manage sharing. */
        | "sharing_changed";
    }
  | { kind: "renamed"; from: string }
  /** Folder names only where the reader may open that folder. */
  | { kind: "moved"; from: string | null; to: string | null }
  | { kind: "copied"; from: string | null }
  | {
      kind: "access_added" | "access_removed";
      subject: string;
      permission: Permission;
    }
  /**
   * `mode` is null where the history does not know it; `others` counts the link's other items.
   * See FileActivity.
   */
  | {
      kind: "link_created" | "link_updated" | "link_removed";
      mode: string | null;
      others: number;
    }
  /** The item was taken out of a link. */
  | { kind: "link_item_removed"; mode: string };

const item = Schema.Struct({ path: Schema.String });
export const pathInput = Schema.toStandardSchemaV1(item);
const activity = Schema.Struct({
  ...item.fields,
  before: Schema.optional(Schema.Int),
  limit: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 50 })).pipe(
    Schema.withDecodingDefault(Effect.succeed(20)),
  ),
});
export type ActivityPage = Omit<typeof activity.Type, "path">;
export const activityInput = Schema.toStandardSchemaV1(activity);

export type HashResult =
  | { kind: "ready"; sha256: string }
  | { kind: "too-large"; limit: number }
  /** The file was written while it was read, so the hash names no one version. */
  | { kind: "changed" };
