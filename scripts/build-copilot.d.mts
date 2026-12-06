export interface CopilotBuildResult {
  ok: true;
  outDir: string;
  manifestVersion: number;
  totalBytes: number;
  totalKb: number;
  jsFilesChecked: number;
}

export function buildCopilotExtension(): CopilotBuildResult;
