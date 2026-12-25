import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { QueryObserver } from "@tanstack/react-query";
import { CodeLoad } from "@/lib/code-load";
import { createQueryClient } from "@/lib/query-client";
import { readingQuery, writer } from "./use-reading";

const book = "Books/Mill.epub";
const saved = (location: string, revision: number) => ({
  location,
  fraction: 0.1,
  chapter: null,
  version: "v1",
  revision,
});

let served: ReturnType<typeof spyOn<typeof globalThis, "fetch">> | null = null;
// The build an answer names is compared with the page's own, which a test has none of.
let builds: ReturnType<typeof spyOn<typeof CodeLoad, "checkBuild">>;
beforeEach(() => {
  builds = spyOn(CodeLoad, "checkBuild").mockImplementation(() => {});
});
afterEach(() => {
  builds.mockRestore();
  served?.mockRestore();
  served = null;
});

/** Answers each procedure a request names with what `answer` gives for it. */
function serve(answer: (procedure: string) => Promise<unknown>) {
  const respond = async (input: string | URL | Request) => {
    const { pathname } = new URL(String(input), "https://nimbus.test");
    const procedures = pathname.replace("/api/trpc/", "").split(",");
    return Response.json(
      await Promise.all(
        procedures.map(async (procedure) => ({
          result: { data: await answer(procedure) },
        })),
      ),
    );
  };
  served = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(respond, { preconnect: globalThis.fetch.preconnect }),
  );
}

/** The first place a newly opened book is given. */
function firstPlace(client: ReturnType<typeof createQueryClient>) {
  const observer = new QueryObserver(client, readingQuery(book));
  const first = Promise.withResolvers<string | null>();
  const take = () => {
    const { data } = observer.getCurrentResult();
    if (data) first.resolve(data.location);
  };
  const close = observer.subscribe(take);
  take();
  return first.promise.finally(close);
}

test("a book opened again starts at the place saved since, not the one loaded before", async () => {
  let place = saved("page-10", 1);
  serve(async () => place);
  const client = createQueryClient();
  expect(await firstPlace(client)).toBe("page-10");
  place = saved("page-200", 2);
  await Bun.sleep(5);
  expect(await firstPlace(client)).toBe("page-200");
});

test("a book opened again at once waits for its closing save", async () => {
  let place = saved("page-10", 1);
  const release = Promise.withResolvers<void>();
  serve(async (procedure) => {
    if (procedure !== "details.saveReading") return place;
    await release.promise;
    place = saved("page-200", 2);
    return place.revision;
  });
  const save = writer(book, place, () => {});
  save({ location: "page-200", fraction: 0.6, chapter: null });
  const reopened = firstPlace(createQueryClient());
  await Bun.sleep(20);
  release.resolve();
  expect(await reopened).toBe("page-200");
});
