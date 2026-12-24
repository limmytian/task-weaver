// Stored JSON shape. The contracts package validates external input.
export type Execution = {
  workspace?: "direct" | "files" | "git";
  repositoryId?: string;
  branch?: string;
  submission?: "report" | "push";
  cleanup?: "success" | "keep";
};
