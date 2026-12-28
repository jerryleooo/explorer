import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { authorizeParams, isAuthorizePath, isLoopbackRedirect } from "../web/connect/authorize";

describe("approval page helpers (#110 §8.1)", () => {
  it("only follows http redirects to this machine", () => {
    for (const ok of ["http://localhost:4000/callback?code=x", "http://127.0.0.1/cb", "http://[::1]:9/cb"]) expect(isLoopbackRedirect(ok), ok).toBe(true);
    for (const bad of [
      "https://localhost/cb",
      "http://example.com/cb",
      "http://localhost.example.com/cb",
      "http://127.0.0.1.example.com/cb",
      "http://localhost@example.com/cb",
      "http://user@localhost/cb",
      "javascript:alert(1)",
      "//localhost/cb",
      "/cb",
      "",
      null,
      undefined,
    ])
      expect(isLoopbackRedirect(bad), String(bad)).toBe(false);
  });

  it("passes on only the authorize parameters, and refuses a repeated one", () => {
    expect(authorizeParams("?client_id=a&state=&other=1")).toEqual({ client_id: "a", state: "" });
    expect(authorizeParams("?redirect_uri=a&redirect_uri=b")).toBeNull();
  });

  it("matches the approval path only", () => {
    expect(isAuthorizePath("/connect/authorize")).toBe(true);
    expect(isAuthorizePath("/connect/authorize/")).toBe(true);
    expect(isAuthorizePath("/connect/authorized")).toBe(false);
    expect(isAuthorizePath("/")).toBe(false);
  });

  it("serves every static document unframeable", () => {
    const headers = readFileSync("public/_headers", "utf8");
    expect(headers).toMatch(/^\/\*\n {2}Content-Security-Policy: frame-ancestors 'none'\n {2}X-Frame-Options: DENY$/m);
  });
});
