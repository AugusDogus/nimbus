import { resolve, io, DriveRefusal } from "./drive-runtime";
import * as Effect from "effect/Effect";
import { z } from "zod";

import { acknowledgementSchema } from "./home-container-sharing";
import { McpScope } from "./mcp-scope";
import {
  additive,
  defineEffectTool,
  destructive,
  idempotentChange,
  isoTime,
  pageInput,
  pageOutput,
  paginate,
  pathInput,
  permissionSchema,
  readOnly,
} from "./mcp-tool";

const linkOutput = z.object({
  id: z.string().describe("Pass to revoke_public_link"),
  path: z
    .string()
    .nullable()
    .describe(
      "The item the link opens; the first, when it opens several. Null when you manage none of them now",
    ),
  paths: z
    .array(z.string())
    .describe(
      "Every item the link opens, or only those you still manage when you no longer manage all of them",
    ),
  otherItems: z
    .number()
    .describe(
      "Items the link also opens that you no longer manage, so they are not listed",
    ),
  url: z
    .string()
    .nullable()
    .describe(
      "Anyone with this URL can view and download the items. Null when you no longer manage every item, so you cannot copy or change the link, only revoke it",
    ),
  createdAt: z.string(),
  expiresAt: z.string().nullable(),
  passwordProtected: z.boolean(),
  downloadCount: z.number(),
});

type Link = {
  id: string;
  createdAt: number;
  expiresAt: number | null;
  passwordProtected: boolean;
  downloadCount: number;
} & (
  | { kind: "managed"; targets: readonly [string, ...string[]]; token: string }
  | {
      kind: "partial";
      managed: readonly string[];
      others: number;
      unreadable: number;
    }
);
const toLink = (origin: string, link: Link): z.input<typeof linkOutput> => {
  const paths = link.kind === "managed" ? link.targets : link.managed;
  return {
    id: link.id,
    path: paths[0] ?? null,
    paths: [...paths],
    otherItems: link.kind === "managed" ? 0 : link.others + link.unreadable,
    url: link.kind === "managed" ? `${origin}/s/${link.token}` : null,
    createdAt: isoTime(link.createdAt),
    expiresAt: link.expiresAt === null ? null : isoTime(link.expiresAt),
    passwordProtected: link.passwordProtected,
    downloadCount: link.downloadCount,
  };
};

const listLinks = defineEffectTool({
  name: "list_public_links",
  title: "List public links",
  description: "List the public links you created, newest first.",
  scope: McpScope.share,
  annotations: readOnly,
  input: z.object(pageInput(100, 500)),
  output: z.object({ links: z.array(linkOutput), ...pageOutput }),
  *run({ caller, context }, input) {
    const links = [
      ...(yield* io("shares.list", () => caller.shares.list())),
    ].sort((a, b) => b.createdAt - a.createdAt);
    const page = paginate(links, input);
    return {
      links: page.items.map((link) => toLink(context.origin, link)),
      nextCursor: page.nextCursor,
    };
  },
});

const createLink = defineEffectTool({
  name: "create_public_link",
  title: "Create public link",
  description:
    "Create a read-only public link to a file or folder you administer. Anyone with the URL can view and download it (a folder link includes everything inside) until it expires or is revoked. Confirm with the user before sharing content publicly. Sharing the folder that holds every user's home folder, or a folder above it such as the drive root, is refused unless a server administrator allowed it; then the call is refused until you confirm with the user and pass acknowledgeAllHomeFolders: true.",
  scope: McpScope.share,
  annotations: additive,
  input: z.object({
    path: pathInput,
    expiresAt: z.iso
      .datetime({ offset: true })
      .optional()
      .describe(
        "ISO 8601 time when the link stops working. Omit for no expiry.",
      ),
    password: z
      .string()
      .min(8)
      .max(128)
      .optional()
      .describe("Optional password visitors must enter"),
    acknowledgeAllHomeFolders: acknowledgementSchema,
  }),
  output: linkOutput,
  *run({ caller, context }, input) {
    const { token } = yield* io("shares.create", () =>
      caller.shares.create({
        path: input.path,
        expiresAt:
          input.expiresAt === undefined ? null : Date.parse(input.expiresAt),
        password: input.password,
        acknowledgeAllHomeFolders: input.acknowledgeAllHomeFolders,
      }),
    );
    const link = (yield* io("shares.list", () => caller.shares.list())).find(
      (entry) => entry.kind === "managed" && entry.token === token,
    );
    if (!link)
      return yield* new DriveRefusal({
        code: "NOT_FOUND",
        message:
          "The link was created but was removed before it could be returned, possibly by a concurrent move. List public links to check.",
      });
    return toLink(context.origin, link);
  },
});

