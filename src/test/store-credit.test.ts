import { describe, it, expect } from "vitest";
import {
  REFUND_DESTINATION_LABELS,
  formatSar,
  maxCreditForOrder,
  parseStoreCreditSettings,
  parseStoreCreditSummary,
  storeCreditReasonLabel,
} from "@/lib/store-credit";

describe("store credit settings", () => {
  it("defaults to enabled when the row is missing or partial", () => {
    expect(parseStoreCreditSettings(null)).toEqual({
      is_enabled: true,
      allow_checkout_use: true,
      min_apply_amount: 1,
    });
    expect(parseStoreCreditSettings({ min_apply_amount: 5 }).min_apply_amount).toBe(5);
  });

  it("honours explicit disabling", () => {
    const s = parseStoreCreditSettings({ is_enabled: false, allow_checkout_use: false });
    expect(s.is_enabled).toBe(false);
    expect(s.allow_checkout_use).toBe(false);
  });
});

describe("maxCreditForOrder", () => {
  it("never exceeds the balance or what is still payable", () => {
    expect(maxCreditForOrder(100, 40)).toBe(40);
    expect(maxCreditForOrder(25, 40)).toBe(25);
    expect(maxCreditForOrder(0, 40)).toBe(0);
    expect(maxCreditForOrder(50, 0)).toBe(0);
  });

  it("ignores negative input", () => {
    expect(maxCreditForOrder(-10, 40)).toBe(0);
    expect(maxCreditForOrder(40, -10)).toBe(0);
  });
});

describe("summary parsing", () => {
  it("returns null without a user", () => {
    expect(parseStoreCreditSummary({ balance: 10 })).toBeNull();
  });

  it("coerces numbers and flags", () => {
    const s = parseStoreCreditSummary({
      user_id: "u1",
      balance: "12.50",
      lifetime_credited: "30",
      lifetime_debited: "17.5",
      is_enabled: true,
      allow_checkout_use: false,
      min_apply_amount: "2",
      eligible: true,
    });
    expect(s?.balance).toBe(12.5);
    expect(s?.allow_checkout_use).toBe(false);
    expect(s?.min_apply_amount).toBe(2);
  });
});

describe("labels", () => {
  it("keeps the original payment method as the default refund wording", () => {
    expect(REFUND_DESTINATION_LABELS.original).toContain("وسيلة الدفع");
    expect(REFUND_DESTINATION_LABELS.store_credit).toContain("محفظة");
  });

  it("labels ledger reasons in Arabic", () => {
    expect(storeCreditReasonLabel("checkout_apply")).toBe("استخدام على طلب");
    expect(storeCreditReasonLabel("return_refund")).toBe("استرداد إرجاع");
    expect(storeCreditReasonLabel("unknown_reason")).toBe("unknown_reason");
  });

  it("formats money with two decimals", () => {
    expect(formatSar(12.3456)).toBe("12.35");
    expect(formatSar(null)).toBe("0.00");
  });
});
