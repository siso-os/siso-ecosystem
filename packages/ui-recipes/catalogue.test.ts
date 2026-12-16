// ui-hub MIT pack proofs: the copied JSON is the pack byte-for-byte (sha256 from MANIFEST.json), the planet catalogue holds
// 113 permissive / 14 blocked rows, allowed MIT components pass, blocked libraries / Pro-tier / unknown ids are rejected,
// curated picks resolve, and THIRD_PARTY_NOTICES text is deterministic.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, statSync } from "node:fs";
import { sha256 } from "../contract/contract.api.ts";
import {
  blockedImport, checkLibraryLicence, classifyComponent, generateThirdPartyNotices, isAllowedComponent, loadLicenceFence, loadPlanetLibraries,
  loadUiCatalogue, loadUiTaxonomy, parseUiCatalogue, pickForCategory,
} from "./index.ts";

const at = (rel: string): string => new URL(rel, import.meta.url).pathname;
const CATALOGUE = at("../../corpus/ui/catalogue.json");
const PLANET = at("../../corpus/ui/planet-libraries.json");
const FENCE = at("./licence-fence.json");
const TAXONOMY = at("./taxonomy.json");
const MAX_JSON = 256 * 1024;

describe("ui-hub pack data", () => {
  it("catalogue.json and licence-fence.json match the sha256 and byte counts the pack MANIFEST recorded", () => {
    assert.equal(sha256(readFileSync(CATALOGUE)), "7c2b4f40944a0edfec6e9b97367fbfb9f4553111f3f3ae2aeffdcb8bbce5e52d");
    assert.equal(statSync(CATALOGUE).size, 153180);
    assert.equal(sha256(readFileSync(FENCE)), "c3fa2e7309c28f0f4bfa09e905655baf95aa3506a32eff4435b8ea57edca37d1");
    assert.equal(statSync(FENCE).size, 23245);
  });
  it("every carried JSON blob stays under 256 KiB", () => {
    for (const f of [CATALOGUE, PLANET, FENCE, TAXONOMY]) assert.ok(statSync(f).size < MAX_JSON, `${f} is ${statSync(f).size} bytes`);
  });
  it("the catalogue holds 299 unique ids and 25 picks; the planet holds 113 permissive and 14 blocked rows", () => {
    const cat = loadUiCatalogue();
    assert.equal(cat.components.size, 299);
    assert.equal(cat.picks.length, 25);
    const planet = loadPlanetLibraries();
    assert.equal(planet.permissive.length, 113);
    assert.equal(planet.blocked.length, 14);
    const allowed = new Set(loadLicenceFence().allowedSpdx);
    for (const p of planet.permissive) assert.ok(allowed.has(p.spdx), `${p.name}: ${p.spdx} is not an allowed SPDX id`);
  });
  it("the fence carries LF-1..LF-7 and exactly the three finding codes; the taxonomy carries 15 principles and 86 slots", () => {
    const fence = loadLicenceFence();
    assert.deepEqual(fence.rules.map((r) => r.id), ["LF-1", "LF-2", "LF-3", "LF-4", "LF-5", "LF-6", "LF-7"]);
    assert.deepEqual(fence.findingCodes, ["UIHUB_LICENCE_BLOCKED", "UIHUB_PROVENANCE_MISSING", "UIHUB_UNKNOWN_ID"]);
    const tax = loadUiTaxonomy();
    assert.equal(tax.principles.length, 15);
    assert.equal(tax.taxonomy.length, 86);
  });
  it("a document with the wrong schema is refused, not half-read", () => {
    assert.throws(() => parseUiCatalogue({ schema: "something-else/v1" }), /schema/);
  });
});

describe("isAllowedComponent", () => {
  it("allows free-tier MIT items from ALLOW libraries and registered siso-own ids", () => {
    for (const id of ["arc:button", "arc:hover-card", "arc:tooltip", "uselayouts:prompt-box", "toolcraft:settings-transfer", "siso:person-card"]) {
      assert.equal(isAllowedComponent(id), true, id);
    }
    const v = classifyComponent("arc:button");
    assert.ok(v.allowed);
    assert.equal(v.component.spdx, "MIT");
    assert.equal(v.component.sourceRepo, "kuratlielia/uiarc");
  });
  it("rejects every blocked library, as a component prefix and as a bare library name", () => {
    for (const lib of ["react-bits", "animate-ui", "gsap", "tldraw", "ag-grid", "kobra", "kinetics", "bencho"]) {
      for (const id of [lib, `${lib}:button`, `${lib}:hero-text`]) {
        const v = classifyComponent(id);
        assert.equal(v.allowed, false, id);
        if (!v.allowed) assert.equal(v.rejection, "blocked-library", `${id}: ${v.reason}`);
      }
    }
  });
  it("rejects Pro-tier items even from an ALLOW library", () => {
    for (const id of ["arc:pro-dashboard", "arc:pro/data-table", "arc-pro:button", "heroui-pro:card", "flowbite:pro-navbar"]) {
      const v = classifyComponent(id);
      assert.equal(v.allowed, false, id);
      if (!v.allowed) assert.equal(v.rejection, "pro-tier", id);
    }
  });
  it("rejects unknown ids, pending-verification libraries and empty input", () => {
    for (const id of ["arc:does-not-exist", "siso:not-registered", "", "easyui:ai-response", "spaceui:components-spaceui-date-selector"]) {
      const v = classifyComponent(id);
      assert.equal(v.allowed, false, id);
      if (!v.allowed) assert.equal(v.rejection, "unknown-id", `${id}: ${v.reason}`);
    }
  });
});

