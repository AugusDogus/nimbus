import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type { McpFailure } from "../../contracts/mcp";
import { McpOAuth } from "../../implementation/mcp";
import type { OAuthContext } from "./context";

export const runMcp = <A>(program: Effect.Effect<A, McpFailure>) =>
  program.pipe(
    Effect.mapError((error) => error.cause),
    Effect.runPromise,
  );

export const oauthLayer = (context: OAuthContext) =>
  Layer.succeed(McpOAuth, context);

export const runOAuth = <A>(
  context: OAuthContext,
  program: Effect.Effect<A, McpFailure, McpOAuth>,
) => runMcp(Effect.provide(program, oauthLayer(context)));
