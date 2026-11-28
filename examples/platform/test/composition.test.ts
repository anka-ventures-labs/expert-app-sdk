import { describe, expect, it, vi } from "vitest";
import {
  runCommerceOperation,
  type CommerceHost,
  type SavedCommerceOperation,
} from "@anka-ventures/expert-commerce";
import {
  runDurableArtifactWorkflow,
  type ArtifactStageId,
  type CommitCheckpointInput,
  type CommitPublicationInput,
  type OpenCheckpointInput,
  type OpenPublicationInput,
  type RecordWorkflowHoldInput,
  type ReleaseRunInput,
  type WorkflowLeasePort,
  type WorkflowStorePort,
} from "@anka-ventures/expert-workflows";

interface Request {
  readonly idempotencyKey: string;
  readonly runId: string;
}

interface Claim {
  readonly claimId: string;
}

interface Output {
  readonly artifact: { readonly html: string };
  readonly publicationReceipt: { readonly publicationId: string };
}

interface SettlementReceipt {
  readonly settlementId: string;
}

class MemoryWorkflowPorts implements WorkflowLeasePort, WorkflowStorePort {
  readonly checkpoints = new Map<ArtifactStageId, unknown>();
  publication: unknown;
  leased = false;

  claimRun() {
    if (this.leased) return { status: "busy", reason: "owned" } as const;
    this.leased = true;
    return { status: "acquired", leaseToken: "lease-1" } as const;
  }

  releaseRun(_input: ReleaseRunInput) {
    this.leased = false;
  }

  openCheckpoint(input: OpenCheckpointInput) {
    return this.checkpoints.has(input.stageId)
      ? { status: "cached", output: this.checkpoints.get(input.stageId) } as const
      : { status: "acquired", claimToken: `claim:${input.stageId}` } as const;
  }

  commitCheckpoint(input: CommitCheckpointInput) {
    this.checkpoints.set(input.stageId, input.output);
    return { status: "cached", output: input.output } as const;
  }

  openPublication(_input: OpenPublicationInput) {
    return this.publication === undefined
      ? { status: "acquired", claimToken: "claim:publish" } as const
      : { status: "cached", receipt: this.publication } as const;
  }

  commitPublication(input: CommitPublicationInput) {
    this.publication = input.receipt;
    return { status: "cached", receipt: input.receipt } as const;
  }

  recordHold(_input: RecordWorkflowHoldInput) {
    throw new Error("the happy-path fixture must not record a hold");
  }
}

describe("host-owned paid artifact composition", () => {
  it("settles once and replays without repeating stages or publication", async () => {
    const workflow = new MemoryWorkflowPorts();
    const calls = {
      prepare: vi.fn(),
      interpret: vi.fn(),
      render: vi.fn(),
      publish: vi.fn(),
      compensate: vi.fn(),
    };
    let owned = false;
    let saved: SavedCommerceOperation<Output, SettlementReceipt> | undefined;
    let pendingOutput: Output | undefined;

    const host: CommerceHost<
      Request,
      Claim,
      Output,
      SettlementReceipt,
      string
    > = {
      claim: () => {
        if (saved) return { kind: "replay", saved };
        if (owned) return { kind: "busy" };
        owned = true;
        return { kind: "acquired", claim: { claimId: "commerce-1" } };
      },
      execute: async ({ request }) => {
        const result = await runDurableArtifactWorkflow<
          { subject: string },
          { text: string },
          { html: string },
          { publicationId: string }
        >({
          runId: request.runId,
          leases: workflow,
          store: workflow,
          executors: {
            prepare: () => {
              calls.prepare();
              return {
                status: "acquired",
                answer: Promise.resolve({ subject: "frozen subject" }),
              };
            },
            interpret: ({ prepared }) => {
              calls.interpret();
              return {
                status: "acquired",
                answer: Promise.resolve({ text: `Answer for ${prepared.subject}` }),
              };
            },
            render: ({ interpretation }) => {
              calls.render();
              return {
                status: "acquired",
                answer: Promise.resolve({ html: `<p>${interpretation.text}</p>` }),
              };
            },
            publish: ({ publicationKey }) => {
              calls.publish(publicationKey);
              return {
                status: "acquired",
                answer: Promise.resolve({ publicationId: "publication-1" }),
              };
            },
          },
        });
        return result.status === "cached"
          ? {
              kind: "succeeded",
              output: {
                artifact: result.artifact,
                publicationReceipt: result.receipt,
              },
            }
          : {
              kind: "unknown",
              reason: { phase: result.phase, status: result.status },
            };
      },
      persist: ({ output }) => {
        pendingOutput = output;
        return { kind: "persisted" };
      },
      settle: ({ output }) => {
        expect(output).toBe(pendingOutput);
        const receipt = { settlementId: "settlement-1" };
        saved = { kind: "settled", output, receipt };
        owned = false;
        return { kind: "settled", receipt };
      },
      compensate: () => {
        calls.compensate();
        return { kind: "compensated" };
      },
    };

    const request = { idempotencyKey: "purchase-1", runId: "artifact-1" };
    const first = await runCommerceOperation({ request, host });
    expect(first).toMatchObject({
      kind: "completed",
      source: "executed",
      output: {
        artifact: { html: "<p>Answer for frozen subject</p>" },
        publicationReceipt: { publicationId: "publication-1" },
      },
    });

    const replay = await runCommerceOperation({ request, host });
    expect(replay).toEqual({ ...first, source: "replayed" });
    expect(calls.prepare).toHaveBeenCalledOnce();
    expect(calls.interpret).toHaveBeenCalledOnce();
    expect(calls.render).toHaveBeenCalledOnce();
    expect(calls.publish).toHaveBeenCalledOnce();
    expect(calls.compensate).not.toHaveBeenCalled();
  });
});