describe("pickForCategory", () => {
  it("resolves real curated picks, each of which is itself allowed", () => {
    assert.equal(pickForCategory("overlays/hover-card"), "arc:hover-card");
    assert.equal(pickForCategory("navigation/command-palette"), "arc:command-palette");
    assert.equal(pickForCategory("ai-agent/composer"), "uselayouts:prompt-box");
    assert.equal(pickForCategory("inputs/tuning-panel"), "toolcraft:settings-transfer");
    for (const p of loadUiCatalogue().picks) assert.equal(pickForCategory(p.category), p.pick, p.category);
  });
  it("returns null for pending picks and unknown categories", () => {
    for (const c of ["ai-agent/response", "ai-agent/run", "inputs/period-filter", "nope/nothing", ""]) assert.equal(pickForCategory(c), null, c);
  });
});

describe("checkLibraryLicence", () => {
  it("reports blocked libraries with the exact SPDX id and reason", () => {
    const rb = checkLibraryLicence("react-bits");
    assert.equal(rb.status, "blocked");
    assert.equal(rb.spdx, "NOASSERTION");
    assert.match(rb.reason, /Commons Clause/);
    assert.equal(checkLibraryLicence("DavidHDev/react-bits").status, "blocked");
    assert.equal(checkLibraryLicence("https://github.com/greensock/GSAP").status, "blocked");
    assert.match(checkLibraryLicence("Aceternity UI").verdict, /BLOCKED_NOT_FOUND/);
    assert.match(checkLibraryLicence("kobra").reason, /BLOCKED_PAID/);
  });
  it("reports permissive libraries with their live SPDX id", () => {
    const shadcn = checkLibraryLicence("shadcn-ui/ui");
    assert.deepEqual([shadcn.status, shadcn.spdx], ["permissive", "MIT"]);
    assert.deepEqual([checkLibraryLicence("d3/d3").status, checkLibraryLicence("d3/d3").spdx], ["permissive", "ISC"]);
    assert.deepEqual([checkLibraryLicence("arc").status, checkLibraryLicence("arc").spdx], ["permissive", "MIT"]);
  });
  it("reports unknown for names outside the catalogue and for pending libraries", () => {
    assert.equal(checkLibraryLicence("totally-made-up-ui").status, "unknown");
    assert.equal(checkLibraryLicence("easyui").status, "unknown");
  });
  it("blockedImport catches roots, scopes, families and Pro packages without flagging MIT look-alikes", () => {
    for (const s of ["gsap", "gsap/ScrollTrigger", "tldraw", "@tldraw/editor", "ag-grid-react", "ag-grid-enterprise", "react-icons/fa",
      "@blocknote/core", "@mui/x-data-grid-pro", "highcharts-react-official", "handsontable"]) assert.notEqual(blockedImport(s), null, s);
    for (const s of ["react", "@radix-ui/react-icons", "@mui/material", "lucide-react", "motion/react", "./local", "node:fs", "@xyflow/react"]) {
      assert.equal(blockedImport(s), null, s);
    }
  });
});

describe("generateThirdPartyNotices", () => {
  it("is deterministic under reordering and duplicates, and names each upstream source once", () => {
    const a = generateThirdPartyNotices(["uselayouts:prompt-box", "arc:tooltip", "arc:button", "siso:charts", "arc:button"]);
    const b = generateThirdPartyNotices(["siso:charts", "arc:button", "arc:tooltip", "uselayouts:prompt-box"]);
    assert.equal(a, b);
    assert.equal(a.match(/^== kuratlielia\/uiarc \(MIT\) ==$/gm)?.length, 1);
    assert.match(a, /Components: arc:button, arc:tooltip\n/);
    assert.match(a, /== iurvish\/uselayouts \(MIT\) ==/);
    assert.match(a, /siso:charts: derived from a third-party MIT source/);
    assert.ok(a.indexOf("iurvish/uselayouts") < a.indexOf("kuratlielia/uiarc"), "sources are sorted");
    assert.equal(generateThirdPartyNotices([]), generateThirdPartyNotices([]));
  });
  it("refuses to write notices for blocked, Pro-tier or unknown ids", () => {
    assert.throws(() => generateThirdPartyNotices(["arc:button", "gsap:tween"]), /gsap:tween/);
    assert.throws(() => generateThirdPartyNotices(["arc:pro-dashboard"]), /arc:pro-dashboard/);
    assert.throws(() => generateThirdPartyNotices(["arc:nope"]), /arc:nope/);
  });
});