const revokeLink = defineEffectTool({
  name: "revoke_public_link",
  title: "Revoke public link",
  description:
    "Permanently disable one of your public links. People who already downloaded the content keep their copies.",
  scope: McpScope.share,
  annotations: { ...destructive, idempotentHint: true },
  input: z.object({ linkId: z.uuid() }),
  output: z.object({ revoked: z.boolean() }),
  *run({ caller }, input) {
    if (
      !(yield* io("shares.list", () => caller.shares.list())).some(
        (link) => link.id === input.linkId,
      )
    )
      return yield* new DriveRefusal({
        code: "NOT_FOUND",
        message:
          "None of your public links has this id. Nothing was revoked. Use list_public_links to find it.",
      });
    yield* io("shares.revoke", () =>
      caller.shares.revoke({ id: input.linkId }),
    );
    return { revoked: true };
  },
});

const grantOutput = z.object({
  grantId: z.string().describe("Pass to revoke_permission"),
  subject: z.discriminatedUnion("type", [
    z.object({ type: z.literal("user"), name: z.string(), email: z.string() }),
    z.object({ type: z.literal("group"), name: z.string() }),
  ]),
  permission: permissionSchema,
});

const listPermissions = defineEffectTool({
  name: "list_permissions",
  title: "List permissions",
  description:
    "List people and groups granted access directly on a file or folder you administer. Access inherited from parent folders is not listed; check those folders too.",
  scope: McpScope.share,
  annotations: readOnly,
  input: z.object({ path: pathInput }),
  output: z.object({ path: z.string(), grants: z.array(grantOutput) }),
  *run({ caller }, input) {
    const target = yield* resolve(input.path);
    const grants = yield* io("access.permissions", () =>
      caller.access.permissions({ path: target.relative }),
    );
    const [people, groups] = yield* Effect.all(
      [
        io("access.people", () =>
          caller.access.people({ path: target.relative }),
        ),
        io("access.groups", () => caller.access.groups()),
      ],
      { concurrency: 2 },
    );
    return {
      path: target.relative,
      grants: grants.map((grant) => {
        if (grant.subject.type === "user") {
          const id = grant.subject.id;
          const person = people.find((entry) => entry.id === id);
          return {
            grantId: grant.id,
            subject: {
              type: "user" as const,
              name: person?.name ?? "Disabled account",
              email: person?.email ?? "",
            },
            permission: grant.permission,
          };
        }
        const id = grant.subject.id;
        return {
          grantId: grant.id,
          subject: {
            type: "group" as const,
            name:
              groups.find((group) => group.id === id)?.name ?? "Removed group",
          },
          permission: grant.permission,
        };
      }),
    };
  },
});

const grantPermission = defineEffectTool({
  name: "grant_permission",
  title: "Grant permission",
  description:
    "Give an existing Nimbus user (by email) or group (by name) read, write, or admin access to a file or folder you administer, including everything inside it. Granting again replaces that subject's permission on this path. Confirm with the user before widening access. Sharing the folder that holds every user's home folder, or a folder above it such as the drive root, is refused unless a server administrator allowed it; then the call is refused until you confirm with the user and pass acknowledgeAllHomeFolders: true.",
  scope: McpScope.share,
  annotations: idempotentChange,
  input: z.object({
    path: pathInput,
    subject: z.discriminatedUnion("type", [
      z.object({ type: z.literal("user"), email: z.email() }),
      z.object({ type: z.literal("group"), name: z.string().min(1).max(100) }),
    ]),
    permission: permissionSchema,
    acknowledgeAllHomeFolders: acknowledgementSchema,
  }),
  output: z.object({ path: z.string(), permission: permissionSchema }),
  *run({ caller }, input) {
    const target = yield* resolve(input.path);
    let id: string | undefined;
    if (input.subject.type === "user") {
      const email = input.subject.email.toLowerCase();
      id = (yield* io("access.people", () =>
        caller.access.people({ path: target.relative }),
      )).find((person) => person.email.toLowerCase() === email)?.id;
    } else {
      const name = input.subject.name;
      id = (yield* io("access.groups", () => caller.access.groups())).find(
        (group) => group.name === name,
      )?.id;
    }
    if (id === undefined)
      return yield* new DriveRefusal({
        code: "NOT_FOUND",
        message: `No active Nimbus ${input.subject.type} matches that ${input.subject.type === "user" ? "email" : "name"}. Nothing was shared. Ask an administrator to create it first.`,
      });
    yield* io("access.grant", () =>
      caller.access.grant({
        path: target.relative,
        subject: { type: input.subject.type, id },
        permission: input.permission,
        acknowledgeAllHomeFolders: input.acknowledgeAllHomeFolders,
      }),
    );
    return { path: target.relative, permission: input.permission };
  },
});

const revokePermission = defineEffectTool({
  name: "revoke_permission",
  title: "Revoke permission",
  description:
    "Remove a direct grant from a file or folder you administer. Access the subject inherits from parent folders or groups remains.",
  scope: McpScope.share,
  annotations: { ...destructive, idempotentHint: true },
  input: z.object({ path: pathInput, grantId: z.string().min(1) }),
  output: z.object({ revoked: z.boolean() }),
  *run({ caller }, input) {
    yield* io("access.revoke", () =>
      caller.access.revoke({ path: input.path, id: input.grantId }),
    );
    return { revoked: true };
  },
});

export const sharingTools = [
  listLinks,
  createLink,
  revokeLink,
  listPermissions,
  grantPermission,
  revokePermission,
];
