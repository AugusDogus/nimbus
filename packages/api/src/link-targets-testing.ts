import { LinkTargets } from "./link-targets";

/** `paths` as one link's targets, for fixtures; throws when they cannot be. */
export function linkTargets(...paths: string[]): LinkTargets {
  const parsed = LinkTargets.parse(paths);
  if (parsed.kind === "invalid")
    throw new Error(`Invalid test link targets: ${parsed.reason}`);
  return parsed.targets;
}
