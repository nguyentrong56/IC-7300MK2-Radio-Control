import { describe, expect, it } from "vitest";
import { formatFreq, formatMHz, parseFreq, sUnits, sidebandFor } from "./radio";

describe("frequencies", () => {
  it("formats", () => {
    expect(formatFreq(14074000)).toBe("14.074.000");
    expect(formatFreq(7185500)).toBe("7.185.500");
    expect(formatMHz(14074000)).toBe("14.074 MHz");
    expect(formatMHz(7185500)).toBe("7.1855 MHz");
  });

  it.each([
    ["14.074", 14074000],
    ["14074", 14074000],
    ["7", 7000000],
    ["7074k", 7074000],
    ["7.074 MHz", 7074000],
    ["14074000", 14074000],
    ["146hz", 146],
    ["1,840", 1840000],
  ])("parses %s", (input, hz) => expect(parseFreq(input)).toBe(hz));

  it.each(["", "abc", "14.074.000", "-5", "0"])("rejects %s", (input) => expect(parseFreq(input)).toBeNull());

  it("picks the usual sideband", () => {
    expect(sidebandFor(7074000, "USB")).toBe("LSB");
    expect(sidebandFor(14074000, "LSB")).toBe("USB");
    expect(sidebandFor(5357000, "LSB")).toBe("USB");
    expect(sidebandFor(7030000, "CW")).toBe("CW");
  });
});

describe("S-meter", () => {
  it.each([
    [-127, "S0"],
    [-121, "S1"],
    [-79, "S8"],
    [-73, "S9"],
    [-53, "S9+20"],
    [-13, "S9+60"],
  ])("%d dBm is %s", (dbm, s) => expect(sUnits(dbm)).toBe(s));
});
