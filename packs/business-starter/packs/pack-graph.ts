// A pack's UI objects and its EDG domain graph must describe the same business. This cross-check
// stops a pack from showing a field the graph does not have, labelling a secret, calling a
// non-money column "currency", drifting its board stages from the status enum, letting money change
// after it was posted or a bill after it was issued, or running an agent at a privileged (pii-reading) tier.
import type { Graph } from "../../../packages/edg/index.ts";
import { isRec } from "./pack-contract.ts";

export function crossCheckPackGraph(pack: unknown, graph: Graph): string[] {
  if (!isRec(pack)) return ["pack must be an object"];
  const errs: string[] = [];
  if (pack["id"] !== graph.name) errs.push(`pack id "${String(pack["id"])}" must equal EDG graph name "${graph.name}"`);
  const objects = isRec(pack["objects"]) ? pack["objects"] : {};
  for (const [oKey, oVal] of Object.entries(objects)) {
    const entity = graph.entities.find((e) => e.entity === oKey);
    if (entity === undefined) { errs.push(`pack object "${oKey}" is not an entity of graph ${graph.name}`); continue; }
    const fields = isRec(oVal) && isRec(oVal["fields"]) ? oVal["fields"] : {};
    for (const [fKey, fVal] of Object.entries(fields)) {
      const f = entity.fields.find((x) => x.name === fKey);
      const type = isRec(fVal) ? fVal["type"] : undefined;
      if (f === undefined) errs.push(`pack field "${oKey}.${fKey}" is not on entity ${oKey}`);
      else if (f.tag === "secret") errs.push(`pack field "${oKey}.${fKey}" is a secret field and can never be shown`);
      else if ((type === "currency") !== (f.tag === "minor_money")) {
        errs.push(`pack field "${oKey}.${fKey}" type ${String(type)} disagrees with graph tag ${f.tag} (currency <=> minor_money)`);
      }
    }
    const stages = isRec(oVal) && Array.isArray(oVal["stages"]) ? oVal["stages"] : [];
    if (stages.length > 0) {
      const status = entity.fields.find((x) => x.name === "status" && x.type === "enum");
      const ids = stages.map((s) => (isRec(s) ? String(s["id"]) : "")).toSorted();
      const values = [...(status?.values ?? [])].toSorted();
      if (ids.join("|") !== values.join("|")) errs.push(`pack stages of "${oKey}" [${ids.join(", ")}] must equal ${oKey}.status enum [${values.join(", ")}]`);
    }
  }
  for (const e of graph.entities) {
    const status = e.fields.find((f) => f.name === "status");
    const settled = status?.values?.find((v) => /^(?:posted|issued|billed|paid)$/.test(v) && status.final?.includes(v) !== true);
    for (const f of settled === undefined ? [] : e.fields.filter((x) => x.tag === "minor_money" && !x.once)) {
      errs.push(`${e.entity}.${f.name} can still change when the record is ${settled}: `
        + `mark it once, or make ${settled} a final status, and correct it with a new record`);
    }
  }
  const tiers = isRec(pack["tiers"]) ? pack["tiers"] : {};
  for (const [role, tierName] of Object.entries(tiers)) {
    const tier = graph.tiers.find((t) => t.name === tierName);
    if (tier === undefined) errs.push(`tiers.${role} = "${String(tierName)}" is not a tier of graph ${graph.name}`);
  }
  const agents = Array.isArray(pack["agents"]) ? pack["agents"] : [];
  for (const ag of agents) {
    if (!isRec(ag)) continue;
    const tierName = tiers[String(ag["role"])];
    const tier = graph.tiers.find((t) => t.name === tierName);
    if (tier === undefined) errs.push(`agent "${String(ag["id"])}" role ${String(ag["role"])} has no EDG tier (map it in tiers)`);
    else if (tier.privileged) errs.push(`agent "${String(ag["id"])}" runs at privileged tier "${tier.name}"; agents never read pii`);
  }
  return errs;
}
