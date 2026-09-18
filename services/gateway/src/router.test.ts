import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { Router } from "./router.js";

const router = new Router(JSON.parse(readFileSync(new URL("../routes.json", import.meta.url), "utf8")));

describe("Router", () => {
  it("maps methods and paths to action/resource", () => {
    expect(router.match("GET", "/api/docs/readme")).toEqual({ public: false, action: "can_view", resource: "doc:readme" });
    expect(router.match("patch", "/api/docs/readme/")).toEqual({ public: false, action: "can_edit", resource: "doc:readme" });
    expect(router.match("POST", "/api/databases/prod/query")).toEqual({ public: false, action: "can_query", resource: "database:prod" });
  });

  it("recognises public routes", () => {
    expect(router.match("GET", "/api/health")).toEqual({ public: true });
  });

  it("returns null for unmapped routes (deny by default)", () => {
    expect(router.match("POST", "/api/docs/readme")).toBeNull();
    expect(router.match("GET", "/api/unknown")).toBeNull();
  });

  it("rejects ids that could smuggle another object", () => {
    expect(router.match("GET", "/api/docs/a%23owner")).toBeNull();
    expect(router.match("GET", "/api/docs/a%3Adoc")).toBeNull();
    expect(router.match("GET", "/api/docs/%2E%2E%2Fx")).toBeNull();
  });
});
