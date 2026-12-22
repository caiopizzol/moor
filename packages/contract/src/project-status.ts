export function currentProjectStatus(project: {
  status: string;
  live_status?: string | null;
}): string {
  const startedByMoor = project.status === "running";
  return startedByMoor && project.live_status ? project.live_status : project.status;
}
