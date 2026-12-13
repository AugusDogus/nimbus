import * as Alchemy from "alchemy";
import * as Command from "alchemy/Command";
import * as Output from "alchemy/Output";
import * as Effect from "effect/Effect";
import path from "node:path";

// This local stack owns only rebuildable search assets. The supervisor owns server updates.
const outdir = ".alchemy/nimbus-semantic";

export default Alchemy.Stack(
  "NimbusLocal",
  { providers: Command.providers(), state: Alchemy.localState() },
  Effect.gen(function* () {
    const assets = yield* Command.Build("SemanticAssets", {
      command: `sh scripts/semantic-assets.sh ${outdir}`,
      outdir,
      timeout: "5 minutes",
      memo: { include: ["scripts/semantic-assets.sh"] },
    });
    const web = yield* Command.Dev("Nimbus", {
      command: "bun run dev",
      port: 3000,
      env: {
        NIMBUS_SEMANTIC_DIR: Output.map(assets.outdir, (dir) =>
          path.resolve(dir),
        ),
      },
    });
    return { url: web.url, semanticDir: assets.outdir };
  }),
);
