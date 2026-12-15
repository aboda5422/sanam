import { describe, it, expect } from "vitest";
import {
  activeLines,
  isAwaitingCustomer,
  isLineDropped,
  pendingSubstitutionCount,
  substitutionLabel,
} from "@/lib/substitutions";

const lines = [
  { id: "1", substitution_status: "none", quantity: 2, prepared_qty: 2 },
  { id: "2", substitution_status: "pending_customer", quantity: 1, prepared_qty: 0 },
  { id: "3", substitution_status: "cancelled", quantity: 3, prepared_qty: 0 },
  { id: "4", substitution_status: "substituted", quantity: 1, prepared_qty: 1 },
];

describe("substitution helpers", () => {
  it("labels every state in Arabic", () => {
    expect(substitutionLabel("pending_customer")).toBe("بانتظار اختيار العميل");
    expect(substitutionLabel("substituted")).toBe("تم استبداله ببديل");
    expect(substitutionLabel("cancelled")).toBe("ملغي لعدم التوفر");
    expect(substitutionLabel("none")).toBe("");
    expect(substitutionLabel(null)).toBe("");
    expect(substitutionLabel("unknown")).toBe("");
  });

  it("flags lines waiting on the customer", () => {
    expect(isAwaitingCustomer("pending_customer")).toBe(true);
    expect(isAwaitingCustomer("substituted")).toBe(false);
    expect(pendingSubstitutionCount(lines)).toBe(1);
  });

  it("drops cancelled lines from the active order", () => {
    expect(isLineDropped("cancelled")).toBe(true);
    expect(isLineDropped("none")).toBe(false);
    expect(activeLines(lines).map((l) => l.id)).toEqual(["1", "2", "4"]);
  });
});
