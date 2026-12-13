import * as BunRuntime from "@effect/platform-bun/BunRuntime";
import * as BunServices from "@effect/platform-bun/BunServices";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";
import { Trait } from "traits";

const folder = ".agents/traits";
class InvalidTrait extends Schema.TaggedError<InvalidTrait>()("InvalidTrait", {
  message: Schema.String,
}) {}

const read = Effect.fn("Traits.read")(function* (file: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = `${folder}/${file}`;
  const rule = yield* Trait.parse(yield* fs.readFileString(path), path);
  if (file !== `${rule.name}.md`)
    return yield* new InvalidTrait({
      message: `Rename ${path} to ${rule.name}.md to match the trait name.`,
    });
  return rule;
});

const check = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const files = (yield* fs.readDirectory(folder))
    .filter((file) => file.endsWith(".md"))
    .sort();
  if (!files.length)
    return yield* new InvalidTrait({
      message: `No traits found in ${folder}. Restore the checked-in rules.`,
    });
  const rules = yield* Effect.forEach(files, read);
  if (Bun.argv.includes("--show"))
    for (const rule of rules) yield* Console.log(Trait.serialize(rule));
  yield* Console.log(`Validated ${rules.length} local traits.`);
});
BunRuntime.runMain(Effect.provide(check, BunServices.layer));
