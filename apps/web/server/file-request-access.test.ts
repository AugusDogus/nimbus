import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import { FileRequestLimits } from "./file-request-access";

const limiters = [
  FileRequestLimits.uploadsPerClientAndLink,
  FileRequestLimits.uploadsPerClient,
  FileRequestLimits.uploadsPerLink,
];
const reset = () => {
  for (const limiter of limiters) limiter.clear();
};
beforeEach(() => {
  reset();
  setSystemTime(1_800_000_000_000);
});
afterEach(() => {
  reset();
  setSystemTime();
});

test("uploads refused for one visitor do not use up what the link accepts from others", () => {
  const decisions = Array.from({ length: 50 }, () =>
    FileRequestLimits.admit("visitor", "link"),
  );
  expect(decisions.filter((decision) => decision.allowed)).toHaveLength(20);
  expect(decisions.at(-1)).toMatchObject({ allowed: false });
  const others = Array.from({ length: 981 }, () =>
    FileRequestLimits.uploadsPerLink.consume("link"),
  );
  expect(others.filter((decision) => decision.allowed)).toHaveLength(980);
});
