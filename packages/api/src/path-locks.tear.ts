import { assert, choice, expect, host, test } from "@anomaly/tear/mbt";
import { createPathLocks, type HeldScope } from "./path-locks";

const drive = (path: string) => ({ space: "drive", path });
const operations = {
  recover: [drive("")],
  rename: [drive("books"), drive("archive/books")],
  edit: [drive("books/chapter")],
  restore: [drive("archive"), { space: "trash", path: "books" }],
  upload: [drive("photos")],
} as const satisfies Record<string, readonly [HeldScope, ...HeldScope[]]>;

type Action = { op: keyof typeof operations };
const open = () => ({ locks: createPathLocks(), held: new Set<HeldScope>() });

// A real grant spans an asynchronous write. No other writer may enter either
// subtree meanwhile, including through the other side of a move.
const driveHost = host<ReturnType<typeof open>, Action, void, number>({
  open,
  async act({ locks, held }, { op }) {
    const scopes = operations[op];
    const release = await locks.acquire(scopes);
    try {
      for (const scope of scopes) {
        for (const other of held) {
          if (other.space !== scope.space) continue;
          const a = "/" + scope.path + "/";
          const b = "/" + other.path + "/";
          assert(
            scope.path !== "" &&
              other.path !== "" &&
              !a.startsWith(b) &&
              !b.startsWith(a),
            "exclusive-subtrees",
            op,
          );
        }
        held.add(scope);
      }
      await Promise.resolve();
    } finally {
      for (const scope of scopes) held.delete(scope);
      release();
    }
  },
  observe: ({ locks }) => locks.waiting,
});

export default test<Action, undefined, { drive: typeof driveHost }>({
  id: "path-locks",
  maxSteps: 12,
  concurrency: 3,
  hosts: { drive: driveHost },
  choices: () => [
    choice<Action>({ op: "recover" }),
    choice<Action>({ op: "rename" }),
    choice<Action>({ op: "edit" }),
    choice<Action>({ op: "restore" }),
    choice<Action>({ op: "upload" }),
  ],
  act(world, action) {
    world.hosts.drive.send(action);
  },
  check(world) {
    expect(world.snapshots.drive, "queue-drained").toEqual(0);
  },
});
