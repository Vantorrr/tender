import { describe, expect, it } from "vitest";
import { createStageEditor } from "@/lib/gpr-stage-editor";
import type { GprStage } from "@/lib/types";

function stage(id: string, crewSize: number): GprStage {
  return { id, name: id, start: "2026-12-01", end: "2026-12-01", sequence: 1, crewSize };
}

describe("GPR stage editor", () => {
  it("keeps the first stage when the second is saved from the list before the first response", async () => {
    let server = [stage("a", 1), stage("b", 2)];
    let started = 0;
    const release: Array<() => void> = [];
    const save = (next: GprStage) => {
      const turn = started;
      started += 1;
      return new Promise<void>((resolve) => {
        release[turn] = () => {
          server = server.map((item) => item.id === next.id ? next : item);
          resolve();
        };
      });
    };
    const editor = createStageEditor(server);
    const first = editor.change("a", (item) => ({ ...item, crewSize: 5, crewSizeManual: true }), save);
    const second = editor.change("b", (item) => ({ ...item, crewSize: 7, crewSizeManual: true }), save);
    await Promise.resolve();
    release[0]!();
    await first;
    await Promise.resolve();
    release[1]!();
    await second;
    expect(server.find((item) => item.id === "a")?.crewSize).toBe(5);
    expect(server.find((item) => item.id === "b")?.crewSize).toBe(7);
    expect(editor.snapshot().map((item) => item.crewSize)).toEqual([5, 7]);
  });

  it("saves the next edit after a failed save", async () => {
    const saved: number[] = [];
    const editor = createStageEditor([stage("a", 1)]);
    const first = editor.change("a", (item) => ({ ...item, crewSize: 5 }), async () => {
      throw new Error("fail");
    });
    const second = editor.change("a", (item) => ({ ...item, crewSize: 7 }), async (next) => {
      saved.push(next.crewSize ?? 0);
    });
    await expect(first).rejects.toThrow("fail");
    await second;
    expect(saved).toEqual([7]);
  });
});
