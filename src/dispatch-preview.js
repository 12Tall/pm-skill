import { readNodeDispatch } from "./node-dispatch.js";
import { selectTaskModel } from "./task-models.js";

export function previewDispatch(db, nodeId, options = {}) {
  const nodeDispatch = readNodeDispatch(db, nodeId, options);
  const { kind, selected: baselineSelected } = nodeDispatch;

  let effectiveSelected = baselineSelected;
  let overridden = false;
  const override = options.override ?? null;

  if (override !== null && typeof override === "object") {
    overridden = true;
    const via = override.via ?? baselineSelected?.via ?? "pi";
    const provider = override.provider !== undefined ? override.provider : (baselineSelected?.provider ?? null);
    const model = override.model !== undefined ? override.model : (baselineSelected?.model ?? null);
    const effort = override.effort ?? baselineSelected?.effort ?? "medium";
    const agent = override.agent ?? baselineSelected?.agent ?? undefined;
    const commands = override.commands ?? baselineSelected?.commands ?? undefined;

    effectiveSelected = {
      kind,
      via,
      provider,
      model,
      effort,
      ...(agent !== undefined ? { agent } : {}),
      ...(commands !== undefined ? { commands } : {}),
      revision: baselineSelected?.revision ?? nodeDispatch.revision,
    };
  }

  return {
    ...nodeDispatch,
    baselineSelected,
    effectiveSelected,
    overridden,
  };
}
