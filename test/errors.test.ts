import { expect, test } from "vitest";
import { GraphRunFailed, PaymentOutcomeUnknown, ServkitError } from "@hms1499/servkit";

test("errors carry their name and run ids", () => {
  const e = new GraphRunFailed("boom");
  expect(e).toBeInstanceOf(ServkitError);
  expect(e.name).toBe("GraphRunFailed");
  expect([e.runId, e.servRunId]).toEqual([null, null]);
});

test("PaymentOutcomeUnknown points to the receipt", () => {
  expect(new PaymentOutcomeUnknown("lost", "receipts/a.json").receiptPath).toBe("receipts/a.json");
});
