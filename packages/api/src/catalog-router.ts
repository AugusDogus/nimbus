import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import { contentsLayer } from "./content-search";
import * as Contract from "./contracts/catalog";
import { runDrive } from "./drive-runtime";
import * as Catalog from "./implementation/catalog";
import { protectedProcedure, router } from "./index";
import { adaptSearchError, namesLayer } from "./search-service";

const names = Layer.merge(namesLayer, Path.layer);
const contents = Layer.merge(contentsLayer, Path.layer);

export const catalogRouter = router({
  shared: protectedProcedure.query(({ ctx }) =>
    runDrive(Catalog.shared(ctx.drive, ctx.access)),
  ),
  search: protectedProcedure
    .input(Contract.search)
    .query(({ ctx, input, signal }) =>
      runDrive(
        Catalog.search(ctx.drive, ctx.access, input, signal).pipe(
          Effect.provide(names),
          adaptSearchError,
        ),
      ),
    ),
  searchText: protectedProcedure
    .input(Contract.text)
    .query(({ ctx, input, signal }) =>
      runDrive(
        Catalog.text(ctx.drive, ctx.access, input, signal).pipe(
          Effect.provide(contents),
          adaptSearchError,
        ),
      ),
    ),
  destinations: protectedProcedure
    .input(Contract.destinations)
    .query(({ ctx, input, signal }) =>
      runDrive(
        Catalog.destinations(ctx.drive, ctx.access, input, signal).pipe(
          Effect.provide(namesLayer),
          adaptSearchError,
        ),
      ),
    ),
  bookmarks: protectedProcedure.query(({ ctx }) =>
    runDrive(Catalog.bookmarks(ctx.drive, ctx.access)),
  ),
  bookmark: protectedProcedure
    .input(Contract.bookmark)
    .mutation(({ ctx, input }) =>
      runDrive(Catalog.bookmark(ctx.drive, ctx.access, input)),
    ),
});
