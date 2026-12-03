import type { GprStage } from "@/lib/types";

/**
 * Edits are applied to the latest local list, then each changed stage is saved
 * on its own. A second edit does not send the list from before the first one.
 */
export function createStageEditor(initial: GprStage[]) {
  let latest = initial;
  let pending = 0;
  let tail: Promise<void> = Promise.resolve();

  function enqueue(stage: GprStage, save: (stage: GprStage) => Promise<void>) {
    pending += 1;
    const run = tail.then(() => save(stage), () => save(stage));
    tail = run.then(() => undefined, () => undefined);
    void run.then(() => {
      pending -= 1;
    }, () => {
      pending -= 1;
    });
    return run;
  }

  return {
    pending: () => pending > 0,
    reset(stages: GprStage[]) {
      if (pending === 0) latest = stages;
    },
    snapshot: () => latest,
    change(stageId: string, edit: (stage: GprStage) => GprStage, save: (stage: GprStage) => Promise<void>) {
      latest = latest.map((stage) => stage.id === stageId ? edit(stage) : stage);
      const next = latest.find((stage) => stage.id === stageId);
      if (!next) return tail;
      return enqueue(next, save);
    },
    add(stage: GprStage, save: (stage: GprStage) => Promise<void>) {
      latest = [...latest, stage];
      return enqueue(stage, save);
    },
  };
}
