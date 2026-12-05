export interface ProjectMemory {
  subject: string;
  content: string;
  decisionMemoryProvenance?: {
    source: "mixed" | "non_system" | "unknown";
    nonAutomaticLines?: { line: number; source: "non_system" | "unknown" }[];
  };
}
