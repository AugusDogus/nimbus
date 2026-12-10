import { expect, test } from "bun:test";
import { NameSplit } from "./name-split";

test("a long name keeps its extension and the characters before it as its tail", () => {
  expect(NameSplit.of("Q4-board-deck-final-v4-notes.pdf")).toEqual({
    head: "Q4-board-deck-final-",
    tail: "v4-notes.pdf",
  });
});

test("a name no longer than the tail is all tail", () => {
  expect(NameSplit.of("Budget.xlsx")).toEqual({
    head: "",
    tail: "Budget.xlsx",
  });
  expect(NameSplit.of("Design-v4.pdf")).toEqual({
    head: "D",
    tail: "esign-v4.pdf",
  });
});

test("names without an extension, folders and dotfiles keep their last characters", () => {
  expect(NameSplit.of("Quarterly planning materials")).toEqual({
    head: "Quarterly planni",
    tail: "ng materials",
  });
  expect(NameSplit.of(".env")).toEqual({ head: "", tail: ".env" });
  expect(NameSplit.of(".config-for-the-local-server")).toEqual({
    head: ".config-for-the-",
    tail: "local-server",
  });
});

test("a long extension stays whole with a few characters before it", () => {
  expect(NameSplit.of("Holiday-edit-final.fcpbundle")).toEqual({
    head: "Holiday-edit-f",
    tail: "inal.fcpbundle",
  });
  // Words after a dot are not an extension: the usual tail applies.
  expect(NameSplit.of("Meeting notes v2.final draft for review")).toEqual({
    head: "Meeting notes v2.final draf",
    tail: "t for review",
  });
});

test("the tail starts at a non-space, its spaces going to the head", () => {
  expect(NameSplit.of("Family photos from the trip, all of them.zip")).toEqual(
    {
      head: "Family photos from the trip, all ",
      tail: "of them.zip",
    },
  );
  expect(NameSplit.of("Quarterly planning   materials")).toEqual({
    head: "Quarterly planning   ",
    tail: "materials",
  });
});

test("emoji and combining characters are never split", () => {
  const family = "👨‍👩‍👧‍👦";
  const { head, tail } = NameSplit.of(
    `Photos ${family}${family} from the trip.zip`,
  );
  expect(head + tail).toBe(`Photos ${family}${family} from the trip.zip`);
  expect(tail).toBe("the trip.zip");
  const accented = "Café";
  const split = NameSplit.of(`${accented.repeat(4)}.txt`);
  expect(split.tail).toBe(`${accented}${accented}.txt`);
  expect(split.head).toBe(`${accented}${accented}`);
});
