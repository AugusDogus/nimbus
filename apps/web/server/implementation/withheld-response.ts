import * as Effect from "effect/Effect";
import { io } from "@nimbus/api/drive-runtime";

const discard = (response: Response) => {
  const body = response.body;
  if (!body) return Effect.void;
  return io("discard public response", () => body.cancel()).pipe(
    Effect.catch(({ cause }) =>
      Effect.logWarning(
        "Nimbus could not close a public response it withheld. The visitor received none of it.",
        cause,
      ),
    ),
  );
};

export const WithheldResponse = {
  discard,
  instead: Effect.fn("WithheldResponse.instead")(function* (
    response: Response,
    replacement: () => Response,
  ) {
    yield* discard(response);
    return replacement();
  }),
} as const;
