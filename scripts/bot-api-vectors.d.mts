export declare const VECTORS_VERSION: "atum.app-protocol.vectors/1";

export interface BotApiVectorReplay {
  name: string;
  mode: "exact" | "conformed" | "response" | "classification";
  method?: string;
  status?: "accepted" | "rejected" | "unknown";
}

export interface BotApiVectorCase {
  name: string;
  run(dependencies: {
    createAtumBotClient: (options: { token: string; fetch: typeof fetch }) => unknown;
    classifyBotApiRejection: (errorCode: number, description: string) => unknown;
  }): Promise<BotApiVectorReplay>;
}

export declare function botApiVectorCases(document: unknown): BotApiVectorCase[];
