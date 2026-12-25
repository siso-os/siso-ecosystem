// The vendored EDG parser and UI capabilities must agree on the actions available to an app.
import assert from "node:assert/strict";
import { test } from "node:test";
import agency from "../../examples/agency-ops/edg.json" with { type: "json" };
import { ACTIONS as uiActions, isWriteCapability, parseCapability } from "../contract/index.ts";
import { ACTIONS, WRITE_ACTIONS, buildPlan, isObject, parseGraph, roleName } from "./spec.ts";

test("UI actions and write capabilities match the Bedrock grant plan", () => {
  assert.deepEqual(uiActions, ACTIONS);
  assert.deepEqual(uiActions.filter((action) => isWriteCapability(parseCapability("engagement:" + action))), WRITE_ACTIONS);
  const graph = parseGraph(agency);
  const engagement = buildPlan(graph).entities.find((plan) => plan.spec.entity === "engagement");
  assert.ok(engagement);
  const staff = engagement.tiers.find((plan) => plan.tier.name === "staff");
  assert.ok(staff && isObject(staff.grants));
  assert.equal(staff.role, roleName(graph, "staff"));
  assert.deepEqual(Object.keys(staff.grants), ["list", "get"]);
});
