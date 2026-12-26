import type { CapturedDelivery, SessionDetails, State } from "@rewind/api/types";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Result } from "../src/screens/Session.js";

const delivery = (seq: number, messageId: string): CapturedDelivery => ({
  schemaVersion: 1,
  deliveryId: `d${seq}`,
  service: "inventory",
  seq,
  receivedAt: "2026-12-26T05:05:17.242Z",
  source: { topic: "shop.payments", partition: 0, offset: seq },
  type: "payment.completed",
  messageId,
  causationId: null,
  entities: ["sku:A"],
  payload: { orderId: "o1", sku: "A", amount: 1 },
});
const violation = { key: "sku:A", description: "onHand of A is -1" };
const messages = [delivery(3, "m1"), delivery(9, "m1")];
const render = (states: State[] | undefined, notes: string[] = []) =>
  renderToStaticMarkup(
    <Result
      session={{ id: "ses_1" } as SessionDetails}
      // Sessions from before milestone 5 have no states.
      result={{ violation, messages, notes, states: states as State[] }}
    />,
  );

describe("the result", () => {
  it("shows the state after each message, and marks the broken one", () => {
    const html = render([{ onHand: 0, reserved: 0 }, { onHand: -1, reserved: 0 }]);
    expect(html).toContain("<dt>On hand</dt><dd>0</dd>");
    expect(html).toContain('<div class="wrong"><dt>On hand</dt><dd>−1</dd></div>');
    expect(html.match(/class="wrong"/g)).toHaveLength(1);
  });

  it("marks only the second delivery as a repeat", () => {
    expect(render([]).split("delivered again")).toHaveLength(2);
  });

  it("works without states, or with one that is unknown", () => {
    expect(render(undefined)).not.toContain("<dl>");
    expect(render([null, { onHand: -1 }])).toContain("<dd>–</dd>");
  });

  it("shows notes", () => {
    expect(render([], ["A replay was slow"])).toContain("A replay was slow");
  });
});
