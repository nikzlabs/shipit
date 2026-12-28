import type { ProjectTemplate } from "../../server/shared/types.js";

export type TemplateInfo = Omit<ProjectTemplate, "files">;
