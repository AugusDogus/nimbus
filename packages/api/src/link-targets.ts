import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { isWithinPath } from "./safe-path";

/** Why `paths` cannot be one link's targets, or null when they can. */
function problem(paths: readonly string[]): string | null {
  const seen = new Set<string>();
  for (const path of paths) {
    if (seen.has(path)) return `"${path}" is listed more than once.`;
    seen.add(path);
  }
  for (const path of paths)
    for (const other of ancestors(path))
      if (seen.has(other))
        return `"${path}" is inside ${other ? `"${other}"` : "the drive"}, which is shared already.`;
  return null;
}

/** The folders above `path`, nearest first, ending with the drive root "". */
function ancestors(path: string): string[] {
  if (path === "") return [];
  const above: string[] = [];
  for (
    let slash = path.lastIndexOf("/");
    slash > 0;
    slash = path.lastIndexOf("/", slash - 1)
  )
    above.push(path.slice(0, slash));
  above.push("");
  return above;
}

const schema = Schema.NonEmptyArray(Schema.String)
  .check(Schema.makeFilter((paths) => problem(paths) ?? true))
  .pipe(Schema.brand("LinkTargets"));

/**
 * The items a public link opens, by drive path: at least one, none listed twice and none inside
 * another, as a link to a folder already covers everything in it. Only `LinkTargets` makes one.
 */
export type LinkTargets = typeof schema.Type;

const decode = Schema.decodeUnknownResult(schema);

/** The outermost of `paths`, once each, sorted: what moves can leave of a valid set. */
function outermost(paths: readonly string[]): string[] {
  const unique = new Set(paths);
  return [...unique]
    .filter((path) => !ancestors(path).some((above) => unique.has(above)))
    .sort();
}

export const LinkTargets = {
  schema,
  /** `paths` as one link's targets, in path order, or why they cannot be. */
  parse(
    paths: readonly string[],
  ):
    | { kind: "valid"; targets: LinkTargets }
    | { kind: "invalid"; reason: string } {
    if (paths.length === 0)
      return { kind: "invalid", reason: "Choose at least one item to share." };
    const decoded = decode([...paths].sort());
    if (Result.isSuccess(decoded))
      return { kind: "valid", targets: decoded.success };
    return {
      kind: "invalid",
      reason: problem(paths) ?? "These items cannot share one link.",
    };
  },
  /**
   * A link's targets as stored, or null when it has none. Moves can place one target inside
   * another; the outer one already covers it, so only the outermost are kept.
   */
  fromStored(paths: readonly string[]): LinkTargets | null {
    return Option.getOrNull(Result.getSuccess(decode(outermost(paths))));
  },
  /** The target `path` is at or inside, if any. */
  covering(targets: LinkTargets, path: string): string | undefined {
    return targets.find((target) => isWithinPath(target, path));
  },
  /** Whether `a` and `b` name the same items, in any order. */
  same(a: readonly string[], b: readonly string[]): boolean {
    const left = new Set(a);
    return left.size === new Set(b).size && b.every((path) => left.has(path));
  },
  /** For a record kept with one target: how many others the link opens, when it has any. */
  others(targets: LinkTargets): { others?: number } {
    return targets.length > 1 ? { others: targets.length - 1 } : {};
  },
  /**
   * One target's path standing for the link in records that name one place, such as the audit
   * trail: the first, with how many others the link covers.
   */
  label(targets: LinkTargets): string {
    const [first, ...rest] = targets;
    if (rest.length === 0) return first;
    return `${first} and ${rest.length} other ${rest.length === 1 ? "item" : "items"}`;
  },
} as const;
