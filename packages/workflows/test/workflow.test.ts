import { describe, expect, it, vi } from "vitest";

import {
  DurableWorkflowError,
  durableArtifactWorkflow,
  runDurableArtifactWorkflow,
  type CommitCheckpointInput,
  type CommitCheckpointResult,
  type CommitPublicationInput,
  type CommitPublicationResult,
  type DurableArtifactExecutors,
  type OpenCheckpointInput,
  type OpenCheckpointResult,
  type OpenPublicationInput,
  type OpenPublicationResult,
  type ArtifactStageId,
  type RecordWorkflowHoldInput,
  type RunClaimResult,
  type WorkflowLeasePort,
  type WorkflowStorePort,
} from "../src/index.js";

interface Prepared {
  readonly subject: string;
}

interface Interpretation {
  readonly summary: string;
}

interface Artifact {
  readonly html: string;
}

interface Receipt {
  readonly deliveryId: string;
}

type TestExecutors = {
  -readonly [TKey in keyof DurableArtifactExecutors<
    Prepared,
    Interpretation,
    Artifact,
    Receipt
  >]: DurableArtifactExecutors<
    Prepared,
    Interpretation,
    Artifact,
    Receipt
  >[TKey];
};

function deferred<T>(): {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
  readonly reject: (reason?: unknown) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

class MemoryHost implements WorkflowLeasePort, WorkflowStorePort {
  readonly checkpoints = new Map<ArtifactStageId, unknown>();
  readonly holds: RecordWorkflowHoldInput[] = [];
  readonly events: string[] = [];
  publicationReceipt: unknown;
  leaseHeld = false;
  failCommitAfterWrite: ArtifactStageId | undefined;
  unresolvedCommit: ArtifactStageId | undefined;

  claimRun(): RunClaimResult {
    this.events.push("lease:claim");
    if (this.leaseHeld) {
      return { status: "busy", reason: "run lease is held" };
    }
    this.leaseHeld = true;
    return { status: "acquired", leaseToken: "lease-synthetic" };
  }

  releaseRun(): void {
    this.events.push("lease:release");
    this.leaseHeld = false;
  }

  openCheckpoint(input: OpenCheckpointInput): OpenCheckpointResult {
    this.events.push(`checkpoint:open:${input.stageId}`);
    if (this.checkpoints.has(input.stageId)) {
      return {
        status: "cached",
        output: this.checkpoints.get(input.stageId),
      };
    }
    return { status: "acquired", claimToken: `claim:${input.stageId}` };
  }

  commitCheckpoint(
    input: CommitCheckpointInput,
  ): CommitCheckpointResult {
    this.events.push(`checkpoint:commit:${input.stageId}`);
    if (this.unresolvedCommit === input.stageId) {
      this.unresolvedCommit = undefined;
      return {
        status: "acquired",
        reason: "checkpoint write accepted without a durable acknowledgement",
      };
    }

    this.checkpoints.set(input.stageId, input.output);
    if (this.failCommitAfterWrite === input.stageId) {
      this.failCommitAfterWrite = undefined;
      throw new Error("synthetic process crash after commit");
    }
    return { status: "cached", output: input.output };
  }

  openPublication(
    _input: OpenPublicationInput,
  ): OpenPublicationResult {
    this.events.push("publication:open");
    if (this.publicationReceipt !== undefined) {
      return { status: "cached", receipt: this.publicationReceipt };
    }
    return { status: "acquired", claimToken: "claim:publish" };
  }

  commitPublication(
    input: CommitPublicationInput,
  ): CommitPublicationResult {
    this.events.push("publication:commit");
    this.publicationReceipt = input.receipt;
    return { status: "cached", receipt: input.receipt };
  }

  recordHold(input: RecordWorkflowHoldInput): void {
    this.events.push(`hold:${input.phase}:${input.status}`);
    this.holds.push(input);
  }
}

function successfulExecutors(
  events: string[] = [],
): TestExecutors {
  return {
    prepare: ({ runId }) => {
      events.push("execute:prepare");
      return {
        status: "acquired",
        answer: Promise.resolve({ subject: `subject:${runId}` }),
      };
    },
    interpret: ({ prepared }) => {
      events.push("execute:interpret");
      return {
        status: "acquired",
        answer: Promise.resolve({ summary: `read:${prepared.subject}` }),
      };
    },
    render: ({ interpretation }) => {
      events.push("execute:render");
      return {
        status: "acquired",
        answer: Promise.resolve({ html: `<p>${interpretation.summary}</p>` }),
      };
    },
    publish: ({ artifact, publicationKey }) => {
      events.push("execute:publish");
      expect(artifact.html).toContain("read:subject:");
      expect(publicationKey).toBe(
        '["expert.durable-artifact",1,"reading-1","publish"]',
      );
      return {
        status: "acquired",
        answer: Promise.resolve({ deliveryId: "delivery-synthetic" }),
      };
    },
  };
}

describe("durable artifact workflow", () => {
  it("exports one frozen fixed dependency chain", () => {
    expect(durableArtifactWorkflow).toEqual({
      id: "expert.durable-artifact",
      version: 1,
      stages: [
        { id: "prepare", dependsOn: [] },
        { id: "interpret", dependsOn: ["prepare"] },
        { id: "render", dependsOn: ["interpret"] },
      ],
      publication: { id: "publish", dependsOn: "render" },
    });
    expect(Object.isFrozen(durableArtifactWorkflow)).toBe(true);
    expect(Object.isFrozen(durableArtifactWorkflow.stages)).toBe(true);
    for (const stage of durableArtifactWorkflow.stages) {
      expect(Object.isFrozen(stage)).toBe(true);
      expect(Object.isFrozen(stage.dependsOn)).toBe(true);
    }
  });

  it("commits every dependency before advancing and publishes the committed artifact", async () => {
    const host = new MemoryHost();
    const executors = successfulExecutors(host.events);

    const result = await runDurableArtifactWorkflow({
      runId: "reading-1",
      leases: host,
      store: host,
      executors,
    });

    expect(result).toEqual({
      status: "cached",
      artifact: { html: "<p>read:subject:reading-1</p>" },
      receipt: { deliveryId: "delivery-synthetic" },
      executedStages: ["prepare", "interpret", "render"],
      publicationAttempted: true,
    });
    expect(host.events).toEqual([
      "lease:claim",
      "checkpoint:open:prepare",
      "execute:prepare",
      "checkpoint:commit:prepare",
      "checkpoint:open:interpret",
      "execute:interpret",
      "checkpoint:commit:interpret",
      "checkpoint:open:render",
      "execute:render",
      "checkpoint:commit:render",
      "publication:open",
      "execute:publish",
      "publication:commit",
      "lease:release",
    ]);
  });

  it("reuses committed checkpoints after a commit-acknowledgement crash", async () => {
    const host = new MemoryHost();
    host.failCommitAfterWrite = "interpret";
    const executors = successfulExecutors();
    const prepare = vi.spyOn(executors, "prepare");
    const interpret = vi.spyOn(executors, "interpret");
    const render = vi.spyOn(executors, "render");

    const first = await runDurableArtifactWorkflow({
      runId: "reading-1",
      leases: host,
      store: host,
      executors,
    });
    expect(first).toMatchObject({
      status: "uncertain",
      phase: "interpret",
      executedStages: ["prepare", "interpret"],
    });
    expect(host.holds).toHaveLength(1);

    const replay = await runDurableArtifactWorkflow({
      runId: "reading-1",
      leases: host,
      store: host,
      executors,
    });
    expect(replay).toMatchObject({
      status: "cached",
      executedStages: ["render"],
    });
    expect(prepare).toHaveBeenCalledOnce();
    expect(interpret).toHaveBeenCalledOnce();
    expect(render).toHaveBeenCalledOnce();
  });

  it("returns busy to a concurrent runner without opening a checkpoint", async () => {
    const host = new MemoryHost();
    const answer = deferred<Prepared>();
    const started = deferred<void>();
    const executors = successfulExecutors();
    executors.prepare = () => {
      started.resolve();
      return { status: "acquired", answer: answer.promise };
    };

    const firstRun = runDurableArtifactWorkflow({
      runId: "reading-1",
      leases: host,
      store: host,
      executors,
    });
    await started.promise;

    const second = await runDurableArtifactWorkflow({
      runId: "reading-1",
      leases: host,
      store: host,
      executors,
    });
    expect(second).toMatchObject({ status: "busy", phase: "run" });
    expect(host.events.filter((event) => event === "checkpoint:open:prepare"))
      .toHaveLength(1);

    answer.resolve({ subject: "subject:reading-1" });
    await expect(firstRun).resolves.toMatchObject({ status: "cached" });
  });

  it("keeps a selected acquired/timeout hold when the raw answer arrives late", async () => {
    const host = new MemoryHost();
    const answer = deferred<Prepared>();
    const observation = deferred<{
      status: "acquired";
      reason: string;
    }>();
    const executors = successfulExecutors();
    executors.prepare = () => ({
      status: "acquired",
      answer: answer.promise,
      observe: observation.promise,
    });

    const run = runDurableArtifactWorkflow({
      runId: "reading-1",
      leases: host,
      store: host,
      executors,
    });
    observation.resolve({
      status: "acquired",
      reason: "host observation window elapsed",
    });

    await expect(run).resolves.toMatchObject({
      status: "acquired",
      phase: "prepare",
      reason: "host observation window elapsed",
    });
    expect(host.holds).toHaveLength(1);
    expect(host.checkpoints.has("prepare")).toBe(false);

    answer.resolve({ subject: "too-late" });
    await Promise.resolve();
    await Promise.resolve();
    expect(host.checkpoints.has("prepare")).toBe(false);
    expect(host.events).not.toContain("checkpoint:commit:prepare");
    expect(host.events).not.toContain("checkpoint:open:interpret");
  });

  it("holds an explicit uncertain stage result and never advances", async () => {
    const host = new MemoryHost();
    const executors = successfulExecutors();
    executors.interpret = () => ({
      status: "uncertain",
      reason: "provider outcome is unknown",
    });
    const render = vi.spyOn(executors, "render");

    const result = await runDurableArtifactWorkflow({
      runId: "reading-1",
      leases: host,
      store: host,
      executors,
    });

    expect(result).toMatchObject({
      status: "uncertain",
      phase: "interpret",
      executedStages: ["prepare"],
    });
    expect(host.holds.at(-1)).toMatchObject({
      phase: "interpret",
      status: "uncertain",
    });
    expect(render).not.toHaveBeenCalled();
  });

  it("holds when a checkpoint commit remains acquired but unresolved", async () => {
    const host = new MemoryHost();
    host.unresolvedCommit = "prepare";
    const executors = successfulExecutors();

    const result = await runDurableArtifactWorkflow({
      runId: "reading-1",
      leases: host,
      store: host,
      executors,
    });

    expect(result).toMatchObject({
      status: "acquired",
      phase: "prepare",
      executedStages: ["prepare"],
    });
    expect(host.holds).toHaveLength(1);
    expect(host.events).not.toContain("checkpoint:open:interpret");
  });

  it("replays a lost publication acknowledgement with one actual publication and no stage re-execution", async () => {
    const host = new MemoryHost();
    const observation = deferred<{
      status: "uncertain";
      reason: string;
    }>();
    const externalReceipts = new Map<string, Receipt>();
    let actualPublications = 0;
    const executors = successfulExecutors();
    const prepare = vi.spyOn(executors, "prepare");
    const interpret = vi.spyOn(executors, "interpret");
    const render = vi.spyOn(executors, "render");
    const publish = vi.fn(({ publicationKey }: { publicationKey: string }) => {
      const cached = externalReceipts.get(publicationKey);
      if (cached !== undefined) return { status: "cached" as const, output: cached };

      actualPublications += 1;
      externalReceipts.set(publicationKey, {
        deliveryId: "delivery-synthetic",
      });
      return {
        status: "acquired" as const,
        answer: new Promise<Receipt>(() => undefined),
        observe: observation.promise,
      };
    });
    executors.publish = publish;

    const firstRun = runDurableArtifactWorkflow({
      runId: "reading-1",
      leases: host,
      store: host,
      executors,
    });
    observation.resolve({
      status: "uncertain",
      reason: "delivery acknowledgement was lost",
    });
    await expect(firstRun).resolves.toMatchObject({
      status: "uncertain",
      phase: "publish",
      publicationAttempted: true,
    });

    const replay = await runDurableArtifactWorkflow({
      runId: "reading-1",
      leases: host,
      store: host,
      executors,
    });
    expect(replay).toMatchObject({
      status: "cached",
      executedStages: [],
      publicationAttempted: true,
    });
    expect(prepare).toHaveBeenCalledOnce();
    expect(interpret).toHaveBeenCalledOnce();
    expect(render).toHaveBeenCalledOnce();
    expect(publish).toHaveBeenCalledTimes(2);
    expect(actualPublications).toBe(1);
    expect(publish.mock.calls[0]?.[0].publicationKey).toBe(
      publish.mock.calls[1]?.[0].publicationKey,
    );
  });

  it("holds a refusal returned after checkpoint acquisition without advancing", async () => {
    const host = new MemoryHost();
    const executors = successfulExecutors();
    executors.prepare = () => ({
      status: "refused",
      reason: "host policy refused execution",
    });
    const publish = vi.spyOn(executors, "publish");

    const result = await runDurableArtifactWorkflow({
      runId: "reading-1",
      leases: host,
      store: host,
      executors,
    });

    expect(result).toEqual({
      status: "uncertain",
      phase: "prepare",
      reason: "Stage executor returned refused after its checkpoint was acquired: host policy refused execution",
      executedStages: [],
      publicationAttempted: false,
    });
    expect(host.checkpoints.size).toBe(0);
    expect(host.holds).toEqual([
      expect.objectContaining({
        phase: "prepare",
        claimToken: "claim:prepare",
        status: "uncertain",
      }),
    ]);
    expect(publish).not.toHaveBeenCalled();
  });

  it.each([
    ["thrown", () => { throw new Error("lease unavailable"); }],
    ["unrecognized", () => ({ status: "unexpected" }) as never],
    ["missing lease token", () => ({ status: "acquired", leaseToken: "" }) as never],
    ["missing reason", () => ({ status: "busy", reason: "" }) as never],
  ])("normalizes a %s lease claim to run uncertainty", async (_name, claimRun) => {
    const host = new MemoryHost();
    const prepare = vi.fn(successfulExecutors().prepare);
    const releaseRun = vi.fn();

    const result = await runDurableArtifactWorkflow({
      runId: "reading-1",
      leases: { claimRun, releaseRun },
      store: host,
      executors: { ...successfulExecutors(), prepare },
    });

    expect(result).toMatchObject({ status: "uncertain", phase: "run" });
    expect(prepare).not.toHaveBeenCalled();
    expect(releaseRun).not.toHaveBeenCalled();
    expect(host.holds).toHaveLength(0);
  });

  it.each([
    ["thrown", () => { throw new Error("store unavailable"); }],
    ["unrecognized", () => ({ status: "unexpected" }) as never],
    ["missing claim token", () => ({ status: "acquired", claimToken: "" }) as never],
    ["missing cached output", () => ({ status: "cached" }) as never],
  ])("durably holds a %s checkpoint open and never executes", async (_name, openCheckpoint) => {
    const host = new MemoryHost();
    const prepare = vi.fn(successfulExecutors().prepare);
    vi.spyOn(host, "openCheckpoint").mockImplementation(openCheckpoint);

    const result = await runDurableArtifactWorkflow({
      runId: "reading-1",
      leases: host,
      store: host,
      executors: { ...successfulExecutors(), prepare },
    });

    expect(result).toMatchObject({
      status: "uncertain",
      phase: "prepare",
      executedStages: [],
    });
    expect(host.holds).toHaveLength(1);
    expect(prepare).not.toHaveBeenCalled();
    expect(host.events).not.toContain("checkpoint:open:interpret");
  });

  it.each([
    ["thrown", () => { throw new Error("executor unavailable"); }],
    ["unrecognized", () => ({ status: "unexpected" }) as never],
    ["missing output", () => ({ status: "cached" }) as never],
    ["missing reason", () => ({ status: "busy", reason: "" }) as never],
  ])("durably holds a %s acquired executor result and never advances", async (_name, prepare) => {
    const host = new MemoryHost();
    const executors = successfulExecutors();
    executors.prepare = prepare;
    const interpret = vi.spyOn(executors, "interpret");

    const result = await runDurableArtifactWorkflow({
      runId: "reading-1",
      leases: host,
      store: host,
      executors,
    });

    expect(result).toMatchObject({ status: expect.stringMatching(/acquired|uncertain/), phase: "prepare" });
    expect(host.holds.at(-1)).toMatchObject({
      phase: "prepare",
      claimToken: "claim:prepare",
    });
    expect(interpret).not.toHaveBeenCalled();
    expect(host.events).not.toContain("checkpoint:commit:prepare");
  });

  it.each([
    ["unrecognized", () => ({ status: "unexpected" }) as never],
    ["missing output", () => ({ status: "cached" }) as never],
    ["confirmed refusal", () => ({ status: "refused", reason: "store refused" }) as never],
  ])("holds a %s checkpoint commit under the acquired claim", async (_name, commitCheckpoint) => {
    const host = new MemoryHost();
    vi.spyOn(host, "commitCheckpoint").mockImplementation(commitCheckpoint);
    const executors = successfulExecutors();
    const interpret = vi.spyOn(executors, "interpret");

    const result = await runDurableArtifactWorkflow({
      runId: "reading-1",
      leases: host,
      store: host,
      executors,
    });

    expect(result).toMatchObject({ status: "uncertain", phase: "prepare" });
    expect(host.holds.at(-1)).toMatchObject({
      phase: "prepare",
      claimToken: "claim:prepare",
      status: "uncertain",
    });
    expect(interpret).not.toHaveBeenCalled();
  });

  it("validates cached publication receipts and never republishes malformed state", async () => {
    const host = new MemoryHost();
    vi.spyOn(host, "openPublication").mockReturnValue({ status: "cached" } as never);
    const executors = successfulExecutors();
    const publish = vi.spyOn(executors, "publish");

    const result = await runDurableArtifactWorkflow({
      runId: "reading-1",
      leases: host,
      store: host,
      executors,
    });

    expect(result).toMatchObject({ status: "uncertain", phase: "publish" });
    expect(host.holds.at(-1)).toMatchObject({ phase: "publish" });
    expect(publish).not.toHaveBeenCalled();
  });

  it("holds a publication commit that omits its required receipt", async () => {
    const host = new MemoryHost();
    vi.spyOn(host, "commitPublication").mockReturnValue({ status: "cached" } as never);

    const result = await runDurableArtifactWorkflow({
      runId: "reading-1",
      leases: host,
      store: host,
      executors: successfulExecutors(),
    });

    expect(result).toMatchObject({
      status: "uncertain",
      phase: "publish",
      publicationAttempted: true,
    });
    expect(host.holds.at(-1)).toMatchObject({
      phase: "publish",
      claimToken: "claim:publish",
    });
  });

  it("keeps completed and already-held outcomes when lease release throws", async () => {
    const completedHost = new MemoryHost();
    vi.spyOn(completedHost, "releaseRun").mockImplementation(() => {
      throw new Error("release unavailable");
    });
    await expect(runDurableArtifactWorkflow({
      runId: "reading-1",
      leases: completedHost,
      store: completedHost,
      executors: successfulExecutors(),
    })).resolves.toMatchObject({ status: "cached" });

    const heldHost = new MemoryHost();
    vi.spyOn(heldHost, "releaseRun").mockImplementation(() => {
      throw new Error("release unavailable");
    });
    const heldExecutors = successfulExecutors();
    heldExecutors.prepare = () => ({
      status: "uncertain",
      reason: "provider outcome unknown",
    });
    await expect(runDurableArtifactWorkflow({
      runId: "reading-1",
      leases: heldHost,
      store: heldHost,
      executors: heldExecutors,
    })).resolves.toMatchObject({ status: "uncertain", phase: "prepare" });
    expect(heldHost.holds).toHaveLength(1);
  });

  it("throws a specific durable error when the uncertainty hold cannot be recorded", async () => {
    const host = new MemoryHost();
    vi.spyOn(host, "recordHold").mockImplementation(() => {
      throw new Error("hold store unavailable");
    });
    const executors = successfulExecutors();
    executors.prepare = () => ({
      status: "uncertain",
      reason: "provider outcome unknown",
    });
    const interpret = vi.spyOn(executors, "interpret");

    await expect(runDurableArtifactWorkflow({
      runId: "reading-1",
      leases: host,
      store: host,
      executors,
    })).rejects.toEqual(expect.objectContaining<Partial<DurableWorkflowError>>({
      name: "DurableWorkflowError",
      code: "hold_not_recorded",
    }));
    expect(interpret).not.toHaveBeenCalled();
    expect(host.events).toContain("lease:release");
  });

  it("rejects an empty run id before claiming a lease", async () => {
    const host = new MemoryHost();
    await expect(
      runDurableArtifactWorkflow({
        runId: "",
        leases: host,
        store: host,
        executors: successfulExecutors(),
      }),
    ).rejects.toEqual(
      expect.objectContaining<Partial<DurableWorkflowError>>({
        name: "DurableWorkflowError",
        code: "invalid_run_id",
      }),
    );
    expect(host.events).toEqual([]);
  });
});
